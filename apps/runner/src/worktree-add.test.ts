import assert from "node:assert/strict";
import { execFile as callbackExecFile } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { addWorktree } from "./worktree-add.js";
import { WORKTREE_LIST_ENV } from "./worktree-list.js";

const execFile = promisify(callbackExecFile);
async function git(cwd: string, args: string[]): Promise<string> {
  return (await execFile("git", ["-C", cwd, ...args], {
    encoding: "utf8", env: { ...process.env, ...WORKTREE_LIST_ENV }, timeout: 10_000,
  })).stdout;
}

async function fixture(body: (f: { root: string; repo: string; path: string; peer: string; target: string; old: string }) => Promise<void>): Promise<void> {
  const root = mkdtempSync(join(tmpdir(), "wt-add-"));
  const repo = join(root, "repo");
  try {
    await execFile("git", ["init", "-q", "--initial-branch=main", repo]);
    await git(repo, ["config", "user.name", "Test"]);
    await git(repo, ["config", "user.email", "test@example.invalid"]);
    writeFileSync(join(repo, "tracked.txt"), "old\n");
    await git(repo, ["add", "."]);
    await git(repo, ["commit", "-qm", "old"]);
    const old = (await git(repo, ["rev-parse", "HEAD"])).trim();
    writeFileSync(join(repo, "tracked.txt"), "target\n");
    await git(repo, ["commit", "-qam", "target"]);
    const target = (await git(repo, ["rev-parse", "HEAD"])).trim();
    const peer = join(repo, ".git", "worktrees", "registering");
    mkdirSync(peer, { recursive: true });
    writeFileSync(join(peer, "HEAD"), `${target}\n`);
    writeFileSync(join(peer, "gitdir"), `${join(root, "peer", ".git")}\n`);
    writeFileSync(join(peer, "locked"), "initializing\n");
    writeFileSync(join(peer, "commondir"), "");
    await body({ root, repo, path: join(root, "dest"), peer, target, old });
  } finally { rmSync(root, { recursive: true, force: true }); }
}

test("healthy add executes no inspection commands", async () => {
  let calls = 0;
  const args = ["worktree", "add", "--detach", "dest", "HEAD"];
  assert.deepEqual(await addWorktree({ cwd: "unused", path: "dest", target: "HEAD", args,
    run: async (actual) => { assert.equal(actual, args); calls++; return ""; },
    git: async () => assert.fail("healthy path must not inspect Git"),
  }), { branchPreexisted: false });
  assert.equal(calls, 1);
});

for (const otherWriter of ["same", "different"] as const) {
  test(`-b retains a ref another writer recreates at a ${otherWriter} commit`, async () => fixture(async (f) => {
    let first: unknown;
    let runs = 0;
    let preserved = false;
    const operation = addWorktree({ cwd: f.repo, path: f.path, target: f.target, branch: "topic",
      args: ["worktree", "add", "--no-checkout", "-b", "topic", f.path, f.target], git,
      preserveBranch: () => { preserved = true; },
      run: async (args) => {
        runs++;
        if (runs > 1) { assert.equal(preserved, true); assert.ok(!args.includes("-b")); assert.ok(!args.includes("-B")); }
        try { return await git(f.repo, args); }
        catch (error) {
          first ??= error;
          writeFileSync(join(f.peer, "commondir"), "../..\n");
          await git(f.repo, ["update-ref", "-d", "refs/heads/topic"]);
          await git(f.repo, ["update-ref", "refs/heads/topic", otherWriter === "same" ? f.target : f.old]);
          throw error;
        }
      },
    });
    if (otherWriter === "same") {
      assert.equal((await operation).branchPreexisted, true);
      assert.equal(runs, 2);
    } else {
      await assert.rejects(operation, (error) => error === first);
      assert.equal(runs, 1);
      assert.equal(existsSync(f.path), false);
    }
    assert.equal((await git(f.repo, ["rev-parse", "topic"])).trim(), otherWriter === "same" ? f.target : f.old);
  }));
}

