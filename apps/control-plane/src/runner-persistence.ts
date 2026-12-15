import { AsyncLocalStorage } from "node:async_hooks";
import { DatabaseSync } from "node:sqlite";

export function isSqliteBusy(error: unknown): boolean {
  return typeof error === "object" && error !== null &&
    (error as { errcode?: number }).errcode === 5;
}

type Contention = { active: boolean; retrying: boolean; retries: number; waitMs: number; report: (retries: number, exhausted: boolean) => void };
const context = new AsyncLocalStorage<Contention>();
export const RUNNER_PERSISTENCE_MAX_RETRIES = 3;
export const RUNNER_PERSISTENCE_RETRY_WINDOW_MS = 1_000;

/** Retry only the failed SQLite operation, never a frame's already-published side effects.
 * SQLite's existing 250ms busy handler paces attempts. A frame/run shares one budget even
 * across cooperative yields. No extra sleeps or larger connection timeout are introduced. */
export function withRunnerPersistenceRetry<T>(work: () => Promise<T>, report: Contention["report"]): Promise<T> {
  const state: Contention = { active: true, retrying: false, retries: 0, waitMs: 0, report };
  return context.run(state, async () => {
    try { return await work(); }
    finally { state.active = false; }
  });
}

function retry<T>(work: () => T): T {
  const state = context.getStore();
  if (!state?.active || state.retrying) return work();
  state.retrying = true;
  try {
    let retried = false;
    for (;;) {
      const started = performance.now();
      try {
        const result = work();
        if (retried) state.waitMs += performance.now() - started;
        return result;
      }
      catch (error) {
        if (!isSqliteBusy(error)) throw error;
        state.waitMs += performance.now() - started;
        const exhausted = state.retries >= RUNNER_PERSISTENCE_MAX_RETRIES ||
          state.waitMs >= RUNNER_PERSISTENCE_RETRY_WINDOW_MS;
        state.report(state.retries, exhausted);
        if (exhausted) throw error;
        state.retries++;
        retried = true;
      }
    }
  } finally {
    state.retrying = false;
  }
}

const WRITE_STMT_SQL = /^\s*(?:INSERT|UPDATE|DELETE|REPLACE|WITH\b[\s\S]*?\b(?:INSERT|UPDATE|DELETE|REPLACE))\b/i;
const INSERT_STMT_SQL = /^\s*(?:INSERT|WITH\b[\s\S]*?\bINSERT)\b/i;
const IGNORABLE_INSERT_SQL = /\bINSERT\s+OR\s+IGNORE\b|\bON\s+CONFLICT\b[\s\S]*?\bDO\s+NOTHING\b/i;
const EXEC_DML_SQL = /\b(?:INSERT|UPDATE|DELETE|REPLACE)\b/i;
const EXEC_DDL_SQL = /\b(?:CREATE|DROP|ALTER|VACUUM|PRAGMA\s+incremental_vacuum)\b/i;
const SQL_IDENT = `(?:"(?:""|[^"])*"|\`(?:\`\`|[^\`])*\`|\\[[^\\]]*\\]|'(?:''|[^'])*'|[^\\s;"'\`\\[\\]]+)`;
const BEGIN_IMMEDIATE_SQL = /^\s*BEGIN\s+(?:IMMEDIATE|EXCLUSIVE)(?:\s+TRANSACTION)?\s*$/i;
const BEGIN_DEFERRED_SQL = /^\s*BEGIN(?:\s+DEFERRED)?(?:\s+TRANSACTION)?\s*$/i;
const SAVEPOINT_SQL = new RegExp(`^\\s*SAVEPOINT\\s+(${SQL_IDENT})\\s*$`, "i");
const ROLLBACK_TO_SQL = new RegExp(`^\\s*ROLLBACK(?:\\s+TRANSACTION)?\\s+TO(?:\\s+SAVEPOINT)?\\s+(${SQL_IDENT})\\s*$`, "i");
const RELEASE_SQL = new RegExp(`^\\s*RELEASE(?:\\s+SAVEPOINT)?\\s+(${SQL_IDENT})\\s*$`, "i");
const ROLLBACK_SQL = /^\s*ROLLBACK(?:\s+TRANSACTION)?\s*$/i;
const COMMIT_SQL = /^\s*(?:COMMIT|END)(?:\s+TRANSACTION)?\s*$/i;

