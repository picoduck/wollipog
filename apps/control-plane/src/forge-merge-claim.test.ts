import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { PROTOCOL_VERSION, type WorkflowDecisionResourceSnapshot } from "@wollipog/protocol";
import { ControlPlaneDb } from "./db.js";
import { forgeMergeAddressUnknown, forgeMergeClaimDigest, forgeMergeReceiptDigest, type ForgeMerge } from "./forge-merge-claim.js";

const HEAD = "a".repeat(40);
const COMMAND_DIGEST = "c".repeat(64);
const merge = (repository: string, pullRequest = 1450, headSha = HEAD): ForgeMerge => ({ repository, pullRequest, headSha });

test("a merge claim is the same for every letter case of its repository", () => {
  for (const [written, respelled] of [
    ["picoduck/wollipog", "PICODUCK/Wollipog"],
    ["gitlab.example.com/group/sub/project", "GitLab.Example.com/Group/Sub/PROJECT"],
  ] as const) {
    assert.equal(forgeMergeClaimDigest(merge(written)), forgeMergeClaimDigest(merge(respelled)), respelled);
  }
  const distinct = [merge("group/project"), merge("group/other"), merge("group/project", 1451),
    merge("group/project", 1450, "b".repeat(40)), merge("gitlab.example.com/group/project"),
    merge("gitlab.other.com/group/project"), merge("gitlab.example.com/group/sub/project"),
    merge("gitlab.example.com:8443/group/project"), merge("gitlab.example.com:443/group/project")];
  assert.equal(new Set(distinct.map(forgeMergeClaimDigest)).size, distinct.length,
    "another repository, host, port, namespace, pull request or head is another merge");
});

test("GitLab's own address decides which merge a claim names, however the host was written", () => {
  const at = (repository: string, webUrl?: string) => forgeMergeClaimDigest({ ...merge(repository), webUrl });
  const https = "https://gitlab.example.com/Group/Project/-/merge_requests/1450";
  const claim = at("gitlab.example.com/group/project");
  for (const host of ["gitlab.example.com", "gitlab.example.com:443", "gitlab.example.com:0443", "gitlab.internal"]) {
    assert.equal(at(`${host}/group/project`, https), claim, `${host} reached the same merge request`);
  }
  assert.equal(at("gitlab.example.com/group/project", "https://gitlab.example.com/group/project/merge_requests/1450"), claim,
    "an older GitLab's address");
  const distinct = [https, "http://gitlab.example.com/group/project/-/merge_requests/1450",
    "http://gitlab.example.com:443/group/project/-/merge_requests/1450", "https://gitlab.example.com:8443/group/project/-/merge_requests/1450",
    "https://gitlab.example.com/gitlab/group/project/-/merge_requests/1450"].map((webUrl) => at("gitlab.example.com/group/project", webUrl));
  assert.equal(new Set(distinct).size, distinct.length, "another scheme, port or path is another installation");
  for (const unusable of ["not an address", "https://gitlab.example.com/group/project/-/merge_requests/9", "ssh://gitlab.example.com/a/b/-/merge_requests/1450"]) {
    assert.equal(at("gitlab.example.com/group/project", unusable), claim, `${unusable} leaves the written name`);
  }
});

test("every GitLab merge needs GitLab's own address, and a GitHub one needs none", () => {
  const unknown = (repository: string, webUrl?: string) => forgeMergeAddressUnknown({ repository, pullRequest: 1450, webUrl });
  for (const repository of ["gitlab.com/group/project", "gitlab.example.com/group/project", "gitlab.example.com:443/group/project"]) {
    assert.equal(unknown(repository), true, repository);
    assert.equal(unknown(repository, "https://gitlab.example.com/group/project/-/merge_requests/9"), true, "another merge request's address");
    assert.equal(unknown(repository, "https://gitlab.example.com/group/project/-/merge_requests/1450"), false, repository);
  }
  assert.equal(unknown("picoduck/wollipog"), false);
});

test("the receipt digest keeps the format earlier versions stored", () => {
  assert.equal(forgeMergeReceiptDigest(merge("Team/Repo", 7)), createHash("sha256")
    .update(`{"transport":"forge","repository":"Team/Repo","pullRequest":7,"headSha":"${HEAD}"}`, "utf8").digest("hex"));
});

