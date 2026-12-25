import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { PROTOCOL_VERSION, type WorkflowDecisionResourceSnapshot } from "@wollipog/protocol";
import { ControlPlaneDb } from "./db.js";
import { forgeMergeClaimDigest, forgeMergeReceiptDigest, type ForgeMerge } from "./forge-merge-claim.js";

const HEAD = "a".repeat(40);
const COMMAND_DIGEST = "c".repeat(64);
const merge = (repository: string, pullRequest = 1450, headSha = HEAD): ForgeMerge => ({ repository, pullRequest, headSha });

test("a merge claim ignores only the letter case of its repository", () => {
  for (const [written, respelled] of [
    ["picoduck/wollipog", "PICODUCK/Wollipog"],
    ["gitlab.example.com/group/sub/project", "GitLab.Example.com/Group/Sub/PROJECT"],
  ] as const) {
    assert.equal(forgeMergeClaimDigest(merge(written)), forgeMergeClaimDigest(merge(respelled)));
  }
  const distinct = [merge("group/project"), merge("group/other"), merge("group/project", 1451),
    merge("group/project", 1450, "b".repeat(40)), merge("gitlab.example.com/group/project"),
    merge("gitlab.other.com/group/project"), merge("gitlab.example.com/group/sub/project")];
  assert.equal(new Set(distinct.map(forgeMergeClaimDigest)).size, distinct.length,
    "another repository, host, namespace, pull request or head is another merge");
});

test("the receipt digest keeps the format earlier versions stored", () => {
  assert.equal(forgeMergeReceiptDigest(merge("Team/Repo", 7)), createHash("sha256")
    .update(`{"transport":"forge","repository":"Team/Repo","pullRequest":7,"headSha":"${HEAD}"}`, "utf8").digest("hex"));
});

const open = (path: string) => {
  const db = ControlPlaneDb.open(path);
  const decide = (sessionId: string, occurrenceId: string, claimed: ForgeMerge, armed = true) => {
    const resourceSnapshot: WorkflowDecisionResourceSnapshot = { category: "pr_merge", ...claimed, reviewResult: "merge",
      requiredChecks: { headSha: claimed.headSha, status: "passed", checkedAt: 1, checks: [{ name: "CI", state: "passed" }] } };
    assert.ok(db.createWorkflowDecision({ requestId: occurrenceId, occurrenceId, sessionId, controllingSessionId: "parent",
      category: "pr_merge", resourceKey: occurrenceId, resourceSnapshot, resourceDigest: "b".repeat(64), policyRevision: 1,
      authority: "orchestrator", createdAt: 10 }));
    assert.ok(db.resolveWorkflowDecision(occurrenceId, "orchestrator", "approved", 11));
    if (armed) assert.ok(db.armWorkflowDecisionAction(occurrenceId,
      { kind: "pr_merge_enqueue", command: "exact-command", commandDigest: COMMAND_DIGEST, armedAt: 12 }));
  };
  /** Settle as versions before #1450 did: a session-scoped receipt and no claim. */
  const settleLegacy = (sessionId: string, occurrenceId: string, receiptDigest: string) =>
    assert.equal(db.consumeReconciledWorkflowDecisionActionWithReceipt(sessionId, occurrenceId, COMMAND_DIGEST, receiptDigest, 20,
      { forgeAttested: true })?.decision.status, "consumed");
  const settle = (occurrenceId: string, forgeMerge: ForgeMerge) =>
    db.consumeReconciledWorkflowDecisionActionWithReceipt("sibling", occurrenceId, COMMAND_DIGEST,
      forgeMergeReceiptDigest(forgeMerge), 30, { forgeAttested: true, forgeMerge });
  const claims = () => (db.raw().prepare("SELECT merge_digest FROM workflow_merge_claims ORDER BY merge_digest").all() as
    Array<{ merge_digest: string }>).map((row) => row.merge_digest);
  return { db, decide, settleLegacy, settle, claims };
};

const withDatabase = (run: (path: string) => void) => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-merge-claims-"));
  const path = join(root, "control-plane.db");
  try {
    const { db } = open(path);
    db.registerRunner({ runnerId: "r", hostname: "host", os: "linux", version: "test", workspaces: [{ id: "w", name: "W", path: "/w" }],
      agents: [{ id: "agent", name: "Agent", command: "claude", args: [], env: {}, driver: "claude-code",
        context: { kind: "native" }, available: true }] }, 1, PROTOCOL_VERSION);
    for (const id of ["parent", "child", "sibling"]) {
      db.createSession({ id, runnerId: "r", workspaceId: "w", agentId: "agent", title: id, useWorktree: false,
        driver: "claude-code", config: {}, now: 1, ...(id === "parent" ? {} : { parentSessionId: "parent" }) });
    }
    db.close();
    run(path);
  } finally { rmSync(root, { recursive: true, force: true }); }
};

