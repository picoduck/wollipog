import { randomUUID } from "node:crypto";
import type { ControlPlaneToRunner, RunnerToControlPlane } from "@wollipog/protocol";
import type { SessionMeta, SessionStore } from "./session-store.js";

/** Recovery authority for a new background SSH connection. A frame is never its own
 * recovery record. Keep this exhaustive even for messages sent outside sendUp. */
export const reconnectMessages = {
  // Indexed transcript, durable command receipts, worktree metadata and review readbacks.
  campaign_review_job_update: "saved",
  disconnected_policy_decision: "saved",
  durable_session_command_update: "saved",
  media_review_dispatch_receipt: "saved",
  media_review_finished: "saved",
  media_review_never_dispatched: "saved",
  media_review_stop_acknowledged: "saved",
  review_session_update: "saved",
  session_answer_received: "current",
  session_command_invocation_update: "saved",
  session_event: "saved",
  session_review_job_update: "saved",
  session_worktree_retirement_refused: "saved",
  // Registration and negotiated inventories, live credential registrations, shell tails
  // and watches / skill inventories requested anew by the control plane.
  agent_control_credential: "current",
  agents_updated: "current",
  antigravity_setup_updated: "current",
  assistant_credential: "current",
  governance_tripped: "saved",
  background_policy_replay_complete: "current",
  heartbeat: "current",
  policy_hook_credential: "current",
  prompt_suggestion_ready: "current",
  provider_logins_updated: "current",
  pull_request_watch_update: "current",
  register: "current",
  runner_capacity_status: "current",
  session_prompt_suggestion: "current",
  session_queue: "current",
  session_runtime_updated: "current",
  session_status: "current",
  shell_exit: "current",
  shell_inventory_complete: "current",
  shell_output: "current",
  shell_snapshot: "current",
  skills_state: "current",
  skills_sync_need: "current",
  subscription_usage_inventory: "current",
  subscription_usage_updated: "current",
  // Connection-bound RPCs, progress and barriers have no waiter on a new socket.
  // Process logs and diagnostic samples are best effort, never usage or session facts.
  acp_registry_approval_result: "discard",
  adopt_provider_profile_result: "discard",
  adopt_session_result: "discard",
  antigravity_setup_result: "discard",
  assistant_harness_readiness_result: "discard",
  campaign_command_result: "discard",
  campaign_forge_observe_result: "discard",
  campaign_issue_scope_result: "discard",
  campaign_launch_inspection_result: "discard",
  create_workspace_reference_result: "discard",
  driver_telemetry: "discard",
  durable_session_command_result: "discard",
  edit_queued_prompt_result: "discard",
  forge_decision_action_result: "discard",
  fork_result: "discard",
  generate_session_title_result: "discard",
  git_result: "discard",
  github_issue_closure_result: "discard",
  github_merge_preflight_result: "discard",
  gitlab_merge_closures_result: "discard",
  gitlab_merge_preflight_result: "discard",
  harness_update_result: "discard",
  host_action_result: "discard",
  idle_harness_update_ready: "discard",
  import_provider_credential_result: "discard",
  inspect_provider_authentication_result: "discard",
  inspect_provider_home_lease_result: "discard",
  interrupt_turn_result: "discard",
  list_directory_result: "discard",
  list_external_sessions_result: "discard",
  list_session_files_result: "discard",
  logout_agent_result: "discard",
  merge_closure_watch_result: "discard",
  owner_administration_result: "discard",
  policy_hook_decision_recorded: "discard",
  process_status: "discard",
  provider_baseline_authorization: "discard",
  provider_login_result: "discard",
  read_queued_prompt_result: "discard",
  read_session_file_result: "discard",
  recover_provider_home_lease_result: "discard",
  registered_location_switch_lookup: "discard",
  release_queue_hold_result: "discard",
  run_session_now_result: "discard",
  remove_provider_account_result: "discard",
  remove_workspace_result: "discard",
  reprocess_session_result: "discard",
  resolve_steering_attempt_result: "discard",
  revoke_provider_profile_grant_result: "discard",
  rewind_result: "discard",
  run_decision_result: "discard",
  runner_processing_barrier: "discard",
  search_workspace_references_result: "discard",
  select_provider_authentication_account_result: "discard",
  session_command_invocation_result: "discard",
  session_history_page_result: "discard",
  ssh_work_result: "discard",
  session_history_result: "discard",
  session_location_switch_result: "discard",
  session_naming_custom_model_result: "discard",
  session_role_result: "discard",
  session_worktree_progress: "discard",
  session_worktree_result: "discard",
  shell_open_result: "discard",
  skill_adoption_recovery_result: "discard",
  skill_adoption_result: "discard",
  skill_drift_result: "discard",
  skill_kept_aside_result: "discard",
  skill_snapshot_result: "discard",
  steer_session_result: "discard",
  stop_background_job_result: "discard",
  stop_session_result: "discard",
  subscription_usage_refresh_result: "discard",
  switch_session_provider_account_result: "discard",
  trim_session_history_result: "discard",
  workflow_action_admission_recorded: "discard",
  workflow_action_reconciliation_result: "discard",
  workspace_worktree_setup_result: "discard",
} as const satisfies Record<RunnerToControlPlane["type"], "saved" | "current" | "discard">;

