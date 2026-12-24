import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import Fastify from "fastify";
import {
  DEFAULT_ORCHESTRATOR_DEFAULTS,
  queueHoldRecoveryAction,
  sessionHolds,
  worktreeRecoveryAction,
  type ControlPlaneToUi,
  type RunnerMetadata,
  type SessionCommandPermissions,
  type SessionHoldView,
  type SessionQueueHoldView,
  type SessionView,
  type WorktreeRecoveryView,
} from "@wollipog/protocol";
import { ControlPlaneDb } from "./db.js";
import { Hub, MAX_UI_BUFFERED_BYTES, MAX_UI_QUEUED_MESSAGES } from "./hub.js";
import type { AgentPrincipal, AuthPrincipal, HumanPrincipal } from "./identity.js";
import { mutationAuthorizationError, PULL_REQUEST_MERGE_ROUTE } from "./identity.js";
import { isAgentControlApiRouteAllowed } from "./auth.js";
import { resolveOrchestratorCampaignPolicy } from "./orchestrator-settings.js";
import { registerSessionLookupRoute } from "./session-lookup-route.js";
import {
  sessionCommandPermissions,
  sessionHoldReader,
  withCampaignHoldAdviceFor,
  withHoldAdviceFor,
  withSessionCommandPermissions,
  withSessionHoldAdviceFor,
  withVisibleCampaignChildren,
  type SessionCommandPermissionSource,
} from "./session-command-permissions.js";
import { registerVisibleCampaignChildrenHook } from "./visible-campaign-children-hook.js";

const VIEWER = "Your Viewer role is read-only.";
const STOP_JOB_OWNER = "Only the session owner or its controlling Orchestrator can stop its background jobs.";
const AGENT_UNARCHIVE = "Session credentials may archive descendants, but cannot unarchive them.";
const AGENT_DELETE = "Session credentials cannot delete sessions.";
const AGENT_ROUTE = "Session credentials cannot use this command.";
const ALL_ALLOWED: SessionCommandPermissions = {
  pauseCampaign: { allowed: true },
  changeCampaignAllocation: { allowed: true },
  stop: { allowed: true },
  restart: { allowed: true },
  stopBackgroundJob: { allowed: true },
  archive: { allowed: true },
  unarchive: { allowed: true },
  prompt: { allowed: true },
  delete: { allowed: true },
  cancelTurn: { allowed: true },
  manageQueue: { allowed: true },
  rename: { allowed: true },
  configure: { allowed: true },
  respond: { allowed: true },
  fork: { allowed: true },
  rewind: { allowed: true },
  manageReviewFindings: { allowed: true },
  manageWorktrees: { allowed: true },
  worktreeSetup: { allowed: true },
  gitActions: { allowed: true },
  mergePullRequest: { allowed: true },
};
const MERGE_ROLE = "Merging requires an Admin or Owner role.";
/** An Operator keeps every command but merging a pull request (#604). */
const OPERATOR_ALLOWED: SessionCommandPermissions = { ...ALL_ALLOWED, mergePullRequest: { allowed: false, reason: MERGE_ROLE } };
/** The commands #1864 added. An agent credential's allowlist names only the worktree routes. */
const ISSUE_COMMANDS = ["fork", "rewind", "manageReviewFindings", "manageWorktrees", "worktreeSetup"] as const;
/** The commands #1857 added, none of which an agent credential's allowlist names except configure. */
const LATER_COMMANDS = ["cancelTurn", "manageQueue", "rename", "configure", "respond"] as const;
const NON_OWNER: SessionCommandPermissions = {
  ...ALL_ALLOWED,
  pauseCampaign: { allowed: false, reason: "Only the campaign owner can pause or resume it." },
  changeCampaignAllocation: { allowed: false, reason: "Only the campaign owner can change its Orchestrator's allocation." },
  stopBackgroundJob: { allowed: false, reason: STOP_JOB_OWNER },
};

function human(role: HumanPrincipal["role"], userId = "usr_1"): HumanPrincipal {
  return {
    kind: "human", actorId: userId, userId, userName: userId, organizationId: "org_1",
    organizationName: "Org", role, deviceId: `dev_${userId}`, localBootstrap: false,
  };
}

test("a person's command permissions follow the role gate and Stop Job's owner rule (#1843)", () => {
  const child = { id: "s_child", parentSessionId: "s_parent" };
  const owns = { ownsSession: true, isDescendant: false };
  const sees = { ownsSession: false, isDescendant: false };
  for (const role of ["owner", "admin"] as const) {
    assert.deepEqual(sessionCommandPermissions(human(role), child, owns), ALL_ALLOWED, `an owning ${role} keeps every command`);
  }
  assert.deepEqual(sessionCommandPermissions(human("operator"), child, owns), OPERATOR_ALLOWED,
    "an owning operator keeps every command but merging");
  for (const role of ["owner", "admin"] as const) {
    assert.deepEqual(sessionCommandPermissions(human(role), child, sees), NON_OWNER,
      `a non-owning ${role} may stop, restart, archive, unarchive, prompt and delete, but not stop one job`);
  }
  const readOnly = { allowed: false, reason: VIEWER };
  for (const facts of [owns, sees]) {
    assert.deepEqual(sessionCommandPermissions(human("viewer"), child, facts), {
      pauseCampaign: readOnly, changeCampaignAllocation: readOnly,
      stop: readOnly, restart: readOnly, stopBackgroundJob: readOnly,
      archive: readOnly, unarchive: readOnly, prompt: readOnly, delete: readOnly,
      cancelTurn: readOnly, manageQueue: readOnly, rename: readOnly, configure: readOnly, respond: readOnly,
      fork: readOnly, rewind: readOnly, manageReviewFindings: readOnly, manageWorktrees: readOnly, worktreeSetup: readOnly,
      gitActions: readOnly, mergePullRequest: readOnly,
    }, "a Viewer is read-only even for a session its scope names");
  }
});

test("an agent credential's command permissions follow descendant confinement and the controlling Orchestrator rule (#1843)", () => {
  const scope = { organizationId: "org_1", owner: { kind: "user" as const, userId: "usr_1" } };
  const orchestrator: AgentPrincipal = {
    kind: "agent", actorId: "s_parent", credentialSessionId: "s_parent", orchestrator: true,
    organizationId: "org_1", delegatedScope: scope,
  };
  const child = { id: "s_child", parentSessionId: "s_parent" };
  const descendant = { ownsSession: false, isDescendant: true, archivedWorktreeRecoveryError: null };
  assert.deepEqual(sessionCommandPermissions(orchestrator, child, descendant), {
    ...ALL_ALLOWED,
    pauseCampaign: { allowed: false, reason: AGENT_ROUTE },
    changeCampaignAllocation: { allowed: false, reason: AGENT_ROUTE },
    unarchive: { allowed: true },
    delete: { allowed: false, reason: AGENT_DELETE },
    cancelTurn: { allowed: false, reason: AGENT_ROUTE },
    manageQueue: { allowed: false, reason: AGENT_ROUTE },
    rename: { allowed: false, reason: AGENT_ROUTE },
    respond: { allowed: false, reason: AGENT_ROUTE },
    fork: { allowed: false, reason: AGENT_ROUTE },
    rewind: { allowed: false, reason: AGENT_ROUTE },
    manageReviewFindings: { allowed: false, reason: AGENT_ROUTE },
    worktreeSetup: { allowed: false, reason: AGENT_ROUTE },
    gitActions: { allowed: false, reason: AGENT_ROUTE },
    mergePullRequest: { allowed: false, reason: AGENT_ROUTE },
  }, "the controlling Orchestrator may also unarchive its child, but cannot delete it or use a route outside its allowlist");
  assert.deepEqual(sessionCommandPermissions(orchestrator, child, { ...descendant,
    archivedWorktreeRecoveryError: "campaignWorktreeRecovery is required" }).unarchive,
    { allowed: false, reason: "campaignWorktreeRecovery is required" });

  const grandchild = sessionCommandPermissions(orchestrator, { id: "s_grandchild", parentSessionId: "s_child" }, descendant);
  assert.equal(grandchild.unarchive?.allowed, false);
  assert.deepEqual(grandchild.stop, { allowed: true });
  assert.deepEqual(grandchild.stopBackgroundJob, { allowed: false, reason: STOP_JOB_OWNER },
    "a grandchild's jobs belong to its own parent's campaign");

  const worker = sessionCommandPermissions({ ...orchestrator, orchestrator: undefined }, child, descendant);
  assert.deepEqual(worker.restart, { allowed: true });
  assert.deepEqual(worker.stopBackgroundJob, { allowed: false, reason: STOP_JOB_OWNER });
  assert.deepEqual(worker.archive, { allowed: true });
  assert.deepEqual(worker.prompt, { allowed: true });
  assert.deepEqual(worker.unarchive, { allowed: false, reason: AGENT_UNARCHIVE });

  const self = sessionCommandPermissions(orchestrator, { id: "s_parent", parentSessionId: null },
    { ownsSession: false, isDescendant: false });
  for (const command of ["stop", "restart", "stopBackgroundJob", "archive", "prompt"] as const) {
    const permission = self[command];
    assert.equal(permission?.allowed, false, `an agent cannot ${command} its own session`);
    assert.match(permission?.allowed === false ? permission.reason : "", /^The session credential may manage only its descendants\.$/u,
      "the refusal is the route's own, as a sentence");
  }
  assert.deepEqual(self.unarchive, { allowed: false, reason: AGENT_UNARCHIVE });
  assert.deepEqual(self.delete, { allowed: false, reason: AGENT_DELETE });
});

test("the commands #1857 added follow the role gate, the agent route allowlist and descendant confinement", () => {
  const child = { id: "s_child", parentSessionId: "s_parent" };
  const sees = { ownsSession: false, isDescendant: false };
  for (const role of ["owner", "admin", "operator"] as const) {
    const permissions = sessionCommandPermissions(human(role), child, sees);
    for (const command of LATER_COMMANDS) {
      assert.deepEqual(permissions[command], { allowed: true }, `a non-owning ${role} may ${command}`);
    }
  }
  const viewer = sessionCommandPermissions(human("viewer"), child, { ownsSession: true, isDescendant: false });
  for (const command of LATER_COMMANDS) {
    assert.deepEqual(viewer[command], { allowed: false, reason: VIEWER }, `a Viewer may not ${command}`);
  }

  const scope = { organizationId: "org_1", owner: { kind: "user" as const, userId: "usr_1" } };
  const worker: AgentPrincipal = {
    kind: "agent", actorId: "s_parent", credentialSessionId: "s_parent",
    organizationId: "org_1", delegatedScope: scope,
  };
  const descendant = sessionCommandPermissions(worker, child, { ownsSession: false, isDescendant: true });
  assert.deepEqual(descendant.configure, { allowed: true }, "a worker credential may configure its descendant");
  for (const command of ["cancelTurn", "manageQueue", "rename", "respond"] as const) {
    assert.deepEqual(descendant[command], { allowed: false, reason: AGENT_ROUTE },
      `no agent credential's allowlist reaches ${command}`);
  }
  const unrelated = sessionCommandPermissions(worker, { id: "s_other", parentSessionId: null },
    { ownsSession: false, isDescendant: false });
  assert.deepEqual(unrelated.configure, {
    allowed: false, reason: "The session credential may manage only its descendants.",
  }, "configure keeps descendant confinement");
  const own = sessionCommandPermissions(worker, { id: "s_parent", parentSessionId: null },
    { ownsSession: false, isDescendant: false });
  assert.deepEqual(own.configure, { allowed: false, reason: "An agent may change only its own maxChildSessions." },
    "the config route admits a credential's own session, but its service refuses every setting this verdict describes");
});

test("an agent credential's hold reader follows the routes its advice names (#1863)", () => {
  const scope = { organizationId: "org_1", owner: { kind: "user" as const, userId: "usr_1" } };
  const orchestrator: AgentPrincipal = {
    kind: "agent", actorId: "s_parent", credentialSessionId: "s_parent", orchestrator: true,
    organizationId: "org_1", delegatedScope: scope,
  };
  const worker: AgentPrincipal = { ...orchestrator, orchestrator: undefined };
  const child = { id: "s_child", parentSessionId: "s_parent" };
  const grandchild = { id: "s_grandchild", parentSessionId: "s_child" };
  const descendant = { ownsSession: false, isDescendant: true };
  const self = { ownsSession: false, isDescendant: false };
  const reader = (canStopJobs: boolean, canRestart: boolean, canManageWorktrees: boolean) =>
    ({ canStopJobs, canRestart, canManageWorktrees });

  assert.deepEqual(sessionHoldReader(orchestrator, child, descendant), reader(true, true, true),
    "the controlling Orchestrator may take every action the advice names");
  assert.deepEqual(sessionHoldReader(orchestrator, grandchild, descendant), reader(false, true, true),
    "a grandchild's jobs belong to its own parent");
  assert.deepEqual(sessionHoldReader(worker, child, descendant), reader(false, true, false),
    "a worker parent may restart its child but neither stop its jobs nor manage its worktrees");
  assert.deepEqual(sessionHoldReader(worker, { id: "s_parent", parentSessionId: null }, self), reader(false, false, true),
    "a worker manages its own worktrees, but cannot restart itself or stop its own jobs");
  const own = { id: "s_parent", parentSessionId: null };
  const policy = (strictProjectIsolation: boolean) =>
    ({ execution: { strictProjectIsolation } }) as unknown as SessionView["orchestratorPolicy"];
  assert.deepEqual(sessionHoldReader(orchestrator, own, self), reader(false, false, false),
    "an Orchestrator's own worktrees are refused under Strict Project Isolation, which is the default");
  assert.deepEqual(sessionHoldReader(orchestrator, { ...own, orchestratorPolicy: policy(false) }, self),
    reader(false, false, true));
  // A person's reader covers every hold too (#1867, #1875).
  assert.deepEqual(sessionHoldReader(human("viewer"), child, { ownsSession: true, isDescendant: false }),
    reader(false, false, false), "a Viewer may take no action the advice names, even on a session its scope names");
  for (const role of ["owner", "admin", "operator"] as const) {
    assert.deepEqual(sessionHoldReader(human(role), child, { ownsSession: false, isDescendant: false }),
      reader(false, true, true), `a non-owning ${role} may restart it and manage its worktrees, but not stop its jobs`);
    assert.deepEqual(sessionHoldReader(human(role), child, { ownsSession: true, isDescendant: false }),
      reader(true, true, true), `an owning ${role} may take every action`);
  }

  const recovery = { recoveryId: "wr_1", detectedAt: 1, selectedPath: "/w/c", expectedBranch: "fix/c", detail: "switched" };
  const queueHold = {
    kind: "worktree_rebind" as const, holdId: "qh_1", since: 1, target: "/w/next", queuedPrompts: 1,
    unfinishedBackgroundJobs: 1, canStopJobs: true as const,
  };
  const view = { worktreeRecovery: recovery, queueHold, holds: sessionHolds({ worktreeRecovery: recovery, queueHold }) };
  assert.equal(withHoldAdviceFor(view, undefined), view, "no reader leaves the view as it is");
  const tailored = withHoldAdviceFor(view, reader(false, true, false));
  assert.deepEqual(tailored.holds, sessionHolds({ worktreeRecovery: recovery, queueHold }, [], reader(false, true, false)));
  assert.deepEqual(tailored.holds?.map((hold) => hold.holdId), ["wr_1", "qh_1"]);
  assert.doesNotMatch(tailored.holds?.map((hold) => hold.recoveryAction).join(" ") ?? "",
    /stop_background_job|select_worktree|create_worktree/u);
  assert.deepEqual(withHoldAdviceFor(view, reader(true, true, true)).holds, view.holds,
    "a reader allowed everything reads the server's copy");
  const stale = { ...view, queueHold: { ...queueHold, holdId: "qh_2" } };
  assert.equal(withHoldAdviceFor(stale, reader(false, false, false)).holds?.[1], view.holds[1],
    "a hold with no matching record is left as written");
});