test("an upgrade claims the merges earlier versions settled, before their sessions are deleted", () => withDatabase((path) => {
  const legacy = open(path);
  legacy.decide("child", "armed", merge("picoduck/wollipog", 1));
  legacy.settleLegacy("child", "armed", forgeMergeReceiptDigest(merge("picoduck/wollipog", 1)));
  // Neither of these armed merges was settled by a forge merge proof.
  legacy.decide("child", "provider", merge("picoduck/wollipog", 2));
  legacy.settleLegacy("child", "provider", "e".repeat(64));
  legacy.decide("child", "unsettled", merge("picoduck/wollipog", 3));
  // Decisions that were never armed left no receipt.
  legacy.decide("child", "found-merged", merge("picoduck/wollipog", 4), false);
  legacy.decide("child", "reconciled", merge("picoduck/wollipog", 5), false);
  legacy.decide("child", "enqueued", merge("picoduck/wollipog", 6), false);
  legacy.db.recordWorkflowDecisionForgeAction("found-merged",
    { kind: "pr_merge_enqueue", attempts: 1, outcome: "already_merged", updatedAt: 15 });
  legacy.db.recordWorkflowDecisionForgeAction("reconciled",
    { kind: "pr_merge_enqueue", attempts: 1, outcome: "uncertain", updatedAt: 15 });
  legacy.db.recordWorkflowDecisionForgeAction("enqueued",
    { kind: "pr_merge_enqueue", attempts: 1, outcome: "enqueued", updatedAt: 15 });
  for (const id of ["found-merged", "reconciled", "enqueued"]) assert.ok(legacy.db.consumeWorkflowDecision(id, 20));
  const audit = legacy.db.raw().prepare(`INSERT INTO governance_audit (audit_id, session_id, request_id, approval_kind, stage,
    outcome, actor_kind, actor_id, scope, created_at) VALUES (?, 'child', ?, 'workflow_decision', 'resolution', 'consumed', 'system', ?, '{}', 20)`);
  audit.run("audit-1", "reconciled", "workflow-decision-action-reconciliation");
  audit.run("audit-2", "enqueued", "workflow-decision-forge-action");
  legacy.db.raw().exec("DROP TABLE workflow_merge_claims");
  legacy.db.close();

  const upgraded = open(path);
  try {
    assert.deepEqual(upgraded.claims(), [1, 4, 5].map((number) => forgeMergeClaimDigest(merge("picoduck/wollipog", number))).sort());
    upgraded.db.deleteSession("child");
    for (const [number, settles] of [[1, false], [2, true], [3, true], [4, false], [5, false], [6, true]] as const) {
      const respelled = merge("PicoDuck/Wollipog", number);
      upgraded.decide("sibling", `again-${number}`, respelled);
      assert.equal(upgraded.settle(`again-${number}`, respelled) !== null, settles, `pull request ${number}`);
      assert.equal(upgraded.db.workflowDecisionByOccurrence(`again-${number}`)?.status, settles ? "consumed" : "approved");
    }
  } finally { upgraded.db.close(); }
}));

test("a merge an older version settles during a rollback is claimed at the next upgrade", () => withDatabase((path) => {
  open(path).db.close();
  const rolledBack = open(path);
  rolledBack.decide("child", "during-rollback", merge("picoduck/wollipog"));
  rolledBack.settleLegacy("child", "during-rollback", forgeMergeReceiptDigest(merge("picoduck/wollipog")));
  assert.deepEqual(rolledBack.claims(), []);
  rolledBack.db.close();
  const upgraded = open(path);
  try { assert.deepEqual(upgraded.claims(), [forgeMergeClaimDigest(merge("picoduck/wollipog"))]); }
  finally { upgraded.db.close(); }
}));

test("a refused claim leaves no receipt behind, and a claim stores only a digest and a time", () => withDatabase((path) => {
  const { db, decide, settle, claims } = open(path);
  try {
    decide("sibling", "first", merge("picoduck/wollipog"));
    decide("sibling", "second", merge("PICODUCK/WOLLIPOG"));
    assert.ok(settle("first", merge("picoduck/wollipog")));
    // The first settlement supersedes the session's other approvals of one command; restore this one.
    db.raw().prepare("UPDATE workflow_decisions SET status='approved', superseded_by=NULL WHERE occurrence_id='second'").run();
    const receipts = () => db.raw().prepare("SELECT COUNT(*) AS count FROM workflow_decision_action_receipts").get()?.count;
    const before = receipts();
    assert.equal(settle("second", merge("PICODUCK/WOLLIPOG")), null);
    assert.equal(receipts(), before);
    assert.deepEqual(claims(), [forgeMergeClaimDigest(merge("picoduck/wollipog"))]);
    assert.deepEqual(db.raw().prepare("PRAGMA table_info(workflow_merge_claims)").all().map((column) => column.name),
      ["merge_digest", "claimed_at"]);
    assert.deepEqual(db.raw().prepare("PRAGMA foreign_key_list(workflow_merge_claims)").all(), []);
  } finally { db.close(); }
}));
