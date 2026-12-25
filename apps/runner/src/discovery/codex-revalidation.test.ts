import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import type { AgentDefinition } from "@wollipog/protocol";
import { ProviderHomeLeaseError } from "../provider-home-lease-worker-protocol.js";
import { providerReadinessObservation } from "../provider-readiness.js";
import { DiscoveryCoordinator, HOME_RECHECK_DELAYS_MS } from "../discovery-recovery.js";
import { withCodexVerifications } from "./codex-verifications.js";
import { discoverAgents, endSignedOutRevalidation, enrichAgentModels, mergeAgents } from "./discover.js";

// Whole discovery passes over a fake Codex, whose checks can be made to give no answer (#5369).
const posixOnly = { skip: process.platform === "win32" && "the fake Codex is a POSIX script", timeout: 120_000 };

type Answer = "ok" | "killed" | "hang" | "refused";
interface Behavior { version?: string; versionProbe?: Answer; help?: Answer; models?: Answer; list?: string[] }

function fakeCodex(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "wollipog-codex-revalidation-"));
  const home = join(root, "home"), bin = join(root, "bin"), behavior = join(root, "behavior.json"), command = join(bin, "codex");
  mkdirSync(join(home, ".codex"), { recursive: true });
  mkdirSync(bin);
  const { HOME, PATH } = process.env;
  const changed = { WOLLIPOG_TEST_PROVIDER_BIN: bin, WOLLIPOG_HARNESS_UPDATE_CHECKS: "off", HOME: home, PATH: "/usr/bin:/bin" };
  const before = Object.fromEntries(Object.keys(changed).map((key) => [key, process.env[key]]));
  Object.assign(process.env, changed);
  t.after(() => {
    for (const [key, value] of Object.entries(before)) if (value === undefined) delete process.env[key]; else process.env[key] = value;
    Object.assign(process.env, { HOME, PATH });
    rmSync(root, { recursive: true, force: true });
  });
  const install = (note = "") => {
    writeFileSync(`${command}.new`, `#!${process.execPath}
// ${note}
const b = JSON.parse(require("node:fs").readFileSync(${JSON.stringify(behavior)}, "utf8"));
const args = process.argv.slice(2);
const answer = (how = "ok", text) => {
  if (how === "killed") process.kill(process.pid, "SIGKILL");
  else if (how === "hang") setTimeout(() => {}, 60000);
  else if (how === "refused") process.exit(1);
  else console.log(text);
};
if (args[0] === "--version") answer(b.versionProbe, "codex-cli " + b.version);
else if (args[0] === "app-server" && args[1] === "--help")
  answer(b.help, "Usage: codex app-server [OPTIONS]\\n  generate-json-schema\\n  --listen <URL> (default: stdio://)");
else if (args[0] === "app-server") {
  if (b.models === "killed") process.kill(process.pid, "SIGKILL");
  require("node:readline").createInterface({ input: process.stdin }).on("line", (line) => {
    const { id, method } = JSON.parse(line);
    if (id === undefined) return;
    if (method === "model/list" && b.models === "refused") return console.log(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found" } }));
    console.log(JSON.stringify({ jsonrpc: "2.0", id, result: method === "model/list" ? { data: b.list.map((id) => ({ id })) } : {} }));
  });
}
`);
    chmodSync(`${command}.new`, 0o755);
    renameSync(`${command}.new`, command);
  };
  const set = (next: Behavior = {}) =>
    writeFileSync(behavior, JSON.stringify({ version: "0.178.0", versionProbe: "ok", help: "ok", models: "ok", list: ["live-model"], ...next }));
  const signIn = (signedIn: boolean) => signedIn ? writeFileSync(join(home, ".codex", "auth.json"), "{}") : rmSync(join(home, ".codex", "auth.json"));
  const cacheModels = (slug: string) => writeFileSync(join(home, ".codex", "models_cache.json"),
    JSON.stringify({ models: [{ slug, display_name: slug, visibility: "list", supported_reasoning_levels: [] }] }));
  install(); set(); signIn(true);
  let refusal: Error | undefined, checks = 0; // Of a refused HOME, between passes.
  /** Makes each admission as part of this coordinator's pass, as the runner does. */
  let coordinator: DiscoveryCoordinator | undefined;
  /** Runs when an agent's checks are done, and before a launch HOME is inspected. */
  let hooks: { settled?: (agent: string) => unknown; launchHome?: (agent: string) => unknown } = {};
  const authorize = (agent: AgentDefinition) => coordinator ? coordinator.admit(agent, {}, {}, () => prepare(agent)) : prepare(agent);
  const prepare = async ({ id }: AgentDefinition) => {
    if (refusal && id === "codex") throw refusal;
    return { env: { HOME: home, PATH: process.env.PATH! },
      settle: async (proofs: Promise<boolean>[]) => { await Promise.all(proofs); await hooks.settled?.(id); } };
  };
  const authorizeLaunchHome = async (agent: AgentDefinition) => { await hooks.launchHome?.(agent.id); return authorize(agent); };
  /** One pass as `discoverAndPublish` makes it, without provider accounts. `fail` throws as its last step. */
  const run = withCodexVerifications(async (verifications, options: { refresh?: boolean; config?: AgentDefinition[]; fail?: boolean }) => {
    const found = await discoverAgents({ authorize, authorizeLaunchHome, verifications });
    const agents = endSignedOutRevalidation(await enrichAgentModels(mergeAgents(options.config ?? [], found),
      { refresh: options.refresh, authorize, authorizeLaunchHome: authorize }));
    if (options.fail) throw new Error("the last step failed");
    return agents;
  });
  const pass = async (options: Parameters<typeof run>[0] = {}): Promise<AgentDefinition> =>
    (await run(options)).find((agent) => agent.driver === "codex-app-server")!;
  /** A pass that throws, because the checks of a second agent do. */
  const failedPass = async (during: typeof hooks = {}) => {
    const claude = join(bin, "claude");
    writeFileSync(claude, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    hooks = { ...during, settled: (agent) => { if (agent === "claude-code") throw new Error("another agent failed"); during.settled?.(agent); } };
    await assert.rejects(pass(), /another agent failed/u);
    rmSync(claude);
  };
  const coordinated = (rows: AgentDefinition[]) => coordinator = new DiscoveryCoordinator(async () => { rows.push(await pass()); return [rows.at(-1)!]; },
    () => {}, (error) => { throw error; }, undefined, (agent) => { checks++; return prepare(agent); });
  return { command, checks: () => checks, install, set, signIn, cacheModels, pass, failedPass, coordinated, refuse: (error?: Error) => { refusal = error; } };
}