test("a campaign's held children are written for the agent credential reading it, wherever the campaign is embedded (#1863)", () => {
  const scope = { organizationId: "org_1", owner: { kind: "user" as const, userId: "usr_1" } };
  // A nested Orchestrator: its root campaign lists every descendant, its own session included.
  const nested: AgentPrincipal = {
    kind: "agent", actorId: "s_nested", credentialSessionId: "s_nested", orchestrator: true,
    organizationId: "org_1", delegatedScope: scope,
  };
  const recovery = { recoveryId: "wr_1", detectedAt: 1, selectedPath: "/w/n", expectedBranch: "fix/n", detail: "switched" };
  const queueHold = {
    kind: "worktree_rebind" as const, holdId: "qh_1", since: 1, target: "/w/next", queuedPrompts: 1,
    unfinishedBackgroundJobs: 1, canStopJobs: true as const,
  };
  const policy = (strictProjectIsolation: boolean) =>
    ({ execution: { strictProjectIsolation } }) as unknown as SessionView["orchestratorPolicy"];
  const records = new Map<string, ReturnType<SessionCommandPermissionSource["sessionHoldRecords"]> extends
    Map<string, infer R> ? R : never>([
    ["s_nested", { parentSessionId: "s_root", orchestratorPolicy: policy(false), worktreeRecovery: recovery }],
    ["s_grandchild", { parentSessionId: "s_child", queueHold }],
  ]);
  const source: SessionCommandPermissionSource = {
    isSessionOwner: () => false,
    isSessionDescendant: (ancestor, target) => ancestor === "s_nested" && target === "s_grandchild",
    canAccessSession: () => true,
    sessionHoldRecords: (ids) => new Map(ids.flatMap((id) => records.has(id) ? [[id, records.get(id)!] as const] : [])),
  };
  const projection = {
    heldChildren: [
      { sessionId: "s_nested", holds: sessionHolds({ worktreeRecovery: recovery }) },
      { sessionId: "s_grandchild", holds: sessionHolds({ queueHold }) },
      { sessionId: "s_gone", holds: sessionHolds({ queueHold }) },
    ],
  };
  const advice = (value: typeof projection) => value.heldChildren.map((child) => child.holds[0]?.recoveryAction ?? "");

  const [own, grandchild, gone] = advice(withCampaignHoldAdviceFor(source, nested, projection));
  assert.match(own!, /select_worktree/u, "an Orchestrator without Strict Project Isolation may recover its own worktree");
  assert.doesNotMatch(grandchild!, /stop_background_job/u, "a grandchild's jobs are not the Orchestrator's to stop");
  assert.match(grandchild!, /restart/u, "it may still restart a descendant");
  assert.equal(gone, projection.heldChildren[2]!.holds[0]!.recoveryAction, "a child with no record is left as written");
  records.set("s_nested", { ...records.get("s_nested")!, orchestratorPolicy: policy(true) });
  assert.doesNotMatch(advice(withCampaignHoldAdviceFor(source, nested, projection))[0]!, /select_worktree/u,
    "under Strict Project Isolation it may not");
  assert.deepEqual(withCampaignHoldAdviceFor({ ...source, isSessionOwner: () => true }, human("owner"), projection),
    projection, "a person who may take every action reads the server's copy");

  // The same rewrite reaches a campaign embedded in a session view, which prompt_session returns
  // for a nested Orchestrator as get_session does.
  const view = { id: "s_nested", orchestratorCampaign: projection } as unknown as SessionView;
  const embedded = withSessionHoldAdviceFor(source, nested, view, undefined).orchestratorCampaign as typeof projection;
  assert.deepEqual(advice(embedded), advice(withCampaignHoldAdviceFor(source, nested, projection)));
  assert.doesNotMatch(advice(embedded)[1]!, /stop_background_job/u);
});

test("a person's Held Children advice is written for them, looking up only the ownership it reads (#1867, #1875)", () => {
  const recovery = { recoveryId: "wr_1", detectedAt: 1, selectedPath: "/w/c", expectedBranch: "fix/c", detail: "switched" };
  const queueHold = {
    kind: "worktree_rebind" as const, holdId: "qh_1", since: 1, target: "/w/next", queuedPrompts: 1,
    unfinishedBackgroundJobs: 1, canStopJobs: true as const,
  };
  // A runner that cannot stop one job: its advice reads only whether the person may restart.
  const { canStopJobs: _canStopJobs, ...unstoppable } = { ...queueHold, holdId: "qh_3" };
  const view = { worktreeRecovery: recovery, queueHold, holds: sessionHolds({ worktreeRecovery: recovery, queueHold }) };
  const refused = withHoldAdviceFor(view, { canManageWorktrees: false }).holds!;
  assert.equal(refused[0]!.recoveryAction, worktreeRecoveryAction(recovery, { canManageWorktrees: false }));
  assert.doesNotMatch(refused[0]!.recoveryAction, /select_worktree|create_worktree/u);
  assert.match(refused[0]!.recoveryAction, /branch fix\/c in \/w\/c/u, "the branch to restore is still named");
  assert.equal(refused[1], view.holds[1], "a reader without canStopJobs leaves queue-hold advice as written");

  const both = { recoveryId: "wr_2", detectedAt: 1, selectedPath: "/w/b", expectedBranch: "fix/b", detail: "switched" };
  const bothQueue = { ...queueHold, holdId: "qh_2" };
  const records: ReturnType<SessionCommandPermissionSource["sessionHoldRecords"]> = new Map([
    ["s_queue", { parentSessionId: "s_orch", queueHold }],
    ["s_wt", { parentSessionId: "s_orch", worktreeRecovery: recovery }],
    ["s_both", { parentSessionId: "s_orch", worktreeRecovery: both, queueHold: bothQueue }],
    ["s_unstoppable", { parentSessionId: "s_orch", queueHold: unstoppable }],
  ]);
  let recordReads: string[][] = [];
  let ownerLookups: string[] = [];
  let owned = new Set<string>();
  const source: SessionCommandPermissionSource = {
    isSessionOwner: (_principal, id) => { ownerLookups.push(id); return owned.has(id); },
    isSessionDescendant: () => false,
    canAccessSession: () => true,
    sessionHoldRecords: (ids) => {
      recordReads.push([...ids]);
      return new Map(ids.flatMap((id) => records.has(id) ? [[id, records.get(id)!] as const] : []));
    },
  };
  // The projection lists every held child, whether or not the reader's dashboard has loaded it.
  const projection = {
    heldChildren: [
      { sessionId: "s_queue", holds: sessionHolds({ queueHold }) },
      { sessionId: "s_wt", holds: sessionHolds({ worktreeRecovery: recovery }) },
      { sessionId: "s_both", holds: sessionHolds({ worktreeRecovery: both, queueHold: bothQueue }) },
      { sessionId: "s_unstoppable", holds: sessionHolds({ queueHold: unstoppable }) },
    ],
  };
  const writtenFor = (principal: HumanPrincipal) => {
    recordReads = [];
    ownerLookups = [];
    return withCampaignHoldAdviceFor(source, principal, projection).heldChildren.map((child) => child.holds);
  };
  const reader = (canStopJobs: boolean, canRestart: boolean, canManageWorktrees: boolean) =>
    ({ canStopJobs, canRestart, canManageWorktrees });

  const none = reader(false, false, false);
  const forViewer = writtenFor(human("viewer"));
  assert.deepEqual(forViewer, [
    sessionHolds({ queueHold }, [], none),
    sessionHolds({ worktreeRecovery: recovery }, [], none),
    sessionHolds({ worktreeRecovery: both, queueHold: bothQueue }, [], none),
    sessionHolds({ queueHold: unstoppable }, [], none),
  ], "a Viewer's advice is written for them, for every hold kind");
  assert.doesNotMatch(forViewer.flat().map((hold) => hold.recoveryAction).join(" "),
    /stop_background_job|Stop Job|restart|select_worktree|create_worktree/u, "and names no action they could take");
  assert.deepEqual(recordReads, [["s_queue", "s_wt", "s_both", "s_unstoppable"]], "every held child is read");
  assert.deepEqual(ownerLookups, [], "but the role gate refuses a Viewer before ownership is read");

  const nonOwner = reader(false, true, true);
  assert.doesNotMatch(sessionHolds({ queueHold }, [], nonOwner)[0]!.recoveryAction, /stop_background_job|Stop Job/u);
  for (const role of ["owner", "admin", "operator"] as const) {
    assert.deepEqual(writtenFor(human(role)), [
      sessionHolds({ queueHold }, [], nonOwner),
      projection.heldChildren[1]!.holds,
      sessionHolds({ worktreeRecovery: both, queueHold: bothQueue }, [], nonOwner),
      projection.heldChildren[3]!.holds,
    ], `a non-owning ${role} may restart and manage the worktrees, but not stop a job`);
    assert.deepEqual(ownerLookups, ["s_queue", "s_both"],
      "only the children whose runner can stop a job have their ownership looked up");
    owned = new Set(["s_queue", "s_both"]);
    assert.deepEqual(writtenFor(human(role)), projection.heldChildren.map((child) => child.holds),
      `an owning ${role} reads the server's copy`);
    owned = new Set();
  }

  // An agent credential's advice covers every hold, and it reads every held child (#1863).
  recordReads = [];
  const worker: AgentPrincipal = {
    kind: "agent", actorId: "s_orch", credentialSessionId: "s_orch", organizationId: "org_1",
    delegatedScope: { organizationId: "org_1", owner: { kind: "user", userId: "usr_1" } },
  };
  const forAgent = withCampaignHoldAdviceFor(source, worker, projection).heldChildren;
  assert.deepEqual(recordReads, [["s_queue", "s_wt", "s_both", "s_unstoppable"]]);
  assert.notEqual(forAgent[0]!.holds[0]!.recoveryAction, projection.heldChildren[0]!.holds[0]!.recoveryAction,
    "its queue-hold advice is written for it");
});

test("a held child whose runner can only release its hold has its ownership read for a person's advice (#3752)", () => {
  const releasable: SessionQueueHoldView = {
    kind: "provider_account_switch", holdId: "qh_release", since: 1, target: "Work", queuedPrompts: 1,
    unfinishedBackgroundJobs: 1, canRelease: true,
  };
  let owned = false;
  const ownerLookups: string[] = [];
  const source: SessionCommandPermissionSource = {
    isSessionOwner: (_principal, id) => { ownerLookups.push(id); return owned; },
    isSessionDescendant: () => false,
    canAccessSession: () => true,
    sessionHoldRecords: () => new Map([["s_release", { parentSessionId: "s_orch", queueHold: releasable }]]),
  };
  const projection = { heldChildren: [{ sessionId: "s_release", holds: sessionHolds({ queueHold: releasable }) }] };
  const advice = () => withCampaignHoldAdviceFor(source, human("admin"), projection).heldChildren[0]!.holds[0]!.recoveryAction;
  assert.doesNotMatch(advice(), /release_queue_hold|Proceed Now/u, "a non-owner cannot release it");
  assert.deepEqual(ownerLookups, ["s_release"], "the child's ownership is read even though no job can be stopped alone");
  owned = true;
  assert.match(advice(), /release_queue_hold \(hold qh_release\)/u, "its owner is told how to release it");
  assert.doesNotMatch(advice(), /stop_background_job/u, "no single job can be stopped on this runner");
});

