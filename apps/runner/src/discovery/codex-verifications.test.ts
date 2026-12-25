import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentDefinition, CodexAppServerCapabilities, CodexAppServerFailure } from "@wollipog/protocol";
import { DISCOVERY_RECOVERY_DELAYS_MS } from "../discovery-recovery.js";
import { CodexVerifications, withCodexVerifications } from "./codex-verifications.js";
import { endSignedOutRevalidation } from "./discover.js";

const supported: CodexAppServerCapabilities = { status: "supported", installedVersion: "0.178.0", appServerAvailable: true };
const failed = (code: CodexAppServerFailure["code"], appServerAvailable = false): CodexAppServerCapabilities =>
  ({ status: "unsupported", appServerAvailable, failure: { code, message: "x", retryable: code.startsWith("probe_") } });
const place = { identity: "A", home: "/home" };

type Check = Parameters<CodexVerifications["settle"]>[1];
type Settled = ReturnType<CodexVerifications["settle"]>;
const verifiedCheck: Check = { version: "0.178.0", capability: supported, ...place };
const unanswered: Check = { capability: failed("probe_timeout"), ...place };

const row = ({ version, capability }: Settled, authStatus: AgentDefinition["authStatus"] = "authenticated"): AgentDefinition => ({
  id: "codex", name: "Codex", command: "/codex", args: [], env: {}, driver: "codex-app-server", available: true, authStatus, version,
  codexAppServer: capability, installation: { id: "codex", path: "/codex", via: "path", targetIdentity: "A" },
  capabilities: { models: [{ id: "live" }], effortLevels: ["high"], permissionModes: [], slashCommands: [], supportsImages: true, supportsApprovals: true } });

/** Discovery passes over one Codex. `rows` turns what a pass settled into its final rows. */
function passes(): (check: Check, options?: { now?: number; rows?: (settled: Settled) => AgentDefinition[] }) => Promise<Settled> {
  let settled!: Settled;
  const run = withCodexVerifications(async (verifications, check: Check, now?: number,
    rows: (result: Settled) => AgentDefinition[] = (result) => [row(result)]) => {
    settled = verifications.settle("codex", check, now);
    return rows(settled);
  });
  return async (check, { now, rows } = {}) => { await run(check, now, rows); return settled; };
}

async function verified(): Promise<(check: Partial<Check>, now?: number) => Promise<Settled>> {
  const pass = passes();
  assert.equal((await pass(verifiedCheck, { now: 1_000 })).capability, supported);
  return (check, now) => pass({ version: undefined, ...unanswered, ...check }, { now });
}

test("a check without an answer keeps the verified result for as many passes as there are retries", async () => {
  const pass = await verified();
  for (let i = 0; i < DISCOVERY_RECOVERY_DELAYS_MS.length; i++) {
    const kept = await pass({}, 5_000 + i);
    assert.equal(kept.version, "0.178.0");
    assert.deepEqual(kept.capability, { ...supported, revalidation: { failure: failed("probe_timeout").failure, verifiedAt: 1_000 } });
  }
  assert.deepEqual(await pass({}), { version: undefined, capability: failed("probe_timeout") }, "then it is no longer trusted");
  assert.equal((await pass({})).capability.status, "unsupported", "and it does not come back without a new check");
  assert.equal((await pass(verifiedCheck)).capability.revalidation, undefined);
  assert.equal((await pass({})).capability.status, "supported", "a completed check starts over");
});

test("anything but a missing answer about the same installation ends the kept result for good", async () => {
  const cases: Array<[string, Partial<Check>]> = [
    ["a replaced executable", { identity: "B" }],
    ["an unreadable identity", { identity: undefined }],
    ["another HOME", { home: "/other" }],
    ["another answered version", { version: "0.179.0" }],
    ["an old version", { version: "0.100.0", capability: failed("version_unverified") }],
    ["an unreadable version", { capability: failed("version_unverified", true) }],
    ["no App Server", { capability: failed("app_server_unavailable") }],
    ["another contract", { capability: failed("contract_mismatch") }],
    ["no command sandbox", { version: "0.178.0", capability: failed("codex_sandbox_unavailable") }],
  ];
  for (const [name, check] of cases) {
    const pass = await verified();
    assert.equal((await pass(check)).capability.status, "unsupported", name);
    assert.equal((await pass({})).capability.status, "unsupported", `${name}, then no answer`);
  }
});

test("a pass hands on only what its final rows show as supported and not signed out", async () => {
  const ended = (result: Settled) => row({ capability: failed("probe_timeout"), version: result.version });
  const cases: Array<[string, (result: Settled) => AgentDefinition[], string]> = [
    ["shown", (result) => [row(result)], "supported"],
    ["shown, sign-in unknown", (result) => [row(result, "unknown")], "supported"],
    ["not found", () => [], "unsupported"],
    ["another installation", (result) => [{ ...row(result), installation: undefined }], "unsupported"],
    ["ended by a later step", (result) => [ended(result)], "unsupported"],
    ["signed out", (result) => [row(result, "unauthenticated")], "unsupported"],
    ["replaced while it was checked", (result) => [row(result), { ...row(result), id: "configured", codexAppServer: undefined }], "unsupported"],
    ["signed out in one of two rows", (result) => [row(result), { ...row(result, "unauthenticated"), id: "configured" }], "unsupported"],
  ];
  for (const [name, rows, expected] of cases) {
    const fresh = passes(), kept = passes();
    await fresh(verifiedCheck, { rows });
    assert.equal((await fresh(unanswered)).capability.status, expected, name);
    await kept(verifiedCheck);
    await kept(unanswered, { rows });
    assert.equal((await kept(unanswered)).capability.status, expected, `kept, ${name}`);
  }
  assert.equal((await passes()(unanswered)).capability.status, "unsupported", "never verified");
});

test("a pass that throws hands nothing on, and its late check changes nothing", async () => {
  for (const [late, next, expected] of [
    [verifiedCheck, undefined, "unsupported"],
    [verifiedCheck, { ...unanswered, capability: failed("contract_mismatch") }, "unsupported"],
    [{ ...unanswered, capability: failed("contract_mismatch") }, verifiedCheck, "supported"],
  ] as Array<[Check, Check | undefined, string]>) {
    let abandoned!: CodexVerifications, last!: Settled;
    const run = withCodexVerifications(async (verifications, check: Check | undefined) => {
      if (!check) { abandoned = verifications; throw new Error("discovery failed"); }
      last = verifications.settle("codex", check);
      return [row(last)];
    });
    await run(verifiedCheck);
    await assert.rejects(run(undefined), /discovery failed/u);
    if (!next) abandoned.settle("codex", late); // Before the next pass begins.
    else { await run(next); abandoned.settle("codex", late); }
    await run(unanswered);
    assert.equal(last.capability.status, expected);
  }
});

test("losing the sign-in ends a kept row at once, and an unknown sign-in is not reported as signed in", async () => {
  const kept = await (await verified())({});
  for (const authStatus of ["unknown", "authenticated"] as const) {
    assert.deepEqual(endSignedOutRevalidation([row(kept, authStatus)]), [row(kept, authStatus)]);
  }
  const [ended] = endSignedOutRevalidation([row(kept, "unauthenticated")]);
  assert.deepEqual([ended!.available, ended!.version, ended!.codexAppServer?.status, ended!.codexAppServer?.failure?.code,
    ended!.codexAppServer?.revalidation, ended!.capabilities?.models], [false, undefined, "unsupported", "probe_timeout", undefined, []]);
});
