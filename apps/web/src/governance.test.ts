import assert from "node:assert/strict";
import { test } from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { GovernanceAuditEntry } from "@wollipog/protocol";
import {
  decisionHistory,
  humanDecisionPresentation,
  indexTranscriptDecisionRows,
  landedGovernanceAnchors,
  governanceAuditPresentation,
  governanceDecisions,
  mergeGovernanceDecisions,
  sameGovernanceSnapshot,
  transcriptGovernanceDecisions,
  transcriptRowForDecision,
} from "./governance.js";
import {
  decisionActorName,
  decisionRecordText,
  governanceDecisionRecord,
  GovernancePolicyNamesContext,
  type DecisionNames,
} from "./decision-record.js";
import { ViewerIdentityContext, viewerIdentity, type ViewerIdentity } from "./resolver-identity.js";
import { isCollapsibleWorkItem, type TimelineItem } from "./timeline.js";
import { DecisionHistoryPanel } from "./components/DecisionHistoryPanel.js";

function entry(overrides: Partial<GovernanceAuditEntry>): GovernanceAuditEntry {
  return {
    auditId: "audit-1",
    requestId: "hook-1",
    approvalKind: "policy_hook",
    stage: "resolution",
    outcome: "allowed",
    actor: { kind: "human", id: "user-ada" },
    scope: { sessionId: "session-1", runnerId: "runner-1" },
    timestamp: 1,
    ...overrides,
  };
}

const events = [
  { seq: 1, ts: 100 },
  { seq: 2, ts: 200 },
  { seq: 3, ts: 300 },
];

function message(id: number): TimelineItem {
  return { kind: "agent_message", id, text: `m${id}` } as TimelineItem;
}

/** A collapsible "work" item — the kind groupTimeline folds into a "Worked" block. */
function work(id: number): TimelineItem {
  return { kind: "agent_thought", id, text: `t${id}` } as TimelineItem;
}

test("hook governance audit has distinct policy, human, timeout, and abandonment outcomes", () => {
  assert.deepEqual(governanceAuditPresentation(entry({
    stage: "policy_decision",
    outcome: "denied",
    actor: { kind: "policy", id: "deny-shell" },
  })), {
    outcome: "blocked",
    actor: { kind: "policy", policyId: "deny-shell" },
    detail: "The matched policy denied this tool.",
  });
  assert.deepEqual(governanceAuditPresentation(entry({ outcome: "denied" })), {
    outcome: "rejected",
    actor: { kind: "member", userId: "user-ada" },
    detail: "The suspended tool invocation was blocked.",
  });
  assert.deepEqual(governanceAuditPresentation(entry({
    outcome: "denied",
    actor: { kind: "system", id: "decision-history-unavailable" },
  })), {
    outcome: "blocked",
    actor: { kind: "wollipog" },
    detail: "The tool was denied because its approval could not be completed safely.",
  });
  assert.deepEqual(governanceAuditPresentation(entry({
    outcome: "timed_out",
    actor: { kind: "system", id: "policy-ask-timeout" },
    governancePolicyId: "ask-deploys",
  })), {
    outcome: "timed_out",
    actor: { kind: "policy", policyId: "ask-deploys" },
    detail: "The policy deadline expired, so the tool was denied.",
  });
  assert.deepEqual(governanceAuditPresentation(entry({ outcome: "allowed" }))?.actor, { kind: "member", userId: "user-ada" });
  assert.equal(governanceAuditPresentation(entry({ outcome: "allowed" }))?.outcome, "allowed");
  assert.deepEqual(governanceAuditPresentation(entry({
    outcome: "allowed",
    actor: { kind: "policy", id: "allow-read" },
  }))?.outcome, "allowed");
  assert.equal(governanceAuditPresentation(entry({
    outcome: "aborted",
    actor: { kind: "system", id: "session-stopped" },
  }))?.outcome, "ended_early");
  assert.equal(governanceAuditPresentation(entry({
    approvalKind: "question",
    stage: "policy_decision",
    outcome: "answered",
    actor: { kind: "policy", id: "questions:review" },
  }))?.outcome, "answered_by_policy");
  // The audit records a policy's denial at policy_decision and again at resolution: one row.
  assert.equal(governanceAuditPresentation(entry({ outcome: "denied", actor: { kind: "policy", id: "deny-shell" } })), null);
});

