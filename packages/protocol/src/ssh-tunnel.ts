/** Always a single child of /tmp. The SSH account's numeric uid and managed machine id
 * keep the path short, independent of HOME and safe in remote shell/forward specifications. */
export function privateTunnelDirectory(boxId: string, uid: number | "$uid"): string {
  if (!/^box-[a-f0-9]{8}$/u.test(boxId) || (uid !== "$uid" && (!Number.isInteger(uid) || uid < 0 || uid > 0xffffffff))) {
    throw new Error("Invalid SSH tunnel identity");
  }
  return `/tmp/wollipog-${uid}-${boxId}`;
}

/**
 * Exact HTTP surface a purpose-bound agent credential may reach. It must never become a
 * device-equivalent credential. Match Fastify's canonical route pattern (not the raw URL) and
 * the HTTP method so a newly-added API is denied until it is deliberately added here.
 */
export const AGENT_CONTROL_API_ROUTES: ReadonlySet<string> = new Set([
  "POST /api/sessions/:id/historical-evidence/verify",
  "POST /api/sessions/:id/historical-evidence/image",
  "POST /api/sessions/:id/automation-proposals",
  "GET /api/sessions/:id/automation-proposals/:occurrenceId",
  "POST /api/sessions/:id/automation-proposals/:occurrenceId/execute",
  // A regular session's own Location switch (#4138). Orchestrator credentials never reach it, and
  // the service refuses child sessions.
  "POST /api/sessions/:id/location-switch-requests",
  "GET /api/sessions/:id/location-switch-requests/:occurrenceId",
  "POST /api/sessions/:id/location-switch-requests/:occurrenceId/execute",
  "GET /api/compatibility",
  "GET /api/runners",
  // What a launch would use and which accounts an agent may name (#4353); account references only.
  "GET /api/runners/:id/provider-account-selection",
  "GET /api/sessions",
  "GET /api/sessions/:id",
  "GET /api/sessions/:id/events",
  "POST /api/sessions",
  "POST /api/sessions/:id/config",
  "GET /api/sessions/:id/campaign/issue-scope",
  "POST /api/sessions/:id/campaign/issue-scope/proposals",
  "POST /api/sessions/:id/github-issue-closures",
  "POST /api/sessions/:id/github-issue-closures/:occurrenceId/execute",
  "POST /api/sessions/:id/workflow-decisions",
  "GET /api/sessions/:id/workflow-decisions/:occurrenceId",
  "GET /api/sessions/:id/workflow-decisions",
  "POST /api/sessions/:id/workflow-decisions/:occurrenceId/consume",
  "POST /api/sessions/:id/workflow-decisions/:occurrenceId/reconcile",
  "POST /api/sessions/:id/workflow-decisions/:occurrenceId/execute",
  "POST /api/sessions/:id/workflow-decisions/:occurrenceId/withdraw",
  "POST /api/sessions/:id/workflow-decisions/:occurrenceId/retire",
  // A standalone session's own Owner Questions and generic Owner Approvals (#4894); the service
  // refuses campaign children and nested sessions.
  "POST /api/sessions/:id/owner-decisions",
  "POST /api/sessions/:id/prompt",
  "GET /api/sessions/:id/steering",
  "GET /api/sessions/:id/steering/:submissionId",
  "POST /api/sessions/:id/steering/:submissionId/resolve",
  "POST /api/sessions/:id/result/handoff",
  "POST /api/sessions/:id/stop",
  "POST /api/sessions/:id/restart",
  "POST /api/sessions/:id/archive",
  "POST /api/sessions/:id/worktrees",
  "POST /api/sessions/:id/worktrees/attach",
  "POST /api/sessions/:id/worktrees/select",
  "POST /api/sessions/:id/worktrees/discard",
  "POST /api/sessions/:id/temporary-branches",
  "GET /api/governance/policies",
  "PUT /api/governance/policies/:policyId",
  "DELETE /api/governance/policies/:policyId",
  "POST /api/sessions/:id/artifacts/screenshots",
  "POST /api/sessions/:id/artifacts/videos",
  // A session's own runner-mediated cross-model review (#3306); the routes refuse other sessions.
  "POST /api/sessions/:id/cross-model-reviews",
  "GET /api/sessions/:id/cross-model-reviews",
  "GET /api/sessions/:id/cross-model-reviews/:jobId",
  "GET /api/sessions/:id/cross-model-reviews/:jobId/artifacts",
  "POST /api/sessions/:id/cross-model-reviews/:jobId/cancel",
  // A session's own runner-managed ref deletion (#3316); the route refuses other sessions.
  "POST /api/sessions/:id/worktrees/delete-refs",
  "POST /api/sessions/:id/campaign-command",
  // A session's own review sessions (#3368); the routes refuse other sessions.
  "POST /api/sessions/:id/review-sessions",
  "GET /api/sessions/:id/review-sessions",
  "GET /api/sessions/:id/review-sessions/:reviewSessionId",
  "POST /api/sessions/:id/review-sessions/:reviewSessionId/cancel",
  // A session parking on its own enqueued pull request (#4071); the route refuses other sessions.
  "POST /api/sessions/:id/pull-request-watch",
  // A session's own wait_session and wait_pull_request progress (#1280); the route refuses other sessions.
  "POST /api/sessions/:id/waits",
]);