test("a person's session reads and live updates carry worktree-recovery advice written for them (#1867)", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "person-hold-advice-"));
  const database = join(root, "control-plane.db");
  const recovery: WorktreeRecoveryView = {
    recoveryId: "wr-1", detectedAt: 10, selectedPath: "/w/child", expectedBranch: "fix/child", detail: "branch switched",
  };
  const queueHold: SessionQueueHoldView = {
    kind: "worktree_rebind", holdId: "qh-1", since: 10, target: "/w/next", queuedPrompts: 1,
    unfinishedBackgroundJobs: 1, canStopJobs: true, restartKeepsQueue: true,
  };
  const seed = ControlPlaneDb.open(database);
  const local = seed.localIdentityContext();
  try {
    seed.registerRunner({ runnerId: "r", hostname: "test", os: "linux", version: "test", agents: [], workspaces: [] }, 1, 55);
    for (const [userId, role] of [["usr_admin", "admin"], ["usr_viewer", "viewer"], ["usr_viewer_2", "viewer"]] as const) {
      seed.createIdentityMember({ userId, displayName: userId, organizationId: local.organizationId, role, now: 2 });
    }
    const scope = { organizationId: local.organizationId, owner: { kind: "organization" as const, organizationId: local.organizationId } };
    seed.createSession({ id: "orch", runnerId: "r", workspaceId: null, agentId: null, title: "Orchestrator",
      useWorktree: false, driver: "codex", config: { permissionMode: "orchestrator" },
      orchestratorPolicy: resolveOrchestratorCampaignPolicy(DEFAULT_ORCHESTRATOR_DEFAULTS, "system_default", {}),
      scope, now: 3 });
    for (const id of ["orch-wt", "orch-queue"]) {
      seed.createSession({ id, parentSessionId: "orch", runnerId: "r", workspaceId: null, agentId: null, title: id,
        useWorktree: false, driver: "codex", config: {}, scope, now: 4 });
    }
  } finally { seed.close(); }
  // The holds as the runner reports them, stored the way a session snapshot stores them.
  const raw = new DatabaseSync(database);
  try {
    raw.prepare("UPDATE sessions SET worktree_recovery=? WHERE id=?").run(JSON.stringify(recovery), "orch-wt");
    raw.prepare("UPDATE sessions SET queue_hold=? WHERE id=?").run(JSON.stringify(queueHold), "orch-queue");
  } finally { raw.close(); }
  const db = ControlPlaneDb.open(database);
  const member = (userId: string, role: HumanPrincipal["role"]): HumanPrincipal => ({
    ...human(role, userId), organizationId: local.organizationId, organizationName: local.organizationName,
  });
  const admin = member("usr_admin", "admin");
  const viewer = member("usr_viewer", "viewer");
  const app = Fastify();
  const principals: Record<string, AuthPrincipal> = { admin, viewer };
  registerSessionLookupRoute(app, { db, requestPrincipal: (req) => principals[String(req.headers.authorization)] ?? null });
  await app.ready();
  t.after(async () => { await app.close(); db.close(); rmSync(root, { recursive: true, force: true }); });

  const serverCopy = worktreeRecoveryAction(recovery);
  const viewerCopy = worktreeRecoveryAction(recovery, { canManageWorktrees: false });
  const queueCopy = queueHoldRecoveryAction(queueHold);
  // The queue-hold advice is written for a Viewer too (#1875).
  const viewerQueueCopy = queueHoldRecoveryAction(queueHold, { canStopJobs: false, canRestart: false });
  const read = async (who: string, id: string) => {
    const response = await app.inject({ method: "GET", url: `/api/sessions/lookup/by-id?id=${id}`, headers: { authorization: who } });
    assert.equal(response.statusCode, 200);
    return (response.json() as { session: SessionView }).session;
  };
  const heldAdvice = (session: SessionView | undefined) => Object.fromEntries((session?.orchestratorCampaign?.heldChildren ?? [])
    .map((child) => [child.sessionId, child.holds.map((hold: SessionHoldView) => hold.recoveryAction)]));

  assert.deepEqual(heldAdvice(await read("viewer", "orch")), { "orch-wt": [viewerCopy], "orch-queue": [viewerQueueCopy] },
    "a Viewer's Held Children do not name select_worktree or create_worktree");
  assert.deepEqual(heldAdvice(await read("admin", "orch")), { "orch-wt": [serverCopy], "orch-queue": [queueCopy] });
  assert.deepEqual((await read("viewer", "orch-wt")).holds?.map((hold) => hold.recoveryAction), [viewerCopy],
    "the held session's own view is written for the Viewer too");
  assert.deepEqual((await read("admin", "orch-wt")).holds?.map((hold) => hold.recoveryAction), [serverCopy]);

  const hub = new Hub(db);
  const connect = (principal: HumanPrincipal) => {
    const messages: ControlPlaneToUi[] = [];
    hub.addUiClient({ send: (data: string) => messages.push(JSON.parse(data) as ControlPlaneToUi) },
      { deviceId: principal.deviceId, principal, close: () => {} });
    return messages;
  };
  const clients = {
    admin: connect(admin), viewer: connect(viewer), otherViewer: connect(member("usr_viewer_2", "viewer")),
  };
  const snapshotAdvice = (messages: ControlPlaneToUi[]) => {
    const snapshot = messages[0];
    return heldAdvice(snapshot?.type === "snapshot" ? snapshot.sessions.find((s) => s.id === "orch") : undefined);
  };
  assert.deepEqual(snapshotAdvice(clients.viewer)["orch-wt"], [viewerCopy]);
  assert.deepEqual(snapshotAdvice(clients.admin)["orch-wt"], [serverCopy]);
  hub.sessionChangedById("orch");
  const upsertAdvice = (messages: ControlPlaneToUi[]) => {
    const upsert = [...messages].reverse().find((message) => message.type === "session_upsert" && message.session.id === "orch");
    return heldAdvice(upsert?.type === "session_upsert" ? upsert.session : undefined);
  };
  assert.deepEqual(upsertAdvice(clients.viewer)["orch-wt"], [viewerCopy]);
  assert.deepEqual(upsertAdvice(clients.otherViewer)["orch-wt"], [viewerCopy], "Viewers sharing a verdict share the advice");
  assert.deepEqual(upsertAdvice(clients.admin)["orch-wt"], [serverCopy]);
});

test("a person's Held Children carry queue-hold advice written for them, for a child their dashboard has not loaded (#1875)", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "person-queue-advice-"));
  const database = join(root, "control-plane.db");
  // A runner that can stop one of the child's jobs, and one that cannot, with no deadline either way.
  const stoppable: SessionQueueHoldView = {
    kind: "worktree_rebind", holdId: "qh-private", since: 10, target: "/w/next", queuedPrompts: 1,
    unfinishedBackgroundJobs: 1, canStopJobs: true,
  };
  const unstoppable: SessionQueueHoldView = {
    kind: "provider_account_switch", holdId: "qh-shared", since: 10, target: "account-2", queuedPrompts: 2,
    unfinishedBackgroundJobs: 1,
  };
  const seed = ControlPlaneDb.open(database);
  const local = seed.localIdentityContext();
  try {
    seed.registerRunner({ runnerId: "r", hostname: "test", os: "linux", version: "test", agents: [], workspaces: [] }, 1, 55);
    for (const [userId, role] of [["usr_admin", "admin"], ["usr_viewer", "viewer"], ["usr_owner", "operator"]] as const) {
      seed.createIdentityMember({ userId, displayName: userId, organizationId: local.organizationId, role, now: 2 });
    }
    const shared = { organizationId: local.organizationId, owner: { kind: "organization" as const, organizationId: local.organizationId } };
    seed.createSession({ id: "orch", runnerId: "r", workspaceId: null, agentId: null, title: "Orchestrator",
      useWorktree: false, driver: "codex", config: { permissionMode: "orchestrator" },
      orchestratorPolicy: resolveOrchestratorCampaignPolicy(DEFAULT_ORCHESTRATOR_DEFAULTS, "system_default", {}),
      scope: shared, now: 3 });
    // A child only its owner and admins can see, so a Viewer's dashboard never loads it.
    seed.createSession({ id: "held-private", parentSessionId: "orch", runnerId: "r", workspaceId: null, agentId: null,
      title: "held-private", useWorktree: false, driver: "codex", config: {},
      scope: { organizationId: local.organizationId, owner: { kind: "user", userId: "usr_owner" } }, now: 4 });
    seed.createSession({ id: "held-shared", parentSessionId: "orch", runnerId: "r", workspaceId: null, agentId: null,
      title: "held-shared", useWorktree: false, driver: "codex", config: {}, scope: shared, now: 4 });
  } finally { seed.close(); }
  const raw = new DatabaseSync(database);
  try {
    raw.prepare("UPDATE sessions SET queue_hold=? WHERE id=?").run(JSON.stringify(stoppable), "held-private");
    raw.prepare("UPDATE sessions SET queue_hold=? WHERE id=?").run(JSON.stringify(unstoppable), "held-shared");
  } finally { raw.close(); }
  const db = ControlPlaneDb.open(database);
  const member = (userId: string, role: HumanPrincipal["role"]): HumanPrincipal => ({
    ...human(role, userId), organizationId: local.organizationId, organizationName: local.organizationName,
  });
  const principals: Record<string, HumanPrincipal> = {
    admin: member("usr_admin", "admin"), viewer: member("usr_viewer", "viewer"), owner: member("usr_owner", "operator"),
  };
  const app = Fastify();
  registerSessionLookupRoute(app, { db, requestPrincipal: (req) => principals[String(req.headers.authorization)] ?? null });
  await app.ready();
  t.after(async () => { await app.close(); db.close(); rmSync(root, { recursive: true, force: true }); });

  const heldAdvice = (session: SessionView | undefined) => Object.fromEntries((session?.orchestratorCampaign?.heldChildren ?? [])
    .map((child) => [child.sessionId, child.holds.map((hold: SessionHoldView) => hold.recoveryAction)]));
  const read = async (who: string) => {
    const response = await app.inject({ method: "GET", url: "/api/sessions/lookup/by-id?id=orch", headers: { authorization: who } });
    assert.equal(response.statusCode, 200);
    return heldAdvice((response.json() as { session: SessionView }).session);
  };
  // A Viewer is not listed the child they cannot open.
  const viewerAdvice = {
    "held-shared": [queueHoldRecoveryAction(unstoppable, { canStopJobs: false, canRestart: false })],
  };
  const adminAdvice = {
    "held-private": [queueHoldRecoveryAction(stoppable, { canStopJobs: false, canRestart: true })],
    "held-shared": [queueHoldRecoveryAction(unstoppable)],
  };
  const serverCopy = {
    "held-private": [queueHoldRecoveryAction(stoppable)],
    "held-shared": [queueHoldRecoveryAction(unstoppable)],
  };

  assert.deepEqual(await read("viewer"), viewerAdvice, "a Viewer's advice is written for them");
  assert.doesNotMatch(Object.values(viewerAdvice).flat().join(" "), /stop_background_job|Stop Job|restart/u,
    "and names neither stopping a job nor restarting");
  assert.deepEqual(await read("admin"), adminAdvice, "an admin who does not own a child may restart it but not stop its job");
  assert.doesNotMatch(adminAdvice["held-private"][0]!, /stop_background_job|Stop Job/u);
  assert.match(adminAdvice["held-private"][0]!, /restart/u);
  assert.deepEqual(await read("owner"), serverCopy, "the child's owner may take every action it names");

  const hub = new Hub(db);
  const connect = (principal: HumanPrincipal) => {
    const messages: ControlPlaneToUi[] = [];
    hub.addUiClient({ send: (data: string) => messages.push(JSON.parse(data) as ControlPlaneToUi) },
      { deviceId: principal.deviceId, principal, close: () => {} });
    return messages;
  };
  const clients = { viewer: connect(principals.viewer!), admin: connect(principals.admin!) };
  const snapshot = clients.viewer[0];
  assert.equal(snapshot?.type, "snapshot");
  const sessions = snapshot?.type === "snapshot" ? snapshot.sessions : [];
  assert.equal(sessions.some((session) => session.id === "held-private"), false,
    "the Viewer's dashboard never loads the child it cannot see");
  assert.deepEqual(heldAdvice(sessions.find((session) => session.id === "orch")), viewerAdvice,
    "and Held Children do not list it either");
  hub.sessionChangedById("orch");
  const upsertAdvice = (messages: ControlPlaneToUi[]) => {
    const upsert = [...messages].reverse().find((message) => message.type === "session_upsert" && message.session.id === "orch");
    return heldAdvice(upsert?.type === "session_upsert" ? upsert.session : undefined);
  };
  assert.deepEqual(upsertAdvice(clients.viewer), viewerAdvice);
  assert.deepEqual(upsertAdvice(clients.admin), adminAdvice);

  // An admin stays connected across an ownership change. Owning the child changes no verdict on the
  // Orchestrator itself, only its Held Children advice, which is resent once.
  assert.equal(db.setResourceScope({
    resource: "session", resourceId: "held-private", now: 5,
    scope: { organizationId: local.organizationId, owner: { kind: "user", userId: "usr_admin" } },
  }), true);
  const orchUpserts = () => clients.admin.filter((message) => message.type === "session_upsert" && message.session.id === "orch").length;
  const before = orchUpserts();
  hub.closeScopedUiClients();
  assert.equal(orchUpserts(), before + 1);
  assert.deepEqual(upsertAdvice(clients.admin), serverCopy, "the admin now owns the child and may stop its job");
  hub.closeScopedUiClients();
  assert.equal(orchUpserts(), before + 1, "unchanged advice is not resent");
});