function viewer(userId: string, members: Array<[string, string]>): ViewerIdentity {
  return viewerIdentity({
    context: {
      userId, userName: "", organizationId: "org-1", organizationName: "Org", role: "operator",
      deviceId: null, localBootstrap: false,
    },
    organizations: [],
    memberships: members.map(([memberId, userName]) => ({
      organizationId: "org-1", organizationName: "Org", userId: memberId, userName,
      userStatus: "active", role: "operator", createdAt: 1,
    })),
    teams: [],
  });
}

function historyAs(
  viewing: ViewerIdentity | null,
  decisions: ReturnType<typeof governanceDecisions>,
  policies: ReadonlyMap<string, string> | null = null,
): string {
  return renderToStaticMarkup(React.createElement(
    GovernancePolicyNamesContext.Provider,
    { value: { names: policies, load: () => {}, invalidate: () => {} } },
    React.createElement(
      ViewerIdentityContext.Provider,
      { value: viewing },
      React.createElement(DecisionHistoryPanel, { decisions }),
    ),
  ));
}

function names(viewing: ViewerIdentity | null, policies: Record<string, string> = {}): DecisionNames {
  return { viewer: viewing, policyName: (id) => policies[id], sessionTitle: () => undefined };
}

const rowText = (decision: ReturnType<typeof governanceDecisions>[number], viewing: ViewerIdentity | null, policies?: Record<string, string>) =>
  decisionRecordText(governanceDecisionRecord(decision), names(viewing, policies));

test("a member's decision is named relative to the viewer, never by raw user id (#2527)", () => {
  const ada = viewer("user-ada", [["user-ada", "Ada Lovelace"], ["user-grace", "Grace Hopper"], ["user-anon", " "]]);
  const grace = viewer("user-grace", [["user-ada", "Ada Lovelace"], ["user-grace", "Grace Hopper"]]);
  const [approved] = governanceDecisions([entry({ outcome: "allowed", scope: { sessionId: "s", runnerId: "r", toolName: "Bash" } })]);
  const [denied] = governanceDecisions([entry({ outcome: "denied", actor: { kind: "human", id: "user-grace" } })]);
  const [unnamed] = governanceDecisions([entry({ outcome: "denied", actor: { kind: "human", id: "user-anon" } })]);
  const [departed] = governanceDecisions([entry({ outcome: "allowed", actor: { kind: "human", id: "user-gone" } })]);

  assert.equal(rowText(approved!, ada), "Allowed Bash by You");
  assert.equal(decisionActorName(approved!.actor, names(grace)), "Ada Lovelace");
  assert.equal(rowText(approved!, grace), "Allowed Bash by Ada Lovelace");
  assert.equal(rowText(denied!, ada), "Rejected Tool Request by Grace Hopper");
  assert.equal(rowText(unnamed!, ada), "Rejected Tool Request by Another Member");
  assert.equal(rowText(departed!, ada), "Allowed Tool Request by Another Member");

  // A single-member installation keeps "You", whatever id an older record carries.
  const solo = viewer("user-local", [["user-local", "Local owner"]]);
  assert.equal(rowText(departed!, solo), "Allowed Tool Request by You");

  // An unknown viewer, or a shared decision with no recorded member, stays neutral.
  assert.equal(rowText(approved!, null), "Allowed Bash");
  const [anonymous] = governanceDecisions([entry({ outcome: "allowed", actor: { kind: "human" } })]);
  assert.equal(rowText(anonymous!, ada), "Allowed Tool Request");

  const history = historyAs(grace, [approved!, denied!, departed!]);
  assert.match(history, /aria-label="Allowed Bash by Ada Lovelace"/);
  assert.match(history, /aria-label="Rejected Tool Request by You"/);
  assert.match(history, /aria-label="Allowed Tool Request by Another Member"/);
  assert.match(history, /<dt>Decided By<\/dt><dd>Ada Lovelace<\/dd>/);
  assert.doesNotMatch(history, /user-(ada|grace|gone)/, "no raw user id is rendered");
  assert.doesNotMatch(historyAs(null, [approved!, denied!]), /user-|by You|Decided By/);
});