const open = (path: string) => {
  const db = ControlPlaneDb.open(path);
  const decide = (sessionId: string, occurrenceId: string, { webUrl: _notStored, ...claimed }: ForgeMerge, armed = true) => {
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
  // Its audit entry is past retention, or a crash kept it from being written.
  legacy.decide("child", "audit-pruned", merge("picoduck/wollipog", 7), false);
  legacy.decide("child", "reconciled-enqueue", merge("picoduck/wollipog", 8), false);
  legacy.db.recordWorkflowDecisionForgeAction("found-merged",
    { kind: "pr_merge_enqueue", attempts: 1, outcome: "already_merged", updatedAt: 15 });
  legacy.db.recordWorkflowDecisionForgeAction("reconciled",
    { kind: "pr_merge_enqueue", attempts: 1, outcome: "uncertain", updatedAt: 15 });
  legacy.db.recordWorkflowDecisionForgeAction("enqueued",
    { kind: "pr_merge_enqueue", attempts: 1, outcome: "enqueued", updatedAt: 15 });
  legacy.db.recordWorkflowDecisionForgeAction("audit-pruned",
    { kind: "pr_merge_enqueue", attempts: 1, outcome: "uncertain", updatedAt: 15 });
  legacy.db.recordWorkflowDecisionForgeAction("reconciled-enqueue",
    { kind: "pr_merge_enqueue", attempts: 1, outcome: "enqueued", updatedAt: 15 });
  // A reconcile consumed these two while the enqueue ran; its late result then replaced the record.
  for (const [id, number, outcome] of [["late-refusal", 9, "refused"], ["late-enqueue", 10, "enqueued"]] as const) {
    legacy.decide("child", id, merge("picoduck/wollipog", number), false);
    legacy.db.recordWorkflowDecisionForgeAction(id, { kind: "pr_merge_enqueue", attempts: 1, outcome: "in_progress", updatedAt: 15 });
    assert.ok(legacy.db.consumeWorkflowDecision(id, 20));
    legacy.db.recordWorkflowDecisionForgeAction(id, { kind: "pr_merge_enqueue", attempts: 1, outcome, updatedAt: 25 });
  }
  // The clock stepped back between an ordinary enqueue's result and its consumption.
  legacy.decide("child", "clock-step", merge("picoduck/wollipog", 12), false);
  legacy.db.recordWorkflowDecisionForgeAction("clock-step", { kind: "pr_merge_enqueue", attempts: 1, outcome: "enqueued", updatedAt: 25 });
  assert.ok(legacy.db.consumeWorkflowDecision("clock-step", 20));
  // Consumed with no record of what settled it, so nothing shows a forge proof.
  legacy.decide("child", "unknown", merge("picoduck/wollipog", 11), false);
  assert.ok(legacy.db.consumeWorkflowDecision("unknown", 20));
  for (const id of ["found-merged", "reconciled", "enqueued", "audit-pruned", "reconciled-enqueue"]) assert.ok(legacy.db.consumeWorkflowDecision(id, 20));
  const audit = legacy.db.raw().prepare(`INSERT INTO governance_audit (audit_id, session_id, request_id, approval_kind, stage,
    outcome, actor_kind, actor_id, scope, created_at) VALUES (?, 'child', ?, 'workflow_decision', 'resolution', 'consumed', 'system', ?, '{}', 20)`);
  audit.run("audit-1", "reconciled", "workflow-decision-action-reconciliation");
  audit.run("audit-2", "enqueued", "workflow-decision-forge-action");
  audit.run("audit-3", "reconciled-enqueue", "workflow-decision-action-reconciliation");
  audit.run("audit-4", "late-enqueue", "workflow-decision-action-reconciliation");
  audit.run("audit-5", "clock-step", "workflow-decision-forge-action");
  legacy.db.raw().exec("DROP TABLE workflow_merge_claims");
  legacy.db.close();

  const upgraded = open(path);
  try {
    assert.deepEqual(upgraded.claims(), [1, 4, 5, 7, 8, 9, 10].map((number) => forgeMergeClaimDigest(merge("picoduck/wollipog", number))).sort());
    upgraded.db.deleteSession("child");
    for (const [number, settles] of [[1, false], [2, true], [3, true], [4, false], [5, false], [6, true],
      [7, false], [8, false], [9, false], [10, false], [11, true], [12, true]] as const) {
      const respelled = merge("PicoDuck/Wollipog", number);
      upgraded.decide("sibling", `again-${number}`, respelled);
      assert.equal(upgraded.settle(`again-${number}`, respelled) !== null, settles, `pull request ${number}`);
      assert.equal(upgraded.db.workflowDecisionByOccurrence(`again-${number}`)?.status, settles ? "consumed" : "approved");
    }
  } finally { upgraded.db.close(); }
}));

