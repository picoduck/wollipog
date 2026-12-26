import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { PassThrough } from "node:stream";
import { AgentControlRelayNotSentError } from "./agent-control-relay.js";
import {
  PROTOCOL_VERSION,
  RUNNER_CAPABILITY_MIN_PROTOCOL,
  WOLLIPOG_AGENT_ACTOR_SESSION_HEADER,
  WORKFLOW_DECISION_CHILD_MESSAGE_MAX_CHARS,
} from "@wollipog/protocol";
import {
  dispatch,
  executeManagerTool,
  nextWaitSessionIntervalMs,
  serveSessionManagementMcp,
  SPAWN_APPROVAL_POLL_WINDOW_MS,
  TOOLS,
  type McpDeps,
  type McpFetch,
  waitProgressReporter,
} from "./session-management-mcp.js";

/* -------------------------------------------------------------------------- */
/* Fixtures: an injected fetch stub recording every request                    */
/* -------------------------------------------------------------------------- */

const CP_URL = "http://127.0.0.1:4317";
const SELF_ID = "s_self";
const TOKEN = "tok-secret-123";

interface RecordedCall {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
  signal: AbortSignal | undefined;
}

type StubHandler = (call: RecordedCall) => { status: number; body: unknown };

function makeDeps(handler?: StubHandler, token = TOKEN): { deps: McpDeps; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const fetchStub: McpFetch = async (url, init) => {
    const call: RecordedCall = {
      url,
      method: init?.method ?? "GET",
      headers: init?.headers ?? {},
      body: init?.body != null ? JSON.parse(init.body) : undefined,
      signal: init?.signal,
    };
    calls.push(call);
    const res = handler ? handler(call) : { status: 200, body: {} };
    return {
      ok: res.status >= 200 && res.status < 300,
      status: res.status,
      text: async () => JSON.stringify(res.body),
    };
  };
  return { deps: { fetch: fetchStub, cpUrl: CP_URL, selfSessionId: SELF_ID, token }, calls };
}