const facts = (agent: AgentDefinition) => ({ available: agent.available, status: agent.codexAppServer?.status,
  failure: agent.codexAppServer?.failure?.code, kept: agent.codexAppServer?.revalidation?.failure.code,
  models: agent.capabilities?.models?.map((model) => model.id) });
const VERIFIED = { available: true, status: "supported", failure: undefined, kept: undefined, models: ["live-model"] };

test("a timed-out version check keeps a verified Codex usable, and an answer confirms it again", posixOnly, async (t) => {
  const codex = fakeCodex(t);
  assert.deepEqual(facts(await codex.pass()), VERIFIED);
  codex.set({ versionProbe: "hang" });
  const kept = await codex.pass();
  assert.deepEqual(facts(kept), { ...VERIFIED, kept: "probe_timeout" });
  assert.equal(kept.version, "0.178.0");
  assert.equal(kept.authStatus, "authenticated");
  codex.set();
  assert.deepEqual(facts(await codex.pass()), VERIFIED);
});

test("the kept result is used for three passes, then Codex is unchecked until a check answers", posixOnly, async (t) => {
  const codex = fakeCodex(t);
  await codex.pass();
  codex.set({ help: "killed" });
  for (let i = 0; i < 3; i++) assert.deepEqual(facts(await codex.pass()), { ...VERIFIED, kept: "probe_failed" });
  for (let i = 0; i < 2; i++) {
    const unchecked = await codex.pass();
    assert.deepEqual([unchecked.available, unchecked.codexAppServer?.failure?.code, unchecked.codexAppServer?.revalidation], [false, "probe_failed", undefined]);
    assert.equal(providerReadinessObservation(unchecked, "authenticated").installation, "unknown", "it is not called incompatible");
  }
  codex.set();
  assert.deepEqual(facts(await codex.pass()), VERIFIED);
});

