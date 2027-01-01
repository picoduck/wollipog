import assert from "node:assert/strict";
import test from "node:test";
import { PROTOCOL_VERSION, RUNNER_CAPABILITY_MIN_PROTOCOL } from "@wollipog/protocol";
import { capacityWaitNotice } from "./CapacityWaitNotice.js";

test("Run Now needs a live, compatible machine the reader manages and an actionable wait", () => {
  const runner = { status: "online" as const, canManage: true, protocolVersion: PROTOCOL_VERSION };
  const capacityWait = { kind: "active_turn_capacity" as const, waitId: "current", description: "Full",
    usedUnits: 1, limitUnits: 1, requiredUnits: 1 };
  const session = { id: "waiting", status: "queued" as const, archived: false, capacityWait };
  assert.ok(capacityWaitNotice(session, runner));
  assert.equal(capacityWaitNotice(session, { ...runner, canManage: false }), null);
  assert.equal(capacityWaitNotice(session, { ...runner, status: "offline" }), null);
  assert.equal(capacityWaitNotice(session, { ...runner,
    protocolVersion: RUNNER_CAPABILITY_MIN_PROTOCOL.sessionCapacityOverride - 1 }), null);
  assert.equal(capacityWaitNotice({ ...session, capacityWait: { ...capacityWait, waitId: undefined } }, runner), null);
  assert.equal(capacityWaitNotice({ ...session, status: "running" }, runner), null);
});