/** tools/call through the real dispatch; returns the TOOL result ({content, isError?}). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function callTool(deps: McpDeps, name: string, args: Record<string, unknown> = {}): Promise<any> {
  const res = await dispatch({ jsonrpc: "2.0", id: 7, method: "tools/call", params: { name, arguments: args } }, deps);
  assert.ok(res && res.result, `tools/call ${name} should produce a result`);
  return res.result;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function resultJson(result: any): any {
  return JSON.parse(result.content[0].text);
}

test("only regular sessions have the Location switch tools, which act on the session itself and need a v287 control plane", async () => {
  const { deps, calls } = makeDeps(() => ({ status: 201, body: { status: "pending", authority: "human" } }));
  deps.controlPlaneProtocolVersion = PROTOCOL_VERSION;
  const ask = { requestId: "switch-1", repository: "acme/docs", reason: "The issue is in acme/docs.", handoff: "Fix acme/docs#12.", trigger: "early" };
  assert.equal((await callTool(deps, "request_location_switch", ask)).isError, undefined);
  assert.equal(calls.at(-1)!.url, `${CP_URL}/api/sessions/${SELF_ID}/location-switch-requests`);
  assert.deepEqual(calls.at(-1)!.body, ask);
  assert.equal((await callTool(deps, "get_location_switch", { occurrenceId: "switch_1" })).isError, undefined);
  assert.equal(calls.at(-1)!.method, "GET");
  assert.equal((await callTool(deps, "execute_location_switch", { occurrenceId: "switch_1", resourceDigest: "a".repeat(64) })).isError, undefined);
  assert.equal(calls.at(-1)!.url, `${CP_URL}/api/sessions/${SELF_ID}/location-switch-requests/switch_1/execute`);
  assert.deepEqual(calls.at(-1)!.body, { resourceDigest: "a".repeat(64) });
  calls.length = 0;
  deps.controlPlaneProtocolVersion = RUNNER_CAPABILITY_MIN_PROTOCOL.sessionLocationSwitch - 1;
  const old = await callTool(deps, "request_location_switch", ask);
  assert.equal(old.isError, true);
  assert.equal(resultJson(old).requiredControlPlaneProtocolVersion, RUNNER_CAPABILITY_MIN_PROTOCOL.sessionLocationSwitch);
  assert.equal(calls.length, 0, "an older control plane is never asked");
  // An Orchestrator neither lists nor calls them.
  deps.orchestrator = true;
  deps.controlPlaneProtocolVersion = PROTOCOL_VERSION;
  const listed = await dispatch({ jsonrpc: "2.0", id: 3, method: "tools/list" }, deps);
  assert.equal((listed!.result.tools as { name: string }[]).some((tool) => tool.name.includes("location_switch")), false);
  assert.equal((await callTool(deps, "request_location_switch", ask)).isError, true);
  assert.equal(calls.length, 0);
});

test("Normal and Orchestrator automation tools are session-bound and never fall back on unsupported peers", async () => {
  for (const orchestrator of [false, true]) {
    const { deps, calls } = makeDeps(() => ({ status: 200, body: { status: "pending", authority: "human" } }));
    deps.orchestrator = orchestrator;
    deps.controlPlaneProtocolVersion = PROTOCOL_VERSION;
    const proposal = { requestId: "weekly-1", resourceKey: "weekly", spec: { name: "Weekly" } };
    assert.equal((await callTool(deps, "request_automation_creation", proposal)).isError, undefined);
    assert.equal(calls.at(-1)!.url, `${CP_URL}/api/sessions/${SELF_ID}/automation-proposals`);
    assert.deepEqual(calls.at(-1)!.body, proposal);
    assert.equal((await callTool(deps, "get_automation_creation", { occurrenceId: "workflow_1" })).isError, undefined);
    assert.equal(calls.at(-1)!.method, "GET");
    assert.equal((await callTool(deps, "execute_automation_creation", { occurrenceId: "workflow_1", resourceDigest: "a".repeat(64) })).isError, undefined);
    assert.deepEqual(calls.at(-1)!.body, { resourceDigest: "a".repeat(64) });
    assert.equal(calls.at(-1)!.url, `${CP_URL}/api/sessions/${SELF_ID}/automation-proposals/workflow_1/execute`);
    calls.length = 0;
    deps.controlPlaneProtocolVersion = 235;
    const refused = await callTool(deps, "request_automation_creation", proposal);
    assert.equal(refused.isError, true);
    assert.equal(resultJson(refused).requiredControlPlaneProtocolVersion, 236);
    assert.equal(calls.length, 0);
    deps.controlPlaneProtocolVersion = undefined;
    const unknown = await callTool(deps, "request_automation_creation", proposal);
    assert.equal(unknown.isError, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.url, `${CP_URL}/api/compatibility`);
  }
});

test("campaign allocation tool fails closed on old peers and requires a matching Orchestrator", async () => {
  const { deps, calls } = makeDeps(() => ({ status: 200, body: { state: "active" } }));
  deps.controlPlaneProtocolVersion = 218;
  const args = { sessionId: "s_worker", costUsd: 10, toolCalls: 100 };
  assert.equal((await callTool(deps, "allocate_campaign_budget", args)).isError, true);
  assert.equal(calls.length, 0);
  deps.orchestrator = true;
  deps.controlPlaneProtocolVersion = 216;
  assert.equal((await callTool(deps, "allocate_campaign_budget", args)).isError, true);
  assert.equal(calls.length, 0);
  deps.controlPlaneProtocolVersion = 218;
  assert.equal((await callTool(deps, "allocate_campaign_budget", args)).isError, undefined);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.url, `${CP_URL}/api/sessions/${SELF_ID}/orchestrator-campaign/budget-allocations`);
  assert.deepEqual(calls[0]!.body, args);
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function resultText(result: any): string {
  return result.content.map((c: { text: string }) => c.text).join("\n");
}

test("publication consumption schema preserves both server-derived relatedness bases", async () => {
  const tool = TOOLS.find((candidate) => candidate.name === "consume_workflow_decision")!;
  const schema = tool.inputSchema as any;
  const publication = schema.properties.resourceSnapshot.oneOf.find((variant: any) =>
    variant.properties?.category?.const === "follow_up_issue_publication");
  const admission = publication.properties.issueAdmission;
  const { deps, calls } = makeDeps();
  for (const relatedness of [{ basis: "decision_model" }, { basis: "failed_campaign_run", repository: "team/repo",
    pullRequest: 10, headSha: "a".repeat(40), runId: 123, jobId: 321, checkRunId: 456, checkName: "Broken Check" },
    { basis: "failed_campaign_run", repository: "team/repo", pullRequest: 10, headSha: "a".repeat(40), runId: 123, jobId: 321,
      checkRunId: 456, checkName: "Broken Check", requiredCheck: { checkRunId: 789, checkName: "Required Summary" } }]) {
    const stored = { boundaryRevision: 1, evidenceDigest: "b".repeat(64), relatedness };
    // Model a strict schema client: it can echo only advertised properties.
    const echoed = Object.fromEntries(Object.entries(stored).filter(([key]) => key in admission.properties));
    assert.deepEqual(echoed, stored);
    const variant = admission.properties.relatedness.anyOf.find((entry: any) => entry.properties.basis.const === relatedness.basis);
    assert.ok(Object.keys(relatedness).every((key) => key in variant.properties));
    assert.ok(variant.required.every((key: string) => key in relatedness));
    if ("requiredCheck" in relatedness) assert.deepEqual(Object.keys(relatedness.requiredCheck!).sort(),
      Object.keys(variant.properties.requiredCheck.properties).sort());
    const resourceSnapshot = { category: "follow_up_issue_publication", repository: "team/repo", sanitizedTitle: "Title",
      sanitizedBody: "Body", labels: [], issueAdmission: echoed };
    const result = await callTool(deps, "consume_workflow_decision", { occurrenceId: "publication", resourceSnapshot });
    assert.equal(result.isError, undefined);
    assert.deepEqual(calls.at(-1)?.body, { resourceSnapshot });
  }
});

test("a publication request and read return the stored body's sha256 on every route (#2380)", async () => {
  const intended = "Keep `\\u002d` as typed.\n";
  const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
  // The two bodies the incident stored: one escaping layer too few, then one too many.
  for (const stored of [intended, "Keep `-` as typed.\n", "Keep `\\\\u002d` as typed.\n"]) {
    for (const authorityEvaluation of [undefined, { publicationRoute: { login: "fixture" } }]) {
      const resourceSnapshot = { category: "follow_up_issue_publication", repository: "team/repo", sanitizedTitle: "Title", sanitizedBody: stored, labels: [] };
      const { deps } = makeDeps(() => ({ status: 200, body: { occurrenceId: "occ", status: "pending", resourceSnapshot, authorityEvaluation } }));
      for (const [name, args] of [["request_workflow_decision", { requestId: "r", resourceKey: "k", resourceSnapshot }],
        ["get_workflow_decision", { occurrenceId: "occ" }]] as const) {
        const data = resultJson(await callTool(deps, name, args));
        assert.deepEqual(data.storedBody, { sha256: sha(stored), sizeBytes: Buffer.byteLength(stored, "utf8") });
        assert.equal(data.storedBody.sha256 === sha(intended), stored === intended);
      }
    }
  }
  // Other categories carry no body, so their result is unchanged.
  const { deps } = makeDeps(() => ({ status: 200, body: { occurrenceId: "occ", status: "pending", resourceSnapshot: { category: "pr_merge" } } }));
  assert.deepEqual(Object.keys(resultJson(await callTool(deps, "get_workflow_decision", { occurrenceId: "occ" }))), ["decision"]);
});

test("decision inspection targets descendants without changing mutation identity and fails closed on old control planes", async () => {
  const { deps, calls } = makeDeps();
  deps.orchestrator = true;
  deps.controlPlaneProtocolVersion = PROTOCOL_VERSION;
  assert.equal((await callTool(deps, "get_workflow_decision", { sessionId: "child/id", occurrenceId: "occ/id" })).isError, undefined);
  assert.equal(calls.at(-1)?.url, `${CP_URL}/api/sessions/child%2Fid/workflow-decisions/occ%2Fid`);
  assert.equal((await callTool(deps, "list_workflow_decisions", { sessionId: "child/id", limit: 1, cursor: "occ/id" })).isError, undefined);
  assert.equal(calls.at(-1)?.url, `${CP_URL}/api/sessions/child%2Fid/workflow-decisions?cursor=occ%2Fid&limit=1`);
  assert.equal((await callTool(deps, "list_workflow_decisions")).isError, undefined);
  assert.equal(calls.at(-1)?.url, `${CP_URL}/api/sessions/${SELF_ID}/workflow-decisions`);
  for (const name of ["consume_workflow_decision", "reconcile_workflow_decision"]) {
    const before = calls.length;
    assert.equal((await callTool(deps, name, { sessionId: "child", occurrenceId: "occ", resourceSnapshot: {} })).isError, true);
    assert.equal(calls.length, before);
  }
  deps.controlPlaneProtocolVersion = RUNNER_CAPABILITY_MIN_PROTOCOL.descendantWorkflowDecisionInspection - 1;
  const before = calls.length;
  for (const [name, args] of [["get_workflow_decision", { sessionId: "child", occurrenceId: "occ" }], ["list_workflow_decisions", {}]] as const) {
    const result = await callTool(deps, name, args);
    assert.equal(result.isError, true);
    assert.equal(resultJson(result).requiredControlPlaneProtocolVersion, 214);
    assert.match(resultJson(result).error, /needs? a newer version of Wollipog.*404 never proves consumption/);
  }
  assert.equal(calls.length, before);
  assert.equal((await callTool(deps, "get_workflow_decision", { occurrenceId: "occ" })).isError, undefined, "old self read is preserved");
});

test("orchestrator MCP lists only management tools and leaves self-worktree policy to the control plane", async () => {
  const { deps, calls } = makeDeps(() => ({
    status: 200,
    body: { worktree: { id: "wt_self", branch: "fix/self", path: "/repo/self", source: "created" } },
  }));
  deps.orchestrator = true;
  const response = await dispatch({ jsonrpc: "2.0", id: 3, method: "tools/list" }, deps);
  const names = (response!.result as { tools: { name: string }[] }).tools.map((tool) => tool.name);
  assert.ok(names.includes("create_session"));
  assert.ok(names.includes("list_governance_policies"));
  assert.ok(names.includes("wait_pull_request"), "an Orchestrator waits on its own pull requests too");
  for (const name of [
    "get_campaign", "record_campaign_follow_up", "verify_campaign_child",
    "list_descendant_requests", "answer_descendant_question", "dismiss_descendant_question",
    "resolve_descendant_approval", "resolve_descendant_workflow_decision", "review_descendant_ui_evidence",
  ]) assert.ok(names.includes(name), name);
  for (const name of ["set_session_config", "upsert_governance_policy", "create_workflow"]) {
    assert.equal(names.includes(name), false);
    assert.equal((await callTool(deps, name)).isError, true);
  }
  assert.equal(calls.length, 0);
  assert.equal((await callTool(deps, "create_worktree", { sessionId: SELF_ID, branch: "fix/self" })).isError, undefined);
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.url, `${CP_URL}/api/sessions/${SELF_ID}/worktrees`);
});

test("Parent Control tools are orchestrator-only and bind resolutions to exact occurrences", async () => {
  const ordinary = makeDeps();
  const ordinaryList = await dispatch({ jsonrpc: "2.0", id: 3, method: "tools/list" }, ordinary.deps);
  const ordinaryNames = (ordinaryList!.result as { tools: { name: string }[] }).tools.map((tool) => tool.name);
  assert.equal(ordinaryNames.includes("list_descendant_requests"), false);
  assert.equal((await callTool(ordinary.deps, "list_descendant_requests")).isError, true);
  assert.equal(ordinary.calls.length, 0);

  const { deps, calls } = makeDeps((call) => call.method === "GET"
    ? { status: 200, body: { requests: [{ sessionId: "child", occurrenceId: "request_1" }] } }
    : { status: 200, body: { session: { id: "child", status: "running" } } });
  deps.orchestrator = true;
  const listed = await callTool(deps, "list_descendant_requests");
  assert.deepEqual(resultJson(listed), {
    requests: [{ sessionId: "child", occurrenceId: "request_1" }],
    truncated: false,
    limit: 128,
  });
  assert.equal(calls[0]?.method, "GET");
  assert.equal(calls[0]?.url, `${CP_URL}/api/sessions/${SELF_ID}/descendant-requests`);

  await callTool(deps, "answer_descendant_question", {
    sessionId: "child", occurrenceId: "request_1", answers: { q: "Continue" },
  });
  assert.deepEqual(calls.at(-1)?.body, {
    sessionId: "child", occurrenceId: "request_1",
    resolution: { action: "answer", answers: { q: "Continue" } },
  });
  await callTool(deps, "dismiss_descendant_question", {
    sessionId: "child", occurrenceId: "request_2",
  });
  assert.deepEqual(calls.at(-1)?.body, {
    sessionId: "child", occurrenceId: "request_2", resolution: { action: "dismiss" },
  });
  await callTool(deps, "resolve_descendant_approval", {
    sessionId: "child", occurrenceId: "request_3", decision: "deny", optionId: "deny-once",
  });
  assert.deepEqual(calls.at(-1)?.body, {
    sessionId: "child", occurrenceId: "request_3",
    resolution: { action: "deny", optionId: "deny-once" },
  });
  for (const call of calls.slice(1)) {
    assert.equal(call.url, `${CP_URL}/api/sessions/${SELF_ID}/descendant-requests/resolve`);
    assert.equal(call.headers[WOLLIPOG_AGENT_ACTOR_SESSION_HEADER], SELF_ID);
  }
});

test("withdrawal binds the pending occurrence and refuses an older peer (#3941)", async () => {
  const { deps, calls } = makeDeps();
  deps.orchestrator = true;
  deps.controlPlaneProtocolVersion = 265;
  const args = { sessionId: "child", occurrenceId: "workflow_1", reason: "Continue from the reviewed head." };
  assert.equal((await callTool(deps, "withdraw_descendant_workflow_decision", args)).isError, undefined);
  assert.deepEqual(calls.at(-1)?.body, { sessionId: "child", occurrenceId: "workflow_1",
    resolution: { action: "withdraw_workflow_decision", reason: args.reason } });
  const count = calls.length;
  deps.controlPlaneProtocolVersion = 264;
  assert.equal((await callTool(deps, "withdraw_descendant_workflow_decision", args)).isError, true);
  assert.equal(calls.length, count);
  deps.controlPlaneProtocolVersion = 265;
  assert.equal((await callTool(deps, "withdraw_descendant_workflow_decision", { ...args, reason: " " })).isError, true);
  deps.orchestrator = false;
  assert.equal((await callTool(deps, "withdraw_descendant_workflow_decision", args)).isError, true);
  assert.equal(calls.length, count);
});

test("withdraw_workflow_decision posts to the caller's own path and refuses an older peer (#3917)", async () => {
  for (const orchestrator of [false, true]) {
    const { deps, calls } = makeDeps(() => ({ status: 200, body: { occurrenceId: "workflow_1", status: "revoked" } }));
    deps.orchestrator = orchestrator;
    deps.controlPlaneProtocolVersion = RUNNER_CAPABILITY_MIN_PROTOCOL.workflowDecisionWithdrawal;
    const own = await callTool(deps, "withdraw_workflow_decision", { occurrenceId: "workflow_1", reason: "Superseded." });
    assert.equal(own.isError, undefined, resultText(own));
    assert.equal(calls.at(-1)?.method, "POST");
    assert.equal(calls.at(-1)?.url, `${CP_URL}/api/sessions/${SELF_ID}/workflow-decisions/workflow_1/withdraw`);
    assert.deepEqual(calls.at(-1)?.body, { reason: "Superseded." });
    assert.equal((await callTool(deps, "withdraw_workflow_decision",
      { occurrenceId: "workflow_1", reason: "Not needed.", sessionId: "child" })).isError, undefined);
    assert.equal(calls.at(-1)?.url, `${CP_URL}/api/sessions/${SELF_ID}/workflow-decisions/workflow_1/withdraw`,
      "the path is always the caller's own credential session");
    assert.deepEqual(calls.at(-1)?.body, { reason: "Not needed.", sessionId: "child" });
    const count = calls.length;
    for (const args of [{ occurrenceId: "workflow_1" }, { occurrenceId: "workflow_1", reason: " " },
      { occurrenceId: "workflow_1", reason: "x".repeat(WORKFLOW_DECISION_CHILD_MESSAGE_MAX_CHARS + 1) },
      { reason: "Not needed." }, { occurrenceId: "workflow_1", reason: "Not needed.", sessionId: "" }]) {
      assert.equal((await callTool(deps, "withdraw_workflow_decision", args)).isError, true, JSON.stringify(args));
    }
    deps.controlPlaneProtocolVersion = RUNNER_CAPABILITY_MIN_PROTOCOL.workflowDecisionWithdrawal - 1;
    const old = await callTool(deps, "withdraw_workflow_decision", { occurrenceId: "workflow_1", reason: "Superseded." });
    assert.equal(old.isError, true);
    assert.match(resultText(old), /"requiredControlPlaneProtocolVersion":269/u);
    assert.equal(calls.length, count, "nothing reaches an older control plane");
  }
});

test("retire_workflow_decision posts to the caller's own path and refuses an older peer (#4533)", async () => {
  for (const orchestrator of [false, true]) {
    const { deps, calls } = makeDeps(() => ({ status: 200, body: { occurrenceId: "workflow_1", status: "retired" } }));
    deps.orchestrator = orchestrator;
    deps.controlPlaneProtocolVersion = RUNNER_CAPABILITY_MIN_PROTOCOL.workflowDecisionRetirement;
    const own = await callTool(deps, "retire_workflow_decision", { occurrenceId: "workflow_1", reason: "Superseded." });
    assert.equal(own.isError, undefined, resultText(own));
    assert.equal(calls.at(-1)?.method, "POST");
    assert.equal(calls.at(-1)?.url, `${CP_URL}/api/sessions/${SELF_ID}/workflow-decisions/workflow_1/retire`);
    assert.deepEqual(calls.at(-1)?.body, { reason: "Superseded." });
    assert.equal((await callTool(deps, "retire_workflow_decision",
      { occurrenceId: "workflow_1", reason: "Not needed.", sessionId: "child" })).isError, undefined);
    assert.equal(calls.at(-1)?.url, `${CP_URL}/api/sessions/${SELF_ID}/workflow-decisions/workflow_1/retire`,
      "the path is always the caller's own credential session");
    assert.deepEqual(calls.at(-1)?.body, { reason: "Not needed.", sessionId: "child" });
    const count = calls.length;
    for (const args of [{ occurrenceId: "workflow_1" }, { occurrenceId: "workflow_1", reason: " " },
      { occurrenceId: "workflow_1", reason: "x".repeat(WORKFLOW_DECISION_CHILD_MESSAGE_MAX_CHARS + 1) },
      { reason: "Not needed." }, { occurrenceId: "workflow_1", reason: "Not needed.", sessionId: "" }]) {
      assert.equal((await callTool(deps, "retire_workflow_decision", args)).isError, true, JSON.stringify(args));
    }
    deps.controlPlaneProtocolVersion = RUNNER_CAPABILITY_MIN_PROTOCOL.workflowDecisionRetirement - 1;
    const old = await callTool(deps, "retire_workflow_decision", { occurrenceId: "workflow_1", reason: "Superseded." });
    assert.equal(old.isError, true);
    assert.match(resultText(old), /"requiredControlPlaneProtocolVersion":369/u);
    assert.equal(calls.length, count, "nothing reaches an older control plane");
  }
});

test("repository-addition tools are the campaign root's, post to its own paths and refuse an older peer (#4117)", async () => {
  const { deps, calls } = makeDeps(() => ({ status: 201, body: { occurrenceId: "workflow_1", status: "pending", authority: "human" } }));
  deps.orchestrator = true;
  deps.controlPlaneProtocolVersion = RUNNER_CAPABILITY_MIN_PROTOCOL.campaignRepositoryAddition;
  const ask = { requestId: "add-1", locationId: "loc_third", reason: "The follow-up lives in team/third.", work: { kind: "follow_up", id: "fu_1" } };
  const asked = await callTool(deps, "request_campaign_repository_addition", ask);
  assert.equal(asked.isError, undefined, resultText(asked));
  assert.equal(calls.at(-1)?.url, `${CP_URL}/api/sessions/${SELF_ID}/orchestrator-campaign/repository-additions`);
  assert.deepEqual(calls.at(-1)?.body, ask);
  const read = await callTool(deps, "get_campaign_repository_addition", { occurrenceId: "workflow_1" });
  assert.equal(read.isError, undefined, resultText(read));
  assert.equal(calls.at(-1)?.url, `${CP_URL}/api/sessions/${SELF_ID}/orchestrator-campaign/repository-additions/workflow_1`);
  const executed = await callTool(deps, "execute_campaign_repository_addition", { occurrenceId: "workflow_1", resourceDigest: "a".repeat(64) });
  assert.equal(executed.isError, undefined, resultText(executed));
  assert.equal(calls.at(-1)?.url, `${CP_URL}/api/sessions/${SELF_ID}/orchestrator-campaign/repository-additions/workflow_1/execute`);
  assert.deepEqual(calls.at(-1)?.body, { resourceDigest: "a".repeat(64) });
  const count = calls.length;
  deps.controlPlaneProtocolVersion = RUNNER_CAPABILITY_MIN_PROTOCOL.campaignRepositoryAddition - 1;
  const old = await callTool(deps, "request_campaign_repository_addition", ask);
  assert.equal(old.isError, true);
  assert.match(resultText(old), new RegExp(`"requiredControlPlaneProtocolVersion":${RUNNER_CAPABILITY_MIN_PROTOCOL.campaignRepositoryAddition}`, "u"));
  deps.controlPlaneProtocolVersion = RUNNER_CAPABILITY_MIN_PROTOCOL.campaignRepositoryAddition;
  deps.orchestrator = false;
  assert.equal((await callTool(deps, "request_campaign_repository_addition", ask)).isError, true, "a child never has the tool");
  assert.equal(calls.length, count, "nothing reaches the control plane");
});

test("only roots on supported peers can submit owner operation slots without free text", async () => {
  const { deps, calls } = makeDeps(() => ({ status: 201, body: { occurrenceId: "workflow_1" } }));
  const request = { slot: 1, nonce: 2 };
  deps.orchestrator = true;
  deps.controlPlaneProtocolVersion = RUNNER_CAPABILITY_MIN_PROTOCOL.ownerOperations - 1;
  assert.equal((await callTool(deps, "request_owner_operation", request)).isError, true);
  deps.controlPlaneProtocolVersion++;
  assert.equal((await callTool(deps, "request_owner_operation", { ...request, command: "true" })).isError, true);
  assert.equal(calls.length, 0);
  const result = await callTool(deps, "request_owner_operation", request);
  assert.equal(result.isError, undefined, resultText(result));
  assert.equal(calls.at(-1)?.url, `${CP_URL}/api/sessions/${SELF_ID}/owner-decisions`);
  assert.deepEqual(calls.at(-1)?.body, request);
  deps.orchestrator = false;
  assert.equal((await callTool(deps, "request_owner_operation", request)).isError, true);
  assert.equal(calls.length, 1);
});

test("owner-decision tools are the root Orchestrator's, post to its own paths and refuse an older peer (#4064)", async () => {
  const { deps, calls } = makeDeps((call) => {
    if (call.url.endsWith(`/api/sessions/${SELF_ID}`)) {
      return { status: 200, body: { session: { id: SELF_ID, orchestratorPolicy: { control: { mode: "full_control" } } } } };
    }
    return { status: 201, body: { occurrenceId: "workflow_1", status: "pending", authority: "human" } };
  });
  deps.orchestrator = true;
  deps.controlPlaneProtocolVersion = RUNNER_CAPABILITY_MIN_PROTOCOL.oneActionApprovals;
  const ask = { requestId: "kept-1", resourceKey: "risk-consent", question: "May the campaign merge #7 with the acknowledged risk?",
    options: [{ optionId: "merge", label: "Merge With the Acknowledged Risk" }],
    recommendedOptionId: "merge", material: "PR https://github.com/team/repo/pull/7 at head abc." };
  const asked = await callTool(deps, "request_owner_decision", ask);
  assert.equal(asked.isError, undefined, resultText(asked));
  assert.equal(calls.at(-1)?.url, `${CP_URL}/api/sessions/${SELF_ID}/owner-decisions`);
  assert.deepEqual(calls.at(-1)?.body, ask);
  const ruleDelegation = { rule: { source: "~/.claude/CLAUDE.md", quote: "Ask before merging." }, categories: ["pr_merge"] };
  // The server sets a personal-rule approval's own Delegate / Keep pair, so its options pass through
  // unchecked, and an older control plane still takes it.
  deps.controlPlaneProtocolVersion = RUNNER_CAPABILITY_MIN_PROTOCOL.oneActionApprovals - 1;
  const delegated = await callTool(deps, "request_owner_decision", { ...ask, options: [], ruleDelegation });
  assert.equal(delegated.isError, undefined, resultText(delegated));
  assert.deepEqual(calls.at(-1)?.body, { ...ask, options: [], ruleDelegation });
  // A one-action approval needs a v439 control plane, which an older one would refuse as too few options.
  const before = calls.filter((c) => c.url.endsWith("/owner-decisions")).length;
  const oldOneAction = await callTool(deps, "request_owner_decision", ask);
  assert.equal(oldOneAction.isError, true);
  assert.match(resultText(oldOneAction), /"requiredControlPlaneProtocolVersion":439/u);
  assert.match(resultText(oldOneAction), /kind \\"question\\"/u, "it names the question form");
  // A choice between options is a question: an older control plane would show it as an approval
  // card, so the runner refuses it before sending (v439).
  const choices = [
    [[{ optionId: "lease", label: "Short-Lived Lease" }, { optionId: "broker", label: "Broker Process" }], undefined],
    [[{ optionId: "lease", label: "Short-Lived Lease" }, { optionId: "broker", label: "Broker Process" }], "approval"],
    [[], "approval"],
  ] as const;
  for (const [options, kind] of choices) {
    const choice = await callTool(deps, "request_owner_decision", { ...ask, options, recommendedOptionId: undefined, ...(kind ? { kind } : {}) });
    assert.equal(choice.isError, true, `${options.length} options as ${kind ?? "the default"} kind`);
    assert.match(resultText(choice), /an approval names exactly one action/u);
  }
  assert.equal(calls.filter((c) => c.url.endsWith("/owner-decisions")).length, before, "no choice reaches an older control plane");
  // A v439 control plane decides, since only it knows an exact retry of a request it already stored.
  deps.controlPlaneProtocolVersion = RUNNER_CAPABILITY_MIN_PROTOCOL.oneActionApprovals;
  const retry = await callTool(deps, "request_owner_decision", { ...ask, options: choices[0][0], recommendedOptionId: undefined });
  assert.equal(retry.isError, undefined, resultText(retry));
  assert.deepEqual((calls.at(-1)?.body as { options?: unknown }).options, choices[0][0], "the control plane receives it unchanged");
  const handed = await callTool(deps, "hand_workflow_decision_to_owner", { occurrenceId: "workflow_2", reason: "The owner kept it.", sessionId: "child" });
  assert.equal(handed.isError, undefined, resultText(handed));
  assert.equal(calls.at(-1)?.url, `${CP_URL}/api/sessions/${SELF_ID}/workflow-decisions/workflow_2/hand-to-owner`);
  assert.deepEqual(calls.at(-1)?.body, { reason: "The owner kept it.", sessionId: "child" });
  const count = calls.length;
  for (const args of [{ occurrenceId: "workflow_2" }, { occurrenceId: "workflow_2", reason: " " }, { reason: "Kept." },
    { occurrenceId: "workflow_2", reason: "Kept.", sessionId: "" }]) {
    assert.equal((await callTool(deps, "hand_workflow_decision_to_owner", args)).isError, true, JSON.stringify(args));
  }
  assert.equal((await callTool(deps, "request_owner_decision", { ...ask, sessionId: "child" })).isError, true);
  deps.controlPlaneProtocolVersion = RUNNER_CAPABILITY_MIN_PROTOCOL.ownerDecisions - 1;
  const old = await callTool(deps, "request_owner_decision", ask);
  assert.equal(old.isError, true);
  assert.match(resultText(old), /"requiredControlPlaneProtocolVersion":281/u);
  assert.equal((await callTool(deps, "hand_workflow_decision_to_owner", { occurrenceId: "workflow_2", reason: "Kept." })).isError, true);
  deps.controlPlaneProtocolVersion = RUNNER_CAPABILITY_MIN_PROTOCOL.ownerDecisions;
  deps.orchestrator = false;
  const standaloneOld = await callTool(deps, "request_owner_decision", ask);
  assert.equal(standaloneOld.isError, true, "standalone sessions require v412 control plane");
  assert.match(resultText(standaloneOld), /"requiredControlPlaneProtocolVersion":412/u);
  assert.equal((await callTool(deps, "hand_workflow_decision_to_owner", { occurrenceId: "workflow_2", reason: "Kept." })).isError, true);
  assert.equal(calls.length, count, "nothing reaches the control plane");
  deps.controlPlaneProtocolVersion = PROTOCOL_VERSION;
  const standaloneAsked = await callTool(deps, "request_owner_decision", ask);
  assert.equal(standaloneAsked.isError, undefined, resultText(standaloneAsked));
  assert.equal(calls.at(-1)?.url, `${CP_URL}/api/sessions/${SELF_ID}/owner-decisions`);
  assert.equal((await callTool(deps, "hand_workflow_decision_to_owner", { occurrenceId: "workflow_2", reason: "Kept." })).isError, true,
    "hand_workflow_decision_to_owner stays Orchestrator-only");
});

test("an Owner Question posts its kind with 0 to 12 suggestions and needs a v303 control plane (#4270)", async () => {
  const { deps, calls } = makeDeps((call) => {
    if (call.url.endsWith(`/api/sessions/${SELF_ID}`)) {
      return { status: 200, body: { session: { id: SELF_ID, orchestratorPolicy: { control: { mode: "full_control" } } } } };
    }
    return { status: 201, body: { occurrenceId: "workflow_1", status: "pending", authority: "human" } };
  });
  deps.orchestrator = true;
  deps.controlPlaneProtocolVersion = RUNNER_CAPABILITY_MIN_PROTOCOL.ownerQuestions;
  const ask = { requestId: "q-1", resourceKey: "naming", kind: "question", question: "What should the bridge be called?",
    options: [], material: "See [the note](https://example.com/note)." };
  const asked = await callTool(deps, "request_owner_decision", ask);
  assert.equal(asked.isError, undefined, resultText(asked));
  assert.equal(calls.at(-1)?.url, `${CP_URL}/api/sessions/${SELF_ID}/owner-decisions`);
  assert.deepEqual(calls.at(-1)?.body, ask);
  const count = calls.length;
  // An approval still offers an exact choice, and an unknown kind is refused before sending.
  assert.equal((await callTool(deps, "request_owner_decision", { ...ask, kind: "approval" })).isError, true);
  assert.equal((await callTool(deps, "request_owner_decision", { ...ask, kind: undefined })).isError, true);
  assert.equal((await callTool(deps, "request_owner_decision", { ...ask, kind: "other" })).isError, true);
  // An older control plane would ask it as an approval, so nothing is sent.
  deps.controlPlaneProtocolVersion = RUNNER_CAPABILITY_MIN_PROTOCOL.ownerQuestions - 1;
  const old = await callTool(deps, "request_owner_decision", { ...ask, options: [{ optionId: "a", label: "A" }, { optionId: "b", label: "B" }] });
  assert.equal(old.isError, true);
  assert.match(resultText(old), /"requiredControlPlaneProtocolVersion":303/u);
  assert.equal(calls.length, count, "nothing reaches the control plane");

  // A Custom root against a v411 control plane gets v412 upgrade guidance before posting (#4894).
  const custom = makeDeps((call) => {
    if (call.url.endsWith(`/api/sessions/${SELF_ID}`)) {
      return { status: 200, body: { session: { id: SELF_ID, orchestratorPolicy: { control: { mode: "custom" } } } } };
    }
    return { status: 201, body: { occurrenceId: "workflow_1", status: "pending", authority: "human" } };
  });
  custom.deps.orchestrator = true;
  custom.deps.controlPlaneProtocolVersion = RUNNER_CAPABILITY_MIN_PROTOCOL.standaloneOwnerDecisions - 1;
  const customOld = await callTool(custom.deps, "request_owner_decision", ask);
  assert.equal(customOld.isError, true);
  assert.match(resultText(customOld), /"requiredControlPlaneProtocolVersion":412/u);
  assert.equal(custom.calls.some((c) => c.url.endsWith("/owner-decisions")), false, "Custom root never posts to v411 owner-decisions");

  // Unreadable or failing session probe on v411 fails closed before posting to /owner-decisions (#4894).
  for (const probeResponse of [
    { status: 503, body: { error: "temporarily unavailable" } },
    { status: 200, body: {} },
  ]) {
    const failedProbe = makeDeps((call) => {
      if (call.url.endsWith(`/api/sessions/${SELF_ID}`)) return probeResponse;
      return { status: 201, body: { occurrenceId: "workflow_1", status: "pending", authority: "human" } };
    });
    failedProbe.deps.orchestrator = true;
    failedProbe.deps.controlPlaneProtocolVersion = RUNNER_CAPABILITY_MIN_PROTOCOL.standaloneOwnerDecisions - 1;
    const refused = await callTool(failedProbe.deps, "request_owner_decision", ask);
    assert.equal(refused.isError, true);
    assert.match(resultText(refused), /"requiredControlPlaneProtocolVersion":412/u);
    assert.equal(failedProbe.calls.some((c) => c.url.endsWith("/owner-decisions")), false, "failed mode probe never posts to v411 owner-decisions");
  }
});

test("typed workflow decision tools preserve exact request, resolution, and consume snapshots", async () => {
  const { deps, calls } = makeDeps(() => ({ status: 200, body: { occurrenceId: "workflow_1", status: "pending" } }));
  deps.controlPlaneProtocolVersion = PROTOCOL_VERSION;
  const snapshot = {
    category: "pr_merge",
    repository: "picoduck/wollipog",
    pullRequest: 42,
    headSha: "a".repeat(40),
    reviewResult: "merge",
    requiredChecks: { headSha: "a".repeat(40), status: "passed", checkedAt: 1,
      checks: [{ name: "Required", state: "passed" }] },
  };
  assert.equal((await callTool(deps, "request_workflow_decision", {
    requestId: "merge-42", resourceKey: "picoduck/wollipog#42", resourceSnapshot: snapshot,
  })).isError, undefined);
  assert.deepEqual(calls.at(-1)?.body, {
    requestId: "merge-42", resourceKey: "picoduck/wollipog#42", resourceSnapshot: snapshot,
  });
  assert.equal(calls.at(-1)?.url, `${CP_URL}/api/sessions/${SELF_ID}/workflow-decisions`);

  await callTool(deps, "get_workflow_decision", { occurrenceId: "workflow_1" });
  assert.equal(calls.at(-1)?.method, "GET");
  assert.equal(calls.at(-1)?.url, `${CP_URL}/api/sessions/${SELF_ID}/workflow-decisions/workflow_1`);

  const action = {
    kind: "pr_merge_enqueue",
    command: `gh pr merge https://github.com/picoduck/wollipog/pull/42 --squash --match-head-commit ${snapshot.headSha}`,
  };
  await callTool(deps, "consume_workflow_decision", {
    occurrenceId: "workflow_1", resourceSnapshot: snapshot, action,
  });
  assert.deepEqual(calls.at(-1)?.body, { resourceSnapshot: snapshot, action });
  assert.equal(calls.at(-1)?.url, `${CP_URL}/api/sessions/${SELF_ID}/workflow-decisions/workflow_1/consume`);

  await callTool(deps, "reconcile_workflow_decision", {
    occurrenceId: "workflow_1", resourceSnapshot: snapshot,
  });
  assert.deepEqual(calls.at(-1)?.body, { resourceSnapshot: snapshot });
  assert.equal(calls.at(-1)?.url, `${CP_URL}/api/sessions/${SELF_ID}/workflow-decisions/workflow_1/reconcile`);
  const beforeExternal = calls.length;
  deps.controlPlaneProtocolVersion = RUNNER_CAPABILITY_MIN_PROTOCOL.workflowDecisionExternalMergeReconciliation - 1;
  const unsupportedExternal = await callTool(deps, "reconcile_workflow_decision", {
    occurrenceId: "workflow_1", resourceSnapshot: snapshot, externalMerge: true,
  });
  assert.equal(unsupportedExternal.isError, true);
  assert.equal(calls.length, beforeExternal, "an older control plane never receives an external settlement");
  deps.controlPlaneProtocolVersion = PROTOCOL_VERSION;
  await callTool(deps, "reconcile_workflow_decision", {
    occurrenceId: "workflow_1", resourceSnapshot: snapshot, externalMerge: true,
  });
  assert.deepEqual(calls.at(-1)?.body, { resourceSnapshot: snapshot, externalMerge: true });

  // #4067: Wollipog performs the approved action; the tool sends only the occurrence and its digest.
  const before = calls.length;
  assert.equal((await callTool(deps, "execute_workflow_decision", { occurrenceId: "workflow_1", resourceDigest: "short" })).isError, true);
  assert.equal(calls.length, before, "a malformed digest sends nothing");
  await callTool(deps, "execute_workflow_decision", { occurrenceId: "workflow_1", resourceDigest: "d".repeat(64) });
  assert.deepEqual(calls.at(-1)?.body, { resourceDigest: "d".repeat(64) });
  assert.equal(calls.at(-1)?.method, "POST");
  assert.equal(calls.at(-1)?.url, `${CP_URL}/api/sessions/${SELF_ID}/workflow-decisions/workflow_1/execute`);

  deps.orchestrator = true;
  const resolution = await callTool(deps, "resolve_descendant_workflow_decision", {
    sessionId: "child", occurrenceId: "workflow_1", outcome: "approve",
    evidenceReviewed: ["desktop"], rationale: "Inspected the exact evidence.",
  });
  assert.equal(resultJson(resolution).decision.occurrenceId, "workflow_1");
  assert.deepEqual(calls.at(-1)?.body, {
    sessionId: "child", occurrenceId: "workflow_1",
    resolution: { action: "resolve_workflow_decision", outcome: "approve",
      evidenceReviewed: ["desktop"], rationale: "Inspected the exact evidence." },
  });
  assert.equal(calls.at(-1)?.url, `${CP_URL}/api/sessions/${SELF_ID}/descendant-requests/resolve`);
});

test("descendant resolution reports only the server's wake-up outcome (#1736)", async () => {
  for (const status of ["queued", "delivered", "refused", "uncertain", undefined]) {
    const resumeDelivery = status && { status, reason: "Runner response" };
    const { deps } = makeDeps(() => ({ status: 200, body: { id: "child", status: "running", resumeDelivery } }));
    deps.orchestrator = true;
    const result = resultJson(await callTool(deps, "resolve_descendant_workflow_decision", {
      sessionId: "child", occurrenceId: "workflow_1", outcome: "deny",
    }));
    assert.deepEqual(result.decision.resumeDelivery, resumeDelivery);
    assert.equal(result.session.resumeDelivery, undefined);
  }
});

test("descendant merge resolution returns the server action before consumption (#4242)", async () => {
  const approvedAction = { kind: "pr_merge_enqueue", command:
    `glab api --method POST projects/group%2Fsubgroup%2Fproject/merge_trains/merge_requests/7 --hostname gitlab.example.com -f sha=${"c".repeat(40)} -F squash=false` };
  const { deps, calls } = makeDeps(() => ({ status: 200, body: { id: "child", approvedAction } }));
  deps.orchestrator = true;
  const result = resultJson(await callTool(deps, "resolve_descendant_workflow_decision", {
    sessionId: "child", occurrenceId: "workflow_1", outcome: "approve",
  }));
  assert.deepEqual(result.decision.approvedAction, approvedAction);
  assert.equal(result.session.approvedAction, undefined, "action metadata belongs to the decision, not the compact session");
  assert.equal(calls.length, 1, "the resolution response suffices; no inferred or separately reconstructed command");
});

test("descendant decision resolution waits past the control plane's carry-over commit deadline (#5162)", async () => {
  // Applying a carry-over reads its issue through the forge first and commits within 25 seconds of
  // that read or applies nothing; the tool must not give up before then and report a failure.
  const { deps } = makeDeps(() => ({ status: 200, body: { id: "root" } }));
  deps.orchestrator = true;
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  const deadlines: number[] = [];
  AbortSignal.timeout = (ms: number) => { deadlines.push(ms); return timeout(ms); };
  try {
    const result = await callTool(deps, "resolve_descendant_workflow_decision", { sessionId: "root", occurrenceId: "workflow_1", outcome: "approve" });
    assert.equal(result.isError, undefined);
  } finally {
    AbortSignal.timeout = timeout;
  }
  assert.equal(deadlines.length, 1);
  assert.ok(deadlines[0]! >= 75_000, `the request deadline is ${deadlines[0]} ms`);
});

test("descendant decision resolution and child verification return a compact child, not its full session view", async () => {
  // The control plane answers both routes with the child's full SessionView; a realistic one
  // carries a large slash-command catalog and job history that overflowed tool results (#3080).
  const fullChild = {
    id: "s_child", title: "Child", status: "running", runnerId: "r1", archiveStatus: "stop_pending",
    worktreePath: "/w/child", worktrees: [{ id: "wt1", path: "/w/child", branch: "agent/child" }],
    archiveOperation: { operationId: "stop_1", status: "stop_pending" },
    agentCapabilities: { slashCommands: Array.from({ length: 200 }, (_, i) => ({ name: `cmd-${i}`, description: "x".repeat(200) })) },
    backgroundJobs: Array.from({ length: 100 }, (_, i) => ({ id: `job-${i}`, terminalStatus: "completed", output: "y".repeat(200) })),
    pendingPrompts: [{ text: "z".repeat(5000) }],
  };
  const campaign = { status: "active", policyRevision: 1 };
  const { deps } = makeDeps((call) => call.url.endsWith("/verify-child")
    ? { status: 202, body: { campaign, child: fullChild, workItem: { revision: 2 } } }
    : { status: 200, body: fullChild });
  deps.orchestrator = true;

  const resolution = await callTool(deps, "resolve_descendant_workflow_decision", {
    sessionId: "s_child", occurrenceId: "workflow_7", outcome: "deny",
  });
  assert.ok(resolution.content[0].text.length < 4_000);
  const resolved = resultJson(resolution);
  assert.deepEqual(resolved.decision, { sessionId: "s_child", occurrenceId: "workflow_7", outcome: "deny" });
  assert.equal(resolved.session.status, "running");
  assert.equal(resolved.session.agentCapabilities, undefined);
  assert.equal(resolved.session.backgroundJobs, undefined);
  assert.equal(resolved.session.pendingPrompts, undefined);

  const verification = await callTool(deps, "verify_campaign_child", {
    childSessionId: "s_child", reportEventSeq: 3, followUpsAccounted: true,
  });
  assert.ok(verification.content[0].text.length < 4_000);
  const verified = resultJson(verification);
  assert.deepEqual(verified.campaign, campaign);
  assert.deepEqual(verified.workItem, { revision: 2 });
  assert.equal(verified.child.archiveStatus, "stop_pending");
  assert.deepEqual(verified.child.archiveOperation, fullChild.archiveOperation);
  assert.deepEqual(verified.child.worktrees, fullChild.worktrees);
  assert.equal(verified.child.agentCapabilities, undefined);
  assert.equal(verified.child.backgroundJobs, undefined);
});

test("historical evidence requests refuse old peers and retry only the unchanged pending read", async () => {
  const args = { target: { kind: "session", sessionId: "source" }, access: { requestId: "verify", purpose: "Audit" } };
  const name = "read_historical_ui_evidence";
  let pending = true;
  const { deps, calls } = makeDeps(() => pending ? { status: 202, body: { kind: "pending" } }
    : { status: 200, body: { kind: "summary", revisions: [] } });
  deps.controlPlaneProtocolVersion = RUNNER_CAPABILITY_MIN_PROTOCOL.historicalEvidenceAccess - 1;
  assert.equal((await callTool(deps, name, args)).isError, true);
  deps.controlPlaneProtocolVersion = PROTOCOL_VERSION;
  for (const access of [null, { requestId: "id" }, { ...args.access, purpose: " " }, { ...args.access, owner: "me" }]) {
    assert.equal((await callTool(deps, name, { ...args, access })).isError, true);
  }
  assert.equal(calls.length, 0);
  let now = 0;
  deps.now = () => now;
  deps.sleep = async () => { now += 23_000; };
  assert.equal(resultJson(await callTool(deps, name, args)).kind, "pending");
  pending = false;
  assert.equal(resultJson(await callTool(deps, name, args)).kind, "summary");
  assert.equal(calls.length, 4);
  for (const call of calls) assert.deepEqual(call.body, args);
});

test("historical evidence binds the caller, checks peers and only releases a selected digest-verified screenshot", async () => {
  const name = "read_historical_ui_evidence";
  const target = { kind: "issue", repository: "test/project", number: 5199 };
  const bytes = Buffer.from("synthetic");
  const image = { occurrenceId: "round-two", evidenceId: "desktop", artifactId: "art",
    sha256: createHash("sha256").update(bytes).digest("hex") };
  let response: unknown = { kind: "summary", revisions: [], freshInspection: "not_performed", linkage: "missing_record" };
  const { deps, calls } = makeDeps(() => ({ status: 200, body: response }));
  deps.controlPlaneProtocolVersion = RUNNER_CAPABILITY_MIN_PROTOCOL.historicalEvidence - 1;
  assert.equal((await callTool(deps, name, { target })).isError, true);
  deps.controlPlaneProtocolVersion = PROTOCOL_VERSION;
  for (const args of [{ target, sessionId: "other" }, { target, provider: "untrusted" }, { target, image: {} },
    { target: { ...target, sessionId: "other" } }, { target, image: { ...image, sha256: "short" } }]) {
    assert.equal((await callTool(deps, name, args)).isError, true);
  }
  assert.equal(calls.length, 0);
  const summary = await callTool(deps, name, { target });
  assert.deepEqual(resultJson(summary), response);
  assert.equal(summary.content.length, 1);
  assert.equal(calls[0]!.url, `${CP_URL}/api/sessions/${SELF_ID}/historical-evidence/verify`);
  assert.deepEqual(calls[0]!.body, { target });
  deps.orchestrator = true;
  const delivery = { kind: "image", image, mimeType: "image/png", data: bytes.toString("base64"), sizeBytes: bytes.length };
  response = delivery;
  assert.equal((await callTool(deps, name, { target })).isError, true, "summary never accepts image responses");
  const selected = await callTool(deps, name, { target, image });
  assert.equal(calls.at(-1)!.url, `${CP_URL}/api/sessions/${SELF_ID}/historical-evidence/image`);
  assert.deepEqual(selected.content[1], { type: "image", data: delivery.data, mimeType: "image/png" });
  assert.equal(resultJson(selected).data, undefined);
  for (response of [{ ...delivery, data: "bad" }, { ...delivery, image: { ...image, occurrenceId: "other" } }]) {
    assert.equal((await callTool(deps, name, { target, image })).isError, true);
  }
});

test("review_descendant_ui_evidence returns the verified image and refuses bytes that miss the bound digest", async () => {
  const bytes = Buffer.from("exact evidence bytes");
  const receipt = {
    receiptId: "uireceipt_1", occurrenceId: "workflow_1", reviewerSessionId: SELF_ID, childSessionId: "child",
    policyRevision: 3, evidenceId: "desktop", artifactId: "art_1",
    sha256: createHash("sha256").update(bytes).digest("hex"), deliveredAt: 10,
  };
  let data = bytes.toString("base64");
  let acknowledgeStatus = 200;
  const { deps, calls } = makeDeps((call) => call.url.endsWith("/acknowledge")
    ? { status: acknowledgeStatus, body: acknowledgeStatus === 200 ? { acknowledged: true } : { error: "replaced" } }
    : { status: 200, body: { receipt, mimeType: "image/png", sizeBytes: bytes.byteLength, data } });
  assert.equal((await callTool(deps, "review_descendant_ui_evidence",
    { sessionId: "child", occurrenceId: "workflow_1", evidenceId: "desktop" })).isError, true,
  "only an Orchestrator can read descendant evidence");
  assert.equal(calls.length, 0);

  deps.orchestrator = true;
  const reviewed = await callTool(deps, "review_descendant_ui_evidence",
    { sessionId: "child", occurrenceId: "workflow_1", evidenceId: "desktop" });
  assert.equal(calls.at(-2)?.url, `${CP_URL}/api/sessions/${SELF_ID}/descendant-requests/review-ui-evidence`);
  assert.deepEqual(calls.at(-2)?.body, { sessionId: "child", occurrenceId: "workflow_1", evidenceId: "desktop" });
  assert.equal(calls.at(-1)?.url, `${CP_URL}/api/sessions/${SELF_ID}/descendant-requests/review-ui-evidence/acknowledge`);
  assert.deepEqual(calls.at(-1)?.body, { receiptId: "uireceipt_1", sha256: receipt.sha256 },
    "the verified handoff is acknowledged before the image is shown");
  assert.deepEqual(resultJson(reviewed), { receipt, mimeType: "image/png", sizeBytes: bytes.byteLength },
    "the text block carries identity and digest, never the bytes");
  assert.deepEqual(reviewed.content[1], { type: "image", data, mimeType: "image/png" });

  acknowledgeStatus = 409;
  const unrecorded = await callTool(deps, "review_descendant_ui_evidence",
    { sessionId: "child", occurrenceId: "workflow_1", evidenceId: "desktop" });
  assert.equal(unrecorded.isError, true);
  assert.equal(unrecorded.content.length, 1, "an image is never shown without a usable receipt");

  acknowledgeStatus = 200;
  data = Buffer.from("substituted bytes").toString("base64");
  const before = calls.length;
  const substituted = await callTool(deps, "review_descendant_ui_evidence",
    { sessionId: "child", occurrenceId: "workflow_1", evidenceId: "desktop" });
  assert.equal(substituted.isError, true);
  assert.equal(substituted.content.length, 1, "mismatched bytes are never shown to the model");
  assert.equal(calls.length, before + 1, "refused bytes are never acknowledged");
});

test("a delegated image reviewer has exactly its two review tools, and nobody else has them (#4074)", async () => {
  const reviewer = makeDeps();
  reviewer.deps.uiEvidenceReviewer = true;
  const listed = await dispatch({ jsonrpc: "2.0", id: 1, method: "tools/list" }, reviewer.deps);
  assert.deepEqual((listed!.result as { tools: { name: string }[] }).tools.map((tool) => tool.name).sort(),
    ["review_evidence_image", "submit_evidence_verdict"]);
  for (const name of ["create_session", "get_session", "request_workflow_decision", "review_descendant_ui_evidence",
    "attach_session_artifact", "prompt_session"]) {
    assert.equal((await callTool(reviewer.deps, name, {})).isError, true, name);
    assert.equal((await executeManagerTool(name, {}, reviewer.deps)).isError, true, name);
  }
  assert.equal(reviewer.calls.length, 0);
  for (const orchestrator of [false, true]) {
    const other = makeDeps();
    other.deps.orchestrator = orchestrator;
    const names = ((await dispatch({ jsonrpc: "2.0", id: 1, method: "tools/list" }, other.deps))!.result as { tools: { name: string }[] })
      .tools.map((tool) => tool.name);
    assert.equal(names.includes("review_evidence_image"), false);
    assert.equal(names.includes("submit_evidence_verdict"), false);
    assert.equal(names.includes("prepare_descendant_ui_evidence_review"), orchestrator);
    assert.equal(names.includes("get_descendant_ui_evidence_review"), orchestrator);
    assert.equal((await callTool(other.deps, "review_evidence_image", { evidenceId: "light" })).isError, true);
    assert.equal(other.calls.length, 0);
  }
});

test("the reviewer's image tool hands over only digest-verified, acknowledged bytes (#4074)", async () => {
  const bytes = Buffer.from("reviewer evidence bytes");
  const receipt = {
    receiptId: "uireceipt_r", occurrenceId: "workflow_1", reviewerSessionId: SELF_ID, childSessionId: "child",
    policyRevision: 3, evidenceId: "light", artifactId: "art_1",
    sha256: createHash("sha256").update(bytes).digest("hex"), deliveredAt: 10,
  };
  let data = bytes.toString("base64");
  let acknowledgeStatus = 200;
  const { deps, calls } = makeDeps((call) => call.url.endsWith("/acknowledge")
    ? { status: acknowledgeStatus, body: acknowledgeStatus === 200 ? { acknowledged: true } : { error: "replaced" } }
    : call.url.endsWith("/verdict") ? { status: 200, body: { verdictId: "uiimgverdict_1" } }
      : { status: 200, body: { receipt, mimeType: "image/png", sizeBytes: bytes.byteLength, data } });
  deps.uiEvidenceReviewer = true;
  const shown = await callTool(deps, "review_evidence_image", { evidenceId: "light" });
  assert.equal(calls.at(-2)?.url, `${CP_URL}/api/sessions/${SELF_ID}/delegated-image-review/image`);
  assert.deepEqual(calls.at(-2)?.body, { evidenceId: "light" });
  assert.equal(calls.at(-1)?.url, `${CP_URL}/api/sessions/${SELF_ID}/delegated-image-review/acknowledge`);
  assert.deepEqual(calls.at(-1)?.body, { receiptId: "uireceipt_r", sha256: receipt.sha256 });
  assert.deepEqual(shown.content[1], { type: "image", data, mimeType: "image/png" });
  assert.deepEqual(resultJson(shown), { evidenceId: "light", mimeType: "image/png", sizeBytes: bytes.byteLength });

  acknowledgeStatus = 409;
  const unrecorded = await callTool(deps, "review_evidence_image", { evidenceId: "light" });
  assert.equal(unrecorded.isError, true);
  assert.equal(unrecorded.content.length, 1, "no image without a usable receipt");
  acknowledgeStatus = 200;
  data = Buffer.from("substituted").toString("base64");
  const before = calls.length;
  const substituted = await callTool(deps, "review_evidence_image", { evidenceId: "light" });
  assert.equal(substituted.isError, true);
  assert.equal(calls.length, before + 1, "mismatched bytes are never acknowledged");

  const items = [{ evidenceId: "light", outcome: "pass", defects: [] }];
  const submitted = await callTool(deps, "submit_evidence_verdict", { recommendation: "approve", summary: "Fine.", items });
  assert.deepEqual(resultJson(submitted), { accepted: true, verdictId: "uiimgverdict_1" });
  assert.equal(calls.at(-1)?.url, `${CP_URL}/api/sessions/${SELF_ID}/delegated-image-review/verdict`);
  assert.deepEqual(calls.at(-1)?.body, { report: { recommendation: "approve", summary: "Fine.", items } });
});

test("delegated image review tools send nothing to an older control plane (#4074)", async () => {
  const { deps, calls } = makeDeps(() => ({ status: 200, body: { reviewId: "uiimgreview_1" } }));
  deps.orchestrator = true;
  deps.controlPlaneProtocolVersion = RUNNER_CAPABILITY_MIN_PROTOCOL.delegatedImageEvidenceReview - 1;
  const reference = { reviewId: "uiimgreview_1", verdictId: "uiimgverdict_1", reviewerSessionId: "reviewer" };
  for (const [name, args] of [
    ["prepare_descendant_ui_evidence_review", { sessionId: "child", occurrenceId: "occ", brief: "Claims." }],
    ["get_descendant_ui_evidence_review", { reviewId: "uiimgreview_1" }],
    ["resolve_descendant_workflow_decision", { sessionId: "child", occurrenceId: "occ", outcome: "approve",
      evidenceReviewed: ["light"], delegatedImageReview: reference }],
  ] as const) {
    const refused = await callTool(deps, name, args);
    assert.equal(refused.isError, true, name);
    assert.equal(resultJson(refused).requiredControlPlaneProtocolVersion, RUNNER_CAPABILITY_MIN_PROTOCOL.delegatedImageEvidenceReview);
    assert.match(resultJson(refused).error, /review_descendant_ui_evidence/u);
  }
  assert.equal(calls.length, 0);
  assert.equal((await callTool(deps, "resolve_descendant_workflow_decision", { sessionId: "child", occurrenceId: "occ",
    outcome: "deny", delegatedImageReview: reference })).isError, true, "a denial never carries reviewer provenance");

  deps.controlPlaneProtocolVersion = RUNNER_CAPABILITY_MIN_PROTOCOL.delegatedImageEvidenceReview;
  const prepared = await callTool(deps, "prepare_descendant_ui_evidence_review", { sessionId: "child", occurrenceId: "occ", brief: "Claims." });
  assert.equal(prepared.isError, undefined);
  assert.equal(calls.at(-1)?.url, `${CP_URL}/api/sessions/${SELF_ID}/descendant-requests/delegated-image-review`);
  assert.deepEqual(calls.at(-1)?.body, { sessionId: "child", occurrenceId: "occ", brief: "Claims." });
  await callTool(deps, "resolve_descendant_workflow_decision", { sessionId: "child", occurrenceId: "occ", outcome: "approve",
    evidenceReviewed: ["light"], delegatedImageReview: reference });
  assert.deepEqual((calls.at(-1)?.body as { resolution: unknown }).resolution, {
    action: "resolve_workflow_decision", outcome: "approve", evidenceReviewed: ["light"], delegatedImageReview: reference,
  });
});

test("ordered video-frame deliveries retain one image and exact source-manifest metadata per call", async () => {
  const sourceSha256 = "a".repeat(64);
  const manifestSha256 = "b".repeat(64);
  const frames = [Buffer.from("frame zero"), Buffer.from("frame one")];
  const { deps, calls } = makeDeps((call) => {
    if (call.url.endsWith("/acknowledge")) return { status: 200, body: { acknowledged: true } };
    const index = call.body && typeof call.body === "object" &&
      (call.body as { evidenceId?: string }).evidenceId === "frame-1" ? 1 : 0;
    const bytes = frames[index]!;
    return { status: 200, body: { receipt: {
      receiptId: `uireceipt_${index}`, occurrenceId: "workflow_video", reviewerSessionId: SELF_ID,
      childSessionId: "child", policyRevision: 4, evidenceId: `frame-${index}`,
      artifactId: `art_frame_${index}`, sha256: createHash("sha256").update(bytes).digest("hex"),
      deliveredAt: 10 + index, deliveryOrder: index + 1,
      videoFrame: { sourceArtifactId: "art_source", sourceSha256, manifestSha256,
        index, ptsMs: index * 250 },
    }, mimeType: "image/png", sizeBytes: bytes.length, data: bytes.toString("base64") } };
  });
  deps.orchestrator = true;
  for (let index = 0; index < frames.length; index++) {
    const result = await callTool(deps, "review_descendant_ui_evidence",
      { sessionId: "child", occurrenceId: "workflow_video", evidenceId: `frame-${index}` });
    assert.equal(result.isError, undefined);
    assert.equal(result.content.length, 2, "each call delivers exactly one text block and one image");
    assert.equal(result.content[1].data, frames[index]!.toString("base64"));
    assert.equal(resultJson(result).receipt.deliveryOrder, index + 1);
    assert.deepEqual(resultJson(result).receipt.videoFrame,
      { sourceArtifactId: "art_source", sourceSha256, manifestSha256, index, ptsMs: index * 250 });
  }
  assert.equal(calls.length, 4, "each image is independently fetched and acknowledged");
});

test("PR merge action admission fails closed against mixed-version control planes", async () => {
  const { deps, calls } = makeDeps();
  deps.controlPlaneProtocolVersion = RUNNER_CAPABILITY_MIN_PROTOCOL.workflowDecisionActionAdmission - 1;
  const result = await callTool(deps, "consume_workflow_decision", {
    occurrenceId: "workflow_old",
    resourceSnapshot: {
      category: "pr_merge", repository: "picoduck/wollipog", pullRequest: 42,
      headSha: "a".repeat(40), reviewResult: "merge",
      requiredChecks: { headSha: "a".repeat(40), status: "passed", checkedAt: 1,
        checks: [{ name: "Required", state: "passed" }] },
    },
    action: {
      kind: "pr_merge_enqueue",
      command: `gh pr merge https://github.com/picoduck/wollipog/pull/42 --squash --match-head-commit ${"a".repeat(40)}`,
    },
  });
  assert.equal(result.isError, true);
  assert.equal(resultJson(result).requiredControlPlaneProtocolVersion, RUNNER_CAPABILITY_MIN_PROTOCOL.workflowDecisionActionAdmission);
  assert.equal(calls.length, 0, "an old peer never receives an action-bearing consume request");
});

test("a merge request or consume outlasts the control plane's forge preflight; other decisions keep their timeout (#3602, #3713)", async () => {
  const { deps } = makeDeps();
  deps.controlPlaneProtocolVersion = PROTOCOL_VERSION;
  deps.requestTimeoutMs = 50;
  // The control plane answers after 120 ms, as a slow preflight would.
  deps.fetch = async (_url, init) => {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, 120);
      init?.signal?.addEventListener("abort", () => { clearTimeout(timer); reject(new Error("The operation was aborted due to timeout")); });
    });
    return { ok: true, status: 200, text: async () => JSON.stringify({ status: "approved" }) };
  };
  const snapshot = {
    category: "pr_merge", repository: "picoduck/wollipog", pullRequest: 42, headSha: "a".repeat(40), reviewResult: "merge",
    requiredChecks: { headSha: "a".repeat(40), status: "passed", checkedAt: 1, checks: [{ name: "Required", state: "passed" }] },
  };
  const question = { category: "implementation_question", question: "May I rotate the key?", options: [{ optionId: "rotate", label: "Rotate the Key" }] };
  const ordinary = await callTool(deps, "consume_workflow_decision", { occurrenceId: "workflow_question", resourceSnapshot: question });
  assert.equal(ordinary.isError, true, "an ordinary consume keeps its own timeout");
  const ordinaryRequest = await callTool(deps, "request_workflow_decision", { requestId: "q", resourceKey: "q", resourceSnapshot: question });
  assert.equal(ordinaryRequest.isError, true, "an ordinary request keeps its own timeout");
  const github = await callTool(deps, "consume_workflow_decision", { occurrenceId: "workflow_github",
    resourceSnapshot: { ...snapshot, intendedClosures: ["#3713"] }, action: { kind: "pr_merge_enqueue", command: "gh pr merge" } });
  assert.equal(github.isError, undefined, "a GitHub merge consume waits for the closing-reference read");
  const githubRequest = await callTool(deps, "request_workflow_decision", { requestId: "m", resourceKey: "m", resourceSnapshot: snapshot });
  assert.equal(githubRequest.isError, undefined, "a GitHub merge request waits for the closing-reference read");
  const gitlab = await callTool(deps, "consume_workflow_decision", { occurrenceId: "workflow_gitlab",
    resourceSnapshot: { ...snapshot, repository: "gitlab.example.com/group/project", mergeMethod: "merge_train", squash: false,
      removeSourceBranch: false },
    action: { kind: "pr_merge_enqueue", command: "glab api" } });
  assert.equal(gitlab.isError, undefined, "a GitLab merge consume waits for the preflight to finish");
});

test("declared merge closures fail closed against a control plane that would drop them (#3713)", async () => {
  const { deps, calls } = makeDeps();
  deps.controlPlaneProtocolVersion = RUNNER_CAPABILITY_MIN_PROTOCOL.githubMergeClosingReferences - 1;
  const snapshot = {
    category: "pr_merge", repository: "picoduck/wollipog", pullRequest: 42, headSha: "a".repeat(40), reviewResult: "merge",
    requiredChecks: { headSha: "a".repeat(40), status: "passed", checkedAt: 1, checks: [{ name: "Required", state: "passed" }] },
  };
  const result = await callTool(deps, "request_workflow_decision", { requestId: "m", resourceKey: "m",
    resourceSnapshot: { ...snapshot, intendedClosures: ["#3713"] } });
  assert.equal(result.isError, true);
  assert.equal(resultJson(result).requiredControlPlaneProtocolVersion, RUNNER_CAPABILITY_MIN_PROTOCOL.githubMergeClosingReferences);
  assert.match(JSON.stringify(resultJson(result)), /wollipog pr closures/u);
  assert.equal(calls.length, 0, "an old control plane never receives a declaration it would drop");
  await callTool(deps, "request_workflow_decision", { requestId: "m", resourceKey: "m", resourceSnapshot: snapshot });
  assert.equal(calls.length, 1, "a merge that declares no closure is still requested");

  // A GitLab declaration needs a control plane that reads GitLab's closures (#3762).
  const gitlab = { ...snapshot, repository: "gitlab.example.com/group/project", mergeMethod: "merge_train", squash: false, removeSourceBranch: false };
  const current = makeDeps();
  current.deps.controlPlaneProtocolVersion = RUNNER_CAPABILITY_MIN_PROTOCOL.gitlabMergeClosingReferences - 1;
  const refused = await callTool(current.deps, "request_workflow_decision", { requestId: "g", resourceKey: "g",
    resourceSnapshot: { ...gitlab, intendedClosures: ["#7"] } });
  assert.equal(refused.isError, true);
  assert.equal(resultJson(refused).requiredControlPlaneProtocolVersion, RUNNER_CAPABILITY_MIN_PROTOCOL.gitlabMergeClosingReferences);
  assert.equal(current.calls.length, 0);
  await callTool(current.deps, "request_workflow_decision", { requestId: "g", resourceKey: "g", resourceSnapshot: gitlab });
  assert.equal(current.calls.length, 1, "a GitLab merge that declares no closure is still requested");
});

test("child questions never reach a control plane that would discard their question kind (#4359)", async () => {
  const { deps, calls } = makeDeps(() => ({ status: 201, body: { status: "pending", authority: "human" } }));
  const resourceSnapshot = { category: "implementation_question", kind: "question", question: "Which approach?", options: [] };
  deps.controlPlaneProtocolVersion = RUNNER_CAPABILITY_MIN_PROTOCOL.childQuestions - 1;
  const old = await callTool(deps, "request_workflow_decision", { requestId: "q", resourceKey: "q", resourceSnapshot });
  assert.equal(old.isError, true);
  assert.equal(calls.length, 0);
  assert.match(resultJson(old).error, /Do not retry as an approval/u);
  deps.controlPlaneProtocolVersion = RUNNER_CAPABILITY_MIN_PROTOCOL.childQuestions;
  const current = await callTool(deps, "request_workflow_decision", { requestId: "q", resourceKey: "q", resourceSnapshot });
  assert.equal(current.isError, undefined);
  assert.deepEqual((calls[0]!.body as { resourceSnapshot: unknown }).resourceSnapshot, resourceSnapshot);
});

test("a child's kind-less implementation_question approves one action; a choice must be a question (v439)", async () => {
  const { deps, calls } = makeDeps(() => ({ status: 201, body: { status: "pending", authority: "human" } }));
  const approval = { category: "implementation_question", question: "May I rotate the staging key?", options: [{ optionId: "rotate", label: "Rotate the Key" }] };
  // An older control plane would show a choice as an approval card, so the runner refuses it.
  deps.controlPlaneProtocolVersion = RUNNER_CAPABILITY_MIN_PROTOCOL.oneActionApprovals - 1;
  const twoOptions = [{ optionId: "a", label: "A" }, { optionId: "b", label: "B" }];
  for (const options of [[], twoOptions]) {
    const refused = await callTool(deps, "request_workflow_decision", { requestId: "c", resourceKey: "c", resourceSnapshot: { ...approval, options } });
    assert.equal(refused.isError, true, `${options.length} options`);
    assert.match(resultText(refused), /an approval names exactly one action/u);
    assert.match(resultText(refused), /kind "question"/u);
  }
  assert.equal(calls.length, 0, "no choice reaches an older control plane as an approval");
  // That control plane would refuse one option too, so the runner says what to update instead.
  const old = await callTool(deps, "request_workflow_decision", { requestId: "a", resourceKey: "a", resourceSnapshot: approval });
  assert.equal(old.isError, true);
  assert.equal(resultJson(old).requiredControlPlaneProtocolVersion, RUNNER_CAPABILITY_MIN_PROTOCOL.oneActionApprovals);
  assert.equal(calls.length, 0);
  deps.controlPlaneProtocolVersion = RUNNER_CAPABILITY_MIN_PROTOCOL.oneActionApprovals;
  const sent = await callTool(deps, "request_workflow_decision", { requestId: "a", resourceKey: "a", resourceSnapshot: approval });
  assert.equal(sent.isError, undefined, JSON.stringify(sent));
  assert.deepEqual((calls[0]!.body as { resourceSnapshot: unknown }).resourceSnapshot, approval);
  // A v439 control plane decides a choice, since only it knows an exact retry of a stored request.
  const retry = await callTool(deps, "request_workflow_decision", { requestId: "c", resourceKey: "c",
    resourceSnapshot: { ...approval, options: twoOptions } });
  assert.equal(retry.isError, undefined, JSON.stringify(retry));
  assert.deepEqual((calls.at(-1)!.body as { resourceSnapshot: { options: unknown } }).resourceSnapshot.options, twoOptions);
  // A question still takes several suggestions.
  const choice = { category: "implementation_question", kind: "question", question: "Which key store?",
    options: [{ optionId: "a", label: "A" }, { optionId: "b", label: "B" }] };
  assert.equal((await callTool(deps, "request_workflow_decision", { requestId: "q", resourceKey: "q", resourceSnapshot: choice })).isError, undefined);
});

test("an owner rule is forwarded, and fails closed against a control plane that would drop it (#4137)", async () => {
  const rule = { source: "~/.claude/skills/issue-workflow/SKILL.md", quote: "Ask the user before merging." };
  const snapshot = { category: "pr_merge", repository: "picoduck/wollipog", pullRequest: 42, headSha: "a".repeat(40), reviewResult: "merge",
    requiredChecks: { headSha: "a".repeat(40), status: "passed", checkedAt: 1, checks: [{ name: "Required", state: "passed" }] } };
  const { deps, calls } = makeDeps(() => ({ status: 201, body: { status: "pending", authority: "human" } }));
  deps.controlPlaneProtocolVersion = RUNNER_CAPABILITY_MIN_PROTOCOL.workflowDecisionOwnerRule;
  const sent = await callTool(deps, "request_workflow_decision", { requestId: "q", resourceKey: "q", resourceSnapshot: snapshot, ownerRule: rule });
  assert.equal(sent.isError, undefined, JSON.stringify(sent));
  assert.deepEqual((calls.at(-1)!.body as { ownerRule?: unknown }).ownerRule, rule);
  // A malformed rule never leaves the runner.
  calls.length = 0;
  const malformed = await callTool(deps, "request_workflow_decision", { requestId: "q2", resourceKey: "q", resourceSnapshot: snapshot,
    ownerRule: { ...rule, quote: "q".repeat(1001) } });
  assert.equal(malformed.isError, true);
  assert.equal(calls.length, 0);
  // An older control plane would ignore the rule and leave the Orchestrator owning the gate.
  deps.controlPlaneProtocolVersion = RUNNER_CAPABILITY_MIN_PROTOCOL.workflowDecisionOwnerRule - 1;
  const old = await callTool(deps, "request_workflow_decision", { requestId: "q3", resourceKey: "q", resourceSnapshot: snapshot, ownerRule: rule });
  assert.equal(old.isError, true);
  assert.equal(resultJson(old).requiredControlPlaneProtocolVersion, RUNNER_CAPABILITY_MIN_PROTOCOL.workflowDecisionOwnerRule);
  assert.match(resultJson(old).error, /Nothing was requested/u);
  assert.equal(calls.length, 0, "an old control plane never receives a rule it would drop");
  await callTool(deps, "request_workflow_decision", { requestId: "q4", resourceKey: "q", resourceSnapshot: snapshot });
  assert.equal(calls.length, 1, "a request without a rule is still sent");
  assert.equal((calls[0]!.body as { ownerRule?: unknown }).ownerRule, undefined);
});

test("an oversized UI evidence request reaches the control plane and returns its refusal unchanged (#3359)", async () => {
  // Stands in for the control plane's own refusal, whose text its tests pin.
  const error = "UI evidence decisions accept at most 32 evidence references; 33 given.";
  const { deps, calls } = makeDeps(() => ({ status: 400, body: { error } }));
  const resourceSnapshot = { category: "ui_evidence_approval", evidence: Array.from({ length: 33 }, (_, index) =>
    ({ evidenceId: `capture-${index + 1}`, artifactId: `artifact-${index + 1}`, mediaType: "image/png", sha256: "a".repeat(64) })) };
  const refused = await callTool(deps, "request_workflow_decision", { requestId: "ui", resourceKey: "ui", resourceSnapshot });
  assert.equal(refused.isError, true);
  assert.ok(JSON.stringify(refused).includes(error), JSON.stringify(refused));
  assert.deepEqual((calls.at(-1)?.body as { resourceSnapshot: unknown }).resourceSnapshot, resourceSnapshot, "every reference is sent");
});

test("merge review citations are refused before submission to an older or unknown control plane", async () => {
  const snapshot = { category: "pr_merge", repository: "picoduck/wollipog", pullRequest: 42,
    headSha: "a".repeat(40), reviewSessionId: "review-upvote", reviewResult: "merge",
    requiredChecks: { headSha: "a".repeat(40), status: "passed", checkedAt: 1, checks: [{ name: "Required", state: "passed" }] } };
  for (const tool of ["request_workflow_decision", "consume_workflow_decision", "reconcile_workflow_decision"]) {
    const { deps, calls } = makeDeps();
    deps.controlPlaneProtocolVersion = RUNNER_CAPABILITY_MIN_PROTOCOL.mergeReviewEvidence - 1;
    const args = { requestId: "merge", resourceKey: "merge", occurrenceId: "workflow_merge", resourceSnapshot: snapshot,
      action: { kind: "pr_merge_enqueue", command: "gh pr merge" } };
    const old = await callTool(deps, tool, args);
    assert.equal(old.isError, true, tool);
    assert.equal(resultJson(old).requiredControlPlaneProtocolVersion, RUNNER_CAPABILITY_MIN_PROTOCOL.mergeReviewEvidence);
    assert.match(resultJson(old).error, /review session/u);
    assert.equal(calls.length, 0, "an older control plane never receives a citation it could drop");
    deps.controlPlaneProtocolVersion = PROTOCOL_VERSION;
    const current = await callTool(deps, tool, args);
    assert.equal(current.isError, undefined, JSON.stringify(current));
    assert.equal(calls.length, 1);
    assert.equal((calls[0]!.body as { resourceSnapshot: { reviewSessionId: string } }).resourceSnapshot.reviewSessionId, "review-upvote");
    calls.length = 0;
    deps.controlPlaneProtocolVersion = undefined;
    const unknown = await callTool(deps, tool, args);
    assert.equal(unknown.isError, true);
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.url, `${CP_URL}/api/compatibility`);
  }
});

test("PR merge reconciliation fails closed against mixed-version control planes", async () => {
  const { deps, calls } = makeDeps();
  deps.controlPlaneProtocolVersion = RUNNER_CAPABILITY_MIN_PROTOCOL.workflowDecisionActionReconciliation - 1;
  const result = await callTool(deps, "reconcile_workflow_decision", {
    occurrenceId: "workflow_old",
    resourceSnapshot: {
      category: "pr_merge", repository: "picoduck/wollipog", pullRequest: 42,
      headSha: "a".repeat(40), reviewResult: "merge",
      requiredChecks: { headSha: "a".repeat(40), status: "passed", checkedAt: 1,
        checks: [{ name: "Required", state: "passed" }] },
    },
  });
  assert.equal(result.isError, true);
  assert.equal(resultJson(result).requiredControlPlaneProtocolVersion, RUNNER_CAPABILITY_MIN_PROTOCOL.workflowDecisionActionReconciliation);
  assert.equal(calls.length, 0, "an old peer never receives a reconciliation request");
});

test("a child-facing decision message is forwarded to a current control plane and refused by an older one", async () => {
  const current = makeDeps();
  current.deps.orchestrator = true;
  current.deps.controlPlaneProtocolVersion = RUNNER_CAPABILITY_MIN_PROTOCOL.workflowDecisionChildMessage;
  await callTool(current.deps, "resolve_descendant_workflow_decision", {
    sessionId: "child", occurrenceId: "workflow_2", outcome: "deny",
    rationale: "Audit note.", childMessage: "Re-run review over the full diff.",
  });
  assert.deepEqual(current.calls.at(-1)?.body, {
    sessionId: "child", occurrenceId: "workflow_2",
    resolution: { action: "resolve_workflow_decision", outcome: "deny",
      rationale: "Audit note.", childMessage: "Re-run review over the full diff." },
  });

  const older = makeDeps();
  older.deps.orchestrator = true;
  older.deps.controlPlaneProtocolVersion = RUNNER_CAPABILITY_MIN_PROTOCOL.workflowDecisionChildMessage - 1;
  const refused = await callTool(older.deps, "resolve_descendant_workflow_decision", {
    sessionId: "child", occurrenceId: "workflow_2", outcome: "deny", childMessage: "Re-run review.",
  });
  assert.equal(refused.isError, true);
  assert.equal(resultJson(refused).requiredControlPlaneProtocolVersion, RUNNER_CAPABILITY_MIN_PROTOCOL.workflowDecisionChildMessage);
  assert.match(resultJson(refused).error, /Resolve without childMessage/u);
  assert.equal(older.calls.length, 0,
    "an older control plane would drop the message and still resolve, so it is never asked to");
  await callTool(older.deps, "resolve_descendant_workflow_decision", {
    sessionId: "child", occurrenceId: "workflow_2", outcome: "deny",
  });
  assert.equal(older.calls.length, 1, "a resolution without a message still reaches an older control plane");
});

/* -------------------------------------------------------------------------- */
/* Protocol surface                                                            */
/* -------------------------------------------------------------------------- */