test("Held Children list only the children the reader may open, in every response shape", () => {
  const queueHold = {
    kind: "worktree_rebind" as const, holdId: "qh_1", since: 1, target: "/w/next", queuedPrompts: 1,
    unfinishedBackgroundJobs: 1, canStopJobs: true as const,
  };
  const projection = {
    heldChildren: ["s_a", "s_b", "s_c"].map((sessionId) => ({ sessionId, holds: sessionHolds({ queueHold }) })),
  };
  let open = new Set(["s_a", "s_c"]);
  let recordReads: string[][] = [];
  const source: SessionCommandPermissionSource = {
    isSessionOwner: () => false,
    isSessionDescendant: () => false,
    canAccessSession: (_principal, id) => open.has(id),
    sessionHoldRecords: (ids) => { recordReads.push([...ids]); return new Map(); },
  };
  const agent: AgentPrincipal = {
    kind: "agent", actorId: "s_orch", credentialSessionId: "s_orch", orchestrator: true, organizationId: "org_1",
    delegatedScope: { organizationId: "org_1", owner: { kind: "user", userId: "usr_1" } },
  };
  const listed = (value: { heldChildren?: Array<{ sessionId: string }> } | undefined) =>
    value?.heldChildren?.map((child) => child.sessionId);
  for (const principal of [human("viewer"), human("operator"), agent]) {
    recordReads = [];
    assert.deepEqual(listed(withCampaignHoldAdviceFor(source, principal, projection)), ["s_a", "s_c"],
      `a ${principal.kind === "agent" ? "session credential" : principal.role} is listed only the children it may open`);
    assert.deepEqual(recordReads, [["s_a", "s_c"]], "and no other child's record is read");
  }
  assert.equal(withCampaignHoldAdviceFor(source, null, projection), projection, "a trusted local read is unchanged");

  open = new Set();
  assert.equal("heldChildren" in withCampaignHoldAdviceFor(source, human("viewer"), projection), false,
    "a reader who may open none is listed none");

  // A route that returns the view it changed is narrowed too, whatever shape carries the view.
  open = new Set(["s_b"]);
  const view = { id: "s_orch", title: "Orchestrator", orchestratorCampaign: projection };
  const narrowed = (payload: unknown) => withVisibleCampaignChildren(source, human("operator"), payload);
  assert.deepEqual(listed((narrowed(view) as typeof view).orchestratorCampaign), ["s_b"]);
  assert.deepEqual(listed((narrowed({ session: view }) as { session: typeof view }).session.orchestratorCampaign), ["s_b"]);
  assert.deepEqual(listed((narrowed({ sessions: [view] }) as { sessions: Array<typeof view> }).sessions[0]!.orchestratorCampaign),
    ["s_b"]);
  assert.deepEqual(listed((narrowed([view]) as Array<typeof view>)[0]!.orchestratorCampaign), ["s_b"]);
  assert.deepEqual(listed((narrowed({ sideChat: view }) as { sideChat: typeof view }).sideChat.orchestratorCampaign), ["s_b"]);
  // verify_campaign_child returns the campaign projection itself beside the child it verified.
  assert.deepEqual(listed((narrowed({ campaign: projection, child: { id: "s_b" } }) as { campaign: typeof projection }).campaign),
    ["s_b"]);
  assert.deepEqual(listed(narrowed(projection) as typeof projection), ["s_b"]);
  assert.equal((narrowed(view) as typeof view).title, "Orchestrator", "the rest of the view is kept");
  const unrelated = { ok: true };
  assert.equal(narrowed(unrelated), unrelated, "a response without a campaign is returned as it was");
  open = new Set(["s_a", "s_b", "s_c"]);
  assert.equal(narrowed(view), view, "a reader who may open every child is returned the same view");
  open = new Set();
  assert.equal(withVisibleCampaignChildren(source, null, view), view, "a trusted local response is unchanged");
});

test("readers of one Orchestrator are each listed only the held children they may open, over reads, changed views, and live updates", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "held-children-audience-"));
  const database = join(root, "control-plane.db");
  // Two children held identically, so each reader's advice reads the same whichever child it names.
  const queueHold: SessionQueueHoldView = {
    kind: "worktree_rebind", holdId: "qh-a", since: 10, target: "/w/next", queuedPrompts: 1, unfinishedBackgroundJobs: 1,
  };
  const recovery: WorktreeRecoveryView = {
    recoveryId: "wr-private", detectedAt: 10, selectedPath: "/w/private-child", expectedBranch: "agent/private-child",
    detail: "the worktree is now on branch fix/private-work instead of agent/private-child",
  };
  const seed = ControlPlaneDb.open(database);
  const local = seed.localIdentityContext();
  try {
    seed.registerRunner({ runnerId: "r", hostname: "test", os: "linux", version: "test", agents: [], workspaces: [] }, 1, 55);
    for (const [userId, role] of [
      ["usr_admin", "admin"], ["usr_owner", "operator"], ["usr_operator", "operator"],
      ["usr_viewer_a", "viewer"], ["usr_viewer_b", "viewer"],
    ] as const) {
      seed.createIdentityMember({ userId, displayName: userId, organizationId: local.organizationId, role, now: 2 });
    }
    seed.createIdentityTeam({ teamId: "team-a", organizationId: local.organizationId, name: "A",
      memberUserIds: ["usr_owner", "usr_viewer_a"], now: 2 });
    seed.createIdentityTeam({ teamId: "team-b", organizationId: local.organizationId, name: "B",
      memberUserIds: ["usr_owner", "usr_viewer_b"], now: 2 });
    const scoped = (owner: { kind: "organization"; organizationId: string } | { kind: "team"; teamId: string } |
      { kind: "user"; userId: string }) => ({ organizationId: local.organizationId, owner });
    seed.createSession({ id: "orch", runnerId: "r", workspaceId: null, agentId: null, title: "Orchestrator",
      useWorktree: false, driver: "codex", config: { permissionMode: "orchestrator" },
      orchestratorPolicy: resolveOrchestratorCampaignPolicy(DEFAULT_ORCHESTRATOR_DEFAULTS, "system_default", {}),
      scope: scoped({ kind: "organization", organizationId: local.organizationId }), now: 3 });
    for (const [id, scope] of [
      ["child-a", scoped({ kind: "team", teamId: "team-a" })],
      ["child-b", scoped({ kind: "team", teamId: "team-b" })],
      ["child-private", scoped({ kind: "user", userId: "usr_owner" })],
    ] as const) {
      seed.createSession({ id, parentSessionId: "orch", runnerId: "r", workspaceId: null, agentId: null, title: id,
        useWorktree: false, driver: "codex", config: {}, scope, now: 4 });
    }
  } finally { seed.close(); }
  const raw = new DatabaseSync(database);
  try {
    raw.prepare("UPDATE sessions SET queue_hold=? WHERE id=?").run(JSON.stringify(queueHold), "child-a");
    raw.prepare("UPDATE sessions SET queue_hold=? WHERE id=?").run(JSON.stringify({ ...queueHold, holdId: "qh-b" }), "child-b");
    raw.prepare("UPDATE sessions SET worktree_recovery=? WHERE id=?").run(JSON.stringify(recovery), "child-private");
  } finally { raw.close(); }
  const db = ControlPlaneDb.open(database);
  const member = (userId: string, role: HumanPrincipal["role"]): HumanPrincipal => ({
    ...human(role, userId), organizationId: local.organizationId, organizationName: local.organizationName,
  });
  const principals: Record<string, HumanPrincipal> = {
    admin: member("usr_admin", "admin"), owner: member("usr_owner", "operator"), operator: member("usr_operator", "operator"),
    viewerA: member("usr_viewer_a", "viewer"), viewerB: member("usr_viewer_b", "viewer"),
  };
  const app = Fastify();
  const requestPrincipal = (req: { headers: { authorization?: string } }) => principals[String(req.headers.authorization)] ?? null;
  registerVisibleCampaignChildrenHook(app, { db, requestPrincipal });
  registerSessionLookupRoute(app, { db, requestPrincipal });
  // A route that returns the view it changed, as the control plane's session commands do.
  app.post("/api/sessions/:id/title", async (req) => db.getSession((req.params as { id: string }).id));
  await app.ready();
  t.after(async () => { await app.close(); db.close(); rmSync(root, { recursive: true, force: true }); });

  const listed = (session: SessionView | undefined) => session?.orchestratorCampaign?.heldChildren?.map((child) => child.sessionId);
  const read = async (who: string) => {
    const response = await app.inject({ method: "GET", url: "/api/sessions/lookup/by-id?id=orch", headers: { authorization: who } });
    assert.equal(response.statusCode, 200);
    return { session: (response.json() as { session: SessionView }).session, body: response.body };
  };
  const changed = async (who: string) => {
    const response = await app.inject({ method: "POST", url: "/api/sessions/orch/title", headers: { authorization: who } });
    return { session: response.json() as SessionView, body: response.body };
  };
  const everyChild = ["child-private", "child-b", "child-a"].sort();
  assert.deepEqual(listed(db.getSession("orch") ?? undefined)?.sort(), everyChild, "the server's copy lists every held child");
  const expected: Record<string, string[] | undefined> = {
    admin: everyChild, owner: everyChild, operator: undefined, viewerA: ["child-a"], viewerB: ["child-b"],
  };
  for (const [who, children] of Object.entries(expected)) {
    for (const response of [await read(who), await changed(who)]) {
      assert.deepEqual(listed(response.session)?.sort(), children, `${who} is listed only the held children they may open`);
      if (!children?.includes("child-private")) {
        assert.doesNotMatch(response.body, /private-child|fix\/private-work|wr-private/u,
          `nothing of a child ${who} may not open reaches them`);
      }
    }
  }

  // Both Viewers share a verdict on the Orchestrator and read the same advice, yet each is sent their own child.
  const hub = new Hub(db);
  const connect = (principal: HumanPrincipal) => {
    const messages: ControlPlaneToUi[] = [];
    hub.addUiClient({ send: (data: string) => messages.push(JSON.parse(data) as ControlPlaneToUi) },
      { deviceId: principal.deviceId, principal, close: () => {} });
    return messages;
  };
  const clients = { viewerA: connect(principals.viewerA!), viewerB: connect(principals.viewerB!), operator: connect(principals.operator!) };
  const snapshotOf = (messages: ControlPlaneToUi[]) => {
    const snapshot = messages[0];
    return snapshot?.type === "snapshot" ? snapshot.sessions.find((session) => session.id === "orch") : undefined;
  };
  const upsertOf = (messages: ControlPlaneToUi[]) => {
    const upsert = [...messages].reverse().find((message) => message.type === "session_upsert" && message.session.id === "orch");
    return upsert?.type === "session_upsert" ? upsert.session : undefined;
  };
  hub.sessionChangedById("orch");
  for (const [who, messages] of Object.entries(clients)) {
    assert.deepEqual(listed(snapshotOf(messages)), expected[who], `${who}'s snapshot`);
    assert.deepEqual(listed(upsertOf(messages)), expected[who], `${who}'s live update`);
  }
  assert.deepEqual(
    upsertOf(clients.viewerA)?.orchestratorCampaign?.heldChildren?.map((child) => child.holds[0]?.recoveryAction),
    upsertOf(clients.viewerB)?.orchestratorCampaign?.heldChildren?.map((child) => child.holds[0]?.recoveryAction),
    "the two Viewers' advice reads the same",
  );
});

test("filing a personal Orchestrator into a team Project does not list its personal held children to the team", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "held-children-team-project-"));
  const database = join(root, "control-plane.db");
  const recovery: WorktreeRecoveryView = {
    recoveryId: "wr-personal", detectedAt: 10, selectedPath: "/w/personal-child", expectedBranch: "agent/personal-child",
    detail: "the worktree is now on branch fix/personal-work instead of agent/personal-child",
  };
  const seed = ControlPlaneDb.open(database);
  const local = seed.localIdentityContext();
  let projectId = "";
  try {
    seed.registerRunner({
      runnerId: "r", hostname: "test", os: "linux", version: "test", agents: [],
      workspaces: [{ id: "ws", name: "Repo", path: "/repo" }],
    }, 1, 55);
    for (const [userId, role] of [["usr_owner", "operator"], ["usr_viewer", "viewer"]] as const) {
      seed.createIdentityMember({ userId, displayName: userId, organizationId: local.organizationId, role, now: 2 });
    }
    seed.createIdentityTeam({ teamId: "team", organizationId: local.organizationId, name: "Team",
      memberUserIds: ["usr_owner", "usr_viewer"], now: 2 });
    const personal = { organizationId: local.organizationId, owner: { kind: "user" as const, userId: "usr_owner" } };
    seed.createSession({ id: "orch", runnerId: "r", workspaceId: "ws", agentId: null, title: "Orchestrator",
      useWorktree: false, driver: "codex", config: { permissionMode: "orchestrator" },
      orchestratorPolicy: resolveOrchestratorCampaignPolicy(DEFAULT_ORCHESTRATOR_DEFAULTS, "system_default", {}),
      scope: personal, now: 3 });
    // A child starts with its parent's audience.
    seed.createSession({ id: "child", parentSessionId: "orch", runnerId: "r", workspaceId: "ws", agentId: null, title: "child",
      useWorktree: true, driver: "codex", config: {}, scope: personal, now: 4 });
    const project = seed.createProject({ name: "Team Project", now: 5,
      scope: { organizationId: local.organizationId, owner: { kind: "team", teamId: "team" } } });
    projectId = project.id;
    seed.addProjectLocation(project.id, { runnerId: "r", workspaceId: "ws" }, 6);
  } finally { seed.close(); }
  const raw = new DatabaseSync(database);
  try {
    raw.prepare("UPDATE sessions SET worktree_recovery=? WHERE id=?").run(JSON.stringify(recovery), "child");
  } finally { raw.close(); }
  const db = ControlPlaneDb.open(database);
  const member = (userId: string, role: HumanPrincipal["role"]): HumanPrincipal => ({
    ...human(role, userId), organizationId: local.organizationId, organizationName: local.organizationName,
  });
  const principals: Record<string, HumanPrincipal> = { owner: member("usr_owner", "operator"), viewer: member("usr_viewer", "viewer") };
  const app = Fastify();
  const requestPrincipal = (req: { headers: { authorization?: string } }) => principals[String(req.headers.authorization)] ?? null;
  registerVisibleCampaignChildrenHook(app, { db, requestPrincipal });
  registerSessionLookupRoute(app, { db, requestPrincipal });
  await app.ready();
  t.after(async () => { await app.close(); db.close(); rmSync(root, { recursive: true, force: true }); });

  // The owner files only the Orchestrator, as Move to Project does; it adopts the team's audience alone.
  const location = db.findProjectLocationForProject(projectId, "r", "ws")!;
  assert.ok(db.setSessionProject("orch", projectId, location.id, 7, "usr_owner"));
  assert.equal(db.sessionScope("orch")?.owner.kind, "team");
  assert.equal(db.sessionScope("child")?.owner.kind, "user", "the child keeps its personal audience");
  assert.equal(db.canAccessSession(principals.viewer!, "orch"), true);
  assert.equal(db.canAccessSession(principals.viewer!, "child"), false);

  const read = async (who: string) => {
    const response = await app.inject({ method: "GET", url: "/api/sessions/lookup/by-id?id=orch", headers: { authorization: who } });
    assert.equal(response.statusCode, 200);
    return response;
  };
  const forViewer = await read("viewer");
  assert.equal((forViewer.json() as { session: SessionView }).session.orchestratorCampaign?.heldChildren, undefined,
    "the team's Viewer is listed no held child");
  assert.doesNotMatch(forViewer.body, /personal-child|fix\/personal-work|wr-personal/u);
  assert.deepEqual((await read("owner")).json().session.orchestratorCampaign?.heldChildren?.map(
    (child: { sessionId: string }) => child.sessionId), ["child"], "its owner still is");
});

