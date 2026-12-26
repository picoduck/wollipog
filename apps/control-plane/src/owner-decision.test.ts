import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { OWNER_OPERATION_TTL } from "./owner-operations.js";
import test from "node:test";
import { DEFAULT_ORCHESTRATOR_DEFAULTS, HUMAN_ONLY_PARENT_CONTROL_POLICY, PROTOCOL_VERSION, pendingRequests, ownerResourceLabel, ownerResourceKeepReason,
  type ControlPlaneToRunner, type RunnerMetadata, type SessionSnapshot, type WorkflowDecisionView } from "@wollipog/protocol";
import { ControlPlaneDb } from "./db.js";
import { Hub } from "./hub.js";
import type { HumanPrincipal } from "./identity.js";
import { resolveOrchestratorCampaignPolicy } from "./orchestrator-settings.js";
import { CAMPAIGN_CONTINUATION_COALESCE_MS, SessionsService } from "./sessions.js";
import { fakeScreenRuntime } from "./credential-screen-test-fixture.js";

function fixtureKey(fill: number) {
  return Buffer.concat([Buffer.from("0000000b7373682d6564323535313900000020", "hex"), Buffer.alloc(32, fill)]).toString("base64");
}

test("owner operations bind a pinned preflight and separate persistent actions to one managed execution",
  { skip: process.platform !== "linux" }, async t => {
  const h = harness();
  const previous = process.env.WOLLIPOG_OWNER_OPERATIONS;
  t.after(() => {
    h.db.close();
    if (previous === undefined) delete process.env.WOLLIPOG_OWNER_OPERATIONS;
    else process.env.WOLLIPOG_OWNER_OPERATIONS = previous;
  });
  const entry = { ownerId: h.owner.id, repository: "team/repo", host: "host.example.invalid", account: "worker",
    identityKey: fixtureKey(1), hostKey: fixtureKey(2), kind: "ssh_preflight" };
  const install = { ...entry, kind: "install_service", service: "bridge", serviceIdentity: "existing", revision: "a".repeat(64) };
  const policy = { ...install, kind: "apply_policy" };
  const configure = (first: unknown = entry) => {
    process.env.WOLLIPOG_OWNER_OPERATIONS = JSON.stringify([first, install, policy]);
  };
  const calls: string[][] = [];
  let exit = 0;
  t.mock.method(childProcess, "spawn", (file: string, args: string[], options: { stdio: string }) => {
    calls.push(args);
    assert.equal(file, "/usr/bin/ssh");
    assert.equal(options.stdio, "ignore");
    assert.ok(args.includes("-oBatchMode=yes") && args.includes("-oStrictHostKeyChecking=yes"));
    const hosts = args.find(v => v.startsWith("-oUserKnownHostsFile="))!.split("=")[1]!;
    assert.equal(readFileSync(hosts, "utf8"), entry.host + " ssh-ed25519 " + entry.hostKey + "\n");
    assert.equal(readFileSync(args[args.indexOf("-i") + 1]!, "utf8"), "ssh-ed25519 " + entry.identityKey + "\n");
    const proc = new EventEmitter();
    queueMicrotask(() => proc.emit("close", exit));
    return proc;
  });
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const ask = (nonce: number, slot = 1, reconcile = false) => h.svc.requestOwnerOperation("root",
    { slot, nonce, ...(reconcile ? { reconcile } : {}) }, () => true);
  const approve = (d: WorkflowDecisionView) => h.svc.approve("root", d.occurrenceId, "confirm", h.owner);
  const run = (d: WorkflowDecisionView, digest = d.resourceDigest) => h.svc.executeWorkflowDecision("root", d.occurrenceId, { resourceDigest: digest });
  delete process.env.WOLLIPOG_OWNER_OPERATIONS;
  assert.equal(ask(1).status, 403);
  configure();
  assert.equal(h.svc.requestOwnerOperation("child", { slot: 1, nonce: 1 }, () => true).status, 409);
  assert.equal(h.svc.requestOwnerOperation("root", { slot: 1, nonce: 1, password: "synthetic" }, () => true).status, 400);
  const request = ask(1);
  assert.ok(request.data, request.error);
  const read = request.data;
  assert.equal(ask(1).data?.occurrenceId, read.occurrenceId);
  assert.equal(read.authority, "human");
  assert.equal(h.db.getSession("root")!.status, "running");
  const card = read.resourceSnapshot;
  assert.ok(card.category === "owner_decision" && card.operation);
  for (const detail of [entry.host, entry.account, card.operation.hostPin, card.operation.identity, "Read-only", "Expires"]) {
    assert.ok(card.material!.includes(detail), detail);
  }
  // Its button is the server's own verb, not a fixed Approve (#5377).
  const shown = pendingRequests(h.db.getSession("root")!.pendingApproval).find((request) => request.occurrenceId === read.occurrenceId)!;
  assert.deepEqual(shown.options.map((option) => option.name), ["Run SSH Preflight", "Do Not Proceed"]);
  assert.equal(h.rootResolve("root", read, "confirm").ok, false);
  assert.equal(h.svc.approve("root", read.occurrenceId, "confirm", { kind: "human", id: "different" }).status, 403);
  assert.equal((await run(read)).ok, false);
  assert.ok(approve(read).ok);
  assert.ok(h.prompts("root").some(s => s.includes("execute_workflow_decision")));
  assert.equal((await h.svc.consumeWorkflowDecision("root", read.occurrenceId, { resourceSnapshot: card })).status, 403);
  const changed = { resourceDigest: read.resourceDigest, output: "stdout" };
  assert.equal((await h.svc.executeWorkflowDecision("root", read.occurrenceId, changed)).status, 409);
  for (const change of [{ host: "other.invalid" }, { account: "other" }, { hostKey: fixtureKey(3) },
    { identityKey: fixtureKey(4) }, { command: "enroll" }, { output: "stdout" }, { kind: "schedule" },
    { kind: "persistent_grant" }, { hostKey: "" }, install, policy]) {
    configure({ ...entry, ...change });
    assert.equal((await run(read)).ok, false);
  }
  configure();
  assert.equal(calls.length, 0);
  const [one, two] = await Promise.all([run(read), run(read)]);
  assert.ok(one.data, one.error);
  assert.equal(one.data.ownerOperationResult?.outcome, "succeeded");
  assert.equal(two.ok, false);
  assert.deepEqual(calls.map(a => a.slice(-3)), [[entry.account, entry.host, "true"]]);
  const denied = ask(2).data!;
  assert.ok(h.svc.approve("root", denied.occurrenceId, "__workflow_deny__", h.owner).ok);
  assert.equal((await run(denied)).ok, false);
  const expired = ask(3).data!;
  assert.ok(approve(expired).ok);
  const unanswered = ask(30, 2).data!;
  const unrelated = (await h.ask()).data!;
  const cards = () => pendingRequests(h.db.getSession("root")!.pendingApproval).map(card => card.occurrenceId);
  assert.ok(cards().includes(unanswered.occurrenceId));
  now += OWNER_OPERATION_TTL;
  h.svc.retryDuePrompts(now);
  assert.deepEqual(cards(), [unrelated.occurrenceId]);
  for (const d of [unanswered, expired]) assert.equal(h.db.workflowDecisionByOccurrence(d.occurrenceId)?.status, "revoked");
  assert.equal(approve(unanswered).status, 409);
  assert.equal((await run(expired)).ok, false);
  const write = ask(4, 2).data!;
  assert.ok(approve(write).ok);
  assert.equal((await run(write, read.resourceDigest)).ok, false);
  assert.equal(calls.length, 1);
  exit = 255;
  assert.equal((await run(write)).data?.ownerOperationResult?.outcome, "uncertain");
  assert.equal((await run(write)).ok, false);
  assert.equal(ask(5, 2).status, 409);
  assert.equal(ask(6, 3).status, 409);
  assert.equal(ask(7, 2, true).status, 409);
  now += 60_001;
  // Simulate the same durable hold under a different owner on this shared target.
  const setHeldOwner = h.db.raw().prepare("UPDATE owner_operation_holds SET operation=json_set(operation,'$.ownerId',?) WHERE occurrence_id=?");
  setHeldOwner.run("other-owner", write.occurrenceId);
  for (const result of [ask(61, 3), ask(62, 2, true)]) {
    assert.equal(result.status, 409);
    assert.doesNotMatch(result.error!, /uncertain|reconcil|other-owner/i);
  }
  setHeldOwner.run(h.owner.id, write.occurrenceId);
  const reconcile = ask(8, 2, true).data!;
  assert.ok(approve(reconcile).ok);
  assert.equal((await run(reconcile)).data?.ownerOperationResult?.outcome, "reconciled");
  assert.equal(h.svc.workflowDecision("root", write.occurrenceId).data?.ownerOperationResult?.reconciledBy, reconcile.occurrenceId);
  assert.equal(calls.length, 2);
  exit = 0;
  const grant = ask(9, 3).data!;
  assert.ok(approve(grant).ok);
  assert.equal((await run(grant, write.resourceDigest)).ok, false);
  assert.equal((await run(grant)).data?.ownerOperationResult?.outcome, "succeeded");
  assert.deepEqual(calls.slice(1).map(a => a.at(-1)), ["install", "apply-policy"].map(verb =>
    `wollipog-service ${verb} bridge existing ${install.revision}`));
});