for (const observed of ["old", "absent"] as const) {
  test(`-B never overwrites a concurrent writer after observing ${observed}`, async () => fixture(async (f) => {
    if (observed === "old") await git(f.repo, ["branch", "topic", f.old]);
    const other = (await git(f.repo, ["commit-tree", `${f.target}^{tree}`, "-p", f.target, "-m", "other writer"])).trim();
    const original = Object.assign(new Error("first Git failure"), { stderr: `fatal: failed to read ${join(f.peer, "commondir")}: Success\n` });
    let runs = 0;
    let observedRef = false;
    await assert.rejects(addWorktree({ cwd: f.repo, path: f.path, branch: "topic", target: f.target,
      args: ["worktree", "add", "--no-checkout", "-B", "topic", f.path, f.target],
      git: async (cwd, args) => {
        const result = await git(cwd, args);
        if (args[0] === "for-each-ref") {
          observedRef = true;
          // A different writer advances/creates the branch after our last read.
          await git(f.repo, ["update-ref", "refs/heads/topic", other]);
        }
        return result;
      },
      run: async (args) => {
        if (++runs === 1) throw original;
        assert.ok(!args.includes("-B"), "a -B retry would overwrite the concurrent tip");
        return git(f.repo, args);
      },
    }), (error) => error === original);
    assert.equal(observedRef, true);
    assert.equal(runs, observed === "old" ? 1 : 2);
    assert.equal((await git(f.repo, ["rev-parse", "topic"])).trim(), other);
  }));
}

test("a branch that moves before the recovered add fails HEAD verification without resetting it", async () => fixture(async (f) => {
  let first: unknown;
  let runs = 0;
  await assert.rejects(addWorktree({ cwd: f.repo, path: f.path, branch: "topic", target: f.target,
    args: ["worktree", "add", "--no-checkout", "-b", "topic", f.path, f.target], git,
    run: async (args) => {
      if (++runs > 1) await git(f.repo, ["update-ref", "refs/heads/topic", f.old]);
      try { return await git(f.repo, args); }
      catch (error) { first ??= error; writeFileSync(join(f.peer, "commondir"), "../..\n"); throw error; }
    },
  }), (error) => error === first);
  assert.equal((await git(f.repo, ["rev-parse", "topic"])).trim(), f.old);
  assert.equal(runs, 2);
}));

test("accepted remote-DWIM limit retains a recreated ref and rejects a different resulting HEAD", async () => fixture(async (f) => {
  await git(f.repo, ["remote", "add", "origin", join(f.root, "unused.git")]);
  await git(f.repo, ["update-ref", "refs/remotes/origin/topic", f.old]);
  let first: unknown;
  let runs = 0;
  let preserved = false;
  await assert.rejects(addWorktree({ cwd: f.repo, path: f.path, branch: "topic", target: f.target,
    args: ["worktree", "add", "--no-checkout", "-b", "topic", f.path, f.target], git,
    preserveBranch: () => { preserved = true; },
    run: async (args) => {
      if (++runs > 1) await git(f.repo, ["update-ref", "-d", "refs/heads/topic"]);
      try { return await git(f.repo, args); }
      catch (error) { first ??= error; writeFileSync(join(f.peer, "commondir"), "../..\n"); throw error; }
    },
  }), (error) => error === first);
  assert.equal(preserved, true);
  assert.equal((await git(f.repo, ["rev-parse", "topic"])).trim(), f.old);
}));

test("exhaustion is bounded, preserves first error, and retains the ambiguous branch", async () => fixture(async (f) => {
  let first: unknown;
  let runs = 0;
  let preserved = false;
  await assert.rejects(addWorktree({ cwd: f.repo, path: f.path, branch: "topic", target: f.target,
    args: ["worktree", "add", "--no-checkout", "-b", "topic", f.path, f.target], git,
    preserveBranch: () => { preserved = true; },
    run: async (args) => { runs++; try { return await git(f.repo, args); } catch (error) { first ??= error; throw error; } },
  }), (error) => error === first);
  assert.equal(runs, 21);
  assert.equal(preserved, true);
  assert.equal((await git(f.repo, ["rev-parse", "topic"])).trim(), f.target);
  assert.equal(existsSync(f.path), false);
  assert.deepEqual(readdirSync(join(f.repo, ".git", "worktrees")), ["registering"]);
}));