test("fork, rewind, review findings and worktree commands follow the role gate, the agent route allowlist and the worktree rules (#1864)", () => {
  const child = { id: "s_child", parentSessionId: "s_parent" };
  for (const role of ["owner", "admin", "operator"] as const) {
    const permissions = sessionCommandPermissions(human(role), child, { ownsSession: false, isDescendant: false });
    for (const command of ISSUE_COMMANDS) {
      assert.deepEqual(permissions[command], { allowed: true }, `a non-owning ${role} may ${command}`);
    }
  }
  const viewer = sessionCommandPermissions(human("viewer"), child, { ownsSession: true, isDescendant: false });
  for (const command of ISSUE_COMMANDS) {
    assert.deepEqual(viewer[command], { allowed: false, reason: VIEWER }, `a Viewer may not ${command}`);
  }

  const scope = { organizationId: "org_1", owner: { kind: "user" as const, userId: "usr_1" } };
  const orchestrator: AgentPrincipal = {
    kind: "agent", actorId: "s_parent", credentialSessionId: "s_parent", orchestrator: true,
    organizationId: "org_1", delegatedScope: scope,
  };
  const worker: AgentPrincipal = { ...orchestrator, orchestrator: undefined };
  const descendant = { ownsSession: false, isDescendant: true };
  const unrelated = { ownsSession: false, isDescendant: false };
  for (const principal of [orchestrator, worker]) {
    const permissions = sessionCommandPermissions(principal, { id: "s_parent", parentSessionId: null }, unrelated);
    for (const command of ["fork", "rewind", "manageReviewFindings", "worktreeSetup"] as const) {
      assert.deepEqual(permissions[command], { allowed: false, reason: AGENT_ROUTE },
        `no agent credential's allowlist reaches ${command}`);
    }
  }

  const worktrees = (principal: AgentPrincipal, target: Parameters<typeof sessionCommandPermissions>[1],
    facts: typeof descendant) => sessionCommandPermissions(principal, target, facts).manageWorktrees;
  assert.deepEqual(worktrees(orchestrator, child, descendant), { allowed: true },
    "the controlling Orchestrator may manage its child's worktrees");
  assert.deepEqual(worktrees(orchestrator, { id: "s_other", parentSessionId: null }, unrelated), {
    allowed: false, reason: "The session credential may manage only its descendants.",
  }, "an Orchestrator is confined to its descendants");
  const strict = { id: "s_parent", parentSessionId: null };
  assert.deepEqual(worktrees(orchestrator, strict, unrelated), {
    allowed: false,
    reason: "Strict Project Isolation prevents this Orchestrator from managing its own worktrees; select a child session.",
  }, "Strict Project Isolation, the default, refuses an Orchestrator its own worktrees");
  const relaxed = {
    ...strict,
    orchestratorPolicy: { execution: { strictProjectIsolation: false } } as Parameters<typeof sessionCommandPermissions>[1]["orchestratorPolicy"],
  };
  assert.deepEqual(worktrees(orchestrator, relaxed, unrelated), { allowed: true },
    "an Orchestrator launched without Strict Project Isolation may manage its own worktrees");
  assert.deepEqual(worktrees(worker, strict, unrelated), { allowed: true }, "a worker may manage its own worktrees");
  assert.deepEqual(worktrees(worker, child, descendant), {
    allowed: false, reason: "The session credential may manage only its own session.",
  }, "a worker may not manage its descendant's worktrees");
});

test("Git actions follow the role gate and the agent route allowlist (#1870)", () => {
  const child = { id: "s_child", parentSessionId: "s_parent" };
  for (const role of ["owner", "admin", "operator"] as const) {
    for (const ownsSession of [true, false]) {
      assert.deepEqual(sessionCommandPermissions(human(role), child, { ownsSession, isDescendant: false }).gitActions,
        { allowed: true }, `${ownsSession ? "an owning" : "a non-owning"} ${role} may run Git actions`);
    }
  }
  assert.deepEqual(sessionCommandPermissions(human("viewer"), child, { ownsSession: true, isDescendant: false }).gitActions,
    { allowed: false, reason: VIEWER }, "a Viewer may not, even on a session its scope names");

  const scope = { organizationId: "org_1", owner: { kind: "user" as const, userId: "usr_1" } };
  const orchestrator: AgentPrincipal = {
    kind: "agent", actorId: "s_parent", credentialSessionId: "s_parent", orchestrator: true,
    organizationId: "org_1", delegatedScope: scope,
  };
  const worker: AgentPrincipal = { ...orchestrator, orchestrator: undefined };
  const targets = [
    [child, { ownsSession: false, isDescendant: true }],
    [{ id: "s_parent", parentSessionId: null }, { ownsSession: false, isDescendant: false }],
  ] as const;
  for (const principal of [orchestrator, worker]) {
    for (const [target, facts] of targets) {
      assert.deepEqual(sessionCommandPermissions(principal, target, facts).gitActions, { allowed: false, reason: AGENT_ROUTE },
        "no agent credential's allowlist reaches the Git route, for its own session or a descendant");
    }
  }
});

test("merging a pull request is its own command: Owner and Admin only, never a session credential (#604)", () => {
  const child = { id: "s_child", parentSessionId: "s_parent" };
  for (const ownsSession of [true, false]) {
    for (const role of ["owner", "admin"] as const) {
      assert.deepEqual(sessionCommandPermissions(human(role), child, { ownsSession, isDescendant: false }).mergePullRequest, { allowed: true });
    }
    assert.deepEqual(sessionCommandPermissions(human("operator"), child, { ownsSession, isDescendant: false }).mergePullRequest,
      { allowed: false, reason: MERGE_ROLE }, "an Operator may commit and open pull requests, but not merge");
    assert.deepEqual(sessionCommandPermissions(human("viewer"), child, { ownsSession, isDescendant: false }).mergePullRequest,
      { allowed: false, reason: VIEWER }, "a Viewer keeps the read-only explanation");
  }
  const scope = { organizationId: "org_1", owner: { kind: "user" as const, userId: "usr_1" } };
  const orchestrator: AgentPrincipal = {
    kind: "agent", actorId: "s_parent", credentialSessionId: "s_parent", orchestrator: true,
    organizationId: "org_1", delegatedScope: scope,
  };
  for (const principal of [orchestrator, { ...orchestrator, orchestrator: undefined }]) {
    assert.deepEqual(sessionCommandPermissions(principal, child, { ownsSession: false, isDescendant: true }).mergePullRequest,
      { allowed: false, reason: AGENT_ROUTE }, "agents use the typed pr_merge decision instead");
  }
  // The API's own role gate refuses the route the same way, before any handler runs.
  assert.equal(mutationAuthorizationError("POST", PULL_REQUEST_MERGE_ROUTE, human("operator")), "merging requires an Admin or Owner role");
  assert.equal(mutationAuthorizationError("POST", PULL_REQUEST_MERGE_ROUTE, human("admin")), null);
  assert.equal(mutationAuthorizationError("POST", PULL_REQUEST_MERGE_ROUTE, human("viewer")), "read-only members cannot mutate organization resources");
  assert.equal(isAgentControlApiRouteAllowed("POST", PULL_REQUEST_MERGE_ROUTE, "orchestrator"), false);
  assert.equal(isAgentControlApiRouteAllowed("POST", PULL_REQUEST_MERGE_ROUTE, null), false);
});

test("reads carry the requester's command permissions; a trusted local read is unchanged (#1843)", async (t) => {
  const db = ControlPlaneDb.open(":memory:");
  const local = db.localIdentityContext();
  const runner: RunnerMetadata = {
    runnerId: "runner-1", hostname: "host", os: "linux", version: "1", agents: [],
    workspaces: [{ id: "ws-1", name: "Repo", path: "/repo" }],
  };
  db.registerRunner(runner, 1, 55);
  for (const [userId, role] of [["usr_owner", "operator"], ["usr_admin", "admin"], ["usr_viewer", "viewer"]] as const) {
    db.createIdentityMember({ userId, displayName: userId, organizationId: local.organizationId, role, now: 2 });
  }
  db.createSession({
    id: "s_owned", runnerId: "runner-1", workspaceId: "ws-1", agentId: null, title: "Owned",
    useWorktree: false, driver: "claude-code", config: {},
    scope: { organizationId: local.organizationId, owner: { kind: "user", userId: "usr_owner" } }, now: 3,
  });
  db.createSession({
    id: "s_shared", runnerId: "runner-1", workspaceId: "ws-1", agentId: null, title: "Shared",
    useWorktree: false, driver: "claude-code", config: {},
    scope: { organizationId: local.organizationId, owner: { kind: "organization", organizationId: local.organizationId } }, now: 4,
  });
  const member = (userId: string, role: HumanPrincipal["role"]): HumanPrincipal => ({
    ...human(role, userId), organizationId: local.organizationId, organizationName: local.organizationName,
  });
  const owner = member("usr_owner", "operator");
  const admin = member("usr_admin", "admin");
  const viewer = member("usr_viewer", "viewer");

  const session = db.getSession("s_owned")!;
  assert.equal(withSessionCommandPermissions(db, null, session), session, "a trusted local read is not decorated");
  assert.equal(db.getSession("s_owned")!.commandPermissions, undefined, "permissions are never stored");

  const principals: Record<string, AuthPrincipal> = { owner, admin, viewer };
  const app = Fastify();
  registerSessionLookupRoute(app, {
    db,
    requestPrincipal: (req) => principals[String(req.headers.authorization)] ?? null,
  });
  await app.ready();
  t.after(async () => { await app.close(); db.close(); });
  const read = async (who: string, id: string) => {
    const response = await app.inject({
      method: "GET", url: `/api/sessions/lookup/by-id?id=${id}`, headers: { authorization: who },
    });
    assert.equal(response.statusCode, 200);
    return (response.json() as { session: { commandPermissions?: SessionCommandPermissions } }).session.commandPermissions;
  };
  assert.deepEqual(await read("owner", "s_owned"), OPERATOR_ALLOWED);
  assert.deepEqual((await read("admin", "s_owned"))?.stopBackgroundJob, { allowed: false, reason: STOP_JOB_OWNER });
  assert.deepEqual((await read("admin", "s_owned"))?.stop, { allowed: true });
  assert.deepEqual(await read("admin", "s_shared"), ALL_ALLOWED, "an organization-scoped session is the admin's own");
  assert.deepEqual((await read("viewer", "s_shared"))?.restart, { allowed: false, reason: VIEWER });
  const viewerRead = await read("viewer", "s_shared");
  for (const command of ["archive", "unarchive", "prompt", "delete", ...LATER_COMMANDS, ...ISSUE_COMMANDS] as const) {
    assert.deepEqual(viewerRead?.[command], { allowed: false, reason: VIEWER }, `a Viewer's read refuses ${command}`);
    assert.deepEqual((await read("admin", "s_owned"))?.[command], { allowed: true },
      `a non-owning admin's read still allows ${command}`);
  }
});

test("each live client receives its own command permissions for one session change (#1843)", (t) => {
  const db = ControlPlaneDb.open(":memory:");
  t.after(() => db.close());
  const local = db.localIdentityContext();
  db.registerRunner({
    runnerId: "runner-1", hostname: "host", os: "linux", version: "1", agents: [],
    workspaces: [{ id: "ws-1", name: "Repo", path: "/repo" }],
  }, 1, 55);
  for (const [userId, role] of [["usr_owner", "operator"], ["usr_admin", "admin"], ["usr_admin_2", "admin"], ["usr_viewer", "viewer"]] as const) {
    db.createIdentityMember({ userId, displayName: userId, organizationId: local.organizationId, role, now: 2 });
  }
  db.createSession({
    id: "s_owned", runnerId: "runner-1", workspaceId: "ws-1", agentId: null, title: "Owned",
    useWorktree: false, driver: "claude-code", config: {},
    scope: { organizationId: local.organizationId, owner: { kind: "user", userId: "usr_owner" } }, now: 3,
  });
  const hub = new Hub(db);
  const connect = (principal: HumanPrincipal | undefined) => {
    const messages: ControlPlaneToUi[] = [];
    hub.addUiClient({ send: (data: string) => messages.push(JSON.parse(data) as ControlPlaneToUi) }, {
      deviceId: principal?.deviceId ?? null, ...(principal ? { principal } : {}), close: () => {},
    });
    return messages;
  };
  const member = (userId: string, role: HumanPrincipal["role"]): HumanPrincipal => ({
    ...human(role, userId), organizationId: local.organizationId, organizationName: local.organizationName,
  });
  const clients = {
    owner: connect(member("usr_owner", "operator")),
    admin: connect(member("usr_admin", "admin")),
    otherAdmin: connect(member("usr_admin_2", "admin")),
    local: connect(undefined),
  };
  const snapshotPermissions = (messages: ControlPlaneToUi[]) => {
    const snapshot = messages[0];
    return snapshot?.type === "snapshot" ? snapshot.sessions.find((s) => s.id === "s_owned")?.commandPermissions : "no snapshot";
  };
  assert.deepEqual(snapshotPermissions(clients.owner), OPERATOR_ALLOWED);
  assert.deepEqual(snapshotPermissions(clients.admin), NON_OWNER);
  assert.equal(snapshotPermissions(clients.local), undefined, "a trusted local client keeps every command offered");

  db.updateSessionStatus("s_owned", "idle", 4);
  hub.sessionChangedById("s_owned");
  const upsertPermissions = (messages: ControlPlaneToUi[]) => {
    const upsert = [...messages].reverse()
      .find((message) => message.type === "session_upsert" && message.session.id === "s_owned");
    return upsert?.type === "session_upsert" ? upsert.session.commandPermissions : "no upsert";
  };
  assert.deepEqual(upsertPermissions(clients.owner), OPERATOR_ALLOWED);
  assert.deepEqual(upsertPermissions(clients.admin), snapshotPermissions(clients.admin));
  assert.deepEqual(upsertPermissions(clients.otherAdmin), snapshotPermissions(clients.admin),
    "clients sharing a verdict share one serialization and still receive it");
  assert.equal(upsertPermissions(clients.local), undefined);

  // An ownership change leaves organization admins connected; each is resent the session only
  // because its verdict changed, and nothing is resent when no verdict moves.
  assert.equal(db.setResourceScope({
    resource: "session", resourceId: "s_owned", now: 5,
    scope: { organizationId: local.organizationId, owner: { kind: "organization", organizationId: local.organizationId } },
  }), true);
  const before = { admin: clients.admin.length, local: clients.local.length };
  hub.closeScopedUiClients();
  assert.deepEqual(upsertPermissions(clients.admin), ALL_ALLOWED, "the admin now owns the session through its organization");
  assert.deepEqual(upsertPermissions(clients.otherAdmin), ALL_ALLOWED);
  assert.equal(clients.admin.length, before.admin + 1);
  assert.equal(clients.local.length, before.local, "a trusted local client has no verdict to refresh");
  hub.closeScopedUiClients();
  assert.equal(clients.admin.length, before.admin + 1, "an unchanged verdict is not resent");
});