test("a policy's decision names the policy, never its id, and Decided By appears once (#2204)", () => {
  const [blocked] = governanceDecisions([entry({
    auditId: "audit-block", stage: "policy_decision", outcome: "denied",
    actor: { kind: "policy", id: "deny-shell" }, governancePolicyId: "deny-shell",
    scope: { sessionId: "s", runnerId: "r", toolName: "Bash", path: "/repo", branch: "main" },
  })]);
  const [timedOut] = governanceDecisions([entry({
    auditId: "audit-timeout", outcome: "timed_out", actor: { kind: "system", id: "policy-ask-timeout" },
    governancePolicyId: "ask-deploys",
  })]);
  const [failClosed] = governanceDecisions([entry({
    auditId: "audit-fail", outcome: "denied", actor: { kind: "system", id: "decision-history-unavailable" },
  })]);
  const policies = new Map([["deny-shell", "No Shell in Production"], ["ask-deploys", "Ask Before Deploys"]]);
  assert.equal(rowText(blocked!, null, Object.fromEntries(policies)), "Blocked Bash by No Shell in Production");
  assert.equal(rowText(timedOut!, null, Object.fromEntries(policies)), "Timed Out Tool Request by Ask Before Deploys");
  assert.equal(rowText(failClosed!, null), "Blocked Tool Request by Wollipog");
  // Before the names load (or where they cannot), a policy is "Policy", never its id.
  assert.equal(rowText(blocked!, null), "Blocked Bash by Policy");

  const html = historyAs(null, [blocked!, timedOut!, failClosed!], policies);
  assert.match(html, /data-decision-outcome="blocked"[^>]*data-audit-id="audit-block"/);
  assert.match(html, /<span class="tl-decision-outcome t-danger">Blocked<\/span>/);
  assert.match(html, /<span class="tl-decision-outcome t-warning">Timed Out<\/span>/);
  assert.match(html, /<span class="tl-decision-by">by No Shell in Production<\/span>/);
  assert.equal(html.match(/<dt>Decided By<\/dt>/g)?.length, 3, "Decided By once per row");
  assert.match(html, /<dt>Tool<\/dt><dd>Bash<\/dd><dt>Path<\/dt><dd>\/repo<\/dd><dt>Branch<\/dt><dd>main<\/dd>/);
  assert.match(html, /<dt>Recorded<\/dt>/);
  assert.match(html, /Copy Audit ID/);
  const visible = html.replace(/<[^>]+>/g, " ");
  assert.doesNotMatch(visible, /deny-shell|ask-deploys|audit-block|hook-1|Policy ·/, "ids are only copied");
});

test("decision history identifies disconnected hook and permission decisions once", () => {
  const rows = (["policy_hook", "permission"] as const).map(approvalKind => entry({
    auditId: "disconnected_" + approvalKind, approvalKind, actor: { kind: "policy", id: "rule" },
  }));
  const history = decisionHistory([...rows, ...rows]);
  assert.equal(history.length, 2);
  for (const decision of history) assert.match(decision.detail!, /while disconnected/);
  assert.doesNotMatch(decisionHistory([entry({})])[0]!.detail!, /while disconnected/);
});

test("non-hook audit entries produce no governance outcome", () => {
  assert.equal(governanceAuditPresentation(entry({ approvalKind: "permission" })), null);
});

test("decisions are deduplicated, oldest-first, and preserve server order for tied timestamps", () => {
  const decisions = governanceDecisions([
    entry({ auditId: "c", requestId: "hook-c", timestamp: 300 }),
    entry({ auditId: "b", requestId: "hook-b", timestamp: 200 }),
    entry({ auditId: "a", requestId: "hook-a", timestamp: 200 }),
    entry({ auditId: "c", requestId: "hook-c", timestamp: 300 }),
  ]);
  assert.deepEqual(decisions.map((d) => d.auditId), ["b", "a", "c"]);
});

test("decisions never carry request content, answers, or credentials", () => {
  const [decision] = governanceDecisions([entry({
    contentDigest: "sha256:deadbeef",
    governancePolicyId: "deny-shell",
  })]);
  assert.deepEqual(Object.keys(decision!).sort(), [
    "actor", "auditId", "detail", "outcome", "policyId", "requestId", "timestamp",
  ]);
  assert.doesNotMatch(JSON.stringify(decision), /deadbeef/);
});

test("an unchanged newest-N snapshot is recognised so the transcript is not re-derived", () => {
  const a = [entry({ auditId: "x" }), entry({ auditId: "y" })];
  assert.equal(sameGovernanceSnapshot(a, [entry({ auditId: "x" }), entry({ auditId: "y" })]), true);
  assert.equal(sameGovernanceSnapshot(a, [entry({ auditId: "x" })]), false);
  assert.equal(sameGovernanceSnapshot(a, [entry({ auditId: "z" }), entry({ auditId: "y" })]), false);
});

