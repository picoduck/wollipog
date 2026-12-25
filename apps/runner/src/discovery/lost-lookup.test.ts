import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { Worker } from "node:worker_threads";
import { discoverAgents } from "./discover.js";
import { resolveNativeClaudeGitBash } from "./claude-code.js";
import { resolveNativeCandidates } from "./resolve.js";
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

test("a lookup that a signal ended does not say that a harness is missing", {
  skip: process.platform === "win32" && "the login shell is a POSIX lookup", timeout: 60_000,
}, async (t) => {
  const home = mkdtempSync(join(tmpdir(), "wollipog-killed-lookup-"));
  const { HOME, PATH } = process.env;
  t.after(() => { Object.assign(process.env, { HOME, PATH }); rmSync(home, { recursive: true, force: true }); });
  Object.assign(process.env, { HOME: home, PATH: home });
  writeFileSync(join(home, ".profile"), "kill -9 $$\n");
  // A name that no other test looked up, so there is no earlier answer.
  let lost = false;
  assert.deepEqual(await resolveNativeCandidates("wollipog-killed-lookup", undefined, () => { lost = true; }), []);
  assert.equal(lost, true);

  const bin = join(home, "bin"), found = join(bin, "wollipog-found-lookup");
  mkdirSync(bin);
  writeFileSync(found, "#!/bin/sh\n", { mode: 0o755 });
  writeFileSync(join(home, ".profile"), `PATH="$PATH:${bin}"\n`);
  const paths = async () => (await resolveNativeCandidates("wollipog-found-lookup")).map((candidate) => candidate.path);
  assert.deepEqual(await paths(), [found]);
  writeFileSync(join(home, ".profile"), "kill -9 $$\n");
  assert.deepEqual(await paths(), [found], "what it answered last is still inspected");
  rmSync(found);
  assert.deepEqual(await paths(), [], "and is not trusted when it is gone");
});

test("a lost lookup for Git Bash is reported as lost", async () => {
  const probe = (outcome: ProbeReport["outcome"]): ProbeReport => ({ outcome, exitCode: outcome === "completed" ? 1 : null, executionMs: 0, deliveryDelayMs: 0 });
  for (const outcome of ["worker_failed", "completed"] as const) {
    let lost = false;
    assert.equal(await resolveNativeClaudeGitBash({ platform: "win32", env: {}, exists: () => false, onLost: () => { lost = true; },
      exec: async () => ({ code: 1, stdout: "", stderr: "", probe: probe(outcome) }) }), undefined);
    assert.equal(lost, outcome === "worker_failed");
  }
});