test("ownership change refreshes admin command permissions for an unassigned session after 1,100 intervening upserts (CR-4.1)", (t) => {
  const db = ControlPlaneDb.open(":memory:");
  t.after(() => db.close());
  const local = db.localIdentityContext();
  db.registerRunner({
    runnerId: "runner-1", hostname: "host", os: "linux", version: "1", agents: [],
    workspaces: [{ id: "ws-1", name: "Repo", path: "/repo" }],
  }, 1, 55);
  db.createIdentityMember({ userId: "usr_owner", displayName: "Owner", organizationId: local.organizationId, role: "operator", now: 2 });
  db.createIdentityMember({ userId: "usr_admin", displayName: "Admin", organizationId: local.organizationId, role: "admin", now: 2 });

  // Target session is unassigned (projectId: null) and owned personally by usr_owner.
  db.createSession({
    id: "s_target_unassigned", runnerId: "runner-1", workspaceId: "ws-1", projectId: null, agentId: null,
    title: "Unassigned Target", useWorktree: false, driver: "claude-code", config: {},
    scope: { organizationId: local.organizationId, owner: { kind: "user", userId: "usr_owner" } }, now: 3,
  });

  const hub = new Hub(db);
  const adminMessages: ControlPlaneToUi[] = [];
  const adminPrincipal: HumanPrincipal = {
    ...human("admin", "usr_admin"), organizationId: local.organizationId, organizationName: local.organizationName,
  };
  hub.addUiClient({ send: (data: string) => adminMessages.push(JSON.parse(data) as ControlPlaneToUi) }, {
    deviceId: null, principal: adminPrincipal, close: () => {},
  });

  const initialSnapshot = adminMessages[0];
  assert.equal(initialSnapshot?.type, "snapshot");
  if (initialSnapshot?.type === "snapshot") {
    assert.deepEqual(
      initialSnapshot.sessions.find((s) => s.id === "s_target_unassigned")?.commandPermissions,
      NON_OWNER,
    );
  }

  // Push 1,100 distinct intervening session upserts past the per-client visibility & permissions caps.
  const raw = db.raw();
  const ins = raw.prepare(
    "INSERT INTO sessions (id, runner_id, workspace_id, project_id, agent_id, title, use_worktree, driver, status, archived, created_at, updated_at) VALUES (?, 'runner-1', 'ws-1', NULL, NULL, ?, 0, 'claude-code', 'idle', 0, ?, ?)",
  );
  const own = raw.prepare(
    "INSERT INTO session_ownership (session_id, organization_id, owner_kind, owner_id, created_at, updated_at) VALUES (?, ?, 'organization', ?, ?, ?)",
  );
  raw.exec("BEGIN");
  for (let i = 0; i < 1_100; i++) {
    const id = `s_inter_${String(i).padStart(4, "0")}`;
    ins.run(id, `Intervening ${i}`, 10 + i, 10 + i);
    own.run(id, local.organizationId, local.organizationId, 10 + i, 10 + i);
  }
  raw.exec("COMMIT");
  for (let i = 0; i < 1_100; i++) {
    hub.sessionChangedById(`s_inter_${String(i).padStart(4, "0")}`, false);
  }

  // Transfer unassigned target session from personal to organization ownership; admin stays connected.
  adminMessages.length = 0;
  assert.equal(db.setResourceScope({
    resource: "session", resourceId: "s_target_unassigned", now: 5_000,
    scope: { organizationId: local.organizationId, owner: { kind: "organization", organizationId: local.organizationId } },
  }), true);
  hub.closeScopedUiClients();
  hub.synchronizeProjectSessionState();

  const updated = [...adminMessages].reverse().find(
    (m): m is Extract<ControlPlaneToUi, { type: "session_upsert" }> =>
      m.type === "session_upsert" && m.session.id === "s_target_unassigned",
  );
  assert.ok(updated, "admin socket immediately received refreshed session_upsert for unassigned target");
  assert.deepEqual(updated.session.commandPermissions, ALL_ALLOWED);
});

test("async admin socket stays connected during overflowed permission refresh and never reveals hidden Someday sessions (CR-5.1, CR-5.2)", (t) => {
  const db = ControlPlaneDb.open(":memory:");
  t.after(() => db.close());
  const local = db.localIdentityContext();
  db.registerRunner({
    runnerId: "runner-1", hostname: "host", os: "linux", version: "1", agents: [],
    workspaces: [{ id: "ws-1", name: "Repo", path: "/repo" }],
  }, 1, 55);
  db.createIdentityMember({ userId: "usr_owner", displayName: "Owner", organizationId: local.organizationId, role: "operator", now: 2 });
  db.createIdentityMember({ userId: "usr_admin", displayName: "Admin", organizationId: local.organizationId, role: "admin", now: 2 });

  const raw = db.raw();
  const ins = raw.prepare(
    "INSERT INTO sessions (id, runner_id, workspace_id, project_id, agent_id, title, use_worktree, driver, status, archived, archived_at, created_at, updated_at) VALUES (?, 'runner-1', 'ws-1', NULL, NULL, ?, 0, 'claude-code', 'idle', ?, ?, ?, ?)",
  );
  const own = raw.prepare(
    "INSERT INTO session_ownership (session_id, organization_id, owner_kind, owner_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
  );
  raw.exec("BEGIN");
  // Target personal session + 512 other visible unarchived sessions (513 total > 512 cap) + 600 archived sessions + 1 Someday-hidden session.
  ins.run("s_async_target", "Async Target", 0, null, 5, 5);
  own.run("s_async_target", local.organizationId, "user", "usr_owner", 5, 5);
  ins.run("s_someday_hidden", "Someday Hidden", 0, null, 6, 6);
  own.run("s_someday_hidden", local.organizationId, "organization", local.organizationId, 6, 6);
  for (let i = 0; i < 513; i++) {
    const id = `s_vis_${String(i).padStart(4, "0")}`;
    ins.run(id, `Visible ${i}`, 0, null, 10 + i, 10 + i);
    own.run(id, local.organizationId, "organization", local.organizationId, 10 + i, 10 + i);
  }
  for (let i = 0; i < 600; i++) {
    const id = `s_arch_${String(i).padStart(4, "0")}`;
    ins.run(id, `Archived ${i}`, 1, 1000 + i, 1000 + i, 1000 + i);
    own.run(id, local.organizationId, "organization", local.organizationId, 1000 + i, 1000 + i);
  }
  raw.exec("COMMIT");

  // Pending Someday reminder for admin on s_someday_hidden.
  db.setSessionReminder({
    sessionId: "s_someday_hidden",
    userId: "usr_admin",
    scheduleKind: "someday",
    originalExpression: "someday",
    wakePolicy: "until_activity",
    now: 2_000,
  });

  const hub = new Hub(db);
  const adminPrincipal: HumanPrincipal = {
    ...human("admin", "usr_admin"), organizationId: local.organizationId, organizationName: local.organizationName,
  };

  // Case 1 (CR-5.1): asyncDelivery socket completes snapshot then holds send callbacks during permission refresh.
  let closedCode: number | undefined;
  let holdCallbacks = false;
  const received: ControlPlaneToUi[] = [];
  const heldCallbacks: Array<() => void> = [];
  const asyncSocket = {
    asyncDelivery: true,
    send(data: string, complete?: (error?: Error) => void) {
      received.push(JSON.parse(data) as ControlPlaneToUi);
      if (holdCallbacks && complete) heldCallbacks.push(() => complete());
      else complete?.();
    },
  };
  hub.addUiClient(asyncSocket, {
    deviceId: null,
    principal: adminPrincipal,
    uiProtocolVersion: 170,
    close: (code?: number) => { closedCode = code ?? 1000; },
  });

  // Verify snapshot omitted the Someday session for the v170 admin.
  const snap = received.find((m): m is Extract<ControlPlaneToUi, { type: "snapshot" }> => m.type === "snapshot");
  assert.ok(snap);
  assert.equal(snap.sessions.some((s) => s.id === "s_someday_hidden"), false, "snapshot hides Someday session");

  // Transfer s_async_target from personal to org ownership while holding async send callbacks.
  received.length = 0;
  holdCallbacks = true;
  assert.equal(db.setResourceScope({
    resource: "session", resourceId: "s_async_target", now: 5_000,
    scope: { organizationId: local.organizationId, owner: { kind: "organization", organizationId: local.organizationId } },
  }), true);
  hub.closeScopedUiClients();
  assert.equal(closedCode, undefined, "healthy async admin socket must not be closed with 1013 during refresh");

  // Drain all held callbacks cleanly until resumable refresh completes.
  while (heldCallbacks.length > 0) {
    const next = heldCallbacks.shift()!;
    next();
  }
  assert.equal(closedCode, undefined, "socket stays connected through entire resumable refresh");
  const targetUpsert = [...received].reverse().find(
    (m): m is Extract<ControlPlaneToUi, { type: "session_upsert" }> =>
      m.type === "session_upsert" && m.session.id === "s_async_target",
  );
  assert.ok(targetUpsert, "async admin socket received updated verdict for s_async_target");
  assert.deepEqual(targetUpsert.session.commandPermissions, ALL_ALLOWED);

  // Case 2 (CR-5.2): hidden Someday session must NOT be revealed by permission refresh on v170 admin.
  assert.equal(
    received.some((m) => m.type === "session_upsert" && m.session.id === "s_someday_hidden"),
    false,
    "permission refresh must never reveal a session hidden by a pending Someday reminder",
  );
  // Cold archived sessions omitted from the snapshot are not pushed during refresh either.
  assert.equal(
    received.some((m) => m.type === "session_upsert" && m.session.id.startsWith("s_arch_")),
    false,
    "archived sessions omitted from the snapshot are not pushed during permission refresh",
  );
});

test("multi-batch async permission refresh keeps at most one in-flight send and advances under steady live traffic (CR-6.1, CR-6.2)", (t) => {
  const db = ControlPlaneDb.open(":memory:");
  t.after(() => db.close());
  const local = db.localIdentityContext();
  db.registerRunner({
    runnerId: "runner-1", hostname: "host", os: "linux", version: "1", agents: [],
    workspaces: [{ id: "ws-1", name: "Repo", path: "/repo" }],
  }, 1, 55);
  db.createIdentityMember({ userId: "usr_owner", displayName: "Owner", organizationId: local.organizationId, role: "operator", now: 2 });
  db.createIdentityMember({ userId: "usr_admin", displayName: "Admin", organizationId: local.organizationId, role: "admin", now: 2 });

  const raw = db.raw();
  const ins = raw.prepare(
    "INSERT INTO sessions (id, runner_id, workspace_id, project_id, agent_id, title, use_worktree, driver, status, archived, created_at, updated_at) VALUES (?, 'runner-1', 'ws-1', NULL, NULL, ?, 0, 'claude-code', 'idle', 0, ?, ?)",
  );
  const own = raw.prepare(
    "INSERT INTO session_ownership (session_id, organization_id, owner_kind, owner_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
  );
  raw.exec("BEGIN");
  // 80 sessions so refresh spans multiple 32-frame chunks; place the changed target near the tail (index 75).
  for (let i = 0; i < 80; i++) {
    const id = `s_batch_${String(i).padStart(3, "0")}`;
    ins.run(id, `Batch ${i}`, 10 + i, 10 + i);
    own.run(id, local.organizationId, i === 75 ? "user" : "organization", i === 75 ? "usr_owner" : local.organizationId, 10 + i, 10 + i);
  }
  raw.exec("COMMIT");

  const hub = new Hub(db, { maxUiVisibleSessionIds: 16, maxUiSentCommandPermissions: 16 });
  const adminPrincipal: HumanPrincipal = {
    ...human("admin", "usr_admin"), organizationId: local.organizationId, organizationName: local.organizationName,
  };

  let closedCode: number | undefined;
  let holdCallbacks = false;
  let maxInFlight = 0;
  const received: ControlPlaneToUi[] = [];
  const heldCallbacks: Array<() => void> = [];
  const asyncSocket = {
    asyncDelivery: true,
    send(data: string, complete?: (error?: Error) => void) {
      received.push(JSON.parse(data) as ControlPlaneToUi);
      if (holdCallbacks && complete) {
        heldCallbacks.push(() => complete());
        maxInFlight = Math.max(maxInFlight, heldCallbacks.length);
      } else {
        complete?.();
      }
    },
  };
  hub.addUiClient(asyncSocket, {
    deviceId: null,
    principal: adminPrincipal,
    close: (code?: number) => { closedCode = code ?? 1000; },
  });

  received.length = 0;
  holdCallbacks = true;
  // Prefill 40 small non-coalescing session_events before the scope change so outbound backlog starts > 32 (CR-7.1).
  let nextEventSeq = 1;
  for (let i = 0; i < 40; i++) {
    hub.sessionEvent({
      id: nextEventSeq,
      sessionId: "s_batch_000",
      seq: nextEventSeq,
      ts: 4_000 + nextEventSeq,
      payload: { kind: "agent_message", text: `prefill ${nextEventSeq}` },
    });
    nextEventSeq += 1;
  }

  assert.equal(db.setResourceScope({
    resource: "session", resourceId: "s_batch_075", now: 5_000,
    scope: { organizationId: local.organizationId, owner: { kind: "organization", organizationId: local.organizationId } },
  }), true);
  hub.closeScopedUiClients();

  assert.equal(maxInFlight, 1, "initial refresh batch starts at most one in-flight send");

  // Add one new non-coalescing event on EVERY completion so the backlog stays active until target arrives.
  const privateHub = hub as unknown as { uiClients: Map<unknown, { outbound?: unknown[] }> };
  let liveTicks = 0;
  let targetDeliveredWhileBacklogActive = false;
  while (heldCallbacks.length > 0 && liveTicks < 250 && !targetDeliveredWhileBacklogActive) {
    assert.ok(heldCallbacks.length <= 1, `expected at most 1 in-flight send, got ${heldCallbacks.length}`);
    const next = heldCallbacks.shift()!;
    next();
    hub.sessionEvent({
      id: nextEventSeq,
      sessionId: "s_batch_000",
      seq: nextEventSeq,
      ts: 6_000 + nextEventSeq,
      payload: { kind: "agent_message", text: `tick ${nextEventSeq}` },
    });
    nextEventSeq += 1;
    assert.ok(heldCallbacks.length <= 1, `at most 1 in-flight send after completion, got ${heldCallbacks.length}`);
    liveTicks += 1;
    const backlogSize = privateHub.uiClients.get(asyncSocket)?.outbound?.length ?? 0;
    if (
      received.some(
        (m) => m.type === "session_upsert" && m.session.id === "s_batch_075" && m.session.commandPermissions?.stopBackgroundJob?.allowed === true,
      )
    ) {
      assert.ok(backlogSize >= 35, `expected backlog to remain active when verdict arrived, got ${backlogSize}`);
      targetDeliveredWhileBacklogActive = true;
    }
  }

  assert.equal(closedCode, undefined, "socket stayed connected throughout multi-batch refresh under active 40+ backlog");
  assert.equal(maxInFlight, 1, "pump remained the sole dispatcher with strictly <= 1 in-flight send");
  assert.equal(targetDeliveredWhileBacklogActive, true, "tail target session received updated verdict while backlog stayed active");
});