test("outcomes whose request already renders in place are not annotated twice", () => {
  const decisions = governanceDecisions([
    entry({ auditId: "q", requestId: "question-1", approvalKind: "question", outcome: "answered", actor: { kind: "policy", id: "p" } }),
    entry({ auditId: "h", requestId: "hook-1" }),
  ]);
  const items: TimelineItem[] = [
    { kind: "question", id: 1, requestId: "question-1", questions: [], answered: true } as TimelineItem,
  ];
  assert.deepEqual(transcriptGovernanceDecisions(decisions, items).map((d) => d.auditId), ["h"]);
});

test("a native hook event suppresses matching audit outcomes but not a later fail-closed override", () => {
  const decisions = governanceDecisions([
    entry({ auditId: "policy-row", requestId: "hook-native", stage: "policy_decision", outcome: "denied", actor: { kind: "policy" } }),
    entry({ auditId: "resolution-row", requestId: "hook-native", outcome: "denied" }),
    entry({
      auditId: "fail-closed-row",
      requestId: "hook-native",
      outcome: "denied",
      actor: { kind: "system", id: "decision-history-unavailable" },
    }),
  ]);
  const native: TimelineItem = {
    kind: "governance_decision",
    id: 42,
    decision: { ...decisions[0]!, auditId: "native-resolution", requestId: "hook-native" },
  };
  assert.deepEqual(transcriptGovernanceDecisions(decisions, [native]).map((decision) => decision.auditId), [
    "fail-closed-row",
  ]);
});

test("a governance row lands after the last event at or before its timestamp", () => {
  for (const [timestamp, index] of [[250, 2], [300, 3], [99, 0]]) {
    const merged = mergeGovernanceDecisions([message(1), message(2), message(3)],
      governanceDecisions([entry({ auditId: `at-${timestamp}`, timestamp })]), events);
    assert.equal(merged.findIndex(item => item.kind === "governance_decision"), index);
  }

  const decisions = governanceDecisions([entry({ auditId: "h", timestamp: 250 })]);
  const merged = mergeGovernanceDecisions([message(1), message(2), message(3)], decisions, events);
  assert.deepEqual(merged.map((item) => item.kind), [
    "agent_message", "agent_message", "governance_decision", "agent_message",
  ]);
});

test("transcript insertion preserves server order when decisions share an anchor and timestamp", () => {
  const decisions = governanceDecisions([
    entry({ auditId: "z-first", requestId: "hook-z", timestamp: 150 }),
    entry({ auditId: "a-second", requestId: "hook-a", timestamp: 150 }),
  ]);
  const merged = mergeGovernanceDecisions([message(1), message(2)], decisions, events.slice(0, 2));
  assert.deepEqual(
    merged.flatMap((item) => item.kind === "governance_decision" ? [item.decision.auditId] : []),
    ["z-first", "a-second"],
  );
});

test("an outcome older than the loaded window pins to the window head instead of being dropped", () => {
  const decisions = governanceDecisions([entry({ auditId: "h", timestamp: 10 })]);
  const merged = mergeGovernanceDecisions([message(2), message(3)], decisions, events.slice(1));
  assert.equal(merged[0]!.kind, "governance_decision");
  assert.equal(merged.length, 3);
});

test("appending live events keeps existing governance rows in place and adds no duplicates", () => {
  const decisions = governanceDecisions([
    entry({ auditId: "h1", requestId: "hook-1", timestamp: 150 }),
    entry({ auditId: "h2", requestId: "hook-2", timestamp: 250, outcome: "denied" }),
  ]);
  const before = mergeGovernanceDecisions([message(1), message(2)], decisions, events.slice(0, 2));
  const after = mergeGovernanceDecisions([message(1), message(2), message(3)], decisions, events);
  const ids = (items: TimelineItem[]) =>
    items.map((item) => item.kind === "governance_decision" ? `g:${item.decision.auditId}` : `e:${item.id}`);
  assert.deepEqual(ids(before), ["e:1", "g:h1", "e:2", "g:h2"]);
  assert.deepEqual(ids(after), ["e:1", "g:h1", "e:2", "g:h2", "e:3"]);
  // Stable synthetic ids: the row keeps its virtual-list identity (and open disclosure) across
  // refetches of the snapshot.
  assert.deepEqual(
    before.filter((i) => i.kind === "governance_decision").map((i) => i.id),
    after.filter((i) => i.kind === "governance_decision").map((i) => i.id),
  );
});