test("a version check and a model query that fail together never show catalog models", posixOnly, async (t) => {
  const codex = fakeCodex(t);
  await codex.pass();
  codex.set({ versionProbe: "killed", models: "killed" });
  assert.deepEqual(facts(await codex.pass({ refresh: true })), { ...VERIFIED, kept: "probe_failed" }, "the last live list of this installation");
  codex.set({ versionProbe: "killed", list: ["newer-model"] });
  assert.deepEqual(facts(await codex.pass({ refresh: true })).models, ["newer-model"], "a live answer wins");
});

test("a kept Codex whose models were never listed shows none", posixOnly, async (t) => {
  const codex = fakeCodex(t);
  codex.set({ models: "killed" });
  assert.equal((await codex.pass()).codexAppServer?.status, "supported");
  codex.set({ versionProbe: "killed", models: "killed" });
  const kept = await codex.pass({ refresh: true });
  assert.deepEqual(facts(kept), { ...VERIFIED, kept: "probe_failed", models: [] });
  assert.deepEqual(kept.capabilities?.effortLevels, []);
});

test("a kept Codex never shows a model list that it did not answer itself", posixOnly, async (t) => {
  const codex = fakeCodex(t);
  codex.cacheModels("file-model");
  codex.set({ models: "refused" });
  assert.deepEqual(facts(await codex.pass()).models, ["file-model"], "a verified Codex without model/list still shows its file");
  codex.set({ versionProbe: "killed", models: "refused" });
  for (const refresh of [false, true]) assert.deepEqual(facts(await codex.pass({ refresh })), { ...VERIFIED, kept: "probe_failed", models: [] });
});

test("a replaced executable, an incompatible answer and a first check without an answer keep nothing", posixOnly, async (t) => {
  const codex = fakeCodex(t);
  codex.set({ versionProbe: "killed" });
  assert.deepEqual([(await codex.pass()).available, (await codex.pass()).codexAppServer?.failure?.code], [false, "probe_failed"], "first discovery");
  for (const [name, replace, next, failure] of [
    ["replaced", true, { versionProbe: "killed" }, "probe_failed"],
    ["old version", false, { version: "0.100.0", help: "killed" }, "version_unverified"],
    ["no App Server", false, { versionProbe: "killed", help: "refused" }, "app_server_unavailable"],
    ["unreadable version", false, { versionProbe: "refused", help: "killed" }, "version_unverified"],
  ] as const) {
    codex.set();
    assert.deepEqual(facts(await codex.pass()), VERIFIED, name);
    if (replace) codex.install("another build at the same path");
    codex.set(next);
    const agent = await codex.pass();
    assert.deepEqual([agent.available, agent.codexAppServer?.status, agent.codexAppServer?.failure?.code], [false, "unsupported", failure], name);
    codex.set({ versionProbe: "killed" });
    assert.equal((await codex.pass()).available, false, `${name}: the earlier result does not come back`);
  }
});

test("signing out ends the kept result, but a configured API key does not count as signed out", posixOnly, async (t) => {
  const codex = fakeCodex(t);
  await codex.pass();
  codex.set({ versionProbe: "killed" });
  codex.signIn(false);
  assert.deepEqual([(await codex.pass()).available, (await codex.pass()).available], [false, false]);

  const config: AgentDefinition[] = [{ id: "codex", name: "Codex", command: "codex", args: [], driver: "codex-app-server", env: { OPENAI_API_KEY: "fixture" } }];
  codex.set();
  assert.equal((await codex.pass({ config })).codexAppServer?.status, "supported");
  codex.set({ versionProbe: "killed" });
  for (let i = 0; i < 2; i++) assert.equal((await codex.pass({ config })).codexAppServer?.revalidation?.failure.code, "probe_failed");
});

test("a refused HOME is reported as such and ends the kept result", posixOnly, async (t) => {
  const codex = fakeCodex(t);
  await codex.pass();
  codex.refuse(new ProviderHomeLeaseError("holder_alive"));
  const blocked = await codex.pass();
  assert.deepEqual([blocked.available, blocked.codexAppServer?.revalidation, blocked.providerReadiness?.installationAdmission], [false, undefined, "blocked"]);
  assert.match(blocked.unavailableReason ?? "", /Provider HOME ownership blocked discovery/u);
  codex.refuse();
  codex.set({ versionProbe: "killed" });
  assert.equal((await codex.pass()).available, false);
});