test("reopening never adds a claim for a GitLab merge already claimed by its address", () => withDatabase((path) => {
  const http = { ...merge("gitlab.example.com/group/project"), webUrl: "http://gitlab.example.com/group/project/-/merge_requests/1450" };
  const https = { ...merge("gitlab.example.com:443/group/project"), webUrl: "https://gitlab.example.com/group/project/-/merge_requests/1450" };
  const first = open(path);
  first.decide("sibling", "http", http);
  assert.ok(first.settle("http", http));
  const claimed = first.claims();
  first.db.close();
  const second = open(path);
  assert.deepEqual(second.claims(), claimed);
  second.decide("sibling", "https", https);
  assert.ok(second.settle("https", https), "the HTTPS installation of the same host is another merge");
  assert.equal(second.claims().length, 2);
  second.db.close();
  const third = open(path);
  try { assert.equal(third.claims().length, 2); } finally { third.db.close(); }
}));

test("a GitLab merge settled before addresses were recorded stays claimed under its written name", () => withDatabase((path) => {
  const legacy = open(path);
  const written = merge("gitlab.example.com/group/project");
  legacy.decide("child", "legacy", written);
  legacy.settleLegacy("child", "legacy", forgeMergeReceiptDigest(written));
  legacy.db.close();
  const upgraded = open(path);
  try {
    upgraded.db.deleteSession("child");
    const again = { ...merge("GitLab.example.com/Group/Project"), webUrl: "http://gitlab.example.com/group/project/-/merge_requests/1450" };
    upgraded.decide("sibling", "again", again);
    assert.equal(upgraded.settle("again", again), null);
    assert.equal(upgraded.db.workflowDecisionByOccurrence("again")?.status, "approved");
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

test("the upgrade finds each forge receipt among thousands its session kept", () => withDatabase((path) => {
  const legacy = open(path);
  const numbers = Array.from({ length: 200 }, (_, index) => index + 1);
  legacy.db.raw().exec("BEGIN");
  const decision = legacy.db.raw().prepare(`INSERT INTO workflow_decisions (request_id, occurrence_id, session_id, controlling_session_id,
    category, resource_key, resource_snapshot, resource_digest, policy_revision, authority, status, created_at, resolved_at, consumed_at,
    action_command_digest) VALUES (?, ?, 'child', 'parent', 'pr_merge', ?, ?, 'digest', 1, 'orchestrator', 'consumed', 10, 11, 20, ?)`);
  for (const number of numbers) {
    const id = `merge-${number}`;
    decision.run(id, id, id, JSON.stringify({ category: "pr_merge", ...merge("picoduck/wollipog", number) }), COMMAND_DIGEST);
    // Every other merge was settled by a provider receipt instead.
    if (number % 2 === 0) legacy.db.claimWorkflowDecisionActionReceipt("child",
      forgeMergeReceiptDigest(merge("picoduck/wollipog", number)), COMMAND_DIGEST, 20);
  }
  for (let index = 0; index < 10_000; index += 1) {
    legacy.db.claimWorkflowDecisionActionReceipt("child", `provider-${index}`, COMMAND_DIGEST, 20);
  }
  legacy.db.raw().exec("COMMIT");
  legacy.db.close();
  const upgraded = open(path);
  try {
    assert.deepEqual(upgraded.claims(), numbers.filter((number) => number % 2 === 0)
      .map((number) => forgeMergeClaimDigest(merge("picoduck/wollipog", number))).sort());
  } finally { upgraded.db.close(); }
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
      ["merge_digest", "name_digest", "claimed_at"]);
    assert.deepEqual(db.raw().prepare("PRAGMA foreign_key_list(workflow_merge_claims)").all(), []);
  } finally { db.close(); }
}));
