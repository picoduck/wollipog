import assert from "node:assert/strict";
import { test } from "node:test";
import type { AgentDefinition } from "@wollipog/protocol";
import { validateRegistryApproval } from "./registry-approval.js";

function agent(status: NonNullable<AgentDefinition["registry"]>["installStatus"]): AgentDefinition {
  return {
    id: "qwen-code",
    name: "Qwen Code",
    command: "npx",
    args: ["--yes", "@qwen-code/qwen-code@0.50.0", "--acp"],
    env: {},
    driver: "acp",
    available: status === "approved",
    registry: {
      id: "qwen-code",
      schemaVersion: "1.0.0",
      adapterVersion: "0.50.0",
      description: "Qwen Code",
      transport: "stdio",
      distribution: "npx",
      installPreview: "npx --yes @qwen-code/qwen-code@0.50.0 --acp",
      installStatus: status,
      authentication: "required-live-verification",
    },
  };
}

const body = { action: "approve", schemaVersion: "1.0.0", adapterVersion: "0.50.0", confirmation: "explicit" } as const;

test("Registry approval requires explicit confirmation bound to the current metadata", () => {
  assert.deepEqual(validateRegistryApproval([agent("approval-required")], "qwen-code", body), {
    ok: true,
    action: "approve",
    schemaVersion: "1.0.0",
    adapterVersion: "0.50.0",
  });
  assert.equal(validateRegistryApproval([agent("approval-required")], "qwen-code", { ...body, confirmation: false }).status, 400);
  assert.match(validateRegistryApproval([agent("approval-required")], "qwen-code", { ...body, adapterVersion: "0.51.0" }).error, /changed/);
});

test("manual-only entries cannot be approved and only approved entries can be revoked", () => {
  assert.match(validateRegistryApproval([agent("manual-only")], "qwen-code", body).error, /cannot be automatically approved/);
  assert.match(validateRegistryApproval([agent("approval-required")], "qwen-code", { ...body, action: "revoke" }).error, /not currently approved/);
  assert.equal(validateRegistryApproval([agent("approved")], "qwen-code", { ...body, action: "revoke" }).ok, true);
});

test("Registry approval rejects invalid actions, versions, and agent identities", () => {
  for (const action of [undefined, "deny", null]) {
    const result = validateRegistryApproval([agent("approval-required")], "qwen-code", { ...body, action });
    assert.equal(result.status, 400);
    assert.match(result.error, /action must be approve or revoke/);
  }

  for (const invalid of [
    { ...body, schemaVersion: 1 },
    { action: "approve", schemaVersion: "1.0.0", confirmation: "explicit" },
  ]) {
    const result = validateRegistryApproval([agent("approval-required")], "qwen-code", invalid);
    assert.equal(result.status, 400);
    assert.match(result.error, /schemaVersion and adapterVersion are required/);
  }

  const { registry: _registry, ...withoutRegistry } = agent("approval-required");
  for (const [agents, agentId] of [
    [[agent("approval-required")], "missing"],
    [[withoutRegistry], "qwen-code"],
  ] as const) {
    const result = validateRegistryApproval([...agents], agentId, body);
    assert.equal(result.status, 404);
    assert.match(result.error, /not found on this runner/);
  }
});