test("initialize returns the protocol version, tools capability, and serverInfo", async () => {
  const { deps } = makeDeps();
  const res = await dispatch(
    { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } },
    deps,
  );
  assert.equal(res!.id, 1);
  assert.equal(res!.result.protocolVersion, "2025-06-18");
  assert.deepEqual(res!.result.capabilities, { tools: {} });
  assert.equal(res!.result.serverInfo.name, "wollipog-manager");
  assert.ok(res!.result.serverInfo.version);
});

test("notifications/initialized is a silent no-op; ping answers {}", async () => {
  const { deps } = makeDeps();
  assert.equal(await dispatch({ jsonrpc: "2.0", method: "notifications/initialized" }, deps), null);
  const pong = await dispatch({ jsonrpc: "2.0", id: 2, method: "ping" }, deps);
  assert.deepEqual(pong, { jsonrpc: "2.0", id: 2, result: {} });
});

test("tools/list returns the curated session and typed decision tools with schemas", async () => {
  const { deps } = makeDeps();
  const res = await dispatch({ jsonrpc: "2.0", id: 3, method: "tools/list" }, deps);
  const tools = res!.result.tools as { name: string; description: string; inputSchema: unknown }[];
  assert.deepEqual(
    tools.map((t) => t.name),
    [
      "run_campaign_command",
      "install_campaign_packages",
      "run_campaign_forge",
      "request_location_switch",
      "get_location_switch",
      "execute_location_switch",
      "request_automation_creation",
      "get_automation_creation",
      "execute_automation_creation",
      "request_github_issue_closure",
      "close_github_issue",
      "list_runners",
      "get_provider_account_selection",
      "get_agent_capabilities",
      "list_sessions",
      "get_session",
      "read_historical_ui_evidence",
      "request_workflow_decision",
      "get_workflow_decision",
      "list_workflow_decisions",
      "consume_workflow_decision",
      "execute_workflow_decision",
      "reconcile_workflow_decision",
      "withdraw_workflow_decision",
      "retire_workflow_decision",
      "request_owner_decision",
      "get_session_events",
      "wait_session",
      "wait_pull_request",
      "park_on_pull_request",
      "request_review_session",
      "get_review_session",
      "list_review_sessions",
      "cancel_review_session",
      "list_governance_policies",
      "get_governance_policy",
      "upsert_governance_policy",
      "delete_governance_policy",
      "attach_session_artifact",
      "create_worktree",
      "attach_worktree",
      "select_worktree",
      "create_temporary_branch",
      "discard_worktree",
      "delete_worktree_refs",
      "create_session",
      "prompt_session",
      "list_steering_attempts",
      "get_steering_attempt",
      "resolve_steering_attempt",
      "handoff_session_result",
      "stop_session",
      "stop_background_job",
      "release_queue_hold",
      "restart_session",
      "archive_session",
      "unarchive_session",
      "set_guardrails",
    ],
  );
  for (const t of tools) {
    assert.ok(t.description.length > 10, `${t.name} has a description`);
    assert.ok(t.inputSchema, `${t.name} has an input schema`);
  }
});

test("the offline package tool dispatches only a self-scoped fixed install", async () => {
  const response = { outcome: "finished", exitCode: 0, signal: null, output: "", truncated: false };
  const { deps, calls } = makeDeps(() => ({ status: 200, body: response }));
  assert.equal((await callTool(deps, "install_campaign_packages", { registry: "https://example.invalid" })).isError, true);
  assert.equal(calls.length, 0);
  assert.deepEqual(resultJson(await callTool(deps, "install_campaign_packages")), response);
  assert.equal(calls[0]?.url, `${CP_URL}/api/sessions/${SELF_ID}/campaign-command`);
  assert.deepEqual(calls[0]?.body, { operation: "install_packages" });
});

test("the forge broker tool accepts only typed operations without caller-selected destinations", async () => {
  const response = { outcome: "forge_completed", operation: "push", branch: "agent/s_child", headSha: "a".repeat(40) };
  const { deps, calls } = makeDeps(() => ({ status: 200, body: response }));
  for (const extra of [{ force: true }, { remote: "fork" }, { branch: "main" }, { repository: "outside/repo" }, { number: 7 }]) {
    assert.equal((await callTool(deps, "run_campaign_forge", { operation: "push", ...extra })).isError, true);
  }
  assert.equal((await callTool(deps, "run_campaign_forge", { operation: "merge" })).isError, true);
  assert.equal(calls.length, 0);
  assert.deepEqual(resultJson(await callTool(deps, "run_campaign_forge", { operation: "push" })), response);
  assert.equal(calls[0]?.url, `${CP_URL}/api/sessions/${SELF_ID}/campaign-command`);
  assert.deepEqual(calls[0]?.body, { operation: "push" });
});

test("park_on_pull_request registers this session's own watch and tells it to end its turn (#4071)", async () => {
  const head = "e".repeat(40);
  const { deps, calls } = makeDeps((call) => call.url.endsWith("/api/compatibility")
    ? { status: 200, body: { protocolVersion: PROTOCOL_VERSION } }
    : { status: 200, body: { watch: { watchId: "prw_1", repository: "picoduck/wollipog", number: 7, headSha: head, state: "watching",
      since: 1, continuation: "none" } } });
  const result = await callTool(deps, "park_on_pull_request", {
    pullRequest: "https://github.com/picoduck/wollipog/pull/7", headSha: head.toUpperCase(),
  });
  assert.equal(result.isError, undefined);
  const body = resultJson(result);
  assert.equal(body.watch.watchId, "prw_1");
  assert.match(body.nextStep, /^End your turn now/u);
  const post = calls.find((call) => call.method === "POST")!;
  assert.equal(post.url, `${CP_URL}/api/sessions/${SELF_ID}/pull-request-watch`);
  assert.deepEqual(post.body, { repository: "picoduck/wollipog", number: 7, headSha: head });
});

test("get_session shows the merge-queue watch a session is parked on", async () => {
  const watch = { watchId: "prw_1", repository: "picoduck/wollipog", number: 7, headSha: "e".repeat(40), state: "watching",
    since: 1, continuation: "none" };
  const { deps } = makeDeps(() => ({ status: 200, body: { session: { id: "s_child", status: "idle", runnerId: "r1", pullRequestWatch: watch } } }));
  const body = resultJson(await callTool(deps, "get_session", { sessionId: "s_child" }));
  assert.deepEqual(body.pullRequestWatch ?? body.session?.pullRequestWatch, watch);
});

test("park_on_pull_request refuses GitLab, a short head and an older control plane before registering", async () => {
  const head = "e".repeat(40);
  const { deps, calls } = makeDeps((call) => call.url.endsWith("/api/compatibility")
    ? { status: 200, body: { protocolVersion: RUNNER_CAPABILITY_MIN_PROTOCOL.pullRequestWatch - 1 } }
    : { status: 200, body: {} });
  const gitlab = await callTool(deps, "park_on_pull_request", { pullRequest: "gitlab.com/group/project!7", headSha: head });
  assert.equal(gitlab.isError, true);
  assert.match(gitlab.content[0].text, /GitHub pull requests only/u);
  const short = await callTool(deps, "park_on_pull_request", { pullRequest: "picoduck/wollipog#7", headSha: "abc" });
  assert.equal(short.isError, true);
  const old = await callTool(deps, "park_on_pull_request", { pullRequest: "picoduck/wollipog#7", headSha: head });
  assert.equal(old.isError, true);
  assert.equal(JSON.parse(old.content[0].text).requiredControlPlaneProtocolVersion, RUNNER_CAPABILITY_MIN_PROTOCOL.pullRequestWatchProgress);
  assert.equal(calls.filter((call) => call.method === "POST").length, 0);
});

test("wait-session polling backs off to the existing ten-second ceiling", () => {
  const intervals = [500];
  for (let i = 0; i < 10; i++) intervals.push(nextWaitSessionIntervalMs(intervals.at(-1)!));
  assert.deepEqual(intervals.slice(0, 6), [500, 750, 1125, 1688, 2532, 3798]);
  assert.equal(intervals.at(-1), 10_000);
  assert.equal(nextWaitSessionIntervalMs(10_000), 10_000);
});

test("wait_session uses adaptive delays and preserves its exact timeout boundary", async () => {
  const { deps, calls } = makeDeps(() => ({
    status: 200,
    body: { session: { id: "s_wait", status: "running", runnerId: "r1", title: "Waiting" } },
  }));
  let now = 0;
  const delays: number[] = [];
  deps.now = () => now;
  deps.sleep = async (milliseconds) => {
    delays.push(milliseconds);
    now += milliseconds;
  };

  const result = await callTool(deps, "wait_session", {
    sessionId: "s_wait",
    states: ["completed"],
    timeoutMs: 4_000,
    intervalMs: 500,
  });

  assert.equal(result.isError, undefined, "an elapsed timeout is a result, not a tool error");
  const body = resultJson(result);
  assert.equal(body.outcome, "timeout");
  assert.deepEqual(body.waitingFor, ["completed"]);
  assert.equal(body.session.id, "s_wait");
  assert.equal(body.session.status, "running");
  assert.equal(body.reached, undefined);
  assert.deepEqual(delays, [500, 750, 1125, 1625]);
  assert.equal(now, 4_000);
  assert.equal(calls.length, 5, "one immediate read plus four adaptively delayed reads");
});

test("wait_session timeout carries the last read's metadata", async () => {
  const statuses = ["starting", "running", "idle"];
  let reads = 0;
  const { deps } = makeDeps(() => ({
    status: 200,
    body: { session: { id: "s_wait", status: statuses[Math.min(reads++, statuses.length - 1)], runnerId: "r1" } },
  }));
  let now = 0;
  deps.now = () => now;
  deps.sleep = async (milliseconds) => { now += milliseconds; };

  const result = await callTool(deps, "wait_session", {
    sessionId: "s_wait", states: ["completed", "failed"], timeoutMs: 1_000, intervalMs: 500,
  });

  assert.equal(result.isError, undefined);
  assert.equal(reads, 3);
  const body = resultJson(result);
  assert.equal(body.outcome, "timeout");
  assert.deepEqual(body.waitingFor, ["completed", "failed"]);
  assert.equal(body.session.status, "idle", "the newest read, not the first");
  assert.equal(body.session.runnerId, undefined, "a timeout returns the compact status by default");
});

test("wait_session timeout returns a small fixed-size status however large the session is (#4071)", async () => {
  const long = "x".repeat(20_000);
  const request = (n: number) => ({ requestId: `req_${n}_${long}`, kind: "permission", title: long, options: [long] });
  const session = {
    id: `s_wait${long}`, status: `running${long}`, runnerId: long, title: long, workspaceId: long,
    attention: { version: 1, revision: 4_294_967_295, humanActions: [], meaningfulAt: 1_793_680_214_379, result: null },
    pendingApproval: { ...request(0), additionalRequests: [request(1), request(2)] },
    holds: Array.from({ length: 50 }, () => ({ id: long, reason: long })),
    orchestratorCampaign: { pendingRequests: Array.from({ length: 50 }, (_, n) => request(n)) },
    campaignMembership: { note: long }, updatedAt: 1_793_680_214_000,
  };
  const { deps } = makeDeps(() => ({ status: 200, body: { session } }));
  let now = 0;
  deps.now = () => now;
  deps.sleep = async (milliseconds) => { now += milliseconds; };

  const compact = await callTool(deps, "wait_session", { sessionId: "s_wait", states: ["completed"], timeoutMs: 1 });
  const text = compact.content[0].text;
  assert.ok(Buffer.byteLength(text) <= 512, `the timeout payload is ${Buffer.byteLength(text)} bytes`);
  const body = JSON.parse(text);
  assert.equal(body.outcome, "timeout");
  assert.deepEqual(Object.keys(body.session).sort(),
    ["attentionRevision", "id", "lastActivityAt", "pendingRequestCount", "status"]);
  assert.equal(body.session.attentionRevision, 4_294_967_295);
  assert.equal(body.session.pendingRequestCount, 3);
  assert.equal(body.session.lastActivityAt, 1_793_680_214_379, "the CP's meaningful activity, not updatedAt");

  const full = resultJson(await callTool(deps, "wait_session", {
    sessionId: "s_wait", states: ["completed"], timeoutMs: 1, fullMetadata: true,
  }));
  assert.equal(full.outcome, "timeout");
  assert.equal(full.session.runnerId, long, "fullMetadata keeps the mapped session");
});

test("wait_session compact status falls back to updatedAt and tolerates missing fields", async () => {
  const { deps } = makeDeps(() => ({ status: 200, body: { session: { id: "s_wait", status: "idle", updatedAt: 42 } } }));
  let now = 0;
  deps.now = () => now;
  deps.sleep = async (milliseconds) => { now += milliseconds; };
  const body = resultJson(await callTool(deps, "wait_session", { sessionId: "s_wait", states: ["completed"], timeoutMs: 1 }));
  assert.deepEqual(body.session,
    { id: "s_wait", status: "idle", attentionRevision: null, pendingRequestCount: 0, lastActivityAt: 42 });
});

test("wait_session reports the reached state with outcome reached", async () => {
  const { deps } = makeDeps(() => ({
    status: 200,
    body: { session: { id: "s_wait", status: "input_required", runnerId: "r1", title: "Waiting" } },
  }));
  const result = await callTool(deps, "wait_session", {
    sessionId: "s_wait", states: ["input_required", "completed"], timeoutMs: 1_000,
  });
  assert.equal(result.isError, undefined);
  const body = resultJson(result);
  assert.equal(body.outcome, "reached");
  assert.equal(body.reached, "input_required");
  assert.equal(body.session.title, "Waiting");
});

test("wait_session refuses unknown states before any read and lists the valid ones", async () => {
  const { deps, calls } = makeDeps(() => ({ status: 200, body: { session: { id: "s_wait", status: "running" } } }));
  const one = await callTool(deps, "wait_session", { sessionId: "s_wait", states: ["needs_input"], timeoutMs: 1_000 });
  assert.equal(one.isError, true);
  assert.equal(resultText(one),
    "unknown session state needs_input; valid states: queued, starting, running, input_required, idle, completed, failed, stopped");

  const mixed = await callTool(deps, "wait_session", {
    sessionId: "s_wait", states: ["completed", "needs_input", "toString"], timeoutMs: 1_000,
  });
  assert.equal(mixed.isError, true);
  assert.match(resultText(mixed), /^unknown session states needs_input, toString; valid states: queued, /);
  assert.equal(calls.length, 0, "a refused state never polls the control plane");

  const tool = TOOLS.find((t) => t.name === "wait_session")!;
  assert.deepEqual((tool.inputSchema as any).properties.states.items.enum,
    ["queued", "starting", "running", "input_required", "idle", "completed", "failed", "stopped"]);
  assert.match(tool.description, /outcome "timeout"/);
});

test("wait_session keeps a missing session and a control-plane failure as errors", async () => {
  for (const [status, body] of [[404, { error: "session not found" }], [503, { error: "unavailable" }]] as const) {
    const { deps, calls } = makeDeps(() => ({ status, body }));
    let now = 0;
    deps.now = () => now;
    deps.sleep = async (milliseconds) => { now += milliseconds; };
    const result = await callTool(deps, "wait_session", { sessionId: "s_gone", states: ["completed"], timeoutMs: 5_000 });
    assert.equal(result.isError, true, String(status));
    assert.doesNotMatch(resultText(result), /timeout/);
    assert.equal(calls.length, 1, `${status} ends the wait at the first read`);
  }
});

