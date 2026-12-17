import assert from "node:assert/strict";
import { execFileSync } from "@wollipog/test-support/bounded-child-process";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { isSqliteBusy, runnerRetryConnection, withRunnerPersistenceRetry } from "./runner-persistence.js";

const busy = Object.assign(new Error("database is locked"), { errcode: 5 });

test("savepoint stores wait for a real writer, preserving nested rollback and outer commit", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "runner-savepoint-"));
  const path = join(dir, "state.db");
  const native = new DatabaseSync(path, { timeout: 250 });
  native.exec("PRAGMA journal_mode=WAL; CREATE TABLE runners(runner_id TEXT PRIMARY KEY)");
  const worker = new Worker(`
    const { parentPort, workerData } = require('node:worker_threads');
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(workerData);
    db.exec('BEGIN IMMEDIATE');
    parentPort.postMessage('locked');
    parentPort.once('message', () => setTimeout(() => { db.exec('COMMIT'); db.close(); }, 300));
  `, { eval: true, workerData: path });
  const exited = new Promise<number>((resolve) => worker.once("exit", resolve));
  t.after(async () => {
    await worker.terminate();
    native.close();
    rmSync(dir, { recursive: true, force: true });
  });
  await new Promise<void>((resolve, reject) => { worker.once("message", () => resolve()); worker.once("error", reject); });
  const db = runnerRetryConnection(native);
  const reports: boolean[] = [];
  await withRunnerPersistenceRetry(async () => {
    db.exec("SAVEPOINT outer_store");
    db.prepare("SELECT * FROM runners").all();
    db.prepare("INSERT INTO runners VALUES (?)").run("committed");
    db.exec("SAVEPOINT nested_store");
    db.prepare("INSERT INTO runners VALUES (?)").run("rolled-back");
    db.exec("ROLLBACK TO nested_store; RELEASE nested_store");
    db.exec("RELEASE outer_store");
  }, (_, exhausted) => {
    if (reports.length === 0) worker.postMessage("release after first busy wait");
    reports.push(exhausted);
  });
  assert.equal(await exited, 0);
  assert.deepEqual(reports, [false, false]);
  assert.deepEqual(db.prepare("SELECT runner_id FROM runners").all().map((row) => row.runner_id), ["committed"]);
  db.exec("BEGIN IMMEDIATE; ROLLBACK"); // RELEASE left no enclosing transaction behind.

  // Admission happens before the component store enters its try/catch. Exhaustion must unwind
  // that unopened store scope itself.
  const secondWriter = new DatabaseSync(path);
  try {
    secondWriter.exec("BEGIN IMMEDIATE");
    db.exec("PRAGMA busy_timeout=1");
    const exhausted: boolean[] = [];
    await withRunnerPersistenceRetry(async () => {
      assert.throws(() => db.exec("SAVEPOINT refused_store"), isSqliteBusy);
    }, (_, value) => exhausted.push(value));
    assert.equal(exhausted.at(-1), true);
    db.exec("BEGIN; ROLLBACK"); // No leaked root savepoint despite failed admission.
  } finally {
    secondWriter.close();
  }
});

test("only base SQLITE_BUSY is retried, with a shared three-retry budget across awaits", async () => {
  assert.equal(isSqliteBusy(busy), true);
  for (const error of [null, new Error("database is locked"), { errcode: 517 }, { errcode: 6 }]) {
    assert.equal(isSqliteBusy(error), false);
  }
  let calls = 0;
  let failures = 2;
  const db = runnerRetryConnection({
    exec() { calls++; if (failures-- > 0) throw busy; },
  } as unknown as DatabaseSync);
  assert.throws(() => db.exec("BEGIN IMMEDIATE"), (error) => error === busy);
  calls = 0;
  failures = 2;
  const reports: Array<[number, boolean]> = [];
  await withRunnerPersistenceRetry(async () => {
    db.exec("BEGIN IMMEDIATE");
    await Promise.resolve();
    failures = 10;
    assert.throws(() => db.exec("BEGIN IMMEDIATE"), (error) => error === busy);
  }, (retries, exhausted) => reports.push([retries, exhausted]));
  assert.equal(calls, 5);
  assert.deepEqual(reports, [[0, false], [1, false], [2, false], [3, true]]);
});