test("a pass that fails at its last step hands nothing on", posixOnly, async (t) => {
  const codex = fakeCodex(t);
  assert.deepEqual(facts(await codex.pass()), VERIFIED);
  await assert.rejects(codex.pass({ fail: true }), /the last step failed/u);
  codex.set({ versionProbe: "killed" });
  const next = await codex.pass();
  assert.deepEqual([next.available, next.codexAppServer?.revalidation], [false, undefined]);
  codex.set();
  assert.deepEqual(facts(await codex.pass()), VERIFIED, "an answer verifies it again");
});

test("a sign-in lost while every check answers ends the result, even if later sign-in checks say nothing", posixOnly, async (t) => {
  const codex = fakeCodex(t);
  await codex.pass();
  codex.signIn(false);
  assert.deepEqual([(await codex.pass()).authStatus, (await codex.pass()).codexAppServer?.status], ["unauthenticated", "supported"]);
  codex.signIn(true);
  codex.set({ versionProbe: "killed" });
  assert.equal((await codex.pass()).codexAppServer?.revalidation, undefined);
});

test("a refused HOME ends the kept result even if the pass then fails", posixOnly, async (t) => {
  const codex = fakeCodex(t);
  assert.deepEqual(facts(await codex.pass()), VERIFIED);
  codex.refuse(new ProviderHomeLeaseError("holder_alive"));
  await codex.failedPass();
  codex.refuse();
  codex.set({ versionProbe: "killed" });
  const next = await codex.pass();
  assert.deepEqual([next.available, next.codexAppServer?.revalidation], [false, undefined]);
});

test("a check that finishes after its pass failed proves nothing", posixOnly, async (t) => {
  const codex = fakeCodex(t);
  let release!: () => void, finished!: () => void, settled = 0;
  const failed = new Promise<void>((resolve) => { release = resolve; }), late = new Promise<void>((resolve) => { finished = resolve; });
  await codex.failedPass({
    launchHome: (agent) => agent === "codex" ? failed : undefined,
    settled: (agent) => { if (agent === "codex" && ++settled === 2) finished(); }, // Its launch HOME, then the whole check.
  });
  assert.equal(settled, 0);
  release();
  await late;
  codex.set({ versionProbe: "killed" });
  const next = await codex.pass();
  assert.deepEqual([next.available, next.codexAppServer?.revalidation], [false, undefined]);
});

test("a HOME that is free again does not bring a kept result back without an answer", posixOnly, async (t) => {
  const codex = fakeCodex(t);
  const rows: AgentDefinition[] = [];
  const coordinator = codex.coordinated(rows);
  t.after(() => coordinator.stop());
  await coordinator.run();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  codex.set({ versionProbe: "killed" });
  await coordinator.run();
  assert.deepEqual(rows.map((row) => facts(row).kept), [undefined, "probe_failed"]);
  codex.refuse(new ProviderHomeLeaseError("holder_alive"));
  await coordinator.run();
  assert.match(rows[2]!.unavailableReason!, /becomes available again by itself/u);
  const passAfter = async (ms: number) => {
    const next = rows.length + 1;
    t.mock.timers.tick(ms);
    for (const until = performance.now() + 30_000; rows.length < next || !coordinator.idle;) {
      assert.ok(performance.now() < until, "no pass was started");
      await new Promise((resolve) => setImmediate(resolve));
    }
    return rows.at(-1)!;
  };
  // The refused row uses up its own retries first, so that only the HOME check can start the last pass.
  for (const ms of [2_000, 5_000, 15_000]) assert.match((await passAfter(ms)).unavailableReason!, /becomes available again by itself/u);
  assert.equal(codex.checks(), 0);
  codex.refuse();
  const free = await passAfter(HOME_RECHECK_DELAYS_MS[0]);
  assert.deepEqual([codex.checks(), rows.length], [1, 7]);
  assert.deepEqual([free.available, free.codexAppServer?.revalidation], [false, undefined]);
});