test("a long wait_session on a running child reports its progress and its end to the control plane (#1280)", async () => {
  const { deps, calls } = makeDeps((call) => call.method === "POST"
    ? { status: 200, body: { waits: [] } }
    : { status: 200, body: { session: { id: "child", status: "running", runnerId: "r1" } } });
  let now = 0;
  deps.now = () => now;
  deps.sleep = async (milliseconds) => { now += milliseconds; };

  const result = await callTool(deps, "wait_session", { sessionId: "child", states: ["idle", "completed"], timeoutMs: 20 * 60_000 });

  assert.equal(resultJson(result).outcome, "timeout");
  const reads = calls.filter((call) => call.method === "GET");
  const reports = calls.filter((call) => call.method === "POST");
  assert.ok(reads.length > 100, "the wait itself polls exactly as before");
  assert.ok(reports.every((call) => call.url === `${CP_URL}/api/sessions/${SELF_ID}/waits`));
  assert.ok(reports.every((call) => call.headers[WOLLIPOG_AGENT_ACTOR_SESSION_HEADER] === SELF_ID), "the session's own credential");
  const bodies = reports.map((call) => call.body as Record<string, unknown>);
  const active = bodies.filter((body) => body.state === "active");
  // At most one report per 15 seconds, after a successful poll: with polls backed off to 10 seconds
  // that is every second poll, 60 in 20 minutes, well inside the 75-second progress bound.
  assert.ok(active.length >= 55 && active.length <= 65, `${active.length} progress reports`);
  assert.deepEqual(bodies.at(-1)!.state, "ended", "the end is reported last");
  assert.ok(new Set(bodies.map((body) => body.waitId)).size === 1);
  assert.match(String(bodies[0]!.waitId), /^wait_[a-f0-9]{32}$/u);
  assert.deepEqual(bodies[0]!.target, { kind: "session", sessionId: "child", states: ["idle", "completed"] });
  assert.equal(bodies[0]!.kind, "wait_session");
  assert.equal(bodies[0]!.intervalMs, 10_000, "the bound covers polls backed off to 10 seconds");
  assert.ok((bodies[0]!.elapsedMs as number) >= 15_000);
  assert.equal((bodies[0]!.elapsedMs as number) + (bodies[0]!.remainingMs as number), 20 * 60_000, "durations, not timestamps");
});

test("wait progress reports are throttled, skip short waits, stop when refused, and survive the call's cancellation", async () => {
  let now = 0;
  const { deps, calls } = makeDeps(() => ({ status: 200, body: {} }));
  deps.now = () => now;
  const target = { kind: "pull_request" as const, repository: "picoduck/wollipog", number: 1280 };
  const short = waitProgressReporter(deps, "wait_pull_request", target, 60_000, 30_000);
  short.poll();
  now = 14_999;
  short.poll();
  await short.end();
  assert.equal(calls.length, 0, "a wait shorter than one report interval is never reported");

  now = 0;
  const controller = new AbortController();
  const reporter = waitProgressReporter({ ...deps, signal: controller.signal }, "wait_pull_request", target, 3_600_000, 30_000);
  now = 15_000;
  reporter.poll();
  now = 20_000;
  reporter.poll();
  await new Promise((resolve) => setImmediate(resolve));
  now = 30_000;
  reporter.poll();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(calls.map((call) => (call.body as { state: string }).state), ["active", "active"], "at most one report per 15 seconds");
  controller.abort();
  await reporter.end();
  assert.deepEqual(calls.map((call) => (call.body as { state: string }).state), ["active", "active", "ended"]);
  assert.equal(calls.at(-1)!.signal?.aborted, false, "the call's own cancellation never cancels the report of its end");

  // An older control plane has no route: one refusal stops reports for that call, and no end is sent.
  const old = makeDeps(() => ({ status: 404, body: { error: "Route POST:/api/sessions/s_self/waits not found" } }));
  now = 0;
  old.deps.now = () => now;
  const refused = waitProgressReporter(old.deps, "wait_pull_request", target, 3_600_000, 30_000);
  now = 15_000;
  refused.poll();
  await new Promise((resolve) => setImmediate(resolve));
  now = 60_000;
  refused.poll();
  await refused.end();
  assert.equal(old.calls.length, 1);

  // A device-token CLI call has no session to show the wait on.
  const cli = makeDeps();
  now = 0;
  const device = waitProgressReporter({ ...cli.deps, now: () => now, actorHeader: null }, "wait_pull_request", target, 3_600_000, 30_000);
  now = 60_000;
  device.poll();
  await device.end();
  assert.equal(cli.calls.length, 0);
});

test("wait_session never turns an unreadable or cancelled session read into a timeout result", async () => {
  // Even past the deadline, these replies must be errors rather than timeouts with empty metadata.
  const errors = {
    reset: "control plane response body could not be read",
    cancelled: "request cancelled",
    "no session": "control plane returned no session status for child",
  };
  for (const mode of ["reset", "cancelled", "no session"] as const) {
    let now = 0;
    const controller = new AbortController();
    const result = await executeManagerTool("wait_session", { sessionId: "child", states: ["completed"], timeoutMs: 1 }, {
      cpUrl: CP_URL, selfSessionId: SELF_ID, token: "", signal: controller.signal, now: () => now,
      fetch: async () => ({ ok: true, status: 200, text: async () => {
        now = 2;
        if (mode === "no session") return "{}";
        if (mode === "cancelled") controller.abort();
        throw new Error(mode);
      } }),
    });
    assert.equal(result.isError, true, mode);
    assert.equal(resultText(result), errors[mode], mode);
  }
});

test("mutating tools describe governance instead of promising a now-optional human gate", () => {
  const mutations = [
    "upsert_governance_policy", "delete_governance_policy",
    "attach_session_artifact",
    "create_session", "prompt_session", "stop_session", "restart_session",
    "stop_background_job", "release_queue_hold", "set_guardrails", "create_worktree", "attach_worktree", "select_worktree", "discard_worktree",
  ];
  for (const name of mutations) {
    const tool = TOOLS.find((t) => t.name === name)!;
    assert.match(tool.description, /Subject to session permissions and governance policies\.$/, name);
  }
});

test("unknown method -> -32601; tools/call without a name -> -32602", async () => {
  const { deps } = makeDeps();
  const unknown = await dispatch({ jsonrpc: "2.0", id: 4, method: "resources/list" }, deps);
  assert.equal(unknown!.error.code, -32601);
  const badParams = await dispatch({ jsonrpc: "2.0", id: 5, method: "tools/call", params: {} }, deps);
  assert.equal(badParams!.error.code, -32602);
});

test("unknown tool name in tools/call -> isError TOOL result (not a protocol error)", async () => {
  const { deps, calls } = makeDeps();
  const result = await callTool(deps, "does_not_exist");
  assert.equal(result.isError, true);
  assert.match(resultText(result), /unknown tool/);
  assert.equal(calls.length, 0);
});

test("non-request noise (a response frame, a notification for an unknown method) is ignored", async () => {
  const { deps } = makeDeps();
  assert.equal(await dispatch({ jsonrpc: "2.0", id: 9, result: {} }, deps), null);
  assert.equal(await dispatch({ jsonrpc: "2.0", method: "something/else" }, deps), null);
  assert.equal(await dispatch("just a string", deps), null);
});

/* -------------------------------------------------------------------------- */
/* Newline framing over PassThrough streams                                    */
/* -------------------------------------------------------------------------- */

test("framing round-trip: split chunks are reassembled, non-JSON lines skipped, replies in order", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const { deps } = makeDeps();
  serveSessionManagementMcp(input, output, deps);

  let out = "";
  output.setEncoding("utf8");
  output.on("data", (c: string) => (out += c));

  const init = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) + "\n";
  // Split one JSON message across two chunks mid-token.
  input.write(init.slice(0, 12));
  input.write(init.slice(12));
  input.write("this is not json\n");
  input.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  input.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }) + "\n");

  // Responses drain through an async chain — poll briefly for both frames.
  for (let i = 0; i < 50 && out.split("\n").filter(Boolean).length < 2; i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  const frames = out.split("\n").filter(Boolean).map((l) => JSON.parse(l));
  assert.equal(frames.length, 2, "one reply per request; the notification and noise produce none");
  assert.equal(frames[0].id, 1);
  assert.equal(frames[0].result.protocolVersion, "2025-06-18");
  assert.deepEqual(frames[1], { jsonrpc: "2.0", id: 2, result: {} });
});

test("a stalled CP request does not head-of-line block other tools (concurrent dispatch)", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  // A half-open tunnel: the fetch never settles. Serialized dispatch would park ping,
  // tools/list, and every pre-allowed read behind it, bricking the whole server.
  let stalled = 0;
  const stallingFetch: McpFetch = () => {
    stalled++;
    return new Promise(() => {});
  };
  serveSessionManagementMcp(input, output, { fetch: stallingFetch, cpUrl: CP_URL, selfSessionId: SELF_ID, token: "" });

  let out = "";
  output.setEncoding("utf8");
  output.on("data", (c: string) => (out += c));

  input.write(
    JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "list_sessions", arguments: {} } }) + "\n",
  );
  input.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }) + "\n");
  input.write(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list" }) + "\n");

  for (let i = 0; i < 50 && out.split("\n").filter(Boolean).length < 2; i++) {
    await new Promise((r) => setTimeout(r, 10));
  }
  const ids = out.split("\n").filter(Boolean).map((l) => JSON.parse(l).id);
  assert.ok(ids.includes(2), "ping answered while the fetch is stalled");
  assert.ok(ids.includes(3), "tools/list answered while the fetch is stalled");
  assert.ok(!ids.includes(1), "the stalled call itself is still pending");
  assert.equal(stalled, 1);
});

test("MCP cancellation promptly interrupts a long wait_session request", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  let fetches = 0;
  const fetch: McpFetch = async () => {
    fetches++;
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({ session: { id: "child", status: "running" } }),
    };
  };
  serveSessionManagementMcp(input, output, {
    fetch, cpUrl: CP_URL, selfSessionId: SELF_ID, token: "",
  });

  let out = "";
  output.setEncoding("utf8");
  output.on("data", (chunk: string) => { out += chunk; });
  input.write(JSON.stringify({ jsonrpc: "2.0", id: 41, method: "tools/call", params: {
    name: "wait_session", arguments: { sessionId: "child", states: ["completed"], timeoutMs: 600_000 },
  } }) + "\n");
  for (let i = 0; i < 50 && fetches === 0; i++) await new Promise((resolve) => setTimeout(resolve, 10));
  input.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled",
    params: { requestId: 41, reason: "user stopped the turn" } }) + "\n");
  for (let i = 0; i < 50 && !out.includes("\n"); i++) await new Promise((resolve) => setTimeout(resolve, 10));

  const response = JSON.parse(out.trim());
  assert.equal(response.id, 41);
  assert.equal(response.result.isError, true);
  assert.match(response.result.content[0].text, /cancelled/);
  assert.equal(fetches, 1, "cancellation stops the polling loop before another side effect");
});

test("wait_pull_request reads GitHub through gh, never the control plane, and returns a bounded summary", async () => {
  const { deps, calls } = makeDeps();
  // Advance the deadline only when the waiter sleeps after a complete observation.
  let now = 0;
  deps.now = () => now;
  deps.sleep = async (milliseconds) => { now += milliseconds; };
  const head = "44579c6c25235598f1a28f8ccb0449cb8dbbc810";
  const ghCalls: string[][] = [];
  let conclusion = "SUCCESS";
  let admitted = false;
  let mergeStateStatus = "CLEAN";
  deps.gh = async (args) => {
    ghCalls.push(args);
    const json = (value: unknown) => ({ stdout: JSON.stringify(value), stderr: "", code: null, timedOut: false });
    if (args.includes("graphql")) {
      return json({ data: { repository: { defaultBranchRef: { name: "main" }, pullRequest: {
        url: "https://github.com/picoduck/wollipog/pull/7", state: "OPEN", isDraft: false, headRefOid: head, baseRefName: "main",
        mergeStateStatus, mergeCommit: null, mergeQueueEntry: null,
        createdAt: "2026-10-11T10:00:00Z", timelineItems: { nodes: [{ createdAt: "2026-10-12T09:00:00Z" }] },
        commits: { nodes: [{ commit: { oid: head, statusCheckRollup: { contexts: { pageInfo: { hasNextPage: false }, nodes: [
          { __typename: "CheckRun", name: "Typecheck, Test & Sidecar Bundle", status: "COMPLETED", conclusion, startedAt: "t", isRequired: true,
            ...(admitted ? { databaseId: 200 } : {}),
          },
          ...(conclusion === "SKIPPED" && !admitted ? [{ __typename: "CheckRun", name: "Browser", status: "QUEUED", conclusion: null }] : []),
        ] } } } }] },
      } } } });
    }
    if (args.some((arg) => arg.includes("/rules/branches/"))) {
      return json([{ type: "required_status_checks", parameters: { required_status_checks: [{ context: "Typecheck, Test & Sidecar Bundle" }] } }]);
    }
    if (args.some((arg) => arg.includes("/check-runs/"))) return json({
      id: 200, head_sha: head, name: "Typecheck, Test & Sidecar Bundle", status: "completed", conclusion: "skipped", check_suite: { id: 100 },
    });
    if (args.some((arg) => arg.includes("/attempts/"))) return json({ total_count: 1, jobs: [{
      name: "Typecheck, Test & Sidecar Bundle", check_run_url: "https://api.github.com/repos/picoduck/wollipog/check-runs/200",
      run_attempt: 1, status: "completed", conclusion: "skipped",
    }] });
    if (args.some((arg) => arg.includes("/actions/runs?"))) return json({ total_count: 1, workflow_runs: [{
      id: 20, workflow_id: 30, check_suite_id: 100, head_sha: head, event: "pull_request", run_attempt: 1,
      created_at: "2026-10-12T10:00:00Z", status: "completed",
    }] });
    return json({ protection: { enabled: true } });
  };
  const result = await callTool(deps, "wait_pull_request", {
    pullRequest: "https://github.com/picoduck/wollipog/pull/7", headSha: head.toUpperCase(), timeoutMs: 60_000,
  });
  assert.equal(result.isError, undefined);
  const summary = resultJson(result);
  assert.equal(summary.outcome, "checks_passed");
  assert.equal(summary.headSha, head);
  assert.deepEqual(summary.checks.required, [{ name: "Typecheck, Test & Sidecar Bundle", state: "passed", reported: true }]);
  assert.equal(calls.length, 0, "no control-plane request");
  assert.ok(ghCalls.every((args) => args[0] === "api"), "reads only");

  conclusion = "SKIPPED";
  mergeStateStatus = "BLOCKED";
  const skipped = resultJson(await callTool(deps, "wait_pull_request", {
    pullRequest: "picoduck/wollipog#7", headSha: head, timeoutMs: 1,
  }));
  assert.equal(skipped.outcome, "timeout", "an old skipped draft check cannot certify newly admitted CI");
  assert.equal(skipped.polls, 1);
  assert.deepEqual(skipped.checks.required, [{ name: "Typecheck, Test & Sidecar Bundle", state: "pending", reported: true }]);
  assert.equal(calls.length, 0);

  admitted = true;
  const legitimateSkip = resultJson(await callTool(deps, "wait_pull_request", {
    pullRequest: "picoduck/wollipog#7", headSha: head, timeoutMs: 1_000,
  }));
  assert.equal(legitimateSkip.outcome, "checks_passed");
  assert.equal(legitimateSkip.merged, false);
  assert.equal(calls.length, 0, "provenance reads never contact the control plane");

  const missingRepo = await callTool(deps, "wait_pull_request", { pullRequest: "7" });
  assert.equal(missingRepo.isError, true);
  assert.match(resultText(missingRepo), /repository/);
});

test("cancelling an in-flight mutation reports its potentially committed outcome", async () => {
  const controller = new AbortController();
  const fetch: McpFetch = (_url, init) => new Promise((_resolve, reject) => {
    init?.signal?.addEventListener("abort", () => reject(new Error("aborted after dispatch")), { once: true });
  });
  const pending = callTool({
    fetch, cpUrl: CP_URL, selfSessionId: SELF_ID, token: "", signal: controller.signal,
  }, "prompt_session", { sessionId: "s_child", text: "continue" });
  controller.abort();
  const result = await pending;
  assert.equal(result.isError, true);
  assert.match(resultText(result), /may already have applied it/);
  assert.match(resultText(result), /inspect current state before retrying/);
});

for (const tool of [
  { name: "get_session", method: "GET", args: { sessionId: "s_child" } },
  { name: "prompt_session", method: "POST", args: { sessionId: "s_child", text: "continue" } },
]) {
  for (const cancel of [false, true]) {
    test(`${tool.name} reports ${cancel ? "cancellation during" : "failure reading"} a successful response body`, { timeout: 5_000 }, async () => {
      const controller = new AbortController();
      const readingBody = Promise.withResolvers<void>();
      const fetch: McpFetch = async (_url, init) => {
        assert.equal(init?.method, tool.method);
        return {
          ok: true,
          status: 200,
          text: () => new Promise((_resolve, reject) => {
            if (cancel) {
              init?.signal?.addEventListener("abort", () => reject(init.signal?.reason), { once: true });
              readingBody.resolve();
            } else {
              reject(new Error("connection reset during body read"));
            }
          }),
        };
      };
      const pending = callTool({
        fetch, cpUrl: CP_URL, selfSessionId: SELF_ID, token: "", signal: controller.signal,
      }, tool.name, tool.args);
      if (cancel) {
        await readingBody.promise;
        controller.abort();
      }
      const result = await pending;
      assert.equal(result.isError, true);
      const message = resultText(result);
      assert.match(message, cancel ? /^request cancelled\b/ : /^control plane response body could not be read\b/);
      if (tool.method === "POST") {
        assert.match(message, /may already have applied it — inspect current state before retrying/);
      } else {
        assert.doesNotMatch(message, /may already have applied it/);
      }
    });
  }
}

/* -------------------------------------------------------------------------- */
/* Per-tool dispatch: exact method + URL + body                                */
/* -------------------------------------------------------------------------- */

test("list_runners -> GET /api/runners, field-mapped", async () => {
  const { deps, calls } = makeDeps(() => ({
    status: 200,
    body: {
      runners: [
        {
          runnerId: "r1",
          hostname: "box",
          os: "linux",
          status: "online",
          version: "0.6.0",
          connectedAt: 1,
          agents: [
            { id: "claude-code", name: "Claude Code", command: "/x/claude", args: [], env: {}, driver: "claude-code", available: true, authStatus: "authenticated" },
          ],
          workspaces: [{ id: "ws", name: "ws", path: "/repo" }],
        },
      ],
    },
  }));
  const result = await callTool(deps, "list_runners");
  assert.equal(calls[0]!.method, "GET");
  assert.equal(calls[0]!.url, `${CP_URL}/api/runners`);
  const data = resultJson(result);
  assert.deepEqual(data.runners[0].workspaces, [{ id: "ws", name: "ws", path: "/repo" }]);
  assert.equal(data.runners[0].agents[0].id, "claude-code");
  assert.equal(data.runners[0].agents[0].command, undefined, "launch params are not the calling session's business");
});

test("get_agent_capabilities discloses bounded runner command-home separation, including legacy absence", async () => {
  for (const [report, expected] of [
    [undefined, { status: "unknown", reason: "report_unavailable" }],
    [{ version: 1, status: "unprotected", reason: "unsupported_command_mediation", secret: "must-not-escape" },
      { version: 1, status: "unprotected", reason: "unsupported_command_mediation" }],
    [{ version: 1, status: "unprotected", reason: "incomplete_adapter_coverage" },
      { version: 1, status: "unprotected", reason: "incomplete_adapter_coverage" }],
    [{ version: 1, status: "unavailable", reason: "unsupported_host" },
      { version: 1, status: "unavailable", reason: "unsupported_host" }],
    [{ version: 2, status: "protected", reason: "must-not-escape" }, { status: "unknown", reason: "report_unavailable" }],
  ]) {
    const { deps } = makeDeps(() => ({ status: 200, body: { runners: [{ runnerId: "r1", agents: [{
      id: "fixture", name: "Fixture", driver: "acp", providerCommandHomeWriteSeparation: report,
    }] }] } }));
    const result = resultJson(await callTool(deps, "get_agent_capabilities", { runnerId: "r1", agentId: "fixture" }));
    assert.deepEqual(result.agent.providerCommandHomeWriteSeparation, expected);
    assert.equal(result.discovery.status, "unavailable", "disclosure must not fabricate model or harness readiness");
    assert.doesNotMatch(JSON.stringify(result), /must-not-escape/);
  }
});

test("get_agent_capabilities projects advertised metadata and exact effort fallback semantics", async () => {
  const { deps, calls } = makeDeps(() => ({
    status: 200,
    body: {
      runners: [{
        runnerId: "r1", hostname: "box", agents: [{
          id: "codex", name: "Codex", driver: "codex-app-server", available: true,
          authStatus: "authenticated", command: "/secret/codex", env: { SECRET: "nope" },
          capabilities: {
            modelSource: "cached",
            effortLevels: ["low", "high"],
            permissionModes: ["read-only", "on-request", "danger-full-access", "orchestrator", 7],
            models: [
              {
                id: "model-own", displayName: "Model Own", default: true,
                description: "Provider description", contextWindow: 200_000,
                inputModalities: ["text", "image"], efforts: ["medium", "xhigh"], defaultEffort: "medium",
              },
              { id: "model-fallback", displayName: "Model Fallback" },
              { id: "model-hidden", displayName: "Model Hidden", hidden: true, efforts: ["ultra"] },
            ],
          },
        }],
      }],
    },
  }));
  deps.orchestrator = true;

  const result = resultJson(await callTool(deps, "get_agent_capabilities", {
    runnerId: "r1", agentId: "codex", limit: 1,
  }));
  assert.equal(calls[0]!.url, `${CP_URL}/api/runners`);
  assert.equal(result.agent.command, undefined);
  assert.equal(result.discovery.modelSource, "cached");
  assert.deepEqual(result.harnessEfforts, ["low", "high"]);
  assert.deepEqual(result.permissionModes, {
    supported: ["read-only", "on-request", "danger-full-access", "orchestrator"],
    selectable: ["orchestrator"],
  }, "harness-specific modes are reported but only create_session's accepted modes are selectable (#3271)");
  assert.deepEqual(result.models, [{
    id: "model-own", displayName: "Model Own", default: true, hidden: false,
    description: "Provider description", contextWindow: 200_000, inputModalities: ["text", "image"],
    defaultEffort: "medium", efforts: ["medium", "xhigh"], effortSource: "model", configurableEffort: true,
  }]);
  assert.deepEqual(result.page, { offset: 0, limit: 1, returned: 1, total: 2, nextOffset: 1, truncated: true });
  assert.equal(result.hiddenModelsExcluded, 1);

  const continued = resultJson(await callTool(deps, "get_agent_capabilities", {
    runnerId: "r1", agentId: "codex", offset: result.page.nextOffset, limit: 1,
  }));
  assert.deepEqual(continued.models[0], {
    id: "model-fallback", displayName: "Model Fallback", hidden: false,
    efforts: ["low", "high"], effortSource: "harness", configurableEffort: true,
  });
  assert.equal(continued.page.truncated, false);

  const hidden = resultJson(await callTool(deps, "get_agent_capabilities", {
    runnerId: "r1", agentId: "codex", modelId: "model-hidden",
  }));
  assert.equal(hidden.models[0].hidden, true);
  assert.equal(hidden.models[0].effortSource, "model");
  assert.equal(hidden.page.targeted, true);
  assert.deepEqual(hidden.permissionModes, result.permissionModes, "a targeted lookup reports the same modes");
});

test("get_agent_capabilities reports Claude permission modes without bypass-equivalent selections", async () => {
  const { deps } = makeDeps(() => ({
    status: 200,
    body: { runners: [{ runnerId: "r1", agents: [
      {
        id: "claude-code", driver: "claude-code", capabilities: {
          models: [{ id: "opus" }], effortLevels: [], slashCommands: [],
          supportsImages: true, supportsApprovals: true,
          permissionModes: ["default", "acceptEdits", "plan", "auto", "dontAsk", "bypassPermissions", "orchestrator"],
        },
      },
      {
        id: "no-modes", capabilities: {
          models: [{ id: "fixed" }], effortLevels: [], slashCommands: [],
          supportsImages: false, supportsApprovals: false,
        },
      },
    ] }] },
  }));
  const claude = resultJson(await callTool(deps, "get_agent_capabilities", {
    runnerId: "r1", agentId: "claude-code",
  }));
  assert.deepEqual(claude.permissionModes, {
    supported: ["default", "acceptEdits", "plan", "auto", "dontAsk", "bypassPermissions", "orchestrator"],
    selectable: ["default", "acceptEdits", "plan", "auto", "orchestrator"],
  });
  const none = resultJson(await callTool(deps, "get_agent_capabilities", { runnerId: "r1", agentId: "no-modes" }));
  assert.deepEqual(none.permissionModes, { supported: [], selectable: [] });
});

test("get_agent_capabilities distinguishes missing discovery from supported no-effort models", async () => {
  const { deps } = makeDeps(() => ({
    status: 200,
    body: { runners: [{ runnerId: "r1", agents: [
      { id: "legacy", name: "Legacy" },
      {
        id: "fixed", name: "Fixed", capabilities: {
          models: [{ id: "fixed-model" }], effortLevels: [], slashCommands: [],
          supportsImages: false, supportsApprovals: false,
        },
      },
    ] }] },
  }));
  const missing = resultJson(await callTool(deps, "get_agent_capabilities", {
    runnerId: "r1", agentId: "legacy",
  }));
  assert.deepEqual(missing.discovery, { status: "unavailable", reason: "not_advertised", modelSource: null });
  assert.deepEqual(missing.models, []);
  assert.deepEqual(missing.permissionModes, { supported: [], selectable: [] });

  const fixed = resultJson(await callTool(deps, "get_agent_capabilities", {
    runnerId: "r1", agentId: "fixed",
  }));
  assert.deepEqual(fixed.discovery, { status: "available", modelSource: null });
  assert.deepEqual(fixed.models[0], {
    id: "fixed-model", hidden: false, efforts: [], effortSource: "none", configurableEffort: false,
  });
});

test("get_agent_capabilities treats the orchestrator-only ACP marker as session-negotiated discovery", async () => {
  const { deps } = makeDeps(() => ({
    status: 200,
    body: { runners: [{ runnerId: "r1", agents: [{
      id: "claude-acp",
      capabilities: {
        models: [], effortLevels: [], slashCommands: [], supportsImages: true, supportsApprovals: true,
        permissionModes: ["orchestrator"], elicitation: { orchestrator: ["none"] },
      },
    }] }] },
  }));
  const result = resultJson(await callTool(deps, "get_agent_capabilities", {
    runnerId: "r1", agentId: "claude-acp",
  }));
  assert.deepEqual(result.discovery, {
    status: "unavailable", reason: "session_negotiated", modelSource: null,
  });
  assert.deepEqual(result.models, []);
  assert.deepEqual(result.permissionModes, { supported: ["orchestrator"], selectable: ["orchestrator"] },
    "the marker still proves the orchestrator preset");
});

test("get_agent_capabilities fails closed for invisible installations and invalid bounds", async () => {
  const { deps, calls } = makeDeps(() => ({ status: 200, body: { runners: [] } }));
  const invisible = await callTool(deps, "get_agent_capabilities", { runnerId: "foreign", agentId: "codex" });
  assert.equal(invisible.isError, true);
  assert.match(resultText(invisible), /not found or not visible/u);
  assert.equal(calls.length, 1);

  for (const input of [{ offset: -1 }, { limit: 0 }, { limit: 101 }]) {
    const invalid = await callTool(deps, "get_agent_capabilities", {
      runnerId: "r1", agentId: "codex", ...input,
    });
    assert.equal(invalid.isError, true);
  }
  for (const input of [{ modelId: "gpt", offset: 1 }, { modelId: "gpt", limit: 1 }, { modelId: "gpt", includeHidden: true }]) {
    const invalid = await callTool(deps, "get_agent_capabilities", {
      runnerId: "r1", agentId: "codex", ...input,
    });
    assert.equal(invalid.isError, true);
    assert.match(resultText(invalid), /cannot be combined/u);
  }
  assert.equal(calls.length, 1, "invalid bounds are rejected before requesting visible runner metadata");
});

test("get_agent_capabilities reaches an exact installation beyond list display caps", async () => {
  const fillers = Array.from({ length: 100 }, (_, index) => ({
    runnerId: `filler-${index}`,
    agents: Array.from({ length: 100 }, (_unused, agentIndex) => ({ id: `agent-${agentIndex}` })),
  }));
  const { deps } = makeDeps(() => ({
    status: 200,
    body: { runners: [...fillers, {
      runnerId: "target-runner",
      agents: [...fillers[0]!.agents, {
        id: "target-agent",
        capabilities: { models: [{ id: "target-model" }], effortLevels: [] },
      }],
    }] },
  }));
  const result = resultJson(await callTool(deps, "get_agent_capabilities", {
    runnerId: "target-runner", agentId: "target-agent",
  }));
  assert.equal(result.models[0].id, "target-model");
});

test("get_agent_capabilities retrieves a large catalog completely through bounded pages", async () => {
  const catalog = Array.from({ length: 205 }, (_, index) => ({ id: `model-${String(index).padStart(3, "0")}` }));
  const { deps } = makeDeps(() => ({
    status: 200,
    body: { runners: [{
      runnerId: "r1",
      agents: [{ id: "codex", capabilities: { models: catalog, effortLevels: ["medium"] } }],
    }] },
  }));
  const ids: string[] = [];
  let offset = 0;
  for (;;) {
    const result = resultJson(await callTool(deps, "get_agent_capabilities", {
      runnerId: "r1", agentId: "codex", offset, limit: 100,
    }));
    assert.ok(result.models.length <= 100);
    ids.push(...result.models.map((model: { id: string }) => model.id));
    if (!result.page.truncated) break;
    assert.equal(typeof result.page.nextOffset, "number");
    offset = result.page.nextOffset;
  }
  assert.deepEqual(ids, catalog.map((model) => model.id));
});

test("child creation revalidates a pair after advisory capability discovery", async () => {
  const { deps, calls } = makeDeps((call) => call.url.endsWith("/api/runners")
    ? {
        status: 200,
        body: { runners: [{ runnerId: "r1", agents: [{
          id: "codex", capabilities: { models: [{ id: "gpt" }], effortLevels: ["high"] },
        }] }] },
      }
    : { status: 409, body: { error: "selected model and effort are no longer supported" } });
  deps.controlPlaneProtocolVersion = PROTOCOL_VERSION;
  await callTool(deps, "get_agent_capabilities", { runnerId: "r1", agentId: "codex" });
  const created = await callTool(deps, "create_session", {
    runnerId: "r1", agentId: "codex", workspaceId: "ws", model: "gpt", effort: "high",
  });
  assert.equal(created.isError, true);
  assert.match(resultText(created), /no longer supported/u);
  assert.deepEqual(calls.map((call) => [call.method, call.url]), [
    ["GET", `${CP_URL}/api/runners`],
    ["POST", `${CP_URL}/api/sessions`],
  ]);
});

test("a launch with no eligible account tells the agent what it can do, without naming accounts (#4353)", async () => {
  const { deps } = makeDeps(() => ({ status: 409, body: {
    error: "No Claude account in this machine's Priority Order can start this session.",
    code: "PROVIDER_ACCOUNT_CHOICE_REQUIRED",
    providerAccountSelection: {
      provider: "claude", mode: "priority", policyRevision: 2, refusal: "no_eligible_account",
      actions: ["choose_account", "wait"], retryAt: 1_800_000_000_000,
      candidates: [{ accountId: "person-example-com-1234", position: 1, eligible: false, reason: "usage_exhausted" }],
    },
  } }));
  const created = await callTool(deps, "create_session", { runnerId: "r1", agentId: "claude", workspaceId: "ws" });
  assert.equal(created.isError, true);
  const text = resultText(created);
  assert.match(text, /No Claude account/u);
  assert.match(text, /PROVIDER_ACCOUNT_CHOICE_REQUIRED refusal=no_eligible_account actions=choose_account, wait retryAt=2027-/u);
  assert.match(text, /get_provider_account_selection .*create_session providerAccountId .*--provider-account/u);
  assert.ok(!text.includes("person-example-com"), text);
});