test("a transcript with no governance activity keeps its array identity", () => {
  const items = [message(1)];
  assert.equal(mergeGovernanceDecisions(items, [], events), items);
});

test("a person's decisions are in Decision History in the requestDecision vocabulary, never the transcript merge (#2213)", () => {
  const person = { kind: "human" as const, id: "user-ada" };
  const entries = [
    entry({ auditId: "allow", requestId: "perm-1", approvalKind: "permission", outcome: "allowed", actor: person, timestamp: 100, scope: { sessionId: "session-1", runnerId: "runner-1", toolName: "Bash" } }),
    entry({ auditId: "reject", requestId: "perm-2", approvalKind: "permission", outcome: "denied", actor: person, timestamp: 200 }),
    entry({ auditId: "answer", requestId: "question-1", approvalKind: "question", outcome: "answered", actor: person, timestamp: 300 }),
    entry({ auditId: "block", requestId: "hook-1", stage: "policy_decision", outcome: "denied", actor: { kind: "policy", id: "deny-shell" }, governancePolicyId: "deny-shell", timestamp: 400 }),
  ];
  assert.deepEqual(governanceDecisions(entries).map((decision) => decision.auditId), ["block"],
    "the transcript merge keeps its current inputs");
  const history = decisionHistory(entries);
  assert.deepEqual(history.map((decision) => decision.outcome), ["allowed", "rejected", "answered", "blocked"]);
  assert.deepEqual(history.map((decision) => governanceDecisionRecord(decision).title), ["Bash", "Tool Request", "Question", "Tool Request"]);
  assert.deepEqual(history[0]!.actor, { kind: "member", userId: "user-ada" });
});

test("only a person's terminal resolution is their decision", () => {
  const person = { kind: "human" as const, id: "user-ada" };
  const present = (overrides: Partial<GovernanceAuditEntry>) =>
    humanDecisionPresentation(entry({ actor: person, ...overrides }))?.outcome ?? null;
  assert.equal(present({ approvalKind: "permission", outcome: "dismissed" }), "dismissed");
  assert.equal(present({ approvalKind: "question", outcome: "dismissed" }), "dismissed");
  assert.equal(present({ approvalKind: "workflow_decision", outcome: "allowed" }), "allowed");
  assert.equal(present({ approvalKind: "workflow_decision", outcome: "denied" }), "rejected");
  assert.equal(present({ approvalKind: "authentication", outcome: "allowed" }), "resolved");
  assert.equal(present({ approvalKind: "cost_budget", outcome: "allowed" }), "allowed");
  assert.equal(present({ approvalKind: "max_tool_calls", outcome: "denied" }), "rejected");
  // Not a person's decision: a failed delivery, a consumed approval, a request, a parent's answer,
  // a policy-hook ask (the governance presentation owns those).
  assert.equal(present({ approvalKind: "permission", outcome: "delivery_failed" }), null);
  assert.equal(present({ approvalKind: "workflow_decision", outcome: "consumed" }), null);
  assert.equal(present({ approvalKind: "permission", stage: "request", outcome: "pending" }), null);
  assert.equal(present({ approvalKind: "question", outcome: "answered", actor: { kind: "agent", id: "parent" } }), null);
  assert.equal(present({ approvalKind: "policy_hook", outcome: "allowed" }), null);
});

test("a denial says how much of its evidence was unavailable then, and only when some was (#1329)", () => {
  const detail = (workflowDecision: object) => decisionHistory([entry({ approvalKind: "workflow_decision", outcome: "denied",
    actor: { kind: "human", id: "user-ada" }, workflowDecision: {
      parentSessionId: "parent", childSessionId: "child", category: "ui_evidence_approval", policyRevision: 1,
      resourceDigest: "a".repeat(64), evidenceReferences: ["a", "b", "c", "d", "e"], ...workflowDecision } })])[0]!.detail;
  assert.equal(detail({ evidenceUnavailable: [{ evidenceId: "a", reason: "expired" }, { evidenceId: "b", reason: "no_authorization" }] }),
    "The request was rejected. 2 of 5 evidence items were unavailable when this was decided.");
  assert.equal(detail({ evidenceUnavailable: [] }), "The request was rejected.");
  assert.equal(detail({}), "The request was rejected.", "a record from an older server was never judged");
});