test("elapsed time stops retries even before the count is spent; scripts never replay", async (t) => {
  let clock = 1;
  t.mock.method(performance, "now", () => clock);
  let calls = 0;
  const db = runnerRetryConnection({ exec() { calls++; clock += 1001; throw busy; } } as unknown as DatabaseSync);
  await withRunnerPersistenceRetry(async () => {
    assert.throws(() => db.exec("BEGIN IMMEDIATE"), (error) => error === busy);
    assert.equal(calls, 1);
  }, () => {});
  calls = 0;
  await withRunnerPersistenceRetry(async () => {
    assert.throws(() => db.exec("BEGIN; SELECT 1; COMMIT"), (error) => error === busy);
    assert.equal(calls, 1);
  }, () => {});
});

test("cooperative processing time does not consume the cumulative contention budget", async (t) => {
  let clock = 1;
  t.mock.method(performance, "now", () => clock);
  let failures = 1;
  const db = runnerRetryConnection({ exec() { clock += 50; if (failures-- > 0) throw busy; } } as unknown as DatabaseSync);
  const reports: boolean[] = [];
  await withRunnerPersistenceRetry(async () => {
    db.exec("BEGIN");
    await Promise.resolve();
    clock += 20_000;
    failures = 1;
    db.exec("BEGIN");
  }, (_, exhausted) => reports.push(exhausted));
  assert.deepEqual(reports, [false, false]);
});

test("only runner-scoped deferred transaction boundaries acquire write intent", async () => {
  const calls: string[] = [];
  const db = runnerRetryConnection({ exec(sql: string) { calls.push(sql); } } as unknown as DatabaseSync);
  db.exec("BEGIN");
  await withRunnerPersistenceRetry(async () => {
    db.exec("BEGIN");
    db.exec("BEGIN DEFERRED TRANSACTION;");
    db.exec("BEGIN; SELECT 1; COMMIT");
  }, () => {});
  assert.deepEqual(calls, ["BEGIN", "BEGIN IMMEDIATE", "BEGIN IMMEDIATE", "BEGIN; SELECT 1; COMMIT"]);
});

test("replaced statement methods and replaced prepare retain fault injection and retry behavior", async () => {
  let nativeCalls = 0;
  let replacedRunCalls = 0;
  let replacedGetCalls = 0;
  let replacedAllCalls = 0;
  const rawDb = {
    prepare() {
      return {
        run() { nativeCalls++; return { changes: 1 }; },
        get() { nativeCalls++; return { ok: 1 }; },
        all() { nativeCalls++; return [{ ok: 1 }]; },
      };
    },
    exec() {},
  };
  const db = runnerRetryConnection(rawDb as unknown as DatabaseSync);
  const stmt = db.prepare("SELECT 1") as unknown as {
    run: () => unknown;
    get: () => unknown;
    all: () => unknown;
  };
  stmt.run = () => {
    replacedRunCalls++;
    if (replacedRunCalls === 1) throw busy;
    return { changes: 2 };
  };
  stmt.get = () => { replacedGetCalls++; return { ok: 2 }; };
  stmt.all = () => { replacedAllCalls++; return [{ ok: 2 }]; };

  assert.deepEqual(stmt.get(), { ok: 2 });
  assert.deepEqual(stmt.all(), [{ ok: 2 }]);
  await withRunnerPersistenceRetry(async () => {
    assert.deepEqual(stmt.run(), { changes: 2 });
  }, () => {});
  assert.equal(nativeCalls, 0);
  assert.equal(replacedRunCalls, 2);
  assert.equal(replacedGetCalls, 1);
  assert.equal(replacedAllCalls, 1);

  let patchedPrepareCount = 0;
  let patchedRunCalls = 0;
  rawDb.prepare = () => {
    patchedPrepareCount++;
    return {
      run() {
        patchedRunCalls++;
        if (patchedRunCalls === 1) throw busy;
        return { changes: 3 };
      },
      get() { return { ok: 3 }; },
      all() { return [{ ok: 3 }]; },
    };
  };
  const patchedStmt = db.prepare("SELECT 2");
  await withRunnerPersistenceRetry(async () => {
    assert.deepEqual(patchedStmt.run(), { changes: 3 });
  }, () => {});
  assert.equal(patchedPrepareCount, 1);
  assert.equal(patchedRunCalls, 2);
});

test("delegating exec patches charge contention time and reports once", async (t) => {
  let clock = 0;
  let calls = 0;
  t.mock.method(performance, "now", () => clock);
  const db = runnerRetryConnection({
    exec() {
      const call = ++calls;
      clock += call <= 2 ? 300 : 100;
      if (call === 1 || call === 3) throw busy;
    },
  } as unknown as DatabaseSync);
  const original = db.exec.bind(db);
  let fault = true;
  db.exec = (sql: string) => {
    if (fault) {
      fault = false;
      throw busy;
    }
    return original(sql);
  };
  const reports: Array<[number, boolean]> = [];
  await withRunnerPersistenceRetry(async () => {
    db.exec("BEGIN IMMEDIATE");
    db.exec("COMMIT");
  }, (retries, exhausted) => reports.push([retries, exhausted]));
  assert.equal(calls, 4);
  assert.deepEqual(reports, [[0, false], [1, false], [2, false]]);
});

