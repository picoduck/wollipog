import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, beforeEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { validAntigravitySetupView, type AntigravitySetupView } from "@wollipog/protocol";
import { antigravityAgentDefinition } from "./antigravity-session.js";
import {
  advertisedAntigravityModels,
  antigravityCredentialContext,
  AntigravitySetupSupervisor,
  parseAntigravitySignInUrl,
  parseAntigravityVersion,
  type AntigravitySetupSupervisorOptions,
} from "./antigravity-setup.js";
import { executableTargetIdentity } from "./discovery/resolve.js";
import { spawnAgent, waitForPendingKills, type AgentProcess } from "./spawn.js";

// Every test runs Google's CLI as a credential-free fixture (fixtures/antigravity/fake-agy.mjs).
const FIXTURE = fileURLToPath(new URL("./fixtures/antigravity/fake-agy.mjs", import.meta.url));
const AMBIENT = { GEMINI_API_KEY: "fixture-key", AGY_ADC_AUTH: "true", GOOGLE_CLOUD_PROJECT: "fixture-project",
  GOOGLE_CLOUD_LOCATION: "us-central1", GOOGLE_API_KEY: "fixture-key", GOOGLE_GEMINI_BASE_URL: "https://example.invalid" };

let root: string;
let state: string;
let agy: string;
const supervisors: AntigravitySetupSupervisor[] = [];