test("an agent reads the accounts it could name as references, never as identifiers (#4353)", async () => {
  const { deps, calls } = makeDeps(() => ({ status: 200, body: {
    provider: "claude", mode: "priority", policyRevision: 2, status: "selected", source: "priority",
    accountId: "person-example-com-1234", enforcement: "enforced", generatedAt: 1,
    candidates: [{ accountId: "person-example-com-1234", position: 1, eligible: true, selected: true }],
    choices: [
      { accountRef: "acct:aaaaaaaaaaaaaaaa", position: 1, expected: true, canName: true },
      { accountRef: "acct:bbbbbbbbbbbbbbbb", position: 2, canName: false, reason: "signed_out" },
      { accountRef: "acct:cccccccccccccccc", position: null, canName: true, reason: "usage_exhausted", retryAt: 1_800_000_000_000, limitLabel: "Weekly" },
    ],
  } }));
  deps.controlPlaneProtocolVersion = PROTOCOL_VERSION;
  const read = await callTool(deps, "get_provider_account_selection", { runnerId: "r 1", agentId: "claude", workspaceId: "ws" });
  assert.equal(read.isError, undefined);
  assert.equal(calls[0]?.url, `${CP_URL}/api/runners/r%201/provider-account-selection?agentId=claude&workspaceId=ws`);
  const text = resultText(read);
  assert.ok(!text.includes("person-example-com"), text);
  const body = JSON.parse(text);
  assert.deepEqual(body.accounts, [
    { accountRef: "acct:aaaaaaaaaaaaaaaa", position: 1, expected: true, canName: true },
    { accountRef: "acct:bbbbbbbbbbbbbbbb", position: 2, canName: false, reason: "signed_out", because: "needs sign-in" },
    { accountRef: "acct:cccccccccccccccc", position: null, canName: true, reason: "usage_exhausted", because: "is at a usage limit",
      retryAt: new Date(1_800_000_000_000).toISOString(), limitLabel: "Weekly" },
  ]);
});

test("create_session carries a named account, and refuses it before sending to an older control plane (#4353)", async () => {
  const current = makeDeps(() => ({ status: 200, body: { id: "s_child", status: "queued", runnerId: "r1" } }));
  current.deps.controlPlaneProtocolVersion = PROTOCOL_VERSION;
  const created = await callTool(current.deps, "create_session", { runnerId: "r1", agentId: "claude", workspaceId: "ws", providerAccountId: "acct:aaaaaaaaaaaaaaaa" });
  assert.equal(created.isError, undefined, resultText(created));
  assert.equal((current.calls[0]?.body as { providerAccountId?: string })?.providerAccountId, "acct:aaaaaaaaaaaaaaaa");

  const older = makeDeps(() => ({ status: 200, body: {} }));
  older.deps.controlPlaneProtocolVersion = RUNNER_CAPABILITY_MIN_PROTOCOL.providerAccountAgentChoice - 1;
  const refused = await callTool(older.deps, "create_session", { runnerId: "r1", agentId: "claude", workspaceId: "ws", providerAccountId: "acct:aaaaaaaaaaaaaaaa" });
  assert.equal(refused.isError, true);
  assert.match(resultText(refused), /Choosing a provider account from an agent needs/u);
  assert.deepEqual(older.calls, [], "an older control plane can't silently ignore the choice, because it never receives it");

  const blank = await callTool(current.deps, "create_session", { runnerId: "r1", agentId: "claude", workspaceId: "ws", providerAccountId: "  " });
  assert.equal(blank.isError, true);
});

test("an agent hears that a plan wasn't checked only when it named a model under a policy (#4353)", async () => {
  const plain = makeDeps(() => ({ status: 200, body: { id: "s_child", status: "queued", runnerId: "r1", providerAccountSelection: { source: "priority" } } }));
  plain.deps.controlPlaneProtocolVersion = PROTOCOL_VERSION;
  const silent = resultText(await callTool(plain.deps, "create_session", { runnerId: "r1", agentId: "claude", workspaceId: "ws" }));
  assert.ok(!silent.includes("modelCompatibility"), silent);

  const named = makeDeps(() => ({ status: 200, body: { id: "s_child", status: "queued", runnerId: "r1", model: "m",
    providerAccountSelection: { source: "priority", modelCompatibility: "unknown" } } }));
  named.deps.controlPlaneProtocolVersion = PROTOCOL_VERSION;
  const told = resultJson(await callTool(named.deps, "create_session", { runnerId: "r1", agentId: "claude", workspaceId: "ws", model: "m" }));
  assert.equal(told.session.modelCompatibility, "unknown");
  assert.match(told.session.modelNote, /isn't known/u);
  assert.ok(!/checked|verified|compatible/u.test(told.session.modelNote), "the note doesn't imply a check happened");
});

test("list_sessions -> GET /api/sessions (+?archived=true), mapped with pendingApproval title only", async () => {
  const { deps, calls } = makeDeps(() => ({
    status: 200,
    body: {
      sessions: [
        {
          id: "s_1",
          projection: "summary",
          title: "work",
          status: "input_required",
          runnerId: "r1",
          workspaceId: "ws",
          agentId: "claude-code",
          maxChildSessions: 7,
          orchestratorPolicy: {
            version: 1,
            behavior: { childModel: "sol", childEffort: "high", maximumConcurrentChildren: 7, followUps: "recommend_only", completion: "retain" },
            delegation: { parentControl: "off", decisions: { implementation_question: "human", pr_merge: "human", merged_branch_deletion: "human", follow_up_issue_publication: "human", ui_evidence_approval: "human", review_round_extension: "human" } },
            sources: { behavior: { childModel: "user_default", childEffort: "user_default", maximumConcurrentChildren: "session_override", followUps: "user_default", completion: "user_default" }, delegation: { parentControl: "user_default", decisions: { implementation_question: "user_default", pr_merge: "user_default", merged_branch_deletion: "user_default", follow_up_issue_publication: "user_default", ui_evidence_approval: "user_default", review_round_extension: "user_default" } } },
          },
          liveChildCapacity: { limit: 7, occupied: 5, remaining: 2 },
          costUsd: 1.5,
          costBudgetUsd: 5,
          maxToolCalls: null,
          toolCallCount: 3,
          pendingApproval: { requestId: "req-1", title: "Bash: rm -rf", options: [] },
          preview: "should not leak",
          updatedAt: 42,
          archived: false,
        },
      ],
    },
  }));
  let result = await callTool(deps, "list_sessions");
  assert.equal(calls[0]!.url, `${CP_URL}/api/sessions`);
  const s = resultJson(result).sessions[0];
  assert.equal(s.pendingApproval, "Bash: rm -rf", "title only — no requestId to replay");
  assert.equal(s.costBudgetUsd, 5);
  assert.equal(s.maxChildSessions, 7);
  assert.deepEqual(s.liveChildCapacity, { limit: 7, occupied: 5, remaining: 2 });
  assert.equal(s.orchestratorPolicy.behavior.childModel, "sol",
    "the active campaign can inspect its immutable-at-creation policy and sources");
  assert.equal(s.preview, undefined);
  assert.equal(s.orchestratorCampaign, undefined,"campaign inventories are detail-only; get_session exposes them");

  result = await callTool(deps, "list_sessions", { archived: true });
  assert.equal(calls[1]!.url, `${CP_URL}/api/sessions?archived=true`);
});

test("list_sessions caps the array at 100 items", async () => {
  const sessions = Array.from({ length: 250 }, (_, i) => ({ id: `s_${i}`, title: "t", status: "idle" }));
  const { deps } = makeDeps(() => ({ status: 200, body: { sessions } }));
  const result = await callTool(deps, "list_sessions");
  assert.equal(resultJson(result).sessions.length, 100);
});

test("get_session and list_sessions report the runner admission blocker and what clears it", async () => {
  for (const [kind, guidance] of [["agent_quota", /provider slot/u], ["request_weight", /Machine owner.*capacity or weight/u]] as const) {
    const capacityWait = { kind, description: "Codex is waiting for admission", usedUnits: 2, limitUnits: 2,
      requiredUnits: 1, agentId: "codex" };
    const child = { id: "s_child", title: "Child", status: "queued", capacityWait };
    const { deps } = makeDeps((call) => ({ status: 200, body: call.url.endsWith("/sessions")
      ? { sessions: [child, { id: "s_idle", status: "idle" }] } : { session: child } }));
    const detail = resultJson(await callTool(deps, "get_session", { sessionId: child.id })).session;
    const { sessions: [summary, idle] } = resultJson(await callTool(deps, "list_sessions"));
    for (const session of [detail, summary]) {
      const { recoveryAction, ...blocker } = session.capacityWait ?? {};
      assert.deepEqual(blocker, capacityWait);
      assert.match(recoveryAction, guidance);
    }
    assert.equal(idle.capacityWait, undefined);
  }
});

test("get_session -> GET /api/sessions/:id", async () => {
  const { deps, calls } = makeDeps(() => ({ status: 200, body: { session: { id: "s_9", title: "x" } } }));
  const result = await callTool(deps, "get_session", { sessionId: "s_9" });
  assert.equal(calls[0]!.method, "GET");
  assert.equal(calls[0]!.url, `${CP_URL}/api/sessions/s_9`);
  assert.equal(resultJson(result).session.id, "s_9");
});

test("get_session distinguishes an unconfigured review snapshot from a legacy session and omits private settings", async () => {
  const snapshot = { reviewHarness: "codex", reviewModel: null, reviewEffort: "high",
    reviewRoundBudget: 4, configured: false, source: "system_default" };
  const child = { id: "s_child", reviewSettings: { reviewers: [] },
    reviewPolicy: { ...snapshot, allowSameFamily: true, reviewers: [] } };
  const { deps } = makeDeps(call => ({ status: 200, body: call.url.endsWith("/s_child")
    ? { session: child } : { sessions: [child] } }));
  const detail = resultJson(await callTool(deps, "get_session", { sessionId: child.id })).session;
  assert.deepEqual(detail.reviewPolicy, snapshot);
  assert.equal(Object.hasOwn(detail, "reviewSettings"), false);
  const summary = resultJson(await callTool(deps, "list_sessions", {})).sessions[0];
  assert.equal(Object.hasOwn(summary, "reviewPolicy"), false);

  for (const legacy of [{}, { reviewPolicy: null }]) {
    const { deps } = makeDeps(() => ({ status: 200, body: { session: { id: "legacy", ...legacy } } }));
    const session = resultJson(await callTool(deps, "get_session", { sessionId: "legacy" })).session;
    assert.equal(Object.hasOwn(session, "reviewPolicy"), false);
  }
});

test("campaign tools read policy state, deduplicate follow-ups, and verify exact reports", async () => {
  const campaign = {
    status: "waiting_human",
    policyRevision: 4,
    decisionOwners: { pr_merge: "human" },
    limits: { maximumConcurrentChildren: 3, occupied: 2, remaining: 1, costBudgetUsd: 5, maxToolCalls: 20 },
  };
  const { deps, calls } = makeDeps((call) => {
    if (call.url.endsWith("/orchestrator-campaign") && call.method === "GET") return { status: 200, body: campaign };
    if (call.url.endsWith("/follow-ups")) return { status: 201, body: { id: "followup_1", duplicate: true, executionDisposition: "duplicate_stop" } };
    if (call.url.endsWith("/verify-child")) return { status: 202, body: { campaign, child: { id: "s_child", archiveStatus: "stop_pending" } } };
    return { status: 404, body: { error: "unexpected" } };
  });
  deps.orchestrator = true;
  assert.deepEqual(resultJson(await callTool(deps, "get_campaign")).campaign, campaign);
  const followUp = resultJson(await callTool(deps, "record_campaign_follow_up", {
    originSessionId: "s_child", repository: "picoduck/wollipog", title: "Bounded Fix", recommendationKey: "key",
  })).followUp;
  assert.equal(followUp.duplicate, true);
  const verified = resultJson(await callTool(deps, "verify_campaign_child", {
    childSessionId: "s_child", reportEventSeq: 12, followUpsAccounted: true,
  }));
  assert.equal(verified.child.archiveStatus, "stop_pending");
  assert.deepEqual(calls[1]!.body, {
    originSessionId: "s_child", repository: "picoduck/wollipog", title: "Bounded Fix", recommendationKey: "key",
  });
  assert.deepEqual(calls[2]!.body, {
    childSessionId: "s_child", reportEventSeq: 12, followUpsAccounted: true,
  });
});

test("get_session redacts pendingApproval to its title and caps the preview (no requestId to replay)", async () => {
  const { deps } = makeDeps(() => ({
    status: 200,
    body: {
      session: {
        id: "s_9",
        title: "parked worker",
        status: "input_required",
        runnerId: "r1",
        workspaceId: "ws",
        agentId: "claude-code",
        driver: "claude-code",
        model: "opus",
        effort: "high",
        permissionMode: "default",
        useWorktree: true,
        worktreePath: "/repos/x/.agent-worktrees/s_9",
        workspaceName: "demo",
        agentName: "Claude Code",
        createdAt: 1,
        updatedAt: 2,
        lastEventAt: 3,
        messageCount: 4,
        tokensIn: 10,
        tokensOut: 20,
        costUsd: 0.5,
        liveUsage: { tokensIn: 3, tokensOut: 2, costUsd: 0.01 },
        // The credential a tool could one day replay against /approve — must never surface.
        pendingApproval: {
          requestId: "req-secret-77",
          title: "Bash: rm -rf /",
          options: [{ optionId: "allow", name: "Allow", kind: "allow_once" }],
        },
        preview: "p".repeat(2000),
      },
    },
  }));
  const result = await callTool(deps, "get_session", { sessionId: "s_9" });
  assert.equal(resultJson(result).session.model, "opus");
  assert.equal(resultJson(result).session.effort, "high");
  const text = resultText(result);
  assert.ok(!text.includes("req-secret-77"), "no requestId to replay");
  assert.ok(!text.includes("allow_once"), "no options array either");
  const s = resultJson(result).session;
  assert.equal(s.pendingApproval, "Bash: rm -rf /", "title only, like every other session-returning tool");
  assert.ok(s.preview.length <= 401, "preview capped at the line limit");
  // The whitelisted full-metadata extras survive the funnel.
  assert.equal(s.model, "opus");
  assert.equal(s.permissionMode, "default");
  assert.equal(s.worktreePath, "/repos/x/.agent-worktrees/s_9");
  assert.equal(s.workspaceName, "demo");
  assert.equal(s.messageCount, 4);
  assert.equal(s.tokensOut, 20);
  // Agents read the same token meanings people do (#3086): Claude's tokensIn leaves out cached input,
  // and a running turn's usage that no total includes yet is reported beside the totals.
  assert.equal(s.tokensInIncludesCachedInput, false);
  assert.deepEqual(s.liveUsage, { tokensIn: 3, tokensOut: 2, costUsd: 0.01 });
});

/** A control plane that serves `GET /api/sessions/:id` and the bounded events route
 * over `total` events, with a forward-hydrated cache holding the first `cached` of them. */
function eventsCp(
  total: number,
  options: {
    cached?: number | (() => number);
    eventEpoch?: number;
    text?: (seq: number) => string;
  } = {},
) {
  const events = Array.from({ length: total }, (_, i) => ({
    seq: i + 1,
    ts: 1000 + i,
    payload: { kind: "agent_message", text: options.text?.(i + 1) ?? `line ${i + 1}` },
  }));
  const eventEpoch = options.eventEpoch ?? 2;
  return makeDeps((call) => {
    const url = new URL(call.url);
    if (url.pathname === "/api/sessions/s_1") return { status: 200, body: { session: { id: "s_1", eventEpoch } } };
    assert.equal(url.pathname, "/api/sessions/s_1/events");
    const q = url.searchParams;
    const after = Number(q.get("after") ?? 0);
    assert.ok(q.has("limit"), "every events request stays bounded, including an incomplete cache");
    if (Number(q.get("eventEpoch")) !== eventEpoch) {
      return { status: 409, body: { error: "session event history was replaced", code: "stale_event_epoch", eventEpoch } };
    }
    const limit = Number(q.get("limit"));
    const cached = typeof options.cached === "function" ? options.cached() : options.cached ?? total;
    const cache = events.slice(0, cached);
    const cacheComplete = cached >= total;
    if (q.get("direction") === "backward") {
      return { status: 200, body: { events: cache.slice(-limit), eventEpoch, hasMoreOlder: cache.length > limit, cacheComplete } };
    }
    const rest = cache.filter((e) => e.seq > after);
    const page = rest.slice(0, limit);
    return {
      status: 200,
      body: { events: page, eventEpoch, nextAfter: page.at(-1)?.seq ?? after, hasMoreCached: rest.length > limit, cacheComplete },
    };
  });
}

const seqOf = (line: string) => Number(/^\((\d+)\)/.exec(line)![1]);

test("get_session_events: after/limit pages forward through a bounded read, 400-char line cap, lastSeq", async () => {
  const { deps, calls } = eventsCp(40, { text: (seq) => `line ${seq} ` + "x".repeat(1000) });
  const data = resultJson(await callTool(deps, "get_session_events", { sessionId: "s_1", after: 3, limit: 5 }));
  assert.equal(calls[0]!.url, `${CP_URL}/api/sessions/s_1`);
  assert.equal(calls[1]!.url, `${CP_URL}/api/sessions/s_1/events?after=3&limit=5&eventEpoch=2`);
  assert.equal(calls.length, 2, "one page never fetches the full history");
  assert.deepEqual(data.lines.map(seqOf), [4, 5, 6, 7, 8], "the first events after the cursor, ascending");
  assert.match(data.lines[0], /^\(4\) agent_message: line 4/);
  for (const line of data.lines) assert.ok(line.length <= 401, "capped at 400 chars (+ellipsis)");
  assert.equal(data.lastSeq, 8, "lastSeq is the last returned event");
  assert.equal(data.hasMore, true);
});

test("get_session_events: repeated after=lastSeq reads every event exactly once", async () => {
  const { deps } = eventsCp(23);
  const seen: number[] = [];
  let after = 0;
  let pages = 0;
  for (;;) {
    const data = resultJson(await callTool(deps, "get_session_events", { sessionId: "s_1", after, limit: 5 }));
    pages += 1;
    seen.push(...data.lines.map(seqOf));
    assert.equal(data.lastSeq, data.lines.length ? seqOf(data.lines.at(-1)) : after);
    after = data.lastSeq;
    if (!data.hasMore) break;
    assert.ok(pages < 10, "paging terminates");
  }
  assert.equal(pages, 5);
  assert.deepEqual(seen, Array.from({ length: 23 }, (_, i) => i + 1));
});

test("get_session_events: an empty page keeps the cursor and reports no more events", async () => {
  const { deps } = eventsCp(10);
  const data = resultJson(await callTool(deps, "get_session_events", { sessionId: "s_1", after: 10, limit: 5 }));
  assert.deepEqual(data, { lines: [], lastSeq: 10, hasMore: false, eventEpoch: 2 });
});

test("get_session_events without after reads the newest events through a bounded backward read", async () => {
  const { deps, calls } = eventsCp(40);
  const data = resultJson(await callTool(deps, "get_session_events", { sessionId: "s_1", limit: 5 }));
  assert.equal(calls[1]!.url, `${CP_URL}/api/sessions/s_1/events?direction=backward&limit=5&eventEpoch=2`);
  assert.deepEqual(data.lines.map(seqOf), [36, 37, 38, 39, 40]);
  assert.equal(data.lastSeq, 40, "the newest seq, ready to page forward for what happens next");
  assert.equal("hasMore" in data, false);

  const empty = eventsCp(0);
  const none = resultJson(await callTool(empty.deps, "get_session_events", { sessionId: "s_1" }));
  assert.equal(empty.calls[1]!.url, `${CP_URL}/api/sessions/s_1/events?direction=backward&limit=30&eventEpoch=2`);
  assert.deepEqual(none, { lines: [], lastSeq: 0, eventEpoch: 2 });
});

test("get_session_events returns bounded incomplete pages without a whole-history fallback", async () => {
  // The cache holds seq 1-12 of 30. A full forward page inside it is exact and stays bounded.
  const full = eventsCp(30, { cached: 12 });
  const inside = resultJson(await callTool(full.deps, "get_session_events", { sessionId: "s_1", after: 2, limit: 5 }));
  assert.deepEqual(inside.lines.map(seqOf), [3, 4, 5, 6, 7]);
  assert.equal(inside.hasMore, true);
  assert.equal(inside.historyIncomplete, true, "a full page from an incomplete cache still says so");
  assert.equal(full.calls.length, 2);

  // A short page at the cache edge is not the end of the log and returns without waiting.
  const edge = eventsCp(30, { cached: 12 });
  const past = resultJson(await callTool(edge.deps, "get_session_events", { sessionId: "s_1", after: 10, limit: 5 }));
  assert.equal(edge.calls.length, 2, "no unbounded fallback or hydration wait");
  assert.deepEqual(past.lines.map(seqOf), [11, 12], "the available events after the cursor");
  assert.equal(past.lastSeq, 12);
  assert.equal(past.hasMore, true);
  assert.equal(past.historyIncomplete, true);

  // The cached tail of an incomplete cache is an old prefix, never the newest events.
  const tail = eventsCp(30, { cached: 12 });
  const newest = resultJson(await callTool(tail.deps, "get_session_events", { sessionId: "s_1", limit: 3 }));
  assert.equal(tail.calls.length, 2);
  assert.deepEqual(newest.lines.map(seqOf), [10, 11, 12]);
  assert.equal(newest.historyIncomplete, true, "cached tail is explicitly incomplete");
});

test("get_session_events never reports the end of the log while hydration cannot finish", async () => {
  // The runner is offline: the cache holds seq 1-12 of 30 and the hydrating read cannot add more.
  const offline = eventsCp(30, { cached: 12 });
  const page = resultJson(await callTool(offline.deps, "get_session_events", { sessionId: "s_1", after: 10, limit: 5 }));
  assert.deepEqual(page.lines.map(seqOf), [11, 12]);
  assert.equal(page.lastSeq, 12);
  assert.equal(page.hasMore, true, "unread events exist beyond the cache");
  assert.equal(page.historyIncomplete, true);
  const drained = resultJson(await callTool(offline.deps, "get_session_events", { sessionId: "s_1", after: 12, limit: 5 }));
  assert.deepEqual(drained, { lines: [], lastSeq: 12, hasMore: true, historyIncomplete: true, eventEpoch: 2 });
  const newest = resultJson(await callTool(offline.deps, "get_session_events", { sessionId: "s_1", limit: 3 }));
  assert.equal(newest.historyIncomplete, true, "a stale cached tail is flagged");

  // Hydration completes between pages. The previous cursor resumes without losing or duplicating rows.
  let cached = 12;
  const online = eventsCp(14, { cached: () => cached });
  const start = resultJson(await callTool(online.deps, "get_session_events", { sessionId: "s_1", after: 10, limit: 5 }));
  assert.deepEqual(start.lines.map(seqOf), [11, 12]);
  assert.equal(start.historyIncomplete, true);
  cached = 14;
  const end = resultJson(await callTool(online.deps, "get_session_events", {
    sessionId: "s_1", after: start.lastSeq, eventEpoch: start.eventEpoch, limit: 5,
  }));
  assert.deepEqual(end, {
    lines: ["(13) agent_message: line 13", "(14) agent_message: line 14"],
    lastSeq: 14,
    hasMore: false,
    eventEpoch: 2,
  });
});

test("get_session_events retries once when the event history is replaced between reads", async () => {
  let epoch = 1;
  const events = [{ seq: 1, ts: 1, payload: { kind: "agent_message", text: "fresh" } }];
  const { deps, calls } = makeDeps((call) => {
    const url = new URL(call.url);
    if (url.pathname === "/api/sessions/s_1") return { status: 200, body: { session: { id: "s_1", eventEpoch: epoch++ } } };
    if (url.searchParams.get("eventEpoch") !== "2") return { status: 409, body: { error: "session event history was replaced" } };
    return { status: 200, body: { events, eventEpoch: 2, nextAfter: 1, hasMoreCached: false, cacheComplete: true } };
  });
  const data = resultJson(await callTool(deps, "get_session_events", { sessionId: "s_1", after: 0, limit: 5 }));
  assert.equal(calls.length, 4);
  assert.deepEqual(data, { lines: ["(1) agent_message: fresh"], lastSeq: 1, hasMore: false, eventEpoch: 2 });

  const stale = makeDeps((call) => new URL(call.url).pathname === "/api/sessions/s_1"
    ? { status: 200, body: { session: { id: "s_1", eventEpoch: 1 } } }
    : { status: 409, body: { error: "session event history was replaced" } });
  const result = await callTool(stale.deps, "get_session_events", { sessionId: "s_1", after: 0 });
  assert.equal(result.isError, true, "a second replacement is reported rather than retried forever");
  assert.equal(stale.calls.length, 4);
});

test("get_session_events fails instead of applying a cursor to a replaced history", async () => {
  // The caller's cursor came from epoch 1; the history has since been replaced (epoch 2).
  const { deps, calls } = eventsCp(30);
  const result = await callTool(deps, "get_session_events", { sessionId: "s_1", after: 10, limit: 5, eventEpoch: 1 });
  assert.equal(result.isError, true);
  assert.match(resultText(result), /history was replaced/);
  assert.equal(calls.length, 1, "a pinned epoch skips the metadata read and never retries");
  assert.equal(calls[0]!.url, `${CP_URL}/api/sessions/s_1/events?after=10&limit=5&eventEpoch=1`);

  const pinned = resultJson(await callTool(deps, "get_session_events", { sessionId: "s_1", after: 10, limit: 5, eventEpoch: 2 }));
  assert.deepEqual(pinned.lines.map(seqOf), [11, 12, 13, 14, 15]);
  assert.equal(pinned.eventEpoch, 2);

  const invalid = await callTool(deps, "get_session_events", { sessionId: "s_1", after: 10, eventEpoch: -1 });
  assert.equal(invalid.isError, true);
});

test("get_session_events reports a bounded page failure without an unpaged retry", async () => {
  const failing = makeDeps(() => ({ status: 500, body: { error: "database unavailable" } }));
  const unverified = await callTool(failing.deps, "get_session_events", { sessionId: "s_1", after: 10, limit: 5, eventEpoch: 2 });
  assert.equal(unverified.isError, true);
  assert.match(resultText(unverified), /database unavailable/);
  assert.equal(failing.calls.length, 1);
  assert.equal(failing.calls[0]!.url, `${CP_URL}/api/sessions/s_1/events?after=10&limit=5&eventEpoch=2`);
});

test("get_session_events pages forward against a control plane without bounded pages", async () => {
  const events = Array.from({ length: 20 }, (_, i) => ({ seq: i + 1, ts: i, payload: { kind: "agent_message", text: "t" } }));
  const { deps } = makeDeps((call) => new URL(call.url).pathname === "/api/sessions/s_1"
    ? { status: 200, body: { session: { id: "s_1" } } }
    : { status: 200, body: { events: events.filter((e) => e.seq > Number(new URL(call.url).searchParams.get("after") ?? 0)) } });
  const forward = resultJson(await callTool(deps, "get_session_events", { sessionId: "s_1", after: 4, limit: 3 }));
  assert.deepEqual(forward.lines.map(seqOf), [5, 6, 7]);
  assert.equal(forward.lastSeq, 7);
  assert.equal(forward.hasMore, true);
  const newest = resultJson(await callTool(deps, "get_session_events", { sessionId: "s_1", limit: 3 }));
  assert.deepEqual(newest.lines.map(seqOf), [18, 19, 20]);
});

test("worktree tools use the canonical routes and default to the calling session", async () => {
  const { deps, calls } = makeDeps(() => ({
    status: 200,
    body: {
      worktree: { id: "wt_1", path: "/repo/wt", branch: "fix/one", baseRef: "origin/main", source: "created" },
      session: { id: SELF_ID, status: "running", runnerId: "r1" },
      retirement: { status: "deferred", reason: "provider_active" },
    },
  }));
  deps.controlPlaneProtocolVersion = PROTOCOL_VERSION;
  await callTool(deps, "create_worktree", { branch: "fix/one", baseRef: "origin/main" });
  await callTool(deps, "attach_worktree", { sessionId: "s_child", path: "/repo/attached" });
  await callTool(deps, "select_worktree", { sessionId: "s_child", path: "/repo/wt" });
  const discarded = await callTool(deps, "discard_worktree", { sessionId: "s_child", path: "/repo/old" });
  assert.equal(calls[0]!.url, `${CP_URL}/api/sessions/${SELF_ID}/worktrees`);
  assert.deepEqual(calls[0]!.body, { branch: "fix/one", baseRef: "origin/main", progress: true });
  assert.equal(calls[1]!.url, `${CP_URL}/api/sessions/s_child/worktrees/attach`);
  assert.deepEqual(calls[1]!.body, { path: "/repo/attached" });
  assert.equal(calls[2]!.url, `${CP_URL}/api/sessions/s_child/worktrees/select`);
  assert.equal(calls[3]!.url, `${CP_URL}/api/sessions/s_child/worktrees/discard`);
  assert.deepEqual(calls[3]!.body, { path: "/repo/old" });
  assert.deepEqual(resultJson(discarded).retirement, { status: "deferred", reason: "provider_active" });
});

test("temporary creation sends only the calling member's coordinates and refuses a forged target (#4535)", async () => {
  const receipt = { id: "tbr_example", campaignId: "root", sessionId: SELF_ID, repository: "example/project",
    branch: "temporary/check", headSha: "a".repeat(40), createdAt: 1 };
  const { deps, calls } = makeDeps(() => ({ status: 200, body: receipt }));
  const input = { requestId: "create-1", branch: receipt.branch, headSha: receipt.headSha };
  const response = await callTool(deps, "create_temporary_branch", input);
  assert.deepEqual(resultJson(response), receipt);
  assert.equal(calls[0]!.url, `${CP_URL}/api/sessions/${SELF_ID}/temporary-branches`);
  assert.deepEqual(calls[0]!.body, input);
  assert.equal((await callTool(deps, "create_temporary_branch", { ...input, sessionId: "sibling" })).isError, true);
  assert.equal(calls.length, 1);
});

test("discard_worktree refuses peers that cannot report deferred retirement", async () => {
  const { deps, calls } = makeDeps();
  deps.controlPlaneProtocolVersion = RUNNER_CAPABILITY_MIN_PROTOCOL.sessionWorktreeRetirement - 1;
  const result = await callTool(deps, "discard_worktree", { path: "/repo/old" });
  assert.equal(result.isError, true);
  assert.deepEqual(resultJson(result), {
    error: "Managed worktree retirement needs a newer version of Wollipog. Update Wollipog before discarding a runner-owned worktree.",
    requiredControlPlaneProtocolVersion: RUNNER_CAPABILITY_MIN_PROTOCOL.sessionWorktreeRetirement,
    controlPlaneProtocolVersion: RUNNER_CAPABILITY_MIN_PROTOCOL.sessionWorktreeRetirement - 1,
  });
  assert.equal(calls.length, 0);
});

test("delete_worktree_refs targets only the calling session and relays the runner's result (#3316)", async () => {
  const { deps, calls } = makeDeps(() => ({
    status: 200,
    body: { session: { id: SELF_ID }, refDeletion: { worktreePath: "/repo/wt", deleted: ["CHERRY_PICK_HEAD"], absent: [] } },
  }));
  deps.controlPlaneProtocolVersion = PROTOCOL_VERSION;
  const oid = "a".repeat(40);
  const result = await callTool(deps, "delete_worktree_refs", { refs: [{ ref: "CHERRY_PICK_HEAD", oldOid: oid }] });
  assert.equal(calls[0]!.url, `${CP_URL}/api/sessions/${SELF_ID}/worktrees/delete-refs`);
  assert.deepEqual(calls[0]!.body, { refs: [{ ref: "CHERRY_PICK_HEAD", oldOid: oid }] });
  assert.deepEqual(resultJson(result), { worktreePath: "/repo/wt", deleted: ["CHERRY_PICK_HEAD"], absent: [] });
  await callTool(deps, "delete_worktree_refs", { path: "/repo/second", refs: [{ ref: "AUTO_MERGE", oldOid: oid }] });
  assert.deepEqual(calls[1]!.body, { path: "/repo/second", refs: [{ ref: "AUTO_MERGE", oldOid: oid }] });
  const tool = TOOLS.find((entry) => entry.name === "delete_worktree_refs")!;
  assert.equal((tool.inputSchema.properties as Record<string, unknown>).sessionId, undefined,
    "the tool cannot name another session");
});

test("delete_worktree_refs refuses a control plane that predates it", async () => {
  const { deps, calls } = makeDeps();
  deps.controlPlaneProtocolVersion = RUNNER_CAPABILITY_MIN_PROTOCOL.sessionWorktreeRefDeletion - 1;
  const result = await callTool(deps, "delete_worktree_refs", { refs: [{ ref: "CHERRY_PICK_HEAD", oldOid: "a".repeat(40) }] });
  assert.equal(result.isError, true);
  assert.deepEqual(resultJson(result), {
    error: "Runner-managed ref deletion needs a newer version of Wollipog. Update Wollipog before asking the runner to delete this session's refs.",
    requiredControlPlaneProtocolVersion: RUNNER_CAPABILITY_MIN_PROTOCOL.sessionWorktreeRefDeletion,
    controlPlaneProtocolVersion: RUNNER_CAPABILITY_MIN_PROTOCOL.sessionWorktreeRefDeletion - 1,
  });
  assert.equal(calls.length, 0);
});

test("discard_worktree relays a legacy runner's explicit non-replaying refusal to the agent", async () => {
  const { deps } = makeDeps(() => ({
    status: 409,
    body: {
      error: "worktree retained: the worktree is still handling a provider turn or queued input — " +
        "no retirement was recorded, so this refusal will not replay on its own. Retry the discard " +
        "once the session's provider has exited. This machine needs a newer runner for deferred " +
        "worktree retirement. Update and restart the runner.",
      retirement: { status: "unsupported", reason: "legacy_runner" },
      requiredRunnerProtocolVersion: 159,
      runnerProtocolVersion: 158,
    },
  }));
  deps.controlPlaneProtocolVersion = PROTOCOL_VERSION;
  const result = await callTool(deps, "discard_worktree", { sessionId: "s_child", path: "/repo/old" });
  assert.equal(result.isError, true);
  assert.match(resultText(result), /will not replay on its own/);
  assert.match(resultText(result), /Retry the discard once the session's provider has exited/);
});

test("create_worktree can finish after the ordinary control-plane request deadline", async () => {
  const { deps } = makeDeps();
  deps.requestTimeoutMs = 1;
  deps.fetch = async (_url, init) => {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(resolve, 20);
      init?.signal?.addEventListener("abort", () => {
        clearTimeout(timer);
        reject(init.signal!.reason);
      }, { once: true });
    });
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        worktree: { id: "wt_slow", path: "/repo/slow", branch: "fix/slow", source: "created" },
        session: { id: SELF_ID, status: "running", runnerId: "r1" },
      }),
    };
  };

  const result = await callTool(deps, "create_worktree", { branch: "fix/slow" });

  assert.equal(result.isError, undefined);
  assert.equal(resultJson(result).worktree.id, "wt_slow");
});

