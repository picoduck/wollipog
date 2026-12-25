import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { Worker } from "node:worker_threads";
import { discoverAgents } from "./discover.js";
import { resolveNativeClaudeGitBash } from "./claude-code.js";
import type { ProbeReport } from "./probe-exec.js";

test("a lookup whose worker failed does not say that a harness is missing", {
  skip: process.platform === "win32" && "the login shell is a POSIX lookup", timeout: 60_000,
}, async (t) => {
  const home = mkdtempSync(join(tmpdir(), "wollipog-lost-lookup-"));
  const { HOME, PATH } = process.env;
  t.after(() => { Object.assign(process.env, { HOME, PATH }); rmSync(home, { recursive: true, force: true }); });
  // Only the login shell can still find anything, and it is slow.
  Object.assign(process.env, { HOME: home, PATH: home });
  const started = join(home, "started");
  writeFileSync(join(home, ".profile"), `echo x >> "${started}"; /bin/sleep 20\n`);
  const workers: Worker[] = [];
  const created = (worker: Worker) => { workers.push(worker); };
  process.on("worker", created);
  t.after(() => { process.off("worker", created); });
  const read = async () => {
    const agents = await discoverAgents();
    const find = (bin: string) => agents.find((agent) => agent.bin === bin && !agent.installation)!;
    return { codex: find("codex").codexAppServer!.failure!, claude: find("claude").claudeCode!.failure!, pi: find("pi").unavailableReason };
  };
  const lost = read();
  while (!existsSync(started)) await delay(25);
  await Promise.all(workers.map((worker) => worker.terminate()));
  const { codex, claude, pi } = await lost;
  assert.deepEqual([codex.code, codex.retryable, claude.code, claude.retryable], ["probe_failed", true, "probe_failed", true]);
  assert.doesNotMatch(`${codex.message} ${claude.message} ${pi}`, /install `|not installed|in time|timed out/iu);

  writeFileSync(join(home, ".profile"), "");
  const missing = await read();
  assert.notEqual(missing.codex.code, "probe_failed", "a lookup that was answered does say so");
  assert.notEqual(missing.claude.code, "probe_failed");
  assert.match(missing.pi!, /not installed/u);
});

test("a lost lookup for Git Bash is reported as lost", async () => {
  const probe = (outcome: ProbeReport["outcome"]): ProbeReport => ({ outcome, exitCode: null, executionMs: 0, deliveryDelayMs: 0 });
  for (const outcome of ["worker_failed", "completed"] as const) {
    let lost = false;
    assert.equal(await resolveNativeClaudeGitBash({ platform: "win32", env: {}, exists: () => false, onLost: () => { lost = true; },
      exec: async () => ({ code: 1, stdout: "", stderr: "", probe: probe(outcome) }) }), undefined);
    assert.equal(lost, outcome === "worker_failed");
  }
});
