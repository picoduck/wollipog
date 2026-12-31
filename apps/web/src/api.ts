import type { AssistantOwnerConfirmationResponse, AssistantThreadListResponse, OrchestratorCampaignBudgetDefault } from "@wollipog/protocol";
import type { AssistantConnectionsView, AssistantConnection, AssistantGrant, AssistantActivity } from "./assistant-connections.js";
import { assistantThreadRoutes } from "./assistant-threads.js";
import type { OrchestratorCampaignBehaviorView, UpdateOrchestratorCampaignBehaviorRequest } from "@wollipog/protocol";
import type {
  HistoricalEvidenceChoice,
  HistoricalSettings,
  HistoricalSubject,
  HistoricalPolicy,
  HistoricalEvidenceEntry,
  HistoricalEvidencePreview,
  CampaignForgeRefreshResponse,
  AutomationDecisionPreview,
  AssistantAutomationCampaignDecisionsPreview,
  CampaignWorkItemDetailResponse,
  CampaignWorkItemsPage,
  AddBoxRequest,
  BackgroundJobStopResponse,
  QueueHoldReleaseResponse,
  SessionWorktreeCreateOperationSummary,
  SessionWorktreeCreateOperationView,
  AccessScopeChangePreview,
  ArchiveSessionMetadata,
  ArchiveSessionSort,
  ArchiveSessionSearchScope,
  ArchiveSessionMatchSource,
  ArchiveExactIdMatch,
  ArchiveSessionFacets,
  ArchiveSessionTypeFilter,
  ApprovalQueueItem,
  ApprovalQueueRejectRequest,
  ApprovalQueueRejectResult,
  ApproveRequest,
  AutomationExecution,
  AutomationAuditEvent,
  AutomationSchedule,
  AutomationTriggerCredential,
  AutomationTriggerView,
  OutboundEventDeliveryView,
  OutboundEventSubscriptionCredential,
  OutboundEventSubscriptionView,
  BoardColumn,
  BoxView,
  ChildSessionRegistryPage,
  CreateProjectRequest,
  CreateAutomationRequest,
  CreateAutomationTriggerRequest,
  CreateOutboundEventSubscriptionRequest,
  CreateSessionRequest,
  CreateWorkspaceReferenceRequest,
  AddProjectLocationRequest,
  CreateProjectLocationRequest,
  RenameProjectLocationRequest,
  CreateTranscriptShareRequest,
  CreateTranscriptShareResult,
  DeviceView,
  DescendantRequestView,
  DescendantRequestsView,
  DirectoryEntry,
  ExternalSessionDescriptor,
  GitActionData,
  GitActionRequest,
  PullRequestMergeReadinessResponse,
  PullRequestMergeRequest,
  PullRequestMergeResponse,
  GitDiffInfo,
  GitDiffScope,
  GitSummaryInfo,
  GovernanceAuditEntry,
  GovernancePolicy,
  IdentityAdministrationView,
  HostAction,
  MutationAuditView,
  OnboardingInfo,
  OrganizationMembershipView,
  OrganizationRole,
  ResourceOwner,
  ParentControlMode,
  ParentControlDecisionPolicy,
  ProjectResponse,
  ProjectsResponse,
  DeleteProjectResponse,
  ArchiveProjectSessionsResponse,
  PromptImageInput,
  PromptImageReference,
  ProviderLoginView,
  AntigravitySetupView,
  ProviderCredentialImportSource,
  ProviderHomeLeaseInspection,
  QueuedPromptDraft,
  InvokeSessionCommandRequest,
  ReviewFindingsResponse,
  ReviewSessionsPage,
  RunnerCredentialSecret,
  CreateReviewFindingRequest,
  UpdateReviewFindingRequest,
  BundleReviewFindingsRequest,
  SessionConfig,
  ConfigureSessionNamingHarnessRequest,
  ConfigureSessionNamingCustomModelRequest,
  ReplaceSessionNamingCustomModelApiKeyRequest,
  SessionNamingConnectionTestResult,
  SessionNamingSettingsView,
  UpdateSessionNamingSettingsRequest,
  AgentHarnessDefaultsView,
  UpdateAgentHarnessDefaultRequest,
  DeleteAgentHarnessDefaultRequest,
  OrchestratorSettingsView,
  UpdateOrchestratorSettingsRequest,
  SessionEventsResponse,
  SessionEvent,
  SessionFileEntry,
  SessionView,
  ApprovalResponse,
  SessionProviderAccountOptionsResponse,
  SwitchSessionProviderAccountResponse,
  ProviderAuthenticationAccountOptionsResponse,
  ProviderAuthenticationCurrentIdentityResponse,
  SelectProviderAuthenticationAccountResponse,
  SessionWorktreeView,
  SessionReminderReadResponse,
  SessionReminderView,
  SessionCommandInvocationView,
  SteerRequest,
  SteeringAttemptView,
  SetProjectRequest,
  SetSessionReminderRequest,
  CreateSideChatRequest,
  SideChatResponse,
  SideChatView,
  ShellHistoryPage,
  ShellView,
  SshConfigHost,
  TeamView,
  TranscriptShareView,
  UsageAggregationGranularity,
  UsageAggregationResponse,
  SubscriptionUsageResponse,
  UsageRetentionPolicy,
  ArchivedHistoryRetentionView,
  UpdateArchivedHistoryRetentionRequest,
  UsagePricingStatus,
  SessionUsageResponse,
  UsageDailyBudgetPolicy,
  UserCostWindows,
  UserStatus,
  WorkspaceInfo,
  WorktreeSetupConfigStatus,
  WorkspaceReference,
  WorkspaceReferenceCandidate,
  WorkspaceReferenceSearchLimit,
  WorkspaceReferenceSearchMatch,
  ArtifactPage,
  UpdateProjectRequest,
  UpdateAutomationRequest,
  ControlPlaneInstanceInfo,
  DictationCleanupResult,
  DictationKeySource,
  DictationModelsView,
  DictationSettings,
  DictationTranscription,
  DictationView,
} from "@wollipog/protocol";
import {
  isPromptImageReference,
  PROTOCOL_VERSION,
  type SkillFile,
  type SkillInvocationPolicy,
} from "@wollipog/protocol";
import type {
  RunnerSkillsResponse,
  ReportedSkillsState,
  SkillAgentSelector,
  SkillAssignmentListPayload,
  SkillAssignmentPayload,
  SkillDetailPayload,
  SkillGroupListPayload,
  SkillGroupView,
  SkillGroupAssignmentView,
  SkillListPayload,
} from "./skills.js";
import { CONTROL_PLANE_HTTP } from "./config.js";
import { deviceToken } from "./device-token.js";
import { createBrowserApiTransport, type ApiTransport } from "./api-transport.js";

/** A non-2xx API response. IS-A Error, so existing `(e as Error).message` sites keep working;
 * `code` carries machine-readable failure classes (e.g. GIT_STALE → auto-refetch the diff). */
export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
  }
}

async function requestJson<T>(transport: ApiTransport, path: string, init?: RequestInit): Promise<T> {
  const res = await transport.request(path, {
    ...init,
    headers: {
      "content-type": "application/json",
      "x-wollipog-ui-protocol": String(PROTOCOL_VERSION),
      ...(init?.headers ?? {}),
    },
  });
  if (!res.ok) {
    let message = `${res.status} ${res.statusText}`;
    let code: string | undefined;
    let details: Record<string, unknown> | undefined;
    try {
      const body = (await res.json()) as Record<string, unknown> & { error?: string; code?: string };
      if (body?.error) message = body.error;
      if (typeof body?.code === "string") code = body.code;
      details = body;
    } catch {
      /* ignore */
    }
    throw new ApiError(message, res.status, code, details);
  }
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

export function sessionLookupPath(id: string): string {
  return `/api/sessions/lookup/by-id?${new URLSearchParams({ id }).toString()}`;
}

function accessScopeQuery(owner: ResourceOwner): string {
  const ownerId = owner.kind === "organization" ? owner.organizationId
    : owner.kind === "user" ? owner.userId : owner.teamId;
  return new URLSearchParams({ ownerKind: owner.kind, ownerId }).toString();
}

async function transcriptExport(
  transport: ApiTransport,
  id: string,
  format: "json" | "markdown",
): Promise<{ blob: Blob; filename: string }> {
  const res = await transport.request(
    `/api/sessions/${encodeURIComponent(id)}/export?format=${encodeURIComponent(format)}`,
  );
  if (!res.ok) {
    let message = `${res.status} ${res.statusText}`;
    let code: string | undefined;
    try {
      const body = (await res.json()) as { error?: string; code?: string };
      if (body?.error) message = body.error;
      if (typeof body?.code === "string") code = body.code;
    } catch {
      /* ignore */
    }
    throw new ApiError(message, res.status, code);
  }
  return {
    blob: await res.blob(),
    filename: `session-transcript-operationally-redacted.${format === "json" ? "json" : "md"}`,
  };
}

async function artifactExport(transport: ApiTransport, artifactId: string): Promise<Blob> {
  const res = await transport.request(`/api/artifacts/${encodeURIComponent(artifactId)}/export`, {
    method: "GET",
    cache: "no-store",
  });
  if (!res.ok) {
    let message = `${res.status} ${res.statusText}`;
    let code: string | undefined;
    try {
      const body = (await res.json()) as { error?: string; code?: string };
      if (body?.error) message = body.error;
      if (typeof body?.code === "string") code = body.code;
    } catch {
      /* ignore */
    }
    throw new ApiError(message, res.status, code);
  }
  return res.blob();
}

async function uploadPromptImage(
  transport: ApiTransport,
  sessionId: string,
  image: PromptImageInput,
): Promise<PromptImageReference> {
  if (isPromptImageReference(image)) return image;
  const binary = atob(image.data);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index);
  const res = await transport.request(`/api/sessions/${encodeURIComponent(sessionId)}/prompt-images`, {
    method: "POST",
    headers: {
      "content-type": image.mimeType,
    },
    body: bytes,
  });
  if (!res.ok) {
    let message = `${res.status} ${res.statusText}`;
    try {
      const body = (await res.json()) as { error?: string };
      if (body?.error) message = body.error;
    } catch { /* ignore */ }
    throw new ApiError(message, res.status);
  }
  return await res.json() as PromptImageReference;
}

export interface RunnerUpdateTarget {
  sha256: string;
  source: "staged" | "release-cache";
  triple: string;
  releaseTag: string;
}