for (const obstacle of ["corrupt", "directory", "registration", "unrelated"] as const) {
  test(`${obstacle} failure is never repeated`, async () => fixture(async (f) => {
    if (obstacle === "corrupt") writeFileSync(join(f.peer, "commondir"), "corrupt\n");
    if (obstacle === "directory") mkdirSync(f.path);
    if (obstacle === "registration") writeFileSync(join(f.peer, "gitdir"), `${join(f.path, ".git")}\n`);
    const original = Object.assign(new Error("original"), { stderr: obstacle === "unrelated"
      ? "fatal: invalid reference: missing\n" : `fatal: failed to read ${join(f.peer, "commondir")}: Success\n` });
    let runs = 0;
    await assert.rejects(addWorktree({ cwd: f.repo, path: f.path, target: f.target,
      args: ["worktree", "add", "--detach", f.path, f.target], git,
      run: async () => { runs++; throw original; },
    }), (error) => error === original);
    assert.equal(runs, 1);
  }));
}

test("-B recovery after its transaction hook registers a peer runs post-checkout once", { skip: process.platform === "win32" }, async () => fixture(async (f) => {
  rmSync(f.peer, { recursive: true });
  await git(f.repo, ["branch", "topic", f.old]);
  const log = join(f.root, "hooks.log");
  const hook = join(f.repo, ".git", "hooks", "reference-transaction");
  // The committed hook deterministically inserts the peer AFTER -B resets topic.
  const shellQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
  writeFileSync(hook, `#!/bin/sh\nif [ "$1" = committed ] && [ ! -d ${shellQuote(f.peer)} ]; then\nmkdir -p ${shellQuote(f.peer)}\nprintf '%s\\n' ${shellQuote(f.target)} > ${shellQuote(join(f.peer, "HEAD"))}\nprintf '%s\\n' ${shellQuote(join(f.root, "peer", ".git"))} > ${shellQuote(join(f.peer, "gitdir"))}\nprintf 'initializing\\n' > ${shellQuote(join(f.peer, "locked"))}\n: > ${shellQuote(join(f.peer, "commondir"))}\nprintf 'branch transaction\\n' >> ${shellQuote(log)}\nfi\n`);
  chmodSync(hook, 0o700);
  const post = join(f.repo, ".git", "hooks", "post-checkout");
  writeFileSync(post, `#!/bin/sh\nprintf 'post-checkout\\n' >> ${shellQuote(log)}\n`);
  chmodSync(post, 0o700);
  let runs = 0;
  const result = await addWorktree({ cwd: f.repo, path: f.path, branch: "topic", target: f.target,
    args: ["worktree", "add", "-B", "topic", f.path, f.target], git,
    run: async (args) => {
      runs++;
      try { return await git(f.repo, args); }
      catch (error) { writeFileSync(join(f.peer, "commondir"), "../..\n"); throw error; }
    },
  });
  assert.equal(runs, 2);
  assert.equal(result.branchPreexisted, true);
  assert.equal(readFileSync(log, "utf8"), "branch transaction\npost-checkout\n");
  assert.equal((await git(f.path, ["symbolic-ref", "HEAD"])).trim(), "refs/heads/topic");
}));

const translations = [
  (path: string) => `Arbeitsverzeichnis wird vorbereitet\nSchwerwiegend: Fehler beim Lesen von ${path}: Erfolg\n`,
  (path: string) => `Çalışma ağacı hazırlanıyor\nölümcül: ${path} okunamadı: Başarılı\n`,
  (path: string) => `작업 폴더 준비 중\n치명적: ${path}을(를) 읽는 데 실패했습니다: 성공\n`,
  (path: string) => `准备工作区\n致命错误：无法读取 ${path}: 成功\n`,
];