test("Decision History titles a person's non-tool decisions by what they settled", () => {
  const person = { kind: "human" as const, id: "user-ada" };
  const titles = decisionHistory([
    entry({ auditId: "w", approvalKind: "workflow_decision", outcome: "allowed", actor: person, timestamp: 1 }),
    entry({ auditId: "a", approvalKind: "authentication", outcome: "dismissed", actor: person, timestamp: 2 }),
    entry({ auditId: "c", approvalKind: "cost_checkpoint", outcome: "allowed", actor: person, timestamp: 3 }),
  ]).map((decision) => governanceDecisionRecord(decision).title);
  assert.deepEqual(titles, ["Workflow Decision", "Sign-In", "Cost Checkpoint"]);
});

test("a tool policy's own resolution of a provider permission is a Policies row, never a transcript row", () => {
  const entries = [
    entry({ auditId: "policy-ask", requestId: "perm-p", approvalKind: "permission", stage: "policy_decision", outcome: "allowed", actor: { kind: "policy", id: "allow-reads" }, governancePolicyId: "allow-reads", timestamp: 10 }),
    entry({ auditId: "policy-allow", requestId: "perm-p", approvalKind: "permission", outcome: "allowed", actor: { kind: "policy", id: "allow-reads" }, governancePolicyId: "allow-reads", timestamp: 11 }),
    entry({ auditId: "policy-deny", requestId: "perm-q", approvalKind: "permission", outcome: "denied", actor: { kind: "policy", id: "deny-shell" }, governancePolicyId: "deny-shell", timestamp: 12 }),
    entry({ auditId: "policy-undelivered", requestId: "perm-r", approvalKind: "permission", outcome: "delivery_failed", actor: { kind: "policy", id: "deny-shell" }, timestamp: 13 }),
  ];
  assert.deepEqual(governanceDecisions(entries), []);
  const history = decisionHistory(entries);
  assert.deepEqual(history.map((decision) => [decision.auditId, decision.outcome]), [["policy-allow", "allowed"], ["policy-deny", "blocked"]]);
  assert.deepEqual(history[0]!.actor, { kind: "policy", policyId: "allow-reads" });
});

test("Show in Transcript picks the occurrence of a reused request id settled nearest the decision", () => {
  const question = (id: number, resolvedAt?: number) => ({
    kind: "question", id, requestId: "q-reused", questions: [], answered: true,
    ...(resolvedAt !== undefined ? { resolvedAt } : {}),
  }) as unknown as TimelineItem;
  const decision = (timestamp: number) => decisionHistory([
    entry({ auditId: `a-${timestamp}`, requestId: "q-reused", approvalKind: "question", outcome: "answered", timestamp }),
  ])[0]!;
  const index = indexTranscriptDecisionRows([question(1, 1_000), message(2), question(3, 9_000)]);
  assert.equal(transcriptRowForDecision(index, decision(1_050)), 1);
  assert.equal(transcriptRowForDecision(index, decision(8_990)), 3);
  assert.equal(transcriptRowForDecision(indexTranscriptDecisionRows([question(1), question(3, 9_000)]), decision(1_050)), undefined,
    "an occurrence without a settled time makes the match ambiguous");
  assert.equal(transcriptRowForDecision(indexTranscriptDecisionRows([question(3, 9_000_000)]), decision(1_050)), undefined,
    "only another occurrence is loaded");
  assert.equal(transcriptRowForDecision(indexTranscriptDecisionRows([question(3)]), decision(1_050)), 3,
    "a lone occurrence an older runner recorded without a settled time is the row");
});

test("a guardrail decision recorded under both of its request ids is one Decision History row", () => {
  const person = { kind: "human" as const, id: "user-ada" };
  const history = decisionHistory([
    entry({ auditId: "visible", requestId: "card-1", approvalKind: "max_tool_calls", outcome: "allowed", actor: person, timestamp: 500 }),
    entry({ auditId: "replay", requestId: "trip-1", approvalKind: "max_tool_calls", outcome: "allowed", actor: person, timestamp: 500 }),
    entry({ auditId: "later", requestId: "card-2", approvalKind: "max_tool_calls", outcome: "allowed", actor: person, timestamp: 900 }),
  ]);
  assert.deepEqual(history.map((decision) => decision.auditId), ["visible", "later"]);
});

