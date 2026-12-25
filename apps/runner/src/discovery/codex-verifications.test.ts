import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentDefinition, CodexAppServerCapabilities, CodexAppServerFailure } from "@wollipog/protocol";
import { DISCOVERY_RECOVERY_DELAYS_MS } from "../discovery-recovery.js";
import { CodexVerifications, type CodexVerificationPass } from "./codex-verifications.js";
import { endSignedOutRevalidation } from "./discover.js";

const supported: CodexAppServerCapabilities = { status: "supported", installedVersion: "0.178.0", appServerAvailable: true };
const failed = (code: CodexAppServerFailure["code"], appServerAvailable = false): CodexAppServerCapabilities =>
  ({ status: "unsupported", appServerAvailable, failure: { code, message: "x", retryable: code.startsWith("probe_") } });
const place = { identity: "A", home: "/home" };

function verified(): (check: Partial<Parameters<CodexVerificationPass["settle"]>[1]>, now?: number) => ReturnType<CodexVerificationPass["settle"]> {
  const store = new CodexVerifications();
  const pass: ReturnType<typeof verified> = (check, now) => {
    return store.beginPass().settle("codex", { version: undefined, capability: failed("probe_timeout"), ...place, ...check }, now);
  };
  assert.equal(pass({ version: "0.178.0", capability: supported }, 1_000).capability, supported);
  return pass;
}

test("a check without an answer keeps the verified result for as many passes as there are retries", () => {
  const pass = verified();
  for (let i = 0; i < DISCOVERY_RECOVERY_DELAYS_MS.length; i++) {
    const kept = pass({}, 5_000 + i);
    assert.equal(kept.version, "0.178.0");
    assert.deepEqual(kept.capability, { ...supported, revalidation: { failure: failed("probe_timeout").failure, verifiedAt: 1_000 } });
  }
  assert.deepEqual(pass({}), { version: undefined, capability: failed("probe_timeout") }, "then it is no longer trusted");
  assert.equal(pass({}).capability.status, "unsupported", "and it does not come back without a new check");
  assert.equal(pass({ version: "0.178.0", capability: supported }).capability.revalidation, undefined);
  assert.equal(pass({}).capability.status, "supported", "a completed check starts over");
});

test("anything but a missing answer about the same installation ends the kept result for good", () => {
  const cases: Array<[string, Parameters<ReturnType<typeof verified>>[0]]> = [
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
    const pass = verified();
    assert.equal(pass(check).capability.status, "unsupported", name);
    assert.equal(pass({}).capability.status, "unsupported", `${name}, then no answer`);
  }
});

test("nothing is kept for an installation that was not verified, or that a pass did not settle", () => {
  const store = new CodexVerifications();
  const unanswered = { capability: failed("probe_timeout"), ...place };
  assert.equal(store.beginPass().settle("codex", unanswered).capability.status, "unsupported");
  store.beginPass().settle("codex", { version: "0.178.0", capability: supported, ...place });
  store.beginPass().finish(); // It was not found.
  assert.equal(store.beginPass().settle("codex", unanswered).capability.status, "unsupported");
});

test("a check that outlives its failed pass changes nothing in the next one", () => {
  const good = { version: "0.178.0", capability: supported, ...place }, bad = { version: "0.178.0", capability: failed("contract_mismatch"), ...place };
  for (const [late, next, expected] of [[good, bad, "unsupported"], [bad, good, "supported"]] as const) {
    const store = new CodexVerifications();
    const abandoned = store.beginPass(), pass = store.beginPass();
    pass.settle("codex", next);
    abandoned.settle("codex", late);
    abandoned.forget("codex");
    abandoned.finish();
    assert.equal(store.beginPass().settle("codex", { capability: failed("probe_timeout"), ...place }).capability.status, expected);
  }
});

test("a pass that fails keeps what it settled and leaves the other results as they were", () => {
  const store = new CodexVerifications();
  const ids = ["disproved", "not reached"], first = store.beginPass();
  for (const id of ids) first.settle(id, { version: "0.178.0", capability: supported, ...place });
  first.finish();
  store.beginPass().settle("disproved", { capability: failed("contract_mismatch"), ...place }); // Then it throws.
  const next = store.beginPass();
  assert.deepEqual(ids.map((id) => next.settle(id, { capability: failed("probe_timeout"), ...place }).capability.status), ["unsupported", "supported"]);
});

test("losing the sign-in ends a kept result at once, and an unknown sign-in is not reported as signed in", () => {
  const store = new CodexVerifications();
  store.beginPass().settle("codex", { version: "0.178.0", capability: supported, ...place });
  const pass = store.beginPass();
  const { version, capability } = pass.settle("codex", { capability: failed("probe_timeout"), ...place });
  const row = (authStatus: AgentDefinition["authStatus"]): AgentDefinition => ({ id: "codex", name: "Codex", command: "/codex", args: [], env: {},
    driver: "codex-app-server", available: true, authStatus, version, codexAppServer: capability,
    installation: { id: "codex", path: "/codex", via: "path", targetIdentity: "A" },
    capabilities: { models: [{ id: "live" }], effortLevels: ["high"], permissionModes: [], slashCommands: [], supportsImages: true, supportsApprovals: true } });
  for (const authStatus of ["unknown", "authenticated"] as const) {
    assert.deepEqual(endSignedOutRevalidation([row(authStatus)], pass), [row(authStatus)]);
  }
  const [ended] = endSignedOutRevalidation([row("unauthenticated")], pass);
  assert.deepEqual([ended!.available, ended!.version, ended!.codexAppServer?.status, ended!.codexAppServer?.failure?.code,
    ended!.codexAppServer?.revalidation, ended!.capabilities?.models], [false, undefined, "unsupported", "probe_timeout", undefined, []]);
  assert.equal(store.beginPass().settle("codex", { capability: failed("probe_timeout"), ...place }).capability.status, "unsupported");
});