export function createApiClient(transport: ApiTransport) {
  const req = <T>(path: string, init?: RequestInit) => requestJson<T>(transport, path, init);
  const client = {
  historicalAccessInbox: () => req<{ entries: HistoricalEvidenceEntry[] }>("/api/historical-evidence-access"),
  historicalSettings: (kind: HistoricalSubject, id: string, change?: { digest: string; policy: HistoricalPolicy }) =>
    req<HistoricalSettings>(`/api/historical-evidence-settings/${kind}/${encodeURIComponent(id)}`,
      change ? { method: "POST", body: JSON.stringify(change) } : {}),
  historicalAccessPreview: (id: string) => req<HistoricalEvidencePreview>(`/api/historical-evidence-access/${encodeURIComponent(id)}`),
  decideHistoricalAccess: (id: string, decisionDigest: string, choice: HistoricalEvidenceChoice) =>
    req<{ ok: true }>(`/api/historical-evidence-access/${encodeURIComponent(id)}`, {
      method: "POST", body: JSON.stringify({ decisionDigest, choice }),
    }),
  campaignClosureReports: () => req<{ reports: Array<{ occurrenceId: string; kind: string; campaignId: string;
    campaignTitle: string | null; repository: string | null; pullRequest: number | null; issues: string[];
    question: string; material: string; createdAt: number; acknowledgedAt: number | null }> }>("/api/campaign-closure-reports"),
  acknowledgeCampaignClosureReport: (occurrenceId: string, kind: string) => req<{ ok: true }>(
    `/api/campaign-closure-reports/${encodeURIComponent(occurrenceId)}/${encodeURIComponent(kind)}/acknowledge`, { method: "POST" }),

  /** The owner's Assistant threads, read for navigation attention and pending owner confirmations. */
  assistantConfirmationThreads: () => req<AssistantThreadListResponse>("/api/assistant-threads"),
  /** Approve Once: the control plane runs the bound command, then answers with how it ended. */
  approveAssistantConfirmation: (threadId: string, confirmationId: string) => req<AssistantOwnerConfirmationResponse>(
    `/api/assistant-threads/${encodeURIComponent(threadId)}/confirmations/${encodeURIComponent(confirmationId)}/approve`, { method: "POST" }),
  approveAssistantCampaign: (threadId: string, confirmationId: string, digest: string) => req<AssistantOwnerConfirmationResponse>(
    `/api/assistant-threads/${encodeURIComponent(threadId)}/confirmations/${encodeURIComponent(confirmationId)}/approve-campaign`,
    { method: "POST", body: JSON.stringify({ digest }) }),
  approveAssistantAutomation: (threadId: string, confirmationId: string, digest: string) => req<AssistantOwnerConfirmationResponse>(
    `/api/assistant-threads/${encodeURIComponent(threadId)}/confirmations/${encodeURIComponent(confirmationId)}/approve-automation`,
    { method: "POST", body: JSON.stringify({ digest }) }),
  reviseAssistantCampaignBudget: (threadId: string, confirmationId: string, digest: string, budget: OrchestratorCampaignBudgetDefault) =>
    req<AssistantOwnerConfirmationResponse>(
      `/api/assistant-threads/${encodeURIComponent(threadId)}/confirmations/${encodeURIComponent(confirmationId)}/campaign-budget`,
      { method: "PUT", body: JSON.stringify({ digest, budget }) }),
  denyAssistantConfirmation: (threadId: string, confirmationId: string) => req<AssistantOwnerConfirmationResponse>(
    `/api/assistant-threads/${encodeURIComponent(threadId)}/confirmations/${encodeURIComponent(confirmationId)}/deny`, { method: "POST" }),

  usage: (input: {
    days: number;
    granularity?: UsageAggregationGranularity;
    runnerId?: string;
    workspaceId?: string;
    agentId?: string;
    driver?: string;
  }) => {
    const query = new URLSearchParams({ days: String(input.days) });
    for (const [key, value] of Object.entries(input)) {
      if (key !== "days" && value) query.set(key, String(value));
    }
    return req<UsageAggregationResponse>(`/api/usage?${query.toString()}`);
  },

  remoteAccess: async () => {
    const view = await req<import("@wollipog/protocol").RemoteAccessView>("/api/remote-access");
    if (typeof view.phase !== "string" || typeof view.canConfigure !== "boolean") throw new ApiError("Remote access setup is not available on this server.", 404);
    return view;
  },
  setupRemoteAccess: (input: import("@wollipog/protocol").RemoteAccessSetup) =>
    req<import("@wollipog/protocol").RemoteAccessView>("/api/remote-access", { method: "POST", body: JSON.stringify(input) }),
  cancelRemoteAccess: () => req<import("@wollipog/protocol").RemoteAccessView>("/api/remote-access/cancel", { method: "POST" }),
  disableRemoteAccess: () => req<import("@wollipog/protocol").RemoteAccessView>("/api/remote-access", { method: "DELETE" }),

  serverName: async () => {
    const view = await req<import("@wollipog/protocol").ServerNameView>("/api/server-name");
    // A server that predates the setting answers with something else, so this is read as "not supported".
    if (typeof view?.canConfigure !== "boolean" || !(view.serverName === null || typeof view.serverName === "string")) {
      throw new ApiError("Server Name is not available on this server.", 404);
    }
    return view;
  },
  setServerName: (input: import("@wollipog/protocol").UpdateServerNameRequest) =>
    req<import("@wollipog/protocol").ServerNameView>("/api/server-name", { method: "PUT", body: JSON.stringify(input) }),

  dictation: () => req<DictationView>("/api/dictation"),

  /** Changes the settings named and leaves the rest as they are saved. */
  updateDictation: (change: Partial<DictationSettings>) =>
    req<DictationView>("/api/dictation", { method: "PATCH", body: JSON.stringify(change) }),

  dictationModels: () => req<DictationModelsView>("/api/dictation/models"),

  /** Saves an OpenRouter key. It is write-only: the answer says only which keys are saved. */
  saveDictationKey: (owner: DictationKeySource, apiKey: string) =>
    req<DictationView>(`/api/dictation/keys/${owner}`, { method: "PUT", body: JSON.stringify({ apiKey }) }),

  deleteDictationKey: (owner: DictationKeySource) =>
    req<DictationView>(`/api/dictation/keys/${owner}`, { method: "DELETE" }),

  dictationTranscribe: (wav: Uint8Array<ArrayBuffer>, signal: AbortSignal) =>
    req<DictationTranscription>("/api/dictation/transcriptions", {
      method: "POST", headers: { "content-type": "audio/wav" }, body: wav, signal,
    }),

  dictationCleanUp: (transcript: string, signal: AbortSignal) =>
    req<DictationCleanupResult>("/api/dictation/cleanups", { method: "POST", body: JSON.stringify({ transcript }), signal }),

  artifactUploadSettings: () => req<import("@wollipog/protocol").ArtifactUploadSettingsView>("/api/artifact-upload-settings"),

  updateArtifactUploadSettings: (input: import("@wollipog/protocol").ArtifactUploadSettingsView) =>
    req<import("@wollipog/protocol").ArtifactUploadSettingsView>("/api/artifact-upload-settings", {
      method: "PUT",
      body: JSON.stringify(input),
    }),

  agentQuestionSettings: () => req<import("@wollipog/protocol").AgentQuestionSettingsView>("/api/agent-question-settings"),

  updateAgentQuestionSettings: (input: import("@wollipog/protocol").AgentQuestionSettingsView) =>
    req<import("@wollipog/protocol").AgentQuestionSettingsView>("/api/agent-question-settings", {
      method: "PUT",
      body: JSON.stringify(input),
    }),

  promptSuggestionSettings: () => req<import("@wollipog/protocol").PromptSuggestionSettingsView>("/api/prompt-suggestion-settings"),

  updatePromptSuggestionSettings: (input: import("@wollipog/protocol").PromptSuggestionSettingsView) =>
    req<import("@wollipog/protocol").PromptSuggestionSettingsView>("/api/prompt-suggestion-settings", {
      method: "PUT",
      body: JSON.stringify(input),
    }),

  sessionNamingSettings: () => req<SessionNamingSettingsView>("/api/session-naming"),

  /** The authenticated identity probe; `appVersion` is the control plane's release. */
  instanceInfo: () => req<ControlPlaneInstanceInfo>("/api/instance"),

  updateSessionNamingSettings: (input: UpdateSessionNamingSettingsRequest) =>
    req<SessionNamingSettingsView>("/api/session-naming", {
      method: "PUT",
      body: JSON.stringify(input),
    }),

  agentHarnessDefaults: () => req<AgentHarnessDefaultsView>("/api/agent-harness-defaults"),

  updateAgentHarnessDefault: (input: UpdateAgentHarnessDefaultRequest) =>
    req<AgentHarnessDefaultsView>("/api/agent-harness-defaults", {
      method: "PUT",
      body: JSON.stringify(input),
    }),

  deleteAgentHarnessDefault: (input: DeleteAgentHarnessDefaultRequest) =>
    req<AgentHarnessDefaultsView>("/api/agent-harness-defaults", {
      method: "DELETE",
      body: JSON.stringify(input),
    }),

  orchestratorSettings: () => req<OrchestratorSettingsView>("/api/orchestrator-settings"),
  reviewSettings: (projectId: string | null = null) => req<import("@wollipog/protocol").ReviewSettingsView>(`/api/review-settings${projectId ? `?projectId=${encodeURIComponent(projectId)}` : ""}`),
  updateReviewSettings: (projectId: string | null, settings: import("@wollipog/protocol").ReviewSettings | null) =>
    req<import("@wollipog/protocol").ReviewSettingsView>(`/api/review-settings${projectId ? `?projectId=${encodeURIComponent(projectId)}` : ""}`,
      { method: "PUT", body: JSON.stringify({ settings }) }),
  videoReviewStatus: () => req<import("@wollipog/protocol").VideoReviewSettingsStatus>("/api/video-evidence/review-status"),
  fullControlLaunchPreflight: (input: import("@wollipog/protocol").FullControlLaunchRequest, signal?: AbortSignal) =>
    req<{ preflight: import("@wollipog/protocol").CampaignLaunchPreflight }>("/api/full-control-campaigns/preflight", {
      method: "POST", body: JSON.stringify(input), signal,
    }),
  fullControlEnablePreflight: (id: string, input: import("@wollipog/protocol").FullControlEnableRequest, signal?: AbortSignal) =>
    req<{ preflight: import("@wollipog/protocol").CampaignLaunchPreflight; expectedRevision: number }>(
      `/api/sessions/${encodeURIComponent(id)}/orchestrator-campaign/full-control/preflight`, { method: "POST", body: JSON.stringify(input), signal }),
  enableFullControl: (id: string, input: import("@wollipog/protocol").FullControlEnableRequest) =>
    req<SessionView>(`/api/sessions/${encodeURIComponent(id)}/orchestrator-campaign/full-control`, { method: "POST", body: JSON.stringify(input) }),
  createFullControlCampaign: (input: import("@wollipog/protocol").FullControlLaunchRequest) =>
    req<SessionView>("/api/full-control-campaigns", { method: "POST", body: JSON.stringify(input) }),

  updateOrchestratorSettings: (input: UpdateOrchestratorSettingsRequest) =>
    req<OrchestratorSettingsView>("/api/orchestrator-settings", {
      method: "PUT",
      body: JSON.stringify(input),
    }),

  configureSessionNamingHarness: (input: ConfigureSessionNamingHarnessRequest) =>
    req<SessionNamingSettingsView>("/api/session-naming/harness", {
      method: "PUT",
      body: JSON.stringify(input),
    }),

  configureSessionNamingCustomModel: (input: ConfigureSessionNamingCustomModelRequest) =>
    req<SessionNamingSettingsView>("/api/session-naming/custom-model", {
      method: "PUT",
      body: JSON.stringify(input),
    }),

  deleteSessionNamingCustomModelApiKey: () =>
    req<SessionNamingSettingsView>("/api/session-naming/custom-model/api-key", { method: "DELETE" }),

  replaceSessionNamingCustomModelApiKey: (input: ReplaceSessionNamingCustomModelApiKeyRequest) =>
    req<SessionNamingSettingsView>("/api/session-naming/custom-model/api-key", {
      method: "POST",
      body: JSON.stringify(input),
    }),

  testSessionNamingCustomModel: () =>
    req<SessionNamingConnectionTestResult>("/api/session-naming/custom-model/test", { method: "POST" }),

  /** The organization's Decision Model (#4101). Every member reads it; administrators change it. */
  decisionModelSettings: () => req<import("@wollipog/protocol").DecisionModelSettingsView>("/api/decision-model"),

  configureDecisionModel: (input: import("@wollipog/protocol").ConfigureDecisionModelRequest) =>
    req<import("@wollipog/protocol").DecisionModelSettingsView>("/api/decision-model", {
      method: "PUT",
      body: JSON.stringify(input),
    }),

  useAutomaticDecisionModel: () =>
    req<import("@wollipog/protocol").DecisionModelSettingsView>("/api/decision-model", { method: "DELETE" }),

  /** One fixed probe decision through the full runtime: its verdict, attempts and latency. */
  testDecisionModel: () =>
    req<import("@wollipog/protocol").DecisionModelTestResult>("/api/decision-model/test", { method: "POST" }),


  /** Refetches the model rate table ahead of its daily TTL so newly released models get priced. */
  refreshUsagePricing: () => req<{ pricing: UsagePricingStatus }>("/api/usage/pricing/refresh", { method: "POST" }),
  subscriptionUsage: () => req<SubscriptionUsageResponse>("/api/usage/subscriptions"),

  refreshSubscriptionUsage: (
    target?: { runnerId: string; providerAccountId: string } | { runnerId: string; sourceId: string },
    options?: { staleOnly?: boolean },
  ) => {
    const payload = target || options?.staleOnly !== undefined
      ? { ...(target ?? {}), ...(options?.staleOnly !== undefined ? { staleOnly: options.staleOnly } : {}) }
      : undefined;
    return req<SubscriptionUsageResponse>("/api/usage/subscriptions/refresh", {
      method: "POST",
      body: payload ? JSON.stringify(payload) : undefined,
    });
  },

  usageDailyBudget: () => req<{ dailyBudget: UsageDailyBudgetPolicy }>("/api/usage/daily-budget"),
  updateUsageDailyBudget: (perUserUsd: number | null) =>
    req<{ dailyBudget: UsageDailyBudgetPolicy }>("/api/usage/daily-budget", {
      method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ perUserUsd }),
    }),
  usageUsers: () => req<{ users: UserCostWindows[] }>("/api/usage/users"),
  updateUsageRetention: (body: Pick<UsageRetentionPolicy, "hourlyDays" | "dailyDays">) =>
    req<{ retention: UsageRetentionPolicy }>("/api/usage/retention", {
      method: "PUT",
      body: JSON.stringify(body),
    }),

  /** The organization's archived-history retention (#2777). `previewDays` adds what that threshold
   * would prune, for confirming a change before it is saved. */
  archivedHistoryRetention: (previewDays?: number) => req<ArchivedHistoryRetentionView>(
    `/api/archived-history-retention${previewDays === undefined ? "" : `?previewDays=${previewDays}`}`,
  ),

  updateArchivedHistoryRetention: (body: UpdateArchivedHistoryRetentionRequest) =>
    req<ArchivedHistoryRetentionView>("/api/archived-history-retention", {
      method: "PUT",
      body: JSON.stringify(body),
    }),

  createSession: (body: CreateSessionRequest) =>
    req<SessionView>("/api/sessions", { method: "POST", body: JSON.stringify(body) }),

  projects: () => req<ProjectsResponse>("/api/projects"),

  project: (id: string) =>
    req<ProjectResponse>(`/api/projects/${encodeURIComponent(id)}`),

  createProject: (body: CreateProjectRequest) =>
    req<ProjectResponse>("/api/projects", { method: "POST", body: JSON.stringify(body) }),

  updateProject: (id: string, body: UpdateProjectRequest) =>
    req<ProjectResponse>(`/api/projects/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    }),

  previewProjectAccessScope: (id: string, owner: ResourceOwner) =>
    req<{ preview: AccessScopeChangePreview }>(
      `/api/projects/${encodeURIComponent(id)}/access-scope?${accessScopeQuery(owner)}`,
    ),

  updateProjectAccessScope: (id: string, owner: ResourceOwner, confirmationToken: string) =>
    req<ProjectResponse & { preview: AccessScopeChangePreview }>(
      `/api/projects/${encodeURIComponent(id)}/access-scope`,
      { method: "PUT", body: JSON.stringify({ owner, confirmationToken }) },
    ),

  deleteProject: (id: string) =>
    req<DeleteProjectResponse>(`/api/projects/${encodeURIComponent(id)}`, { method: "DELETE" }),

  addProjectLocation: (projectId: string, body: AddProjectLocationRequest) =>
    req<ProjectResponse>(`/api/projects/${encodeURIComponent(projectId)}/locations`, {
      method: "POST",
      body: JSON.stringify(body),
    }),

  createProjectLocation: (projectId: string, body: CreateProjectLocationRequest) =>
    req<ProjectResponse>(`/api/projects/${encodeURIComponent(projectId)}/locations/new`, {
      method: "POST",
      body: JSON.stringify(body),
    }),

  previewWorkspaceAccessScope: (runnerId: string, workspaceId: string, owner: ResourceOwner) =>
    req<{ preview: AccessScopeChangePreview }>(
      `/api/runners/${encodeURIComponent(runnerId)}/workspaces/${encodeURIComponent(workspaceId)}` +
      `/access-scope?${accessScopeQuery(owner)}`,
    ),

  updateWorkspaceAccessScope: (
    runnerId: string,
    workspaceId: string,
    owner: ResourceOwner,
    confirmationToken: string,
  ) => req<{ workspace: WorkspaceInfo; preview: AccessScopeChangePreview }>(
    `/api/runners/${encodeURIComponent(runnerId)}/workspaces/${encodeURIComponent(workspaceId)}/access-scope`,
    { method: "PUT", body: JSON.stringify({ owner, confirmationToken }) },
  ),

  removeProjectLocation: (projectId: string, locationId: string) =>
    req<ProjectResponse>(
      `/api/projects/${encodeURIComponent(projectId)}/locations/${encodeURIComponent(locationId)}`,
      { method: "DELETE" },
    ),

  renameProjectLocation: (projectId: string, locationId: string, name: string) =>
    req<ProjectResponse>(
      `/api/projects/${encodeURIComponent(projectId)}/locations/${encodeURIComponent(locationId)}`,
      { method: "PATCH", body: JSON.stringify({ name } satisfies RenameProjectLocationRequest) },
    ),

  setDefaultProjectLocation: (projectId: string, locationId: string) =>
    req<ProjectResponse>(
      `/api/projects/${encodeURIComponent(projectId)}/locations/${encodeURIComponent(locationId)}/default`,
      { method: "POST" },
    ),

  projectLocationWorktreeSetup: (projectId: string, locationId: string) =>
    req<{ locationId: string; status: WorktreeSetupConfigStatus }>(
      `/api/projects/${encodeURIComponent(projectId)}/locations/${encodeURIComponent(locationId)}/worktree-setup`,
    ),

  generateProjectLocationWorktreeSetup: (projectId: string, locationId: string) =>
    req<{ locationId: string; status: WorktreeSetupConfigStatus; path: ".wollipog.json"; detected: string[] }>(
      `/api/projects/${encodeURIComponent(projectId)}/locations/${encodeURIComponent(locationId)}/worktree-setup`,
      { method: "POST" },
    ),

  dismissWorktreeSetupNotice: (projectId: string) =>
    req<{ dismissed: true }>(`/api/projects/${encodeURIComponent(projectId)}/worktree-setup-notice/dismiss`, {
      method: "PUT",
    }),

  archiveProjectSessions: (projectId: string) =>
    req<ArchiveProjectSessionsResponse>(`/api/projects/${encodeURIComponent(projectId)}/archive-sessions`, {
      method: "POST",
    }),

  automations: () => req<{ automations: AutomationSchedule[] }>("/api/automations"),

  automationProposalPreview: (occurrenceId: string, signal?: AbortSignal) =>
    req<AssistantAutomationCampaignDecisionsPreview | { error: string }>(
      `/api/automations/proposals/${encodeURIComponent(occurrenceId)}/campaign-preview`, { signal },
    ),

  automation: (id: string) =>
    req<{ automation: AutomationSchedule; executions: AutomationExecution[]; events: AutomationAuditEvent[];
      effectiveCampaign?: (AutomationDecisionPreview & { delegation: { decisions: AutomationDecisionPreview["decisionOwners"] } }) | { error: string } }>(
      `/api/automations/${encodeURIComponent(id)}`,
    ),

  createAutomation: (body: CreateAutomationRequest) =>
    req<AutomationSchedule>("/api/automations", { method: "POST", body: JSON.stringify(body) }),

  updateAutomation: (id: string, body: UpdateAutomationRequest) =>
    req<AutomationSchedule>(`/api/automations/${encodeURIComponent(id)}`, {
      method: "PUT",
      body: JSON.stringify(body),
    }),

  deleteAutomation: (id: string) =>
    req<{ deleted: true }>(`/api/automations/${encodeURIComponent(id)}`, { method: "DELETE" }),

  automationTriggers: (id: string) =>
    req<{ triggers: AutomationTriggerView[] }>(`/api/automations/${encodeURIComponent(id)}/triggers`),

  createAutomationTrigger: (id: string, body: CreateAutomationTriggerRequest) =>
    req<AutomationTriggerCredential>(`/api/automations/${encodeURIComponent(id)}/triggers`, {
      method: "POST",
      body: JSON.stringify(body),
    }),

  rotateAutomationTrigger: (automationId: string, triggerId: string) =>
    req<AutomationTriggerCredential>(
      `/api/automations/${encodeURIComponent(automationId)}/triggers/${encodeURIComponent(triggerId)}/rotate`,
      { method: "POST" },
    ),

  deleteAutomationTrigger: (automationId: string, triggerId: string) =>
    req<{ deleted: true }>(
      `/api/automations/${encodeURIComponent(automationId)}/triggers/${encodeURIComponent(triggerId)}`,
      { method: "DELETE" },
    ),

  outboundEventSubscriptions: () =>
    req<OutboundEventSubscriptionView[]>("/api/outbound-event-subscriptions"),

  createOutboundEventSubscription: (body: CreateOutboundEventSubscriptionRequest) =>
    req<OutboundEventSubscriptionCredential>("/api/outbound-event-subscriptions", {
      method: "POST",
      body: JSON.stringify(body),
    }),

  outboundEventDeliveries: (subscriptionId: string) =>
    req<OutboundEventDeliveryView[]>(
      `/api/outbound-event-subscriptions/${encodeURIComponent(subscriptionId)}/deliveries`,
    ),

  rotateOutboundEventSubscription: (subscriptionId: string) =>
    req<OutboundEventSubscriptionCredential>(
      `/api/outbound-event-subscriptions/${encodeURIComponent(subscriptionId)}/rotate`,
      { method: "POST" },
    ),

  resumeOutboundEventSubscription: (subscriptionId: string) =>
    req<OutboundEventSubscriptionView>(
      `/api/outbound-event-subscriptions/${encodeURIComponent(subscriptionId)}/resume`,
      { method: "POST" },
    ),

  deleteOutboundEventSubscription: (subscriptionId: string) =>
    req<{ revoked: true }>(
      `/api/outbound-event-subscriptions/${encodeURIComponent(subscriptionId)}`,
      { method: "DELETE" },
    ),

  /* Managed agent skills. List payloads are typed wrapped-or-bare and normalized by the
   * `*FromPayload` helpers in skills.ts, because the routes are versioned separately from this
   * dashboard. */
  listSkills: () => req<SkillListPayload>("/api/skills"),
  discoverMachineSkills: (runnerId: string) => req<import("./skills.js").MachineSkillDiscovery>(`/api/runners/${encodeURIComponent(runnerId)}/skill-snapshots`, { method: "POST" }),
  previewMachineSkill: (id: string, candidateId: string) => req<import("./skills.js").MachineSkillPreview>(`/api/skill-machine/${encodeURIComponent(id)}/preview`, { method: "POST", body: JSON.stringify({ candidateId }) }),
  preflightMachineSkillAdoption: (id: string, previewId: string) => req<import("./skills.js").MachineSkillAdoptionPreflight>(`/api/skill-machine/${encodeURIComponent(id)}/adoption-preflight`, { method: "POST", body: JSON.stringify({ previewId }) }),
  adoptMachineSkill: (id: string, body: { previewId: string; adoptionToken: string; acceptSharedImpact: boolean }) =>
    req<import("./skills.js").MachineSkillAdoptionResult>(`/api/skill-machine/${encodeURIComponent(id)}/adopt`, {
      method: "POST", body: JSON.stringify({ ...body, confirmation: "explicit" }),
    }),
  inspectMachineSkillRecovery: (runnerId: string) =>
    req<import("./skills.js").MachineSkillRecovery>(
      `/api/runners/${encodeURIComponent(runnerId)}/skill-adoption-recovery`, { method: "POST" },
    ),
  restoreMachineSkillRecovery: (runnerId: string, operationId: string) =>
    req<import("./skills.js").MachineSkillRecoveryResult>(
      `/api/runners/${encodeURIComponent(runnerId)}/skill-adoption-recovery/${encodeURIComponent(operationId)}/restore`,
      { method: "POST", body: JSON.stringify({ confirmation: "explicit" }) },
    ),
  importMachineSkill: (id: string, previewId: string, acceptUpdate: boolean, expectedDeploymentImpact?: string) => req<SkillDetailPayload>(`/api/skill-machine/${encodeURIComponent(id)}/import`, { method: "POST", body: JSON.stringify({ previewId, acceptUpdate, expectedDeploymentImpact }) }),
  discardMachineSkillDiscovery: (id: string) => req<void>(`/api/skill-machine/${encodeURIComponent(id)}`, { method: "DELETE" }),

  previewSkillDrift: (runnerId: string, copy: import("./skills.js").SkillDriftCopy) =>
    req<import("./skills.js").SkillDriftPreview>(`/api/runners/${encodeURIComponent(runnerId)}/skill-drift/preview`, {
      method: "POST", body: JSON.stringify(copy),
    }),
  importSkillDrift: (previewId: string, acceptUpdate: boolean, expectedDeploymentImpact?: string) =>
    req<import("./skills.js").SkillDriftResolution>(`/api/skill-drift/${encodeURIComponent(previewId)}/import`, {
      method: "POST", body: JSON.stringify({ acceptUpdate, expectedDeploymentImpact }),
    }),
  discardSkillDriftPreview: (previewId: string) => req<void>(`/api/skill-drift/${encodeURIComponent(previewId)}`, { method: "DELETE" }),
  restoreSkillDrift: (runnerId: string, copy: import("./skills.js").SkillDriftCopy, observedDigest: string | null) =>
    req<import("./skills.js").SkillDriftResolution>(`/api/runners/${encodeURIComponent(runnerId)}/skill-drift/restore`, {
      method: "POST", body: JSON.stringify({ ...copy, observedDigest, confirmation: "explicit" }),
    }),
  previewOrphanedSkillCopy: (runnerId: string, copy: import("./skills.js").OrphanedSkillCopyRef) =>
    req<import("./skills.js").OrphanedSkillCopyPreview>(`/api/runners/${encodeURIComponent(runnerId)}/orphaned-skill-copies/preview`, {
      method: "POST", body: JSON.stringify(copy),
    }),
  importOrphanedSkillCopy: (previewId: string, acceptUpdate: boolean, expectedDeploymentImpact?: string) =>
    req<import("./skills.js").OrphanedSkillCopyResolution>(`/api/orphaned-skill-copies/${encodeURIComponent(previewId)}/import`, {
      method: "POST", body: JSON.stringify({ acceptUpdate, expectedDeploymentImpact }),
    }),
  discardOrphanedSkillCopyPreview: (previewId: string) =>
    req<void>(`/api/orphaned-skill-copies/${encodeURIComponent(previewId)}`, { method: "DELETE" }),
  /** The observation is exactly what the machine reported and the user confirmed. */
  discardOrphanedSkillCopy: (runnerId: string, copy: import("./skills.js").OrphanedSkillCopyRef,
    observation: { observedDigest?: string | null; observedFingerprint?: string }) =>
    req<import("./skills.js").OrphanedSkillCopyResolution>(`/api/runners/${encodeURIComponent(runnerId)}/orphaned-skill-copies/discard`, {
      method: "POST", body: JSON.stringify({ ...copy, ...observation, confirmation: "explicit" }),
    }),

  previewGitSkills: (source: import("./skills.js").SkillGitSource) =>
    req<import("./skills.js").SkillGitPreview>("/api/skill-git/preview", { method: "POST", body: JSON.stringify(source) }),
  discardGitSkillPreview: (id: string) => req<void>(`/api/skill-git/preview/${encodeURIComponent(id)}`, { method: "DELETE" }),
  importGitSkill: (body: { previewId: string; path: string; acceptUpdate: boolean; expectedDeploymentImpact?: string }) =>
    req<SkillDetailPayload>("/api/skill-git/import", { method: "POST", body: JSON.stringify(body) }),
  setSkillGitAutoUpdate: (id: string, enabled: boolean) =>
    req<SkillDetailPayload>(`/api/skills/${encodeURIComponent(id)}/git-auto-update`, { method: "PUT", body: JSON.stringify({ enabled }) }),
  setSkillRecommendationDismissed: (id: string, dismissed: boolean) =>
    req<SkillDetailPayload>(`/api/skills/${encodeURIComponent(id)}/recommendation`, { method: "PUT", body: JSON.stringify({ dismissed }) }),
  getBuiltInSkillVersion: (id: string) =>
    req<import("./skills.js").SkillBuiltInReview>(`/api/skills/${encodeURIComponent(id)}/built-in-version`),
  acceptBuiltInSkillVersion: (id: string, body: { digest: string; expectedLatestVersionId: string | null; expectedDeploymentImpact?: string }) =>
    req<SkillDetailPayload>(`/api/skills/${encodeURIComponent(id)}/built-in-version`, {
      method: "POST", body: JSON.stringify({ ...body, accepted: true }),
    }),

  createSkill: (body: { name: string; description?: string; groupId?: string; files: SkillFile[]; note?: string }) =>
    req<SkillDetailPayload>("/api/skills", { method: "POST", body: JSON.stringify(body) }),

  getSkill: (id: string) => req<SkillDetailPayload>(`/api/skills/${encodeURIComponent(id)}`),
  previewMachineSkillVersion: (id: string, runnerId: string, versionId: string | null) => req<import("./skills.js").MachineSkillVersionPreview>(`/api/skills/${encodeURIComponent(id)}/machines/${encodeURIComponent(runnerId)}/version${versionId ? `?versionId=${encodeURIComponent(versionId)}` : ""}`),
  getMachineSkillVersionPolicy: (id: string, runnerId: string) => req<import("./skills.js").MachineSkillVersionPolicy>(`/api/skills/${encodeURIComponent(id)}/machines/${encodeURIComponent(runnerId)}/version-policy`),
  setMachineSkillVersion: (id: string, runnerId: string, body: { versionId: string | null; expectedRevision: string | null; expectedLatestVersionId: string }) => req<unknown>(`/api/skills/${encodeURIComponent(id)}/machines/${encodeURIComponent(runnerId)}/version`, { method: "PUT", body: JSON.stringify(body) }),

  listSkillVersions: (id: string, before?: string) => req<{ versions: import("./skills.js").SkillVersionSummary[]; nextCursor: string | null }>(`/api/skills/${encodeURIComponent(id)}/versions${before ? `?before=${encodeURIComponent(before)}` : ""}`),
  previewSkillVersion: (id: string, versionId: string) => req<import("./skills.js").SkillVersionPreview>(`/api/skills/${encodeURIComponent(id)}/versions/${encodeURIComponent(versionId)}`),
  restoreSkillVersion: (id: string, versionId: string, expectedLatestVersionId: string, expectedDeploymentImpact?: string) => req<unknown>(`/api/skills/${encodeURIComponent(id)}/restore`, { method: "POST", body: JSON.stringify({ versionId, expectedLatestVersionId, expectedDeploymentImpact }) }),

  updateSkill: (id: string, body: { description?: string; groupId?: string | null }) =>
    req<SkillDetailPayload>(`/api/skills/${encodeURIComponent(id)}`, {
      method: "PUT",
      body: JSON.stringify(body),
    }),

  deleteSkill: (id: string) => req<void>(`/api/skills/${encodeURIComponent(id)}`, { method: "DELETE" }),

  createSkillVersion: (id: string, body: { files: SkillFile[]; note?: string }) =>
    req<SkillDetailPayload>(`/api/skills/${encodeURIComponent(id)}/versions`, {
      method: "POST",
      body: JSON.stringify(body),
    }),

  listSkillGroups: () => req<SkillGroupListPayload>("/api/skill-groups"),

  createSkillGroup: (body: { name: string }) =>
    req<{ group: SkillGroupView }>("/api/skill-groups", { method: "POST", body: JSON.stringify(body) }),

  convertSkillGroup: (id: string) => req<{ group: SkillGroupView }>(`/api/skill-groups/${encodeURIComponent(id)}/convert`, { method: "POST", body: JSON.stringify({ accepted: true }) }),
  listSkillGroupAssignments: (id: string) => req<{ assignments: SkillGroupAssignmentView[] }>(`/api/skill-groups/${encodeURIComponent(id)}/assignments`),
  createSkillGroupAssignment: (id: string, body: { scopeKind: "instance" | "runner"; runnerId?: string; agentSelector: SkillAgentSelector; invocation: SkillInvocationPolicy }) =>
    req<{ assignment: SkillGroupAssignmentView }>(`/api/skill-groups/${encodeURIComponent(id)}/assignments`, { method: "POST", body: JSON.stringify(body) }),
  updateSkillGroupAssignment: (id: string, assignmentId: string, body: { enabled?: boolean; invocation?: SkillInvocationPolicy }) =>
    req<{ assignment: SkillGroupAssignmentView }>(`/api/skill-groups/${encodeURIComponent(id)}/assignments/${encodeURIComponent(assignmentId)}`, { method: "PATCH", body: JSON.stringify(body) }),
  deleteSkillGroupAssignment: (id: string, assignmentId: string) =>
    req<void>(`/api/skill-groups/${encodeURIComponent(id)}/assignments/${encodeURIComponent(assignmentId)}`, { method: "DELETE" }),

  deleteSkillGroup: (id: string) =>
    req<void>(`/api/skill-groups/${encodeURIComponent(id)}`, { method: "DELETE" }),

  listSkillAssignments: (skillId?: string) =>
    req<SkillAssignmentListPayload>(`/api/skill-assignments${
      skillId ? `?${new URLSearchParams({ skillId }).toString()}` : ""
    }`),

  createSkillAssignment: (body: {
    skillId: string;
    scopeKind: "instance" | "runner";
    runnerId?: string;
    agentSelector: SkillAgentSelector;
    invocation?: SkillInvocationPolicy;
  }) => req<SkillAssignmentPayload>("/api/skill-assignments", {
    method: "POST",
    body: JSON.stringify(body),
  }),

  /** `agentSelector` needs a control plane that applies it (#1972); an older one ignores it, so the
   * caller checks the returned assignment. */
  updateSkillAssignment: (id: string, body: { enabled?: boolean; invocation?: SkillInvocationPolicy; agentSelector?: SkillAgentSelector }) =>
    req<SkillAssignmentPayload>(`/api/skill-assignments/${encodeURIComponent(id)}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    }),

  deleteSkillAssignment: (id: string) =>
    req<void>(`/api/skill-assignments/${encodeURIComponent(id)}`, { method: "DELETE" }),

  runnerSkills: (runnerId: string) =>
    req<RunnerSkillsResponse>(`/api/runners/${encodeURIComponent(runnerId)}/skills`),

  syncRunnerSkills: (runnerId: string) =>
    req<ReportedSkillsState | { state?: ReportedSkillsState | null }>(
      `/api/runners/${encodeURIComponent(runnerId)}/skills/sync`,
      { method: "POST" },
    ).then((payload): ReportedSkillsState =>
      payload && typeof payload === "object" && "state" in payload
        ? ((payload as { state?: ReportedSkillsState | null }).state ?? {})
        : ((payload as ReportedSkillsState | null) ?? {}),
    ),

  getSessionPromptHistory: (id: string, before: number | undefined, eventEpoch: number, signal?: AbortSignal) => {
    const query = new URLSearchParams({ eventEpoch: String(eventEpoch), limit: "100" });
    if (before !== undefined) query.set("before", String(before));
    return req<import("@wollipog/protocol").SessionPromptHistoryPage>(
      `/api/sessions/${encodeURIComponent(id)}/prompt-history?${query}`, { signal },
    );
  },

  /** The transcript minimap's data (#8): every typed prompt, then one turn's reply on demand. */
  getSessionPromptOutline: (id: string, eventEpoch: number, signal?: AbortSignal) =>
    req<import("@wollipog/protocol").SessionPromptOutline>(
      `/api/sessions/${encodeURIComponent(id)}/prompt-outline?eventEpoch=${eventEpoch}`, { signal }),
  getSessionPromptReply: (id: string, seq: number, eventEpoch: number, signal?: AbortSignal) =>
    req<import("@wollipog/protocol").SessionPromptReply>(
      `/api/sessions/${encodeURIComponent(id)}/prompt-outline/${seq}?eventEpoch=${eventEpoch}`, { signal }),
  /** The bounded reading window that starts at one prompt, wherever it is in the history. */
  getSessionTurnPage: (id: string, seq: number, eventEpoch: number, limit = 200) => {
    const query = new URLSearchParams({ opening: "turn", turn: String(seq), eventEpoch: String(eventEpoch), limit: String(limit) });
    return req<SessionEventsResponse>(`/api/sessions/${encodeURIComponent(id)}/events?${query}`);
  },

  sideChat: (id: string) =>
    req<SideChatResponse>(`/api/sessions/${encodeURIComponent(id)}/side-chat`),

  /** `replaceEnded` unlinks a terminal child and starts a fresh one; the ended child is retained. */
  createSideChat: (id: string, replaceEnded = false) =>
    req<SideChatView>(`/api/sessions/${encodeURIComponent(id)}/side-chat`, {
      method: "POST",
      body: JSON.stringify({ replaceEnded } satisfies CreateSideChatRequest),
    }),

  getSessionEventPage: (id: string, after: number, eventEpoch: number, limit = 200) => {
    const query = new URLSearchParams({
      after: String(after),
      limit: String(limit),
      eventEpoch: String(eventEpoch),
    });
    return req<SessionEventsResponse>(`/api/sessions/${encodeURIComponent(id)}/events?${query}`);
  },

  /** The bounded opening window and its older pages. `before` omitted reads the cached tail, so
   * first paint costs one request no matter how long the session already is. */
  getSessionEventTailPage: (
    id: string,
    before: number | undefined,
    eventEpoch: number,
    limit = 200,
    alignToTurn = false,
  ) => {
    const query = new URLSearchParams({
      direction: "backward",
      limit: String(limit),
      eventEpoch: String(eventEpoch),
    });
    if (before !== undefined) query.set("before", String(before));
    // Opening-window reads and bounded automatic opening fill align; ordinary reader-driven pages
    // omit the flag so their count cursors remain exact and disjoint.
    if (alignToTurn) query.set("align", "turn");
    return req<SessionEventsResponse>(`/api/sessions/${encodeURIComponent(id)}/events?${query}`);
  },

  getSessionTurnStartPage: (id: string, eventEpoch: number, limit = 200) => {
    const query = new URLSearchParams({ opening: "current-turn", eventEpoch: String(eventEpoch), limit: String(limit) });
    return req<SessionEventsResponse>(`/api/sessions/${encodeURIComponent(id)}/events?${query}`);
  },

  getSessionHistoryPreview: (id: string, cursor: {
    eventEpoch: number; logEpoch: number; throughSeq: number; turnStartSeq: number;
    afterSeq?: number; beforeSeq?: number; handoffSeq?: number;
    handoffFirstSeq?: number; handoffLastSeq?: number; handoffAfter?: number;
  }) => {
    const query = new URLSearchParams({ limit: "200" });
    for (const [key, value] of Object.entries(cursor)) if (value !== undefined) query.set(key, String(value));
    return req<{ preview?: import("@wollipog/protocol").SessionHistoryPreview | null; handoff?: import("@wollipog/protocol").SessionHistoryHandoff | null }>(
      `/api/sessions/${encodeURIComponent(id)}/history-preview?${query}`);
  },

  getRetainedAttachmentEventPage: (id: string, after: number, eventEpoch: number, limit = 200, signal?: AbortSignal) => {
    const query = new URLSearchParams({ after: String(after), limit: String(limit), eventEpoch: String(eventEpoch) });
    return req<{ events: SessionEvent[]; eventEpoch: number; nextAfter: number; hasMore: boolean }>(
      `/api/sessions/${encodeURIComponent(id)}/retained-attachment-events?${query}`,
      { signal },
    );
  },

  transcriptExport: (id: string, format: "json" | "markdown") => transcriptExport(transport, id, format),

  transcriptShares: (id: string) =>
    req<{ shares: TranscriptShareView[] }>(`/api/sessions/${encodeURIComponent(id)}/transcript-shares`),

  createTranscriptShare: (id: string, body: CreateTranscriptShareRequest) =>
    req<CreateTranscriptShareResult>(`/api/sessions/${encodeURIComponent(id)}/transcript-shares`, {
      method: "POST",
      body: JSON.stringify(body),
    }),

  revokeTranscriptShare: (id: string, shareId: string) =>
    req<{ share: TranscriptShareView }>(
      `/api/sessions/${encodeURIComponent(id)}/transcript-shares/${encodeURIComponent(shareId)}`,
      { method: "DELETE" },
    ),

  // `config` is applied atomically before the turn on the control plane — pass the composer's
  // currently-selected model/effort/approval so a change made just before Send can't be lost to an
  // in-flight setConfig round trip.
  preparePromptImages: (id: string, images: PromptImageInput[]) =>
    Promise.all(images.map((image) => uploadPromptImage(transport, id, image))),
  prompt: async (id: string, text: string, images: PromptImageInput[] = [], config?: SessionConfig, slashCommand?: string,
    reviewedResultRevision?: string) => {
    const references = await Promise.all(images.map((image) => uploadPromptImage(transport, id, image)));
    return req<SessionView>(`/api/sessions/${id}/prompt`, {
      method: "POST",
      body: JSON.stringify({ text, images: references, config, slashCommand, reviewedResultRevision }),
    });
  },
  invokeSessionCommand: (id: string, request: InvokeSessionCommandRequest) =>
    req<SessionCommandInvocationView>(`/api/sessions/${encodeURIComponent(id)}/command-invocations`, {
      method: "POST",
      body: JSON.stringify(request),
    }),
  steer: async (id: string, request: SteerRequest) => {
    const references = request.images
      ? await Promise.all(request.images.map((image) => uploadPromptImage(transport, id, image)))
      : undefined;
    return req<SteeringAttemptView>(`/api/sessions/${encodeURIComponent(id)}/steer`, {
      method: "POST",
      body: JSON.stringify({
        ...request,
        ...(references ? { images: references } : {}),
      }),
    });
  },
  resolveSteeringAttempt: (
    id: string,
    submissionId: string,
    action: "queue_again" | "dismiss",
  ) => req<SteeringAttemptView>(
    `/api/sessions/${encodeURIComponent(id)}/steering/${encodeURIComponent(submissionId)}/resolve`,
    { method: "POST", body: JSON.stringify({ action }) },
  ),
  renameSession: (id: string, title: string) =>
    req<SessionView>(`/api/sessions/${id}/title`, {
      method: "POST",
      body: JSON.stringify({ title }),
    }),

  retitleSession: (id: string) =>
    req<{ title: string }>(`/api/sessions/${id}/retitle`, { method: "POST" }),

  stop: (id: string) => req<SessionView>(`/api/sessions/${id}/stop`, { method: "POST" }),

  cancelTurn: (id: string) =>
    req<SessionView>(`/api/sessions/${encodeURIComponent(id)}/cancel`, { method: "POST" }),

  // Cancel one not-yet-started queued prompt. Fire-and-forget: the runner echoes the updated queue
  // back over the live socket (session_upsert), so there's nothing to read here.
  cancelQueuedPrompt: (id: string, promptId: string) =>
    req<void>(`/api/sessions/${id}/cancel-queued`, { method: "POST", body: JSON.stringify({ promptId }) }),

  readQueuedPrompt: (id: string, promptId: string) =>
    req<{ prompt: QueuedPromptDraft }>(
      `/api/sessions/${encodeURIComponent(id)}/queued/${encodeURIComponent(promptId)}/edit`,
    ),

  editQueuedPrompt: (
    id: string,
    promptId: string,
    input: { submissionId: string; expectedRevision: string; text: string; images: PromptImageInput[] },
  ) => req<{ prompt: QueuedPromptDraft }>(
    `/api/sessions/${encodeURIComponent(id)}/queued/${encodeURIComponent(promptId)}/edit`,
    { method: "POST", body: JSON.stringify(input) },
  ),

  resolvePendingPrompt: (id: string, commandId: string, action: "cancel" | "dismiss" | "retry") =>
    req<SessionView>(
      `/api/sessions/${encodeURIComponent(id)}/pending-prompts/${encodeURIComponent(commandId)}/resolve`,
      { method: "POST", body: JSON.stringify({ action }) },
    ),

  /** `waitForProviderHome` (#3240): wait for a busy provider account instead of failing. */
  restart: (id: string, options?: {
    waitForProviderHome?: boolean;
    /** Restart only the run this was chosen for (`campaignAllocation.generation`); refused once another restart replaced it. */
    expectedCampaignGeneration?: string;
  }) =>
    req<SessionView>(`/api/sessions/${id}/restart`, {
      method: "POST",
      ...(options?.waitForProviderHome || options?.expectedCampaignGeneration ? { body: JSON.stringify({
        ...(options.waitForProviderHome ? { waitForProviderHome: true } : {}),
        ...(options.expectedCampaignGeneration ? { expectedCampaignGeneration: options.expectedCampaignGeneration } : {}),
      }) } : {}),
    }),
  sessionRolePreview: (id: string, role: import("@wollipog/protocol").SessionRole) =>
    req<import("@wollipog/protocol").SessionRoleConversionPreview>(`/api/sessions/${encodeURIComponent(id)}/role?role=${role}`),
  changeSessionRole: (id: string, role: import("@wollipog/protocol").SessionRole,
    expectedRole: import("@wollipog/protocol").SessionRole, orchestrator?: import("@wollipog/protocol").OrchestratorCampaignOverrides) =>
    req<SessionView>(`/api/sessions/${encodeURIComponent(id)}/role`, {
      method: "POST", body: JSON.stringify({ role, expectedRole, ...(orchestrator ? { orchestrator } : {}) }),
    }),
  sessionProviderAccounts: (id: string) =>
    req<SessionProviderAccountOptionsResponse>(
      `/api/sessions/${encodeURIComponent(id)}/provider-accounts`,
    ),
  switchSessionProviderAccount: (id: string, providerAccountId: string) =>
    req<SwitchSessionProviderAccountResponse>(
      `/api/sessions/${encodeURIComponent(id)}/provider-account`,
      { method: "POST", body: JSON.stringify({ providerAccountId }) },
    ),
  /** Fresh provider-reported identity for one open Authentication Required card. The response
   * carries personal data: callers keep it in component memory only and never persist it. */
  authenticationCurrentIdentity: (id: string, requestId: string) =>
    req<ProviderAuthenticationCurrentIdentityResponse>(
      `/api/sessions/${encodeURIComponent(id)}/authentication/current-identity`,
      { method: "POST", body: JSON.stringify({ requestId }), cache: "no-store" },
    ),
  authenticationAccounts: (id: string) =>
    req<ProviderAuthenticationAccountOptionsResponse>(
      `/api/sessions/${encodeURIComponent(id)}/authentication/accounts`,
    ),
  selectAuthenticationAccount: (
    id: string,
    input: { requestId: string; providerAccountId: string; expectedProviderAccountId: string | null },
  ) =>
    req<SelectProviderAuthenticationAccountResponse>(
      `/api/sessions/${encodeURIComponent(id)}/authentication/account`,
      { method: "POST", body: JSON.stringify(input) },
    ),
  unarchiveAndRestart: (id: string) =>
    req<SessionView>(`/api/sessions/${id}/unarchive-and-restart`, { method: "POST" }),

  /** Progress-aware create. A current control plane acknowledges with an `in_progress` operation
   * that repeating the exact coordinates joins; an older one ignores `progress` and answers with
   * the complete synchronous result. */
  createSessionWorktreeWithProgress: (id: string, input: { branch: string; baseRef?: string }) =>
    req<{ session?: SessionView; worktree?: SessionWorktreeView; operation?: SessionWorktreeCreateOperationView }>(
      `/api/sessions/${encodeURIComponent(id)}/worktrees`,
      { method: "POST", body: JSON.stringify({ ...input, progress: true }) },
    ),

  sessionWorktreeOperations: (id: string) =>
    req<{ operations: SessionWorktreeCreateOperationSummary[] }>(
      `/api/sessions/${encodeURIComponent(id)}/worktrees/operations`,
    ),

  selectSessionWorktree: (id: string, path: string) =>
    req<{ session: SessionView; worktree?: SessionWorktreeView }>(
      `/api/sessions/${encodeURIComponent(id)}/worktrees/select`,
      { method: "POST", body: JSON.stringify({ path }) },
    ),

  recoverWorktreeBranch: (id: string, recoveryId: string, method: "switch_back" | "own_worktree") =>
    req<{ session: SessionView }>(`/api/sessions/${encodeURIComponent(id)}/worktrees/recover-branch`, {
      method: "POST",
      body: JSON.stringify({ recoveryId, method }),
    }),

  retryWorktreeSetup: (id: string, path: string) =>
    req<{ session: SessionView }>(`/api/sessions/${encodeURIComponent(id)}/worktrees/retry-setup`, {
      method: "POST",
      body: JSON.stringify({ path }),
    }),

  generateWorktreeSetup: (id: string) =>
    req<{ session: SessionView; generatedSetup: { path: ".wollipog.json"; detected: string[] } }>(
      `/api/sessions/${encodeURIComponent(id)}/worktrees/generate-setup`,
      { method: "POST" },
    ),

  approve: (id: string, body: ApproveRequest) =>
    req<ApprovalResponse>(`/api/sessions/${id}/approve`, {
      method: "POST",
      body: JSON.stringify(body),
    }),

  governanceAudit: (id: string, limit = 50, before?: string) =>
    req<{ entries: GovernanceAuditEntry[]; nextBefore?: string; hasMore: boolean }>(
      `/api/sessions/${encodeURIComponent(id)}/governance-audit?limit=${limit}` +
        (before ? `&before=${encodeURIComponent(before)}` : ""),
    ),

  approvalQueue: () => req<{ items: ApprovalQueueItem[] }>("/api/governance/approval-queue"),
  governancePolicies: () => req<{ policies: GovernancePolicy[] }>("/api/governance/policies"),
  putGovernancePolicy: (policy: Omit<GovernancePolicy, "createdAt" | "updatedAt">) =>
    req<GovernancePolicy>(`/api/governance/policies/${encodeURIComponent(policy.policyId)}`, {
      method: "PUT", body: JSON.stringify(policy),
    }),

  reviewFindings: (sessionId: string) =>
    req<ReviewFindingsResponse>(`/api/sessions/${encodeURIComponent(sessionId)}/review-findings`),

  createReviewFinding: (sessionId: string, body: CreateReviewFindingRequest) =>
    req<ReviewFindingsResponse>(`/api/sessions/${encodeURIComponent(sessionId)}/review-findings`, {
      method: "POST",
      body: JSON.stringify(body),
    }),

  updateReviewFinding: (sessionId: string, findingId: string, body: UpdateReviewFindingRequest) =>
    req<ReviewFindingsResponse>(
      `/api/sessions/${encodeURIComponent(sessionId)}/review-findings/${encodeURIComponent(findingId)}`,
      { method: "PATCH", body: JSON.stringify(body) },
    ),

  /** The cross-model reviews this session requested (#3369), newest first. */
  reviewSessions: (sessionId: string, page: { limit?: number; afterReviewSessionId?: string } = {}) => {
    const query = new URLSearchParams({ limit: String(page.limit ?? 25) });
    if (page.afterReviewSessionId) query.set("afterReviewSessionId", page.afterReviewSessionId);
    return req<ReviewSessionsPage>(`/api/sessions/${encodeURIComponent(sessionId)}/review-sessions?${query}`);
  },

  bundleReviewFindings: (sessionId: string, body: BundleReviewFindingsRequest) =>
    req<ReviewFindingsResponse>(`/api/sessions/${encodeURIComponent(sessionId)}/review-findings/bundle`, {
      method: "POST",
      body: JSON.stringify(body),
    }),

  rejectApprovalQueue: (body: ApprovalQueueRejectRequest) =>
    req<{ results: ApprovalQueueRejectResult[] }>("/api/governance/approval-queue/reject", {
      method: "POST",
      body: JSON.stringify(body),
    }),

  answerQuestion: (id: string, body: { requestId: string; occurrenceId?: string; answers: Record<string, string | string[]>; action?: "submit" | "dismiss" }) =>
    req<ApprovalResponse>(`/api/sessions/${id}/answer`, {
      method: "POST",
      body: JSON.stringify({ ...body, action: body.action ?? "submit" }),
    }),

  rewind: (id: string, turn: number) =>
    req<{ ok: boolean }>(`/api/sessions/${id}/rewind`, {
      method: "POST",
      body: JSON.stringify({ turn }),
    }),

  fork: (id: string, turn: number) =>
    req<SessionView>(`/api/sessions/${id}/fork`, {
      method: "POST",
      body: JSON.stringify({ turn }),
    }),

  handoff: (id: string, turn: number, agentId: string, config: SessionConfig) =>
    req<SessionView & { handoffDraft: import("@wollipog/protocol").ConversationHandoffDraft }>(`/api/sessions/${id}/fork`, {
      method: "POST", body: JSON.stringify({ turn, handoff: { agentId, config } }),
    }),

  /** Recover a quarantined provider conversation. `agent` is supplied only when the session's
   * recorded recovery mode is a fresh-thread handoff; otherwise the provider forks natively.
   * A retained prompt comes back as text for the composer — it is never submitted. */
  recoverQuarantinedConversation: (
    id: string,
    turn: number,
    handoff?: { agentId: string; config: SessionConfig },
  ) =>
    req<SessionView & {
      handoffDraft?: import("@wollipog/protocol").ConversationHandoffDraft;
      retainedPrompt?: { text: string; images: import("@wollipog/protocol").PromptImageInput[] };
    }>(`/api/sessions/${id}/fork`, {
      method: "POST",
      body: JSON.stringify({ turn, recovery: true, ...(handoff ? { handoff } : {}) }),
    }),

  search: (q: string) =>
    req<{ results: Array<{
      sessionId: string;
      seq: number;
      snippet: string;
      title: string;
    } & Pick<SessionView, "workspaceName" | "projectName" | "archived" | "status" | "agentId" | "agentName" | "driver">> }>(
      `/api/search?q=${encodeURIComponent(q)}`,
    ),

  setColumn: (id: string, column: BoardColumn) =>
    req<SessionView>(`/api/sessions/${id}/column`, {
      method: "POST",
      body: JSON.stringify({ column }),
    }),

  /** The non-archived session list the live snapshot carries, asked for again when a group's
   * sessions never arrived (#2803). */
  listSessions: () => req<{ sessions: SessionView[] }>("/api/sessions"),

  /** Full session list including archived — the live snapshot only carries non-archived
   * sessions, while archived sessions remain reachable through search and direct links. */
  listAllSessions: () => req<{ sessions: SessionView[] }>("/api/sessions?archived=true"),

  archiveSessionPage: (input: {
    cursor?: string;
    project?: string;
    location?: string;
    agent?: string;
    archive: "archived" | "unarchived" | "all";
    lifecycle: SessionView["status"] | "all";
    q?: string;
    sort?: ArchiveSessionSort;
    type?: ArchiveSessionTypeFilter;
    scope?: ArchiveSessionSearchScope;
  }) => {
    const query = new URLSearchParams();
    if (input.cursor !== undefined) query.set("cursor", input.cursor);
    if (input.project !== undefined) query.set("project", input.project);
    if (input.location !== undefined) query.set("location", input.location);
    if (input.agent !== undefined) query.set("agent", input.agent);
    query.set("archive", input.archive);
    if (input.lifecycle !== "all") query.set("lifecycle", input.lifecycle);
    if (input.q !== undefined) query.set("q", input.q);
    if (input.sort !== undefined) query.set("sort", input.sort);
    if (input.type !== undefined && input.type !== "all") query.set("type", input.type);
    if (input.scope !== undefined && input.scope !== "all") query.set("scope", input.scope);
    return req<{
      sessions: SessionView[];
      snippets: Record<string, string>;
      metadata: Record<string, ArchiveSessionMetadata>;
      matchSources?: Record<string, ArchiveSessionMatchSource[]>;
      exactIdMatch?: ArchiveExactIdMatch | null;
      nextCursor: string | null;
      hasMore: boolean;
      totalCount: number;
      facets: ArchiveSessionFacets;
    }>(`/api/sessions/archive-page?${query.toString()}`);
  },

  /** Exact authorized lookup used by direct links, including archived sessions omitted from the
   * live dashboard snapshot. */
  session: (id: string) => req<{ session: SessionView }>(sessionLookupPath(id)),
  /** Authenticated Human-only revocation; this does not admit a launch or mint Full authority. */
  revokeCampaignControl: (id: string, expectedRevision: number) =>
    req<SessionView>(`/api/sessions/${encodeURIComponent(id)}/orchestrator-campaign/control`, {
      method: "POST",
      body: JSON.stringify({ proposal: { mode: "custom" }, expectedRevision }),
    }),
  /** The campaign owner's release of one ended worker's held slot (#4331). Person-only: the server
   * refuses every agent credential. */
  releaseCampaignSlot: (campaignId: string, request: import("@wollipog/protocol").ReleaseCampaignSlotRequest) =>
    req<import("@wollipog/protocol").CampaignSlotRelease>(
      `/api/sessions/${encodeURIComponent(campaignId)}/orchestrator-campaign/slots/release`,
      { method: "POST", body: JSON.stringify(request) }),
  /** The campaign owner's change to the Orchestrator's own allocation, running or stopped.
   * Person-only, and refused once the state it was chosen from has moved. */
  setCampaignRootAllocation: (campaignId: string, request: import("@wollipog/protocol").SetCampaignRootAllocationRequest) =>
    req<SessionView & { allocationDelivery?: "pending" }>(
      `/api/sessions/${encodeURIComponent(campaignId)}/orchestrator-campaign/root-allocation`,
      { method: "POST", body: JSON.stringify(request) }),
  /** The campaign owner's increase of the campaign's own limits, with the Orchestrator's allocation
   * within them. Person-only, all or nothing, and refused once the state it was chosen from has moved. */
  increaseCampaignBudget: (campaignId: string, request: import("@wollipog/protocol").IncreaseCampaignBudgetRequest) =>
    req<SessionView & { allocationDelivery?: "pending" }>(
      `/api/sessions/${encodeURIComponent(campaignId)}/orchestrator-campaign/budget-increase`,
      { method: "POST", body: JSON.stringify(request) }),
  /** Only the campaign owner can revoke an SSH approval from Campaign Status. */
  revokeAdministration: (id: string, occurrenceId: string) =>
    req<void>(
      `/api/sessions/${encodeURIComponent(id)}/workflow-decisions/${encodeURIComponent(occurrenceId)}/revoke-administration`,
      { method: "POST", body: "{}" }),
  returnOwnerResource: (id: string, occurrenceId: string) =>
    req<import("@wollipog/protocol").WorkflowDecisionView>(
      `/api/sessions/${encodeURIComponent(id)}/workflow-decisions/${encodeURIComponent(occurrenceId)}/return-to-orchestrator`,
      { method: "POST", body: "{}" }),
  /** Authenticated Human-only change to a Full Control campaign's follow-up approval limit (#2940).
   * `null` clears it. Compare-and-set on the campaign's policy revision. */
  setCampaignFollowUpLimit: (id: string, acceptedFollowUps: number | null, expectedRevision: number) =>
    req<SessionView>(`/api/sessions/${encodeURIComponent(id)}/orchestrator-campaign/follow-up-limit`, {
      method: "POST",
      body: JSON.stringify({ acceptedFollowUps, expectedRevision }),
    }),
  setCampaignPause: (id: string, input: { action: "pause" | "resume"; resumeAt?: number | null }) =>
    req<SessionView>(`/api/sessions/${encodeURIComponent(id)}/orchestrator-campaign/pause`, {
      method: "POST", body: JSON.stringify(input),
    }),
  /** Campaign Status's Delete Merged Branches (#4146): Wollipog performs the campaign's approved
   * merged-branch deletions it still can, through the existing forge action. It approves nothing. */
  deleteCampaignMergedBranches: (id: string) =>
    req<{ performed: number; refused: number }>(
      `/api/sessions/${encodeURIComponent(id)}/orchestrator-campaign/cleanup/delete-merged-branches`,
      { method: "POST", body: "{}" },
    ),
  inspectCampaignWorktreeRetirement: (id: string, childSessionId: string, path: string) =>
    req<{ state: import("@wollipog/protocol").CampaignWorktreeRetirementState }>(
      `/api/sessions/${encodeURIComponent(id)}/orchestrator-campaign/cleanup/worktree/inspect`,
      { method: "POST", body: JSON.stringify({ childSessionId, path }) },
    ),
  confirmCampaignWorktreeRetirement: (id: string, childSessionId: string, state: import("@wollipog/protocol").CampaignWorktreeRetirementState) =>
    req<{ retirement: import("@wollipog/protocol").SessionWorktreeRetirementResult }>(
      `/api/sessions/${encodeURIComponent(id)}/orchestrator-campaign/cleanup/worktree/confirm`,
      { method: "POST", body: JSON.stringify({ childSessionId, state }) },
    ),
  /** Authenticated Human-only change to a Full Control scope grant's selection count (#4102).
   * Compare-and-set on the campaign's policy revision. */
  setScopeGrantSelectionCount: (id: string, count: number, expectedRevision: number) =>
    req<SessionView>(`/api/sessions/${encodeURIComponent(id)}/orchestrator-campaign/scope-grant/selection-count`, {
      method: "POST",
      body: JSON.stringify({ count, expectedRevision }),
    }),
  /** The campaign owner's Include in Campaign of a Project Location someone else added (#4117).
   * The server inspects the Location first; a failing one is listed as excluded instead. */
  includeCampaignLocation: (id: string, locationId: string) =>
    req<{ joined: boolean; revision: number }>(
      `/api/sessions/${encodeURIComponent(id)}/orchestrator-campaign/locations/${encodeURIComponent(locationId)}/include`,
      { method: "POST" }),
  setParentControl: (id: string, mode: ParentControlMode) =>
    req<SessionView>(`/api/sessions/${encodeURIComponent(id)}/parent-control`, {
      method: "POST",
      body: JSON.stringify({ mode }),
    }),
  setParentControlPolicy: (id: string, decisions: ParentControlDecisionPolicy, expectedRevision: number) =>
    req<SessionView>(`/api/sessions/${encodeURIComponent(id)}/parent-control-policy`, {
      method: "POST",
      body: JSON.stringify({ decisions, expectedRevision }),
    }),
  campaignBehavior: (id: string, signal?: AbortSignal) =>
    req<OrchestratorCampaignBehaviorView>(`/api/sessions/${encodeURIComponent(id)}/orchestrator-campaign/behavior`, { signal }),
  setCampaignBehavior: (id: string, request: UpdateOrchestratorCampaignBehaviorRequest) =>
    req<SessionView>(`/api/sessions/${encodeURIComponent(id)}/orchestrator-campaign/behavior`, {
      method: "POST",
      body: JSON.stringify(request),
    }),
  descendantRequests: (id: string, signal?: AbortSignal) =>
    req<DescendantRequestsView>(
      `/api/sessions/${encodeURIComponent(id)}/descendant-requests`,
      { signal },
    ),
  campaignIssueScope: (id: string, epic?: number, signal?: AbortSignal, repository?: string) =>
    req<import("@wollipog/protocol").CampaignIssueScopeView>(`/api/sessions/${encodeURIComponent(id)}/campaign/issue-scope${epic === undefined ? "" : `?epic=${epic}${repository ? `&repository=${encodeURIComponent(repository)}` : ""}`}`, { signal }),
  proposeCampaignIssueScope: (id: string, proposal: import("@wollipog/protocol").CampaignIssueScopeRequest) =>
    req<import("@wollipog/protocol").WorkflowDecisionView>(`/api/sessions/${encodeURIComponent(id)}/campaign/issue-scope/proposals`, { method: "POST", body: JSON.stringify(proposal) }),
  /** The campaign's Decision Model checks (#4101, #4104), each beside the request it affected. */
  campaignDecisions: (id: string, signal?: AbortSignal) =>
    req<import("@wollipog/protocol").CampaignDecisionsResponse>(`/api/sessions/${encodeURIComponent(id)}/campaign/decisions`, { signal }),
  /** The campaign owner's classification of a question the Decision Model could not screen (#4104). */
  classifyCampaignDecision: (id: string, occurrenceId: string, classification: "decline" | "orchestrator") =>
    req<import("@wollipog/protocol").CampaignDecisionSubject>(
      `/api/sessions/${encodeURIComponent(id)}/campaign/decisions/${encodeURIComponent(occurrenceId)}/classify`,
      { method: "POST", body: JSON.stringify({ classification }) },
    ),
  /** Campaign Status (#2417). `id` may be the campaign root session or any member. */
  campaignWorkItems: (id: string, query: string, signal?: AbortSignal) =>
    req<CampaignWorkItemsPage>(`/api/sessions/${encodeURIComponent(id)}/campaign/work-items?${query}`, { signal }),
  campaignWorkItem: (id: string, itemId: string, signal?: AbortSignal) =>
    req<CampaignWorkItemDetailResponse>(
      `/api/sessions/${encodeURIComponent(id)}/campaign/work-items/${encodeURIComponent(itemId)}`,
      { signal },
    ),
  /** Read the item's pull requests on GitHub now (rate-limited server-side), then return their facts. */
  campaignForgeRefresh: (id: string, itemId: string, signal?: AbortSignal) =>
    req<CampaignForgeRefreshResponse>(
      `/api/sessions/${encodeURIComponent(id)}/campaign/work-items/${encodeURIComponent(itemId)}/forge-refresh`,
      { method: "POST", signal },
    ),
  childSessions: (id: string, eventEpoch: number, after = 0, limit = 50) => {
    const query = new URLSearchParams({ eventEpoch: String(eventEpoch), after: String(after), limit: String(limit) });
    return req<ChildSessionRegistryPage>(`/api/sessions/${encodeURIComponent(id)}/child-sessions?${query}`);
  },
  /** The session's usage split by producing model, from the control plane's per-session ledger. */
  sessionUsage: (id: string) => req<SessionUsageResponse>(`/api/sessions/${encodeURIComponent(id)}/usage`),

  setArchived: (id: string, archived: boolean) =>
    req<SessionView>(`/api/sessions/${id}/archive`, {
      method: "POST",
      body: JSON.stringify({ archived }),
    }),

  retryStop: (id: string) =>
    req<SessionView>(`/api/sessions/${id}/retry-stop`, { method: "POST" }),

  markResultReviewed: (id: string, revision: string) =>
    req<{ acknowledged: boolean; session: SessionView }>(`/api/sessions/${encodeURIComponent(id)}/result/acknowledge`, {
      method: "POST", body: JSON.stringify({ revision }),
    }),

  acknowledgeBackgroundMissingResult: (id: string, continuationId: string) =>
    req<SessionView>(
      `/api/sessions/${encodeURIComponent(id)}/background-deliveries/${encodeURIComponent(continuationId)}/acknowledge-missing-result`,
      { method: "POST" },
    ),

  acknowledgeBackgroundBlockedResults: (id: string, targets: readonly import("@wollipog/protocol").BlockedResultAcknowledgementTarget[]) =>
    req<SessionView>(`/api/sessions/${encodeURIComponent(id)}/background-deliveries/acknowledge-blocked-results`, {
      method: "POST", body: JSON.stringify({ targets }),
    }),

  acknowledgeBackgroundRetryExhaustion: (id: string, continuationId: string) =>
    req<SessionView>(
      `/api/sessions/${encodeURIComponent(id)}/background-deliveries/${encodeURIComponent(continuationId)}/acknowledge-retry-exhaustion`,
      { method: "POST" },
    ),

  stopBackgroundJob: (id: string, jobId: string) =>
    req<BackgroundJobStopResponse>(
      `/api/sessions/${encodeURIComponent(id)}/background-jobs/${encodeURIComponent(jobId)}/stop`,
      { method: "POST" },
    ),

  runSessionNow: (id: string, waitId: string) =>
    req<{ sessionId: string }>(`/api/sessions/${encodeURIComponent(id)}/run-now`, {
      method: "POST",
      body: JSON.stringify({ waitId }),
    }),

  /** Proceed Now (#3752): end the work a worktree or account handoff hold waits on, then run the
   * queued prompts. `holdId` is the hold the person confirmed; the server refuses any other. */
  releaseQueueHold: (id: string, holdId: string) =>
    req<QueueHoldReleaseResponse>(`/api/sessions/${encodeURIComponent(id)}/queue-hold/release`, {
      method: "POST",
      body: JSON.stringify({ holdId }),
    }),

  setReminder: (id: string, body: SetSessionReminderRequest) =>
    req<SessionReminderView>(`/api/sessions/${encodeURIComponent(id)}/reminder`, {
      method: "PUT",
      body: JSON.stringify(body),
    }),

  sessionReminder: (id: string) =>
    req<SessionReminderReadResponse>(
      `/api/sessions/${encodeURIComponent(id)}/reminder?protocolVersion=${PROTOCOL_VERSION}`,
      {
        cache: "no-store",
      },
    ),

  removeReminder: (id: string, revision?: number, reminderId?: string) => {
    const query = new URLSearchParams();
    if (revision !== undefined) query.set("revision", String(revision));
    if (reminderId !== undefined) query.set("reminderId", reminderId);
    const serialized = query.toString();
    return req<{ removed: true }>(`/api/sessions/${encodeURIComponent(id)}/reminder${
      serialized ? `?${serialized}` : ""
    }`, { method: "DELETE" });
  },

  /** Legacy compatibility adapter: re-file by workspace identity (null means no workspace group). */
  setWorkspace: (id: string, workspaceId: string | null) =>
    req<SessionView>(`/api/sessions/${id}/workspace`, {
      method: "POST",
      body: JSON.stringify({ workspaceId }),
    }),

  setProject: (id: string, projectId: string | null, options: { linkLocation?: boolean } = {}) =>
    req<SessionView>(`/api/sessions/${encodeURIComponent(id)}/project`, {
      method: "POST",
      body: JSON.stringify({
        projectId,
        ...(options.linkLocation ? { linkLocation: true } : {}),
      } satisfies SetProjectRequest),
    }),

  setConfig: (id: string, config: SessionConfig) =>
    req<SessionView>(`/api/sessions/${id}/config`, {
      method: "POST",
      body: JSON.stringify(config),
    }),

  deleteSession: (id: string) => req<void>(`/api/sessions/${id}`, { method: "DELETE" }),

  logoutAgent: (id: string) =>
    req<{ ok: true }>(`/api/sessions/${encodeURIComponent(id)}/logout-agent`, { method: "POST" }),

  // Re-import an adopted session: re-parse its original CLI transcript with the current parser.
  reprocessSession: (id: string) =>
    req<SessionView>(`/api/sessions/${encodeURIComponent(id)}/reprocess`, { method: "POST" }),

  artifactExport: (artifactId: string) => artifactExport(transport, artifactId),

  sessionArtifacts: (sessionId: string, cursor?: string) =>
    req<ArtifactPage>(`/api/sessions/${encodeURIComponent(sessionId)}/artifacts${cursor ? `?cursor=${encodeURIComponent(cursor)}` : ""}`),

  automaticUpdates: () => req<import("@wollipog/protocol").MachineUpdates[]>("/api/automatic-updates"),
  changeAutomaticUpdates: (change: import("@wollipog/protocol").AutomaticUpdateChange) =>
    req<import("@wollipog/protocol").MachineUpdates[]>("/api/automatic-updates", {
      method: "PUT", body: JSON.stringify(change),
    }),

  updateHarness: (runnerId: string, body: { agentId: string; installationId: string; offerId: string }) =>
    req<{ version: string }>(`/api/runners/${encodeURIComponent(runnerId)}/harness-update`, {
      method: "POST", body: JSON.stringify(body),
    }),

  rediscover: (runnerId: string) =>
    req<{ ok: true }>(`/api/runners/${encodeURIComponent(runnerId)}/rediscover`, { method: "POST" }),

  startProviderLogin: (
    runnerId: string,
    body: { provider: "claude" | "codex"; label: string } | { accountId: string },
  ) => req<{ login: ProviderLoginView }>(
    `/api/runners/${encodeURIComponent(runnerId)}/provider-logins`,
    { method: "POST", body: JSON.stringify(body) },
  ),

  removeProviderAccount: (runnerId: string, accountId: string) =>
    req<{ removed: true; credentialsRetained: boolean }>(
      `/api/runners/${encodeURIComponent(runnerId)}/provider-accounts/${encodeURIComponent(accountId)}`,
      { method: "DELETE" },
    ),

  /** Owner/Admin (#3719): create a managed Codex profile by copying an existing API-key sign-in on
   * the same Machine, after the person confirmed the source and the new profile's label. */
  importProviderCredential: (runnerId: string, body: {
    provider: "codex"; label: string; source: ProviderCredentialImportSource; sourceLabel: string;
  }) =>
    req<{ accountId: string; profileId: string; grantId: string }>(
      `/api/runners/${encodeURIComponent(runnerId)}/provider-imports`,
      { method: "POST", body: JSON.stringify({ provider: body.provider, label: body.label, source: body.source,
        confirmation: { acknowledgeCredentialImport: true, sourceLabel: body.sourceLabel, destinationLabel: body.label } }) },
    ),

  /** Owner/Admin: adopt the account's HOME as a provider profile granted to this control plane. */
  adoptProviderProfile: (runnerId: string, accountId: string) =>
    req<{ status: "active"; profileId: string; grantId: string }>(
      `/api/runners/${encodeURIComponent(runnerId)}/provider-accounts/${encodeURIComponent(accountId)}/adopt-profile`,
      { method: "POST", body: JSON.stringify({ acknowledgeProfileAdoption: true }) },
    ),

  /** Owner/Admin: revoke this control plane's access to the account's provider profile. */
  revokeProviderProfileAccess: (runnerId: string, accountId: string, force = false) =>
    req<{ revoked: true; grantIds: string[]; markerUpdated: boolean; runnerNotified: boolean; forced: boolean }>(
      `/api/runners/${encodeURIComponent(runnerId)}/provider-accounts/${encodeURIComponent(accountId)}/revoke-profile-access`,
      { method: "POST", body: JSON.stringify({ force }) },
    ),

  /** Owner/Admin (#3241): the account HOME's lease state, read on a v229+ runner. */
  inspectProviderHomeLease: (runnerId: string, accountId: string) =>
    req<ProviderHomeLeaseInspection>(
      `/api/runners/${encodeURIComponent(runnerId)}/provider-accounts/${encodeURIComponent(accountId)}/home-lease`,
    ),

  /** Owner/Admin (#3241): recover exactly the stale lease record that was inspected. */
  recoverProviderHomeLease: (runnerId: string, accountId: string, staleTipHash: string) =>
    req<{ status: "recovered"; authorizationId: string }>(
      `/api/runners/${encodeURIComponent(runnerId)}/provider-accounts/${encodeURIComponent(accountId)}/recover-lease`,
      { method: "POST", body: JSON.stringify({ staleTipHash, acknowledgeLeaseRecovery: true }) },
    ),

  submitProviderLoginCode: (runnerId: string, operationId: string, code: string) =>
    req<{ login: ProviderLoginView }>(
      `/api/runners/${encodeURIComponent(runnerId)}/provider-logins/${encodeURIComponent(operationId)}/code`,
      { method: "POST", body: JSON.stringify({ code }) },
    ),

  dismissProviderLoginNotice: (runnerId: string, operationId: string) =>
    req<{ dismissed: true }>(
      `/api/runners/${encodeURIComponent(runnerId)}/provider-logins/${encodeURIComponent(operationId)}/dismiss`,
      { method: "PUT" },
    ),

  cancelProviderLogin: (runnerId: string, operationId: string) =>
    req<{ login: ProviderLoginView }>(
      `/api/runners/${encodeURIComponent(runnerId)}/provider-logins/${encodeURIComponent(operationId)}`,
      { method: "DELETE" },
    ),

  /** Google Antigravity setup (#4780). Each returns the runner's setup after the action; the
   * authorization code is sent once and never kept. */
  checkAntigravitySetup: (runnerId: string) =>
    req<{ setup?: AntigravitySetupView }>(
      `/api/runners/${encodeURIComponent(runnerId)}/antigravity-setup/check`, { method: "POST" }),

  /** Install Google's latest release as the machine's managed copy, or update it (v404). */
  installAntigravity: (runnerId: string, offerId?: string) =>
    req<{ setup?: AntigravitySetupView }>(
      `/api/runners/${encodeURIComponent(runnerId)}/antigravity-setup/install`,
      { method: "POST", ...(offerId ? { body: JSON.stringify({ offerId }) } : {}) }),

  startAntigravitySignIn: (runnerId: string) =>
    req<{ setup?: AntigravitySetupView }>(
      `/api/runners/${encodeURIComponent(runnerId)}/antigravity-setup/sign-in`, { method: "POST" }),

  submitAntigravitySignInCode: (runnerId: string, operationId: string, code: string) =>
    req<{ setup?: AntigravitySetupView }>(
      `/api/runners/${encodeURIComponent(runnerId)}/antigravity-setup/sign-in/${encodeURIComponent(operationId)}/code`,
      { method: "POST", body: JSON.stringify({ code }) },
    ),

  cancelAntigravitySignIn: (runnerId: string, operationId: string) =>
    req<{ setup?: AntigravitySetupView }>(
      `/api/runners/${encodeURIComponent(runnerId)}/antigravity-setup/sign-in/${encodeURIComponent(operationId)}`,
      { method: "DELETE" },
    ),

  setAcpRegistryApproval: (
    runnerId: string,
    agentId: string,
    body: { action: "approve" | "revoke"; schemaVersion: string; adapterVersion: string; confirmation: "explicit" },
  ) => req<{ ok: true }>(
    `/api/runners/${encodeURIComponent(runnerId)}/acp-registry/${encodeURIComponent(agentId)}/approval`,
    { method: "POST", body: JSON.stringify(body) },
  ),

  removeRunner: (runnerId: string) =>
    req<void>(`/api/runners/${encodeURIComponent(runnerId)}`, { method: "DELETE" }),

  updateMachine: (runnerId: string, body: { displayName: string }) =>
    req<{ ok: true }>(`/api/runners/${encodeURIComponent(runnerId)}`, {
      method: "PATCH",
      body: JSON.stringify(body),
    }),
  selectHarnessInstallation: (runnerId: string, agentId: string, installationId: string) =>
    req<{ selection: import("@wollipog/protocol").HarnessInstallationSelection }>(
      `/api/runners/${encodeURIComponent(runnerId)}/harness-installation`,
      { method: "PUT", body: JSON.stringify({ agentId, installationId }) },
    ),
  selectTargetHarnessInstallation: (runnerId: string, targetId: string, agentId: string, installationId: string) =>
    req<{ selection: import("@wollipog/protocol").TargetHarnessInstallationSelection }>(
      `/api/runners/${encodeURIComponent(runnerId)}/target-harness-installation`,
      { method: "PUT", body: JSON.stringify({ targetId, agentId, installationId }) },
    ),
  updateMachineCapacity: (runnerId: string, body: { configuredUnits: number; expectedRevision: number }) =>
    req<{ capacity: import("@wollipog/protocol").RunnerCapacityConfiguration }>(
      `/api/runners/${encodeURIComponent(runnerId)}/capacity`,
      { method: "PUT", body: JSON.stringify(body) },
    ),
  updateMachineReviewerSecurity: (runnerId: string,
    body: { policy: import("@wollipog/protocol").ReviewerSecurityPolicy; expectedRevision: number }) =>
    req<{ reviewerSecurity: import("@wollipog/protocol").RunnerReviewerSecurityConfiguration }>(
      `/api/runners/${encodeURIComponent(runnerId)}/reviewer-security`,
      { method: "PUT", body: JSON.stringify(body) },
    ),
  updateMachineAutomaticAccountSwitching: (
    runnerId: string,
    body: { enabled: boolean; expectedRevision: number },
  ) => req<{
    automaticAccountSwitching: import("@wollipog/protocol").RunnerAutomaticAccountSwitchConfiguration;
  }>(
    `/api/runners/${encodeURIComponent(runnerId)}/automatic-account-switching`,
    { method: "PUT", body: JSON.stringify(body) },
  ),
  updateMachineProviderAccountDefault: (
    runnerId: string,
    provider: "claude" | "codex",
    body: { accountId: string | null; expectedRevision: number },
  ) => req<{ providerAccountDefault: import("@wollipog/protocol").RunnerProviderAccountDefault }>(
    `/api/runners/${encodeURIComponent(runnerId)}/provider-account-defaults/${provider}`,
    { method: "PUT", body: JSON.stringify(body) },
  ),

  updateMachineProviderAccountPolicy: (
    runnerId: string,
    provider: "claude" | "codex",
    body: { mode: "fixed" | "priority"; priorityAccountIds?: string[]; fixedAccountId?: string | null; expectedRevision: number },
  ) => req<{ providerAccountPolicy: import("@wollipog/protocol").RunnerProviderAccountDefault }>(
    `/api/runners/${encodeURIComponent(runnerId)}/provider-account-policies/${provider}`,
    { method: "PUT", body: JSON.stringify(body) },
  ),
  providerAccountSelection: (
    runnerId: string,
    target: ProviderAccountSelectionTarget,
  ) => req<import("@wollipog/protocol").ProviderAccountSelectionPreview>(
    `/api/runners/${encodeURIComponent(runnerId)}/provider-account-selection?${new URLSearchParams(target).toString()}`,
  ),

  // Phase 3: external (CLI-started) sessions on a box.
  listExternalSessions: (runnerId: string, agentId?: string) =>
    req<{ sessions: ExternalSessionDescriptor[] }>(
      `/api/runners/${encodeURIComponent(runnerId)}/external-sessions${
        agentId ? `?${new URLSearchParams({ agentId }).toString()}` : ""
      }`,
    ),

  // Browse the runner machine's filesystem for the workspace picker.
  listDirectory: (runnerId: string, path: string, distro?: string) => {
    const qs = new URLSearchParams({ path });
    if (distro) qs.set("distro", distro);
    return req<{ path: string; parent: string | null; entries: DirectoryEntry[] }>(
      `/api/runners/${encodeURIComponent(runnerId)}/list-directory?${qs.toString()}`,
    );
  },

  // Files panel: browse / read files under a session's root (paths are root-relative).
  listSessionFiles: (sessionId: string, path: string) =>
    req<{ path: string; entries: SessionFileEntry[] }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/files?${new URLSearchParams({ path }).toString()}`,
    ),

  readSessionFile: (sessionId: string, path: string) =>
    req<{ path: string; content?: string; size?: number; truncated?: boolean; binary?: boolean }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/file?${new URLSearchParams({ path }).toString()}`,
    ),

  /** `match` is echoed only when the runner and control plane applied it (#1263). The composer's
   * `"fuzzy_with_directories"` (#4129) asks for folders too and is echoed as `match: "fuzzy"` with
   * `fuzzyWithDirectories`; older components answer it with substring results. */
  searchWorkspaceReferences: (
    sessionId: string,
    query: string,
    mode?: WorkspaceReferenceSearchMatch | "fuzzy_with_directories",
  ) =>
    req<{
      results: WorkspaceReferenceCandidate[];
      truncated: boolean;
      match?: WorkspaceReferenceSearchMatch;
      fuzzyWithDirectories?: boolean;
      limit?: WorkspaceReferenceSearchLimit;
    }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/workspace-references/search?${new URLSearchParams({
        q: query,
        ...(mode === "fuzzy_with_directories" ? { fuzzyWithDirectories: "true" } : mode ? { match: mode } : {}),
      }).toString()}`,
    ),

  createWorkspaceReference: (sessionId: string, target: CreateWorkspaceReferenceRequest) =>
    req<{ reference: WorkspaceReference }>(
      `/api/sessions/${encodeURIComponent(sessionId)}/workspace-references`,
      { method: "POST", body: JSON.stringify(target) },
    ),

  // Shells panel: durable metadata plus bounded sequence-addressed history.
  listShells: (sessionId: string) =>
    req<{ shells: ShellView[] }>(`/api/sessions/${encodeURIComponent(sessionId)}/shells`),

  shellHistory: (sessionId: string, shellId: string, after = 0, limit = 200) =>
    req<ShellHistoryPage>(
      `/api/sessions/${encodeURIComponent(sessionId)}/shells/${encodeURIComponent(shellId)}/history?` +
      new URLSearchParams({ after: String(after), limit: String(limit) }).toString(),
    ),

  openShell: (sessionId: string, body?: { cols: number; rows: number; kind?: "shell" | "agent_tui" }) =>
    req<{ shell: ShellView }>(`/api/sessions/${encodeURIComponent(sessionId)}/shells`, {
      method: "POST",
      body: JSON.stringify(body ?? {}),
    }),

  resizeShell: (sessionId: string, shellId: string, cols: number, rows: number) =>
    req<void>(
      `/api/sessions/${encodeURIComponent(sessionId)}/shells/${encodeURIComponent(shellId)}/resize`,
      { method: "POST", body: JSON.stringify({ cols, rows }) },
    ),

  shellInput: (sessionId: string, shellId: string, data: string) =>
    req<void>(
      `/api/sessions/${encodeURIComponent(sessionId)}/shells/${encodeURIComponent(shellId)}/input`,
      { method: "POST", body: JSON.stringify({ data }) },
    ),

  closeShell: (sessionId: string, shellId: string) =>
    req<void>(`/api/sessions/${encodeURIComponent(sessionId)}/shells/${encodeURIComponent(shellId)}`, {
      method: "DELETE",
    }),

  adoptSession: (runnerId: string, descriptor: ExternalSessionDescriptor, backfill = true) =>
    req<SessionView>("/api/sessions/adopt", {
      method: "POST",
      body: JSON.stringify({ runnerId, descriptor, backfill }),
    }),

  getOnboarding: () => req<OnboardingInfo>("/api/onboarding"),

  issueRunnerCredential: (runnerId: string, label?: string) =>
    req<RunnerCredentialSecret>("/api/runner-credentials", {
      method: "POST",
      body: JSON.stringify({ runnerId, label }),
    }),

  rotateRunnerCredential: (runnerId: string, label?: string) =>
    req<RunnerCredentialSecret>(`/api/runner-credentials/${encodeURIComponent(runnerId)}/rotate`, {
      method: "POST",
      body: JSON.stringify({ label }),
    }),

  listBoxes: () => req<{ boxes: BoxView[] }>("/api/boxes"),

  addBox: (body: AddBoxRequest) =>
    req<{ box: BoxView }>("/api/boxes", { method: "POST", body: JSON.stringify(body) }),

  /* Web Push (push-to-wake). The public key is what pushManager.subscribe() needs. */
  getVapidPublicKey: () => req<{ publicKey: string }>("/api/push/vapid-public-key"),
  subscribePush: (body: { endpoint: string; keys: { p256dh: string; auth: string } }) =>
    req<{ ok: true }>("/api/push/subscriptions", { method: "POST", body: JSON.stringify(body) }),
  unsubscribePush: (endpoint: string) =>
    req<void>("/api/push/unsubscribe", { method: "POST", body: JSON.stringify({ endpoint }) }),

  /* Paired devices (revocable bearer credentials for dashboards). */
  listDevices: () => req<{ devices: DeviceView[] }>("/api/devices"),
  /* Wollipog Assistant threads (#4664): every request lives in assistant-threads.ts. */
  ...assistantThreadRoutes(req),
  assistantConnections: () => req<AssistantConnectionsView>("/api/assistant-connections"),
  createAssistantConnection: (body: {name: string; grant: AssistantGrant}) => req<{connection: AssistantConnection; token: string}>("/api/assistant-connections", {method: "POST", body: JSON.stringify(body)}),
  configureAssistantConnection: (id: string, body: {name: string; grant: AssistantGrant; expectedRevision: number}) => req<{connection: AssistantConnection}>(`/api/assistant-connections/${encodeURIComponent(id)}/configure`, {method: "POST", body: JSON.stringify(body)}),
  rotateAssistantConnection: (id: string) => req<{connection: AssistantConnection; token: string}>(`/api/assistant-connections/${encodeURIComponent(id)}/rotate`, {method: "POST", body: "{}"}),
  revokeAssistantConnection: (id: string) => req<{connection: AssistantConnection}>(`/api/assistant-connections/${encodeURIComponent(id)}/revoke`, {method: "POST", body: "{}"}),
  assistantConnectionActivity: (id: string) => req<{activity: AssistantActivity[]}>(`/api/assistant-connections/${encodeURIComponent(id)}/activity`),
  renameAssistantInstallation: (name: string) => req<{id: string; name: string}>("/api/assistant-connections/installation", {method: "POST", body: JSON.stringify({name})}),
  /** Loopback-only: mints a device token, returned exactly once, plus whether a clickable
   * pairing link can work here (bundle served + bound beyond loopback). */
  pairDevice: (name: string, userId?: string) =>
    req<{
      device: DeviceView;
      token: string;
      pairing: { hosts: string[]; port: number; webServed: boolean; boundBeyondLoopback: boolean; publicOrigin?: string | null };
    }>("/api/devices", { method: "POST", body: JSON.stringify({ name, userId }) }),
  revokeDevice: (deviceId: string) => req<void>(`/api/devices/${encodeURIComponent(deviceId)}`, { method: "DELETE" }),

  getIdentity: () => req<IdentityAdministrationView>("/api/identity"),
  createIdentityMember: (body: { displayName: string; role: OrganizationRole }) =>
    req<{ membership: OrganizationMembershipView }>("/api/identity/users", { method: "POST", body: JSON.stringify(body) }),
  updateIdentityMember: (userId: string, body: { displayName?: string; role?: OrganizationRole; status?: UserStatus }) =>
    req<{ membership: OrganizationMembershipView }>(`/api/identity/users/${encodeURIComponent(userId)}`, {
      method: "PATCH", body: JSON.stringify(body),
    }),
  createIdentityTeam: (body: { name: string; memberUserIds: string[] }) =>
    req<{ team: TeamView }>("/api/identity/teams", { method: "POST", body: JSON.stringify(body) }),
  updateIdentityTeamMembers: (teamId: string, memberUserIds: string[]) =>
    req<{ team: TeamView }>(`/api/identity/teams/${encodeURIComponent(teamId)}/members`, {
      method: "PUT", body: JSON.stringify({ memberUserIds }),
    }),
  renameIdentityTeam: (teamId: string, name: string) =>
    req<{ team: TeamView }>(`/api/identity/teams/${encodeURIComponent(teamId)}`, {
      method: "PATCH", body: JSON.stringify({ name }),
    }),
  deleteIdentityTeam: (teamId: string) =>
    req<void>(`/api/identity/teams/${encodeURIComponent(teamId)}`, { method: "DELETE" }),
  listMutationAudit: (limit = 100) =>
    req<{ audit: MutationAuditView[] }>(`/api/identity/mutation-audit?limit=${limit}`),

  /** Resolve the dashboard's exact runner artifact. Identical content is a no-op; otherwise the
   * response identifies the deployment that has started and live box status carries progress. */
  reviewedRunnerUpdate: (boxId: string, body: { runnerId: string; from: string | null; version: string } &
    ({ action: "review" } | { action: "install"; target: RunnerUpdateTarget })) =>
    req<{ status: "already_current" } | { status: "ready" | "started"; target: RunnerUpdateTarget }>(
      `/api/boxes/${encodeURIComponent(boxId)}/reviewed-update`, { method: "POST", body: JSON.stringify(body) }),

  updateBoxRunner: (boxId: string, force = false) =>
    req<{
      ok: true;
      status: "already_current" | "started" | "superseded";
      forced?: boolean;
      expectedVersion: string;
      source: "staged" | "release-cache";
      triple: string;
      releaseTag: string;
    }>(`/api/boxes/${encodeURIComponent(boxId)}/update-runner`, {
      method: "POST",
      body: JSON.stringify({ force }),
    }),

  changeDisconnectMode: (boxId: string, background: boolean, when: "now" | "idle" | "cancel", upgrade = false) =>
    req<{ ok: true }>(`/api/boxes/${encodeURIComponent(boxId)}/disconnect-mode`, {
      method: "POST", body: JSON.stringify({ background, when, upgrade }),
    }),
  restartBoxRunner: (boxId: string, force = false) =>
    req<{ ok: true }>(`/api/boxes/${encodeURIComponent(boxId)}/restart-runner`, {
      method: "POST", body: JSON.stringify({ force }),
    }),

  reconnectBox: (boxId: string, force = false) =>
    req<{ ok: true; forced?: boolean }>(`/api/boxes/${encodeURIComponent(boxId)}/reconnect`, {
      method: "POST",
      body: JSON.stringify({ force }),
    }),

  adoptLegacyBoxData: (boxId: string, force = false) =>
    req<{ ok: true; status: "started"; forced?: boolean }>(
      `/api/boxes/${encodeURIComponent(boxId)}/adopt-legacy-data-dir`,
      {
        method: "POST",
        body: JSON.stringify({ force, acknowledgeAllLegacyRunnersStopped: true }),
      },
    ),

  removeBox: (boxId: string, removeAnyway = false) => req<void>(`/api/boxes/${encodeURIComponent(boxId)}`, {
    method: "DELETE", ...(removeAnyway ? { body: JSON.stringify({ removeAnyway }) } : {}),
  }),

  sshConfigHosts: () => req<{ hosts: SshConfigHost[] }>("/api/ssh-config-hosts"),

  git: (id: string, body: GitActionRequest) =>
    req<GitActionData>(`/api/sessions/${id}/git`, { method: "POST", body: JSON.stringify(body) }),

  /** #604: the readiness gate for enqueueing or merging the session's pull request. */
  pullRequestMergeReadiness: (id: string) =>
    req<PullRequestMergeReadinessResponse>(`/api/sessions/${encodeURIComponent(id)}/pull-request/merge-readiness`),

  /** #604: enqueue or directly merge the session's pull request (Owner and Admin only). */
  mergePullRequest: (id: string, body: PullRequestMergeRequest) =>
    req<PullRequestMergeResponse>(`/api/sessions/${encodeURIComponent(id)}/pull-request/merge`, {
      method: "POST",
      body: JSON.stringify(body),
    }),

  // Phase 2: fetch a parsed diff for the given scope (uncommitted / all_branch / last_turn).
  gitDiff: (id: string, scope: GitDiffScope) =>
    req<GitActionData>(`/api/sessions/${id}/git`, {
      method: "POST",
      body: JSON.stringify({ action: "diff", scope } satisfies GitActionRequest),
    }) as Promise<{ diff: GitDiffInfo }>,

  // Pinned summary: one read for branch/ahead-behind/line totals + the gh PR + its checks.
  // `reuseStatusCollection` lets the runner answer from the paired status read's collection (#5222).
  gitSummary: (id: string, reuseStatusCollection?: string) => req<GitActionData>(`/api/sessions/${id}/git`, {
    method: "POST",
    body: JSON.stringify({ action: "summary", ...(reuseStatusCollection ? { reuseStatusCollection } : {}) } satisfies GitActionRequest),
  }) as Promise<{ summary: GitSummaryInfo }>,

  // Host actions on the session's runner: open the working dir in a local editor / file manager.
  hostAction: (id: string, body: HostAction) =>
    req<{ ok: true }>(`/api/sessions/${id}/host-action`, { method: "POST", body: JSON.stringify(body) }),

  // Project menu: reveal a workspace root in the runner host's file manager.
  revealWorkspace: (runnerId: string, path: string) =>
    req<{ ok: true }>(`/api/runners/${encodeURIComponent(runnerId)}/host-action`, {
      method: "POST",
      body: JSON.stringify({ kind: "reveal", path }),
    }),

  // Workspace chip: create a project (CP-owned workspace; survives runner re-registers).
  createWorkspace: (runnerId: string, body: { name: string; path: string }) =>
    req<{ workspace: WorkspaceInfo }>(`/api/runners/${encodeURIComponent(runnerId)}/workspaces`, {
      method: "POST",
      body: JSON.stringify(body),
    }),

  // The owner is the access it starts with (#4683); without one it is private to the person adding it.
  registerMachineWorkspace: (runnerId: string, body: { name: string; path: string; owner?: ResourceOwner }) =>
    req<{ workspace: WorkspaceInfo }>(
      `/api/runners/${encodeURIComponent(runnerId)}/workspaces/register`,
      { method: "POST", body: JSON.stringify(body) },
    ),

  // Remove Workspace (#4123): unregisters it; nothing on disk is deleted.
  removeMachineWorkspace: (runnerId: string, workspaceId: string) =>
    req<{ removed: true }>(
      `/api/runners/${encodeURIComponent(runnerId)}/workspaces/${encodeURIComponent(workspaceId)}`,
      { method: "DELETE" },
    ),

  // Project menu: rename a workspace (CP-owned display-name override; empty name resets).
  renameWorkspace: (runnerId: string, workspaceId: string, name: string) =>
    req<{ ok: true }>(
      `/api/runners/${encodeURIComponent(runnerId)}/workspaces/${encodeURIComponent(workspaceId)}/rename`,
      { method: "POST", body: JSON.stringify({ name }) },
    ),

  // Phase 2 PR-B: stage/unstage one hunk against the exact diff the pane shows (diffHash).
  // Success returns a fresh {status, diff} in the same round trip.
  gitStageHunk: (id: string, body: { direction: "stage" | "unstage"; filePath: string; hunkIndex: number; diffHash: string }) =>
    req<GitActionData>(`/api/sessions/${id}/git`, {
      method: "POST",
      body: JSON.stringify({ action: "stage_hunk", ...body } satisfies GitActionRequest),
    }),

  gitStageLines: (id: string, body: {
    direction: "stage" | "unstage";
    filePath: string;
    hunkIndex: number;
    lineIndices: number[];
    diffHash: string;
  }) => req<GitActionData>(`/api/sessions/${id}/git`, {
    method: "POST",
    body: JSON.stringify({ action: "stage_lines", ...body } satisfies GitActionRequest),
  }),

  gitDiscardFile: (id: string, body: { filePath: string; diffHash: string }) =>
    req<GitActionData>(`/api/sessions/${id}/git`, {
      method: "POST",
      body: JSON.stringify({ action: "discard_file", ...body } satisfies GitActionRequest),
    }),
  };
  return client;
}

export type ApiClient = ReturnType<typeof createApiClient>;

/** What a provider account preview is for. `noProject` means the launch chose No Project; omitting
 * both it and `projectId` lets the server infer the project from `workspaceId`, as a launch would. */
export type ProviderAccountSelectionTarget = {
  agentId?: string;
  provider?: "claude" | "codex";
  projectId?: string;
  workspaceId?: string;
  noProject?: "1";
};

const defaultApiTransport = createBrowserApiTransport({
  instanceId: "local",
  origin: CONTROL_PLANE_HTTP,
  token: deviceToken,
});

/** The compatibility client used until the desktop instance provider supplies a scoped client. */
export const api = createApiClient(defaultApiTransport);