test("create_worktree polls the same coordinates while a progress-aware operation is healthy", async () => {
  let attempt = 0;
  const { deps, calls } = makeDeps(() => {
    attempt += 1;
    if (attempt < 3) {
      return { status: 202, body: { operation: { id: "worktree_1", status: "in_progress", phase: "fetching_remote" } } };
    }
    return {
      status: 200,
      body: {
        operation: { id: "worktree_1", status: "completed" },
        worktree: { id: "wt_1", path: "/repo/wt", branch: "fix/one", source: "created" },
        session: { id: SELF_ID, status: "running", runnerId: "r1" },
      },
    };
  });
  const sleeps: number[] = [];
  deps.sleep = async (milliseconds) => { sleeps.push(milliseconds); };

  const result = await callTool(deps, "create_worktree", { branch: "fix/one", baseRef: "origin/main" });

  assert.equal(result.isError, undefined);
  assert.equal(resultJson(result).worktree.id, "wt_1");
  assert.deepEqual(sleeps, [1_000, 1_000]);
  assert.equal(calls.length, 3);
  assert.ok(calls.every((call) => call.url === `${CP_URL}/api/sessions/${SELF_ID}/worktrees`));
  assert.ok(calls.every((call) => JSON.stringify(call.body) === JSON.stringify(calls[0]!.body)));
});