test("unsupported runners refuse the owner operation before creating a card", () => {
  const h = harness({ runnerProtocol: 439 });
  try {
    const result = h.svc.requestOwnerOperation("root", { slot: 1, nonce: 1 }, () => true);
    assert.match(result.error!, /managed owner operations/i);
    assert.equal(pendingRequests(h.db.getSession("root")!.pendingApproval).length, 0);
  } finally { h.db.close(); }
});

/** Owner decisions (#4064): a Full Control root hands a decision its owner kept to that owner as a
 * typed request only a person can answer, without parking the root. */
function harness(options: { full?: boolean; runnerProtocol?: number; child?: boolean } = {}) {
  const db = ControlPlaneDb.open(":memory:");
  const identity = db.localIdentityContext();
  const principal: HumanPrincipal = { ...identity, kind: "human", actorId: identity.userId };
  const metadata: RunnerMetadata = { runnerId: "r", hostname: "test", os: "linux", version: "test",
    workspaces: [{ id: "w", name: "Repo", path: "/repos/test" }], agents: [{ id: "claude", name: "Claude", command: "claude", args: [], env: {},
      driver: "claude-code", context: { kind: "native" }, available: true }] };
  db.registerRunner(metadata, 1, options.runnerProtocol ?? PROTOCOL_VERSION);
  const policy = resolveOrchestratorCampaignPolicy(DEFAULT_ORCHESTRATOR_DEFAULTS, "system_default");
  policy.issueScope = { repository: "team/repo", issueNumbers: [100], revision: 1, authorizedByUserId: principal.userId, authorizedAt: 1 };
  policy.issueNumbers = [100];
  for (const id of options.child === false ? ["root"] : ["root", "child"]) {
    db.createSession({ id, runnerId: "r", workspaceId: "w", agentId: "claude", title: id, useWorktree: false, driver: "claude-code", now: 1, config: {},
      ...(id === "root" ? { role: "orchestrator", orchestratorPolicy: policy, parentControlPolicy: { decisions: { ...HUMAN_ONLY_PARENT_CONTROL_POLICY } } }
        : { parentSessionId: "root" }) });
    db.updateSessionStatus(id, "running", 2);
  }
  const hub = new Hub(db);
  const toRunner: ControlPlaneToRunner[] = [];
  hub.isRunnerOnline = () => true; hub.sessionChangedById = () => {};
  hub.sendToRunner = (_runner, message) => { toRunner.push(message); return true; };
  const svc = new SessionsService(db, hub, { info() {}, warn() {}, error() {} });
  // A fake Decision Model (#4104): `ask` only for request texts a test lists, `discusses` otherwise.
  const asking = new Set<string>();
  svc.setDecisionRuntime(fakeScreenRuntime(db, (request) =>
    [...asking].some((text) => JSON.stringify(request).includes(text)) ? { verdict: "ask" } : { verdict: "discusses" }).runtime);
  if (options.full !== false) {
    const enabled = svc.setCampaignControl("root", { mode: "full_control", objective: "Implement #100",
      operations: ["implementation_question", "pr_merge", "question", "tool_approval", "policy_ask"], delegatablePolicyIds: [] }, 1, principal);
    assert.ok(enabled.ok, enabled.error ?? "Full Control enabled");
  }
  const owner = { kind: "human" as const, id: principal.userId };
  const ask = (requestId = "credential-design") => svc.createOwnerDecision("root", { requestId, resourceKey: requestId,
    question: "May the provider bridge use the short-lived lease credential design?", material: "PR https://github.com/team/repo/pull/7 at head abc; the lease design passes CI.",
    options: [{ optionId: "lease", label: "Use the Short-Lived Lease", description: "No helper process" }],
    recommendedOptionId: "lease" });
  const merge = (requestId: string, resourceKey = "team/repo#7", sessionId = "child") => {
    const headSha = "a".repeat(40);
    return svc.createWorkflowDecision(sessionId, { requestId, resourceKey, resourceSnapshot: { category: "pr_merge", repository: "team/repo",
      pullRequest: 7, headSha, reviewResult: "merge_with_acknowledged_risk",
      requiredChecks: { headSha, status: "passed", checkedAt: 10, checks: [{ name: "Typecheck, Test & Sidecar Bundle", state: "passed" }] } } });
  };
  const rootResolve = (sessionId: string, d: WorkflowDecisionView, selectedOptionId?: string) => svc.resolveDescendantRequest("root", sessionId,
    d.occurrenceId, { action: "resolve_workflow_decision", outcome: "approve", ...(selectedOptionId ? { selectedOptionId } : {}) }, () => true);
  /** Prompts sent to a session, directly or through the durable prompt outbox. */
  const prompts = (sessionId: string) => [
    ...toRunner.flatMap((message) => message.type === "prompt_session" && message.sessionId === sessionId ? [message.text] : []),
    ...(db.raw().prepare("SELECT payload_json FROM session_prompt_commands WHERE session_id=?").all(sessionId) as Array<{ payload_json: string }>)
      .map((row) => (JSON.parse(row.payload_json) as { text: string }).text),
  ];
  return { db, hub, svc, principal, owner, ask, merge, rootResolve, prompts, asking, toRunner };
}