test("onCommit ignores empty transactions, rollbacks, and zero-change writes while firing on real commits", () => {
  const native = new DatabaseSync(":memory:");
  native.exec("CREATE TABLE items (id TEXT PRIMARY KEY, value TEXT)");
  let commits = 0;
  const db = runnerRetryConnection(native, () => { commits++; });
  try {
    db.exec("BEGIN IMMEDIATE");
    db.exec("COMMIT");
    assert.equal(commits, 0, "empty transaction does not notify");

    db.prepare("UPDATE items SET value='x' WHERE id='missing'").run();
    assert.equal(commits, 0, "zero-change autocommit update does not notify");

    db.exec("BEGIN IMMEDIATE");
    db.prepare("INSERT INTO items(id, value) VALUES ('rolled-back', '1')").run();
    db.exec("ROLLBACK");
    assert.equal(commits, 0, "rolled-back write does not notify");

    db.prepare("INSERT INTO items(id, value) VALUES ('a', '1')").run();
    assert.equal(commits, 1, "autocommit insert notifies once");

    db.exec("BEGIN IMMEDIATE");
    db.prepare("UPDATE items SET value='2' WHERE id='a'").run();
    db.prepare("INSERT INTO items(id, value) VALUES ('b', '2')").run();
    assert.equal(commits, 1, "writes inside an open transaction wait until COMMIT");
    db.exec("COMMIT");
    assert.equal(commits, 2, "committed transaction notifies once");

    const returned = db.prepare("DELETE FROM items WHERE id='b' RETURNING id").all();
    assert.equal(returned.length, 1);
    assert.equal(commits, 3, "autocommit RETURNING write notifies once");

    // Zero-row exec() UPDATE must not notify.
    db.exec("UPDATE items SET value='nope' WHERE id='missing'");
    assert.equal(commits, 3, "zero-change exec UPDATE does not notify");

    // Rolled-back savepoint (in separate calls) must not notify on RELEASE, including quoted names with spaces.
    db.exec("SAVEPOINT s");
    db.prepare("INSERT INTO items(id, value) VALUES ('sp-rolled-back', '1')").run();
    db.exec("ROLLBACK TO s");
    db.exec("RELEASE s");
    assert.equal(commits, 3, "rolled-back root savepoint does not notify");
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM items WHERE id='sp-rolled-back'").get() as { n: number }).n, 0);

    db.exec('SAVEPOINT "receipt replay"');
    db.prepare("INSERT INTO items(id, value) VALUES ('sp-quoted', '1')").run();
    db.exec('ROLLBACK TO "receipt replay"');
    db.exec('RELEASE "receipt replay"');
    assert.equal(commits, 3, "rolled-back quoted savepoint with whitespace does not notify");
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM items WHERE id='sp-quoted'").get() as { n: number }).n, 0);

    // Rolled-back inner savepoint preserves outer transaction's write notification on COMMIT.
    db.exec("BEGIN IMMEDIATE");
    db.prepare("INSERT INTO items(id, value) VALUES ('outer', '1')").run();
    db.exec("SAVEPOINT inner_sp");
    db.prepare("INSERT INTO items(id, value) VALUES ('inner', '1')").run();
    db.exec("ROLLBACK TO inner_sp");
    db.exec("RELEASE inner_sp");
    assert.equal(commits, 3, "outer transaction still open");
    db.exec("COMMIT");
    assert.equal(commits, 4, "outer committed write still notifies once");

    // Duplicate INSERT OR IGNORE on an AUTOINCREMENT table advances sqlite_sequence and commits
    // a WAL frame despite reporting changes=0 or empty RETURNING; onCommit must still fire.
    native.exec("CREATE TABLE events(seq INTEGER PRIMARY KEY AUTOINCREMENT, event_id TEXT UNIQUE)");
    native.exec("INSERT INTO events(event_id) VALUES ('dup')");
    db.exec("BEGIN IMMEDIATE");
    const dupChanges = Number(db.prepare("INSERT OR IGNORE INTO events(event_id) VALUES ('dup')").run().changes);
    db.exec("COMMIT");
    assert.equal(dupChanges, 0);
    assert.equal(commits, 5, "AUTOINCREMENT duplicate INSERT OR IGNORE (.run) still notifies commit");

    assert.deepEqual(db.prepare("INSERT OR IGNORE INTO events(event_id) VALUES ('dup') RETURNING seq").all(), []);
    assert.equal(commits, 6, "AUTOINCREMENT duplicate INSERT OR IGNORE RETURNING (.all) still notifies commit");

    assert.equal(db.prepare("INSERT OR IGNORE INTO events(event_id) VALUES ('dup') RETURNING seq").get(), undefined);
    assert.equal(commits, 7, "AUTOINCREMENT duplicate INSERT OR IGNORE RETURNING (.get) still notifies commit");
  } finally {
    native.close();
  }
});