test("a governance row never splits a collapsible work run", () => {
  // Splitting a run would fragment the "Worked" block; only the first fragment keeps the original
  // disclosure key, so an open block would silently collapse its tail when the audit settled.
  const decisions = governanceDecisions([entry({ auditId: "h", timestamp: 210 })]);
  const items = [message(1), work(2), work(3), work(4), message(5)];
  const merged = mergeGovernanceDecisions(items, decisions, [
    { seq: 1, ts: 100 }, { seq: 2, ts: 200 }, { seq: 3, ts: 300 }, { seq: 4, ts: 400 }, { seq: 5, ts: 500 },
  ]);
  assert.deepEqual(merged.map((item) => item.kind), [
    "agent_message", "agent_thought", "agent_thought", "agent_thought", "governance_decision", "agent_message",
  ]);
  for (let index = 1; index < merged.length - 1; index += 1) {
    const splitsWork = merged[index]!.kind === "governance_decision" &&
      isCollapsibleWorkItem(merged[index - 1]!) && isCollapsibleWorkItem(merged[index + 1]!);
    assert.equal(splitsWork, false, "a governance row must not land inside a work run");
  }
});

test("a governance row never becomes a work block's boundary", () => {
  // Landing immediately before a run would make the row that block's boundary key instead of the
  // preceding standalone item, which loses the block's disclosure state just as a split does.
  const decisions = governanceDecisions([entry({ auditId: "h", timestamp: 110 })]);
  const merged = mergeGovernanceDecisions(
    [message(1), work(2), work(3), message(4)],
    decisions,
    [{ seq: 1, ts: 100 }, { seq: 2, ts: 200 }, { seq: 3, ts: 300 }, { seq: 4, ts: 400 }],
  );
  const governanceIndex = merged.findIndex((item) => item.kind === "governance_decision");
  assert.equal(isCollapsibleWorkItem(merged[governanceIndex + 1]!), false);
});

test("unchanged decisions keep their item identity so the row projector stays incremental", () => {
  // A fresh wrapper per merge would mark every governance slot dirty on every streamed chunk and
  // force a full transcript re-projection for the rest of the session.
  const decisions = governanceDecisions([entry({ auditId: "h", timestamp: 150 })]);
  const first = mergeGovernanceDecisions([message(1), message(2)], decisions, events.slice(0, 2));
  const second = mergeGovernanceDecisions([message(1), message(2), message(3)], decisions, events);
  const governanceOf = (items: TimelineItem[]) => items.find((item) => item.kind === "governance_decision");
  assert.equal(governanceOf(first), governanceOf(second));
});

test("anchoring stays well defined when a recovered history steps backwards in time", () => {
  // Hydrated pages validate contiguous seq and a non-negative ts and nothing more, so timestamps
  // are not guaranteed to be non-decreasing. Searching them raw is not merely inaccurate, it is
  // undefined: the answer depends on which slots the search happens to probe. The anchor is the
  // last event at or before the decision, so an outcome never lands before the request it
  // resolves when that request is the latest qualifying event.
  const jumbled = [{ seq: 1, ts: 100 }, { seq: 2, ts: 300 }, { seq: 3, ts: 200 }, { seq: 4, ts: 400 }];
  for (const [timestamp, index] of [[250, 3], [350, 3], [100, 1], [50, 0], [400, 4]]) {
    const merged = mergeGovernanceDecisions([message(1), message(2), work(3), message(4)],
      governanceDecisions([entry({ auditId: `jumbled-${timestamp}`, timestamp })]), jumbled);
    assert.equal(merged.findIndex(item => item.kind === "governance_decision"), index);
  }

  // The resolved tool call (seq 3) recorded an earlier timestamp than the message before it; the
  // outcome still follows it.
  const decisions = governanceDecisions([entry({ auditId: "h", timestamp: 250 })]);
  const merged = mergeGovernanceDecisions([message(1), message(2), work(3), message(4)], decisions, jumbled);
  assert.deepEqual(merged.map((item) => item.kind), [
    "agent_message", "agent_message", "agent_thought", "governance_decision", "agent_message",
  ]);
});