test("cancelling an acknowledged create_worktree reports that the operation may still complete", async () => {
  const controller = new AbortController();
  const { deps, calls } = makeDeps(() => ({
    status: 202,
    body: { operation: { id: "worktree_acknowledged", status: "in_progress", phase: "materializing" } },
  }));
  deps.signal = controller.signal;
  deps.sleep = () => new Promise(() => {});

  const pending = callTool(deps, "create_worktree", { branch: "fix/cancelled-after-ack" });
  for (let index = 0; index < 50 && calls.length === 0; index += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  controller.abort();
  const result = await pending;

  assert.equal(result.isError, true);
  assert.equal(resultJson(result).outcome, "unknown");
  assert.match(resultJson(result).error, /acknowledged the worktree operation.*may still complete.*git worktree list/u);
  assert.equal(calls.length, 1, "cancellation does not resubmit an already acknowledged operation");
});

test("create_worktree distinguishes losing the runner result from a confirmed runner refusal", async () => {
  for (const [status, message, outcome] of [
    [502, "runner request timed out", "unknown"],
    [409, "runner did not respond in time", "unknown"],
    [409, "invalid branch name", "refused"],
  ] as const) {
    let attempt = 0;
    const { deps } = makeDeps(() => ++attempt === 1
      ? { status: 202, body: { operation: { id: "worktree_1", status: "in_progress" } } }
      : { status, body: { operation: { id: "worktree_1", status: "failed", error: message }, error: message } });
    deps.sleep = async () => {};

    const result = await callTool(deps, "create_worktree", { branch: "fix/stalled" });

    assert.equal(result.isError, true);
    if (outcome === "unknown") {
      assert.equal(resultJson(result).outcome, "unknown");
      assert.ok(resultJson(result).error.includes(message));
      assert.match(resultJson(result).error, /git worktree list/u);
    } else {
      assert.equal(resultText(result), "HTTP 409: invalid branch name");
    }
  }
});

test("cancelling before the first create_worktree request is sent reports cancellation", async () => {
  const { deps } = makeDeps();
  const controller = new AbortController();
  deps.signal = controller.signal;
  deps.fetch = async () => {
    controller.abort();
    throw new AgentControlRelayNotSentError("Agent Control relay request aborted");
  };
  const result = await callTool(deps, "create_worktree", { branch: "fix/cancelled-before-send" });
  assert.equal(result.isError, true);
  assert.equal(resultText(result), "request cancelled");
});

test("create_worktree reports unknown when its first response is lost after creation", async () => {
  const { deps } = makeDeps();
  let created = false;
  deps.fetch = async () => {
    assert.equal(created, false, "the request is never automatically replayed after losing its reply");
    created = true;
    throw new Error("Agent Control relay closed without a response");
  };

  const result = await callTool(deps, "create_worktree", { branch: "fix/lost-reply" });

  assert.equal(created, true);
  assert.equal(result.isError, true);
  assert.equal(resultJson(result).outcome, "unknown");
  assert.match(resultJson(result).error, /relay closed without a response.*git worktree list/u);
});

test("an exact-session MCP credential cannot manage another session's worktrees", async () => {
  const { deps, calls } = makeDeps();
  deps.actorHeader = WOLLIPOG_AGENT_ACTOR_SESSION_HEADER;
  const result = await callTool(deps, "create_worktree", { sessionId: "s_other", branch: "fix/other" });
  assert.equal(result.isError, true);
  assert.match(resultText(result), /only its own worktrees/);
  assert.equal(calls.length, 0);
});

test("create_session asks for a worktree by default and honours an explicit opt-out", async () => {
  const { deps, calls } = makeDeps(() => ({ status: 201, body: { id: "s_new", title: "t", status: "queued", runnerId: "r1" } }));
  await callTool(deps, "create_session", { runnerId: "r1", agentId: "claude-code", workspaceId: "ws" });
  // A child started in the primary checkout has no branch, so every Git surface goes blind to it.
  assert.equal(calls[0]!.body.useWorktree, true);
  await callTool(deps, "create_session", {
    runnerId: "r1", agentId: "claude-code", workspaceId: "ws", useWorktree: false,
  });
  assert.equal(calls[1]!.body.useWorktree, false, "an explicit opt-out keeps the in-place behavior");
});

test("attach_worktree reports the platform-isolation boundary the runner returned", async () => {
  const { deps } = makeDeps(() => ({
    status: 200,
    body: {
      worktree: { id: "wt_1", path: "/repos-worktrees/example", branch: "fix/example", source: "attached" },
      session: { id: SELF_ID, status: "running", runnerId: "r1" },
      isolation: { writableNow: false, writableAtNextLaunch: true },
    },
  }));
  const attached = resultJson(await callTool(deps, "attach_worktree", { path: "/repos-worktrees/example" }));
  assert.equal(attached.isolation.writableNow, false);
  assert.equal(attached.isolation.writableAtNextLaunch, true);
  assert.equal(attached.isolation.continuesAfterRelaunch, false);
  assert.match(attached.isolation.nextStep, /next prompt to the session then runs in this worktree/);
  // A pre-v133 runner reports nothing, and the tool says unknown rather than inventing a claim.
  const { deps: older } = makeDeps(() => ({
    status: 200,
    body: {
      worktree: { id: "wt_1", path: "/repos-worktrees/example", branch: "fix/example", source: "attached" },
      session: { id: SELF_ID, status: "running", runnerId: "r1" },
    },
  }));
  const legacy = resultJson(await callTool(older, "attach_worktree", { path: "/repos-worktrees/example" }));
  assert.equal(legacy.isolation, null);
});

test("every worktree switch tells the agent to end its turn when the work continues after the relaunch (#3810)", async () => {
  const worktree = { id: "wt_1", path: "/worktrees/example", branch: "fix/example", source: "created" };
  const session = { id: SELF_ID, status: "running", runnerId: "r1" };
  const { deps } = makeDeps(() => ({
    status: 200,
    body: {
      operation: { id: "op_1", status: "completed" }, worktree, session,
      isolation: { writableNow: false, writableAtNextLaunch: true, continuesAfterRelaunch: true },
    },
  }));
  for (const [tool, input] of [
    ["create_worktree", { branch: "fix/example" }],
    ["select_worktree", { path: "/worktrees/example" }],
    ["attach_worktree", { path: "/worktrees/example" }],
  ] as const) {
    const result = resultJson(await callTool(deps, tool, input));
    assert.equal(result.isolation.continuesAfterRelaunch, true, tool);
    assert.match(result.isolation.nextStep, /End your turn now/, tool);
    assert.match(result.isolation.nextStep, /do not ask the user to send a message/, tool);
  }
  // Folder-bound providers still replace the conversation when the worktree is writable.
  const { deps: handoff } = makeDeps(() => ({
    status: 200,
    body: { worktree, session, isolation: { writableNow: true, writableAtNextLaunch: true, continuesAfterRelaunch: true } },
  }));
  const moved = resultJson(await callTool(handoff, "select_worktree", { path: worktree.path }));
  assert.equal(moved.isolation.writableNow, true);
  assert.match(moved.isolation.nextStep, /End your turn now/);
  assert.doesNotMatch(moved.isolation.nextStep, /cannot write/);
  // A writable worktree without a conversation change needs no next step.
  const { deps: writable } = makeDeps(() => ({
    status: 200,
    body: { worktree, session, isolation: { writableNow: true, writableAtNextLaunch: true } },
  }));
  const result = resultJson(await callTool(writable, "select_worktree", { path: "/worktrees/example" }));
  assert.deepEqual(result.isolation, { writableNow: true, writableAtNextLaunch: true, continuesAfterRelaunch: false });
});

test("create_session applies model and effort in the original create request and reports the effective pair", async () => {
  const { deps, calls } = makeDeps((call) => call.url.endsWith("/api/compatibility")
    ? { status: 200, body: { protocolVersion: PROTOCOL_VERSION } }
    : {
        status: 201,
        body: { id: "s_new", title: "t", status: "queued", runnerId: "r1", model: "opus", effort: "high" },
      });
  const result = await callTool(deps, "create_session", {
    runnerId: "r1",
    agentId: "claude-code",
    workspaceId: "ws",
    prompt: "fix the flaky test",
    title: "flaky fix",
    useWorktree: true,
    model: "opus",
    effort: "high",
    permissionMode: "acceptEdits",
  });
  assert.equal(calls.length, 2, "compatibility is proven before the one atomic create call");
  assert.equal(calls[0]!.method, "GET");
  assert.equal(calls[0]!.url, `${CP_URL}/api/compatibility`);
  assert.equal(calls[1]!.method, "POST");
  assert.equal(calls[1]!.url, `${CP_URL}/api/sessions`);
  assert.deepEqual(calls[1]!.body, {
    runnerId: "r1",
    agentId: "claude-code",
    workspaceId: "ws",
    title: "flaky fix",
    prompt: "fix the flaky test",
    useWorktree: true,
    config: { model: "opus", effort: "high", permissionMode: "acceptEdits" },
  });
  assert.equal(resultJson(result).session.id, "s_new");
  assert.equal(resultJson(result).session.model, "opus");
  assert.equal(resultJson(result).session.effort, "high");
  assert.equal(resultJson(result).session.costBudgetUsd, null);
  assert.equal(resultJson(result).session.maxToolCalls, null);
});

test("two child sessions can compare the same prompt with independent agents, models, efforts and accounts", async () => {
  const { deps, calls } = makeDeps(() => ({
    status: 201,
    body: { id: "s_comparison_child", status: "queued", runnerId: "r1" },
  }));
  deps.controlPlaneProtocolVersion = PROTOCOL_VERSION;
  const prompt = "Compare two retry strategies and report your test results.";
  const candidates = [
    { agentId: "claude", model: "opus", effort: "high", providerAccountId: "acct:aaaaaaaaaaaaaaaa" },
    { agentId: "codex", model: "sol", effort: "medium", providerAccountId: "acct:bbbbbbbbbbbbbbbb" },
  ];
  for (const candidate of candidates) {
    const created = await callTool(deps, "create_session", { runnerId: "r1", workspaceId: "ws", prompt, ...candidate });
    assert.equal(created.isError, undefined, resultText(created));
  }
  assert.deepEqual(calls.map(({ method, url, body }) => ({ method, url, body })),
    candidates.map(({ agentId, model, effort, providerAccountId }) => ({
      method: "POST", url: `${CP_URL}/api/sessions`,
      body: { runnerId: "r1", workspaceId: "ws", agentId, prompt, useWorktree: true, providerAccountId, config: { model, effort } },
    })));
});

test("create_session fails closed on explicit effort with an older control plane and preserves omitted-effort creation", async () => {
  const older = makeDeps(() => ({
    status: 200,
    body: { protocolVersion: RUNNER_CAPABILITY_MIN_PROTOCOL.sessionAgentControlReasoningEffort - 1 },
  }));
  const rejected = await callTool(older.deps, "create_session", {
    runnerId: "r1", agentId: "claude-code", workspaceId: "ws", model: "opus", effort: "high",
  });
  assert.equal(rejected.isError, true);
  assert.deepEqual(resultJson(rejected), {
    error: "Reasoning effort selection needs a newer version of Wollipog. Update Wollipog, or omit effort to keep the default.",
    requiredControlPlaneProtocolVersion: RUNNER_CAPABILITY_MIN_PROTOCOL.sessionAgentControlReasoningEffort,
    controlPlaneProtocolVersion: RUNNER_CAPABILITY_MIN_PROTOCOL.sessionAgentControlReasoningEffort - 1,
  });
  assert.equal(older.calls.length, 1);
  assert.equal(older.calls[0]!.url, `${CP_URL}/api/compatibility`);

  const omitted = makeDeps(() => ({
    status: 201, body: { id: "s_default", title: "t", status: "queued", runnerId: "r1" },
  }));
  const created = await callTool(omitted.deps, "create_session", {
    runnerId: "r1", agentId: "claude-code", workspaceId: "ws", model: "opus",
  });
  assert.equal(created.isError, undefined);
  assert.equal(omitted.calls.length, 1);
  assert.deepEqual((omitted.calls[0]!.body as { config: unknown }).config, { model: "opus" });
});

test("create_session sends a campaign work item only to a v220 control plane and reports the recorded attempt (#3106)", async () => {
  const args = { runnerId: "r1", agentId: "claude-code", workspaceId: "ws", prompt: "Deliver it", campaignWorkItemId: "cwi_item" };
  const older = makeDeps(() => ({
    status: 200, body: { protocolVersion: RUNNER_CAPABILITY_MIN_PROTOCOL.campaignWorkItemAtCreation - 1 },
  }));
  const rejected = await callTool(older.deps, "create_session", args);
  assert.equal(rejected.isError, true);
  assert.deepEqual(resultJson(rejected), {
    error: "Naming a campaign work item at child creation needs a newer version of Wollipog. Update Wollipog and try again; no child was created.",
    requiredControlPlaneProtocolVersion: RUNNER_CAPABILITY_MIN_PROTOCOL.campaignWorkItemAtCreation,
    controlPlaneProtocolVersion: RUNNER_CAPABILITY_MIN_PROTOCOL.campaignWorkItemAtCreation - 1,
  });
  assert.deepEqual(older.calls.map((call) => call.url), [`${CP_URL}/api/compatibility`],
    "an older control plane would ignore the item, so nothing is sent");

  const unverifiable = makeDeps(() => ({ status: 503, body: { error: "unavailable" } }));
  assert.equal((await callTool(unverifiable.deps, "create_session", args)).isError, true);
  assert.equal(unverifiable.calls.length, 1, "unknown compatibility refuses too");

  const membership = { campaignSessionId: "s_root", currentWorkItemId: "cwi_item", currentAttemptId: "catt_1" };
  const current = makeDeps((call) => call.url.endsWith("/api/compatibility")
    ? { status: 200, body: { protocolVersion: PROTOCOL_VERSION } }
    : { status: 201, body: { id: "s_new", title: "t", status: "starting", runnerId: "r1", campaignMembership: membership } });
  const created = await callTool(current.deps, "create_session", args);
  assert.equal(created.isError, undefined);
  assert.equal((current.calls[1]!.body as { campaignWorkItemId?: string }).campaignWorkItemId, "cwi_item");
  assert.deepEqual(resultJson(created).session.campaignMembership, membership);

  for (const campaignWorkItemId of ["", "  ", 7]) {
    const blank = makeDeps(() => assert.fail("no request"));
    assert.equal((await callTool(blank.deps, "create_session", { ...args, campaignWorkItemId })).isError, true);
  }
});

test("create_session polls an exact pending spawn approval until it can create the child", async () => {
  let attempts = 0;
  const { deps, calls } = makeDeps((call) => call.url.endsWith("/api/compatibility")
    ? { status: 200, body: { protocolVersion: 185, spawnApprovalAbandonmentMs: 600_000 } }
    : ++attempts === 1
      ? { status: 428, body: { error: "Child creation requires approval" } }
      : { status: 201, body: { id: "s_child", parentSessionId: SELF_ID } });
  const sleeps: number[] = [];
  deps.sleep = async (ms) => { sleeps.push(ms); };
  const result = await callTool(deps, "create_session", {
    runnerId: "r1", agentId: "claude-code", workspaceId: "workspace",
  });
  assert.equal(result.isError, undefined);
  assert.equal(resultJson(result).session.id, "s_child");
  const creates = calls.filter((call) => call.method === "POST");
  assert.equal(creates.length, 2);
  assert.deepEqual(creates[0]!.body, creates[1]!.body);
  assert.deepEqual(sleeps, [1000]);
});

test("create tools return the control plane's retry instruction when an approval outlives the poll window", async () => {
  const pending = `Child creation requires approval in parent session ${SELF_ID} (request spawn_abc). ` +
    "Retry the same request after approval.";
  const cases = [
    { name: "create_session", args: { runnerId: "r1", agentId: "claude-code", workspaceId: "workspace" }, created: { id: "s_child" } },
  ];
  // Each control plane generation answers the fence probe differently: a newer one publishes the
  // spawn fence it enforces; an older one (or one that cannot be reached) enforces the 30 s hook
  // fence, so the note must keep quoting that.
  const hookFence = /Do not wait for the approval first: if no identical request arrives within 30 s, the approval is withdrawn as abandoned\.$/;
  const controlPlanes = [
    { label: "newer", compatibility: { status: 200, body: { protocolVersion: 185, spawnApprovalAbandonmentMs: 600_000 } },
      withdrawal: /Do not wait for the approval first or end your turn: the approval is withdrawn as abandoned if no identical request arrives within 600 s, and shortly after this session's turn ends\.$/ },
    { label: "older", compatibility: { status: 200, body: { protocolVersion: 185 } }, withdrawal: hookFence },
    { label: "unreachable", compatibility: { status: 503, body: { error: "unavailable" } }, withdrawal: hookFence },
    { label: "malformed", compatibility: { status: 200, body: { protocolVersion: 185, spawnApprovalAbandonmentMs: "600000" } },
      withdrawal: hookFence },
  ];
  for (const controlPlane of controlPlanes) {
    for (const { name, args, created } of cases) {
      const label = `${name} against a ${controlPlane.label} control plane`;
      let approved = false;
      let clock = 0;
      const { deps, calls } = makeDeps((call) => call.url.endsWith("/api/compatibility")
        ? controlPlane.compatibility
        : approved
          ? { status: 201, body: created }
          : { status: 428, body: { error: pending } });
      deps.now = () => clock;
      deps.sleep = async (ms) => { clock += ms; };

      const result = await callTool(deps, name, args);
      assert.equal(result.isError, true, label);
      const text = resultText(result);
      assert.ok(text.startsWith(`HTTP 428: ${pending}`), `${label} surfaces the control plane text: ${text}`);
      assert.match(text, new RegExp(`As your next action, repeat the same ${name} call`), label);
      assert.match(text, controlPlane.withdrawal, label);
      assert.equal(text.includes("wollipog session create"), name === "create_session", label);
      assert.match(TOOLS.find((tool) => tool.name === name)!.description,
        /stating how long the control plane keeps it pending between calls; repeat the identical call promptly, without ending your turn/, label);
      assert.ok(clock <= SPAWN_APPROVAL_POLL_WINDOW_MS, `${label} returned within the window`);
      const creates = () => calls.filter((call) => call.method === "POST");
      assert.equal(creates().length, SPAWN_APPROVAL_POLL_WINDOW_MS / 1000 + 1, label);
      const probes = calls.filter((call) => call.url === `${CP_URL}/api/compatibility`);
      assert.equal(probes.length, 1, `${label} probes the fence once`);
      assert.equal(calls.length, creates().length + 1, label);
      assert.equal(probes[0]!.method, "GET", label);
      assert.equal(probes[0]!.headers[WOLLIPOG_AGENT_ACTOR_SESSION_HEADER], SELF_ID, `${label} probes as the calling session`);
      const polled = calls.length;

      approved = true;
      const retried = await callTool(deps, name, args);
      assert.equal(retried.isError, undefined, label);
      assert.equal(calls.length, polled + 1, `${label} creates on the identical retry without probing`);
      assert.deepEqual(creates().map((call) => call.body), Array(creates().length).fill(creates()[0]!.body), label);
    }
  }
});

test("create_session arms budgets before the initial prompt can execute", async () => {
  const { deps, calls } = makeDeps(() => ({
    status: 201, body: { id: "s_new", parentSessionId: SELF_ID, costBudgetUsd: 5, maxToolCalls: 40 },
  }));
  const result = await callTool(deps, "create_session", {
    runnerId: "r1",
    agentId: "claude-code",
    workspacePath: "/repos/x",
    model: "opus",
    costBudgetUsd: 5,
    maxToolCalls: 40,
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.method, "POST");
  assert.equal(calls[0]!.url, `${CP_URL}/api/sessions`);
  assert.deepEqual((calls[0]!.body as any).config, { model: "opus", costBudgetUsd: 5, maxToolCalls: 40 });
  assert.equal(resultJson(result).session.costBudgetUsd, 5);
  assert.equal(resultJson(result).session.maxToolCalls, 40);
  assert.equal(resultJson(result).session.parentSessionId, SELF_ID);
  const description = TOOLS.find((tool) => tool.name === "create_session")!.description;
  assert.match(description, /Omitted cost and tool-call limits remain unlimited/);
  assert.match(description, /explicit 0 opts out/);
  assert.match(description, /value or null \(none\)/);
});

test("prompt_session -> POST /api/sessions/:id/prompt {text}", async () => {
  const { deps, calls } = makeDeps(() => ({ status: 200, body: { id: "s_2", status: "running" } }));
  await callTool(deps, "prompt_session", { sessionId: "s_2", text: "carry on" });
  assert.equal(calls[0]!.method, "POST");
  assert.equal(calls[0]!.url, `${CP_URL}/api/sessions/s_2/prompt`);
  assert.deepEqual(calls[0]!.body, { text: "carry on" });
});

test("steering tools expose exact receipts and preserve pending resolution without retrying", async () => {
  const attempt = { submissionId: "sub /1", state: "uncertain", text: "recover",
    resolution: { action: "queue_again", state: "pending" } };
  const { deps, calls } = makeDeps((call) => ({ status: call.method === "POST" ? 202 : 200,
    body: call.method === "POST" ? attempt : call.url.endsWith("/steering") ? { attempts: [attempt] } : { attempt } }));
  deps.orchestrator = true;
  const listed = await callTool(deps, "list_steering_attempts", { sessionId: "s_child" });
  assert.deepEqual(resultJson(listed), { attempts: [attempt] });
  const read = await callTool(deps, "get_steering_attempt", { sessionId: "s_child", submissionId: "sub /1" });
  assert.deepEqual(resultJson(read), { attempt });
  assert.equal(calls[1]!.url, `${CP_URL}/api/sessions/s_child/steering/sub%20%2F1`);
  const resolved = await callTool(deps, "resolve_steering_attempt", { sessionId: "s_child", submissionId: "sub /1", action: "queue_again" });
  assert.deepEqual(resultJson(resolved), { attempt });
  assert.equal(calls[2]!.url, `${CP_URL}/api/sessions/s_child/steering/sub%20%2F1/resolve`);
  assert.deepEqual(calls[2]!.body, { action: "queue_again" });
  assert.equal(calls.filter((call) => call.method === "POST").length, 1);
  for (const name of ["list_steering_attempts", "get_steering_attempt", "resolve_steering_attempt"]) {
    assert.equal((await callTool(deps, name, { sessionId: SELF_ID, submissionId: "sub", action: "dismiss" })).isError, true);
    assert.equal((await callTool(deps, name, {})).isError, true);
  }
  assert.equal((await callTool(deps, "resolve_steering_attempt", { sessionId: "s_child", submissionId: "sub", action: "retry" })).isError, true);
  assert.equal(calls.length, 3, "invalid requests never reach the control plane");
  const denied = makeDeps(() => ({ status: 404, body: { error: "session not found" } }));
  for (const name of ["list_steering_attempts", "get_steering_attempt", "resolve_steering_attempt"]) {
    assert.match(resultText(await callTool(denied.deps, name, { sessionId: "outside", submissionId: "sub", action: "dismiss" })), /HTTP 404: session not found/);
  }
});

test("prompt_session reports the uncertain steering receipt instead of silently dropping it", async () => {
  const attempts = [{ submissionId: "exact-submission", state: "uncertain", text: "continue" }];
  const { deps } = makeDeps(() => ({ status: 200, body: { id: "s_child", steeringAttempts: attempts,
    promptDelivery: { lane: "steered", detail: "Resolve the steering attempt rather than resending" } } }));
  const result = resultJson(await callTool(deps, "prompt_session", { sessionId: "s_child", text: "continue" }));
  assert.deepEqual(result.steeringAttempts, attempts);
  assert.equal(result.delivery.lane, "steered");
});

test("stop_session -> POST /api/sessions/:id/stop", async () => {
  const { deps, calls } = makeDeps(() => ({ status: 200, body: { id: "s_2", status: "stopped" } }));
  await callTool(deps, "stop_session", { sessionId: "s_2" });
  assert.equal(calls[0]!.method, "POST");
  assert.equal(calls[0]!.url, `${CP_URL}/api/sessions/s_2/stop`);
});

test("handoff_session_result sends the exact revision and preserves compact result facts", async () => {
  const attention = { version: 1, humanActions: [], meaningfulAt: 1,
    result: { revision: "r1", at: 1, owner: "human" }, acknowledgedRevision: null };
  const { deps, calls } = makeDeps(() => ({ status: 200, body: { handedOff: true, session: { id: "child", attention } } }));
  const response = await callTool(deps, "handoff_session_result", { sessionId: "child", revision: "r1" });
  assert.deepEqual(calls[0]!.body, { revision: "r1" });
  assert.equal(calls[0]!.url, `${CP_URL}/api/sessions/child/result/handoff`);
  assert.deepEqual(JSON.parse(resultText(response)).session.attention, attention);
  calls.length = 0;
  assert.equal((await callTool(deps, "handoff_session_result", { sessionId: SELF_ID, revision: "r1" })).isError, true);
  assert.equal(calls.length, 0);
});

test("stop_background_job -> POST /api/sessions/:id/background-jobs/:jobId/stop, and refuses its own session (#1780)", async () => {
  const { deps, calls } = makeDeps((call) => call.url.endsWith("/api/compatibility")
    ? { status: 200, body: { protocolVersion: 190 } }
    : { status: 200, body: { sessionId: "s_child", jobId: "b 1/x", outcome: "stopped", terminalStatus: "killed" } });
  deps.orchestrator = true;
  const result = await callTool(deps, "stop_background_job", { sessionId: "s_child", jobId: "b 1/x" });
  assert.equal(result.isError, undefined);
  const stop = calls.find((call) => call.method === "POST")!;
  assert.equal(stop.url, `${CP_URL}/api/sessions/s_child/background-jobs/b%201%2Fx/stop`);
  assert.equal(stop.body, undefined);
  assert.deepEqual(JSON.parse(resultText(result)),
    { sessionId: "s_child", jobId: "b 1/x", outcome: "stopped", terminalStatus: "killed" });

  const before = calls.length;
  assert.equal((await callTool(deps, "stop_background_job", { sessionId: SELF_ID, jobId: "b1" })).isError, true);
  assert.equal((await callTool(deps, "stop_background_job", { sessionId: "s_child" })).isError, true);
  assert.equal(calls.length, before, "refused before contacting the control plane");

  const old = makeDeps(() => ({ status: 200, body: { protocolVersion: 189 } }));
  const refused = await callTool(old.deps, "stop_background_job", { sessionId: "s_child", jobId: "b1" });
  assert.equal(refused.isError, true);
  assert.deepEqual(resultJson(refused), {
    error: "Stopping one background job needs a newer version of Wollipog. Update Wollipog and try again.",
    requiredControlPlaneProtocolVersion: 190,
    controlPlaneProtocolVersion: 189,
  });
  assert.equal(old.calls.some((call) => call.method === "POST"), false);

  const denied = makeDeps((call) => call.url.endsWith("/api/compatibility")
    ? { status: 200, body: { protocolVersion: 190 } }
    : { status: 403, body: { error: "only the session owner or its controlling Orchestrator may stop its background jobs" } });
  const deniedResult = await callTool(denied.deps, "stop_background_job", { sessionId: "s_grandchild", jobId: "b1" });
  assert.equal(deniedResult.isError, true);
  assert.match(resultText(deniedResult), /controlling Orchestrator/);
});

test("release_queue_hold -> POST /api/sessions/:id/queue-hold/release with the hold id, and refuses its own session (#3752)", async () => {
  const { deps, calls } = makeDeps((call) => call.url.endsWith("/api/compatibility")
    ? { status: 200, body: { protocolVersion: 247 } }
    : { status: 200, body: { sessionId: "s/child", holdId: "worktree-rebind:5000", outcome: "released", jobIds: ["b1", "b2"] } });
  deps.orchestrator = true;
  const result = await callTool(deps, "release_queue_hold", { sessionId: "s/child", holdId: "worktree-rebind:5000" });
  assert.equal(result.isError, undefined);
  const release = calls.find((call) => call.method === "POST")!;
  assert.equal(release.url, `${CP_URL}/api/sessions/s%2Fchild/queue-hold/release`);
  assert.deepEqual(release.body, { holdId: "worktree-rebind:5000" });
  assert.deepEqual(JSON.parse(resultText(result)),
    { sessionId: "s/child", holdId: "worktree-rebind:5000", outcome: "released", jobIds: ["b1", "b2"] });

  const before = calls.length;
  const self = await callTool(deps, "release_queue_hold", { sessionId: SELF_ID, holdId: "worktree-rebind:5000" });
  assert.equal(self.isError, true);
  assert.match(resultText(self), /my own session/);
  assert.equal((await callTool(deps, "release_queue_hold", { sessionId: "s_child" })).isError, true);
  assert.equal((await callTool(deps, "release_queue_hold", { sessionId: "s_child", holdId: "" })).isError, true);
  assert.equal(calls.length, before, "refused before contacting the control plane");

  const old = makeDeps(() => ({ status: 200, body: { protocolVersion: 246 } }));
  const refused = await callTool(old.deps, "release_queue_hold", { sessionId: "s_child", holdId: "worktree-rebind:5000" });
  assert.equal(refused.isError, true);
  assert.deepEqual(resultJson(refused), {
    error: "Releasing a queue hold needs a newer version of Wollipog. Update Wollipog and try again.",
    requiredControlPlaneProtocolVersion: 247,
    controlPlaneProtocolVersion: 246,
  });
  assert.equal(old.calls.some((call) => call.method === "POST"), false);

  const changed = makeDeps((call) => call.url.endsWith("/api/compatibility")
    ? { status: 200, body: { protocolVersion: 247 } }
    : { status: 409, body: { error: "The hold changed before it could be released; reload the session and try again." } });
  const changedResult = await callTool(changed.deps, "release_queue_hold", { sessionId: "s_child", holdId: "worktree-rebind:1" });
  assert.equal(changedResult.isError, true);
  assert.match(resultText(changedResult), /hold changed before it could be released/);
});

test("session results list unfinished background jobs by id for stop_background_job (#1780)", async () => {
  const { deps } = makeDeps(() => ({ status: 200, body: { session: {
    id: "s_child", status: "queued",
    backgroundJobs: [
      { id: "monitor-1", launchType: "monitor", parentTurnId: "turn-1", registeredAt: 10 },
      { id: "agent-1", launchType: "agent", parentTurnId: "turn-1", registeredAt: 11, terminalStatus: "completed" },
      // A record the runner no longer lists, such as a superseded `tool:` placeholder, is not running (#3073).
      { id: "tool:toolu_1", launchType: "agent", parentTurnId: "turn-1", registeredAt: 10, sourcePresent: false },
    ],
  } } }));
  const result = await callTool(deps, "get_session", { sessionId: "s_child" });
  const session = JSON.parse(resultText(result)).session;
  assert.deepEqual(session.unfinishedBackgroundJobs,
    [{ id: "monitor-1", launchType: "monitor", parentTurnId: "turn-1", registeredAt: 10 }]);
});

test("archive_session sends only archived true, preserves scoped errors, and refuses self", async () => {
  const { deps, calls } = makeDeps(() => ({ status: 200, body: { id: "s_child", archived: true } }));
  deps.orchestrator = true;
  const result = await callTool(deps, "archive_session", { sessionId: "s_child" });
  assert.equal(result.isError, undefined);
  assert.equal(calls[0]!.url, `${CP_URL}/api/sessions/s_child/archive`);
  assert.deepEqual(calls[0]!.body, { archived: true });
  assert.equal((await callTool(deps, "archive_session", { sessionId: SELF_ID })).isError, true);
  assert.equal(calls.length, 1);
  const denied = makeDeps(() => ({ status: 404, body: { error: "session not found" } }));
  assert.equal((await callTool(denied.deps, "archive_session", { sessionId: "s_sibling" })).isError, true);
});

test("unarchive_session is explicit, Orchestrator-only, and refuses unsupported control planes", async () => {
  const { deps, calls } = makeDeps((call) => ({ status: 200,
    body: call.url.endsWith("/api/compatibility") ? { protocolVersion: PROTOCOL_VERSION } : { id: "s_child", archived: false } }));
  assert.equal((await callTool(deps, "unarchive_session", { sessionId: "s_child" })).isError, true);
  deps.orchestrator = true;
  assert.equal((await callTool(deps, "unarchive_session", { sessionId: SELF_ID })).isError, true);
  assert.equal((await callTool(deps, "unarchive_session", { sessionId: "s_child" })).isError, undefined);
  assert.deepEqual(calls.at(-1)?.body, { archived: false });
  assert.ok(calls.at(-1)?.url.endsWith("/api/sessions/s_child/archive"));
  const old = makeDeps(() => ({ status: 200, body: { protocolVersion: 263 } }));
  old.deps.orchestrator = true;
  assert.equal((await callTool(old.deps, "unarchive_session", { sessionId: "s_child" })).isError, true);
  assert.equal(old.calls.length, 1, "never sends an unsupported mutation");
});

test("compact archive and inspection responses retain lifecycle progress without inventing legacy state", async () => {
  for (const archiveStatus of ["stop_pending", "stop_failed", null, undefined]) {
    const session = { id: "s_child", archived: archiveStatus === null, archiveStatus };
    const { deps } = makeDeps((call) => ({ status: call.method === "POST" && archiveStatus ? 202 : 200,
      body: call.url.endsWith("/api/sessions") ? { sessions: [session] } : call.method === "GET" ? { session } : session }));
    for (const name of ["archive_session", "get_session", "list_sessions"]) {
      const result = resultJson(await callTool(deps, name, { sessionId: "s_child" }));
      const mapped = name === "list_sessions" ? result.sessions[0] : result.session;
      assert.equal(mapped.archiveStatus, archiveStatus, name);
      assert.equal(mapped.archived, archiveStatus === null, name);
      if (archiveStatus === undefined) assert.equal(Object.hasOwn(mapped, "archiveStatus"), false);
    }
  }
});

test("set_guardrails -> POST /api/sessions/:id/config with ONLY the given guardrail keys", async () => {
  const { deps, calls } = makeDeps(() => ({ status: 200, body: { id: "s_2", costBudgetUsd: 3, maxChildSessions: 8 } }));
  const result = await callTool(deps, "set_guardrails", { sessionId: "s_2", costBudgetUsd: 3, maxChildSessions: 8 });
  assert.equal(calls[0]!.url, `${CP_URL}/api/sessions/s_2/config`);
  assert.deepEqual(calls[0]!.body, { costBudgetUsd: 3, maxChildSessions: 8 }, "maxToolCalls omitted when not given");
  assert.equal(resultJson(result).session.maxChildSessions, 8);
});

test("set_guardrails lets a session change only its own live-child limit", async () => {
  const { deps, calls } = makeDeps(() => ({
    status: 200,
    body: { id: SELF_ID, maxChildSessions: 8 },
  }));
  const result = await callTool(deps, "set_guardrails", {
    sessionId: SELF_ID,
    maxChildSessions: 8,
  });
  assert.equal(result.isError, undefined);
  assert.equal(calls[0]!.url, `${CP_URL}/api/sessions/${SELF_ID}/config`);
  assert.deepEqual(calls[0]!.body, { maxChildSessions: 8 });
});

test("restart_session uses the descendant restart route and refuses self", async () => {
  const { deps, calls } = makeDeps(() => ({ status: 200, body: { id: "s_2", status: "starting" } }));
  assert.equal((await callTool(deps, "restart_session", { sessionId: "s_2" })).isError, undefined);
  assert.equal(calls[0]!.url, `${CP_URL}/api/sessions/s_2/restart`);
  assert.equal((await callTool(deps, "restart_session", { sessionId: SELF_ID })).isError, true);
  assert.equal(calls.length, 1);
});

test("restart_session returns the initial-prompt warning in its result", async () => {
  const initialPromptWarning = "The initial prompt was not carried forward. Resend it if it did not run before Stop.";
  const { deps } = makeDeps(() => ({ status: 200, body: { id: "s_2", status: "starting", initialPromptWarning } }));
  const result = resultJson(await callTool(deps, "restart_session", { sessionId: "s_2" }));
  assert.equal(result.initialPromptWarning, initialPromptWarning);
});

test("governance policy inspection and authoring tools preserve exact validated shapes", async () => {
  const stored = {
    policyId: "review:protected", name: "Protected review", effect: "ask", priority: 50, enabled: true,
    scope: { runnerId: "runner", branch: "main" }, conditions: { statuses: ["running"], minToolCalls: 2 },
    askTimeout: 90,
    createdAt: 1, updatedAt: 2,
  };
  const { deps, calls } = makeDeps((call) => {
    if (call.method === "GET") return { status: 200, body: { policies: [stored] } };
    if (call.method === "PUT") return { status: 200, body: { ...call.body, createdAt: 1, updatedAt: 3 } };
    if (call.method === "DELETE") return { status: 204, body: null };
    return { status: 500, body: { error: "unexpected" } };
  });
  const listed = resultJson(await callTool(deps, "list_governance_policies"));
  assert.deepEqual(listed.policies[0].scope, stored.scope);
  assert.equal(listed.truncated, false);
  const exact = resultJson(await callTool(deps, "get_governance_policy", { policyId: stored.policyId }));
  assert.equal(exact.policy.conditions.minToolCalls, 2);
  const written = resultJson(await callTool(deps, "upsert_governance_policy", stored));
  assert.equal(written.policy.updatedAt, 3);
  const removed = resultJson(await callTool(deps, "delete_governance_policy", { policyId: stored.policyId }));
  assert.deepEqual(removed, { deleted: true, policyId: stored.policyId });
  assert.deepEqual(calls.map((call) => call.method), ["GET", "GET", "PUT", "DELETE"]);
  assert.equal(calls[2]!.url, `${CP_URL}/api/governance/policies/review%3Aprotected`);
  assert.deepEqual(calls[2]!.body, {
    policyId: stored.policyId,
    name: stored.name,
    effect: stored.effect,
    priority: stored.priority,
    enabled: stored.enabled,
    scope: stored.scope,
    conditions: stored.conditions,
    askTimeout: stored.askTimeout,
  });
});

test("Parent Control MCP reports when descendant requests exceed its response bound", async () => {
  const source = Array.from({ length: 129 }, (_, index) => ({
    sessionId: `child-${index}`,
    occurrenceId: `request-${index}`,
  }));
  const { deps } = makeDeps(() => ({ status: 200, body: { requests: source } }));
  deps.orchestrator = true;

  const listed = resultJson(await callTool(deps, "list_descendant_requests")) as {
    requests: typeof source;
    truncated: boolean;
    limit: number;
  };
  assert.equal(listed.requests.length, 128);
  assert.deepEqual(listed.requests, source.slice(0, 128));
  assert.equal(listed.truncated, true);
  assert.equal(listed.limit, 128);

  const exact = makeDeps(() => ({ status: 200, body: { requests: source.slice(0, 128) } }));
  exact.deps.orchestrator = true;
  assert.deepEqual(resultJson(await callTool(exact.deps, "list_descendant_requests")), {
    requests: source.slice(0, 128),
    truncated: false,
    limit: 128,
  });
});

/* -------------------------------------------------------------------------- */
/* Auth header + token hygiene                                                 */
/* -------------------------------------------------------------------------- */

test("every request carries exact session provenance and bearer auth when configured", async () => {
  const { deps, calls } = makeDeps(() => ({ status: 200, body: { sessions: [] } }));
  await callTool(deps, "list_sessions");
  assert.equal(calls[0]!.headers["authorization"], `Bearer ${TOKEN}`);
  assert.equal(calls[0]!.headers[WOLLIPOG_AGENT_ACTOR_SESSION_HEADER], SELF_ID);

  const bare = makeDeps(() => ({ status: 200, body: { sessions: [] } }), "");
  await callTool(bare.deps, "list_sessions");
  assert.equal(bare.calls[0]!.headers["authorization"], undefined);
  assert.equal(bare.calls[0]!.headers[WOLLIPOG_AGENT_ACTOR_SESSION_HEADER], SELF_ID);
});

test("every CP round-trip carries an abort timeout signal (no ~300s undici stall on a half-open link)", async () => {
  const { deps, calls } = makeDeps(() => ({ status: 200, body: { sessions: [] } }));
  await callTool(deps, "list_sessions");
  await callTool(deps, "prompt_session", { sessionId: "s_2", text: "go" });
  for (const call of calls) {
    assert.ok(call.signal instanceof AbortSignal, `${call.method} ${call.url} must be time-bounded`);
    assert.equal(call.signal.aborted, false, "not already aborted at dispatch time");
  }
});

test("the token never appears in any tool result text (success or error)", async () => {
  const { deps } = makeDeps(() => ({ status: 500, body: { error: "boom" } }));
  for (const tool of ["list_runners", "list_sessions"]) {
    const result = await callTool(deps, tool);
    assert.ok(!resultText(result).includes(TOKEN), `${tool} must not leak the token`);
  }
  const ok = makeDeps(() => ({ status: 200, body: { sessions: [] } }));
  const result = await callTool(ok.deps, "list_sessions");
  assert.ok(!resultText(result).includes(TOKEN));
});

/* -------------------------------------------------------------------------- */
/* Guards: refuse before any fetch                                             */
/* -------------------------------------------------------------------------- */

test("self-targeting mutations refuse with isError and make NO fetch", async () => {
  for (const [tool, args] of [
    ["prompt_session", { sessionId: SELF_ID, text: "hi" }],
    ["stop_session", { sessionId: SELF_ID }],
  ] as const) {
    const { deps, calls } = makeDeps();
    const result = await callTool(deps, tool, args as Record<string, unknown>);
    assert.equal(result.isError, true, tool);
    assert.match(resultText(result), /my own session/, tool);
    assert.equal(calls.length, 0, `${tool} must not reach the control plane`);
  }

  const { deps, calls } = makeDeps();
  const guardrails = await callTool(deps, "set_guardrails", { sessionId: SELF_ID, costBudgetUsd: 1 });
  assert.equal(guardrails.isError, true);
  assert.match(resultText(guardrails), /only its own maxChildSessions/);
  assert.equal(calls.length, 0, "self spend/tool changes must not reach the control plane");
});

test("create_session refuses bypassPermissions and a missing workspace — no fetch", async () => {
  const base = { runnerId: "r1", agentId: "claude-code", workspaceId: "ws" };
  for (const [args, why] of [
    [{ ...base, permissionMode: "bypassPermissions" }, /bypassPermissions/],
    [{ runnerId: "r1", agentId: "claude-code" }, /workspaceId or workspacePath/],
  ] as const) {
    const { deps, calls } = makeDeps();
    const result = await callTool(deps, "create_session", args as Record<string, unknown>);
    assert.equal(result.isError, true);
    assert.match(resultText(result), why);
    assert.equal(calls.length, 0);
  }
});

test("create_session points callers to get_agent_capabilities for permission modes (#3271)", async () => {
  const { deps, calls } = makeDeps(() => ({
    status: 409,
    body: {
      error: 'permission mode "default" is not supported by this agent installation; supported permission modes: read-only, on-request',
    },
  }));
  const tool = TOOLS.find((candidate) => candidate.name === "create_session")!;
  assert.match(tool.description, /get_agent_capabilities.*permissionModes\.selectable/su);
  const property = (tool.inputSchema as { properties: Record<string, { description?: string }> }).properties.permissionMode!;
  assert.match(property.description ?? "", /get_agent_capabilities/u);

  const schemaRefusal = await callTool(deps, "create_session", {
    runnerId: "r1", agentId: "codex", workspaceId: "ws", permissionMode: "read-only",
  });
  assert.equal(schemaRefusal.isError, true);
  assert.match(resultText(schemaRefusal), /get_agent_capabilities/u);
  assert.equal(calls.length, 0);

  const installationRefusal = await callTool(deps, "create_session", {
    runnerId: "r1", agentId: "codex", workspaceId: "ws", permissionMode: "default",
  });
  assert.equal(installationRefusal.isError, true);
  assert.match(resultText(installationRefusal), /supported permission modes: read-only, on-request/u,
    "the control plane's list of supported modes reaches the caller");
});

test("set_guardrails without either limit refuses — no fetch", async () => {
  const { deps, calls } = makeDeps();
  const result = await callTool(deps, "set_guardrails", { sessionId: "s_2" });
  assert.equal(result.isError, true);
  assert.match(resultText(result), /costBudgetUsd, maxToolCalls, or maxChildSessions/);
  assert.equal(calls.length, 0);
});

/* -------------------------------------------------------------------------- */
/* HTTP error mapping                                                          */
/* -------------------------------------------------------------------------- */

test("REST errors map to isError results carrying the status + CP error text verbatim", async () => {
  for (const [status, error] of [
    [404, "session not found"],
    [409, "cost budget reached — choose Continue or Stop before sending another prompt"],
    [500, "internal error"],
  ] as const) {
    const { deps } = makeDeps(() => ({ status, body: { error } }));
    const result = await callTool(deps, "prompt_session", { sessionId: "s_2", text: "go" });
    assert.equal(result.isError, true);
    const text = resultText(result);
    assert.ok(text.includes(`HTTP ${status}`), text);
    assert.ok(text.includes(error), "the CP's own error text is preserved verbatim");
  }
});

test("MCP session 401s name recovery and preserve credential-bound causes", async () => {
  for (const error of ["unauthorized — pair this device", "session agent credential refused: session stopped; ask the Orchestrator to restart the session"]) {
    const { deps } = makeDeps(() => ({ status: 401, body: { error } }));
    const result = await callTool(deps, "get_session", { sessionId: SELF_ID });
    assert.equal(result.isError, true);
    assert.match(resultText(result), /HTTP 401: session agent credential refused:/);
    assert.match(resultText(result), /Orchestrator/);
    assert.doesNotMatch(resultText(result), /pair/i);
    if (error.startsWith("session agent")) assert.ok(resultText(result).includes(error));
    const deviceResult = await callTool({ ...deps, selfSessionId: "" }, "get_session", { sessionId: SELF_ID });
    assert.ok(resultText(deviceResult).includes(error), "device callers retain the server diagnostic");
  }
});

test("a network-level fetch rejection maps to an isError result", async () => {
  const failingFetch: McpFetch = async () => {
    throw new Error("ECONNREFUSED 127.0.0.1:4317");
  };
  const deps: McpDeps = { fetch: failingFetch, cpUrl: CP_URL, selfSessionId: SELF_ID, token: TOKEN };
  const result = await callTool(deps, "list_sessions");
  assert.equal(result.isError, true);
  assert.match(resultText(result), /ECONNREFUSED/);
});

test("a non-JSON error body still surfaces the status (no crash)", async () => {
  const htmlFetch: McpFetch = async () => ({
    ok: false,
    status: 502,
    text: async () => "<html>Bad Gateway</html>",
  });
  const deps: McpDeps = { fetch: htmlFetch, cpUrl: CP_URL, selfSessionId: SELF_ID, token: "" };
  const result = await callTool(deps, "list_sessions");
  assert.equal(result.isError, true);
  assert.match(resultText(result), /HTTP 502/);
});

test("attach_session_artifact uploads a file from disk and returns metadata only", async () => {
  const dir = mkdtempSync(join(tmpdir(), "attach-tool-"));
  try {
    const bytes = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("desktop-after")]);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const file = join(dir, "desktop after.png");
    writeFileSync(file, bytes);
    let stored: Record<string, unknown> = { sha256, sizeBytes: bytes.length };
    const { deps, calls } = makeDeps((call) => call.url.endsWith("/api/compatibility")
      ? { status: 200, body: { protocolVersion: PROTOCOL_VERSION } }
      : { status: 201, body: {
          artifactId: "art_1", sessionId: SELF_ID, kind: "screenshot", name: call.body.name,
          mimeType: call.body.mimeType, encoding: "base64", createdAt: 1, ...stored,
        } });

    const listed = await dispatch({ jsonrpc: "2.0", id: 1, method: "tools/list" }, deps);
    assert.ok((listed!.result as { tools: { name: string }[] }).tools.some((tool) => tool.name === "attach_session_artifact"));

    const attached = await callTool(deps, "attach_session_artifact", { path: file });
    assert.equal(attached.isError, undefined, resultText(attached));
    const upload = calls.at(-1)!;
    assert.equal(upload.method, "POST");
    assert.equal(upload.url, `${CP_URL}/api/sessions/${SELF_ID}/artifacts/screenshots`);
    assert.deepEqual(Object.keys(upload.body).sort(), ["data", "mimeType", "name"],
      "kind, encoding, and session are fixed by the route, never sent by the client");
    assert.equal(upload.body.name, "desktop after.png");
    assert.equal(upload.body.mimeType, "image/png", "the type is sniffed from the content");
    assert.equal(upload.body.data, bytes.toString("base64"));
    assert.deepEqual(resultJson(attached), { artifact: {
      artifactId: "art_1", sessionId: SELF_ID, kind: "screenshot", name: "desktop after.png",
      mediaType: "image/png", sizeBytes: bytes.length, sha256,
    } });
    assert.equal(attached.content.length, 1);
    assert.ok(!resultText(attached).includes(bytes.toString("base64")), "the file's bytes never reach the tool result");

    const named = await callTool(deps, "attach_session_artifact", { path: file, name: "  Desktop After  " });
    assert.equal(calls.at(-1)?.body.name, "Desktop After");
    assert.equal(named.isError, undefined);

    // The digest an agent cites must be the digest of what was stored.
    stored = { sha256: "0".repeat(64), sizeBytes: bytes.length };
    const altered = await callTool(deps, "attach_session_artifact", { path: file });
    assert.equal(altered.isError, true);
    assert.match(resultText(altered), /stored different bytes/u);
    assert.ok(!resultText(altered).includes("art_1"), "an unusable artifact id is not handed back");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("attach_session_artifact uploads video to the gated route without returning its bytes", async () => {
  const dir = mkdtempSync(join(tmpdir(), "attach-video-tool-"));
  try {
    const bytes = Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x87, 0x42, 0x82, 0x84]), Buffer.from("webm"), Buffer.alloc(8)]);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const file = join(dir, "video.txt");
    writeFileSync(file, bytes);
    const old = makeDeps((call) => call.url.endsWith("/api/compatibility")
      ? { status: 200, body: { protocolVersion: RUNNER_CAPABILITY_MIN_PROTOCOL.sessionVideoArtifactAttach - 1 } }
      : { status: 201, body: {} });
    const refused = await callTool(old.deps, "attach_session_artifact", { path: file });
    assert.equal(refused.isError, true);
    assert.deepEqual(resultJson(refused), {
      error: "Attaching a file needs a newer version of Wollipog. Update Wollipog, then attach again.",
      requiredControlPlaneProtocolVersion: RUNNER_CAPABILITY_MIN_PROTOCOL.sessionVideoArtifactAttach,
      controlPlaneProtocolVersion: RUNNER_CAPABILITY_MIN_PROTOCOL.sessionVideoArtifactAttach - 1,
    });
    assert.equal(old.calls.some((call) => call.method === "POST"), false);

    const current = makeDeps((call) => call.url.endsWith("/api/compatibility")
      ? { status: 200, body: { protocolVersion: PROTOCOL_VERSION } }
      : { status: 201, body: { artifactId: "art_video", sessionId: SELF_ID, kind: "video",
          name: call.body.name, mimeType: call.body.mimeType, sizeBytes: bytes.length, sha256 } });
    const attached = await callTool(current.deps, "attach_session_artifact", { path: file });
    assert.equal(attached.isError, undefined, resultText(attached));
    const upload = current.calls.find((call) => call.method === "POST")!;
    assert.equal(upload.url, `${CP_URL}/api/sessions/${SELF_ID}/artifacts/videos`);
    assert.equal(upload.body.mimeType, "video/webm");
    assert.deepEqual(resultJson(attached).artifact.kind, "video");
    assert.equal(resultText(attached).includes(bytes.toString("base64")), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("attach_session_artifact refuses before reading or uploading when the request cannot succeed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "attach-tool-"));
  try {
    const file = join(dir, "after.png");
    writeFileSync(file, Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("x")]));

    const own = makeDeps(() => ({ status: 200, body: { protocolVersion: PROTOCOL_VERSION } }));
    const foreign = await callTool(own.deps, "attach_session_artifact", { path: file, sessionId: "someone-else" });
    assert.equal(foreign.isError, true);
    assert.match(resultText(foreign), /only to its own session/u);
    assert.equal(own.calls.length, 0, "a cross-session attempt makes no request at all");

    const orchestrator = makeDeps();
    orchestrator.deps.orchestrator = true;
    assert.equal((await callTool(orchestrator.deps, "attach_session_artifact", { path: file })).isError, true,
      "an Orchestrator reviews evidence; it does not produce it");
    assert.equal(orchestrator.calls.length, 0);

    const old = makeDeps(() => ({
      status: 200, body: { protocolVersion: RUNNER_CAPABILITY_MIN_PROTOCOL.sessionArtifactFileAttach - 1 },
    }));
    const outdated = await callTool(old.deps, "attach_session_artifact", { path: file });
    assert.equal(outdated.isError, true);
    assert.deepEqual(resultJson(outdated), {
      error: "Attaching a file needs a newer version of Wollipog. Update Wollipog, then attach again.",
      requiredControlPlaneProtocolVersion: RUNNER_CAPABILITY_MIN_PROTOCOL.sessionArtifactFileAttach,
      controlPlaneProtocolVersion: RUNNER_CAPABILITY_MIN_PROTOCOL.sessionArtifactFileAttach - 1,
    });
    assert.deepEqual(old.calls.map((call) => call.url), [`${CP_URL}/api/compatibility`],
      "an older control plane is named, not probed with an upload and not worked around");

    const current = makeDeps(() => ({ status: 200, body: { protocolVersion: PROTOCOL_VERSION } }));
    for (const [args, expected] of [
      [{}, /path is required/u],
      [{ path: file, name: "   " }, /non-empty string/u],
      [{ path: "relative/after.png" }, /absolute file path is required/u],
      [{ path: join(dir, "absent.png") }, /file not found/u],
      [{ path: dir }, /not a regular file/u],
    ] as const) {
      const refused = await callTool(current.deps, "attach_session_artifact", args);
      assert.equal(refused.isError, true, JSON.stringify(args));
      assert.match(resultText(refused), expected, JSON.stringify(args));
    }
    assert.ok(current.calls.every((call) => call.method === "GET"), "an unusable file is never uploaded");

    // A request that dies in transit may already have been committed. The tool must say so and say
    // what is safe, rather than report a plain failure that invites a blind duplicate.
    const dropped = makeDeps((call) => {
      if (call.url.endsWith("/api/compatibility")) return { status: 200, body: { protocolVersion: PROTOCOL_VERSION } };
      throw new Error("socket hang up");
    });
    const unknown = await callTool(dropped.deps, "attach_session_artifact", { path: file });
    assert.equal(unknown.isError, true);
    assert.match(resultText(unknown), /outcome is unknown\. If you attach the same file again/u);
    const unreadable = await callTool({
      ...current.deps,
      controlPlaneProtocolVersion: PROTOCOL_VERSION,
      fetch: async () => ({ ok: true, status: 201, text: async () => { throw new Error("connection reset"); } }),
    }, "attach_session_artifact", { path: file });
    assert.equal(unreadable.isError, true);
    assert.match(resultText(unreadable), /inspect current state before retrying/);
    assert.match(resultText(unreadable), /If you attach the same file again, a previous upload is returned without creating a duplicate/);
    // Committed, success status sent, body lost: the same unknown outcome one step later. It must
    // not be reported as the control plane having stored different bytes.
    for (const body of [null, "", { ok: true }, { artifactId: "art_1" }]) {
      const truncated = makeDeps((call) => call.url.endsWith("/api/compatibility")
        ? { status: 200, body: { protocolVersion: PROTOCOL_VERSION } }
        : { status: 201, body });
      const lost = await callTool(truncated.deps, "attach_session_artifact", { path: file });
      assert.equal(lost.isError, true, JSON.stringify(body));
      assert.match(resultText(lost), /answer did not arrive intact\. The upload's outcome is unknown\. If you attach the same file again/u);
      assert.doesNotMatch(resultText(lost), /stored different bytes/u, JSON.stringify(body));
    }
    const rejected = makeDeps((call) => call.url.endsWith("/api/compatibility")
      ? { status: 200, body: { protocolVersion: PROTOCOL_VERSION } }
      : { status: 409, body: { error: "this session already has 256 attached screenshots" } });
    assert.doesNotMatch(resultText(await callTool(rejected.deps, "attach_session_artifact", { path: file })),
      /outcome is unknown/u, "a definite refusal is not dressed up as uncertainty");

    // A paired device has no session of its own, so it names one; nothing is refused client-side.
    const device = makeDeps((call) => call.url.endsWith("/api/compatibility")
      ? { status: 200, body: { protocolVersion: PROTOCOL_VERSION } }
      : { status: 404, body: { error: "session not found" } });
    device.deps.selfSessionId = "";
    device.deps.actorHeader = null;
    assert.match(resultText(await callTool(device.deps, "attach_session_artifact", { path: file })), /sessionId is required/u);
    const denied = await callTool(device.deps, "attach_session_artifact", { path: file, sessionId: "s_hidden" });
    assert.match(resultText(denied), /HTTP 404: session not found/u, "the control plane's answer is relayed");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a held child reports its hold and recovery action through get_session and list_descendant_requests (#1650)", async () => {
  const recovery = {
    recoveryId: "worktree-recovery:switched",
    detectedAt: 5,
    selectedPath: "/repos/x/.agent-worktrees/s_child",
    expectedBranch: "agent/s_child",
    detail: "the selected worktree could not be verified before a live turn: it is now on branch fix/x instead of agent/s_child",
  };
  const hold = {
    kind: "worktree_recovery",
    holdId: recovery.recoveryId,
    since: 5,
    reason: recovery.detail,
    recoveryAction: "Restore branch agent/s_child in /repos/x/.agent-worktrees/s_child and select that worktree again with select_worktree.",
    heldResumes: [{ kind: "workflow_decision_resolution", occurrenceId: "wd_1", since: 6 }],
  };
  const blockedChild = {
    sessionId: "s_child", sessionTitle: "Held child", runnerId: "r1", runnerOnline: true, eventEpoch: 0,
    status: "input_required", holds: [hold],
  };
  const { deps } = makeDeps((call) => call.url.endsWith("/descendant-requests")
    ? { status: 200, body: { requests: [], blockedChildren: [blockedChild] } }
    : { status: 200, body: { session: {
      id: "s_child", title: "Held child", status: "input_required", pendingApproval: null,
      worktreeRecovery: recovery, holds: [hold],
    } } });
  deps.orchestrator = true;
  const session = resultJson(await callTool(deps, "get_session", { sessionId: "s_child" })).session;
  assert.deepEqual(session.holds, [hold], "the hold and its recovery action survive the field map");
  assert.deepEqual(session.worktreeRecovery, recovery);
  assert.deepEqual(resultJson(await callTool(deps, "list_descendant_requests")), {
    requests: [], truncated: false, limit: 128, blockedChildren: [blockedChild],
  });

  // A session with nothing holding it carries no hold field at all.
  const idle = makeDeps(() => ({ status: 200, body: { session: { id: "s_idle", title: "Idle", status: "idle" } } }));
  const plain = resultJson(await callTool(idle.deps, "get_session", { sessionId: "s_idle" })).session;
  assert.equal(Object.hasOwn(plain, "holds"), false);
  assert.equal(plain.worktreeRecovery, null);
});

test("issue closure tools require current protocol and injected identity, supporting Orchestrators and v412 standalone sessions (#4894)", async () => {
  const proposal = { requestId: "closure-1", issue: 123, reason: "not_planned",
    explanation: "Obsolete design.", evidence: ["Superseded by #124."], comment: "Exact proposed comment." };
  const ordinaryOld = makeDeps();
  ordinaryOld.deps.controlPlaneProtocolVersion = RUNNER_CAPABILITY_MIN_PROTOCOL.standaloneOwnerDecisions - 1;
  const oldReq = await callTool(ordinaryOld.deps, "request_github_issue_closure", proposal);
  assert.equal(oldReq.isError, true);
  assert.match(resultText(oldReq), /"requiredControlPlaneProtocolVersion":412/u);
  const oldExec = await callTool(ordinaryOld.deps, "close_github_issue", { occurrenceId: "closure-1", resourceDigest: "a".repeat(64) });
  assert.equal(oldExec.isError, true);
  assert.match(resultText(oldExec), /"requiredControlPlaneProtocolVersion":412/u);
  assert.equal(ordinaryOld.calls.length, 0);
  const ordinaryCurrent = makeDeps();
  ordinaryCurrent.deps.controlPlaneProtocolVersion = PROTOCOL_VERSION;
  assert.equal((await callTool(ordinaryCurrent.deps, "request_github_issue_closure", proposal)).isError, undefined);
  assert.equal(ordinaryCurrent.calls[0]?.url, `${CP_URL}/api/sessions/${SELF_ID}/github-issue-closures`);
  assert.equal((await callTool(ordinaryCurrent.deps, "close_github_issue", { occurrenceId: "closure-1", resourceDigest: "a".repeat(64) })).isError, undefined);
  assert.equal(ordinaryCurrent.calls[1]?.url, `${CP_URL}/api/sessions/${SELF_ID}/github-issue-closures/closure-1/execute`);
  const older = makeDeps();
  older.deps.orchestrator = true;
  older.deps.controlPlaneProtocolVersion = 193;
  assert.equal((await callTool(older.deps, "request_github_issue_closure", proposal)).isError, true);
  assert.equal(older.calls.length, 0);
  const current = makeDeps();
  current.deps.orchestrator = true;
  current.deps.controlPlaneProtocolVersion = PROTOCOL_VERSION;
  assert.equal((await callTool(current.deps, "request_github_issue_closure", proposal)).isError, undefined);
  assert.equal(current.calls[0]?.url, `${CP_URL}/api/sessions/${SELF_ID}/github-issue-closures`);
  assert.deepEqual(current.calls[0]?.body, proposal);
  assert.equal((await callTool(current.deps, "close_github_issue", { occurrenceId: "closure-1", resourceDigest: "a".repeat(64) })).isError, undefined);
  assert.equal(current.calls[1]?.url, `${CP_URL}/api/sessions/${SELF_ID}/github-issue-closures/closure-1/execute`);
  assert.deepEqual(current.calls[1]?.body, { resourceDigest: "a".repeat(64) });
  const listed = await dispatch({ jsonrpc: "2.0", id: 99, method: "tools/list" }, current.deps);
  const names = listed!.result.tools.map((tool: { name: string }) => tool.name);
  assert.ok(names.includes("request_github_issue_closure"));
  assert.ok(names.includes("close_github_issue"));
});

test("a lost issue closure response tells the agent to inspect before renewed review", async () => {
  const { deps } = makeDeps();
  deps.orchestrator = true;
  deps.controlPlaneProtocolVersion = PROTOCOL_VERSION;
  deps.fetch = async () => { throw new Error("response connection lost"); };
  const result = await callTool(deps, "close_github_issue", { occurrenceId: "closure-1", resourceDigest: "a".repeat(64) });
  assert.equal(result.isError, true);
  assert.match(resultText(result), /may already have been applied/);
  assert.match(resultText(result), /get_workflow_decision/);
  assert.match(resultText(result), /Never replay/);
});

test("fixedBy plan fields require a supporting server and reach it unchanged (#3943)", async () => {
  const plan = { items: [], planComplete: true, fixedBy: [{ issue: { repository: "o/r", number: 1 }, workItemKeys: ["unit"] }] };
  const old = makeDeps(); old.deps.orchestrator = true; old.deps.controlPlaneProtocolVersion = 267;
  assert.equal((await callTool(old.deps, "record_campaign_plan", plan)).isError, true);
  assert.equal(old.calls.length, 0);
  const current = makeDeps(); current.deps.orchestrator = true; current.deps.controlPlaneProtocolVersion = PROTOCOL_VERSION;
  assert.equal((await callTool(current.deps, "record_campaign_plan", plan)).isError, undefined);
  assert.deepEqual(current.calls.at(-1)?.body, plan);
});

test("campaign work ledger tools require an Orchestrator and a v196 control plane (#2417)", async () => {
  const ledgerTools = ["record_campaign_plan", "update_campaign_work_item", "assign_campaign_work_item",
    "adjudicate_campaign_recommendation", "get_campaign_work_items"];
  const ordinary = makeDeps();
  const ordinaryList = await dispatch({ jsonrpc: "2.0", id: 1, method: "tools/list" }, ordinary.deps);
  const ordinaryNames = ordinaryList!.result.tools.map((tool: { name: string }) => tool.name);
  for (const name of ledgerTools) {
    assert.equal(ordinaryNames.includes(name), false, `${name} is hidden from ordinary sessions`);
    assert.equal((await callTool(ordinary.deps, name, { workItemId: "cwi_1", recommendationId: "followup_1" })).isError, true);
  }
  assert.equal(ordinary.calls.length, 0);

  const older = makeDeps();
  older.deps.orchestrator = true;
  older.deps.controlPlaneProtocolVersion = 195;
  assert.equal((await callTool(older.deps, "record_campaign_plan", { items: [], planComplete: true })).isError, true);
  // An older control plane would ignore an unknown workItem and record no delivery.
  assert.equal((await callTool(older.deps, "verify_campaign_child", {
    childSessionId: "child", reportEventSeq: 3, followUpsAccounted: true, workItem: { id: "cwi_1", outcome: "delivered" },
  })).isError, true);
  assert.equal((await callTool(older.deps, "record_campaign_follow_up", {
    originSessionId: "child", repository: "o/r", title: "T", originWorkItemIds: ["cwi_1"],
  })).isError, true);
  assert.equal(older.calls.length, 0);
  assert.equal((await callTool(older.deps, "verify_campaign_child", {
    childSessionId: "child", reportEventSeq: 3, followUpsAccounted: true,
  })).isError, undefined, "verification without a work item still works against an older control plane");

  const current = makeDeps();
  current.deps.orchestrator = true;
  current.deps.controlPlaneProtocolVersion = PROTOCOL_VERSION;
  const listed = await dispatch({ jsonrpc: "2.0", id: 2, method: "tools/list" }, current.deps);
  const names = listed!.result.tools.map((tool: { name: string }) => tool.name);
  for (const name of ledgerTools) assert.ok(names.includes(name), `${name} is listed for an Orchestrator`);
  const plan = { items: [{ key: "picoduck/wollipog#1", issue: { repository: "picoduck/wollipog", number: 1 } }], planComplete: false };
  await callTool(current.deps, "record_campaign_plan", plan);
  assert.equal(current.calls.at(-1)?.url, `${CP_URL}/api/sessions/${SELF_ID}/orchestrator-campaign/plan`);
  assert.deepEqual(current.calls.at(-1)?.body, plan);
  await callTool(current.deps, "update_campaign_work_item", { workItemId: "cwi_1", stage: { stage: "in_review" } });
  assert.equal(current.calls.at(-1)?.url, `${CP_URL}/api/sessions/${SELF_ID}/orchestrator-campaign/work-items/cwi_1`);
  assert.deepEqual(current.calls.at(-1)?.body, { stage: { stage: "in_review" } });
  await callTool(current.deps, "assign_campaign_work_item", { workItemId: "cwi_1", childSessionId: "child" });
  assert.equal(current.calls.at(-1)?.url, `${CP_URL}/api/sessions/${SELF_ID}/orchestrator-campaign/work-items/cwi_1/assign`);
  assert.deepEqual(current.calls.at(-1)?.body, { childSessionId: "child" });
  await callTool(current.deps, "adjudicate_campaign_recommendation", { recommendationId: "followup_1", disposition: "rejected", reason: "No" });
  assert.equal(current.calls.at(-1)?.url,
    `${CP_URL}/api/sessions/${SELF_ID}/orchestrator-campaign/recommendations/followup_1/adjudicate`);
  assert.deepEqual(current.calls.at(-1)?.body, { disposition: "rejected", reason: "No" });
  await callTool(current.deps, "get_campaign_work_items", { state: "all", limit: 10, includeRecommendations: true });
  assert.equal(current.calls.at(-1)?.url,
    `${CP_URL}/api/sessions/${SELF_ID}/orchestrator-campaign/work-items?limit=10&state=all&includeRecommendations=true`);
  await callTool(current.deps, "get_campaign_work_items", { workItemId: "cwi_1" });
  assert.equal(current.calls.at(-1)?.url, `${CP_URL}/api/sessions/${SELF_ID}/orchestrator-campaign/work-items/cwi_1`);
  await callTool(current.deps, "verify_campaign_child", {
    childSessionId: "child", reportEventSeq: 3, followUpsAccounted: true, workItem: { id: "cwi_1", outcome: "delivered" },
  });
  assert.deepEqual(current.calls.at(-1)?.body, {
    childSessionId: "child", reportEventSeq: 3, followUpsAccounted: true, workItem: { id: "cwi_1", outcome: "delivered" },
  });
});


test("delegated media resolution preserves actual worker references and refuses old or unknown peers before approval", async () => {
  const reference = { evidenceId: "original-video", reviewId: "review-1", verdictId: "verdict-1", reviewerSessionId: "media-worker" };
  const args = { sessionId: "child", occurrenceId: "original-gate", outcome: "approve", evidenceReviewed: ["direct-image"],
    delegatedVideoEvidence: [reference] };
  let declaration: unknown = {};
  const { deps, calls } = makeDeps((call) => ({ status: 200,
    body: call.url.endsWith("/api/compatibility") ? declaration : {} })); deps.orchestrator = true;
  for (const version of [216, 217, 218, 219, 220, 221, 222]) {
    deps.controlPlaneProtocolVersion = version;
    assert.equal((await callTool(deps, "resolve_descendant_workflow_decision", args)).isError, true);
    assert.equal(calls.length, 0);
  }
  deps.controlPlaneProtocolVersion = undefined;
  assert.equal((await callTool(deps, "resolve_descendant_workflow_decision", args)).isError, true);
  assert.equal(calls.at(-1)?.method, "GET"); assert.equal(calls.some((call) => call.method === "POST"), false);
  for (const version of [223, 999]) {
    deps.controlPlaneProtocolVersion = version;
    declaration = { protocolVersion: version };
    assert.equal((await callTool(deps, "resolve_descendant_workflow_decision", args)).isError, true);
    assert.equal(calls.some((call) => call.method === "POST"), false, "a cached or current integer is insufficient");
  }
  for (const contract of [{ id: "other", revision: 1 }, { id: "wollipog-paced-video-review-v1", revision: 2 },
    { id: "wollipog-paced-video-review-v1", revision: 1, ready: true }]) {
    declaration = { protocolVersion: 223, pacedVideoReviewContract: contract };
    assert.equal((await callTool(deps, "resolve_descendant_workflow_decision", args)).isError, true);
    assert.equal(calls.some((call) => call.method === "POST"), false);
  }
  deps.controlPlaneProtocolVersion = 223;
  declaration = { protocolVersion: 223, pacedVideoReviewContract: { id: "wollipog-paced-video-review-v1", revision: 1 } };
  assert.equal((await callTool(deps, "resolve_descendant_workflow_decision", args)).isError, undefined);
  assert.deepEqual(calls.at(-1)?.body, { sessionId: "child", occurrenceId: "original-gate", resolution: {
    action: "resolve_workflow_decision", outcome: "approve", evidenceReviewed: ["direct-image"], delegatedVideoEvidence: [reference] } });
  const count = calls.length;
  assert.equal((await callTool(deps, "resolve_descendant_workflow_decision", { ...args, outcome: "deny" })).isError, true);
  assert.equal(calls.length, count);
});

test("delegated video review tools are Orchestrator-only and send nothing without the exact private contract", async () => {
  let declaration: unknown = { protocolVersion: 223 };
  const { deps, calls } = makeDeps((call) => ({ status: 200,
    body: call.url.endsWith("/api/compatibility") ? declaration : { ok: true, status: "pending", reason: "reviewing" } }));
  const listed = async () => ((await dispatch({ jsonrpc: "2.0", id: 9, method: "tools/list" }, deps))!.result as { tools: { name: string }[] })
    .tools.map((tool) => tool.name);
  const prepare = { sessionId: "child", occurrenceId: "original-gate", evidenceId: "original-video" };
  for (const name of ["prepare_descendant_video_evidence_review", "get_descendant_video_evidence_provenance"]) {
    assert.equal((await listed()).includes(name), false, "a child or implementation Session never sees " + name);
    assert.equal((await callTool(deps, name, name.startsWith("prepare") ? prepare : { reviewId: "review-1" })).isError, true);
  }
  assert.equal(calls.length, 0);
  deps.orchestrator = true;
  for (const name of ["prepare_descendant_video_evidence_review", "get_descendant_video_evidence_provenance"]) {
    assert.ok((await listed()).includes(name), name);
  }
  assert.equal((await callTool(deps, "prepare_descendant_video_evidence_review", { ...prepare, reviewerModel: "other" })).isError, true,
    "the Orchestrator cannot choose the reviewer, model or budget");
  for (const contract of [undefined, { id: "wollipog-paced-video-review-v1", revision: 2 }]) {
    declaration = { protocolVersion: 223, ...(contract ? { pacedVideoReviewContract: contract } : {}) };
    assert.equal((await callTool(deps, "prepare_descendant_video_evidence_review", prepare)).isError, true);
    assert.equal((await callTool(deps, "get_descendant_video_evidence_provenance", { reviewId: "review-1" })).isError, true);
    assert.equal(calls.some((call) => call.method === "POST"), false, "no POST without the exact contract");
  }
  declaration = { protocolVersion: 223, pacedVideoReviewContract: { id: "wollipog-paced-video-review-v1", revision: 1 } };
  assert.equal((await callTool(deps, "prepare_descendant_video_evidence_review", prepare)).isError, undefined);
  assert.equal(calls.at(-1)?.url, `${CP_URL}/api/sessions/${SELF_ID}/video-evidence-review/prepare`);
  assert.deepEqual(calls.at(-1)?.body, { childSessionId: "child", occurrenceId: "original-gate", evidenceId: "original-video" });
  const provenance = await callTool(deps, "get_descendant_video_evidence_provenance", { reviewId: "review-1" });
  assert.deepEqual(resultJson(provenance), { ok: true, status: "pending", reason: "reviewing" });
  assert.equal(calls.at(-1)?.url, `${CP_URL}/api/sessions/${SELF_ID}/video-evidence-review/provenance`);
  assert.deepEqual(calls.at(-1)?.body, { reviewId: "review-1" });
});

/* docs/design-system.md §17.2 retires protocol numbers and "control plane" from sentences agents relay
 * to people. Each floor refuses with a sentence naming what to update, keeps its alternative, and
 * returns the versions beside it as fields (#3265). The conditions are the existing floors. */
const NEWER_WOLLIPOG_REFUSALS: ReadonlyArray<{
  tool: string;
  args: Record<string, unknown>;
  floor: keyof typeof RUNNER_CAPABILITY_MIN_PROTOCOL;
  error: string;
}> = [
  { tool: "get_campaign_issue_scope", args: {}, floor: "campaignIssueScopeChanges",
    error: "Campaign issue scope changes need a newer version of Wollipog. Update Wollipog and try again." },
  { tool: "list_workflow_decisions", args: {}, floor: "descendantWorkflowDecisionInspection",
    error: "Descendant reads and decision lists need a newer version of Wollipog. Update Wollipog and try again. " +
      "Self get_workflow_decision still works; list_descendant_requests shows pending requests only, and a 404 never proves consumption." },
  { tool: "allocate_campaign_budget", args: { sessionId: "s_worker", costUsd: 10 }, floor: "campaignBudgetAdmission",
    error: "Campaign allocations need a newer version of Wollipog. Update Wollipog and try again." },
  { tool: "request_github_issue_closure", args: {}, floor: "orchestratorIssueClosure",
    error: "Human-approved issue closure needs a newer version of Wollipog. Update Wollipog and try again." },
  { tool: "request_github_issue_closure", args: { repository: "other/repo" }, floor: "locationIssueClosure",
    error: "Closing an issue in another campaign repository needs a newer version of Wollipog. Update Wollipog and try again." },
  { tool: "record_campaign_plan", args: { items: [] }, floor: "campaignWorkLedger",
    error: "The campaign work ledger needs a newer version of Wollipog. Update Wollipog and try again." },
  { tool: "create_session", args: { runnerId: "r1", agentId: "claude-code", workspaceId: "ws", campaignWorkItemId: "cwi_1" },
    floor: "campaignWorkItemAtCreation",
    error: "Naming a campaign work item at child creation needs a newer version of Wollipog. Update Wollipog and try again; no child was created." },
  { tool: "create_session", args: { runnerId: "r1", agentId: "claude-code", workspaceId: "ws", effort: "high" },
    floor: "sessionAgentControlReasoningEffort",
    error: "Reasoning effort selection needs a newer version of Wollipog. Update Wollipog, or omit effort to keep the default." },
  { tool: "discard_worktree", args: { path: "/repo/old" }, floor: "sessionWorktreeRetirement",
    error: "Managed worktree retirement needs a newer version of Wollipog. Update Wollipog before discarding a runner-owned worktree." },
  { tool: "stop_background_job", args: { sessionId: "s_child", jobId: "b1" }, floor: "backgroundJobStop",
    error: "Stopping one background job needs a newer version of Wollipog. Update Wollipog and try again." },
  { tool: "release_queue_hold", args: { sessionId: "s_child", holdId: "worktree-rebind:5000" }, floor: "queueHoldRelease",
    error: "Releasing a queue hold needs a newer version of Wollipog. Update Wollipog and try again." },
  { tool: "consume_workflow_decision",
    args: { occurrenceId: "o1", resourceSnapshot: { category: "pr_merge" }, action: { kind: "pr_merge_enqueue", command: "gh pr merge" } },
    floor: "workflowDecisionActionAdmission",
    error: "PR merge action admission needs a newer version of Wollipog. Update Wollipog before consuming this approval." },
  { tool: "resolve_descendant_workflow_decision",
    args: { sessionId: "s_child", occurrenceId: "o1", outcome: "approve", childMessage: "Go ahead." },
    floor: "workflowDecisionChildMessage",
    error: "A child-facing decision message needs a newer version of Wollipog. Resolve without childMessage and send it with prompt_session, or update Wollipog." },
  { tool: "reconcile_workflow_decision", args: { occurrenceId: "o1", resourceSnapshot: { category: "pr_merge" } },
    floor: "workflowDecisionActionReconciliation",
    error: "PR merge reconciliation needs a newer version of Wollipog. Update Wollipog before reconciling this approval." },
];

test("version-floor refusals name Wollipog and return the versions as fields, not in the sentence (#3265)", async () => {
  for (const { tool, args, floor, error } of NEWER_WOLLIPOG_REFUSALS) {
    const required = RUNNER_CAPABILITY_MIN_PROTOCOL[floor];
    const { deps, calls } = makeDeps();
    deps.orchestrator = true;
    deps.controlPlaneProtocolVersion = required - 1;
    const refused = await callTool(deps, tool, args);
    assert.equal(refused.isError, true, `${tool} refuses below ${floor}`);
    assert.deepEqual(resultJson(refused), {
      error, requiredControlPlaneProtocolVersion: required, controlPlaneProtocolVersion: required - 1,
    }, `${tool} below ${floor}`);
    assert.doesNotMatch(error, /control plane|protocol|v\d/iu);
    assert.equal(calls.length, 0, `${tool} refuses before contacting Wollipog`);

    // The floor itself is unchanged: one version newer passes this check and reaches Wollipog.
    const current = makeDeps(() => ({ status: 200, body: {} }));
    current.deps.orchestrator = true;
    current.deps.controlPlaneProtocolVersion = required;
    const admitted = await callTool(current.deps, tool, args);
    assert.notDeepEqual(admitted.isError ? resultJson(admitted).requiredControlPlaneProtocolVersion : undefined, required,
      `${tool} at ${floor} is admitted`);
  }
});

test("a version-floor refusal whose Wollipog version is unknown omits it and keeps the cause (#3265)", async () => {
  const { deps } = makeDeps(() => ({ status: 503, body: { error: "unavailable" } }));
  const refused = await callTool(deps, "discard_worktree", { path: "/repo/old" });
  assert.equal(refused.isError, true);
  const body = resultJson(refused);
  assert.deepEqual(Object.keys(body).sort(), ["error", "requiredControlPlaneProtocolVersion"]);
  assert.equal(body.requiredControlPlaneProtocolVersion, RUNNER_CAPABILITY_MIN_PROTOCOL.sessionWorktreeRetirement);
  assert.match(body.error, /^Could not check whether Wollipog supports managed worktree retirement: .*unavailable/u);
  assert.doesNotMatch(body.error, /control plane|protocol v/iu);

  const older = makeDeps(() => ({ status: 200, body: { protocolVersion: "unknown" } }));
  older.deps.orchestrator = true;
  const unreported = await callTool(older.deps, "allocate_campaign_budget", { sessionId: "s_worker", costUsd: 10 });
  assert.deepEqual(resultJson(unreported), {
    error: "Campaign allocations need a newer version of Wollipog. Update Wollipog and try again.",
    requiredControlPlaneProtocolVersion: RUNNER_CAPABILITY_MIN_PROTOCOL.campaignBudgetAdmission,
  });
});

test("review attempt recovery refuses an older control plane before requesting or spending approval", async () => {
  const { deps, calls } = makeDeps();
  const required = RUNNER_CAPABILITY_MIN_PROTOCOL.reviewAttemptRecovery;
  deps.controlPlaneProtocolVersion = required - 1;
  const target = { repository: "o/r", headSha: "a".repeat(40) };
  const ask = await callTool(deps, "request_workflow_decision", { requestId: "retry", resourceKey: "review_attempt_recovery:second",
    resourceSnapshot: { ...target, category: "review_attempt_recovery", pullRequest: 1, epoch: 1, round: 1,
      lastReviewSessionId: "second", reason: "Configuration corrected." } });
  const run = await callTool(deps, "request_review_session", { ...target, number: 1, brief: "B", recoveryOccurrenceId: "wd_test" });
  for (const result of [ask, run]) assert.match(resultText(result), /newer Wollipog/u);
  assert.equal(calls.length, 0);
});

test("review session tools are self-scoped session tools behind their own floor (#3368)", async () => {
  const required = RUNNER_CAPABILITY_MIN_PROTOCOL.reviewSession;
  const old = makeDeps();
  old.deps.controlPlaneProtocolVersion = required - 1;
  const refused = await callTool(old.deps, "request_review_session", { repository: "o/r", number: 1, headSha: "a".repeat(40), brief: "B" });
  assert.deepEqual(resultJson(refused), {
    error: "Review sessions need a newer version of Wollipog. Update Wollipog and try again.",
    requiredControlPlaneProtocolVersion: required, controlPlaneProtocolVersion: required - 1,
  });
  assert.equal(old.calls.length, 0);

  const orchestrator = makeDeps();
  orchestrator.deps.orchestrator = true;
  orchestrator.deps.controlPlaneProtocolVersion = required;
  const listed = await dispatch({ jsonrpc: "2.0", id: 1, method: "tools/list" }, orchestrator.deps);
  const names = (listed!.result as { tools: { name: string }[] }).tools.map((tool) => tool.name);
  assert.equal(names.includes("request_review_session"), false, "an Orchestrator coordinates; it does not review its own pull request");

  const { deps, calls } = makeDeps(() => ({ status: 200, body: { reviewSessionId: "s_review", terminal: false } }));
  deps.controlPlaneProtocolVersion = required;
  const base = `${CP_URL}/api/sessions/${SELF_ID}/review-sessions`;
  await callTool(deps, "request_review_session", { repository: "o/r", number: 7, headSha: "a".repeat(40), brief: "B" });
  assert.equal(calls.at(-1)?.method, "POST");
  assert.equal(calls.at(-1)?.url, base);
  assert.deepEqual(calls.at(-1)?.body, { pullRequest: { repository: "o/r", number: 7 }, headSha: "a".repeat(40), brief: "B" });
  await callTool(deps, "request_review_session", { repository: "o/r", number: 7, headSha: "a".repeat(40), brief: "B", fullReason: "Rebased" });
  assert.deepEqual(calls.at(-1)?.body, { pullRequest: { repository: "o/r", number: 7 }, headSha: "a".repeat(40), brief: "B", fullReason: "Rebased" });
  assert.deepEqual(resultJson(await callTool(deps, "get_review_session", { reviewSessionId: "s_review" })), { reviewSessionId: "s_review", terminal: false });
  assert.equal(calls.at(-1)?.url, `${base}/s_review`);
  await callTool(deps, "list_review_sessions", { limit: 5, afterReviewSessionId: "s_review" });
  assert.equal(calls.at(-1)?.url, `${base}?limit=5&afterReviewSessionId=s_review`);
  await callTool(deps, "cancel_review_session", { reviewSessionId: "s_review" });
  assert.equal(calls.at(-1)?.method, "POST");
  assert.equal(calls.at(-1)?.url, `${base}/s_review/cancel`);
});

test("retired review tools are absent from both presets and refuse locally on every peer version", async () => {
  const retired = ["request_cross_model_review", "get_cross_model_review", "list_cross_model_reviews", "cancel_cross_model_review",
    "run_campaign_review_job", "get_campaign_review_job", "list_campaign_review_jobs", "get_campaign_review_report"];
  for (const orchestrator of [false, true]) for (const version of [undefined, 223, 243, PROTOCOL_VERSION]) {
    const { deps, calls } = makeDeps();
    deps.orchestrator = orchestrator; deps.controlPlaneProtocolVersion = version;
    const listed = await dispatch({ jsonrpc: "2.0", id: 1, method: "tools/list" }, deps);
    const names = listed!.result.tools.map((tool: { name: string }) => tool.name);
    for (const name of retired) {
      assert.equal(names.includes(name), false, name);
      assert.match(resultText(await callTool(deps, name)), /retired.*request_review_session/u);
      assert.match(resultText(await executeManagerTool(name, {}, deps)), /retired.*review session/u);
    }
    assert.equal(calls.length, 0, "old and unknown control planes never receive legacy requests");
  }
});

test("wait_pull_request reads a GitLab merge request through glab, never gh or the control plane (#3602)", async () => {
  const { deps, calls } = makeDeps();
  const head = "5c1e0b7a90f2c3d4e5f60718293a4b5c6d7e8f90";
  const project = "gitlab.example.com/platform/agents/wollipog";
  const glabCalls: string[][] = [];
  deps.gh = async () => { throw new Error("a GitLab merge request never reaches gh"); };
  deps.glab = async (args) => {
    glabCalls.push(args);
    const json = (value: unknown) => ({ stdout: JSON.stringify(value), stderr: "", code: null, timedOut: false });
    const path = args[1] ?? "";
    if (path.includes("merge_trains")) return { stdout: "", stderr: "glab: 404 Not Found (HTTP 404)", code: 1, timedOut: false };
    if (path.endsWith("/merge_requests/7")) return json({ iid: 7, state: "opened", draft: false, sha: head, target_branch: "main",
      web_url: `https://${project}/-/merge_requests/7`, head_pipeline: { id: 9, status: "success" } });
    return json({ only_allow_merge_if_pipeline_succeeds: true });
  };
  const summary = resultJson(await callTool(deps, "wait_pull_request", {
    pullRequest: `https://${project}/-/merge_requests/7`, headSha: head.toUpperCase(), timeoutMs: 60_000,
  }));
  assert.equal(summary.forge, "gitlab");
  assert.equal(summary.outcome, "checks_passed");
  assert.equal(calls.length, 0, "no control-plane request");
  assert.ok(glabCalls.length > 0 && glabCalls.every((args) => args[0] === "api" && args.at(-1) === "gitlab.example.com"));
  const bare = await callTool(deps, "wait_pull_request", { pullRequest: "group/sub/project!7" });
  assert.equal(bare.isError, true, "a GitLab project without its host is refused");
});

test("request_campaign_issue_scope_change sends a structured proposal only to a v308 control plane (#4282)", async () => {
  const { deps, calls } = makeDeps(() => ({ status: 201, body: { occurrenceId: "scope_1", authority: "orchestrator" } }));
  deps.orchestrator = true;
  const proposal = { issues: [{ repository: "owner/repo", number: 12, origin: "owner_named", rationale: "The owner names #12." }],
    requestedCount: null, constraints: [], withheldOperations: [] };
  const args = { requestId: "scope-1", expectedRevision: 2, explanation: "Fix what the owner named.",
    additions: [{ repository: "owner/repo", number: 12 }], removals: [], proposal };
  const listed = await dispatch({ jsonrpc: "2.0", id: 3, method: "tools/list" }, deps);
  const tool = (listed!.result.tools as Array<{ name: string; inputSchema: { properties: Record<string, { required?: string[] }> } }>)
    .find((candidate) => candidate.name === "request_campaign_issue_scope_change")!;
  assert.deepEqual(tool.inputSchema.properties.proposal!.required, ["issues", "requestedCount", "constraints", "withheldOperations"]);
  deps.controlPlaneProtocolVersion = RUNNER_CAPABILITY_MIN_PROTOCOL.campaignScopeProposals;
  assert.equal((await callTool(deps, "request_campaign_issue_scope_change", args)).isError, undefined);
  assert.equal(calls.at(-1)!.url, `${CP_URL}/api/sessions/${SELF_ID}/campaign/issue-scope/proposals`);
  assert.deepEqual(calls.at(-1)!.body, args);
  // An older control plane reads no proposal: it is left out, and the change is still proposed.
  deps.controlPlaneProtocolVersion = RUNNER_CAPABILITY_MIN_PROTOCOL.campaignScopeProposals - 1;
  assert.equal((await callTool(deps, "request_campaign_issue_scope_change", args)).isError, undefined);
  const { proposal: _omitted, ...withoutProposal } = args;
  assert.deepEqual(calls.at(-1)!.body, withoutProposal);
  // A repository name is never dropped: leaving it out would widen what the owner limited (#4118).
  const named = { ...args, proposal: { ...proposal, repositoryNames: ["the api repo"] } };
  const before = calls.length;
  for (const version of [RUNNER_CAPABILITY_MIN_PROTOCOL.campaignScopeProposals - 1, RUNNER_CAPABILITY_MIN_PROTOCOL.repositoryQualifiedProposals - 1]) {
    deps.controlPlaneProtocolVersion = version;
    const refused = await callTool(deps, "request_campaign_issue_scope_change", named);
    assert.equal(refused.isError, true);
    assert.match(JSON.stringify(refused), /repositoryNames/u);
  }
  assert.equal(calls.filter((call) => call.url.endsWith("/campaign/issue-scope/proposals")).length, calls.slice(0, before).filter((call) => call.url.endsWith("/campaign/issue-scope/proposals")).length);
  // A v318 control plane reads one name, in the field it knows, and several can't be sent (#4117).
  deps.controlPlaneProtocolVersion = RUNNER_CAPABILITY_MIN_PROTOCOL.repositoryQualifiedProposals;
  assert.equal((await callTool(deps, "request_campaign_issue_scope_change", named)).isError, undefined);
  assert.deepEqual(calls.at(-1)!.body, { ...args, proposal: { ...proposal, repositoryName: "the api repo" } });
  const several = { ...args, proposal: { ...proposal, repositoryNames: ["the api repo", "web"] } };
  const sent = calls.length;
  const refused = await callTool(deps, "request_campaign_issue_scope_change", several);
  assert.equal(refused.isError, true);
  assert.match(JSON.stringify(refused), /repositoryNames/u);
  assert.equal(calls.filter((call, index) => index >= sent && call.url.endsWith("/campaign/issue-scope/proposals")).length, 0, "no part of a limit is sent");
  deps.controlPlaneProtocolVersion = RUNNER_CAPABILITY_MIN_PROTOCOL.campaignRepositoryLimits;
  assert.equal((await callTool(deps, "request_campaign_issue_scope_change", several)).isError, undefined);
  assert.deepEqual(calls.at(-1)!.body, several);
  // Nor is an epic's repository: left out, the same number would be read in the launch repository.
  const lineage = { ...args, lineage: { kind: "epic", epic: 40, repository: "owner/api" } };
  const issueScope = `${CP_URL}/api/sessions/${SELF_ID}/campaign/issue-scope`;
  const reads = calls.length;
  deps.controlPlaneProtocolVersion = RUNNER_CAPABILITY_MIN_PROTOCOL.repositoryQualifiedEpics - 1;
  assert.match(JSON.stringify(await callTool(deps, "request_campaign_issue_scope_change", lineage)), /an epic in another repository/u);
  assert.match(JSON.stringify(await callTool(deps, "get_campaign_issue_scope", { epic: 40, repository: "owner/api" })), /an epic in another repository/u);
  assert.equal(calls.slice(reads).filter((call) => call.url.startsWith(issueScope)).length, 0);
  deps.controlPlaneProtocolVersion = RUNNER_CAPABILITY_MIN_PROTOCOL.repositoryQualifiedEpics;
  assert.match(JSON.stringify(await callTool(deps, "get_campaign_issue_scope", { repository: "owner/api" })), /requires epic/u);
  assert.equal((await callTool(deps, "get_campaign_issue_scope", { epic: 40, repository: "owner/api" })).isError, undefined);
  assert.equal(calls.at(-1)!.url, `${issueScope}?epic=40&repository=owner%2Fapi`);
  assert.equal((await callTool(deps, "request_campaign_issue_scope_change", lineage)).isError, undefined);
  assert.deepEqual(calls.at(-1)!.body, lineage);
});

test("#5353 publication advice distinguishes a draft, approval, refusal, uncertainty and verified publication", async () => {
  const resourceSnapshot = { category: "follow_up_issue_publication", repository: "team/repo", sanitizedTitle: "Repair",
    sanitizedBody: "Details", labels: ["bug"] };
  const publicationDraft = JSON.stringify(resourceSnapshot);
  const fallback = makeDeps(() => ({ status: 409, body: { error: "Reconnect the Location.", publicationDraft } }));
  const draft = await callTool(fallback.deps, "request_workflow_decision", { requestId: "report", resourceKey: "report", resourceSnapshot });
  assert.equal(draft.isError, true);
  assert.ok(draft.content[0].text.includes(publicationDraft));
  const url = "https://github.com/team/repo/issues/42";
  for (const [outcome, expected] of [[undefined, /Approved for @fixture.*execute_workflow_decision/u], ["refused", /Nothing changed/u],
    ["uncertain", /only looks for it/u], ["already_published", /published and verified/u]] as const) {
    const { deps } = makeDeps(() => ({ status: 200, body: { resourceSnapshot, occurrenceId: "report",
      authorityEvaluation: { publicationRoute: { login: "fixture" } }, status: outcome === "already_published" ? "consumed" : "approved",
      ...(outcome ? { forgeAction: { kind: "issue_publication", outcome,
        ...(outcome === "already_published" ? { publicationVerified: true, publishedIssueUrl: url } : {}) } } : {}) } }));
    const result = await callTool(deps, "get_workflow_decision", { occurrenceId: "report" });
    const { summary } = JSON.parse(result.content[0].text);
    assert.match(summary, expected);
    assert.equal(summary.includes(url), outcome === "already_published");
  }
});