test("permission refresh advances above 448 queued events, defers same-session barriers without 1013, and respects session_events_reset ordering (CR-8.1, CR-8.2, CR-8.3)", (t) => {
  const db = ControlPlaneDb.open(":memory:");
  t.after(() => db.close());
  const local = db.localIdentityContext();
  db.registerRunner({
    runnerId: "runner-1", hostname: "host", os: "linux", version: "1", agents: [],
    workspaces: [{ id: "ws-1", name: "Repo", path: "/repo" }],
  }, 1, 55);
  db.createIdentityMember({ userId: "usr_owner", displayName: "Owner", organizationId: local.organizationId, role: "operator", now: 2 });
  db.createIdentityMember({ userId: "usr_admin", displayName: "Admin", organizationId: local.organizationId, role: "admin", now: 2 });

  const raw = db.raw();
  const ins = raw.prepare(
    "INSERT INTO sessions (id, runner_id, workspace_id, project_id, agent_id, title, use_worktree, driver, status, archived, created_at, updated_at) VALUES (?, 'runner-1', 'ws-1', NULL, NULL, ?, 0, 'claude-code', 'idle', 0, ?, ?)",
  );
  const own = raw.prepare(
    "INSERT INTO session_ownership (session_id, organization_id, owner_kind, owner_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
  );
  raw.exec("BEGIN");
  for (let i = 0; i < 80; i++) {
    const id = `s_p_${String(i).padStart(3, "0")}`;
    ins.run(id, `Session ${i}`, 10 + i, 10 + i);
    own.run(id, local.organizationId, i === 75 || i === 76 ? "user" : "organization", i === 75 || i === 76 ? "usr_owner" : local.organizationId, 10 + i, 10 + i);
  }
  raw.exec("COMMIT");

  const adminPrincipal: HumanPrincipal = {
    ...human("admin", "usr_admin"), organizationId: local.organizationId, organizationName: local.organizationName,
  };

  // Case 1 (CR-8.1): 449 queued unrelated events + 1 replacement per completion; verdict arrives while backlog >= 448.
  {
    const hub = new Hub(db, { maxUiVisibleSessionIds: 16, maxUiSentCommandPermissions: 16 });
    let closedCode: number | undefined;
    let holdCallbacks = false;
    const received: ControlPlaneToUi[] = [];
    const held: Array<() => void> = [];
    const socket = {
      asyncDelivery: true,
      send(data: string, complete?: (error?: Error) => void) {
        received.push(JSON.parse(data) as ControlPlaneToUi);
        if (holdCallbacks && complete) held.push(() => complete());
        else complete?.();
      },
    };
    hub.addUiClient(socket, { deviceId: null, principal: adminPrincipal, close: (c?: number) => { closedCode = c ?? 1000; } });
    received.length = 0;
    holdCallbacks = true;
    let seq = 1;
    for (let i = 0; i < 449; i++) {
      hub.sessionEvent({ id: seq, sessionId: "s_p_000", seq, ts: 4_000 + seq, payload: { kind: "agent_message", text: `p${seq}` } });
      seq += 1;
    }
    assert.equal(db.setResourceScope({
      resource: "session", resourceId: "s_p_075", now: 5_000,
      scope: { organizationId: local.organizationId, owner: { kind: "organization", organizationId: local.organizationId } },
    }), true);
    hub.closeScopedUiClients();

    const privateHub = hub as unknown as { uiClients: Map<unknown, { outbound?: unknown[] }> };
    let delivered = false;
    for (let step = 0; step < 40 && held.length > 0 && !delivered; step++) {
      assert.equal(held.length, 1);
      held.shift()!();
      hub.sessionEvent({ id: seq, sessionId: "s_p_000", seq, ts: 6_000 + seq, payload: { kind: "agent_message", text: `r${seq}` } });
      seq += 1;
      const backlog = privateHub.uiClients.get(socket)?.outbound?.length ?? 0;
      if (received.some((m) => m.type === "session_upsert" && m.session.id === "s_p_075" && m.session.commandPermissions?.stopBackgroundJob?.allowed === true)) {
        assert.ok(backlog >= 448, `expected backlog >= 448 when verdict arrived, got ${backlog}`);
        delivered = true;
      }
    }
    assert.equal(closedCode, undefined, "socket stays open above 448-event backlog");
    assert.equal(delivered, true, "changed verdict arrived while backlog stayed >= 448");
  }

  // Case 2 (CR-8.2): 80 sessions, permission cap=1, 440 events across all 80 sessions -> no 1013 disconnect and events precede refresh upserts.
  {
    // Reset s_p_076 ownership to user before connecting, then transfer to org so all 80 need checking with cap=1.
    const hub = new Hub(db, { maxUiVisibleSessionIds: 1, maxUiSentCommandPermissions: 1 });
    let closedCode: number | undefined;
    let holdCallbacks = false;
    const received: ControlPlaneToUi[] = [];
    const held: Array<() => void> = [];
    const socket = {
      asyncDelivery: true,
      send(data: string, complete?: (error?: Error) => void) {
        received.push(JSON.parse(data) as ControlPlaneToUi);
        if (holdCallbacks && complete) held.push(() => complete());
        else complete?.();
      },
    };
    hub.addUiClient(socket, { deviceId: null, principal: adminPrincipal, close: (c?: number) => { closedCode = c ?? 1000; } });
    received.length = 0;
    holdCallbacks = true;
    for (let i = 0; i < 440; i++) {
      const sid = `s_p_${String(i % 80).padStart(3, "0")}`;
      hub.sessionEvent({ id: i + 1, sessionId: sid, seq: Math.floor(i / 80) + 1, ts: 7_000 + i, payload: { kind: "agent_message", text: `e${i}` } });
    }
    assert.equal(db.setResourceScope({
      resource: "session", resourceId: "s_p_076", now: 8_000,
      scope: { organizationId: local.organizationId, owner: { kind: "organization", organizationId: local.organizationId } },
    }), true);
    hub.closeScopedUiClients();
    assert.equal(closedCode, undefined, "same-session refresh barriers must not push outbound over 512");

    while (held.length > 0) {
      assert.equal(held.length, 1);
      held.shift()!();
    }
    assert.equal(closedCode, undefined, "socket drained all 440 events and deferred refresh upserts without 1013");
    const lastEventIndex = received.reduce(
      (idx, m, i) => (m.type === "session_event" && m.event.sessionId === "s_p_076" ? i : idx),
      -1,
    );
    const refreshUpsertIndex = received.findIndex(
      (m) => m.type === "session_upsert" && m.session.id === "s_p_076" && m.session.commandPermissions?.stopBackgroundJob?.allowed === true,
    );
    assert.ok(lastEventIndex >= 0 && refreshUpsertIndex > lastEventIndex,
      `expected s_p_076 refresh upsert (${refreshUpsertIndex}) after its last queued event (${lastEventIndex})`);
  }

  // Case 3 (CR-8.3): refresh upsert must not overtake a queued session_events_reset for the same session.
  {
    assert.equal(db.setResourceScope({
      resource: "session", resourceId: "s_p_076", now: 9_000,
      scope: { organizationId: local.organizationId, owner: { kind: "user", userId: "usr_owner" } },
    }), true);
    const hub = new Hub(db, { maxUiVisibleSessionIds: 16, maxUiSentCommandPermissions: 16 });
    let holdCallbacks = false;
    const received: ControlPlaneToUi[] = [];
    const held: Array<() => void> = [];
    const socket = {
      asyncDelivery: true,
      send(data: string, complete?: (error?: Error) => void) {
        received.push(JSON.parse(data) as ControlPlaneToUi);
        if (holdCallbacks && complete) held.push(() => complete());
        else complete?.();
      },
    };
    hub.addUiClient(socket, { deviceId: null, principal: adminPrincipal, close: () => {} });
    received.length = 0;
    holdCallbacks = true;
    // Queue unrelated events ahead of session_events_reset + new-epoch upsert for s_p_076.
    hub.sessionEvent({ id: 1, sessionId: "s_p_000", seq: 1, ts: 9_100, payload: { kind: "agent_message", text: "lead1" } });
    hub.sessionEvent({ id: 2, sessionId: "s_p_000", seq: 2, ts: 9_101, payload: { kind: "agent_message", text: "lead2" } });
    hub.sessionEventsReset("s_p_076", [], 2);
    db.raw().prepare("UPDATE sessions SET event_epoch=2 WHERE id='s_p_076'").run();
    hub.sessionChangedById("s_p_076", false);

    // Change ownership while reset is still queued behind lead1/lead2.
    assert.equal(db.setResourceScope({
      resource: "session", resourceId: "s_p_076", now: 9_200,
      scope: { organizationId: local.organizationId, owner: { kind: "organization", organizationId: local.organizationId } },
    }), true);
    hub.closeScopedUiClients();

    while (held.length > 0) held.shift()!();
    const resetIdx = received.findIndex((m) => m.type === "session_events_reset" && m.sessionId === "s_p_076");
    const upsertIdx = received.findIndex(
      (m) => m.type === "session_upsert" && m.session.id === "s_p_076" && m.session.commandPermissions?.stopBackgroundJob?.allowed === true,
    );
    assert.ok(resetIdx >= 0 && upsertIdx > resetIdx,
      `expected session_events_reset (${resetIdx}) before refreshed session_upsert (${upsertIdx})`);
  }

  // Case 4 (CR-9.1): continuous streaming on the exact changed session itself delivers refreshed verdict
  // right after the originally queued event without growing pendingPermissionRefresh.ids.
  {
    assert.equal(db.setResourceScope({
      resource: "session", resourceId: "s_p_076", now: 10_000,
      scope: { organizationId: local.organizationId, owner: { kind: "user", userId: "usr_owner" } },
    }), true);
    const hub = new Hub(db, { maxUiVisibleSessionIds: 16, maxUiSentCommandPermissions: 16 });
    let closedCode: number | undefined;
    let holdCallbacks = false;
    const received: ControlPlaneToUi[] = [];
    const held: Array<() => void> = [];
    const socket = {
      asyncDelivery: true,
      send(data: string, complete?: (error?: Error) => void) {
        received.push(JSON.parse(data) as ControlPlaneToUi);
        if (holdCallbacks && complete) held.push(() => complete());
        else complete?.();
      },
    };
    hub.addUiClient(socket, { deviceId: null, principal: adminPrincipal, close: (c?: number) => { closedCode = c ?? 1000; } });
    received.length = 0;
    holdCallbacks = true;
    // Start with 1 event in flight (seq 1) and 1 event queued (seq 2) for s_p_076.
    hub.sessionEvent({ id: 1, sessionId: "s_p_076", seq: 1, ts: 10_100, payload: { kind: "agent_message", text: "ev1" } });
    hub.sessionEvent({ id: 2, sessionId: "s_p_076", seq: 2, ts: 10_101, payload: { kind: "agent_message", text: "ev2" } });

    assert.equal(db.setResourceScope({
      resource: "session", resourceId: "s_p_076", now: 10_200,
      scope: { organizationId: local.organizationId, owner: { kind: "organization", organizationId: local.organizationId } },
    }), true);
    hub.closeScopedUiClients();

    const privateHub = hub as unknown as { uiClients: Map<unknown, { pendingPermissionRefresh?: { ids: string[] } }> };
    const initialIdsLen = privateHub.uiClients.get(socket)?.pendingPermissionRefresh?.ids.length ?? 0;
    let nextSeq = 3;
    let delivered = false;
    for (let step = 0; step < 200 && held.length > 0; step++) {
      held.shift()!();
      const currentIdsLen = privateHub.uiClients.get(socket)?.pendingPermissionRefresh?.ids.length ?? 0;
      assert.ok(currentIdsLen <= initialIdsLen, `pending refresh list must not grow (${currentIdsLen} > ${initialIdsLen})`);
      hub.sessionEvent({ id: nextSeq, sessionId: "s_p_076", seq: nextSeq, ts: 10_200 + nextSeq, payload: { kind: "agent_message", text: `ev${nextSeq}` } });
      nextSeq += 1;
      if (received.some((m) => m.type === "session_upsert" && m.session.id === "s_p_076" && m.session.commandPermissions?.stopBackgroundJob?.allowed === true)) {
        delivered = true;
        break;
      }
    }
    assert.equal(closedCode, undefined);
    assert.equal(delivered, true, "verdict arrived while same-session events continued streaming");
    const ev2Idx = received.findIndex((m) => m.type === "session_event" && m.event.sessionId === "s_p_076" && m.event.seq === 2);
    const verdictIdx = received.findIndex((m) => m.type === "session_upsert" && m.session.id === "s_p_076" && m.session.commandPermissions?.stopBackgroundJob?.allowed === true);
    assert.ok(ev2Idx >= 0 && verdictIdx > ev2Idx, `expected verdict (${verdictIdx}) after originally queued ev2 (${ev2Idx})`);
  }

  // Case 5 (CR-9.2): 1 send in flight + all 512 outbound slots filled -> refresh + 1 completion + 1 new event stays connected and delivers verdict.
  {
    assert.equal(db.setResourceScope({
      resource: "session", resourceId: "s_p_075", now: 11_000,
      scope: { organizationId: local.organizationId, owner: { kind: "user", userId: "usr_owner" } },
    }), true);
    const hub = new Hub(db, { maxUiVisibleSessionIds: 16, maxUiSentCommandPermissions: 16 });
    let closedCode: number | undefined;
    let holdCallbacks = false;
    const received: ControlPlaneToUi[] = [];
    const held: Array<() => void> = [];
    const socket = {
      asyncDelivery: true,
      send(data: string, complete?: (error?: Error) => void) {
        received.push(JSON.parse(data) as ControlPlaneToUi);
        if (holdCallbacks && complete) held.push(() => complete());
        else complete?.();
      },
    };
    hub.addUiClient(socket, { deviceId: null, principal: adminPrincipal, close: (c?: number) => { closedCode = c ?? 1000; } });
    received.length = 0;
    holdCallbacks = true;
    // 1 in-flight + 512 queued = 513 events (exact MAX_UI_QUEUED_MESSAGES = 512 queue ceiling).
    for (let i = 1; i <= 513; i++) {
      hub.sessionEvent({ id: i, sessionId: "s_p_000", seq: i, ts: 11_100 + i, payload: { kind: "agent_message", text: `f${i}` } });
    }
    assert.equal(closedCode, undefined, "filling exactly 512 outbound slots keeps socket open");

    assert.equal(db.setResourceScope({
      resource: "session", resourceId: "s_p_075", now: 11_800,
      scope: { organizationId: local.organizationId, owner: { kind: "organization", organizationId: local.organizationId } },
    }), true);
    hub.closeScopedUiClients();

    // Complete 1 send and immediately publish 1 more event: pump must have shifted 1 outbound frame first.
    assert.equal(held.length, 1);
    held.shift()!();
    hub.sessionEvent({ id: 514, sessionId: "s_p_000", seq: 514, ts: 11_900, payload: { kind: "agent_message", text: "f514" } });
    assert.equal(closedCode, undefined, "socket stays connected when an event arrives right after a 512-slot completion");

    while (held.length > 0) held.shift()!();
    assert.equal(closedCode, undefined);
    assert.equal(
      received.some((m) => m.type === "session_upsert" && m.session.id === "s_p_075" && m.session.commandPermissions?.stopBackgroundJob?.allowed === true),
      true,
      "changed verdict delivered after draining from hard queue limit",
    );
  }

  // Case 6 (CR-10.2): Deferred barrier shifts at 512/512 -> refresh moves to pending.ready (not outbound),
  // so an immediately arriving event takes slot 512 without 1013 disconnect and the verdict arrives after the barrier.
  {
    assert.equal(db.setResourceScope({
      resource: "session", resourceId: "s_p_075", now: 12_000,
      scope: { organizationId: local.organizationId, owner: { kind: "user", userId: "usr_owner" } },
    }), true);
    const hub = new Hub(db);
    let closedCode: number | undefined;
    let holdCallbacks = false;
    const received: ControlPlaneToUi[] = [];
    const held: Array<() => void> = [];
    const socket = {
      asyncDelivery: true,
      send(data: string, complete?: (error?: Error) => void) {
        received.push(JSON.parse(data) as ControlPlaneToUi);
        if (holdCallbacks && complete) held.push(() => complete());
        else complete?.();
      },
    };
    hub.addUiClient(socket, { deviceId: null, principal: adminPrincipal, close: (c?: number) => { closedCode = c ?? 1000; } });
    received.length = 0;
    holdCallbacks = true;
    // 1 in-flight + 511 queued: outbound[0] unrelated, outbound[1] is s_p_075's barrier, rest unrelated.
    hub.sessionEvent({ id: 1, sessionId: "s_p_000", seq: 1, ts: 12_010, payload: { kind: "agent_message", text: "inflight" } });
    hub.sessionEvent({ id: 2, sessionId: "s_p_000", seq: 2, ts: 12_011, payload: { kind: "agent_message", text: "head" } });
    hub.sessionEvent({ id: 3, sessionId: "s_p_075", seq: 1, ts: 12_012, payload: { kind: "agent_message", text: "barrier" } });
    for (let i = 4; i <= 512; i++) {
      hub.sessionEvent({ id: i, sessionId: "s_p_000", seq: i, ts: 12_010 + i, payload: { kind: "agent_message", text: `q${i}` } });
    }
    assert.equal(closedCode, undefined);

    assert.equal(db.setResourceScope({
      resource: "session", resourceId: "s_p_075", now: 12_800,
      scope: { organizationId: local.organizationId, owner: { kind: "organization", organizationId: local.organizationId } },
    }), true);
    hub.closeScopedUiClients();

    // Complete 1 send: registers s_p_075 deferral and shifts outbound[0] (510 queued).
    assert.equal(held.length, 1);
    held.shift()!();
    // Add 2 unrelated events to fill outbound to 512 with s_p_075's barrier at outbound[0].
    hub.sessionEvent({ id: 513, sessionId: "s_p_000", seq: 513, ts: 12_901, payload: { kind: "agent_message", text: "fill1" } });
    hub.sessionEvent({ id: 514, sessionId: "s_p_000", seq: 514, ts: 12_902, payload: { kind: "agent_message", text: "fill2" } });
    assert.equal(closedCode, undefined);

    // Complete next send (shifts s_p_075 barrier: 512 -> 511) and add 1 more event (511 -> 512).
    assert.equal(held.length, 1);
    held.shift()!();
    hub.sessionEvent({ id: 515, sessionId: "s_p_000", seq: 515, ts: 12_903, payload: { kind: "agent_message", text: "after_barrier" } });
    assert.equal(closedCode, undefined, "deferred refresh does not steal the freed 512th outbound slot");

    while (held.length > 0) held.shift()!();
    assert.equal(closedCode, undefined);
    const barrierIdx = received.findIndex((m) => m.type === "session_event" && m.event.sessionId === "s_p_075" && m.event.seq === 1);
    const verdictIdx = received.findIndex((m) => m.type === "session_upsert" && m.session.id === "s_p_075" && m.session.commandPermissions?.stopBackgroundJob?.allowed === true);
    assert.ok(barrierIdx >= 0 && verdictIdx > barrierIdx, `verdict (${verdictIdx}) arrives after barrier (${barrierIdx})`);
  }

  // Case 7 (CR-10.3, CR-11.4): Tight byte headroom below MAX_UI_BUFFERED_BYTES behind a same-session barrier
  // with realistic bufferedAmount reporting must respect the combined ceiling (bufferedAmount + queuedBytes + frame),
  // not disconnect a concurrent small ordinary frame, and still deliver the updated verdict once space frees.
  {
    assert.equal(db.setResourceScope({
      resource: "session", resourceId: "s_p_075", now: 13_000,
      scope: { organizationId: local.organizationId, owner: { kind: "user", userId: "usr_owner" } },
    }), true);
    const hub = new Hub(db);
    let closedCode: number | undefined;
    let holdCallbacks = false;
    const received: ControlPlaneToUi[] = [];
    const held: Array<() => void> = [];
    let inFlightBytes = 0;
    const socket = {
      asyncDelivery: true,
      get bufferedAmount() {
        return inFlightBytes;
      },
      send(data: string, complete?: (error?: Error) => void) {
        const bytes = Buffer.byteLength(data, "utf8");
        received.push(JSON.parse(data) as ControlPlaneToUi);
        if (holdCallbacks && complete) {
          inFlightBytes += bytes;
          held.push(() => {
            inFlightBytes = Math.max(0, inFlightBytes - bytes);
            complete();
          });
        } else {
          complete?.();
        }
      },
    };
    hub.addUiClient(socket, { deviceId: null, principal: adminPrincipal, close: (c?: number) => { closedCode = c ?? 1000; } });
    received.length = 0;
    holdCallbacks = true;
    // 1 in-flight + short barrier for s_p_075 + large unrelated chunks leaving < 200 bytes headroom.
    hub.sessionEvent({ id: 1, sessionId: "s_p_000", seq: 1, ts: 13_010, payload: { kind: "agent_message", text: "inflight" } });
    hub.sessionEvent({ id: 2, sessionId: "s_p_075", seq: 1, ts: 13_011, payload: { kind: "agent_message", text: "b" } });
    const chunkBytes = 1024 * 1024;
    for (let i = 0; i < 7; i++) {
      hub.shellOutput("s_p_000", "sh-1", "stdout", "x".repeat(chunkBytes));
    }
    const clientState = (hub as unknown as { uiClients: Map<unknown, { queuedBytes?: number }> }).uiClients.get(socket)!;
    const remaining = MAX_UI_BUFFERED_BYTES - inFlightBytes - (clientState.queuedBytes ?? 0);
    const padLen = Math.max(0, remaining - 240);
    hub.shellOutput("s_p_000", "sh-1", "stdout", "y".repeat(padLen));
    assert.equal(closedCode, undefined, "queue filled near MAX_UI_BUFFERED_BYTES stays connected");

    assert.equal(db.setResourceScope({
      resource: "session", resourceId: "s_p_075", now: 13_800,
      scope: { organizationId: local.organizationId, owner: { kind: "organization", organizationId: local.organizationId } },
    }), true);
    hub.closeScopedUiClients();

    // Complete in-flight frame -> shifts s_p_075 barrier (moving s_p_075 to ready); combined byte headroom is
    // still smaller than the refresh frame, so the next completion must shift a large chunk first rather than
    // pushing bufferedAmount + queuedBytes past MAX_UI_BUFFERED_BYTES.
    assert.equal(held.length, 1);
    held.shift()!(); // completes inflight, starts barrier
    assert.equal(held.length, 1);
    held.shift()!(); // completes barrier -> next send MUST NOT exceed combined byte cap
    assert.ok(inFlightBytes + (clientState.queuedBytes ?? 0) <= MAX_UI_BUFFERED_BYTES, "combined byte ceiling respected");
    hub.sessionEvent({ id: 3, sessionId: "s_p_000", seq: 2, ts: 13_900, payload: { kind: "agent_message", text: "tiny" } });
    assert.equal(closedCode, undefined, "small ordinary frame does not hit 1013 while tight-byte backlog drains");

    while (held.length > 0) held.shift()!();
    assert.equal(closedCode, undefined);
    const barrierIdx = received.findIndex((m) => m.type === "session_event" && m.event.sessionId === "s_p_075" && m.event.seq === 1);
    const verdictIdx = received.findIndex((m) => m.type === "session_upsert" && m.session.id === "s_p_075" && m.session.commandPermissions?.stopBackgroundJob?.allowed === true);
    assert.ok(barrierIdx >= 0 && verdictIdx > barrierIdx, "verdict still delivered after tight byte-headroom barrier drains");
  }

  // Case 8 (CR-10.1): Sustained 512/512 saturation cannot stall a changed permission refresh forever:
  // after MAX_UI_QUEUED_MESSAGES consecutive full-queue completions, the refresh is emitted and a
  // client that still cannot absorb 1 extra frame is closed with 1013 so it reconnects with fresh state.
  {
    assert.equal(db.setResourceScope({
      resource: "session", resourceId: "s_p_075", now: 14_000,
      scope: { organizationId: local.organizationId, owner: { kind: "user", userId: "usr_owner" } },
    }), true);
    const hub = new Hub(db);
    let closedCode: number | undefined;
    let holdCallbacks = false;
    const received: ControlPlaneToUi[] = [];
    const held: Array<() => void> = [];
    const socket = {
      asyncDelivery: true,
      send(data: string, complete?: (error?: Error) => void) {
        received.push(JSON.parse(data) as ControlPlaneToUi);
        if (holdCallbacks && complete) held.push(() => complete());
        else complete?.();
      },
    };
    hub.addUiClient(socket, { deviceId: null, principal: adminPrincipal, close: (c?: number) => { closedCode = c ?? 1000; } });
    received.length = 0;
    holdCallbacks = true;
    for (let i = 1; i <= MAX_UI_QUEUED_MESSAGES + 1; i++) {
      hub.sessionEvent({ id: i, sessionId: "s_p_000", seq: i, ts: 14_100 + i, payload: { kind: "agent_message", text: `sat${i}` } });
    }
    assert.equal(closedCode, undefined);

    assert.equal(db.setResourceScope({
      resource: "session", resourceId: "s_p_075", now: 14_800,
      scope: { organizationId: local.organizationId, owner: { kind: "organization", organizationId: local.organizationId } },
    }), true);
    hub.closeScopedUiClients();

    let nextSeq = MAX_UI_QUEUED_MESSAGES + 2;
    let verdictSeen = false;
    for (let step = 0; step <= MAX_UI_QUEUED_MESSAGES + 5 && held.length > 0 && closedCode === undefined; step++) {
      held.shift()!();
      if (received.some((m) => m.type === "session_upsert" && m.session.id === "s_p_075" && m.session.commandPermissions?.stopBackgroundJob?.allowed === true)) {
        verdictSeen = true;
      }
      hub.sessionEvent({ id: nextSeq, sessionId: "s_p_000", seq: nextSeq, ts: 14_900 + nextSeq, payload: { kind: "agent_message", text: `sat${nextSeq}` } });
      nextSeq++;
    }
    assert.equal(verdictSeen, true, "changed permission verdict is emitted within bounded completions even under 512/512 saturation");
    assert.equal(closedCode, 1013, "continuously 512/512-saturated client closes with 1013 rather than exceeding MAX_UI_QUEUED_MESSAGES");
  }
});