function normalizeSavepointName(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) return trimmed.slice(1, -1).replace(/""/g, '"').toLowerCase();
  if (trimmed.startsWith("`") && trimmed.endsWith("`")) return trimmed.slice(1, -1).replace(/``/g, "`").toLowerCase();
  if (trimmed.startsWith("'") && trimmed.endsWith("'")) return trimmed.slice(1, -1).replace(/''/g, "'").toLowerCase();
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) return trimmed.slice(1, -1).toLowerCase();
  return trimmed.toLowerCase();
}

function splitSqlStatements(sql: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i]!;
    if (ch === "'" || ch === '"' || ch === "`") {
      i++;
      while (i < sql.length) {
        if (sql[i] === ch) {
          if (sql[i + 1] === ch) { i += 2; continue; }
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    if (ch === "[") {
      i++;
      while (i < sql.length && sql[i] !== "]") i++;
      if (i < sql.length) i++;
      continue;
    }
    if (ch === "-" && sql[i + 1] === "-") {
      i += 2;
      while (i < sql.length && sql[i] !== "\n") i++;
      continue;
    }
    if (ch === "/" && sql[i + 1] === "*") {
      i += 2;
      while (i < sql.length && !(sql[i] === "*" && sql[i + 1] === "/")) i++;
      if (i < sql.length) i += 2;
      continue;
    }
    if (ch === ";") {
      const part = sql.slice(start, i).trim();
      if (part) parts.push(part);
      start = i + 1;
    }
    i++;
  }
  const tail = sql.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

/** Native SQLite methods require their original receiver. Only single prepared operations and
 * transaction boundaries are replayable; arbitrary multi-statement exec scripts are not.
 * When `onCommit` is provided as a WAL checkpoint wake hint, it is invoked once each time a real
 * write commits on this connection (autocommit or committed transaction), and never on idle empty
 * transactions or rollbacks. If an external writer commits concurrently inside a deferred
 * transaction and the read-only observer cannot open to disambiguate an AUTOINCREMENT sequence
 * advance (e.g., FD exhaustion), it fails safe by signaling once rather than risking a missed
 * commit on a WAL that already has new external frames. */
export function runnerRetryConnection(database: DatabaseSync, onCommit?: () => void): DatabaseSync {
  let pendingWrite = false;
  let txImmediate = false;
  let seqDirty = true;
  let committedSeqSum = 0;
  let committedDataVersion: number | null = null;
  let txSeqBaseline: number | null = null;
  let txDataVersion: number | null = null;
  const savepoints: Array<{ name: string; hadPendingWrite: boolean }> = [];
  let totalChangesStmt: ReturnType<DatabaseSync["prepare"]> | null = null;
  let dataVersionStmt: ReturnType<DatabaseSync["prepare"]> | null = null;
  let sequenceSumStmt: ReturnType<DatabaseSync["prepare"]> | null = null;
  const readCommittedSequenceSum = (): number | null => {
    if (typeof database.location !== "function") return null;
    let location: string | null = null;
    try {
      location = database.location();
    } catch {
      return null;
    }
    if (!location) return null;
    let observer: DatabaseSync | null = null;
    try {
      // Query committed state through SQLite's own connection lifecycle so its VFS lock
      // reference counting preserves POSIX locks on the database and -shm files.
      observer = new DatabaseSync(location, { readOnly: true, timeout: 0 });
      try {
        const row = observer.prepare("SELECT COALESCE(SUM(seq), 0) AS s FROM main.sqlite_sequence").get() as { s?: number | bigint } | undefined;
        return Number(row?.s ?? 0);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (/no such table:\s*(?:main\.)?sqlite_sequence/i.test(message)) return 0;
        return null;
      }
    } catch {
      return null;
    } finally {
      try { observer?.close(); } catch {}
    }
  };
  const readTotalChanges = (): number => {
    if (typeof database.prepare !== "function") return 0;
    try {
      totalChangesStmt ??= database.prepare("SELECT total_changes() AS n");
      return Number((totalChangesStmt.get() as { n?: number | bigint } | undefined)?.n ?? 0);
    } catch {
      return 0;
    }
  };
  const readDataVersion = (): number => {
    if (typeof database.prepare !== "function") return 0;
    try {
      dataVersionStmt ??= database.prepare("PRAGMA data_version");
      return Number((dataVersionStmt.get() as { data_version?: number | bigint } | undefined)?.data_version ?? 0);
    } catch {
      return 0;
    }
  };
  const readSequenceSum = (): number => {
    if (typeof database.prepare !== "function") return 0;
    try {
      sequenceSumStmt ??= database.prepare("SELECT COALESCE(SUM(seq), 0) AS s FROM main.sqlite_sequence");
      return Number((sequenceSumStmt.get() as { s?: number | bigint } | undefined)?.s ?? 0);
    } catch {
      // sqlite_sequence does not exist until the database has an AUTOINCREMENT table.
      sequenceSumStmt = null;
      return 0;
    }
  };
  const refreshCommittedSeqBeforeTx = () => {
    if (!onCommit || database.isTransaction) return;
    // PRAGMA data_version changes whenever another connection commits, so checking it outside
    // the transaction keeps committedSeqSum current across attached/external writers too.
    const dv = readDataVersion();
    if (seqDirty || dv !== committedDataVersion) {
      committedSeqSum = readSequenceSum();
      committedDataVersion = dv;
      seqDirty = false;
    }
    txSeqBaseline = committedSeqSum;
    txDataVersion = dv;
  };
  const recordWrite = (fromInsert = false) => {
    if (!onCommit) return;
    if (fromInsert) seqDirty = true;
    if (database.isTransaction) pendingWrite = true;
    else {
      pendingWrite = false;
      txImmediate = false;
      txSeqBaseline = null;
      txDataVersion = null;
      savepoints.length = 0;
      onCommit();
    }
  };
  const sequenceAdvanced = (seqBefore: number | null): boolean => {
    const seqAfter = readSequenceSum();
    const baseline = seqBefore ?? committedSeqSum;
    if (!database.isTransaction) {
      committedSeqSum = seqAfter;
      seqDirty = false;
      return seqAfter !== baseline;
    }
    if (seqAfter === baseline) return false;
    // In a deferred transaction, an external connection may have committed after BEGIN and before
    // this statement opened its snapshot. Compare this connection's uncommitted sequence sum
    // against committed database state while this transaction is still open, before COMMIT.
    if (!txImmediate && txDataVersion !== null) {
      const dv = readDataVersion();
      if (dv !== txDataVersion) {
        seqDirty = true;
        const committed = readCommittedSequenceSum();
        // If the observer cannot open (e.g., FD exhaustion), fail safe by returning true: an
        // external commit already wrote WAL frames (dv !== txDataVersion), and signaling once
        // avoids risking a silently dropped main-connection sequence-only commit.
        if (committed !== null && seqAfter <= committed) {
          txSeqBaseline = seqAfter;
          txDataVersion = dv;
          return false;
        }
      }
    }
    return true;
  };
  const finishExec = (sql: string, dmlChanged: boolean, upgradedToImmediate = false) => {
    if (!onCommit) return;
    const parts = splitSqlStatements(sql);
    for (const part of parts) {
      if (upgradedToImmediate || BEGIN_IMMEDIATE_SQL.test(part)) {
        txImmediate = true;
        continue;
      }
      if (BEGIN_DEFERRED_SQL.test(part)) {
        txImmediate = false;
        continue;
      }
      let match = SAVEPOINT_SQL.exec(part);
      if (match) {
        savepoints.push({ name: normalizeSavepointName(match[1]!), hadPendingWrite: pendingWrite });
        continue;
      }
      match = ROLLBACK_TO_SQL.exec(part);
      if (match) {
        const target = normalizeSavepointName(match[1]!);
        for (let i = savepoints.length - 1; i >= 0; i--) {
          if (savepoints[i]!.name === target) {
            pendingWrite = savepoints[i]!.hadPendingWrite;
            savepoints.length = i + 1;
            break;
          }
        }
        continue;
      }
      match = RELEASE_SQL.exec(part);
      if (match) {
        const target = normalizeSavepointName(match[1]!);
        for (let i = savepoints.length - 1; i >= 0; i--) {
          if (savepoints[i]!.name === target) {
            savepoints.length = i;
            break;
          }
        }
        continue;
      }
      if (ROLLBACK_SQL.test(part)) {
        savepoints.length = 0;
        pendingWrite = false;
        txImmediate = false;
        continue;
      }
      if (COMMIT_SQL.test(part)) {
        savepoints.length = 0;
        txImmediate = false;
        continue;
      }
      if (EXEC_DDL_SQL.test(part) || (dmlChanged && EXEC_DML_SQL.test(part))) {
        pendingWrite = true;
      }
    }
    if (!database.isTransaction) {
      savepoints.length = 0;
      txImmediate = false;
      txSeqBaseline = null;
      txDataVersion = null;
      if (pendingWrite) {
        pendingWrite = false;
        onCommit();
      }
    }
  };
  const wrapStatement = (statement: ReturnType<DatabaseSync["prepare"]>, sql: string) => {
    const nativeRun = statement.run;
    const nativeGet = statement.get;
    const nativeAll = statement.all;
    const isWriteSql = Boolean(onCommit && WRITE_STMT_SQL.test(sql));
    const isInsertSql = Boolean(onCommit && INSERT_STMT_SQL.test(sql));
    const isIgnorableInsert = Boolean(onCommit && IGNORABLE_INSERT_SQL.test(sql));
    const wrapMethod = (fn: (...args: unknown[]) => unknown, kind: "run" | "get" | "all") => (...args: unknown[]) => {
      // INSERT OR IGNORE / ON CONFLICT DO NOTHING on an AUTOINCREMENT table can advance
      // sqlite_sequence and commit a WAL frame while reporting changes=0 or empty RETURNING
      // (#5191). Never read sqlite_sequence before a statement inside a deferred transaction:
      // use the baseline captured before BEGIN/SAVEPOINT so no premature WAL snapshot opens.
      const checkSequence = isIgnorableInsert && !(database.isTransaction && pendingWrite);
      const canReadSeqBefore = checkSequence && (!database.isTransaction || txImmediate);
      const seqBefore = canReadSeqBefore
        ? readSequenceSum()
        : (checkSequence ? txSeqBaseline : null);
      const result = context.getStore()?.active
        ? retry(() => Reflect.apply(fn, statement, args))
        : Reflect.apply(fn, statement, args);
      if (onCommit) {
        let rowChanged = false;
        if (kind === "run") {
          rowChanged = Boolean(
            result && typeof result === "object" &&
            Number((result as { changes?: number | bigint }).changes ?? 0) > 0,
          );
        } else if (isWriteSql) {
          rowChanged = kind === "get" ? result !== undefined : Array.isArray(result) && result.length > 0;
        }
        if (rowChanged) {
          recordWrite(isInsertSql);
        } else if (checkSequence && sequenceAdvanced(seqBefore)) {
          recordWrite(true);
        }
      }
      return result;
    };
    const wrappedRun = typeof nativeRun === "function" ? wrapMethod(nativeRun as (...args: unknown[]) => unknown, "run") : undefined;
    const wrappedGet = typeof nativeGet === "function" ? wrapMethod(nativeGet as (...args: unknown[]) => unknown, "get") : undefined;
    const wrappedAll = typeof nativeAll === "function" ? wrapMethod(nativeAll as (...args: unknown[]) => unknown, "all") : undefined;
    return new Proxy(statement, {
      get(stmt, member) {
        if (member === "run" && wrappedRun && stmt.run === nativeRun) return wrappedRun;
        if (member === "get" && wrappedGet && stmt.get === nativeGet) return wrappedGet;
        if (member === "all" && wrappedAll && stmt.all === nativeAll) return wrappedAll;
        const value = Reflect.get(stmt, member, stmt);
        if (typeof value !== "function") return value;
        if (member === "run" || member === "get" || member === "all") {
          return wrapMethod(value as (...args: unknown[]) => unknown, member);
        }
        return value.bind(stmt);
      },
    });
  };
  const makePrepare = (fn: DatabaseSync["prepare"]) => {
    const bound = fn.bind(database);
    return (sql: string) => wrapStatement(bound(sql), sql);
  };
  const makeExec = (fn: DatabaseSync["exec"]) => {
    const bound = fn.bind(database);
    return (sql: string) => {
      const startsTx = !database.isTransaction && /^\s*(?:BEGIN|SAVEPOINT)\b/i.test(sql);
      if (startsTx) refreshCommittedSeqBeforeTx();
      // A deferred read transaction cannot wait out a write-lock upgrade: SQLite skips its
      // busy handler (and a committed competing writer can invalidate the read snapshot).
      // Runner frames intend to persist state. Acquire write intent before any reads, so
      // contention happens at a replayable boundary, before transaction side effects.
      if (context.getStore()?.active && /^\s*BEGIN(?: DEFERRED)?(?: TRANSACTION)?\s*;?\s*$/i.test(sql)) {
        const result = retry(() => bound("BEGIN IMMEDIATE"));
        finishExec(sql, false, true);
        return result;
      }
      const savepoint = context.getStore()?.active && /^\s*SAVEPOINT\s+([a-z_][a-z0-9_]*)\s*;?\s*$/i.exec(sql);
      if (savepoint) {
        bound(sql);
        try {
          // A root SAVEPOINT also starts deferred. Acquire main-database write intent
          // before its caller can read, without changing RELEASE/ROLLBACK semantics or
          // introducing a hidden enclosing transaction. Zero matched rows means no row
          // changes or trigger execution. Nested savepoints retain the existing write lock.
          retry(() => database.prepare("UPDATE runners SET runner_id=runner_id WHERE 0").run());
        } catch (error) {
          // Callers open their savepoint before entering their own try/catch. If admission
          // fails here, restore the caller's transaction state ourselves.
          bound(`ROLLBACK TO ${savepoint[1]}; RELEASE ${savepoint[1]}`);
          txSeqBaseline = null;
          txDataVersion = null;
          throw error;
        }
        finishExec(sql, false);
        return;
      }
      const checkDml = Boolean(onCommit && EXEC_DML_SQL.test(sql));
      // SELECT total_changes() reads no table and starts no WAL read snapshot.
      const changesBefore = checkDml ? readTotalChanges() : 0;
      const checkSeq = Boolean(checkDml && IGNORABLE_INSERT_SQL.test(sql));
      const seqBefore = checkSeq
        ? ((!database.isTransaction || txImmediate) ? readSequenceSum() : txSeqBaseline)
        : null;
      const result = /^\s*(?:BEGIN(?: IMMEDIATE)?|COMMIT)\s*;?\s*$/i.test(sql)
        ? retry(() => bound(sql))
        : bound(sql);
      const rowChanged = checkDml && readTotalChanges() !== changesBefore;
      if (rowChanged && /\bINSERT\b/i.test(sql)) seqDirty = true;
      const seqChanged = !rowChanged && checkSeq && sequenceAdvanced(seqBefore);
      if (seqChanged) seqDirty = true;
      finishExec(sql, rowChanged || seqChanged);
      return result;
    };
  };
  const nativePrepare = database.prepare;
  const nativeExec = database.exec;
  const prepare = typeof nativePrepare === "function" ? makePrepare(nativePrepare) : undefined;
  const exec = typeof nativeExec === "function" ? makeExec(nativeExec) : undefined;
  return new Proxy(database, {
    get(target, key) {
      if (key === "prepare") {
        if (prepare && target.prepare === nativePrepare) return prepare;
        if (typeof target.prepare === "function") return makePrepare(target.prepare);
      }
      if (key === "exec") {
        if (exec && target.exec === nativeExec) return exec;
        if (typeof target.exec === "function") return makeExec(target.exec);
      }
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
