import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { spawnSync } from "@wollipog/test-support/bounded-child-process";
import { SessionManager } from "./session-manager.js";
import { SessionStore, type SessionMeta } from "./session-store.js";
import { buildBwrapArgs } from "./spawn.js";

function row(sessionId: string, repoPath: string): SessionMeta {
  return { sessionId, agentId: "codex", workspaceId: "workspace", repoPath, worktreePath: null,
    driver: "codex-app-server", command: "codex", args: [], env: { XDG_RUNTIME_DIR: "/run/user/1000" },
    agentSessionId: null, context: { kind: "native" }, status: "idle", title: "runtime", config: {},
    tokensIn: 0, tokensOut: 0, costUsd: 0, preview: null, pendingApproval: null, seq: 0, createdAt: 1, updatedAt: 1 };
}

test("real bwrap runtime is writable while the inherited host runtime stays read-only", {
  skip: process.platform !== "linux" || ((spawnSync("bwrap", ["--version"]).error as NodeJS.ErrnoException | undefined)?.code === "ENOENT"
    ? "bwrap unavailable" : false),
}, () => {
  // Outside /tmp: the production namespace deliberately overlays /tmp with a private tmpfs.
  mkdirSync(join(process.cwd(), ".agents/tmp"), { recursive: true });
  const root = mkdtempSync(join(process.cwd(), ".agents/tmp/bwrap-runtime-"));
  const store = new SessionStore(root);
  const repository = join(root, "repo");
  mkdirSync(repository);
  const session = row("s", repository);
  store.create(session);
  const manager = new SessionManager(() => {}, () => {}, store, "runner");
  try {
    const directory = manager.prepareRuntimeDirectory(session)!;
    const userRuntime = `/run/user/${process.getuid!()}`;
    const hostRuntime = existsSync(userRuntime) ? userRuntime : "/run/user";
    assert.ok(existsSync(hostRuntime), "host runtime must exist to prove its read-only mount");
    const args = buildBwrapArgs({ command: process.execPath, cwd: repository, args: ["-e", `
      const fs = require('node:fs');
      fs.writeFileSync(process.env.XDG_RUNTIME_DIR + '/lock', 'ok');
      try { fs.writeFileSync(process.argv[1] + '/wollipog-runtime-probe', 'no'); process.exit(2); }
      catch (error) { if (error.code !== 'EROFS') throw error; }
    `, hostRuntime] }, { backend: "bwrap", command: "bwrap", args: [], network: "deny",
      writableBinds: [{ source: directory, target: directory }] });
    const result = spawnSync("bwrap", args, { env: { ...process.env, XDG_RUNTIME_DIR: directory }, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(existsSync(join(directory, "lock")), true);
  } finally { manager.shutdownAll(); rmSync(root, { recursive: true, force: true }); }
});