before(() => {
  root = mkdtempSync(join(tmpdir(), "antigravity-setup-test-"));
  agy = join(root, "agy");
  writeFileSync(agy, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(FIXTURE)} "$@"\n`);
  chmodSync(agy, 0o755);
});

after(() => {
  for (const supervisor of supervisors) supervisor.shutdown();
  rmSync(root, { recursive: true, force: true });
  for (const name of [...Object.keys(AMBIENT), "FAKE_AGY_STATE", "FAKE_AGY_MODE"]) delete process.env[name];
});

beforeEach(() => {
  state = mkdtempSync(join(root, "state-"));
  process.env.FAKE_AGY_STATE = state;
  delete process.env.FAKE_AGY_MODE;
});

function mode(...modes: string[]): void {
  process.env.FAKE_AGY_MODE = modes.join(",");
}

function supervisor(options: Partial<AntigravitySetupSupervisorOptions> = {}): { setup: AntigravitySetupSupervisor; published: AntigravitySetupView[] } {
  const published: AntigravitySetupView[] = [];
  const setup = new AntigravitySetupSupervisor({
    dataDir: mkdtempSync(join(root, "data-")),
    platform: "linux",
    resolveExecutable: async () => agy,
    onUpdate: (view) => published.push(view),
    signInLinkTimeoutMs: 5_000,
    // A re-check after a timeout would otherwise outlive its test and run against the next one's
    // fixture state. Tests of the re-checks set their own delays.
    transientRetryDelaysMs: [],
    ...options,
  });
  supervisors.push(setup);
  return { setup, published };
}

async function until(setup: AntigravitySetupSupervisor, predicate: (view: AntigravitySetupView) => boolean, timeoutMs = 10_000): Promise<AntigravitySetupView> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const view = setup.current();
    if (predicate(view)) return view;
    if (Date.now() > deadline) throw new Error(`timed out waiting; last setup: ${JSON.stringify(view)}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

function assertAllValid(published: AntigravitySetupView[]): void {
  assert.ok(published.length > 0);
  for (const view of published) assert.ok(validAntigravitySetupView(view), `invalid published setup ${JSON.stringify(view)}`);
}

test("the credential context drops ambient keys, ADC and every Google Cloud setting", () => {
  const context = antigravityCredentialContext({ ...AMBIENT, GOOGLE_CLOUD_QUOTA_PROJECT: "q", HOME: "/home/fixture", PATH: "/usr/bin" });
  for (const name of [...Object.keys(AMBIENT), "GOOGLE_CLOUD_QUOTA_PROJECT", "GOOGLE_APPLICATION_CREDENTIALS"]) {
    assert.ok(context.scrubInheritedEnv.includes(name), `${name} is scrubbed`);
  }
  assert.ok(!context.scrubInheritedEnv.includes("HOME"));
  assert.ok(!context.scrubInheritedEnv.includes("PATH"));
  assert.deepEqual(context.env, {});
  assert.equal(context.credentialStore, "shared_os_keyring");
});

test("checks, sign-in and verification all run without ambient credentials", async () => {
  Object.assign(process.env, AMBIENT);
  try {
    const { setup } = supervisor();
    await setup.check();
    setup.startSignIn();
    const waiting = await until(setup, (view) => view.signIn?.status === "awaiting_code");
    assert.ok(setup.busyWithOperation(), "SSH migration must wait while the user signs in");
    setup.submitCode(waiting.signIn!.operationId, "FIXTURE-GOOD-CODE");
    await until(setup, (view) => view.signIn?.status === "succeeded");
  } finally {
    for (const name of Object.keys(AMBIENT)) delete process.env[name];
  }
  const records = readFileSync(join(state, "environments.jsonl"), "utf8").trim().split("\n")
    .map((line) => JSON.parse(line) as { label: string; present: string[]; home: string | null });
  assert.deepEqual([...new Set(records.map((record) => record.label))].sort(), ["acp", "login", "version"]);
  for (const record of records) {
    assert.deepEqual(record.present, [], `${record.label} saw ambient credentials`);
    // The runner user's own HOME (and so its keyring) is the shared credential context.
    assert.equal(record.home, process.env.HOME ?? null);
  }
});

test("a missing executable reports missing_runtime", async () => {
  const { setup, published } = supervisor({ resolveExecutable: async () => null });
  const view = await setup.check();
  assert.equal(view.status, "missing_runtime");
  assert.equal(view.executable, undefined);
  assert.throws(() => setup.startSignIn(), /not installed/);
  assertAllValid(published);
});

test("after a check finds no agy, discovery re-checks once agy reappears and the agent row returns", async () => {
  // dev-mini-1: ~/.local/bin/agy was a dangling symlink for 90 minutes. Once it was restored the
  // setup still said missing_runtime, so restarting a session failed with "unknown agent" until
  // someone pressed Check Again.
  let found: string | null = null;
  let lookups = 0;
  const { setup, published } = supervisor({ resolveExecutable: async () => { lookups += 1; return found; } });
  assert.equal((await setup.check()).status, "missing_runtime");
  const settled = published.length;

  // Still missing: the pass only looks; it neither publishes Checking nor changes the setup.
  assert.equal(await setup.recheckIfRuntimeAppeared(), undefined);
  assert.equal(lookups, 2);
  assert.equal(published.length, settled);
  assert.equal(setup.current().status, "missing_runtime");

  found = agy;
  const view = await setup.recheckIfRuntimeAppeared();
  assert.ok(view);
  assert.notEqual(view.status, "missing_runtime");
  assert.equal(view.executable?.path, agy);
  assert.ok(antigravityAgentDefinition(setup.current(), antigravityCredentialContext({}), { mode: "provider", network: "inherit" }));
  assertAllValid(published);
});

test("a re-check in flight when the runner shuts down starts no agy afterwards", async () => {
  let lookups = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let launches = 0;
  const { setup } = supervisor({
    resolveExecutable: async () => {
      lookups += 1;
      if (lookups === 1) return null;
      if (lookups === 3) await gate; // the check's own PATH lookup, after the probe found agy
      return agy;
    },
    spawn: ((...args: Parameters<typeof spawnAgent>) => { launches += 1; return spawnAgent(...args); }) as typeof spawnAgent,
  });
  assert.equal((await setup.check()).status, "missing_runtime");
  const recheck = setup.recheckIfRuntimeAppeared();
  while (lookups < 3) await new Promise((resolve) => setTimeout(resolve, 5));
  setup.shutdown();
  release();
  await recheck;
  assert.equal(launches, 0);
});

test("shutdown hands an agy probe that is still running to the runner's kill drain", async () => {
  writeFileSync(join(state, "hang-next-version"), "");
  const children: AgentProcess[] = [];
  const { setup } = supervisor({
    versionTimeoutMs: 60_000,
    spawn: ((...args: Parameters<typeof spawnAgent>) => {
      const child = spawnAgent(...args);
      children.push(child);
      return child;
    }) as typeof spawnAgent,
  });
  const check = setup.check();
  while (children.length === 0) await new Promise((resolve) => setTimeout(resolve, 5));
  const [probe] = children;
  const closed = new Promise<void>((resolve) => probe!.once("close", () => resolve()));
  setup.shutdown();
  assert.equal(await waitForPendingKills(10_000), true);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const outcome = await Promise.race([
    closed.then(() => "closed"),
    new Promise<string>((resolve) => { timer = setTimeout(() => resolve("still running"), 10_000); }),
  ]);
  clearTimeout(timer);
  assert.equal(outcome, "closed");
  await check;
});

test("discovery leaves any setup but missing_runtime to its own checks", async () => {
  let lookups = 0;
  const { setup, published } = supervisor({ resolveExecutable: async () => { lookups += 1; return agy; } });
  const view = await setup.check();
  assert.notEqual(view.status, "missing_runtime");
  const before = { lookups, published: published.length };
  assert.equal(await setup.recheckIfRuntimeAppeared(), undefined);
  assert.deepEqual({ lookups, published: published.length }, before);
});

test("an unsupported platform reports guidance without running anything", async () => {
  let resolved = false;
  const { setup } = supervisor({ platform: "win32", resolveExecutable: async () => { resolved = true; return agy; } });
  const view = await setup.check();
  assert.equal(view.status, "unsupported");
  assert.equal(view.failure, "unsupported_platform");
  assert.equal(resolved, false);
});

test("a signed-out executable may still delete a conversation, but nothing may launch a session (#5541)", async () => {
  const { setup } = supervisor();
  assert.equal(setup.acquireCleanupTarget(), null, "nothing is checked yet");
  assert.equal((await setup.check()).status, "sign_in_required");
  assert.equal(setup.acquireLaunchTarget(), null);
  const signedOut = setup.acquireCleanupTarget()!;
  assert.deepEqual([signedOut.command, signedOut.version, signedOut.targetIdentity], [agy, setup.current().executable!.version, executableTargetIdentity(agy)]);
  signedOut.release();
  writeFileSync(join(state, "signed-in"), "fixture");
  assert.equal((await setup.check()).status, "ready");
  const [cleanup, launch] = [setup.acquireCleanupTarget()!, setup.acquireLaunchTarget()!];
  assert.deepEqual([cleanup.command, cleanup.targetIdentity], [launch.command, launch.targetIdentity], "what a session would launch");
  cleanup.release();
  launch.release();
  mode("version_fail");
  await setup.check();
  assert.equal(setup.acquireCleanupTarget(), null, "an executable whose version can't be read runs nothing");
});

test("a working runtime without a sign-in reports sign_in_required", async () => {
  const { setup, published } = supervisor();
  assert.equal(setup.current().status, "checking");
  const view = await setup.check();
  assert.equal(view.status, "sign_in_required");
  assert.deepEqual(view.executable, { path: agy, version: "1.4.2", source: "path" });
  assert.equal(view.models, undefined);
  assert.equal(published[0]?.status, "checking");
  assertAllValid(published);
});

test("remote sign-in reaches ready only after the access check, and keeps the code out of every view", async () => {
  const { setup, published } = supervisor();
  await setup.check();
  const started = setup.startSignIn();
  assert.match(started.signIn!.operationId, /^agy_login_/u);
  assert.throws(() => setup.startSignIn(), /already running/);
  const waiting = await until(setup, (view) => view.signIn?.status === "awaiting_code");
  // Trailing sentence punctuation is not part of the link.
  assert.equal(waiting.signIn!.verificationUrl,
    "https://accounts.google.com/o/oauth2/v2/auth?client_id=fixture-client&state=fixture-state");
  const submitted = setup.submitCode(waiting.signIn!.operationId, "  FIXTURE-GOOD-CODE  ");
  assert.equal(submitted.signIn!.status, "waiting_for_provider");
  assert.equal(submitted.signIn!.verificationUrl, undefined);
  const ready = await until(setup, (view) => view.signIn?.status === "succeeded");
  assert.equal(ready.status, "ready");
  assert.deepEqual(ready.models, [{ id: "fixture-pro", name: "Fixture Pro" }, { id: "fixture-flash", name: "Fixture Flash" }]);
  assert.ok(published.some((view) => view.signIn?.status === "verifying"));
  assert.ok(!JSON.stringify(published).includes("FIXTURE-GOOD-CODE"));
  assertAllValid(published);
});

test("a rejected or expired code fails the sign-in and never reports success", async () => {
  const { setup, published } = supervisor();
  await setup.check();
  setup.startSignIn();
  const waiting = await until(setup, (view) => view.signIn?.status === "awaiting_code");
  setup.submitCode(waiting.signIn!.operationId, "FIXTURE-WRONG-CODE");
  const failed = await until(setup, (view) => view.signIn?.status === "failed");
  assert.equal(failed.signIn!.failure, "not_completed");
  assert.equal(failed.status, "sign_in_required");
  assert.ok(!published.some((view) => view.status === "ready" || view.signIn?.status === "succeeded"));
  assert.ok(!JSON.stringify(published).includes("FIXTURE-WRONG-CODE"));
});

test("the Antigravity catalog uses confirmed per-model effort choices and degrades to no choices", async () => {
  writeFileSync(join(state, "signed-in"), "fixture");
  let row: ReturnType<typeof antigravityAgentDefinition> = null;
  const { setup } = supervisor({ onUpdate: (view, modelEfforts) => {
    assert.ok(validAntigravitySetupView(view), "the setup wire view remains compatible");
    row = antigravityAgentDefinition(view, antigravityCredentialContext({}),
      { mode: "provider", network: "inherit" }, true, modelEfforts);
  } });
  const pro = { id: "fixture-pro", displayName: "Fixture Pro" };
  const flash = { id: "fixture-flash", displayName: "Fixture Flash" };
  const choices = () => row?.capabilities;

  mode("model_specific_efforts");
  assert.equal((await setup.check()).status, "ready");
  assert.deepEqual(choices()?.models, [
    { ...pro, efforts: ["low", "medium", "high", "xhigh"] },
    { ...flash, efforts: ["quick", "adaptive"] },
  ]);
  assert.deepEqual(choices()?.effortLevels, [], "never use one model's efforts as the agent-wide list");
  const calls = readFileSync(join(state, "calls.jsonl"), "utf8").trim().split("\n")
    .map((line) => JSON.parse(line) as { method: string; configId?: string; value?: string });
  assert.deepEqual(calls.filter((call) => call.configId === "model").map((call) => call.value),
    ["fixture-flash", "fixture-pro"], "the probe restores the original model");
  assert.ok(!calls.some((call) => call.method === "session/prompt"));

  mode("model_switch_unconfirmed");
  assert.equal((await setup.check()).status, "ready");
  assert.deepEqual(choices()?.models, [{ ...pro, efforts: ["low", "medium", "high", "xhigh"] }, flash]);

  mode("efforts_unavailable");
  assert.equal((await setup.check()).status, "ready");
  assert.deepEqual(choices()?.models, [pro, flash], "a later incomplete check clears stale choices");
});

test("a zero exit is not success: an unconfirmed sign-in fails as not_verified", async () => {
  mode("login_exit0_unverified");
  const { setup, published } = supervisor();
  await setup.check();
  setup.startSignIn();
  const waiting = await until(setup, (view) => view.signIn?.status === "awaiting_code");
  setup.submitCode(waiting.signIn!.operationId, "FIXTURE-GOOD-CODE");
  const failed = await until(setup, (view) => view.signIn?.status === "failed");
  assert.equal(failed.signIn!.failure, "not_verified");
  assert.equal(failed.status, "sign_in_required");
  assert.ok(!published.some((view) => view.status === "ready"));
});

test("a sign-in that prints no link fails as link_unavailable", async () => {
  mode("login_no_link");
  const { setup } = supervisor({ signInLinkTimeoutMs: 300 });
  await setup.check();
  setup.startSignIn();
  const failed = await until(setup, (view) => view.signIn?.status === "failed");
  assert.equal(failed.signIn!.failure, "link_unavailable");
});

test("cancel stops the sign-in, and a retry starts a new one", async () => {
  const { setup } = supervisor();
  await setup.check();
  const first = setup.startSignIn().signIn!.operationId;
  await until(setup, (view) => view.signIn?.status === "awaiting_code");
  const cancelled = setup.cancelSignIn(first);
  assert.equal(cancelled.signIn!.status, "cancelled");
  assert.equal(cancelled.signIn!.verificationUrl, undefined);
  assert.throws(() => setup.submitCode(first, "FIXTURE-GOOD-CODE"), /not waiting/);
  assert.throws(() => setup.cancelSignIn(first), /no longer running/);
  const retry = setup.startSignIn().signIn!;
  assert.notEqual(retry.operationId, first);
  const waiting = await until(setup, (view) => view.signIn?.status === "awaiting_code");
  setup.submitCode(waiting.signIn!.operationId, "FIXTURE-GOOD-CODE");
  const ready = await until(setup, (view) => view.signIn?.status === "succeeded");
  assert.equal(ready.status, "ready");
});

test("a sign-in that outlives its window times out", async () => {
  const { setup } = supervisor({ signInTimeoutMs: 300 });
  await setup.check();
  setup.startSignIn();
  const timedOut = await until(setup, (view) => view.signIn?.status === "timed_out");
  assert.equal(timedOut.status, "sign_in_required");
});

test("check failures other than sign-in report verification_failed with the failing step", async () => {
  const cases: Array<{ modes: string[]; failure: string; signedIn?: boolean; options?: Partial<AntigravitySetupSupervisorOptions> }> = [
    { modes: ["version_fail"], failure: "version_check_failed" },
    { modes: ["handshake_bad"], failure: "handshake_failed" },
    { modes: ["acp_exit"], failure: "handshake_failed" },
    { modes: ["handshake_hang"], failure: "timed_out", options: { handshakeTimeoutMs: 300 } },
    { modes: ["session_error"], failure: "session_check_failed", signedIn: true },
    { modes: ["session_hang"], failure: "timed_out", signedIn: true, options: { sessionTimeoutMs: 300 } },
    // A session without any advertised model is not recognized, so it is not ready.
    { modes: ["session_no_models"], failure: "session_check_failed", signedIn: true },
  ];
  for (const testCase of cases) {
    state = mkdtempSync(join(root, "state-"));
    process.env.FAKE_AGY_STATE = state;
    if (testCase.signedIn) writeFileSync(join(state, "signed-in"), "fixture");
    mode(...testCase.modes);
    const { setup, published } = supervisor(testCase.options);
    const view = await setup.check();
    assert.equal(view.status, "verification_failed", testCase.modes.join());
    assert.equal(view.failure, testCase.failure, testCase.modes.join());
    assert.equal(view.models, undefined);
    assertAllValid(published);
  }
});

/** The agent row the runner publishes for this setup, as `publishAntigravityAgent` builds it. */
function agentRow(setup: AntigravitySetupSupervisor) {
  return antigravityAgentDefinition(setup.current(), setup.credentialContext(), { mode: "provider", network: "inherit" },
    setup.launchableTarget() !== null);
}

test("a signed-in agy whose first check times out becomes available again on its own, without Check Again", async () => {
  // #5152: after a Wollipog upgrade the runner's first check timed out. Nothing checked again until
  // someone pressed Check Again, so the updater's readiness check failed.
  for (const hang of ["hang-next-version", "hang-next-session"]) {
    state = mkdtempSync(join(root, "state-"));
    process.env.FAKE_AGY_STATE = state;
    writeFileSync(join(state, "signed-in"), "fixture");
    writeFileSync(join(state, hang), "");
    const logs: string[] = [];
    const { setup, published } = supervisor({
      versionTimeoutMs: 1_000, sessionTimeoutMs: 1_000, transientRetryDelaysMs: [50, 50, 50], log: (line) => logs.push(line),
    });
    // The runner's start-up check is the only check anyone asks for.
    const first = await setup.check("if_managed");
    assert.equal(first.status, "verification_failed", hang);
    assert.equal(first.failure, "timed_out", hang);
    assert.equal(setup.launchableTarget(), null, `${hang}: nothing is launchable after the timeout`);
    assert.equal(agentRow(setup)?.available, false, `${hang}: the timed-out check is published as unavailable`);

    const recovered = await until(setup, (view) => view.status === "ready");
    assert.equal(recovered.failure, undefined);
    assert.ok(setup.launchableTarget(), `${hang}: the re-check verified a launch target`);
    assert.equal(agentRow(setup)?.available, true, `${hang}: the agent row is available again`);
    assert.deepEqual(published.filter((view) => view.status !== "checking").map((view) => view.failure ?? view.status),
      ["timed_out", "ready"], hang);
    assert.match(logs.join("\n"), new RegExp(`the ${hang === "hang-next-version" ? "version" : "session"} check timed out after \\d+ ms; checking again in 50 ms \\(automatic re-check 1 of 3\\)`));
    assertAllValid(published);
    setup.shutdown();
  }
});

test("a check that keeps timing out stays visible, and automatic re-checks stop at their bound", async () => {
  writeFileSync(join(state, "signed-in"), "fixture");
  mode("session_hang");
  let accessChecks = 0;
  const logs: string[] = [];
  const { setup, published } = supervisor({
    sessionTimeoutMs: 200, transientRetryDelaysMs: [20, 40],
    log: (line) => logs.push(line),
    spawn: ((...args: Parameters<typeof spawnAgent>) => {
      if (args[0].args.at(-1) === "acp") accessChecks += 1;
      return spawnAgent(...args);
    }) as typeof spawnAgent,
  });
  await setup.check();
  const settledTimeouts = () => published.filter((view) => view.status === "verification_failed").length;
  // The first check and both re-checks.
  const deadline = Date.now() + 10_000;
  while (settledTimeouts() < 3) {
    assert.ok(Date.now() < deadline, `only ${settledTimeouts()} timed-out checks settled`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  // Well past the last delay, nothing else has started.
  await new Promise((resolve) => setTimeout(resolve, 500));
  assert.equal(accessChecks, 3);
  assert.equal(published.filter((view) => view.status === "checking").length, 3);
  const view = setup.current();
  assert.equal(view.status, "verification_failed");
  assert.equal(view.failure, "timed_out");
  assert.equal(setup.launchableTarget(), null);
  assert.equal(agentRow(setup)?.available, false);
  assert.match(logs.at(-1) ?? "", /stopped checking automatically after 2 re-checks/);

  // Checking again by hand still checks, and its timeout schedules nothing more.
  await setup.check();
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(accessChecks, 4);
  assertAllValid(published);
});

test("a timeout followed by any other outcome ends the series, and a later timeout starts a new one", async () => {
  writeFileSync(join(state, "signed-in"), "fixture");
  writeFileSync(join(state, "hang-next-session"), "");
  const { setup } = supervisor({ sessionTimeoutMs: 1_000, transientRetryDelaysMs: [50] });
  assert.equal((await setup.check()).failure, "timed_out");
  await until(setup, (view) => view.status === "ready");
  // The one allowed re-check was used, but it succeeded: the next timeout is retried again.
  writeFileSync(join(state, "hang-next-session"), "");
  assert.equal((await setup.check()).failure, "timed_out");
  await until(setup, (view) => view.status === "ready");
});

test("sign-in required and failures that are not timeouts are not checked again automatically", async () => {
  const cases: Array<{ modes: string[]; status: string; failure?: string; signedIn?: boolean }> = [
    { modes: [], status: "sign_in_required" },
    { modes: ["version_fail"], status: "verification_failed", failure: "version_check_failed", signedIn: true },
    { modes: ["handshake_bad"], status: "verification_failed", failure: "handshake_failed", signedIn: true },
    { modes: ["session_error"], status: "verification_failed", failure: "session_check_failed", signedIn: true },
    { modes: ["session_no_models"], status: "verification_failed", failure: "session_check_failed", signedIn: true },
  ];
  for (const testCase of cases) {
    state = mkdtempSync(join(root, "state-"));
    process.env.FAKE_AGY_STATE = state;
    if (testCase.signedIn) writeFileSync(join(state, "signed-in"), "fixture");
    mode(...testCase.modes);
    let launches = 0;
    const logs: string[] = [];
    const { setup, published } = supervisor({
      transientRetryDelaysMs: [10, 10, 10],
      log: (line) => logs.push(line),
      spawn: ((...args: Parameters<typeof spawnAgent>) => { launches += 1; return spawnAgent(...args); }) as typeof spawnAgent,
    });
    const view = await setup.check();
    const label = testCase.modes.join() || "signed out";
    assert.equal(view.status, testCase.status, label);
    assert.equal(view.failure, testCase.failure, label);
    const launchesAfterCheck = launches;
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(launches, launchesAfterCheck, `${label}: no automatic re-check`);
    assert.equal(published.filter((item) => item.status === "checking").length, 1, label);
    assert.deepEqual(logs, [], label);
    setup.shutdown();
  }
});

test("a re-check that comes due during a sign-in waits for it, and runs once a cancelled sign-in ends", async () => {
  writeFileSync(join(state, "signed-in"), "fixture");
  writeFileSync(join(state, "hang-next-session"), "");
  const { setup, published } = supervisor({ sessionTimeoutMs: 300, transientRetryDelaysMs: [50] });
  assert.equal((await setup.check()).failure, "timed_out");
  // A person starts a sign-in before the re-check is due and leaves it open past that point.
  const operationId = setup.startSignIn().signIn!.operationId;
  await until(setup, (view) => view.signIn?.status === "awaiting_code");
  const checksBefore = published.filter((view) => view.status === "checking").length;
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(published.filter((view) => view.status === "checking").length, checksBefore, "no check overlaps the sign-in");
  assert.equal(setup.current().failure, "timed_out");

  // Cancelling runs no check of its own; the deferred re-check confirms the existing sign-in.
  setup.cancelSignIn(operationId);
  const ready = await until(setup, (view) => view.status === "ready");
  assert.equal(ready.signIn?.status, "cancelled");
  assert.ok(setup.launchableTarget());
  assertAllValid(published);
});

test("a timed-out check does not wait for Google's release lookup before its re-check", async () => {
  // A managed copy reads Google's latest release at start; the installer and manifest requests have
  // a 30-second deadline each, which used to hold the timed-out result, and so its re-check, back
  // past an upgrade's 90-second readiness window.
  writeFileSync(join(state, "signed-in"), "fixture");
  writeFileSync(join(state, "hang-next-session"), "");
  const pending: Array<() => void> = [];
  let lookups = 0;
  const { setup, published } = supervisor({
    arch: "x64", musl: () => false, installerTimeoutMs: 60_000,
    sessionTimeoutMs: 300, transientRetryDelaysMs: [50],
    fetch: () => {
      lookups += 1;
      return new Promise<Response>((resolve) => pending.push(() => resolve(new Response("", { status: 503 }))));
    },
  });
  const releaseAll = () => { for (const release of pending.splice(0)) release(); };
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    // Check Again reads the release too; it is the same lookup a managed copy makes at start. The
    // check must settle without the lookup, so it gets a deadline of its own rather than hanging
    // until the test runner gives up.
    const first = await Promise.race([
      setup.check("always"),
      new Promise<never>((_, reject) => {
        deadline = setTimeout(() => reject(new Error("the timed-out check waited for the release lookup")), 5_000);
      }),
    ]);
    assert.equal(first.failure, "timed_out");
    const ready = await until(setup, (view) => view.status === "ready", 5_000);
    assert.equal(lookups, 1, "the re-check makes no lookup of its own");
    assert.equal(pending.length, 1, "the lookup is still pending");
    assert.equal(ready.managedInstall?.latest, undefined);
    assert.ok(setup.launchableTarget());

    // The lookup still lands and is published.
    const before = published.length;
    releaseAll();
    await until(setup, () => published.length > before, 5_000);
    assert.equal(setup.current().status, "ready");
    assertAllValid(published);
  } finally {
    clearTimeout(deadline);
    // A failure above leaves no lookup pending, and a check it releases late schedules nothing that
    // could run during the next test.
    setup.shutdown();
    releaseAll();
  }
});

test("shutdown cancels a scheduled re-check", async () => {
  writeFileSync(join(state, "signed-in"), "fixture");
  writeFileSync(join(state, "hang-next-session"), "");
  let launches = 0;
  const { setup } = supervisor({
    sessionTimeoutMs: 300, transientRetryDelaysMs: [100],
    spawn: ((...args: Parameters<typeof spawnAgent>) => { launches += 1; return spawnAgent(...args); }) as typeof spawnAgent,
  });
  assert.equal((await setup.check()).failure, "timed_out");
  const launchesAfterCheck = launches;
  setup.shutdown();
  await new Promise((resolve) => setTimeout(resolve, 300));
  assert.equal(launches, launchesAfterCheck);
});

test("an existing sign-in is reused, including agents that report session model state", async () => {
  writeFileSync(join(state, "signed-in"), "fixture");
  mode("session_model_state", "version_garbled");
  const { setup } = supervisor();
  const view = await setup.check();
  assert.equal(view.status, "ready");
  assert.deepEqual(view.executable, { path: agy, source: "path" });
  assert.deepEqual(view.models?.map((model) => model.id), ["fixture-pro", "fixture-flash"]);
});

test("access checks run in a private empty folder that is removed afterwards", async () => {
  writeFileSync(join(state, "signed-in"), "fixture");
  const dataDir = mkdtempSync(join(root, "data-"));
  const { setup } = supervisor({ dataDir });
  await setup.check();
  const scratch = join(dataDir, "antigravity-setup");
  assert.ok(existsSync(scratch));
  assert.deepEqual((await import("node:fs")).readdirSync(scratch), []);
});

test("output after the link is never read: an echoed code is not published and the code step never reopens", async () => {
  mode("login_echo_code");
  const { setup, published } = supervisor();
  await setup.check();
  setup.startSignIn();
  const waiting = await until(setup, (view) => view.signIn?.status === "awaiting_code");
  const operationId = waiting.signIn!.operationId;
  setup.submitCode(operationId, "FIXTURE-GOOD-CODE");
  assert.throws(() => setup.submitCode(operationId, "FIXTURE-GOOD-CODE"), /not waiting/);
  const ready = await until(setup, (view) => view.signIn?.status === "succeeded");
  assert.equal(ready.status, "ready");
  assert.ok(!JSON.stringify(published).includes("FIXTURE-GOOD-CODE"));
  const statuses = published.map((view) => view.signIn?.status).filter(Boolean);
  assert.equal(statuses.lastIndexOf("awaiting_code") < statuses.indexOf("waiting_for_provider"), true,
    "the operation never returns to awaiting its code");
});

test("a link split across writes is published only once it is complete", async () => {
  mode("login_split_url");
  const { setup, published } = supervisor();
  await setup.check();
  setup.startSignIn();
  const waiting = await until(setup, (view) => view.signIn?.status === "awaiting_code");
  assert.equal(waiting.signIn!.verificationUrl,
    "https://accounts.google.com/o/oauth2/v2/auth?client_id=fixture-client&state=fixture-state");
  assert.equal(published.filter((view) => view.signIn?.verificationUrl).length, 1);
});

test("a chunk cut inside an escape sequence within the link does not end the link early", async () => {
  mode("login_ansi_split");
  const { setup, published } = supervisor();
  await setup.check();
  setup.startSignIn();
  const waiting = await until(setup, (view) => view.signIn?.status === "awaiting_code");
  assert.equal(waiting.signIn!.verificationUrl,
    "https://accounts.google.com/o/oauth2/v2/auth?client_id=fixture-client&state=fixture-state");
  assert.equal(published.filter((view) => view.signIn?.verificationUrl).length, 1);
});

test("JSON that is not a JSON-RPC message is ignored rather than crashing the check", async () => {
  writeFileSync(join(state, "signed-in"), "fixture");
  mode("acp_null");
  const { setup } = supervisor();
  const view = await setup.check();
  assert.equal(view.status, "ready");
});

test("a nameless model with a long id still produces a ready report the control plane accepts", async () => {
  writeFileSync(join(state, "signed-in"), "fixture");
  mode("session_long_model");
  const { setup, published } = supervisor();
  const view = await setup.check();
  assert.equal(view.status, "ready");
  assert.equal(view.models?.[0]?.id, "m".repeat(161));
  assert.equal(view.models?.[0]?.name.length, 160);
  assertAllValid(published);
});

test("parsers accept only safe, complete links, versions and bounded models", () => {
  assert.equal(parseAntigravitySignInUrl("visit http://insecure.example/x then https://user:pw@accounts.google.com/x\n"), undefined);
  assert.equal(parseAntigravitySignInUrl("\u001b[4mhttps://accounts.google.com/o?x=1\u001b[0m).\n"), "https://accounts.google.com/o?x=1");
  assert.equal(parseAntigravitySignInUrl("https://accounts.google.com/o?state=par"), undefined, "a link at the end may be cut short");
  for (const partial of ["\u001b", "\u001b[", "\u001b[0", "\u009b0"]) {
    assert.equal(parseAntigravitySignInUrl(`https://accounts.google.com/o/auth${partial}`), undefined, JSON.stringify(partial));
  }
  assert.equal(parseAntigravitySignInUrl("https://accounts.google.com/o/auth\u001b[0m?state=s\n"), "https://accounts.google.com/o/auth?state=s");
  assert.equal(parseAntigravityVersion("\u001b[32mAntigravity CLI v2.0.1-beta.3\u001b[0m"), "2.0.1-beta.3");
  assert.equal(parseAntigravityVersion("no version here"), undefined);
  assert.deepEqual(advertisedAntigravityModels({ models: { availableModels: [
    { modelId: "a", name: "A" }, { modelId: "a", name: "duplicate" }, { modelId: "bad\nid", name: "B" }, { modelId: "c" },
  ] } }), [{ id: "a", name: "A" }, { id: "c", name: "c" }]);
  assert.deepEqual(advertisedAntigravityModels({ sessionId: "s" }), []);
  assert.deepEqual(advertisedAntigravityModels(null), []);
});

test("a ready check records _meta.antigravity.tier as planTier and clears it when signed out", async () => {
  writeFileSync(join(state, "signed-in"), "fixture");
  mode("session_tier");
  const { setup } = supervisor();
  const ready = await setup.check();
  assert.equal(ready.status, "ready");
  assert.equal(setup.planTier(), "Google AI Pro");

  mode("session_auth_required");
  const signedOut = await setup.check();
  assert.equal(signedOut.status, "sign_in_required");
  assert.equal(setup.planTier(), undefined);
});