for (const absolute of [false, true]) {
  test(`symlinked repository recovers Git's real ${absolute ? "absolute" : "relative"} diagnostic`,
    { skip: process.platform === "win32" }, async () => fixture(async f => {
      const cwd = join(f.root, "alias");
      symlinkSync(f.repo, cwd, "dir");
      let runs = 0;
      const result = await addWorktree({ cwd, path: f.path, branch: "topic", target: f.target, git,
        args: [...(absolute ? [`--git-dir=${join(cwd, ".git")}`] : []),
          "worktree", "add", "-b", "topic", f.path, f.target],
        run: async args => {
          runs++;
          try { return await git(cwd, args); }
          catch (error) {
            const reported = absolute ? join(cwd, ".git", "worktrees", "registering", "commondir")
              : join(".git", "worktrees", "registering", "commondir");
            assert.ok(String((error as { stderr?: string }).stderr).includes(`failed to read ${reported}:`));
            writeFileSync(join(f.peer, "commondir"), "../..\n");
            throw error;
          }
        },
      });
      assert.equal(runs, 2);
      assert.equal(result.branchPreexisted, true);
      assert.equal((await git(f.path, ["rev-parse", "HEAD"])).trim(), f.target);
    }));
}
for (const [language, diagnostic] of translations.entries()) {
  for (const relativePath of [false, true]) {
    test(`translated add recovers (language ${language}, relative ${relativePath})`, async () => fixture(async (f) => {
      const peer = join(f.repo, ".git", "worktrees", "registering 'é 한글");
      renameSync(f.peer, peer);
      let runs = 0;
      const result = await addWorktree({ cwd: f.repo, path: f.path, branch: "topic", target: f.target,
        args: ["worktree", "add", "-b", "topic", f.path, f.target], git,
        run: async (args) => {
          runs++;
          try { return await git(f.repo, args); }
          catch (error) {
            writeFileSync(join(peer, "commondir"), "../..\n");
            const path = join(peer, "commondir");
            // Use Git's slash spelling on Windows, independently of node:path's join.
            const reported = (relativePath ? relative(f.repo, path) : path).replaceAll("\\", "/");
            throw Object.assign(error as object, { stderr: diagnostic(reported) });
          }
        },
      });
      assert.equal(runs, 2);
      assert.equal(result.branchPreexisted, true);
      assert.equal((await git(f.path, ["rev-parse", "HEAD"])).trim(), f.target);
    }));
  }
}

for (const obstacle of ["corrupt", "unrelated", "hook", "filter"] as const) {
  test(`translated ${obstacle} error mentioning commondir is not retried`, async () => fixture(async (f) => {
    if (obstacle === "corrupt") writeFileSync(join(f.peer, "commondir"), "corrupt\n");
    // Checkout hooks and filters run after the destination is created. Even an exact
    // translated diagnostic about an unfinished peer must not repeat that addition.
    if (obstacle === "hook" || obstacle === "filter") mkdirSync(f.path);
    const original = Object.assign(new Error("original"), {
      stderr: obstacle === "unrelated" ? `Fehler: ${join(f.peer, "commondir")} wird erwähnt\n`
        : translations[1]!(join(f.peer, "commondir")), code: 128,
    });
    let runs = 0;
    await assert.rejects(addWorktree({ cwd: f.repo, path: f.path, target: f.target,
      args: ["worktree", "add", "--detach", f.path, f.target], git,
      run: async () => { runs++; throw original; },
    }), error => error === original);
    assert.equal(runs, 1);
  }));
}

for (const source of ["hook", "filter"] as const) {
  test(`real ${source} failure mentioning a healthy commondir is not retried`, { skip: process.platform === "win32" },
    async () => fixture(async (f) => {
      writeFileSync(join(f.peer, "commondir"), "../..\n");
      const quote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
      const script = join(f.root, "fail-checkout");
      const log = join(f.root, "executed");
      writeFileSync(script, `#!/bin/sh\nprintf x >> ${quote(log)}\nprintf '%s' ${quote(translations[1]!(join(f.peer, "commondir")))} >&2\nexit 1\n`);
      chmodSync(script, 0o700);
      if (source === "hook") {
        writeFileSync(join(f.repo, ".git", "hooks", "post-checkout"), `#!/bin/sh\nexec ${quote(script)}\n`);
        chmodSync(join(f.repo, ".git", "hooks", "post-checkout"), 0o700);
      } else {
        writeFileSync(join(f.repo, ".gitattributes"), "tracked.txt filter=fail\n");
        await git(f.repo, ["add", ".gitattributes"]);
        await git(f.repo, ["commit", "-qm", "filter attribute"]);
        await git(f.repo, ["config", "filter.fail.smudge", quote(script)]);
        await git(f.repo, ["config", "filter.fail.required", "true"]);
      }
      let runs = 0;
      let first: unknown;
      await assert.rejects(addWorktree({ cwd: f.repo, path: f.path, target: "HEAD",
        args: ["worktree", "add", "--detach", f.path, "HEAD"], git,
        run: async args => {
          runs++;
          try { return await git(f.repo, args); }
          catch (error) { first ??= error; throw error; }
        },
      }), error => error === first);
      assert.equal(runs, 1);
      assert.ok(readFileSync(log, "utf8").length > 0);
    }));
}