test("deferred BEGIN + INSERT OR IGNORE never reads sqlite_sequence before write admission", () => {
  const dir = mkdtempSync(join(tmpdir(), "wollipog-runner-persistence-deferred-"));
  const path = join(dir, "deferred.db");
  const native = new DatabaseSync(path);
  const other = new DatabaseSync(path);
  try {
    native.exec("PRAGMA journal_mode=WAL; CREATE TABLE source(v TEXT); INSERT INTO source VALUES ('x'); CREATE TABLE archive(v TEXT UNIQUE); CREATE TABLE competing(v INTEGER); CREATE TABLE seq_seed(id INTEGER PRIMARY KEY AUTOINCREMENT); INSERT INTO seq_seed DEFAULT VALUES;");
    const origPrepare = native.prepare.bind(native);
    let injected = false;
    native.prepare = ((sql: string) => {
      const stmt = origPrepare(sql);
      if (/\bFROM\s+(?:main\.)?sqlite_sequence\b/i.test(sql)) {
        const origGet = stmt.get.bind(stmt);
        stmt.get = ((...args: Parameters<typeof origGet>) => {
          const row = origGet(...args);
          if (!injected && native.isTransaction) {
            injected = true;
            other.exec("INSERT INTO competing VALUES (1)");
          }
          return row;
        }) as typeof stmt.get;
      }
      return stmt;
    }) as typeof native.prepare;
    let commits = 0;
    const db = runnerRetryConnection(native, () => { commits++; });
    db.exec("BEGIN");
    db.prepare("INSERT OR IGNORE INTO archive(v) SELECT v FROM source").run();
    db.exec("COMMIT");
    assert.equal((db.prepare("SELECT COUNT(*) AS n FROM archive").get() as { n: number }).n, 1);
    assert.equal(commits, 1);
    assert.equal(injected, false, "deferred INSERT OR IGNORE that inserted rows did not probe sqlite_sequence");
  } finally {
    other.close();
    native.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("deferred archive no-op does not notify and rolled-back sequence-only retry notifies on commit", () => {
  const makeFixture = () => {
    const native = new DatabaseSync(":memory:");
    native.exec(
      "CREATE TABLE events (seq INTEGER PRIMARY KEY AUTOINCREMENT, event_id TEXT UNIQUE); INSERT INTO events(event_id) VALUES ('a'); CREATE TABLE source (id INTEGER PRIMARY KEY AUTOINCREMENT, event_id TEXT)",
    );
    let commits = 0;
    const db = runnerRetryConnection(native, () => { commits++; });
    return {
      db,
      commits: () => commits,
      seq: () => Number((native.prepare("SELECT seq FROM sqlite_sequence WHERE name='events'").get() as { seq: number }).seq),
    };
  };

  // After a successful insert, an empty deferred INSERT OR IGNORE SELECT must not notify.
  const empty = makeFixture();
  try {
    empty.db.prepare("INSERT INTO source(event_id) VALUES ('b')").run();
    const before = empty.commits();
    empty.db.exec("BEGIN");
    assert.equal(empty.db.prepare("INSERT OR IGNORE INTO events(event_id) SELECT event_id FROM source WHERE id < 0").run().changes, 0);
    empty.db.exec("COMMIT");
    assert.equal(empty.seq(), 1);
    assert.equal(empty.commits() - before, 0, "empty deferred archive-style transaction does not signal");
  } finally {
    empty.db.close();
  }

  // Rolling back a deferred sequence-only duplicate insert and retrying it must notify on commit.
  for (const returning of [false, true]) {
    const f = makeFixture();
    try {
      const insert = f.db.prepare(`INSERT OR IGNORE INTO events(event_id) VALUES ('a')${returning ? " RETURNING seq" : ""}`);
      const duplicate = () => {
        if (returning) assert.deepEqual(insert.all(), []);
        else assert.equal(insert.run().changes, 0);
      };
      f.db.exec("BEGIN");
      duplicate();
      f.db.exec("ROLLBACK");
      assert.equal(f.commits(), 0);
      assert.equal(f.seq(), 1);

      f.db.exec("BEGIN");
      duplicate();
      f.db.exec("COMMIT");
      assert.equal(f.seq(), 2);
      assert.equal(f.commits(), 1, `committed sequence-only retry signals once (returning=${returning})`);
    } finally {
      f.db.close();
    }
  }
});

test("external AUTOINCREMENT commits do not make later empty deferred transactions signal", () => {
  const dir = mkdtempSync(join(tmpdir(), "wollipog-runner-persistence-external-seq-"));
  const path = join(dir, "db");
  const native = new DatabaseSync(path);
  const other = new DatabaseSync(path);
  try {
    native.exec(
      "PRAGMA journal_mode=WAL; CREATE TABLE events (seq INTEGER PRIMARY KEY AUTOINCREMENT, event_id TEXT UNIQUE); CREATE TABLE source (event_id TEXT)",
    );
    native.prepare("INSERT INTO events(event_id) VALUES (?)").run("seed");
    let commits = 0;
    const db = runnerRetryConnection(native, () => { commits++; });
    // Warm main connection's cached baseline.
    db.exec("BEGIN");
    db.exec("COMMIT");
    // External connection advances sqlite_sequence.
    other.prepare("INSERT INTO events(event_id) VALUES (?)").run("external");
    const version = () => Number((other.prepare("PRAGMA data_version").get() as { data_version: number }).data_version);
    const before = version();
    const insert = db.prepare("INSERT OR IGNORE INTO events(event_id) SELECT event_id FROM source");
    for (let i = 0; i < 2; i++) {
      db.exec("BEGIN");
      assert.equal(Number(insert.run().changes), 0);
      db.exec("COMMIT");
      assert.equal(version(), before);
    }
    assert.equal(commits, 0, "empty deferred transactions after external commit must not notify");

    // External commit AFTER deferred BEGIN and before first INSERT OR IGNORE SELECT must not notify
    // when the main connection commits zero WAL frames — even when another external commit lands
    // immediately after native COMMIT, and SQLite's cross-process WAL write lock must stay held up
    // to native COMMIT (closing an extra raw -shm fd would drop POSIX locks on Linux).
    const probeWalWriteLock = () => execFileSync(
      process.execPath,
      ["-e", `const { DatabaseSync } = require("node:sqlite");
        const probe = new DatabaseSync(process.argv[1], { timeout: 0 });
        try { probe.exec("BEGIN IMMEDIATE"); probe.exec("ROLLBACK"); process.stdout.write("released"); }
        catch (err) { if (err && err.errcode === 5) process.stdout.write("held"); else throw err; }
        finally { probe.close(); }`, path],
      { encoding: "utf8" },
    );
    let interceptCommit = false;
    let lockInsideCommit = "";
    const rawExec = native.exec.bind(native);
    native.exec = (sql: string) => {
      if (interceptCommit && sql === "COMMIT") {
        lockInsideCommit = probeWalWriteLock();
        rawExec(sql);
        other.prepare("INSERT INTO events(event_id) VALUES (?)").run("external-after-commit");
        return;
      }
      rawExec(sql);
    };
    db.exec("BEGIN");
    other.prepare("INSERT INTO events(event_id) VALUES (?)").run("external-after-begin");
    assert.equal(Number(insert.run().changes), 0);
    const lockBeforeCommit = probeWalWriteLock();
    interceptCommit = true;
    db.exec("COMMIT");
    interceptCommit = false;
    native.exec = rawExec;
    assert.equal(lockBeforeCommit, "held", "deferred INSERT OR IGNORE holds WAL write lock before COMMIT");
    assert.equal(lockInsideCommit, "held", "read-only sequence check preserves WAL write lock until native COMMIT");
    assert.equal(commits, 0, "empty deferred transaction with pre- and post-COMMIT external writes must not notify");

    // Conversely, if the main connection ALSO commits a sequence-only duplicate insert after a
    // post-BEGIN external commit (or after an empty INSERT OR IGNORE in the same tx), it signals once.
    const dupInsert = db.prepare("INSERT OR IGNORE INTO events(event_id) VALUES ('seed')");
    db.exec("BEGIN");
    other.prepare("INSERT INTO events(event_id) VALUES (?)").run("external-after-begin-2");
    const beforeDupAfterBegin = version();
    assert.equal(Number(insert.run().changes), 0);
    assert.equal(Number(dupInsert.run().changes), 0);
    db.exec("COMMIT");
    assert.notEqual(version(), beforeDupAfterBegin, "duplicate AUTOINCREMENT insert committed a WAL frame");
    assert.equal(commits, 1, "sequence-only commit after post-BEGIN external commit still notifies once");
  } finally {
    other.close();
    native.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