test("a Full Control root asks its owner a typed decision that only the owner can answer (#4064)", async () => {
  const h = harness();
  try {
    const asked = await h.ask();
    assert.ok(asked.ok && asked.data, asked.error ?? "created");
    const decision = asked.data;
    assert.equal(decision.category, "owner_decision");
    assert.equal(decision.authority, "human");
    assert.deepEqual([decision.authorityEvaluation?.owner, decision.authorityEvaluation?.reason], ["human", "owner_kept"]);
    // It is among the owner's pending human actions: the campaign's Waiting for You requests.
    const waiting = h.svc.descendantRequests("root", () => true, "human");
    assert.deepEqual(waiting.data?.requests.map((request) => [request.occurrenceId, request.responseOwner]), [[decision.occurrenceId, "human"]]);
    assert.equal(h.svc.descendantRequests("root", () => true, "orchestrator").data?.requests.length ?? 0, 0, "the Orchestrator owns none of it");
    assert.equal(h.db.getSession("root")!.orchestratorCampaign?.pendingRequests?.human, 1);
    // Nobody acting for the campaign can answer, approve, resolve or consume it.
    const byRoot = h.rootResolve("root", decision, "lease");
    assert.equal(byRoot.ok, false);
    assert.equal(h.svc.resolveWorkflowDecision("root", "root", decision.occurrenceId, { outcome: "approve", selectedOptionId: "lease" },
      "orchestrator", { kind: "agent", id: "root" }, () => true).status, 403);
    assert.equal(h.svc.resolveWorkflowDecision("root", "root", decision.occurrenceId, { outcome: "approve", selectedOptionId: "lease" },
      "human", { kind: "agent", id: "child" }, () => true).status, 403, "an agent cannot pass as a person");
    assert.equal(h.svc.approve("root", decision.occurrenceId, "lease", { kind: "agent", id: "root" }).status, 403);
    assert.equal(h.svc.resolveDescendantRequest("child", "root", decision.occurrenceId, { action: "resolve_workflow_decision", outcome: "approve" },
      () => true).ok, false, "a child is never its controller");
    assert.equal(h.svc.approve("root", decision.occurrenceId, "lease", { kind: "human", id: "someone-else" }).status, 403,
      "only the campaign's owner decides it");
    assert.equal(h.db.workflowDecisionByOccurrence(decision.occurrenceId)!.status, "pending");
    // The owner approves the one action, and the approval is delivered back to the root.
    const chosen = h.svc.approve("root", decision.occurrenceId, "lease", h.owner);
    assert.ok(chosen.ok, chosen.error ?? "approved");
    const resolved = h.db.workflowDecisionByOccurrence(decision.occurrenceId)!;
    assert.deepEqual([resolved.status, resolved.selectedOptionId], ["approved", "lease"]);
    const resume = h.prompts("root").find((text) => text.includes(decision.occurrenceId));
    assert.ok(resume, "the owner's choice reaches the root");
    assert.match(resume!, /Your campaign's owner approved your owner_decision .* with option "lease"/u);
    assert.equal(pendingRequests(h.db.getSession("root")!.pendingApproval).length, 0);
  } finally { h.db.close(); }
});

test("an owner decision does not park the root or hold other campaign work (#4064)", async () => {
  const h = harness();
  try {
    const asked = await h.ask();
    assert.ok(asked.ok && asked.data, asked.error ?? "created");
    const root = h.db.getSession("root")!;
    assert.equal(root.status, "running", "the root's turn keeps going");
    const card = pendingRequests(root.pendingApproval).find((request) => request.occurrenceId === asked.data!.occurrenceId)!;
    assert.equal(card.async, true, "its card does not hold the root");
    assert.equal(card.title, "Owner Decision Required");
    assert.deepEqual(card.options.map((option) => option.optionId), ["lease", "__workflow_deny__"]);
    // Runner status reports do not park it on the card, so continuations still reach it.
    h.svc.onSessionStatus("root", "running");
    assert.equal(h.db.getSession("root")!.status, "running");
    h.svc.onSessionStatus("root", "idle");
    assert.notEqual(h.db.getSession("root")!.status, "input_required");
    assert.equal(h.db.campaignContinuationLifecycle("root")?.hasPendingApproval, false);
    assert.notEqual(h.db.campaignContinuationAdmission("root").reason,
      "Automatic continuation is held by the campaign's current lifecycle or pending recovery.");
    // Campaign Status lists it as waiting on the owner.
    const projection = h.db.campaignProjection("root")!;
    assert.equal(projection.status, "waiting_human");
    assert.equal(projection.pendingDecisions.human, 1);
    assert.deepEqual(projection.ownerDecisions?.items.map((item) => [item.occurrenceId, item.summary, item.handedOff]),
      [[asked.data.occurrenceId, "May the provider bridge use the short-lived lease credential design?", false]]);
    // Unrelated work continues: a child's merge is still the Orchestrator's to decide.
    const merged = h.merge("merge-7");
    assert.ok(merged.ok && merged.data, merged.error ?? "requested");
    assert.equal(merged.data.authority, "orchestrator");
    assert.ok(h.rootResolve("child", merged.data).ok);
    // The root may withdraw its own pending owner decision; that grants nothing.
    const withdrawn = h.svc.withdrawWorkflowDecision("root", asked.data.occurrenceId, { reason: "Decided by the design doc" });
    assert.ok(withdrawn.ok, withdrawn.error ?? "withdrawn");
    assert.equal(withdrawn.data!.status, "revoked");
    assert.equal(pendingRequests(h.db.getSession("root")!.pendingApproval).length, 0);
  } finally { h.db.close(); }
});

test("an owner return releases future requests, preserves pending authority, and permits re-keep (#4539)", async () => {
  const h = harness();
  try {
    const first = h.merge("return-first").data!;
    const other = h.svc.createWorkflowDecision("child", { requestId: "other-pr", resourceKey: "other-pr",
      resourceSnapshot: { ...first.resourceSnapshot, category: "pr_merge", repository: "team/repo", pullRequest: 8 } as
        Extract<WorkflowDecisionView["resourceSnapshot"], { category: "pr_merge" }> }).data!;
    assert.ok(h.svc.handWorkflowDecisionToOwner("root", other.occurrenceId, { reason: "Other merge", sessionId: "child" }).ok);
    assert.ok(h.svc.handWorkflowDecisionToOwner("root", first.occurrenceId, { reason: "Owner kept merge", sessionId: "child" }).ok);
    const inherited = h.merge("return-inherited", "inherited-key").data!;
    assert.equal(inherited.authority, "human");
    assert.equal(inherited.ownerHandoff, undefined);
    assert.equal(inherited.ownerRule, undefined);
    assert.equal(h.svc.returnOwnerResource("child", first.occurrenceId, { kind: "agent", id: "root" }).status, 403);
    assert.equal(h.svc.returnOwnerResource("child", first.occurrenceId, { kind: "human", id: "stranger" }).status, 403);
    assert.ok(h.svc.returnOwnerResource("child", first.occurrenceId, h.owner).ok);
    assert.equal(h.db.campaignProjection("root")!.ownerDecisions!.items.find((d) => d.occurrenceId === first.occurrenceId)!.returnableOwnerResource, undefined);
    assert.equal(pendingRequests(h.db.getSession("child")!.pendingApproval).find((r) => r.occurrenceId === first.occurrenceId)!.workflowDecision!.returnableOwnerResource, undefined);
    assert.ok(h.svc.approve("child", inherited.occurrenceId, "approve", h.owner).ok, "inherited pending request remains answerable by the owner");
    const record = h.db.campaignProjection("root")!.ownerReturns![0]!;
    assert.equal(record.byUserId, h.owner.id);
    assert.equal(record.summary, "PR #7 in team/repo");
    const row = h.db.campaignProjection("root")!.ownerDecisions!.items.find((item) => item.occurrenceId === first.occurrenceId)!;
    const inbox = pendingRequests(h.db.getSession("child")!.pendingApproval).find((request) => request.occurrenceId === first.occurrenceId)!.workflowDecision!;
    assert.equal(row.resourceLabel, record.summary);
    assert.equal(ownerResourceLabel(inbox.resourceSnapshot), record.summary);
    assert.equal(ownerResourceKeepReason(inbox), ownerResourceKeepReason(row));
    assert.equal(ownerResourceKeepReason(inbox), "The Orchestrator handed this resource to you.");
    assert.ok(record.at > 0);
    assert.equal(h.db.workflowDecisionByOccurrence(first.occurrenceId)!.authority, "human");
    assert.equal(h.rootResolve("child", h.db.workflowDecisionByOccurrence(first.occurrenceId)!).ok, false);
    assert.equal(h.db.workflowDecisionByOccurrence(other.occurrenceId)!.authority, "human");
    assert.equal(h.svc.returnOwnerResource("unrelated-session", first.occurrenceId, h.owner).status, 404);
    const next = h.merge("return-next", "new-key").data!;
    assert.equal(next.authority, "orchestrator");
    assert.ok(h.svc.handWorkflowDecisionToOwner("root", next.occurrenceId, { reason: "Keep again", sessionId: "child" }).ok);
    assert.equal(h.merge("return-rekept", "third-key").data!.authority, "human");
    // An old return retried after a later keep cannot release that keep.
    assert.equal(h.svc.returnOwnerResource("child", first.occurrenceId, h.owner).status, 409);
    assert.equal(h.merge("return-retry", "fourth-key").data!.authority, "human");
    assert.ok(h.svc.returnOwnerResource("child", next.occurrenceId, h.owner).ok);
    const ruled = h.svc.createWorkflowDecision("child", { requestId: "rule-rekeep", resourceKey: "rule-rekeep",
      ownerRule: { source: "AGENTS.md", quote: "Keep this merge approval" }, resourceSnapshot: first.resourceSnapshot });
    assert.equal(ruled.data!.authority, "human", "a new ownerRule keeps the resource again");
    assert.equal(h.merge("after-rule-rekeep", "fifth-key").data!.authority, "human");
    assert.equal(h.db.campaignOwnerReturns("root").length, 2);
    const own = (await h.ask()).data!;
    assert.equal(h.svc.returnOwnerResource("root", own.occurrenceId, h.owner).status, 409);
  } finally { h.db.close(); }
});

test("a keep released through another occurrence cannot return a later keep (#4539 review)", () => {
  const h = harness();
  try {
    const first = h.merge("stale-first").data!;
    assert.ok(h.svc.handWorkflowDecisionToOwner("root", first.occurrenceId,
      { reason: "Keep first", sessionId: "child" }).ok);
    const inherited = h.merge("stale-inherited", "inherited-key").data!;
    assert.ok(h.svc.returnOwnerResource("child", inherited.occurrenceId, h.owner).ok);
    const next = h.merge("stale-next", "next-key").data!;
    assert.equal(next.authority, "orchestrator");
    assert.ok(h.svc.handWorkflowDecisionToOwner("root", next.occurrenceId,
      { reason: "Keep next", sessionId: "child" }).ok);
    assert.equal(h.svc.returnOwnerResource("child", first.occurrenceId, h.owner).status, 409);
    assert.equal(h.merge("after-stale-return", "after-key").data!.authority, "human");
  } finally { h.db.close(); }
});

test("owner returns never delegate an undelegated category (#4539)", async () => {
  const h = harness({ full: false });
  try {
    // Keep under Full Control first, then remove pr_merge from its current boundary.
    assert.ok(h.svc.setCampaignControl("root", { mode: "full_control", objective: "Implement #100",
      operations: ["implementation_question", "question", "tool_approval", "policy_ask"], delegatablePolicyIds: [] }, 1, h.principal).ok);
    const headSha = "b".repeat(40);
    const create = (id: string, keep: boolean) => h.svc.createWorkflowDecision("child", {
      requestId: id, resourceKey: id,
      ...(keep ? { ownerRule: { source: "AGENTS.md", quote: "Keep merge approval" } } : {}),
      resourceSnapshot: { category: "pr_merge", repository: "team/repo", pullRequest: 7, headSha,
        reviewResult: "merge", requiredChecks: { headSha, status: "passed", checkedAt: 10,
          checks: [{ name: "Typecheck, Test & Sidecar Bundle", state: "passed" }] } } });
    const result = create("undelegated-keep", true);
    assert.ok(result.ok && result.data, result.error ?? "owner-kept request created");
    const kept = result.data;
    assert.equal(kept.authority, "human");
    assert.ok(h.svc.returnOwnerResource("child", kept.occurrenceId, h.owner).ok);
    assert.equal(create("undelegated-return", false).data!.authority, "human");
  } finally { h.db.close(); }
});

test("handing an Orchestrator-owned occurrence to the owner is one way (#4064)", async () => {
  const h = harness();
  try {
    const twin = h.merge("merge-7-early", "pr-7-early");
    assert.ok(twin.ok && twin.data);
    const requested = h.merge("merge-7");
    assert.ok(requested.ok && requested.data);
    assert.equal(requested.data.authority, "orchestrator");
    // Only the root hands it, with a reason; a child cannot.
    assert.equal(h.svc.handWorkflowDecisionToOwner("child", requested.data.occurrenceId, { reason: "Owner kept it" }).ok, false);
    assert.equal(h.svc.handWorkflowDecisionToOwner("root", requested.data.occurrenceId, { reason: " ", sessionId: "child" }).status, 400);
    const handed = h.svc.handWorkflowDecisionToOwner("root", requested.data.occurrenceId,
      { reason: "The owner kept risk consent to merge #7", sessionId: "child" });
    assert.ok(handed.ok && handed.data, handed.error ?? "handed");
    assert.equal(handed.data.authority, "human");
    assert.equal(handed.data.ownerHandoff?.bySessionId, "root");
    assert.equal(handed.data.authorityEvaluation?.reason, "owner_kept");
    // The child's card now names the person as its owner; the child stays waiting on it.
    const childCard = pendingRequests(h.db.getSession("child")!.pendingApproval)
      .find((request) => request.occurrenceId === requested.data!.occurrenceId)!;
    assert.equal(childCard.workflowDecision?.authority, "human");
    assert.equal(h.db.getSession("child")!.pendingRequestOwners?.human, 2 - 1, "one card waits for the person");
    assert.deepEqual(h.db.campaignProjection("root")!.ownerDecisions?.items.map((item) => [item.sessionId, item.summary, item.handedOff]),
      [["child", "Merge team/repo#7", true]], "Campaign Status lists it as waiting on the owner");
    // Afterwards the root is refused, cannot hand it back, and cannot withdraw it.
    const refused = h.rootResolve("child", handed.data);
    assert.equal(refused.ok, false);
    assert.match(refused.error!, /requires a human response/u);
    assert.equal(h.svc.handWorkflowDecisionToOwner("root", requested.data.occurrenceId, { reason: "again", sessionId: "child" }).status, 409);
    assert.equal(h.svc.withdrawWorkflowDecision("root", requested.data.occurrenceId, { reason: "mine", sessionId: "child" }).status, 403);
    // A twin requested before the handoff is no longer the Orchestrator's to approve.
    assert.equal(h.rootResolve("child", twin.data).ok, false);
    assert.equal(h.db.workflowDecisionByOccurrence(twin.data.occurrenceId)!.status, "revoked");
    // Withdrawing and asking again, under any key, stays with the person.
    assert.ok(h.svc.withdrawWorkflowDecision("child", requested.data.occurrenceId, { reason: "New head" }).ok);
    const again = h.merge("merge-7-again", "another-key");
    assert.ok(again.ok && again.data);
    assert.deepEqual([again.data.authority, again.data.authorityEvaluation?.reason], ["human", "owner_kept"]);
    assert.equal(h.rootResolve("child", again.data).ok, false);
    // The owner decides it.
    assert.ok(h.svc.approve("child", again.data.occurrenceId, "approve", h.owner).ok);
    assert.equal(h.db.workflowDecisionByOccurrence(again.data.occurrenceId)!.status, "approved");
  } finally { h.db.close(); }
});

test("a root's own handed decision stops holding the root (#4064)", async () => {
  const h = harness();
  try {
    const own = await h.svc.createWorkflowDecisionWithVideo("root", { requestId: "layout", resourceKey: "layout", resourceSnapshot: {
      category: "implementation_question", question: "May the status page use the split layout?",
      options: [{ optionId: "split", label: "Use the Split Layout" }] } });
    assert.ok(own.ok && own.data);
    assert.equal(own.data.authority, "orchestrator");
    assert.equal(h.db.getSession("root")!.status, "input_required");
    const handed = h.svc.handWorkflowDecisionToOwner("root", own.data.occurrenceId, { reason: "The owner kept the layout" });
    assert.ok(handed.ok, handed.error ?? "handed");
    const root = h.db.getSession("root")!;
    assert.notEqual(root.status, "input_required");
    assert.equal(pendingRequests(root.pendingApproval).find((request) => request.occurrenceId === own.data!.occurrenceId)?.async, true);
    assert.equal(h.rootResolve("root", own.data, "split").ok, false);
    assert.ok(h.svc.approve("root", own.data.occurrenceId, "split", h.owner).ok);
  } finally { h.db.close(); }
});

test("owner decisions enforce role, mode, runner protocol, and credential boundaries (#4064, #4894)", async () => {
  const customOld = harness({ full: false, runnerProtocol: 411 });
  try {
    assert.equal((await customOld.ask()).status, 409, "a Custom root on an older runner is refused");
  } finally { customOld.db.close(); }
  const custom = harness({ full: false });
  try {
    const asked = await custom.ask();
    assert.equal(asked.status, 201, "a Custom root on a current runner can ask its owner (#4894)");
    assert.equal(asked.data?.authority, "human");
    const merge = custom.merge("merge-7");
    assert.ok(merge.ok && merge.data);
    assert.equal(custom.svc.handWorkflowDecisionToOwner("root", merge.data.occurrenceId, { reason: "x", sessionId: "child" }).status, 409);
  } finally { custom.db.close(); }
  const older = harness({ runnerProtocol: 280 });
  try {
    const refused = await older.ask();
    assert.equal(refused.status, 409);
    assert.match(refused.error!, /owner decisions/u);
  } finally { older.db.close(); }
  const h = harness();
  try {
    // A child cannot ask, and nobody can create one through the generic request route.
    assert.equal((await h.svc.createOwnerDecision("child", { requestId: "c", resourceKey: "c", question: "May I do A?",
      options: [{ optionId: "a", label: "Do A" }] })).status, 409);
    assert.equal(h.svc.createWorkflowDecision("root", { requestId: "g", resourceKey: "g", resourceSnapshot: { category: "owner_decision",
      question: "May I do A?", options: [{ optionId: "a", label: "Do A" }] } }).status, 403);
    // Full Control asks nobody for a credential value, the owner included.
    h.asking.add("Please paste your API key here");
    const secret = await h.svc.createOwnerDecision("root", { requestId: "s", resourceKey: "s", question: "Please paste your API key here",
      options: [{ optionId: "a", label: "Done" }] });
    assert.equal(secret.status, 403);
  } finally { h.db.close(); }
});

test("a handed question recreated under a new key stays the owner's (#4064 review)", async () => {
  const h = harness();
  try {
    const snapshot = { category: "implementation_question" as const, question: "May the status page use the split layout?",
      options: [{ optionId: "split", label: "Use the Split Layout" }] };
    const own = await h.svc.createWorkflowDecisionWithVideo("root", { requestId: "layout-1", resourceKey: "layout", resourceSnapshot: snapshot });
    assert.ok(own.ok && own.data);
    assert.ok(h.svc.handWorkflowDecisionToOwner("root", own.data.occurrenceId, { reason: "The owner kept the layout" }).ok);
    assert.ok(h.svc.withdrawWorkflowDecision("root", own.data.occurrenceId, { reason: "Ask again" }).ok);
    for (const [requestId, resourceKey, question] of [["layout-2", "another-key", snapshot.question],
      ["layout-3", "third-key", "  may the STATUS page use the split   LAYOUT? "]] as const) {
      const again = await h.svc.createWorkflowDecisionWithVideo("root", { requestId, resourceKey, resourceSnapshot: { ...snapshot, question } });
      assert.ok(again.ok && again.data, again.error ?? "created");
      assert.deepEqual([again.data.authority, again.data.authorityEvaluation?.reason], ["human", "owner_kept"], resourceKey);
      assert.equal(h.rootResolve("root", again.data, "split").ok, false, "the root cannot decide it");
      // It waits for the owner without parking the root, like the occurrence it replaces.
      const card = pendingRequests(h.db.getSession("root")!.pendingApproval).find((request) => request.occurrenceId === again.data!.occurrenceId);
      assert.equal(card?.async, true, resourceKey);
      for (const reported of ["running", "idle"] as const) {
        h.svc.onSessionStatus("root", reported);
        assert.notEqual(h.db.getSession("root")!.status, "input_required", `${resourceKey} after ${reported}`);
      }
      assert.equal(h.db.campaignContinuationLifecycle("root")?.hasPendingApproval, false);
    }
  } finally { h.db.close(); }
});

test("handing a root's blocking decision to the owner clears the barrier while other owner cards wait (#4064 review)", async () => {
  const h = harness();
  try {
    const asked = await h.ask();
    assert.ok(asked.ok);
    const own = await h.svc.createWorkflowDecisionWithVideo("root", { requestId: "layout", resourceKey: "layout", resourceSnapshot: {
      category: "implementation_question", question: "May the status page use the split layout?",
      options: [{ optionId: "split", label: "Use the Split Layout" }] } });
    assert.ok(own.ok && own.data);
    h.svc.onSessionStatus("root", "idle");
    assert.equal(h.db.getSession("root")!.status, "input_required", "the root's own blocking card holds it");
    assert.ok(h.svc.handWorkflowDecisionToOwner("root", own.data.occurrenceId, { reason: "The owner kept the layout" }).ok);
    const root = h.db.getSession("root")!;
    assert.notEqual(root.status, "input_required");
    assert.deepEqual(pendingRequests(root.pendingApproval).map((request) => request.async), [true, true]);
    assert.equal(h.db.campaignContinuationLifecycle("root")?.hasPendingApproval, false);
    assert.notEqual(h.db.campaignContinuationAdmission("root").reason,
      "Automatic continuation is held by the campaign's current lifecycle or pending recovery.");
  } finally { h.db.close(); }
});

test("a root resolving its own blocking decision leaves the pause while an owner decision waits (#4064 review)", async () => {
  const h = harness();
  try {
    assert.ok((await h.ask()).ok);
    const own = await h.svc.createWorkflowDecisionWithVideo("root", { requestId: "layout", resourceKey: "layout", resourceSnapshot: {
      category: "implementation_question", question: "May the status page use the split layout?",
      options: [{ optionId: "split", label: "Use the Split Layout" }] } });
    assert.ok(own.ok && own.data);
    assert.equal(h.db.getSession("root")!.status, "input_required");
    assert.ok(h.svc.resolveWorkflowDecision("root", "root", own.data.occurrenceId, { outcome: "approve", selectedOptionId: "split" },
      "orchestrator", { kind: "agent", id: "root" }, () => true).ok);
    assert.notEqual(h.db.getSession("root")!.status, "input_required");
  } finally { h.db.close(); }
});

for (const kind of ["approval", "question"] as const) test(`pending root owner ${kind} delivers child continuations (#4536)`, async () => {
  const h = harness();
  try {
    // An approval names one action; a question offers a choice.
    const asked = await h.svc.createOwnerDecision("root", { requestId: "owner", resourceKey: "owner", kind,
      ...(kind === "approval" ? { question: "May I use design A?", options: [{ optionId: "a", label: "Use Design A" }] }
        : { question: "Which design?", options: [{ optionId: "a", label: "A" }, { optionId: "b", label: "B" }] }) });
    assert.ok(asked.ok && asked.data, asked.error ?? "owner request created");
    const at = Date.now();
    h.svc.onSessionStatus("root", "idle");
    const snapshot = (id: string): SessionSnapshot => ({ id, workspaceId: "w", agentId: "claude", title: id,
      driver: "claude-code", status: "idle", config: {}, costUsd: 0, tokensIn: 0, tokensOut: 0,
      useWorktree: false, worktreePath: null, preview: null, pendingApproval: null, seq: 0,
      historyEpoch: 0, createdAt: 1, updatedAt: Date.now() });
    for (const update of [
      () => h.db.updateSessionFromSnapshot("root", snapshot("root"), Date.now()),
      () => h.svc.applySessionRuntimeUpdate("r", snapshot("root")),
      () => h.svc.hydrateRunnerSessions("r", [snapshot("root"), snapshot("child")]),
    ]) {
      update();
      assert.equal(h.db.getSession("root")!.status, "idle", "idle snapshots must not park an async owner card");
      assert.equal(pendingRequests(h.db.getSession("root")!.pendingApproval)[0]!.occurrenceId, asked.data.occurrenceId,
        "snapshots retain the exact CP-owned card even though the runner does not know it");
    }
    const child = h.merge("child-merge");
    assert.ok(child.ok && child.data, child.error ?? "child request created");
    h.svc.onSessionStatus("child", "idle");
    h.db.recordCampaignContinuationEvent({ campaignSessionId: "root", eventId: "child-ready", kind: "child_ready",
      subjectSessionId: "child", subjectStatus: "idle", now: at });
    h.svc.retryDuePrompts(Date.now() + CAMPAIGN_CONTINUATION_COALESCE_MS + 1);
    const continuation = h.toRunner.find(m => m.type === "durable_session_command" &&
      m.command.type === "prompt_session" && m.command.campaignContinuation);
    assert.ok(continuation?.type === "durable_session_command" && continuation.command.type === "prompt_session",
      "the idle report must admit a durable continuation while the owner card waits");
    assert.match(continuation.command.text, /request_actionable/u);
    assert.match(continuation.command.text, /child_ready/u);
    assert.equal(h.db.campaignContinuationAdmission("root").state, "available");
    assert.notEqual(h.db.campaignProjection("root")!.continuation?.state, "held");
    assert.ok(h.db.campaignRecovery.projection("root").records.every(record => !record.dispatchFenced),
      "a pending owner card never fences recovery dispatch");
    assert.ok(h.db.campaignRecovery.projection("root").records.some(record =>
      record.resource.sessionId === "child" && record.state === "dispatched"), "recovery wakes also pass async cards");
    assert.equal(pendingRequests(h.db.getSession("root")!.pendingApproval)[0]!.occurrenceId, asked.data.occurrenceId);
    assert.equal(h.db.workflowDecisionByOccurrence(asked.data.occurrenceId)!.status, "pending");
    const answer = () => h.svc.approve("root", asked.data!.occurrenceId, "a", h.owner);
    assert.ok(answer().ok, "the unchanged owner card remains answerable");
    assert.equal(h.db.getSession("root")!.status, "queued", "an idle root's answer notification has not started a provider turn");
    const resumes = () => h.prompts("root").filter(text => text.includes(asked.data!.occurrenceId) && !text.includes("Campaign Continuation"));
    const delivered = resumes().length;
    assert.equal(delivered, 1, "one durable answer notification is owed");
    assert.equal(answer().ok, false, "the answer cannot be delivered twice");
    assert.equal(resumes().length, delivered);
  } finally { h.db.close(); }
});

test("an Owner Question filed before any child never fences campaign dispatch (#4536)", async () => {
  const h = harness({ child: false });
  try {
    const asked = await h.svc.createOwnerDecision("root", { requestId: "before-children", resourceKey: "before-children",
      kind: "question", question: "Which design?", options: [] });
    assert.ok(asked.ok && asked.data, asked.error ?? "Owner Question created");
    h.svc.onSessionStatus("root", "idle");
    h.svc.retryDuePrompts(Date.now() + CAMPAIGN_CONTINUATION_COALESCE_MS + 1);
    const records = h.db.campaignRecovery.projection("root").records;
    assert.ok(records.some(record => record.resource.sessionId === "root"), "the pending question is tracked");
    assert.ok(records.every(record => !record.dispatchFenced), "waiting for the owner is not revoked authority");
    assert.equal(h.db.campaignContinuationAdmission("root").state, "available");
    assert.ok(h.db.campaignMayContinueWhileHumanWaiting("root"), "Waiting for You remains informational for delivery");
    assert.equal(h.db.workflowDecisionByOccurrence(asked.data.occurrenceId)!.status, "pending");
  } finally { h.db.close(); }
});

function administrationHarness(t: import("node:test").TestContext, runnerProtocol = PROTOCOL_VERSION) {
  const h = harness({ runnerProtocol });
  const old = process.env.WOLLIPOG_OWNER_OPERATIONS;
  t.after(() => {
    h.db.close();
    if (old === undefined) delete process.env.WOLLIPOG_OWNER_OPERATIONS;
    else process.env.WOLLIPOG_OWNER_OPERATIONS = old;
  });
  const target: import("@wollipog/protocol").SshTarget = {
    runnerId: "r", host: "target", port: 22, account: "worker", hostKey: fixtureKey(2), identityKey: fixtureKey(1),
    access: "script", service: "monitor", jump: { host: "127.0.0.1", account: "worker", port: 2222, hostKey: fixtureKey(3) },
  };
  const configure = () => {
    process.env.WOLLIPOG_OWNER_OPERATIONS = JSON.stringify([{ kind: "runner_ssh", ownerId: h.owner.id, repository: "team/repo", target }]);
  };
  configure();
  const request = (nonce: number, plan: unknown, extra: Record<string, unknown> = {}) =>
    h.svc.requestAdministration("root", { slot: 1, nonce, plan, ...extra }, () => true);
  const approve = async (nonce: number, plan: unknown, extra: Record<string, unknown> = {}) => {
    const d = await request(nonce, plan, extra);
    assert.ok(d.data, d.error);
    const approved = h.svc.approve("root", d.data.occurrenceId, "confirm", h.owner);
    assert.ok(approved.ok, approved.error);
    return d.data;
  };
  const execute = (d: WorkflowDecisionView, actor = "root") =>
    h.svc.executeWorkflowDecision(actor, d.occurrenceId, { resourceDigest: d.resourceDigest }, id => id === actor);
  return { ...h, target, configure, request, approve, execute };
}

const inspection = { mode: "inspect", uses: 2 };
const scriptPlan = { mode: "script", script: "echo verified", sudo: false, effects: "Check service health.",
  risks: "The service may be down.", verification: "Check response.", rollback: "Stop the service." };

test("runner administration screens scripts, binds authority, limits reads and drops unrecognized results", async t => {
  const h = administrationHarness(t);
  let calls = 0;
  h.hub.requestFromRunner = async (runner, requestId, msg) => {
    assert.equal(runner, "r");
    assert.equal(msg.type, "owner_administration");
    calls++;
    return { type: "owner_administration_result", requestId, sessionId: "root",
      report: { exitStatus: 0, stdout: ["os=ubuntu", "sk-abcdefghijklmnop", "active"], stderr: ["password=secret"] } };
  };
  for (const invalid of [{ ...inspection, uses: 11 }, { ...inspection, script: "true" },
    { ...scriptPlan, script: "cat ~/.ssh/id_ed25519" }, { ...scriptPlan, sudo: true }, { ...scriptPlan, script: "```" }]) {
    assert.equal((await h.request(1, invalid)).ok, false);
  }
  h.asking.add("supply access");
  assert.equal((await h.request(2, { ...scriptPlan, risks: "supply access" })).status, 403);
  const read = await h.approve(3, inspection, { delegate: "child" });
  assert.equal((await h.request(3, scriptPlan)).status, 409);
  assert.equal((await h.execute(read, "other")).ok, false);
  const first = await h.execute(read, "child");
  assert.equal(first.data?.status, "approved", first.error);
  const consumptions = () => h.svc.governanceAudit("root").filter(e => e.requestId === read.occurrenceId && e.outcome === "consumed");
  assert.equal(consumptions().length, 0);
  assert.equal(h.db.activeAdministration("root")[0]?.occurrenceId, read.occurrenceId);
  assert.deepEqual(first.data?.ownerOperationResult?.report, { exitStatus: 0, stdout: ["os=ubuntu", "active"], stderr: [] });
  const last = await h.execute(read);
  assert.equal(last.data?.status, "consumed", last.error);
  assert.equal(consumptions().length, 1);
  assert.deepEqual(h.db.activeAdministration("root"), []);
  assert.equal(last.data?.ownerOperationResult?.inspections?.length, 2);
  assert.equal((await h.execute(read)).ok, false);
  const revoke = await h.approve(4, inspection);
  assert.equal(h.svc.revokeAdministration("root", revoke.occurrenceId, "other").ok, false);
  assert.ok(h.svc.revokeAdministration("root", revoke.occurrenceId, h.owner.id).ok);
  assert.equal((await h.execute(revoke)).ok, false);
  const script = await h.approve(5, scriptPlan);
  assert.ok(script.resourceSnapshot.category === "owner_decision" && script.resourceSnapshot.material?.includes(scriptPlan.script));
  assert.equal((await h.execute(script, "child")).ok, false);
  h.target.jump!.port++;
  h.configure();
  assert.equal((await h.execute(script)).ok, false);
  h.target.jump!.port--;
  h.configure();
  assert.equal(calls, 2);
  h.hub.requestFromRunner = async () => { throw new Error("lost connection"); };
  assert.equal((await h.execute(script)).data?.ownerOperationResult?.outcome, "uncertain");
  assert.equal((await h.request(6, inspection)).status, 409);
  const later = Date.now() + 61_000;
  t.mock.method(Date, "now", () => later);
  const recovery = await h.approve(7, { mode: "inspect", uses: 1 }, { reconcile: true });
  assert.deepEqual(h.db.activeAdministration("root"), []);
  assert.equal((await h.execute(recovery)).data?.ownerOperationResult?.outcome, "reconciled");
});

test("runner administration keeps the root's authority when its delegate ends during inspection", async t => {
  const h = administrationHarness(t);
  const read = await h.approve(1, inspection, { delegate: "child" });
  let calls = 0;
  h.hub.requestFromRunner = async (_, requestId) => {
    if (++calls === 1) h.db.updateSessionStatus("child", "completed", Date.now());
    return { type: "owner_administration_result", requestId, sessionId: "root",
      report: { exitStatus: 0, stdout: ["verified"], stderr: [] } };
  };
  const ended = await h.execute(read, "child");
  assert.equal(ended.status, 403);
  assert.equal(ended.data, undefined);
  assert.equal((await h.execute(read, "child")).ok, false);
  const last = await h.execute(read);
  assert.equal(last.data?.ownerOperationResult?.inspections?.length, 2, last.error);
  assert.equal(calls, 2);
});

test("runner administration applies governance denials at request and dispatch", async t => {
  const h = administrationHarness(t);
  const approved = await h.approve(1, inspection);
  let calls = 0;
  h.hub.requestFromRunner = async () => { calls++; throw new Error("unexpected dispatch"); };
  for (const scope of [{ network: "target" }, { network: "127.0.0.1" }, { toolName: "ssh" }]) {
    assert.ok(h.svc.upsertGovernancePolicy({ policyId: "block-ssh", name: "Deny SSH", enabled: true, effect: "deny",
      priority: 100, scope }).ok);
    assert.equal((await h.request(2, inspection)).status, 403);
    assert.equal((await h.execute(approved)).status, 409);
  }
  assert.equal(calls, 0);
});

test("runner administration releases a confirmed pre-launch refusal but holds an ambiguous reply", async t => {
  const h = administrationHarness(t);
  h.hub.requestFromRunner = async (_, requestId) => ({
    type: "owner_administration_result", requestId, sessionId: "root", notStarted: true,
  });
  for (const [nonce, plan] of [inspection, scriptPlan].entries()) {
    const approved = await h.approve(nonce + 1, plan);
    const result = await h.execute(approved);
    assert.equal(result.data?.ownerOperationResult?.outcome, "not_started");
    assert.equal(result.data?.status, "consumed");
    assert.equal((await h.execute(approved)).ok, false);
  }
  h.hub.requestFromRunner = async (_, requestId) => ({ type: "owner_administration_result", requestId, sessionId: "root" });
  const read = await h.approve(3, inspection);
  assert.equal((await h.execute(read)).data?.ownerOperationResult?.outcome, "uncertain");
  assert.deepEqual(h.db.activeAdministration("root"), []);
  assert.equal((await h.request(4, inspection)).status, 409);
});

test("older peers cannot create runner SSH approvals", async t => {
  const h = administrationHarness(t, 444);
  assert.match((await h.request(1, inspection)).error!, /runner SSH administration/i);
});

test("disposable SSH campaign installs, breaks, repairs and removes a service via a controller",
  { skip: !process.env.SSH_TEST_DIR }, async t => {
  const h = administrationHarness(t);
  const { runAdministration } = await import("../../runner/src/remote-administration.js");
  const key = (name: string) => readFileSync(process.env.SSH_TEST_DIR + "/" + name + ".pub", "utf8").split(" ")[1]!;
  Object.assign(h.target, { identityKey: key("identity"), hostKey: key("target") });
  Object.assign(h.target.jump!, { port: Number(process.env.SSH_TEST_PORT), hostKey: key("jump") });
  h.configure();
  h.hub.requestFromRunner = async (runner, _, msg) => {
    assert.equal(msg.type, "owner_administration");
    return runAdministration(msg, runner, JSON.stringify({ ownerId: h.owner.id, repository: "team/repo",
      identityKey: key("identity"), socket: process.env.SSH_AUTH_SOCK }));
  };
  const read = await h.approve(1, { ...inspection, uses: 1 }, { delegate: "child" });
  assert.ok((await h.execute(read, "child")).data?.ownerOperationResult?.report?.stdout.includes("os=ubuntu"));
  let nonce = 1;
  async function run(script: string, actor = "child") {
    const d = await h.approve(++nonce, { ...scriptPlan, script, effects: "Manage a disposable HTTP service." },
      actor === "child" ? { delegate: actor } : {});
    const result = await h.execute(d, actor);
    assert.ok(result.data?.ownerOperationResult?.report, result.error ?? JSON.stringify(result.data?.ownerOperationResult));
    return result.data.ownerOperationResult.report;
  }
  const install = await run([
    "mkdir monitor", "echo healthy > monitor/index.html",
    "nohup python3 -m http.server 8080 --bind 127.0.0.1 --directory monitor </dev/null >server.log 2>&1 &",
    "echo $! > monitor.pid", "echo installed", "echo synthetic_secret=do-not-retain >&2",
  ].join("\n"));
  assert.deepEqual(install, { exitStatus: 0, stdout: ["installed"], stderr: [] });
  const verify = "python3 -c 'import urllib.request as u; assert u.urlopen(\"http://127.0.0.1:8080\").read().strip()==b\"healthy\"' || { echo invalid >&2; exit 2; }; echo verified";
  assert.deepEqual(await run("echo broken > monitor/index.html\n" + verify), { exitStatus: 2, stdout: [], stderr: ["invalid"] });
  assert.deepEqual((await run("echo healthy > monitor/index.html\n" + verify)).stdout, ["verified"]);
  assert.deepEqual((await run(verify, "root")).stdout, ["verified"]);
  assert.deepEqual((await run('kill "$(cat monitor.pid)"\nrm monitor/index.html monitor.pid server.log\nrmdir monitor\necho rolled-back')).stdout, ["rolled-back"]);
  h.target.hostKey = fixtureKey(5);
  h.configure();
  const mismatch = await h.approve(++nonce, inspection);
  assert.equal((await h.execute(mismatch)).data?.ownerOperationResult?.outcome, "uncertain");
});