export const ORCHESTRATOR_API_ROUTES: ReadonlySet<string> = new Set([
  "POST /api/sessions/:id/temporary-branches",
  "POST /api/sessions/:id/historical-evidence/verify",
  "POST /api/sessions/:id/historical-evidence/image",
  "POST /api/sessions/:id/automation-proposals",
  "GET /api/sessions/:id/automation-proposals/:occurrenceId",
  "POST /api/sessions/:id/automation-proposals/:occurrenceId/execute",
  "POST /api/sessions/:id/result/handoff",
  "GET /api/compatibility", "GET /api/runners", "GET /api/runners/:id/provider-account-selection",
  "GET /api/sessions", "GET /api/sessions/:id",
  "GET /api/sessions/:id/events", "GET /api/governance/policies",
  "GET /api/sessions/:id/campaign/issue-scope",
  "POST /api/sessions/:id/campaign/issue-scope/proposals",
  "POST /api/sessions/:id/github-issue-closures",
  "POST /api/sessions/:id/github-issue-closures/:occurrenceId/execute",
  "POST /api/sessions/:id/workflow-decisions", "GET /api/sessions/:id/workflow-decisions/:occurrenceId",
  "GET /api/sessions/:id/workflow-decisions",
  "POST /api/sessions/:id/workflow-decisions/:occurrenceId/consume",
  "POST /api/sessions/:id/workflow-decisions/:occurrenceId/reconcile",
  "POST /api/sessions/:id/workflow-decisions/:occurrenceId/execute",
  "POST /api/sessions/:id/workflow-decisions/:occurrenceId/withdraw",
  "POST /api/sessions/:id/workflow-decisions/:occurrenceId/retire",
  // A root's owner decisions and one-way handoffs to its owner (#4064, #4894).
  "POST /api/sessions/:id/owner-decisions",
  "POST /api/sessions/:id/workflow-decisions/:occurrenceId/hand-to-owner",
  // A campaign root asks its owner to add a Project repository, then carries out the approval (#4117).
  "POST /api/sessions/:id/orchestrator-campaign/repository-additions",
  "GET /api/sessions/:id/orchestrator-campaign/repository-additions/:occurrenceId",
  "POST /api/sessions/:id/orchestrator-campaign/repository-additions/:occurrenceId/execute",
  "GET /api/sessions/:id/orchestrator-campaign",
  "POST /api/sessions/:id/orchestrator-campaign/follow-ups",
  "POST /api/sessions/:id/orchestrator-campaign/verify-child",
  "POST /api/sessions/:id/orchestrator-campaign/plan",
  "POST /api/sessions/:id/orchestrator-campaign/budget-allocations",
  "POST /api/sessions/:id/orchestrator-campaign/review-jobs",
  "GET /api/sessions/:id/orchestrator-campaign/review-jobs/:jobId",
  "GET /api/sessions/:id/orchestrator-campaign/review-jobs",
  "GET /api/sessions/:id/orchestrator-campaign/review-jobs/:jobId/report",
  "GET /api/sessions/:id/orchestrator-campaign/work-items",
  "GET /api/sessions/:id/orchestrator-campaign/work-items/:itemId",
  "POST /api/sessions/:id/orchestrator-campaign/work-items/:itemId",
  "POST /api/sessions/:id/orchestrator-campaign/work-items/:itemId/assign",
  "POST /api/sessions/:id/orchestrator-campaign/work-items/:itemId/delivery",
  "POST /api/sessions/:id/orchestrator-campaign/recommendations/:recommendationId/adjudicate",
  // Campaign Status reads; the routes limit an Orchestrator to its own campaign.
  "GET /api/sessions/:id/campaign/summary",
  "GET /api/sessions/:id/campaign/work-items",
  "GET /api/sessions/:id/campaign/work-items/:itemId",
  "GET /api/sessions/:id/campaign/recommendations",
  "GET /api/sessions/:id/campaign/decisions",
  "POST /api/sessions/:id/campaign/work-items/:itemId/forge-refresh",
  "POST /api/sessions","POST /api/sessions/:id/prompt", "POST /api/sessions/:id/stop",
  "GET /api/sessions/:id/steering", "GET /api/sessions/:id/steering/:submissionId",
  "POST /api/sessions/:id/steering/:submissionId/resolve",
  "POST /api/sessions/:id/restart", "POST /api/sessions/:id/config", "POST /api/sessions/:id/archive",
  "POST /api/sessions/:id/background-jobs/:jobId/stop", "POST /api/sessions/:id/queue-hold/release",
  "GET /api/sessions/:id/descendant-requests", "POST /api/sessions/:id/descendant-requests/resolve",
  "POST /api/sessions/:id/descendant-requests/review-ui-evidence",
  "POST /api/sessions/:id/descendant-requests/review-ui-evidence/acknowledge",
  // Delegated video review (#1321): Orchestrator credentials only. Reviewer credentials reach only
  // the media methods, and child or implementation credentials reach neither.
  "POST /api/sessions/:id/video-evidence-review/prepare",
  "POST /api/sessions/:id/video-evidence-review/provenance",
  // Delegated image review (#4074): the Orchestrator prepares and reads; only the reviewer's own
  // credential reaches the delivery and verdict routes.
  "POST /api/sessions/:id/descendant-requests/delegated-image-review",
  "POST /api/sessions/:id/descendant-requests/delegated-image-review/get",
  "POST /api/sessions/:id/worktrees", "POST /api/sessions/:id/worktrees/attach",
  "POST /api/sessions/:id/worktrees/select", "POST /api/sessions/:id/worktrees/discard",
  "POST /api/sessions/:id/worktrees/delete-refs",
]);
