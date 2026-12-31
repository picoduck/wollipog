import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { runnerSupportsProtocol } from "@wollipog/protocol";
import { catchUpOrder, reconnectMessages } from "./reconnect-messages.js";

test("every runner message has an explicit outage classification, including imported unions", () => {
  // Also enforce the compile-time Record in transpile-only test runs.
  const path = fileURLToPath(new URL("../../../packages/protocol/src/index.ts", import.meta.url));
  const program = ts.createProgram([path], { module: ts.ModuleKind.NodeNext, types: [], skipLibCheck: true });
  const checker = program.getTypeChecker();
  const declaration = program.getSourceFile(path)!.statements.find(
    node => ts.isTypeAliasDeclaration(node) && node.name.text === "RunnerToControlPlane",
  )!;
  const tag = checker.getTypeAtLocation(declaration).getProperty("type")!;
  const types = checker.getTypeOfSymbolAtLocation(tag, declaration);
  assert.ok(types.isUnion());
  assert.deepEqual(Object.keys(reconnectMessages).sort(), types.types.map(type => {
    assert.ok(type.isStringLiteral());
    return type.value;
  }).sort());
  assert.equal(reconnectMessages.disconnected_policy_decision, "saved");
  assert.equal(reconnectMessages.background_policy_replay_complete, "current");
  assert.equal(reconnectMessages.session_event, "saved");
  assert.equal(reconnectMessages.session_runtime_updated, "current");
  assert.equal(reconnectMessages.session_history_page_result, "discard");
  assert.equal(reconnectMessages.ssh_work_result, "discard");
});

test("paced re-publication starts with recent live sessions before retained history", () => {
  assert.equal(runnerSupportsProtocol(450, "backgroundSessionCatchUp"), false);
  assert.equal(runnerSupportsProtocol(454, "backgroundSshLifecycle"), true);
  assert.equal(runnerSupportsProtocol(454, "backgroundSessionCatchUp"), false);
  assert.equal(runnerSupportsProtocol(455, "backgroundSessionCatchUp"), true);
  const statuses = ["failed", "idle", "running", "stopped", "input_required", "completed"];
  const ordered = statuses.map((status, updatedAt) => ({ status, updatedAt })).sort(catchUpOrder);
  assert.deepEqual(ordered.map(s => s.status), ["input_required", "running", "idle", "completed", "stopped", "failed"]);
});