test("a decision inside a still-growing tail run is held so streamed work stays a pure append", () => {
  // Emitting the row at the tail would make every later work item an insertion in front of it,
  // which knocks the row projector off its append fast path for the rest of the turn.
  const decisions = governanceDecisions([entry({ auditId: "h", timestamp: 250 })]);
  const anchors = [{ seq: 1, ts: 100 }, { seq: 2, ts: 200 }, { seq: 3, ts: 300 }, { seq: 4, ts: 400 }, { seq: 5, ts: 500 }];
  const running = { holdTrailingRun: true };
  const first = [message(1), work(2), work(3)];
  assert.equal(mergeGovernanceDecisions(first, decisions, anchors.slice(0, 3), running), first);
  const second = [message(1), work(2), work(3), work(4)];
  assert.equal(mergeGovernanceDecisions(second, decisions, anchors.slice(0, 4), running), second);
  // A standalone row closes the run and the held decision lands before it.
  const third = [message(1), work(2), work(3), work(4), message(5)];
  assert.deepEqual(mergeGovernanceDecisions(third, decisions, anchors, running).map((item) => item.kind), [
    "agent_message", "agent_thought", "agent_thought", "agent_thought", "governance_decision", "agent_message",
  ]);
  // Once the turn has settled, a transcript that ends in a run still shows the outcome.
  assert.deepEqual(mergeGovernanceDecisions(second, decisions, anchors.slice(0, 4)).map((item) => item.kind), [
    "agent_message", "agent_thought", "agent_thought", "agent_thought", "governance_decision",
  ]);
});

test("a row that already landed stays put when the next turn starts before its first event", () => {
  // The status flips to running before the new turn's user message arrives; with unchanged items
  // the hold would otherwise pull an already-visible tail row back out.
  const decisions = governanceDecisions([entry({ auditId: "h", timestamp: 250 })]);
  const anchors = [{ seq: 1, ts: 100 }, { seq: 2, ts: 200 }, { seq: 3, ts: 300 }];
  const items = [message(1), work(2), work(3)];
  const settled = mergeGovernanceDecisions(items, decisions, anchors);
  assert.equal(settled.at(-1)!.kind, "governance_decision");
  const landed = landedGovernanceAnchors(settled);
  assert.deepEqual([...landed], [["h", 3]]);
  const nextTurn = mergeGovernanceDecisions(items, decisions, anchors, { holdTrailingRun: true, landed });
  assert.deepEqual(nextTurn.map((item) => item.kind), settled.map((item) => item.kind));
  assert.equal(nextTurn.at(-1), settled.at(-1), "the landed row keeps its identity");
  // A decision that never landed is still held.
  const fresh = governanceDecisions([entry({ auditId: "h2", requestId: "hook-2", timestamp: 260 })]);
  assert.equal(mergeGovernanceDecisions(items, fresh, anchors, { holdTrailingRun: true, landed }), items);
});

test("a landed row keeps its anchor when a later event carries an earlier timestamp", () => {
  // Runner and control-plane clocks can disagree, and a recovered history can step backwards.
  // Re-anchoring a visible row to such an event would drag it to the tail, where every streamed
  // work item becomes an insertion in front of it.
  const decisions = governanceDecisions([entry({ auditId: "h", timestamp: 250 })]);
  const before = [message(1), message(2), message(3)];
  const settled = mergeGovernanceDecisions(before, decisions, events);
  assert.deepEqual(settled.map((item) => item.kind), [
    "agent_message", "agent_message", "governance_decision", "agent_message",
  ]);
  const landed = landedGovernanceAnchors(settled);
  const skewed = [...events, { seq: 4, ts: 150 }, { seq: 5, ts: 160 }, { seq: 6, ts: 170 }];
  const streaming = [message(1), message(2), message(3), message(4), work(5), work(6)];
  const merged = mergeGovernanceDecisions(streaming, decisions, skewed, { holdTrailingRun: true, landed });
  assert.deepEqual(merged.map((item) => item.kind), [
    "agent_message", "agent_message", "governance_decision", "agent_message", "agent_message", "agent_thought", "agent_thought",
  ]);
  // Without the frozen anchor the row would have followed the skewed event to the tail.
  assert.equal(mergeGovernanceDecisions(streaming, decisions, skewed).at(-1)!.kind, "governance_decision");
  // A row pinned to the window head stays live so an older page can move it into place.
  const older = governanceDecisions([entry({ auditId: "o", requestId: "hook-o", timestamp: 10 })]);
  const headPinned = mergeGovernanceDecisions([message(2), message(3)], older, events.slice(1));
  assert.deepEqual([...landedGovernanceAnchors(headPinned)], [["o", Number.NEGATIVE_INFINITY]]);
  const paged = mergeGovernanceDecisions([message(1), message(2), message(3)], older, [{ seq: 1, ts: 5 }, ...events.slice(1)], {
    landed: landedGovernanceAnchors(headPinned),
  });
  assert.equal(paged.findIndex((item) => item.kind === "governance_decision"), 1);
});