/** Active and attention sessions first, then idle, then retained history. */
export function catchUpOrder(a: { status: string; updatedAt: number }, b: { status: string; updatedAt: number }): number {
  const rank = (status: string) => status === "idle" ? 1 :
    status === "stopped" || status === "completed" || status === "failed" ? 2 : 0;
  return rank(a.status) - rank(b.status) || b.updatedAt - a.updatedAt;
}

/** These two notifications have no other durable delivery source. Both fields
 * use critical (synchronous) metadata writes and follow session retention. */
export function saveReconnectNotice(store: SessionStore, message: RunnerToControlPlane): RunnerToControlPlane {
  if (message.type === "governance_tripped") {
    if (store.readMeta(message.sessionId)?.pendingGovernanceTrip?.tripId !== message.tripId) {
      store.patchMeta(message.sessionId, { pendingGovernanceTrip: message });
    }
  } else if (message.type === "session_worktree_retirement_refused" && !message.refusalId) {
    const meta = store.readMeta(message.sessionId);
    if (meta) {
      const refusal = { ...message, refusalId: randomUUID() };
      const prior = (meta.pendingRetirementRefusals ?? []).filter(item =>
        item.path !== refusal.path && meta.worktrees?.some(w => w.path === item.path));
      store.patchMeta(message.sessionId, { pendingRetirementRefusals: [...prior, refusal] });
      return refusal;
    }
  }
  return message;
}

export function replayReconnectNotices(sessions: readonly SessionMeta[], send: (msg: RunnerToControlPlane) => void) {
  for (const meta of sessions) {
    for (const refusal of meta.pendingRetirementRefusals ?? []) {
      if (refusal.sessionId === meta.sessionId) send(refusal);
    }
    if (meta.pendingGovernanceTrip?.sessionId === meta.sessionId) send(meta.pendingGovernanceTrip);
  }
}

export function settleReconnectNotice(store: SessionStore,
  message: Extract<ControlPlaneToRunner, { type: "rearm_governance" | "worktree_refusal_ack" }>) {
  const meta = store.readMeta(message.sessionId);
  if (message.type === "rearm_governance") {
    // A soft hold update carries no threshold and cannot release a hard crossing.
    const trip = meta?.pendingGovernanceTrip;
    if (trip && (trip.kind === "cost_budget" ? message.config.costBudgetUsd : message.config.maxToolCalls) !== undefined) {
      store.patchMeta(message.sessionId, { pendingGovernanceTrip: undefined });
    }
  } else if (meta?.pendingRetirementRefusals?.some(item => item.refusalId === message.refusalId)) {
    store.patchMeta(message.sessionId, {
      pendingRetirementRefusals: meta.pendingRetirementRefusals.filter(item => item.refusalId !== message.refusalId),
    });
  }
}
