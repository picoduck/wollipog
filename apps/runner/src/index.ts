import { BackgroundPolicies } from "./background-policies.js";
import { runAdministration } from "./remote-administration.js";
import { projectMemoryAgentVersion } from "./project-memory.js";
import { assertLegacyReviewsDrained, retiredReviewReceipt } from "./retired-review-jobs.js";
import { reviewRetirementPeerRefusal, projectProviderAccountReadinessForPeer } from "@wollipog/protocol";
import { configuredSessionWritableGrants } from "./review-trust.js";
import { configuredCodexHomes } from "./review-trust.js";
import { reviewerInstallations } from "./reviewer-installations.js";
import { ReviewWriterRegistry } from "./review-writers.js";
import { ProviderProcessOwnership } from "./provider-process-ownership.js";
import { ReviewSnapshotter } from "./review-snapshot.js";
import { ReviewerSecurity } from "./reviewer-security.js";
import { isUserPrivateGroup } from "./review-private-group.js";
import { defaultReviewSessionDependencies, reviewLaunchArgs, reviewSessionDiscoveryReason, ReviewSessionLauncher } from "./review-sessions.js";
import { HarnessUpdater } from "./discovery/managed-harness.js";
import { NpmRecovery } from "./discovery/npm-recovery.js";
import { DiscoveryCoordinator } from "./discovery-recovery.js";
import { PullRequestWatcher } from "./pull-request-watches.js";
import { removeConfiguredWorkspace, WorkspaceRemovals } from "./workspace-removals.js";
import { contextGhRunner } from "./campaign-forge-status.js";
import { campaignBrokerHostReadiness } from "./campaign-command-broker.js";
import { MediaReviewerDispatcher, installedMediaReviewer } from "./media-reviewer-dispatcher.js";
import { MediaReviewerAdvertisement } from "./media-reviewer-advertisement.js";
/**
 * Runner daemon: connects outbound to the control plane, advertises this host's
 * workspaces + agents, sends heartbeats, reconnects automatically, and manages
 * ACP agent sessions on behalf of the control plane.
 */

import { setTimeout as delay } from "node:timers/promises";
import { homedir, hostname } from "node:os";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { CampaignLaunchInspections } from "./campaign-launch-inspection.js";
import WebSocket from "ws";
import { ProcessingWindow } from "./processing-window.js";
import { SessionPreferenceSyncQueue, flushPreferenceSyncBarrier } from "./preference-sync-queue.js";
import { catchUpOrder, replayReconnectNotices, saveReconnectNotice, settleReconnectNotice } from "./reconnect-messages.js";
import { pendingRequests } from "@wollipog/protocol";
import { durableUpdateMessage, sessionCommandUpdateMessage, projectReconnectOutboxMessage, republishReconnectState } from "./reconnect-republish.js";
import {
  parseMessage,
  agentContextKey,
  PACED_VIDEO_REVIEW_CONTRACT_ID,
  PACED_VIDEO_REVIEW_MIN_PROTOCOL,
  PROTOCOL_VERSION,
  projectRunnerMessageForProtocol,
  projectSessionEventPayloadForProtocol,
  projectSubscriptionUsageMessageForProtocol,
  runnerSupportsProtocol,
  isTerminal,
  validatePromptImageInputs,
  type AdoptSessionMessage,
  type AcpRuntimeCapabilities,
  type AgentDriverKind,
  type AgentDefinition,
  type AgentContext,
  type AntigravitySetupView,
  type ProviderCredentialImportCode,
  type AgentsUpdatedMessage,
  type ControlPlaneToRunner,
  type DurableSessionCommandResultMessage,
  type ExternalSessionDescriptor,
  type GitAction,
  type GitActionRequestMessage,
  type HeartbeatMessage,
  type HarnessInstallationChoice,
  type HostActionMessage,
  type CreateWorkspaceReferenceRequestMessage,
  type ListDirectoryRequestMessage,
  type ListSessionFilesRequestMessage,
  type OS,
  type ProviderAccountDefinition,
  type ReadSessionFileRequestMessage,
  type SearchWorkspaceReferencesRequestMessage,
  type RegisterMessage,
  type ReprocessSessionMessage,
  type RunnerMetadata,
  type RunnerToControlPlane,
  type SessionCommandInvocationResultMessage,
  type SessionEventPayload,
  type SessionSnapshot,
  type SessionWorktreeView,
  type SkillsSyncManifestMessage,
  type SkillAdoptionMessage,
  type SkillAdoptionRecoveryMessage,
  type SkillDriftMessage,
  type SkillKeptAsideMessage,
  type StartSessionMessage,
  isOrchestratorLaunch,
  usesOrchestratorPresetPermissions,
} from "@wollipog/protocol";
import {
  loadRunnerConfig,
  openConfigLessProviderAccounts,
  parseAndConsumeRunnerEnvironment,
  parseArgs,
  projectAgentDiscoveryEnvironment,
  resolveAgentEnvironment,
  resolveAgentEnvironmentValue,
  resolveRunnerLocalAgentEnvironment,
  captureProviderAccountsConfigPreimage,
  writeProviderAccountsConfig,
  type RunnerConfig,
} from "./config.js";
import { stageRunnerCredentialFile } from "./runner-credential-file.js";
import {
  automaticAccountSwitchAuthorityReady,
  harnessChoiceFor,
  harnessFamily,
  synchronizedHarnessChoices,
} from "./harness-selection.js";
import {
  applyClaudeHookCapability,
  claudeHookCircuitLockPath,
  claudeHookCircuitPath,
  claudeHookGuardPath,
  claudeHookReadyPath,
  claudeHookRunnerConfigDir,
  claudeHookSessionProtectionsPath,
  claudeHookSettingsPath,
  claudeHookTokenPath,
  CLAUDE_HOOK_PROTOCOL_VERSION,
  claudeHooksEnabled,
  defaultClaudeHookHost,
  isCurrentPolicyHookCredential,
  markClaudeHookCredentialReady,
  markClaudeHookCredentialRejected,
  describeManagedSettings,
  managedSettingsGuardSocket,
  provisionClaudeHooks,
  requiresClaudeManagerHook,
  policyHookRegistrationsToResend,
  provisionCodexGuard,
  warmVerifiedGuardLaunch,
  refreshClaudeGuardProtections,
  seedManagedWorktreeGuardMemory,
  removeClaudeHookFiles,
  runnerSettingsArgument,
  sweepClaudeHookFiles,
} from "./hook-settings.js";
import { CODEX_GUARD_DRIVERS, codexArgsHaveCustomHookOrContextFlags } from "./codex-managed-worktree-guard.js";
import { CodexGuardSlotPool, type CodexPrewarmedGuardSlot } from "./codex-guard-slot-pool.js";
import {
  ManagedWorktreeGuardSockets,
  managedWorktreeGuardSocketDirectory,
  managedWorktreeGuardSocketPath,
  verifyManagedWorktreeGuardInSandbox,
  verifyManagedWorktreeGuardSocketDirect,
} from "./managed-worktree-guard-socket.js";
import { MANAGED_WORKTREE_GUARD_MODE } from "./managed-worktree-guard.js";
import type { ManagedWorktreeProtection } from "./managed-worktree-protection.js";
import { runnerReentryCommand } from "./runner-reentry.js";
import {
  agentControlRegistrationsToResend,
  revalidateLiveAgentControl,
  defaultAgentControlHost,
  forgetAgentControlRegistrationAnswers,
  applyAgentControlRegistrationAnswer,
  noteAgentControlRegistrationSent,
  markAgentControlCredentialRejected,
  provisionAgentControl,
  relayAgentControlRequest,
  releaseDeletedSessionAgentControl,
  removeAgentControlFiles,
  sweepAgentControlFiles,
} from "./agent-control.js";
import { AgentControlRelaySockets } from "./agent-control-relay.js";
import {
  LAUNCH_REGISTRATION_WAIT_NOTICE,
  type LaunchRegistrationTiming,
  launchRegistrationDeadline,
  prepareOnRegisteredConnection,
  prepareWithNegotiatedProtocol,
  releaseRelaysUnlessLive,
  waitForLaunchRegistration,
} from "./launch-registration-wait.js";
import { AgentControlFifoRelays, agentControlFifoRelayBase } from "./agent-control-fifo-relay.js";
import { currentNetworkNamespace } from "./browser-preflight.js";
import {
  projectOrchestratorPresetForPeer,
  stripOrchestratorLaunchArgs,
  withOrchestratorAdditiveRole,
  withOrchestratorPreset,
} from "./orchestrator-preset.js";
import {
  GitOpError,
  gitDiff,
  resolveGitActionExecution,
  runGitAction,
  withGitExecutionContext,
} from "./git-ops.js";
import { flushProjectedOutbox, Outbox } from "./outbox.js";
import { SessionManager } from "./session-manager.js";
import { REF_DELETION_DRAIN_MS } from "./worktree-ref-deletion.js";
import {
  inspectCheckoutWorktreeSetupConfig,
  resolveWorktreeSetupRepositoryRoot,
  writeStarterWorktreeSetupConfig,
} from "./worktree-setup-generator.js";
import { createRunnerProviderAuthRecovery } from "./provider-auth-recovery.js";
import { ProviderCredentialImportError, ProviderLoginSupervisor, type ProviderCredentialImportSourceHome } from "./provider-login.js";
import { providerCredentialImportHostSupported } from "./provider-credential-import.js";
import { inspectProviderHomeLeaseCommand, recoverProviderHomeLeaseCommand, type ProviderHomeLeaseCommandDeps } from "./provider-home-lease-commands.js";
import { ProviderProfileGrants } from "./provider-profile-grants.js";
import { managedProviderProfileRoot } from "./provider-profile-home.js";
import { providerLoginStartFailure } from "./provider-login-start-failure.js";
import { AntigravitySetupSupervisor, antigravitySetupForControlPlane, type AntigravityModelEfforts } from "./antigravity-setup.js";
import {
  ANTIGRAVITY_AGENT_ID,
  antigravityAgentDefinition,
  antigravitySessionLaunch,
  antigravitySignOutSuperseded,
  antigravityLaunchResolver,
  antigravitySessionEnvironment,
  withAntigravityAgent,
  withoutAntigravityAgent,
} from "./antigravity-session.js";
import { AntigravitySuggestions } from "./antigravity-suggestion.js";
import { acpCompatibilityFailure } from "./acp-compatibility.js";
import { createProviderProfileLoginSettlement } from "./provider-profile-login-settlement.js";
import { runnerCredentialRoots, setCampaignCredentialRoots } from "./campaign-operation-evidence.js";
import {
  adoptProviderProfileCommand,
  removeProviderAccountWithProfile,
  revokeProviderProfileGrantCommand,
  revokeStaleProviderProfileGrants,
  type ProviderProfileCommandDeps,
} from "./provider-profile-commands.js";
import {
  agentForProviderAccount,
  agentWithDefaultProviderAccount,
  mergeProviderAccountAuthStatus,
  providerAccountDefinition,
  providerAccountEnvironment,
  providerForDriver,
  probeProviderAccountsForDiscovery,
  providerAccountInventories,
  projectProviderAccountDiscoveryReadiness,
  selectProviderAccount,
  selectProviderAccountForDiscovery,
  sessionStoreProviderAccountCooldowns,
  skillReconciliationProviderAccountPlan,
  type ProviderAccountCooldownStore,
} from "./provider-accounts.js";
import { providerHomeLaunchRefusal } from "./provider-home-launch-refusal.js";
import { ProviderHomeLeaseError } from "./provider-home-lease-worker-protocol.js";
import { providerReadinessObservation, mergeInstallationAndAccountReadiness } from "./provider-readiness.js";
import { inheritProviderPlugins, pluginProviderForDriver } from "./provider-plugins.js";
import { handleResolveSteeringAttemptMessage, handleSteerSessionMessage } from "./steering-handler.js";
import {
  CLAUDE_GRACEFUL_STOP_BUDGET_MS,
  warnLegacyClaudeLifetimeEnvironment,
} from "./drivers/claude-code.js";
import { resolveAcpSessionContext } from "./acp-session-context.js";
import { SessionStore, isAdoptedSession, type SessionMeta } from "./session-store.js";
import { AssistantProxies } from "./assistant-proxy.js";
import { assistantMcpConfigPath } from "./assistant-launch.js";
import { refuseSignalInspector } from "./runner-process-hardening.js";
import {
  DESCENDANT_BOUNDARY_TERMINATION_BUDGET_MS,
  terminateDescendantBoundariesAfterPendingKills,
  waitForPendingKills,
} from "./spawn.js";
import { providerContainmentEmpty, providerContainmentIdentity } from "./linux-cgroup.js";
import { watchSshLifetime } from "./ssh-supervision.js";
import { shutdownDiscoveryProbes } from "./discovery/probes.js";
import {
  cleanupPiExternalSession,
  findExternalSession,
  listExternalSessions,
  materializePiExternalSession,
  readExternalTranscript,
  retargetExternalSession,
  resolveLaunchForAgent,
  resolveLaunchForDriver,
} from "./external/sources.js";
import {
  acpSessionKey,
  configuredAcpAgent,
  findAcpExternalSession,
  launchForAcpAgent,
  listAcpExternalSessions,
} from "./external/acp-sessions.js";
import { listDirectory } from "./fs-browse.js";
import { discoverEditors, runHostAction } from "./host-actions.js";
import {
  createWorkspaceReference,
  inspectWorkspaceReferenceDiff,
  listSessionFiles,
  readSessionFile,
  searchWorkspaceReferences,
} from "./session-files.js";
import { ShellManager } from "./shell-manager.js";
import { AgentTuiPreparations, agentTuiProviderEnvironment, prepareAgentTuiLaunch } from "./agent-tui.js";
import { provisionAgentTuiManagedWorktreeGuard } from "./agent-tui-guard.js";
import { UnguardedAgentTuiRegistry } from "./agent-tui-guard-notice.js";
import { capabilitiesFor } from "./catalog.js";
import { createPromptImageFetcher } from "./prompt-image-fetch.js";
import {
  deriveControlPlaneHttpUrl,
  publishNegotiatedSessionSnapshots,
  registrationSessionSnapshots,
  validateControlPlaneUrl,
} from "./control-plane-transport.js";
import {
  discoverAgents,
  endSignedOutRevalidation,
  enrichAgentModels,
  enrichModelsForProjectedAvailability,
  mergeAgents,
  probeConfiguredAcpAgents,
  probeConfiguredPiAgents,
} from "./discovery/discover.js";
import { claudeCodeCapabilitiesForControlPlane } from "./discovery/claude-code.js";
import { withCodexVerifications, type CodexVerifications } from "./discovery/codex-verifications.js";
import { launchSupportsPromptSuggestions } from "./discovery/prompt-suggestion-launch.js";
import { invalidateStaleNativeInstallation, staleNativeInstallationKey } from "./discovery/stale-installation.js";
import {
  prepareClaudeSlashCommandCatalog,
} from "./discovery/claude-commands.js";
import { codexPromptCommand, prepareCodexPromptCatalog } from "./discovery/codex-prompts.js";
import { discoverRegistryAgents, updateRegistryApproval } from "./discovery/acp-registry.js";
import {
  cacheSkillSyncEntry,
  driftedStoreVersions,
  heldSkillNames,
  mergeReconcileSkillsResults,
  reconcileSkills,
  SKILL_DIRS,
  legacySessionHarnessScopes,
  skillNeedsManualVariant,
  storedSkillVersionAvailable,
  type ReconcileSkillEntry,
  type ReconcileSkillsResult,
} from "./skills.js";
import { SkillStateReporter } from "./skill-state-reporter.js";
import { handleSkillDrift, handleSkillKeptAside } from "./skill-drift.js";
import { mergeWslSkillsResult, reconcileWslSkills } from "./wsl-skills.js";
import { MachineSkillSnapshots } from "./skill-snapshots.js";
import { handleSkillAdoption } from "./skill-adoption-command.js";
import {
  listSkillAdoptionRecoveryWithWsl,
  recoveryResult,
  restoreSkillAdoptionRecoveryWithWsl,
} from "./skill-adoption-recovery.js";
import type { WslAdoptionEnvironment } from "./wsl-skill-adoption.js";
import { ChunkedSkillsSyncAssembler, type ChunkedSyncStep } from "./skills-sync.js";
import { VERSION } from "./version.js";
import { overlayAcpAuthStatus, type AcpAuthRuntime } from "./acp-auth-status.js";
import {
  DurableCommandStore,
  isDurableSessionCommandMessage,
  type DurableCommandHandle,
  type DurableCommandReceipt,
} from "./durable-command-store.js";
import type { DurableCommandLifecycle, SessionCommandInvocationLifecycle, SessionLaunchPreparation, SkillProviderHomeScope } from "./session-manager.js";
import {
  isInvokeSessionCommandMessage,
  SessionCommandReceiptStore,
  type SessionCommandInvocationReceipt,
  type SessionCommandReceiptHandle,
} from "./session-command-receipt-store.js";
import { ContainerTargetRegistry } from "./container-target.js";
import { CloudTargetRegistry } from "./cloud-target.js";
import { SessionStartFence } from "./session-start-fence.js";
import { PendingShellOpenCancellations } from "./pending-shell-open-cancellations.js";
import { handleShellOpenCommand } from "./shell-open-command.js";
import { startSessionWithMaterializationFence } from "./session-start-command.js";
import { handleSessionCancellationCommand } from "./session-cancellation-command.js";
import {
  acquireRunnerDataDirLease,
  readV1RunnerCredentialForAttestation,
  type RunnerDataDirLease,
} from "./runner-data-dir.js";
import { MachineRemoved, waitForRunnerControlPlaneAttestation } from "./control-plane-attestation.js";
import { PRIVATE_TUNNEL_RETRY_MS, startPrivateSshTunnel, TUNNEL_UNREACHABLE } from "./private-ssh-tunnel.js";
import {
  readSubscriptionIdentity,
  shouldPublishSubscriptionUsageInventory,
  SubscriptionUsageManager,
  type SubscriptionUsageManagerOptions,
} from "./subscription-usage.js";
import { SessionNamingExecutor } from "./session-naming.js";
import { DecisionExecutor } from "./decision-calls.js";
import { RunnerSessionNamingCustomModel } from "./session-naming-custom-model.js";

const INITIAL_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 30_000;
const CREDENTIAL_REGISTRATION_RETRY_MS = 2_000;
// Half-open-socket liveness: after a laptop sleep / Wi-Fi drop / NAT rebind the control-plane socket
// can sit readyState=OPEN with no FIN/RST, so frames written into it are silently lost until the OS
// TCP timeout finally errors it (many minutes). Piggy-back a ws-level ping on every heartbeat and
// terminate once this many consecutive pings go unanswered — at the ~10s heartbeat that surfaces a
// dead peer in ~30s, dropping us straight into the existing reconnect/backoff/outbox path.
const MAX_MISSED_HEARTBEAT_PONGS = 2;
// Registration is acknowledged before the control plane synchronously reconciles the runner's
// retained sessions. On a large cache that work can span the normal half-open threshold even though
// the peer is healthy and its pong is merely queued. Allow one wider window until this socket proves
// it can answer a ping; all later silence uses the normal threshold above.
const MAX_INITIAL_MISSED_HEARTBEAT_PONGS = 4;

function detectOs(): OS {
  switch (process.platform) {
    case "win32":
      return "windows";
    case "darwin":
      return "macos";
    default:
      return "linux";
  }
}

// Drop argv[0] (the exec path) only. A Node SEA binary has NO script path in argv
// ([exe, ...args]), unlike a normal `node script.js …` launch ([exe, script, ...args]); slicing
// a fixed 2 would eat the first real flag in SEA mode. parseArgs ignores any leading non-flag
// positional (the script path under tsx/node), so slice(1) is correct for both.
const parsed = parseArgs(process.argv.slice(1));
if (parsed.showVersion) {
  const background = process.argv[2] === "--version" && process.argv[3] === "--background-ssh";
  console.log(background ? process.argv[4] === "--automatic" ? "ssh-auto-v2" : "ssh-tunnel-v2" : VERSION);
  process.exit(0);
}

// Connection/identity precedence: flags > env > config file. Lets the control plane launch a
// runner remotely with no JSON on the box (--runner-id/--control-plane-url/--token/--workspace).
const administrationGrant = process.env.WOLLIPOG_ADMINISTRATION;
delete process.env.WOLLIPOG_ADMINISTRATION;
const credentialEnvironment = parseAndConsumeRunnerEnvironment();
const environmentOverrides = credentialEnvironment.overrides;
const overrides: Partial<RunnerConfig> = { ...environmentOverrides, ...parsed.overrides };

// --token-file / RUNNER_TOKEN_FILE: read the token from a file so the secret never appears in any
// process's argv. Takes precedence over a flag/env/file token.
const tokenFile = parsed.tokenFile ?? credentialEnvironment.tokenFile;
if (tokenFile) {
  try {
    overrides.token = readFileSync(tokenFile, "utf8").trim();
  } catch (err) {
    console.error(`[runner] could not read --token-file ${tokenFile}: ${(err as Error).message}`);
    process.exit(1);
  }
}

let config: RunnerConfig;
let configLess: boolean;
try {
  ({ config, configLess } = loadRunnerConfig(parsed.configPath, overrides, parsed.explicitConfig));
} catch (err) {
  console.error(`[runner] ${(err as Error).message}`);
  process.exit(1);
}

async function startRunner(config: RunnerConfig, allowInsecureTransport: boolean): Promise<void> {
const log = (msg: string) => console.log(`[runner ${config.runnerId}] ${msg}`);
// Before attestation succeeds no provider HOME or mutable store is owned. Arm transport
// cancellation now, so an unavailable control plane cannot strand a supervised SSH launch.
// Before new provider work exists, retirement may await a bounded fixed worker. The acquired
// data-directory lease has an exit release; construction after that barrier remains synchronous
// through the assignment to graceful shutdown below.
let onSshTransportClosed: () => void = () => process.exit(0);
if (process.env.WOLLIPOG_SSH_SUPERVISED === "1") {
  watchSshLifetime(process.stdin, () => {
    log("ssh_transport_closed; draining runner-owned work");
    onSshTransportClosed();
  });
}
// Reserved for the background service. No supervised bootstrap selects this transport.
const generation = process.env.WOLLIPOG_DETACHED_LAUNCH;
delete process.env.WOLLIPOG_DETACHED_LAUNCH;
if (generation && config.controlPlaneUrl === "ssh-tunnel" && tokenFile) {
  const { serveDetached } = await import("./detached-ssh.js");
  await serveDetached(config.runnerId, dirname(tokenFile), generation, () => onSshTransportClosed());
}
const tunnel = config.controlPlaneUrl === "ssh-tunnel" ? await startPrivateSshTunnel(config.runnerId) : null;
if (tunnel) config = { ...config, controlPlaneUrl: tunnel.controlPlaneUrl };
validateControlPlaneUrl(config.controlPlaneUrl, allowInsecureTransport);
const warnLegacyEnvironment = (message: string) => console.warn(`[runner ${config.runnerId}] ${message}`);
const claudeHookFeatureEnabled = claudeHooksEnabled(process.env, warnLegacyEnvironment);
warnLegacyClaudeLifetimeEnvironment(process.env, warnLegacyEnvironment);
const v1Credential = readV1RunnerCredentialForAttestation(config.dataDir, {
  runnerId: config.runnerId,
  controlPlaneUrl: config.controlPlaneUrl,
});
const v1CredentialHash = v1Credential
  ? createHash("sha256").update(v1Credential).digest("hex")
  : undefined;
const attestation = await waitForRunnerControlPlaneAttestation({
  controlPlaneUrl: config.controlPlaneUrl,
  runnerId: config.runnerId,
  token: config.token,
  allowInsecureTransport,
  ...(v1CredentialHash
    ? { priorCredentialHash: v1CredentialHash }
    : {}),
  onRetry: (error, delayMs) => log(`${error.message}; retrying in ${delayMs}ms`),
  maxRetryMs: tunnel ? PRIVATE_TUNNEL_RETRY_MS : undefined,
}).catch(error => {
  if (!tunnel || !(error instanceof MachineRemoved)) throw error;
  // Before attestation no provider or data lease exists. A clean exit keeps
  // Restart=on-failure from repeatedly starting this removed machine.
  log("SSH machine removed");
  tunnel.close();
  process.exit(0);
});
const runnerDataIdentity = {
  runnerId: config.runnerId,
  controlPlaneUrl: config.controlPlaneUrl,
  controlPlaneInstanceId: attestation.instanceId,
};
// Provider profiles (#3239): the connected control plane's grants, fed to every HOME acquisition.
const providerProfileGrants = new ProviderProfileGrants({
  controlPlaneInstanceId: attestation.instanceId,
  accounts: () => config.providerAccounts,
});
const legacyEndpointMigrationCredentialHash = v1CredentialHash && (
  v1Credential === config.token || attestation.priorCredentialValid === true
) ? v1CredentialHash : undefined;
if (v1Credential && !legacyEndpointMigrationCredentialHash) {
  log("v1 endpoint ownership could not be proven to this control plane; preserving it in place");
}
let dataDirLease: RunnerDataDirLease;
const requestedDataDir = config.dataDir;
try {
  dataDirLease = acquireRunnerDataDirLease(
    config.dataDir,
    runnerDataIdentity,
    {
      adoptLegacyDataDir: parsed.adoptLegacyDataDir,
      legacyEndpointMigrationCredentialHash,
    },
  );
} catch (error) {
  console.error(`[runner ${config.runnerId}] data directory unavailable: ${(error as Error).message}`);
  process.exit(1);
}
if (resolve(requestedDataDir) !== resolve(dataDirLease.dataDir)) {
  log(`using isolated runner state at ${dataDirLease.dataDir}; prior owner state remains untouched`);
}
config.dataDir = dataDirLease.dataDir;
// Runtime containment is selected before provider-HOME acquisitions; staging can use the owned
// runner data directory when the temporary filesystem is noexec. This never moves the runner.
process.once("exit", dataDirLease.release);
// #3276: a config-less runner (an SSH Machine) publishes provider accounts in its own leased data
// directory, never in a runner.config.json in the SSH account's shared HOME. A runner with a
// config file, explicit or default, keeps publishing to that file.
let providerAccountsConfigPath = parsed.configPath;
if (configLess) {
  try {
    const opened = openConfigLessProviderAccounts(config.dataDir);
    providerAccountsConfigPath = opened.path;
    config.providerAccounts = opened.providerAccounts;
  } catch (error) {
    console.error(`[runner ${config.runnerId}] ${(error as Error).message}`);
    process.exit(1);
  }
}
// The data-directory lease binds these private records to the attested runner/control plane.
// No new provider or HOME work exists yet, and no socket can admit an agent recovery request.
const providerProcesses = new ProviderProcessOwnership(join(config.dataDir, "provider-processes-v1"), config.runnerId);
const providerRetirement = await providerProcesses.recover();
log(JSON.stringify({ event: "provider_startup_retirement", ...providerRetirement }));
const containment = providerContainmentIdentity(config.dataDir);
if (process.env.WOLLIPOG_SSH_REQUIRE_CGROUP === "1" && !containment) {
  console.error("[runner] ssh_launch_failed reason=containment-unavailable; verify delegated cgroup v2 support before reconnecting; preserve existing ownership evidence");
  process.exit(1);
}
if (dataDirLease.migratedLegacyDataDir) {
  log(`claimed legacy data directory ${config.dataDir} after explicit --adopt-legacy-data-dir authorization`);
}
const stagedRunnerCredential = stageRunnerCredentialFile(
  config.dataDir,
  config.token,
  runnerDataIdentity,
);
const runnerCredentialFile = stagedRunnerCredential.activePath;
const sandboxHidesGuardState = config.executionIsolation.mode === "bwrap" ||
  config.executionIsolation.mode === "seatbelt";
const claudeHookHost = {
  ...defaultClaudeHookHost(),
  configDir: claudeHookRunnerConfigDir(config.dataDir, config.runnerId),
  // Where the runner sandboxes nothing, the manager policy hook's credential and circuit are kept
  // in runner memory and its events relayed over the session's abstract socket (#1472); under
  // bwrap and Seatbelt the hook keeps its files, which the mask grants back to it (#1447).
  managerHookRelay: !sandboxHidesGuardState && process.platform === "linux",
};
const agentControlHost = defaultAgentControlHost(config.dataDir);
// A pending credential must never hold an outage-time mutation for a future connection.
let tunnelConnection: AbortController | undefined;
const connectionSignal = tunnel ? () => {
  if (registered && ws?.readyState === WebSocket.OPEN && tunnelConnection) return tunnelConnection.signal;
  return AbortSignal.abort(new Error(TUNNEL_UNREACHABLE));
} : undefined;
const relay: import("./agent-control-relay.js").AgentControlRelayHandler = connectionSignal
  ? (id, request, signal) => relayAgentControlRequest(id, request, signal, fetch, connectionSignal())
  : relayAgentControlRequest;
const agentControlRelays = new AgentControlRelaySockets(relay);
/** Assistant thread proxies (#4663): each holds its thread credential in this process only. */
const assistantProxies = new AssistantProxies({
  connectionSignal,
  // Kept in the hook state directory, which every sandboxed launch hides from other sessions.
  configDir: claudeHookHost.configDir,
  credentialRejected: (sessionId, rejected) => sessions.setAssistantToolsUnavailable(sessionId, rejected),
  register: (sessionId, tokenHash) => {
    if (ws && ws.readyState === WebSocket.OPEN && registered) sendUp({ type: "assistant_credential", sessionId, tokenHash });
  },
});
const resendAssistantRegistrations = () => {
  if (!ws || ws.readyState !== WebSocket.OPEN || !registered) return;
  for (const { sessionId, tokenHash } of assistantProxies.pendingRegistrations()) {
    sendUp({ type: "assistant_credential", sessionId, tokenHash });
  }
};
// The same relay through FIFOs, for a CLI inside a provider sandbox that refuses every socket
// (#3270). Measured only against Codex's Linux sandbox, so other hosts keep the loopback relay.
const agentControlFifoRelays = process.platform === "linux"
  ? new AgentControlFifoRelays(agentControlFifoRelayBase(agentControlHost.configDir), relay)
  : undefined;
sweepClaudeHookFiles(claudeHookHost.configDir);
// Verdict sockets (#1336). A runner that sandboxes its providers serves a path socket inside the
// hidden hook state directory. One that does not (`provider` mode) serves an abstract-namespace
// socket on Linux and answers from its own memory; elsewhere the guard reads its file as before.
const guardSockets = new ManagedWorktreeGuardSockets(claudeHookHost.configDir);

async function providerAgentControlRelay(
  meta: Pick<SessionMeta, "sessionId" | "context" | "executionTarget">,
): Promise<{ providerRelayEndpoint?: string; providerRelayFifo?: string }> {
  if (!runnerSupportsProtocol(controlPlaneProtocolVersion, "sessionAgentControl") ||
      config.executionIsolation.mode !== "provider" || meta.context.kind !== "native" ||
      (meta.executionTarget && meta.executionTarget.adapter !== "host")) {
    await Promise.all([agentControlRelays.close(meta.sessionId), agentControlFifoRelays?.close(meta.sessionId)]);
    return {};
  }
  const providerRelayEndpoint = await agentControlRelays.ensure(meta.sessionId);
  // Optional: without it the CLI keeps the loopback relay, and the guidance stops offering the CLI
  // where a provider sandbox would refuse that.
  const providerRelayFifo = await agentControlFifoRelays?.ensure(meta.sessionId).catch((error: unknown) => {
    log(`agent control ${meta.sessionId}: FIFO relay unavailable (${errText(error)})`);
    return undefined;
  });
  return { providerRelayEndpoint, ...(providerRelayFifo ? { providerRelayFifo } : {}) };
}

/**
 * The abstract verdict socket for a launch the runner does not sandbox, proven once per address by
 * running the real sidecar against it. `undefined` means the guard keeps reading its protections
 * file, exactly as before this existed. The address is never logged.
 */
/** Once the sidecar binary has been proven end-to-end against a live abstract socket in this
 * runner process, subsequent unsandboxed sessions verify their own live abstract socket over
 * direct IPC (<1ms) instead of paying a fresh Node/tsx sidecar cold-start on every launch.
 * Keyed by resolved executable + script file identity so replacing the sidecar at the same path
 * forces a fresh full sidecar probe. */
let provenUnsandboxedGuardLaunchKey: string | null = null;
let unsandboxedGuardWarmup: Promise<void> | null = null;

function statFileIdentity(path: string): string | null {
  try {
    const resolved = realpathSync(path);
    const s = statSync(resolved, { bigint: true });
    return `${resolved}:${s.dev}:${s.ino}:${s.mtimeNs}:${s.size}`;
  } catch {
    return null;
  }
}

function unsandboxedGuardLaunchIdentity(
  launch: { command: string; args: readonly string[] },
  host: { isSea: boolean; scriptPath?: string },
): string | null {
  const commandId = statFileIdentity(launch.command);
  if (!commandId) return null;
  const scriptId = !host.isSea && host.scriptPath ? statFileIdentity(host.scriptPath) : "";
  if (scriptId === null) return null;
  return [commandId, scriptId, ...launch.args].join("\u0000");
}

/**
 * Eagerly prove the unsandboxed guard sidecar binary once in the background after runner startup
 * so the very first session launch skips the cold sidecar spawn and uses direct IPC (<1ms) to
 * verify its live per-session verdict socket.
 */
function warmUnsandboxedGuardLaunch(): Promise<void> {
  if (sandboxHidesGuardState || process.platform !== "linux") return Promise.resolve();
  if (unsandboxedGuardWarmup) return unsandboxedGuardWarmup;
  const launch = runnerReentryCommand(claudeHookHost, MANAGED_WORKTREE_GUARD_MODE);
  const launchKey = unsandboxedGuardLaunchIdentity(launch, claudeHookHost);
  if (!launchKey || provenUnsandboxedGuardLaunchKey === launchKey) return Promise.resolve();
  const probeSessionId = `warmup_${randomUUID().replaceAll("-", "")}`;
  unsandboxedGuardWarmup = (async () => {
    try {
      const address = await guardSockets.ensure(probeSessionId, "abstract");
      seedManagedWorktreeGuardMemory(probeSessionId, []);
      const protectionsFile = claudeHookSessionProtectionsPath(claudeHookHost.configDir, probeSessionId);
      const verdict = await verifyManagedWorktreeGuardInSandbox({
        launch,
        protectionsFile,
        socketPath: address,
      }, "unsandboxed", process.cwd(), 20_000);
      if (verdict.ok) provenUnsandboxedGuardLaunchKey = launchKey;
    } catch {
      // Best-effort warmup only; the first live session will prove synchronously if needed.
    } finally {
      await guardSockets.close(probeSessionId).catch(() => {});
      removeClaudeHookFiles(probeSessionId, claudeHookHost.configDir);
      unsandboxedGuardWarmup = null;
    }
  })();
  return unsandboxedGuardWarmup;
}

const codexGuardSlotPool = new CodexGuardSlotPool({ log });

async function memoryGuardSocket(
  meta: Pick<SessionMeta, "sessionId" | "context" | "executionTarget" | "worktreePath" | "repoPath">,
  protections: () => readonly ManagedWorktreeProtection[],
  preferredAbstractAddress?: string,
  protectionsFileOverride?: string,
): Promise<string | undefined> {
  if (sandboxHidesGuardState || process.platform !== "linux" || meta.context.kind !== "native" ||
      (meta.executionTarget && meta.executionTarget.adapter !== "host")) return undefined;
  try {
    if (unsandboxedGuardWarmup) await unsandboxedGuardWarmup;
    const address = await guardSockets.ensure(meta.sessionId, "abstract", preferredAbstractAddress);
    if (guardSockets.isProven(meta.sessionId, address)) return address;
    // The probe is refused only after the runner has loaded this session's list, so the list has
    // to exist first. It is the live one, which provisioning is about to set again anyway.
    seedManagedWorktreeGuardMemory(meta.sessionId, protections());
    const launch = runnerReentryCommand(claudeHookHost, MANAGED_WORKTREE_GUARD_MODE);
    const launchKey = unsandboxedGuardLaunchIdentity(launch, claudeHookHost);
    const protectionsFile = protectionsFileOverride ?? claudeHookSessionProtectionsPath(claudeHookHost.configDir, meta.sessionId);
    const cwd = meta.worktreePath ?? meta.repoPath;
    const verdict = launchKey !== null && provenUnsandboxedGuardLaunchKey === launchKey
      ? await verifyManagedWorktreeGuardSocketDirect(address, protectionsFile, cwd, 5_000)
      : await verifyManagedWorktreeGuardInSandbox({
          launch,
          protectionsFile,
          socketPath: address,
        }, "unsandboxed", cwd, 20_000);
    if (verdict.ok) {
      if (launchKey !== null) provenUnsandboxedGuardLaunchKey = launchKey;
      guardSockets.markProven(meta.sessionId, address);
      return address;
    }
    log(`Managed worktree guard ${meta.sessionId}: verdict socket self-test failed (${withoutGuardSocketName(verdict.reason)}); the guard reads its file`);
  } catch (error) {
    log(`Managed worktree guard ${meta.sessionId}: verdict socket unavailable (${withoutGuardSocketName(errText(error))}); the guard reads its file`);
  }
  return undefined;
}

/** A failed bind spells the abstract name out in its message; the runner log must not (review CR-1.2). */
function withoutGuardSocketName(text: string): string {
  return text.replace(/wollipog-guard-[A-Za-z0-9_-]+/gu, "<verdict socket>");
}
sweepAgentControlFiles(agentControlHost.configDir);

const runnerHostname = hostname();
const sessionNamingCustomModel = new RunnerSessionNamingCustomModel(resolve(config.dataDir, "session-naming"));
const containerTargets = new ContainerTargetRegistry(config.runnerId, runnerHostname, config.containerTargets);
const cloudTargets = new CloudTargetRegistry(config.runnerId, runnerHostname, config.cloudTargets);
// Refuse unfinished legacy work before constructing any provider/session managers.
assertLegacyReviewsDrained(config.dataDir);
// Configured Workspaces removed in Wollipog stay removed (#4123); nothing below sees them.
const workspaceRemovals = new WorkspaceRemovals(config.dataDir, log);
for (const workspace of workspaceRemovals.apply(config.workspaces)) {
  log(`workspace ${workspace.id} (${workspace.path}) is configured but was removed in Wollipog; delete its entry from ${workspaceRemovals.file} to restore it`);
}

const configuredAgentDefinitions = config.agents.map((a) => {
  const driver = a.driver ?? "acp";
  // Git Bash is a non-secret native-provider prerequisite. Project only that one resolved value
  // into runner-local metadata so Windows readiness can honor literal/fromEnv agent config while
  // all credentials remain redacted from discovery and the control plane.
  const projectedEnv = projectAgentDiscoveryEnvironment(a);
  return agentWithDefaultProviderAccount({
    id: a.id,
    name: a.name,
    command: a.command,
    args: a.args ?? [],
    env: projectedEnv,
    // env is redacted above, so the discovery merge cannot see a configured OPENAI_API_KEY.
    // Carry the non-secret fact that auth is configured (literal or fromEnv) as an auth
    // assertion, or the auth gate would disable a deliberately API-keyed Codex whose
    // ~/.codex/auth.json is absent.
    ...((driver === "codex" || driver === "codex-app-server") && a.env && "OPENAI_API_KEY" in a.env
      ? { authStatus: "authenticated" as const, codexBillingSource: "api" as const }
      : {}),
    driver,
    ...(driver === "acp" ? { acpTransport: "stdio" as const } : {}),
    context: a.context ?? { kind: "native" as const },
    capabilities: capabilitiesFor(driver),
    source: "config" as const,
  }, a);
});
const metadata: RunnerMetadata = {
  runnerId: config.runnerId,
  hostname: runnerHostname,
  os: detectOs(),
  version: VERSION,
  // Pre-discovery config rows go out verbatim so live discovery can still authoritatively
  // fill availability and capabilities; supported native agents gain the runner-owned preset.
  agents: withOrchestratorAdditiveRole(
    withOrchestratorPreset(configuredAgentDefinitions, { isolationMode: config.executionIsolation.mode }),
  ),
  providerAccounts: config.providerAccounts.map((account) => providerAccountDefinition(account)),
  providerLogins: [],
  workspaces: config.workspaces.map((w) => ({
    id: w.id,
    name: w.name,
    path: w.path,
    ...(config.features.acpAdditionalDirectories && w.additionalDirectoryGrants?.length
      ? { additionalDirectoryGrants: w.additionalDirectoryGrants }
      : {}),
  })),
  runtime: {
    antigravityCampaignBroker: campaignBrokerHostReadiness(config.executionIsolation.network),
    campaignLaunchInspection: { version: 4 },
    dataDir: config.dataDir,
    worktreeRoot: resolve(config.dataDir, "worktrees"),
    worktreePorts: {
      ...config.worktreePorts,
      capacity: Math.floor(
        (config.worktreePorts.end - config.worktreePorts.start + 1) / config.worktreePorts.blockSize,
      ),
    },
    maxConcurrentSessions: config.maxConcurrentSessions,
    admission: config.admission,
    executionIsolation: config.executionIsolation,
    // #3719: the control plane offers import only on hosts that report this.
    ...(providerCredentialImportHostSupported() ? { providerCredentialImport: { version: 1 as const, providers: ["codex" as const] } } : {}),
  },
  sessionNamingCustomModel: sessionNamingCustomModel.status(),
};

// Configured agents are the baseline; discovery augments them (config wins on conflict).
const configAgents = metadata.agents;
let harnessInstallationChoices: HarnessInstallationChoice[] | null = null;
let automaticAccountSwitchConfigurationSynchronized = false;
let harnessSelectionGeneration = 0;
const acpAuthStatus = new Map<string, AcpAuthRuntime>();
const freshSafeWslLaunches = new Set<string>();

function safeWslLaunchKey(value: Pick<AgentDefinition, "command" | "args" | "driver" | "context">): string | null {
  if (value.context?.kind !== "wsl") return null;
  return JSON.stringify([value.context.distro, value.driver ?? "acp", value.command, ...(value.args ?? [])]);
}

/** Never advertise secret environment data or an orchestration preset
 * to a control plane that cannot enforce its credential boundary. */
function agentsForControlPlane() {
  return withMediaReviewerCapabilities(projectOrchestratorPresetForPeer(metadata.agents.map((agent) =>
    projectProviderAccountReadinessForPeer(invalidateStaleNativeInstallation(agent),
      runnerSupportsProtocol(controlPlaneProtocolVersion, "providerAccountReadiness"))), {
    controlPlaneProtocolVersion,
    isolationMode: config.executionIsolation.mode,
  }).filter((agent) =>
    agent.driver !== "pi" || runnerSupportsProtocol(controlPlaneProtocolVersion, "piHarness"))
    .map((agent) => {
      // Account labels are personal display data. Keep Claude's discovery value runner-local and
      // publish it only through the principal-scoped subscription-usage snapshot.
      return {
        ...agent,
        // Pi bridge attestation authorizes runner-local launch construction; do not persist the
        // local implementation marker as if a future runner could inherit it. What the control
        // plane needs from it travels instead as `capabilities.orchestratorAdditive`, which the
        // spreads below must preserve — clearing this field while the consumer still read it is
        // what made the additive Pi Orchestrator unreachable from the dialog (#1294).
        piAgentControl: undefined,
        env: {},
        ...(agent.claudeCode
          ? { claudeCode: claudeCodeCapabilitiesForControlPlane(agent.claudeCode) }
          : {}),
        ...((!runnerSupportsProtocol(controlPlaneProtocolVersion, "sessionOrchestration") ||
          ((agent.context?.kind ?? "native") === "wsl" &&
            (!runnerSupportsProtocol(controlPlaneProtocolVersion, "wslSafeLauncher") ||
              agent.wslAgentControl?.safeLauncherProtocolVersion !== 1 ||
              config.executionIsolation.mode !== "bwrap"))) && agent.capabilities
          // Narrows only the coupled-preset advertisement. `orchestratorAdditive` rides the spread
          // untouched: it is a separate attestation, and this branch is about the preset alone.
          ? { capabilities: { ...agent.capabilities, permissionModes: agent.capabilities.permissionModes?.filter((mode) => mode !== "orchestrator") } }
          : {}),
      };
    }));
}

/** #1321: the paced-video contract is advertised only for a native Claude Code agent whose
 * media-only reviewer was re-proven at this registration (pinned CLI, dedicated key, namespace),
 * and only to a control plane at the private media floor. It is never live validation. */
function withMediaReviewerCapabilities<T extends AgentDefinition>(agents: T[]): T[] {
  if (!controlPlaneProtocolVersion || controlPlaneProtocolVersion < PACED_VIDEO_REVIEW_MIN_PROTOCOL) return agents;
  return agents.map((agent) => {
    const attestation = mediaReviewerAdvertisement.attestation(agent.id);
    return attestation && agent.driver === "claude-code" && (agent.context?.kind ?? "native") === "native" && agent.capabilities
      ? { ...agent, capabilities: { ...agent.capabilities,
          pacedVideoReviewContract: { id: PACED_VIDEO_REVIEW_CONTRACT_ID, revision: 1 as const }, mediaReviewerAttestation: attestation } }
      : agent;
  });
}

const providerAccountAuthStatus = new Map<string, ProviderAccountDefinition["authStatus"]>();
const providerAccountReadiness = new Map<string, NonNullable<ProviderAccountDefinition["providerReadiness"]>>();
/** How each account's provider status check says it bills, from its latest probe (#4353). */
const providerAccountBilling = new Map<string, import("@wollipog/protocol").ProviderAccountBilling>();
/** Assigned once the session store opens; an inventory sent before then has no cooldowns to report. */
let providerAccountSessionStore: ProviderAccountCooldownStore | undefined;

function projectedProviderAccounts(): ProviderAccountDefinition[] {
  // A v225 control plane sees each account's profile and its access; an older one never sees a
  // profile-bearing account, which it could not use (#3239).
  return providerProfileGrants.project(config.providerAccounts, (account) => ({
    id: account.id,
    label: account.label,
    provider: account.provider,
    ...(providerAccountReadiness.has(account.id) ? { providerReadiness: providerAccountReadiness.get(account.id)! } : {}),
    // A credential marker is not an authentication check (keyrings and busy homes differ).
    authStatus: providerAccountAuthStatus.get(account.id) ?? "unknown",
    ...(providerAccountBilling.has(account.id) ? { billing: providerAccountBilling.get(account.id)! } : {}),
  }));
}

const { forSelection: providerAccountsForControlPlane, forUsage: providerAccountsForUsage } =
  providerAccountInventories(projectedProviderAccounts, (accountIds, now, preloadedSessions) =>
    sessionStoreProviderAccountCooldowns(providerAccountSessionStore, accountIds, now, preloadedSessions));

/** Re-send the account inventory after a profile change; before discovery completes the next
 * discovery result carries it, and an early agents_updated would read as "discovery done". */
function publishProviderAccountInventory(): void {
  if (!discoveryDone) return;
  sendUp({ type: "agents_updated", runnerId: config.runnerId, agents: agentsForControlPlane(), providerAccounts: providerAccountsForControlPlane(), editors: metadata.editors });
}

/** Resolve exact configured/discovered agent env at the last responsible moment. */
function runnerLocalAgentEnv(agentId: string | null, driver: AgentDriverKind, context: AgentContext): Record<string, string> {
  const exact = agentId ? metadata.agents.find((agent) => agent.id === agentId) : undefined;
  const configured = agentId ? config.agents.find((agent) => agent.id === agentId) : undefined;
  if (configured) return resolveRunnerLocalAgentEnvironment(configured, exact?.env);
  return { ...(exact?.env ?? resolveAdoptionLaunch(driver, context)?.env ?? {}) };
}

/** The runner-local agent environment a session launch starts from (see `prepareLaunch`). */
function sessionAgentEnvironment(meta: SessionMeta): Record<string, string> {
  return meta.adopted && !meta.agentId
    ? adoptedLaunchEnvironment(meta)
    : runnerLocalAgentEnv(meta.agentId, meta.driver, meta.context);
}

/** Native adopted rows retain the recorded launch command across later selection changes. */
function adoptedLaunchEnvironment(meta: Pick<SessionMeta, "command" | "args" | "driver" | "context">): Record<string, string> {
  const exact = metadata.agents.find((agent) =>
    (agent.driver ?? "acp") === meta.driver &&
    agentContextKey(agent.context) === agentContextKey(meta.context) &&
    agent.command === meta.command &&
    JSON.stringify(agent.args ?? []) === JSON.stringify(meta.args));
  return { ...(exact?.env ?? {}) };
}

function resolveAdoptionLaunch(driver: AgentDriverKind, context: AgentContext) {
  return harnessInstallationChoices === null
    ? null
    : resolveLaunchForDriver(metadata.agents, driver, context, harnessInstallationChoices, () => {
        void runDiscovery(false, false).catch((error) =>
          log(`harness rediscovery after adoption target change failed: ${errText(error)}`));
      });
}

let authorizeSubscriptionUsageProbe: SubscriptionUsageManagerOptions["authorizeProbe"];

const subscriptionUsage = new SubscriptionUsageManager({
  runnerId: config.runnerId,
  agents: () => metadata.agents,
  selectionReady: () => harnessInstallationChoices !== null,
  installationChoices: () => harnessInstallationChoices ?? [],
  // A profile this control plane is not granted cannot be probed; skip it rather than fail.
  // Usage sources never read selection cooldowns, so keep them off SessionStore scans (#5371).
  providerAccounts: providerAccountsForUsage,
  resolveProviderAccountAgent: (account, supportedDrivers, agents) => {
    const configured = config.providerAccounts.find((candidate) => candidate.id === account.id);
    return configured
      ? agentForProviderAccount(agents, configured, supportedDrivers)
      : undefined;
  },
  resolveEnv: (agentId, driver, context, providerAccountId) => {
    const env = runnerLocalAgentEnv(agentId, driver ?? "acp", context);
    const account = config.providerAccounts.find((candidate) => candidate.id === providerAccountId);
    if (account) Object.assign(env, providerAccountEnvironment({
      provider: account.provider,
      credentialHome: account.directory,
    }));
    return env;
  },
  usesDiscoveredClaudeAccount: (agent) => {
    const configured = config.agents.find((candidate) => candidate.id === agent.id);
    if (!configured?.env) return true;
    // The discovery auth probe runs in the context-default credential scope. If this agent selects
    // another credential home or credential source, omitting the label is safer than attributing
    // the default account to usage produced by the configured source.
    return ![
      "HOME",
      "USERPROFILE",
      "CLAUDE_CONFIG_DIR",
      "CLAUDE_CODE_OAUTH_TOKEN",
      "ANTHROPIC_API_KEY",
      "ANTHROPIC_AUTH_TOKEN",
      "ANTHROPIC_BASE_URL",
      "CLAUDE_CODE_USE_BEDROCK",
      "CLAUDE_CODE_USE_VERTEX",
    ].some((name) => Object.prototype.hasOwnProperty.call(configured.env, name));
  },
  authorizeProbe: (agent, env, sourceId) => {
    if (!authorizeSubscriptionUsageProbe) {
      throw new Error("subscription usage probe authorization is not initialized");
    }
    return authorizeSubscriptionUsageProbe(agent, env, sourceId);
  },
  resolveSubscriptionIdentity: readSubscriptionIdentity,
  claudeRefreshEnabled: () => runnerSupportsProtocol(controlPlaneProtocolVersion, "claudeSubscriptionUsageRefresh"),
  antigravityEnabled: () => runnerSupportsProtocol(controlPlaneProtocolVersion, "antigravitySubscriptionUsage"),
  antigravityPlanTier: () => antigravitySetup.planTier(),
  antigravityLaunchTarget: () => antigravitySetup.launchableTarget(),
  acquireAntigravityLaunch: () => antigravitySetup.acquireLaunchTarget(),
  onAntigravityTargetChanged: () => recheckChangedAntigravity(),
  onAntigravityUnauthenticated: () => updateAgentAuthStatus(ANTIGRAVITY_AGENT_ID, { status: "unauthenticated" }),
  onTargetChanged: () => {
    void runDiscovery(false, false).catch((error) =>
      log(`harness rediscovery after usage target change failed: ${errText(error)}`));
  },
  publish: (snapshot) => {
    if (runnerSupportsProtocol(controlPlaneProtocolVersion, "subscriptionUsage")) {
      sendUp({ type: "subscription_usage_updated", snapshot });
    }
  },
  log,
});

function updateAgentAuthStatus(agentId: string, update: AcpAuthRuntime): void {
  // A session found the shared Antigravity sign-in gone: check the setup again, so New Session
  // and Connections say sign-in is needed rather than offering a session that cannot start.
  if (agentId === ANTIGRAVITY_AGENT_ID && update.status === "unauthenticated" && !configuredAgentIds.has(agentId)) {
    const signedOutAt = Date.now();
    antigravitySignedOutAt = signedOutAt;
    // A check already in flight may have probed access before this report; then one more check
    // probes it afresh, so the sign-out stands until a probe made after it says otherwise.
    void antigravitySetup.check().then((setup) => {
      const observed = antigravitySetup.accessObservedAt();
      if (setup.status === "ready" && observed !== undefined && observed <= signedOutAt) void antigravitySetup.check();
    }, () => {});
  }
  const prior = acpAuthStatus.get(agentId) ?? {};
  if (
    (update.status === undefined || prior.status === update.status) &&
    (update.capabilities === undefined || sameAcpCapabilities(prior.capabilities, update.capabilities))
  ) return;
  acpAuthStatus.set(agentId, { ...prior, ...update });
  // Native provider status is credential-scope specific (custom homes/env and execution context);
  // it must not disable or enable the runner-wide agent catalog. ACP status is agent-global and is
  // the only runtime status projected by overlayAcpAuthStatus.
  metadata.agents = overlayAcpAuthStatus(metadata.agents, acpAuthStatus);
  sendUp({
    type: "agents_updated",
    runnerId: config.runnerId,
    agents: agentsForControlPlane(),
    editors: metadata.editors,
  });
}

function sameAcpCapabilities(
  left: AcpAuthRuntime["capabilities"],
  right: AcpAuthRuntime["capabilities"],
): boolean {
  return JSON.stringify(left) === JSON.stringify(right);
}

let ws: WebSocket | null = null;
let controlPlanePeerRefused = false;
let registered = false;
let backgroundSessionCatchUp = false;
let parkDisconnected: ReturnType<typeof setInterval> | undefined;
let controlPlaneProtocolVersion: number | null = null;
let republishWindow: ProcessingWindow | null = null;
let policyHookRegistrationGeneration = 0;
const registerPolicyHookCredential = (sessionId: string, tokenHash: string) => {
  if (backgroundPolicies?.offline(sessionId)) {
    markClaudeHookCredentialReady(claudeHookHost.configDir, sessionId, tokenHash, true);
    return;
  }
  sendUp({ type: "policy_hook_credential", sessionId, tokenHash });
};
/** Re-send every current policy-hook registration still unacknowledged after `minAgeMs`. A frame
 * lost in a reconnect is otherwise never sent again, and every hook call from that provider then
 * fails its acknowledgement fence, as Agent Control's did before #1841. */
const resendPolicyHookRegistrations = (minAgeMs: number) => {
  if (!ws || ws.readyState !== WebSocket.OPEN || !registered) return;
  // A control plane that predates the hook transport cannot answer; a newer one gets them later.
  if ((controlPlaneProtocolVersion ?? 0) < CLAUDE_HOOK_PROTOCOL_VERSION) return;
  for (const { sessionId, tokenHash } of policyHookRegistrationsToResend(minAgeMs)) {
    registerPolicyHookCredential(sessionId, tokenHash);
  }
};
const registerAgentControlCredential = (sessionId: string, tokenHash: string, recovery?: "reconnect" | "refused") => {
  if (recovery) {
    // Never let an older peer treat a check as an unconditional replacement.
    if (!registered || !runnerSupportsProtocol(controlPlaneProtocolVersion, "agentControlRecovery")) return;
    if (recovery === "refused") {
      const meta = store.readMeta(sessionId);
      if (meta && sessions.liveSessionIds().includes(sessionId)) {
        sendUp({ type: "session_runtime_updated", snapshot: sessions.snapshotForControlPlane(meta) });
      }
    }
  }
  sendUp({ type: "agent_control_credential", sessionId, tokenHash, recovery });
};
const pendingAgentControlRegistrations = new Map<string, {
  resolve: () => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}>();
const agentControlRegistrationKey = (sessionId: string, tokenHash: string) => `${sessionId}\0${tokenHash}`;
/** Re-send every current Agent Control registration still unacknowledged after `minAgeMs` (#1841).
 * A frame lost in a reconnect is otherwise never sent again, and every relayed request from that
 * provider then waits out the acknowledgement fence. Only a registered socket can carry them; the
 * next registration replays whatever is still due. */
const resendAgentControlRegistrations = (minAgeMs: number) => {
  if (!ws || ws.readyState !== WebSocket.OPEN || !registered) return;
  for (const { sessionId, tokenHash, recovery } of agentControlRegistrationsToResend(minAgeMs)) {
    registerAgentControlCredential(sessionId, tokenHash, recovery);
  }
};
const registerAgentControlCredentialAndWait = (sessionId: string, tokenHash: string): Promise<void> => {
  const key = agentControlRegistrationKey(sessionId, tokenHash);
  if (pendingAgentControlRegistrations.has(key)) {
    return Promise.reject(new Error("duplicate Agent Control credential registration"));
  }
  return new Promise<void>((resolvePromise, reject) => {
    const timer = setTimeout(() => {
      pendingAgentControlRegistrations.delete(key);
      reject(new Error("Agent Control credential was not acknowledged within 10 seconds"));
    }, 10_000);
    timer.unref?.();
    pendingAgentControlRegistrations.set(key, { resolve: resolvePromise, reject, timer });
    try { registerAgentControlCredential(sessionId, tokenHash); }
    catch (error) {
      clearTimeout(timer);
      pendingAgentControlRegistrations.delete(key);
      reject(error as Error);
    }
  });
};
/** #3719: the runner user's own Codex HOME, as its native Codex agents inherit it: their
 * `CODEX_HOME`, else `~/.codex` under their HOME (the lease then covers that HOME). Undefined when
 * the native Codex agents disagree, since the source must be one unambiguous HOME. */
function defaultCodexImportSource(): ProviderCredentialImportSourceHome | undefined {
  const agents = metadata.agents.filter((agent) => (agent.context?.kind ?? "native") === "native" &&
    (agent.driver === "codex" || agent.driver === "codex-app-server"));
  const sources = (agents.length ? agents.map((agent) => ({ ...process.env, ...runnerLocalAgentEnv(agent.id, agent.driver ?? "codex", { kind: "native" }) }))
    : [{ ...process.env }]).map((env): ProviderCredentialImportSourceHome => env.CODEX_HOME
    ? { home: resolve(env.CODEX_HOME), layout: "codex_home" }
    : { home: resolve(env.HOME || homedir()), layout: "user_home" });
  const keys = new Set(sources.map((source) => `${source.layout}\u0000${source.home}`));
  return keys.size === 1 ? sources[0] : undefined;
}
/** Google Antigravity setup (#4780). The access check opens an ACP session with the runner's
 * Google sign-in, so it runs at runner start, on a person's Check Again or sign-in, and when a
 * session finds the sign-in gone: never on periodic discovery or Rediscover, which the Assistant
 * may also send. A settled setup also decides Antigravity's New Session row (#4779). */
const antigravitySetup = new AntigravitySetupSupervisor({
  dataDir: config.dataDir,
  log,
  onUpdate: (setup, modelEfforts) => {
    // The register frame carries the latest setup, so registration stores it atomically: nothing
    // later in the registration handler (session recovery, say) can leave it unpublished. The peer's
    // version is unknown when it is sent, so it carries the v403 shape every peer accepts; the
    // registration republish then sends the managed install fields to a v404 peer.
    metadata.antigravitySetup = antigravitySetupForControlPlane(setup, false);
    if (registered && runnerSupportsProtocol(controlPlaneProtocolVersion, "antigravitySetup")) {
      sendUp({ type: "antigravity_setup_updated", runnerId: config.runnerId, setup: antigravitySetupForPeer(setup) });
    }
    publishAntigravityAgent(setup, modelEfforts);
  },
});
metadata.antigravitySetup = antigravitySetupForControlPlane(antigravitySetup.current(), false);
/** On `registered`: the register frame carried the setup as it was then, and its frames are
 * connection-local, so the current setup goes up once more in case it changed before the reply. */
function publishAntigravitySetupOnRegistration(): void {
  if (!runnerSupportsProtocol(controlPlaneProtocolVersion, "antigravitySetup")) return;
  sendUp({ type: "antigravity_setup_updated", runnerId: config.runnerId, setup: antigravitySetupForPeer(antigravitySetup.current()) });
}
/** A control plane before v404 refuses the managed install fields, so they are left out for it. */
function antigravitySetupForPeer(setup: ReturnType<AntigravitySetupSupervisor["current"]>) {
  return antigravitySetupForControlPlane(setup, runnerSupportsProtocol(controlPlaneProtocolVersion, "antigravityManagedInstall"),
    runnerSupportsProtocol(controlPlaneProtocolVersion, "verifiedHarnessReleases"));
}
const providerCredentialImportSupported = providerCredentialImportHostSupported();
/** The executable an Antigravity launch runs and its credential context (#4779): the setup's
 * checked copy, managed or on PATH, with the managed copy's self-updater off. */
function antigravityLaunchContext(): ReturnType<AntigravitySetupSupervisor["credentialContext"]> {
  return antigravitySetup.launchTarget()?.context ?? antigravitySetup.credentialContext();
}
/** Antigravity's New Session row from the last settled setup. A check in progress keeps the row
 * it replaces, so New Session does not flicker while a person checks again. */
let antigravityAgentRow: AgentDefinition | null = null;
/** Key of the last committed launchable Antigravity generation published to subscription usage. */
let antigravityLaunchableKey: string | null = null;
/** When a session last reported the shared Antigravity sign-in gone. */
let antigravitySignedOutAt: number | undefined;
const configuredAgentIds = new Set(config.agents.map((agent) => agent.id));
function recheckChangedAntigravity(): void {
  void antigravitySetup.check().catch((error) =>
    log(`Google Antigravity setup re-check after executable change failed: ${errText(error)}`));
}
/** Suggested follow-ups for Antigravity sessions (#5541), while the setup's row offers them. */
const antigravitySuggestions = new AntigravitySuggestions({
  dataDir: config.dataDir,
  available: () => antigravityAgentRow?.capabilities?.supportsPromptSuggestions === true,
  acquireLaunchTarget: () => antigravitySetup.acquireLaunchTarget(),
  acquireCleanupTarget: () => antigravitySetup.acquireCleanupTarget(),
  onTargetChanged: recheckChangedAntigravity,
  log,
});
function publishAntigravityAgent(setup: AntigravitySetupView, modelEfforts: AntigravityModelEfforts): void {
  // An operator's configured agent owns the id, its row and its auth status; the setup touches none.
  if (setup.status === "checking" || configuredAgentIds.has(ANTIGRAVITY_AGENT_ID)) return;
  const launchable = antigravitySetup.launchableTarget();
  const launchableKey = launchable ? `${launchable.command}\0${launchable.version ?? ""}` : null;
  const row = antigravityAgentDefinition(setup, antigravityLaunchContext(), config.executionIsolation,
    launchable !== null, modelEfforts);
  // A sign-in confirmed by a check that finished after a session's sign-out report replaces it.
  const runtime = acpAuthStatus.get(ANTIGRAVITY_AGENT_ID);
  const staleSignOut = runtime?.status !== undefined &&
    antigravitySignOutSuperseded(setup, antigravitySetup.accessObservedAt(), antigravitySignedOutAt);
  if (staleSignOut) {
    if (runtime?.capabilities) acpAuthStatus.set(ANTIGRAVITY_AGENT_ID, { capabilities: runtime.capabilities });
    else acpAuthStatus.delete(ANTIGRAVITY_AGENT_ID);
  }
  const rowChanged = staleSignOut || JSON.stringify(row) !== JSON.stringify(antigravityAgentRow);
  const launchableChanged = launchableKey !== antigravityLaunchableKey;
  if (!rowChanged && !launchableChanged) return;
  antigravityAgentRow = row;
  antigravityLaunchableKey = launchableKey;
  // Discovery rebuilds the list and adds this row itself; until it first completes, publishing
  // would send only the configured agents.
  if (!discoveryDone) return;
  if (rowChanged) {
    metadata.agents = overlayAcpAuthStatus(withAntigravityAgent(metadata.agents, row, configuredAgentIds), acpAuthStatus);
    sendUp({ type: "agents_updated", runnerId: config.runnerId, agents: agentsForControlPlane(), editors: metadata.editors });
  }
  if (runnerSupportsProtocol(controlPlaneProtocolVersion, "antigravitySubscriptionUsage")) {
    publishSubscriptionUsageInventory(false);
    if (setup.status === "ready") {
      void subscriptionUsage.refreshAntigravitySources()
        .catch((error) => log(`Google Antigravity subscription usage refresh failed: ${errText(error)}`));
    }
  }
}
/** An Antigravity session launch (after the shared preparation): the setup's current executable,
 * `agy acp`, and the setup's credential context, whose ambient credentials are dropped both from
 * the inherited environment and from anything the preparation layered on. */
async function prepareAntigravityLaunch(
  meta: SessionMeta,
): Promise<Pick<SessionLaunchPreparation, "scrubInheritedEnv" | "acpCompatibility" | "promptSuggestions" | "launchRefusal"> | undefined> {
  if (meta.agentId !== ANTIGRAVITY_AGENT_ID || configuredAgentIds.has(ANTIGRAVITY_AGENT_ID) ||
      meta.driver !== "acp" || meta.context.kind !== "native") return undefined;
  // Only what a ready check verified and its install committed, once no install, update or check
  // is running: a managed copy by its resolved generation path, never `current/agy`, which an
  // update moves before verifying its candidate. The client asks again when it spawns (below).
  const target = await antigravitySetup.verifiedLaunchTarget();
  const launch = antigravitySessionLaunch(antigravitySetup.current(), target?.context ?? antigravitySetup.credentialContext(),
    config.executionIsolation);
  // Nothing verified (a failed check, or a rejected release a rollback could not undo): refuse,
  // rather than run an executable no check passed.
  if (!target) return { launchRefusal: acpCompatibilityFailure(launch.acpCompatibility, "start")! };
  meta.command = target.command;
  meta.args = [...launch.args];
  meta.env = antigravitySessionEnvironment(meta.env, launch.scrubInheritedEnv, antigravitySetup.credentialContext(true));
  // Isolation and preparation await before the spawn, and updates can commit meanwhile: the
  // executable is resolved once more at the spawn itself, so it is always one the store keeps.
  return { scrubInheritedEnv: launch.scrubInheritedEnv, promptSuggestions: antigravitySuggestions,
    acpCompatibility: { ...launch.acpCompatibility, resolveLaunch: antigravityLaunchResolver(antigravitySetup) } };
}
const providerLoginSupervisor: ProviderLoginSupervisor = new ProviderLoginSupervisor({
  dataDir: config.dataDir,
  configPath: providerAccountsConfigPath,
  accounts: config.providerAccounts,
  agents: () => metadata.agents,
  resolveEnv: (agent) => runnerLocalAgentEnv(
    agent.id,
    agent.driver ?? "acp",
    agent.context ?? { kind: "native" },
  ),
  acquireLease: (directory, provider, cancellation) => sessions.acquireProviderLoginHome(directory, provider, cancellation),
  releaseLease: (directory) => sessions.releaseProviderHomeAfterLogin(directory),
  onUpdate: (logins) => {
    metadata.providerLogins = logins;
    if (runnerSupportsProtocol(controlPlaneProtocolVersion, "providerLogin")) {
      sendUp({ type: "provider_logins_updated", runnerId: config.runnerId, logins });
    }
  },
  onAccountAdded: (account) => {
    providerAccountAuthStatus.set(account.id, "authenticated");
    providerAccountReadiness.delete(account.id);
    sendUp({
      type: "agents_updated",
      runnerId: config.runnerId,
      agents: agentsForControlPlane(),
      providerAccounts: providerAccountsForControlPlane(),
      editors: metadata.editors,
    });
    void subscriptionUsage.refreshAccount(account.id)
      .catch(() => log("subscription usage refresh after Provider Sign-In failed"));
    // Installation probes use empty private state; readiness comes from the selected persistent
    // account, so a completed setup must refresh that separate leased observation.
    void runDiscovery(false, false).catch(() => log("discovery after Provider Sign-In failed"));
  },
  removalBlocker: (account) => {
    const agent = config.agents.find((candidate) => candidate.defaultProviderAccountId === account.id);
    return agent
      ? `Agent '${agent.id}' uses this account as its default in the runner configuration. ` +
        "Change that setting before removing the account."
      : undefined;
  },
  credentialHomeInUse: (account) => store.listSessions().some((meta) =>
    meta.providerAccountId === account.id || meta.providerCredentialHome === account.directory),
  serializeHomeRetirement: (work) => onSkillsQueue(work),
  // #3239: Add Account with this control plane's grant creates a managed profile HOME.
  profiles: {
    root: managedProviderProfileRoot(),
    // A umask-002 runner created `~/.agent-manager` group-writable. Tighten it when its group lets
    // no one else write (a proven user-private group) or the owner chose Personal Machine.
    groupWriteRepair: (uid, gid) => reviewerSecurity.policy === "personal_machine" || isUserPrivateGroup(uid, gid),
    create: async (home, provider, profileId, grantId) => {
      if (!attestation.instanceId || !providerProfileGrants.supportsProfiles()) {
        throw new Error("This control plane did not negotiate provider profiles.");
      }
      await sessions.createProviderProfile(home, provider, profileId, grantId);
      providerProfileGrants.recordCreated(profileId, grantId);
    },
    settle: createProviderProfileLoginSettlement({
      settleCreated: (profileId, grantId, recorded) => providerProfileGrants.settleCreated(profileId, grantId, recorded),
      revoke: (home, provider, profileId, grantId) => sessions.revokeProviderProfileGrant(home, provider, profileId, grantId),
      log,
    }),
  },
  // #3719: copying an existing Codex API-key sign-in into a managed profile, on supported hosts only.
  ...(providerCredentialImportSupported ? {
    imports: {
      defaultCodexHome: () => defaultCodexImportSource(),
      copyCodex: async ({ source, root, profileId, grantId }) => {
        if (!attestation.instanceId || !providerProfileGrants.supportsProfiles()) {
          throw new Error("This control plane did not negotiate provider profiles.");
        }
        await sessions.importCodexCredential(source.home, source.layout, root, profileId, grantId, source.expectedProfileId);
        providerProfileGrants.recordCreated(profileId, grantId);
      },
    },
  } : {}),
  onAccountRemoved: (account) => {
    providerAccountAuthStatus.delete(account.id);
    providerAccountReadiness.delete(account.id);
    sendUp({
      type: "agents_updated",
      runnerId: config.runnerId,
      agents: agentsForControlPlane(),
      providerAccounts: providerAccountsForControlPlane(),
      editors: metadata.editors,
    });
    publishSubscriptionUsageInventory(false);
  },
});
// The box's on-disk session store (source of truth, shared across runner instances on this box).
// This process holds the data-directory lease, so it is the one store allowed to recover a writer-lock
// guard abandoned by a process that died inside its guard section.
const store = new SessionStore(resolve(config.dataDir, "sessions"), undefined, undefined, true);
providerAccountSessionStore = store;
const backgroundPolicies = tunnel ? new BackgroundPolicies(config.dataDir, store,
  () => registered && ws?.readyState === WebSocket.OPEN) : undefined;
tunnel?.setPolicyHook((id, token, unreachable) => {
  if (!backgroundPolicies?.has(id)) return;
  const hash = createHash("sha256").update(token).digest("hex");
  if (!isCurrentPolicyHookCredential(claudeHookHost.configDir, id, hash)) {
    return () => ({ decision: "deny", reason: "Unknown policy hook credential." });
  }
  // A slow HTTP probe is not proof that the WebSocket died. While registered the
  // hook only waits. Let heartbeat or socket loss establish the outage.
  if (unreachable || backgroundPolicies.intercept(id)) return body => backgroundPolicies.hook(id, body);
}, id => !!backgroundPolicies?.has(id));
// Full Control screens resolved targets against the directories this runner knows hold
// credentials (#2940). Read on each request, so accounts added at runtime are covered.
setCampaignCredentialRoots(() => {
  const providerHomeNames = ["HOME", "CLAUDE_CONFIG_DIR", "CODEX_HOME"];
  // Agent values may defer to the runner's environment (`fromEnv`); read them as launches would.
  const agentEnv = (agent: RunnerConfig["agents"][number]) => Object.fromEntries(providerHomeNames.flatMap((name) => {
    try { const value = resolveAgentEnvironmentValue(agent, name); return value === undefined ? [] : [[name, value]]; } catch { return []; }
  }));
  const sessions = store.listSessions();
  return runnerCredentialRoots({
    dataDir: config.dataDir, worktreeRoot: resolve(config.dataDir, "worktrees"), profileRoot: managedProviderProfileRoot(),
    providerAccountDirectories: config.providerAccounts.map((account) => account.directory),
    agentEnvs: [process.env, ...config.agents.map(agentEnv), ...sessions.map((meta) => meta.env)],
    credentialHomes: sessions.flatMap((meta) => [meta.providerCredentialHome, meta.pendingProviderCredentialHome]),
    workspacePaths: [...config.workspaces, ...workspaceRemovals.writableHistory()].map((workspace) => workspace.path),
    userHome: homedir(),
  });
});
store.scrubLegacyAgentEnv((count) => log(`Could not complete session metadata cleanup in ${count} directories`));
const durableCommands = new DurableCommandStore(resolve(config.dataDir, "command-receipts"));
durableCommands.prune();
const sessionCommandReceipts = new SessionCommandReceiptStore(
  resolve(config.dataDir, "session-command-receipts"),
);
sessionCommandReceipts.prune();
const sessionNaming = new SessionNamingExecutor({
  preflight: (agent) => sessions.preflightSessionNamingExecution(agent),
  authorize: (agent, env, cwd) => sessions.prepareSessionNamingExecution(agent, env, cwd),
});
// Decision calls run under the same provider-HOME boundary as naming.
const decisionCalls = new DecisionExecutor({
  preflight: (agent) => sessions.preflightSessionNamingExecution(agent),
  authorize: (agent, env, cwd) => sessions.prepareSessionNamingExecution(agent, env, cwd),
});
// The resolver closes over `metadata`, so it always sees the LIVE agent list (discovery replaces
// metadata.agents). It's the same shared resolver as the `resumable` flag and handleAdopt — resume,
// listing, and adoption can never disagree — and it lets a read-only adopt heal once the box gains
// a matching agent (discovery finished after the adopt, or the user installed the CLI later).
const sessions: SessionManager = new SessionManager(() => {}, log, store, config.runnerId, (driver, context, agentId) =>
  agentId
    ? resolveLaunchForAgent(metadata.agents, agentId, driver, context, () => {
        void runDiscovery(false, false).catch((error) => log(`harness rediscovery after target change failed: ${errText(error)}`));
      })
    : resolveAdoptionLaunch(driver, context),
  undefined,
  config.dataDir,
  config.maxConcurrentSessions,
  updateAgentAuthStatus,
  (spec, options) => {
    const workspace = config.workspaces.find((item) => item.id === spec.workspaceId);
    const agent = config.agents.find((item) => item.id === spec.agentId);
    return resolveAcpSessionContext({
      runner: config.mcpServers,
      workspace: workspace?.mcpServers,
      agent: agent?.mcpServers,
      session: spec.acpSessionContext,
      additionalDirectoryGrants: workspace?.additionalDirectoryGrants,
      additionalDirectoriesEnabled: config.features.acpAdditionalDirectories,
      context: spec.context,
      uncappedServerInventory: options?.uncappedServerInventory,
    });
  },
  config.admission,
  config.executionIsolation,
  undefined,
  undefined,
  undefined,
  undefined,
  undefined,
  config.agents.map((agent) => agent.context ?? { kind: "native" as const }),
  async (meta, cancellation) => {
    const assertPreparationCurrent = () => {
      if (cancellation?.signal?.aborted || cancellation?.isCurrent?.() === false) {
        throw new Error("provider launch preparation was cancelled");
      }
    };
    assertPreparationCurrent();
    meta.env = sessionAgentEnvironment(meta);
    if (meta.providerCredentialHome && meta.providerAccountProvider) {
      Object.assign(meta.env, providerAccountEnvironment({
        provider: meta.providerAccountProvider,
        credentialHome: meta.providerCredentialHome,
      }));
    }
    const pluginProvider = pluginProviderForDriver(meta.driver);
    if (pluginProvider && meta.providerCredentialHome) {
      const accountHome = pluginProvider === "claude" ? meta.env.CLAUDE_CONFIG_DIR : meta.env.CODEX_HOME;
      if (meta.context.kind === "native" && accountHome &&
          (!meta.executionTarget || meta.executionTarget.adapter === "host")) {
        // Joins the caller's launch handle, which settles it on what ran under it (#3238). The
        // session's recorded profile id is expected of its account HOME (#3239).
        await sessions.acquireLaunchProviderHome(accountHome, cancellation, meta);
      }
      assertPreparationCurrent();
      if (pluginProvider === "claude") {
        try {
          inheritProviderPlugins(meta, pluginProvider);
        } catch (error) {
          // The HOME may be half-written: keep the launch reference until shutdown.
          cancellation?.providerHome?.markUnprovable();
          throw error;
        }
        log(JSON.stringify({ event: "provider_plugin_inheritance_prepared", entryPoint: "session_launch",
          sessionId: meta.sessionId, provider: pluginProvider }));
      }
    }
    // A review session (#3368) gets its provider account and nothing else: no guard, no runner
    // hooks, no Wollipog tools or credential, no plugins or prompt catalogs.
    if (meta.review) return { sessionCommandCatalogFresh: false };
    const localAgent = metadata.agents.find((candidate) => candidate.id === meta.agentId);
    // Refresh the launch capability observation instead of trusting the session's creation-time version.
    meta.agentVersion = projectMemoryAgentVersion(meta, metadata.agents);
    // A sandboxed native host launch cannot see the protections file, so its guard asks the
    // runner. No socket means no guard for that launch (and so mediation), never a file-mode guard
    // that would refuse every matched tool call.
    let managedWorktreeGuardSocket: string | null | undefined;
    if (sandboxHidesGuardState && meta.driver === "claude-code" && meta.context.kind === "native" &&
        (!meta.executionTarget || meta.executionTarget.adapter === "host")) {
      try {
        managedWorktreeGuardSocket = await guardSockets.ensure(meta.sessionId);
      } catch (error) {
        managedWorktreeGuardSocket = null;
        log(`Claude managed worktree guard ${meta.sessionId}: verdict socket unavailable (${errText(error)})`);
      }
    } else if (meta.driver === "claude-code") {
      managedWorktreeGuardSocket = await memoryGuardSocket(meta, () => sessions.managedWorktreeGuardProtections(meta));
    }
    // An Orchestrator with independent provider permissions needs the peer's protocol to launch at
    // all (#5076). Each of its registration waits shares one deadline, and a launch that runs out of
    // time releases its relays as preparation against an unknown peer always has, unless a live
    // provider of the session (an identity check's subject) still owns them.
    const additiveOrchestrator = isOrchestratorLaunch(meta) && !usesOrchestratorPresetPermissions(meta.config);
    let registrationDeadline: number | undefined;
    const registrationTiming = (): LaunchRegistrationTiming => ({
      assertCurrent: assertPreparationCurrent,
      deadline: registrationDeadline ??= launchRegistrationDeadline(),
      onTimeout: releaseRelaysUnlessLive(meta.sessionId, () => sessions.liveSessionIds(), async (sessionId) => {
        await Promise.all([agentControlRelays.close(sessionId), agentControlFifoRelays?.close(sessionId)]);
      }),
      ...(cancellation?.signal ? { signal: cancellation.signal } : {}),
    });
    if (requiresClaudeManagerHook(meta, claudeHookFeatureEnabled) && controlPlaneProtocolVersion == null) {
      sessions.noticeSessionLaunch(meta.sessionId, "Claude manager policy hooks are waiting for control-plane registration.");
      if (additiveOrchestrator) {
        await waitForLaunchRegistration(() => controlPlaneProtocolVersion != null, registrationTiming());
      } else {
        while (controlPlaneProtocolVersion == null) {
          await delay(100);
          assertPreparationCurrent();
        }
      }
    }
    const claudeHookConfig = {
      controlPlaneUrl: config.controlPlaneUrl,
      controlPlaneProtocolVersion,
      enabled: claudeHookFeatureEnabled,
      executionIsolationMode: config.executionIsolation.mode,
      onManagerHookUnavailable: (reason: string) => sessions.noticeSessionLaunch(meta.sessionId, reason),
      allowInsecureTransport,
      registerCredential: registerPolicyHookCredential,
      // The live runner-owned worktree set for this session, read immediately before installing the
      // guard (after socket/registration awaits) so worktrees created concurrently by sibling
      // sessions are never missed or overwritten. The guard is provisioned even while empty (#1303).
      managedWorktreeProtections: sessions.managedWorktreeGuardProtections(meta),
      ...(managedWorktreeGuardSocket !== undefined ? { managedWorktreeGuardSocket } : {}),
    };
    provisionClaudeHooks(meta, claudeHookConfig, log, claudeHookHost);
    let provisionedMode = meta.config.permissionMode;
    // Registration can change protocol support without changing the requested mode. Revisit the
    // provisioning decision at the next spawn boundary after every registration acknowledgement.
    let provisionedRegistration = policyHookRegistrationGeneration;
    const prepareClaudeHooks = meta.driver === "claude-code" && meta.context.kind === "native" &&
      (!meta.executionTarget || meta.executionTarget.adapter === "host") ? (sessionConfig: typeof meta.config) => {
      const current = { ...meta, config: sessionConfig, args: [...meta.args] };
      const managerRequired = requiresClaudeManagerHook(current, claudeHookFeatureEnabled);
      if (managerRequired && controlPlaneProtocolVersion == null) {
        throw new Error("Claude manager policy hooks are waiting for control-plane registration.");
      }
      if (provisionedMode !== sessionConfig.permissionMode ||
          provisionedRegistration !== policyHookRegistrationGeneration) {
        provisionClaudeHooks(current, {
          ...claudeHookConfig,
          controlPlaneProtocolVersion,
          managedWorktreeProtections: sessions.managedWorktreeGuardProtections(current),
        }, log, claudeHookHost);
        meta.args = current.args;
        meta.capabilities = current.capabilities;
        const updated = store.patchMeta(meta.sessionId, {
          args: current.args,
          capabilities: current.capabilities,
        });
        if (updated) sendUp({ type: "session_runtime_updated", snapshot: sessions.snapshotForControlPlane(updated) });
        provisionedMode = sessionConfig.permissionMode;
        provisionedRegistration = policyHookRegistrationGeneration;
      }
      return { args: meta.args, managerRequired };
    } : undefined;
    const antigravity = await prepareAntigravityLaunch(meta);
    assertPreparationCurrent();
    if (antigravity?.launchRefusal) return antigravity;
    let antigravityMcp: SessionLaunchPreparation["antigravityMcp"];
    // The peer's protocol is unknown while a replacement socket registers (#5076). An Orchestrator
    // with independent provider permissions prepares its relay and checks those permissions
    // against one registered connection, preparing again if that connection is replaced meanwhile.
    // Every other launch keeps the protocol negotiated when its relay preparation began.
    const { prepared: providerRelay, protocolVersion: launchProtocolVersion } = additiveOrchestrator
      ? await prepareOnRegisteredConnection({
          ...registrationTiming(),
          // A background service retains its single attested peer while its tunnel is down.
          registeredConnection: (): object | null => registered && ws?.readyState === WebSocket.OPEN
            ? ws : controlPlaneProtocolVersion != null ? tunnel : null,
          protocolVersion: () => controlPlaneProtocolVersion,
          prepare: () => providerAgentControlRelay(meta),
          onWaiting: () => sessions.noticeSessionLaunch(meta.sessionId, LAUNCH_REGISTRATION_WAIT_NOTICE),
        })
      : await prepareWithNegotiatedProtocol(() => controlPlaneProtocolVersion, () => providerAgentControlRelay(meta));
    // A launch cancelled or superseded while its relay was prepared mints no credential.
    assertPreparationCurrent();
    // Overlap Claude's read-only slash-command catalog walk with Agent Control credential
    // registration so the filesystem scan does not serialize behind the control-plane round trip.
    const claudeSlashCatalogPromise = meta.driver === "claude-code"
      ? prepareClaudeSlashCommandCatalog(meta)
      : null;
    claudeSlashCatalogPromise?.catch(() => {});
    await provisionAgentControl(
      meta,
      {
        onProcess: (proof) => cancellation?.providerHome?.onProcess(proof),
        controlPlaneUrl: config.controlPlaneUrl,
        controlPlaneProtocolVersion: launchProtocolVersion,
        allowInsecureTransport,
        registerCredential: registerAgentControlCredential,
        registerCredentialAndWait: registerAgentControlCredentialAndWait,
        orchestratorAgent: localAgent,
        ...(antigravity?.acpCompatibility
          ? { onAntigravityMcp: (server) => { antigravityMcp = server; } } : {}),
        executionIsolationMode: config.executionIsolation.mode,
        ...providerRelay,
        commandNetwork: {
          namespace: currentNetworkNamespace(), sessionNetwork: config.executionIsolation.network,
          commandApproval: () => sessions.commandApproval(meta.sessionId),
        },
        orchestratorProjectPaths: config.workspaces.map((workspace) => workspace.path),
        assistantProxy: assistantProxies,
        assistantConfigDir: claudeHookHost.configDir,
      },
      log,
      agentControlHost,
    );
    if (antigravity?.acpCompatibility && !antigravityMcp) {
      sessions.noticeSessionLaunch(meta.sessionId,
        "Wollipog MCP tools are unavailable for Antigravity. The current control plane or execution target does not support session Agent Control.");
    }
    // #1499: a structured Codex launch carries the same `PreToolUse` guard a Codex TUI has had
    // since #1377. Without it the managed-worktree veto lives only in the driver's approval
    // handling, which is reachable only while every escalation is routed to the human — so
    // `auto-review` silently became manual review in every session that owns a worktree. With it
    // the veto runs at the tool-call boundary whoever reviews, and `buildCodexTurnParams` gives
    // the turn back to Guardian.
    //
    // Unlike a TUI, a failure here is NOT a refusal. A structured session still has the driver's
    // own approval-time veto, so an unguarded launch simply keeps routing escalations to the
    // human, which is exactly the behaviour it had before this. The runner says which it got.
    //
    // Provisioned LAST, after everything that rewrites `meta.args`: `provisionAgentControl` runs
    // `stripOrchestratorLaunchArgs` on the Orchestrator preset path and appends its own arguments.
    // A guard proved before it would describe a different argv than the one that launches.
    // Overlap Codex's read-only custom-prompt catalog scan with Codex guard provisioning.
    const codexPromptsPromise = CODEX_GUARD_DRIVERS.has(meta.driver)
      ? prepareCodexPromptCatalog(meta)
      : null;
    codexPromptsPromise?.catch(() => {});
    let codexLaunchArgs: string[] | undefined;
    let codexGuardVerification: import("./hook-settings.js").CodexDriverGuardVerification | undefined;
    if (CODEX_GUARD_DRIVERS.has(meta.driver)) {
      // Prepare the exact plugin inventory before guard enumeration, without persisting default
      // plugin flags into the session (which would freeze them across subsequent launches).
      let inheritedPluginArgs: string[];
      try { inheritedPluginArgs = inheritProviderPlugins(meta, "codex"); }
      catch (error) {
        cancellation?.providerHome?.markUnprovable();
        throw error;
      }
      log(JSON.stringify({ event: "provider_plugin_inheritance_prepared", entryPoint: "session_launch",
        sessionId: meta.sessionId, provider: "codex" }));
      const deferToDriver = meta.driver === "codex-app-server";
      const canClaimPrewarmedSlot = deferToDriver && !sandboxHidesGuardState &&
        process.platform === "linux" && meta.context.kind === "native" &&
        (!meta.executionTarget || meta.executionTarget.adapter === "host") &&
        !guardSockets.hasActive(meta.sessionId, "abstract") &&
        !codexArgsHaveCustomHookOrContextFlags(inheritedPluginArgs);
      const claimedSlot: CodexPrewarmedGuardSlot | undefined = canClaimPrewarmedSlot
        ? codexGuardSlotPool.claim(meta.command, claudeHookHost) ?? undefined
        : undefined;
      const codexGuardSocket = await memoryGuardSocket(
        meta,
        () => sessions.managedWorktreeGuardProtections(meta),
        claimedSlot?.socketAddress,
        claimedSlot?.protectionsFile,
      );
      const activeSlot = claimedSlot && codexGuardSocket === claimedSlot.socketAddress
        ? claimedSlot
        : undefined;
      // Read protections fresh after awaiting socket setup so any worktree created concurrently
      // while preparing this launch is included in the installed guard.
      const codexProtections = sessions.managedWorktreeGuardProtections(meta);
      const codexGuard = await provisionCodexGuard(
        { ...meta, args: inheritedPluginArgs },
        {
          protections: codexProtections,
          resolveProtections: () => sessions.managedWorktreeGuardProtections(store.readMeta(meta.sessionId) ?? meta),
          cwd: meta.worktreePath ?? meta.repoPath,
          ...(codexGuardSocket ? { guardSocket: codexGuardSocket } : {}),
          isolateForeignHooks: isOrchestratorLaunch(meta),
          deferTrustVerificationToDriver: deferToDriver,
          ...(activeSlot ? {
            prewarmedSlot: activeSlot,
            onPrewarmedSlotDrift: () => codexGuardSlotPool.invalidate(meta.command, claudeHookHost),
          } : {}),
          onProcess: (proof) => cancellation?.providerHome?.onProcess(proof),
        },
        log,
        claudeHookHost,
      );
      codexLaunchArgs = codexGuard.args;
      codexGuardVerification = codexGuard.guardVerification;
      if (!codexGuard.guardActive && !codexGuard.guardVerification) {
        log(`Codex managed worktree guard ${meta.sessionId}: not active for this session ` +
          `(${codexGuard.reason ?? "unknown"}); escalations stay with the user`);
      } else if (deferToDriver && !sandboxHidesGuardState && process.platform === "linux" &&
          meta.context.kind === "native" && (!meta.executionTarget || meta.executionTarget.adapter === "host")) {
        codexGuardSlotPool.scheduleWarm(meta.command, claudeHookHost, meta.env?.PATH ?? process.env.PATH ?? "");
      }
    }
    const commandPreparation = claudeSlashCatalogPromise
      ? await claudeSlashCatalogPromise
      : await prepareClaudeSlashCommandCatalog(meta);
    if (commandPreparation.outcome === "retained") {
      log(`${commandPreparation.error}; retaining matching prior session command catalog`);
    } else if (commandPreparation.outcome === "discarded") {
      log(`${commandPreparation.error}; discarded mismatched prior session command catalog`);
    }
    // Codex skills come from the live thread; only custom prompts are read before launch. The
    // persisted catalog starts from them and the driver re-adds skills once `skills/list` answers.
    const codexPrompts = codexPromptsPromise
      ? await codexPromptsPromise
      : await prepareCodexPromptCatalog(meta);
    if (codexPrompts.outcome === "failed") log(`${codexPrompts.error}; advertising no custom prompts for this launch`);
    const launchPrompts = codexPrompts.outcome === "prepared" ? codexPrompts.prompts : [];
    if (codexPrompts.outcome !== "not_applicable") meta.sessionSlashCommands = launchPrompts.map(codexPromptCommand);
    return {
      prepareClaudeHooks,
      sessionCommandCatalogFresh:
        meta.driver === "claude-code" &&
        (commandPreparation.outcome === "updated" || commandPreparation.outcome === "cleared"),
      ...(codexLaunchArgs ? { codexLaunchArgs } : {}),
      ...(codexGuardVerification ? { codexGuardVerification } : {}),
      sessionCommandCatalogProvenance: JSON.stringify(meta.sessionSlashCommandProvenance ?? null),
      ...(codexPrompts.outcome !== "not_applicable" ? { codexPrompts: launchPrompts } : {}),
      ...antigravity,
      antigravityMcp,
    };
  },
  createPromptImageFetcher({
    controlPlaneUrl: config.controlPlaneUrl,
    runnerId: config.runnerId,
    tokenFile: runnerCredentialFile,
    allowInsecureTransport,
  }),
  containerTargets,
  cloudTargets,
  () => controlPlaneProtocolVersion,
  dataDirLease.ownerHash,
  createRunnerProviderAuthRecovery(
    config,
    undefined,
    providerLoginSupervisor,
    () => runnerSupportsProtocol(controlPlaneProtocolVersion, "providerLogin"),
  ),
  (agentId, driver, context, update, providerAccountId) => {
    return subscriptionUsage.observe(agentId, driver, context, update, providerAccountId);
  },
  config.workspaces.map((workspace) => workspace.path),
  (meta) => {
    if (meta.config.permissionMode !== "orchestrator" || meta.context.kind !== "wsl" ||
        meta.executionTarget && meta.executionTarget.adapter !== "host") return false;
    const agent = metadata.agents.find((candidate) => candidate.id === meta.agentId);
    if (!agent || agent.wslAgentControl?.safeLauncherProtocolVersion !== 1 ||
        agent.context?.kind !== "wsl" || agent.context.distro !== meta.context.distro ||
        agent.driver !== meta.driver || agent.command !== meta.command) return false;
    const args = stripOrchestratorLaunchArgs(meta.args, meta.driver);
    const key = safeWslLaunchKey({ ...meta, args });
    return !!key && freshSafeWslLaunches.has(key) && args.length === agent.args.length &&
      agent.args.every((arg, index) => arg === args[index]);
  },
  config.worktreePorts,
  (spec) => spec.executionTarget && spec.executionTarget.adapter !== "host"
    ? undefined
    : selectProviderAccount(
        config.providerAccounts,
        metadata.agents.find((agent) => agent.id === spec.agentId) ?? {
          id: spec.agentId ?? "unknown",
          driver: spec.driver ?? "acp",
          context: spec.context,
        },
        spec.driver ?? "acp",
        spec.providerAccountId,
        process.platform,
        (account) => providerProfileGrants.usable(account),
      ),
  (meta) => {
    const provider = providerForDriver(meta.driver);
    if (!provider) return undefined;
    const env = runnerLocalAgentEnv(meta.agentId, meta.driver, meta.context);
    return (provider === "claude" ? env.CLAUDE_CONFIG_DIR : env.CODEX_HOME) ?? env.HOME ?? homedir();
  },
  providerAccountsForControlPlane,
  () => subscriptionUsage.inventory(),
  attestation.instanceId,
);
sessions.onProviderAccountCooldown = publishProviderAccountInventory;
sessions.onTurnCompleted = ({ agentId, driver, context, providerAccountId }) => {
  if (agentId) subscriptionUsage.noteTurnCompleted(agentId, driver, context, providerAccountId);
};
sessions.setDetachedClaudeEnvironment(sessionAgentEnvironment);
sessions.launchSupportsPromptSuggestions = (launch) => launchSupportsPromptSuggestions(launch, metadata.agents, () => {
  void runDiscovery(false, false).catch((error) => log(`harness rediscovery after target change failed: ${errText(error)}`));
});
// The same set prepareAntigravityLaunch consults: a configured agent with Antigravity's id gets no
// Antigravity profile, so a managed worktree refuses it as it does any other ACP agent (#4901).
sessions.setConfiguredAgentIds(configuredAgentIds);
const sharedDirectoryForbiddenRoots = [parsed.configPath, providerAccountsConfigPath,
  ...(tokenFile ? [tokenFile] : []), ...config.providerAccounts.map((account) => account.directory)];
sessions.configureSharedDirectories(config.workspaces, sharedDirectoryForbiddenRoots);
const registeredLocationSwitchLookups = new Map<string, (path: string | null | undefined) => void>();
sessions.setRegisteredLocationSwitchLookup((sessionId, { occurrenceId, workspaceId, repository }, phase) => {
  const socket = ws;
  if (!socket || socket.readyState !== WebSocket.OPEN || !registered) return Promise.resolve(undefined);
  if (!runnerSupportsProtocol(controlPlaneProtocolVersion, "registeredLocationSwitch")) return Promise.resolve(null);
  const requestId = randomUUID();
  return new Promise<string | null | undefined>((resolve) => {
    const finish = (path: string | null | undefined) => {
      clearTimeout(timer);
      registeredLocationSwitchLookups.delete(requestId);
      resolve(path);
    };
    const timer = setTimeout(() => finish(undefined), 10_000);
    timer.unref();
    registeredLocationSwitchLookups.set(requestId, finish);
    // A lookup belongs to this connection alone. Never queue it for replay on reconnect.
    const message: RunnerToControlPlane = { type: "registered_location_switch_lookup", requestId, sessionId, occurrenceId, workspaceId, repository, phase };
    try { socket.send(JSON.stringify(message)); } catch { finish(undefined); }
  });
});
sessions.configureProviderProfiles({
  access: () => providerProfileGrants.access(),
  expectedProfileIdForHome: (home) => providerProfileGrants.expectedProfileIdForHome(home),
  verifiedProfileIdForAccount: (account) => providerProfileGrants.bindingProfileId(account),
});
const providerProfileCommands: ProviderProfileCommandDeps = {
  controlPlaneInstanceId: attestation.instanceId,
  accounts: () => config.providerAccounts,
  grants: providerProfileGrants,
  adopt: (home, provider, grantId) => sessions.adoptProviderProfile(home, provider, grantId),
  revoke: (home, provider, profileId, grantId) => sessions.revokeProviderProfileGrant(home, provider, profileId, grantId),
  retire: (home, provider, expectedProfileId) => sessions.retireProviderAccountHome(home, provider, expectedProfileId),
  profileRoot: managedProviderProfileRoot(),
  captureAccountsPreimage: () => captureProviderAccountsConfigPreimage(providerAccountsConfigPath, config.providerAccounts),
  persistAccounts: (accounts, preimage) => writeProviderAccountsConfig(providerAccountsConfigPath, accounts, preimage),
  removeAccount: (accountId, options) => providerLoginSupervisor.removeAccount(accountId, options),
  publish: () => publishProviderAccountInventory(),
  log,
};
const providerHomeLeaseCommands: ProviderHomeLeaseCommandDeps = {
  controlPlaneProtocolVersion: () => controlPlaneProtocolVersion,
  accounts: () => config.providerAccounts,
  inspect: (home) => sessions.inspectProviderHomeLease(home),
  recover: (home, provider, staleTipHash, authorizationId) => sessions.recoverProviderHomeLease(home, provider, staleTipHash, authorizationId),
  log,
};
authorizeSubscriptionUsageProbe = (agent, env, sourceId) =>
  sessions.prepareSubscriptionUsageProbe(agent, env, sourceId);
const sessionStarts = new SessionStartFence();
const pendingShellOpenCancellations = new PendingShellOpenCancellations();
const agentTuiPreparations = new AgentTuiPreparations();

// Per-session shells (Shells panel). Live output bypasses the general outbox so console spam
// cannot evict session events. ShellManager retains a bounded sequenced tail and replays an
// authoritative inventory after every registration instead.
/** Agent TUIs running without the managed-worktree guard, which a later worktree cannot reach (#1438). */
const unguardedAgentTuis = new UnguardedAgentTuiRegistry();
// Writer lifecycle diagnostics are native-Linux only and never gate reviewer admission.
const reviewWriters = new ReviewWriterRegistry(process.platform === "linux"
  ? join(config.dataDir, "unprotected-agent-writers") : undefined);
sessions.setReviewWriterRegistry(reviewWriters);
sessions.setProviderProcessOwnership(providerProcesses);
const shells = new ShellManager({
  onOutput: (shellId, sessionId, stream, data, seq) => {
    if (ws && ws.readyState === WebSocket.OPEN && registered) {
      ws.send(JSON.stringify({ type: "shell_output", sessionId, shellId, stream, data, seq }));
    }
  },
  onExit: (shellId, sessionId, code, outputSeq) => {
    unguardedAgentTuis.exited(shellId);
    sendUp({ type: "shell_exit", sessionId, shellId, code, outputSeq });
  },
}, undefined, reviewWriters, providerProcesses);
sessions.setWorktreeShellRetirement((sessionId, context, path) =>
  shells.closeForWorktree(sessionId, context, path));
// Keep the Claude managed-worktree guard's protection set live: a worktree created, activated,
// attached, or discarded mid-session is reflected in the guard's next invocation, without waiting
// for the next provider spawn.
// A refresh that cannot be completed invalidates the guard rather than leaving a stale protection
// list trusted; SessionManager acts on the outcome (fail closed, and stop the provider when the
// state could not even be retired).
sessions.setGuardStateSandbox({
  hookStateDir: claudeHookHost.configDir,
  // Everything in the hook state directory is hidden; the session gets back, read-only, only the
  // settings documents Claude reads at start and its own verdict socket directory.
  mask: (meta) => {
    const settings = claudeHookSettingsPath(claudeHookHost.configDir, meta.sessionId);
    // The spelling in the launch argv is the one Claude opens; expose it as well as the canonical
    // one, so an equivalent spelling is never hidden from the provider that must read it.
    const launched = meta.driver === "claude-code"
      ? runnerSettingsArgument(meta.args, claudeHookHost.configDir, meta.sessionId)
      : null;
    // The manager policy hook is a provider-spawned re-entry too, and it keeps its credential and
    // circuit here. Only a launch that actually carries it gets those back (Seatbelt only; bwrap
    // cannot grant the writes).
    const managerHook = launched !== null && describeManagedSettings(settings)?.manager === true;
    const circuit = claudeHookCircuitPath(settings);
    return {
      directory: claudeHookHost.configDir,
      readable: [
        settings,
        ...(launched && launched !== settings ? [launched] : []),
        claudeHookGuardPath(settings),
        managedWorktreeGuardSocketDirectory(claudeHookHost.configDir, meta.sessionId),
        // An Assistant thread's proxy server entry (#4663): only its own session may read its relay key.
        ...(meta.assistant ? [assistantMcpConfigPath(claudeHookHost.configDir, meta.sessionId)] : []),
      ],
      socket: managedWorktreeGuardSocketPath(claudeHookHost.configDir, meta.sessionId),
      ...(managerHook
        ? {
          managerTransport: {
            readable: [claudeHookTokenPath(settings), claudeHookReadyPath(settings)],
            atomicWritable: [circuit],
            writable: [claudeHookCircuitLockPath(circuit)],
          },
        }
        : {}),
    };
  },
  verify: async (meta, isolation, cwd) => {
    if (isolation?.backend !== "bwrap" && isolation?.backend !== "seatbelt") return undefined;
    // Matched the way provisioning matches it, so an equivalent spelling is still probed.
    const settings = runnerSettingsArgument(meta.args, claudeHookHost.configDir, meta.sessionId);
    if (!settings) return undefined;
    const socketPath = managedSettingsGuardSocket(settings);
    if (!socketPath) return undefined;
    const launch = runnerReentryCommand(claudeHookHost, MANAGED_WORKTREE_GUARD_MODE);
    const protectionsFile = claudeHookSessionProtectionsPath(claudeHookHost.configDir, meta.sessionId);
    return verifyManagedWorktreeGuardInSandbox({
      launch,
      protectionsFile,
      socketPath,
    }, isolation, cwd);
  },
});
sessions.setManagedWorktreeGuardRefresh((meta, protections) => {
  const outcome = refreshClaudeGuardProtections(meta.sessionId, protections, claudeHookHost.configDir);
  // A TUI opened without the guard cannot be given one, so the refresh above does nothing for it.
  // The first worktree the session acquires under such a TUI is announced instead (#1438).
  // The caller reads an exception from here as a failed refresh and stops the provider, so a
  // notice that cannot be delivered is logged and never thrown.
  try {
    const notice = unguardedAgentTuis.protectionsChanged(meta.sessionId, protections.length);
    if (notice) sessions.noticeManagedWorktreeGuard(meta.sessionId, notice);
  } catch (error) {
    log(`managed worktree guard notice failed: ${errText(error)}`);
  }
  return outcome;
});
sessions.backgroundPolicies = backgroundPolicies;
sessions.reconcileStore(!!tunnel); // demote stale sessions and replay cleanup only after shell retirement is wired

// Buffer outbound events while the control-plane socket is down or mid-reconnect so a terminal
// status or permission request produced during a blip is not lost. The buffering/coalescing/overflow
// policy lives in outbox.ts; the online-decision and the actual protocol-projected send stay here.
const outbox = new Outbox<RunnerToControlPlane>();

function projectSnapshotForCurrentProtocol(snapshot: SessionSnapshot): SessionSnapshot {
  return store.projectSnapshotForProtocol(snapshot, controlPlaneProtocolVersion);
}

function projectStoredEventsForCurrentProtocol(
  sessionId: string,
  events: Array<{ seq: number; ts: number; payload: SessionEventPayload }>,
) {
  return store.projectEventsForProtocol(sessionId, events, controlPlaneProtocolVersion);
}

function projectMessageForCurrentProtocol(msg: RunnerToControlPlane): RunnerToControlPlane | null {
  if (msg.type === "session_event") {
    if (msg.seq === undefined) {
      const payload = projectSessionEventPayloadForProtocol(msg.payload, controlPlaneProtocolVersion);
      return payload ? { ...msg, payload } : null;
    }
    const event = store.projectEventForProtocol(
      msg.sessionId,
      { seq: msg.seq, ts: msg.ts ?? Date.now(), payload: msg.payload },
      controlPlaneProtocolVersion,
    );
    return event
      ? { ...msg, seq: event.seq, ts: msg.ts, payload: event.payload }
      : null;
  }
  if (msg.type === "session_runtime_updated") {
    return projectRunnerMessageForProtocol({
      ...msg,
      snapshot: projectSnapshotForCurrentProtocol(msg.snapshot),
    }, controlPlaneProtocolVersion);
  }
  if (msg.type === "reprocess_session_result") {
    const snapshot = msg.snapshot
      ? projectSnapshotForCurrentProtocol(msg.snapshot)
      : undefined;
    const events = msg.events
      ? projectStoredEventsForCurrentProtocol(msg.sessionId, msg.events)
      : undefined;
    return projectRunnerMessageForProtocol({
      ...msg,
      ...(snapshot ? { snapshot } : {}),
      ...(events
        ? { events, eventCount: events.length }
        : snapshot && msg.eventCount !== undefined
          ? { eventCount: snapshot.seq }
          : {}),
    }, controlPlaneProtocolVersion);
  }
  if (msg.type === "fork_result") {
    const events = msg.events && msg.snapshot
      ? projectStoredEventsForCurrentProtocol(msg.snapshot.id, msg.events)
      : undefined;
    return projectRunnerMessageForProtocol({
      ...msg,
      ...(msg.snapshot ? { snapshot: projectSnapshotForCurrentProtocol(msg.snapshot) } : {}),
      ...(events ? { events } : {}),
    }, controlPlaneProtocolVersion);
  }
  if (msg.type === "session_worktree_result") {
    return projectRunnerMessageForProtocol({
      ...msg,
      ...(msg.snapshot ? { snapshot: projectSnapshotForCurrentProtocol(msg.snapshot) } : {}),
    }, controlPlaneProtocolVersion);
  }
  if (msg.type === "adopt_session_result" && msg.snapshot) {
    return projectRunnerMessageForProtocol({
      ...msg,
      snapshot: projectSnapshotForCurrentProtocol(msg.snapshot),
    }, controlPlaneProtocolVersion);
  }
  if (msg.type === "policy_hook_decision_recorded" &&
      !runnerSupportsProtocol(controlPlaneProtocolVersion, "nativePolicyHookEvents")) return null;
  if (
    msg.type === "subscription_usage_updated" ||
    msg.type === "subscription_usage_inventory" ||
    msg.type === "subscription_usage_refresh_result"
  ) {
    return projectSubscriptionUsageMessageForProtocol(msg, controlPlaneProtocolVersion);
  }
  return projectRunnerMessageForProtocol(msg, controlPlaneProtocolVersion);
}

function sendUp(msg: RunnerToControlPlane): void {
  if (tunnel && (msg.type === "governance_tripped" || msg.type === "session_worktree_retirement_refused")) {
    try {
      const saved = saveReconnectNotice(store, msg);
      if (backgroundSessionCatchUp) msg = saved;
    } catch (error) {
      // A disk error must never prevent a runner-side threshold cancellation.
      log(`could not persist ${msg.type} for reconnect: ${errText(error)}`);
    }
  }
  // Registration precedes agent discovery, so the review-session capability it advertised can say
  // no reviewer is available. Every update recomputes it, including the existing five-minute
  // discovery pass, so repaired tools/agents recover without reconnecting.
  if (msg.type === "agents_updated" && process.platform === "linux") {
    msg = { ...msg, reviewSession: reviewSessionCapability() ?? null };
  }
  if (msg.type === "session_status" && ["completed", "failed", "stopped"].includes(msg.status)) {
    backgroundPolicies?.stop(msg.sessionId);
    removeAgentControlFiles(msg.sessionId, agentControlHost.configDir);
    void agentControlRelays.close(msg.sessionId);
    void agentControlFifoRelays?.close(msg.sessionId);
    void assistantProxies.revoke(msg.sessionId);
    for (const [key, pending] of pendingAgentControlRegistrations) {
      if (!key.startsWith(`${msg.sessionId}\0`)) continue;
      clearTimeout(pending.timer);
      pendingAgentControlRegistrations.delete(key);
      pending.reject(new Error(`Agent Control registration ended with session status ${msg.status}`));
    }
  }
  // A provider-reported email answers one live request. Never hold it in the reconnect buffer:
  // the waiting HTTP request cannot outlive this socket, so a buffered copy has no recipient.
  // Google Antigravity setup frames are connection-local too (#4780): registration republishes the
  // current setup, so a buffered copy could only reach an older peer or overwrite a newer report.
  const ephemeral = (msg.type === "agent_control_credential" && !!msg.recovery) ||
    msg.type === "idle_harness_update_ready" ||
    msg.type === "inspect_provider_authentication_result" ||
    msg.type === "antigravity_setup_updated" || msg.type === "antigravity_setup_result";
  if (ws && ws.readyState === WebSocket.OPEN && registered) {
    let projected: RunnerToControlPlane | null;
    try {
      projected = projectMessageForCurrentProtocol(msg);
    } catch (error) {
      log(`dropping ${msg.type}: wire projection failed (${errText(error)})`);
      return;
    }
    if (!projected) return;
    try {
      ws.send(JSON.stringify(projected));
      noteSentRegistration(projected);
    } catch (error) {
      if (ephemeral) return;
      outbox.enqueue(msg);
      log(`buffering ${msg.type}: socket send failed (${errText(error)})`);
    }
    return;
  }
  if (ephemeral) return;
  outbox.enqueue(msg);
}

/** Agent Control answers are matched to registration frames by order on the socket that carried
 * them (#1841), so a frame counts once it is written, never while it waits in the outbox. */
function noteSentRegistration(message: RunnerToControlPlane): void {
  if (message.type === "agent_control_credential") {
    noteAgentControlRegistrationSent(message.sessionId, message.tokenHash);
  }
}

function flushOutbox(): void {
  if (!ws || ws.readyState !== WebSocket.OPEN || !registered) return;
  const socket = ws;
  flushProjectedOutbox(
    outbox,
    (message) => projectReconnectOutboxMessage(message,
      runnerSupportsProtocol(controlPlaneProtocolVersion, "runnerProcessingBarriers"), projectMessageForCurrentProtocol),
    (message) => {
      socket.send(JSON.stringify(message));
      noteSentRegistration(message);
    },
    (error, message) => log(`dropping ${message.type}: wire projection failed (${errText(error)})`),
    (error, message) => log(`retaining ${message.type}: socket send failed (${errText(error)})`),
  );
}

function sendDurableUpdate(receipt: DurableCommandReceipt): void {
  sendUp(durableUpdateMessage(receipt));
}

function durableLifecycle(handle: DurableCommandHandle): DurableCommandLifecycle {
  const transition = (run: () => DurableCommandReceipt) => sendDurableUpdate(run());
  const bestEffort = (run: () => DurableCommandReceipt) => {
    try {
      transition(run);
    } catch (error) {
      log(`durable command ${handle.commandId} transition failed: ${errText(error)}`);
    }
  };
  return {
    commandId: handle.commandId,
    ...(handle.issueClosureResume ? { issueClosureResume: true as const } : {}),
    beginSteering: () => {
      const prepared = handle.beginSteering();
      if (!prepared) sendDurableUpdate(handle.current);
      return prepared;
    },
    steeringRejected: () => transition(() => handle.steeringRejected()),
    queued: (error, code) => transition(() => handle.queued(error, code)),
    started: (userEventSeq) => transition(() => handle.started(userEventSeq)),
    completed: () => bestEffort(() => handle.completed()),
    failed: (error, code) => bestEffort(() => handle.failed(error, code)),
    uncertain: (error) => bestEffort(() => handle.uncertain(error)),
  };
}

function sendSessionCommandUpdate(receipt: SessionCommandInvocationReceipt): void {
  sendUp(sessionCommandUpdateMessage(receipt));
}

function sessionCommandLifecycle(handle: SessionCommandReceiptHandle): SessionCommandInvocationLifecycle {
  const transition = (run: () => SessionCommandInvocationReceipt) => sendSessionCommandUpdate(run());
  const bestEffort = (run: () => SessionCommandInvocationReceipt) => {
    try {
      transition(run);
    } catch (error) {
      log(`session command ${handle.invocationId} transition failed: ${errText(error)}`);
    }
  };
  return {
    invocationId: handle.invocationId,
    queued: () => transition(() => handle.queued()),
    started: (userEventSeq) => transition(() => handle.started(userEventSeq)),
    completed: () => bestEffort(() => handle.completed()),
    failed: (error, code) => bestEffort(() => handle.failed(error, code)),
    uncertain: (error) => bestEffort(() => handle.uncertain(error)),
  };
}

/** Recover only work whose prior receipt owner lease is stale. Started work is claimed solely to
 * become uncertain; accepted/queued work waits for a ready session and queue capacity, then is
 * claimed even when its authority is stale so SessionManager can settle it explicitly. */
function recoverStaleSessionCommands(): void {
  try {
    // Bound synchronous deletion work on the live event loop; startup and capacity-pressure calls
    // may still drain the full indexed expiry set before websocket traffic begins or admission.
    sessionCommandReceipts.prune(Date.now(), 100);
  } catch (error) {
    log(`session command receipt expiry pruning failed: ${errText(error)}`);
  }
  for (const candidate of sessionCommandReceipts.staleRecoveries()) {
    if (candidate.state !== "started" && !sessions.canRecoverSessionCommand(candidate.message)) continue;
    let claim: ReturnType<SessionCommandReceiptStore["claim"]>;
    try {
      claim = sessionCommandReceipts.claim(candidate.message);
    } catch (error) {
      log(`session command ${candidate.message.invocationId} recovery journal failure: ${errText(error)}`);
      continue;
    }
    if (claim.kind === "busy") continue;
    sendSessionCommandUpdate(claim.receipt);
    if (!("handle" in claim)) continue;
    const lifecycle = sessionCommandLifecycle(claim.handle);
    try {
      sessions.invokeSessionCommand(candidate.message, lifecycle);
    } catch (error) {
      lifecycle.failed(`session command recovery failed: ${errText(error)}`, "INVALID_COMMAND");
    }
  }
}

sessions.setSend(sendUp);
// Shared trusted-tool roots for review sessions, with the configuration that grants each. A removed
// Workspace's directory grants stay with the sessions that ran there (#4123).
const sessionWritableGrants = () => configuredSessionWritableGrants({
  workspaces: config.workspaces, providerAccounts: config.providerAccounts, agents: config.agents,
  removedWorkspaces: workspaceRemovals.entries(),
  sessions: store.listSessions(), hostEnv: process.env,
});
sessions.setCodexHomes(() => configuredCodexHomes(homedir(), {
  providerAccounts: config.providerAccounts, agents: config.agents,
  sessions: store.listSessions(), hostEnv: process.env,
}));
const codexProtection = () => sessions.codexReviewerProtection();
sessions.setReviewerInstallations(() => reviewerInstallations(agentsForControlPlane(),
  (agentId, driver) => runnerLocalAgentEnv(agentId, driver ?? "acp", { kind: "native" }).PATH ?? process.env.PATH));
const reviewerSecurity = new ReviewerSecurity();
const reviewDependencies = defaultReviewSessionDependencies(config.dataDir, log, sessionWritableGrants, agentsForControlPlane,
  (agentId, driver) => runnerLocalAgentEnv(agentId, driver ?? "acp", { kind: "native" }).PATH ?? process.env.PATH,
  codexProtection, () => reviewerSecurity.policy);
const reviewSnapshots = new ReviewSnapshotter(resolve(config.dataDir, "review-snapshots"), reviewDependencies.exec, log);
const reviewSessionLauncher = new ReviewSessionLauncher(resolve(config.dataDir, "review-snapshots"), reviewSnapshots, store, reviewDependencies);
// Startup reconciliation has already settled every review session: no checkout is in use.
reviewSessionLauncher.releaseAll();
// Merge-queue watches live in the control plane, which resends each one on registration (#4071).
const pullRequestWatcher = new PullRequestWatcher({
  gh: contextGhRunner({ kind: "native" }, process.cwd()),
  send: (update) => sendUp(update),
});
sessions.setReviewSessions({
  markPreparing: (sessionId) => reviewSessionLauncher.markPreparing(sessionId),
  recordOutcome: (update) => reviewSessionLauncher.recordOutcome(update),
  outcomes: () => reviewSessionLauncher.outcomes(),
  prepare: (sessionId, policy, launch, brief) => reviewSessionLauncher.prepare(sessionId, policy, launch, brief),
  launchArgs: reviewLaunchArgs,
  evaluate: (sessionId, observation) => reviewSessionLauncher.evaluate(sessionId, observation),
  release: (sessionId) => reviewSessionLauncher.release(sessionId),
});
// #1321: dedicated Claude Code media-only reviewers. The dispatcher's durable fences live in their
// own private database; nothing here launches a provider until an exact prepared dispatch arrives.
const mediaReviewRoot = resolve(config.dataDir, "media-review");
mkdirSync(join(mediaReviewRoot, "sessions"), { recursive: true, mode: 0o700 });
/** Operator state the reviewer namespace must never expose (it mounts none of it in any case). */
function mediaReviewerForbiddenRoots(): string[] {
  const roots = [...[...config.workspaces, ...workspaceRemovals.writableHistory()].map((workspace) => workspace.path),
    resolve(config.dataDir, "worktrees"), agentControlHost.configDir];
  return [...new Set(roots.filter((path) => {
    try { return existsSync(path) && statSync(path).isDirectory(); } catch { return false; }
  }).map((path) => realpathSync(path)))].slice(0, 32);
}
function inspectMediaReviewer(agentId: string): ReturnType<typeof installedMediaReviewer> {
  const agent = metadata.agents.find((candidate) => candidate.id === agentId);
  if (!agent || agent.driver !== "claude-code" || (agent.context?.kind ?? "native") !== "native") {
    return Promise.resolve({ refused: agent?.driver === "codex" || agent?.driver === "codex-app-server"
      ? "builtin_tool_allowlist_unavailable" : "media_reviewer_unsupported" });
  }
  return installedMediaReviewer({ agentId, command: agent.command, dataDir: config.dataDir, root: join(mediaReviewRoot, "probe"),
    nodeExecutable: process.execPath, forbiddenRoots: mediaReviewerForbiddenRoots() });
}
const mediaReviewerAdvertisement = new MediaReviewerAdvertisement({
  agents: () => process.platform === "linux" ? metadata.agents : [],
  inspect: inspectMediaReviewer,
  canPublish: () => registered && discoveryDone,
  publish: () => sendUp({ type: "agents_updated", runnerId: config.runnerId, agents: agentsForControlPlane(),
    providerAccounts: providerAccountsForControlPlane(), editors: metadata.editors }),
});
function refreshMediaReviewers(): void {
  void mediaReviewerAdvertisement.refresh().catch((error) => log(`media reviewer discovery failed: ${errText(error)}`));
}
const mediaReviewers = new MediaReviewerDispatcher({
  db: new DatabaseSync(join(mediaReviewRoot, "media-review.sqlite")),
  root: join(mediaReviewRoot, "sessions"),
  runnerId: () => config.runnerId,
  controlPlaneHttpUrl: () => deriveControlPlaneHttpUrl(config.controlPlaneUrl, allowInsecureTransport),
  fetch,
  send: sendUp,
  registerCredential: registerAgentControlCredentialAndWait,
  reviewer: inspectMediaReviewer,
  forbiddenRoots: mediaReviewerForbiddenRoots,
  nodeExecutable: process.execPath,
  reserve: (id, agentId) => sessions.reserveMediaReviewAdmission(id, agentId),
  release: (id) => sessions.releaseMediaReviewAdmission(id),
  log,
});

/** The review-session capability from the agents discovered so far (#3368, #3369). */
function reviewSessionCapability(): ReturnType<ReviewSessionLauncher["capability"]> {
  if (process.platform !== "linux") return undefined;
  try {
    return reviewSessionLauncher.capability();
  } catch (error) {
    log(`review session discovery failed: ${errText(error)}`);
    return { reviewers: [], unavailable: { tools: reviewSessionDiscoveryReason(error) } };
  }
}
function withSessionReviewRuntime(runtime: NonNullable<RunnerMetadata["runtime"]>): NonNullable<RunnerMetadata["runtime"]> {
  const { sessionReview: _previous, campaignReview: _previousCampaignReview, reviewSession: _previousReviewSession, ...rest } = runtime;
  const reviewSession = reviewSessionCapability();
  return { ...rest, ...(reviewSession ? { reviewSession } : {}) };
}

function startTrackedSession(
  command: StartSessionMessage,
  lifecycle?: DurableCommandLifecycle,
): void {
  startSessionWithMaterializationFence(command, lifecycle, {
    track: (sessionId, materialized) => {
      sessionStarts.track(sessionId, materialized);
    },
    start: (startCommand, durable, onMaterialized) => sessions.start(
      startCommand.spec,
      startCommand.initialPrompt,
      startCommand.initialImages,
      durable,
      onMaterialized,
    ),
    failed: (error, durable) => {
      if (durable) durable.failed(`session launch failed: ${errText(error)}`);
      else log(`session launch failed: ${errText(error)}`);
    },
  });
}

/** Last authoritative desired skill list from the control plane. Null until the first skills_sync
 * arrives on this process; removal sweeps and store GC never run before then, so a fresh runner
 * cannot tear down links deployed by its previous incarnation on a scan-only pass. */
let lastDesiredSkills: ReconcileSkillEntry[] | null = null;
const machineSkillSnapshots = new MachineSkillSnapshots({
  home: homedir(),
  agents: () => metadata.agents,
  providerAccounts: () => config.providerAccounts,
  accountScopesEnabled: () => runnerSupportsProtocol(controlPlaneProtocolVersion, "accountScopedAgentSkills"),
});
const chunkedSkillsSync = new ChunkedSkillsSyncAssembler({
  runnerId: config.runnerId,
  needsContent: (entry) =>
    !storedSkillVersionAvailable(config.dataDir, entry.name, entry.versionDigest) ||
    (skillNeedsManualVariant(metadata.agents, entry) &&
      !storedSkillVersionAvailable(config.dataDir, entry.name, entry.versionDigest, true)),
  cacheContent: (entry) => cacheSkillSyncEntry(config.dataDir, metadata.agents, entry),
});
sessions.antigravitySkillDigest = name => registered && ws?.readyState === WebSocket.OPEN &&
  runnerSupportsProtocol(controlPlaneProtocolVersion, "antigravitySkillReads")
  ? chunkedSkillsSync.antigravitySkillDigest(name) : undefined;

function reportChunkedSkillsSyncRejection(result: Extract<ChunkedSyncStep, { kind: "rejected" }>): void {
  skillStateReporter.report({
    deployed: [],
    unmanaged: [],
    removedLinks: [],
    error: result.error,
  }, skillStateReporter.request(result.requestId));
}

function beginChunkedSkillsSync(msg: SkillsSyncManifestMessage): void {
  const result = chunkedSkillsSync.begin(msg);
  if (result.kind === "rejected") reportChunkedSkillsSyncRejection(result);
  else if (result.kind === "accepted") sendUp(result.need);
}

function acceptChunkedSkillContent(msg: Extract<ControlPlaneToRunner, { type: "skills_sync_content" }>): void {
  const result = chunkedSkillsSync.acceptContent(msg);
  if (result.kind === "rejected") reportChunkedSkillsSyncRejection(result);
}

function completeChunkedSkillsSync(msg: Extract<ControlPlaneToRunner, { type: "skills_sync_complete" }>): void {
  const result = chunkedSkillsSync.complete(msg);
  if (result.kind === "rejected") reportChunkedSkillsSyncRejection(result);
  else if (result.kind === "accepted") {
    lastDesiredSkills = result.desired;
    queueSkillsReconcile(result.requestId);
  }
}
/** Serializes reconcile passes so concurrent syncs and discovery rescans cannot interleave the
 * link-replacement and removal steps. */
let skillsReconcileQueue: Promise<void> = Promise.resolve();
/** Run `work` after every queued skill transaction and before any later one. */
function onSkillsQueue<T>(work: () => Promise<T>): Promise<T> {
  const result = skillsReconcileQueue.then(work, work);
  skillsReconcileQueue = result.then(() => undefined, () => undefined);
  return result;
}
/** Inventory and removal events belong to the current connection, never the general outbox. */
function sendSkillState(message: import("@wollipog/protocol").SkillsStateMessage): void {
  const socket = ws;
  if (!socket || socket.readyState !== WebSocket.OPEN || !registered) {
    throw new Error("skill state transport is not registered");
  }
  const projected = projectMessageForCurrentProtocol(message);
  if (!projected) throw new Error("skill state projection is unavailable");
  socket.send(JSON.stringify(projected));
}

const skillStateReporter = new SkillStateReporter(config.runnerId, sendSkillState, log);

function queueSkillsReconcile(requestId?: string): void {
  const generation = skillStateReporter.connectionGeneration;
  const request = skillStateReporter.request(requestId);
  const run = async () => {
    if (generation !== skillStateReporter.connectionGeneration || skillStateReporter.awaitingConnectionAuthority) return;
    // Read at run time, not queue time: a pass queued behind another always applies the freshest
    // authoritative list, and replaying it under an older requestId still reports converged truth.
    const desired = lastDesiredSkills;
    const allowRemovals = desired !== null && !chunkedSkillsSync.inProgress;
    const reconciliationAgents = metadata.agents;
    const reconciliationAccounts = config.providerAccounts.map(account => ({
      id: account.id, provider: account.provider, directory: account.directory,
    }));
    const stillCurrent = () => generation === skillStateReporter.connectionGeneration &&
      desired === lastDesiredSkills && reconciliationAgents === metadata.agents &&
      allowRemovals === (desired !== null && !chunkedSkillsSync.inProgress) &&
      config.providerAccounts.length === reconciliationAccounts.length && reconciliationAccounts.every((account, i) => {
        const current = config.providerAccounts[i];
        return current?.id === account.id && current.provider === account.provider && current.directory === account.directory;
      });
    let result: ReconcileSkillsResult | undefined;
    // Release this pass's provider-HOME references once its links are written, so an idle runner
    // does not keep every reconciled HOME leased against other runners.
    let providerHomes: SkillProviderHomeScope | undefined;
    try {
      const scope = providerHomes = sessions.skillProviderHomeScope();
      const accountScopesEnabled = runnerSupportsProtocol(
        controlPlaneProtocolVersion,
        "accountScopedAgentSkills",
      );
      // Filesystem reconciliation always follows the runner's configured credential homes. Older
      // control planes receive the same merged, unscoped rows they did before account identity was
      // added to the wire protocol; they must not redirect deployment into the process HOME.
      const reconciliationPlan = skillReconciliationProviderAccountPlan(
        metadata.agents,
        config.providerAccounts,
        accountScopesEnabled,
        (account) => providerProfileGrants.usable(account),
      );
      const baseAgents = reconciliationPlan.baseAgents;
      const baseHarnessScope = new Set(baseAgents.flatMap((agent) => {
        const relDir = SKILL_DIRS[agent.driver ?? "acp"];
        return relDir ? [relDir] : [];
      }));
      // Sessions created before accounts were configured remain bound to the legacy provider
      // home on restart. Keep that home's managed skills live until the final such session is
      // discarded; afterward the ordinary sweep reclaims the stale links.
      for (const relDir of legacySessionHarnessScopes(store.listSessions())) baseHarnessScope.add(relDir);
      // An account may intentionally name the provider's conventional credential home. In that
      // case the base and account passes share one harness directory; keep it in the base pass so
      // the sweep does not remove and immediately recreate the same managed links.
      for (const { account } of reconciliationPlan.accountScopes) {
        const relDir = account.provider === "claude" ? ".claude/skills" : ".codex/skills";
        if (resolve(account.directory, "skills") === resolve(homedir(), relDir)) {
          baseHarnessScope.add(relDir);
        }
      }
      result = await reconcileSkills({
        dataDir: config.dataDir,
        home: homedir(),
        agents: metadata.agents,
        harnessScope: [...baseHarnessScope],
        sweepHarnessScope: Object.values(SKILL_DIRS),
        // A Manual Only link in any credential home can serve an edited store copy, so all of
        // them count when deciding whether a drifted skill must be held.
        liveLinkDirectories: reconciliationPlan.accountScopes.map(({ account }) => resolve(account.directory, "skills")),
        desired: desired ?? [],
        // Content frames are published immediately to bound memory. While their completion fence
        // is pending, suppress removal/GC so an interleaved discovery pass cannot reclaim that
        // newly cached digest (especially when previousVersionMinutes is configured to zero).
        allowRemovals,
        log,
        acquireProviderHomeLease: () => scope.acquire(homedir()),
        isCurrent: stillCurrent,
        removedSkillRetentionMs: config.skillRetention.removedSkillDays * 24 * 60 * 60 * 1000,
        previousVersionGraceMs: config.skillRetention.previousVersionMinutes * 60 * 1000,
      });
      const held = heldSkillNames(result);
      for (const { account, providerAccountId } of reconciliationPlan.accountScopes) {
        if (result.superseded || !stillCurrent()) break;
        const accountAgents = metadata.agents.filter((agent) => account.provider === "claude"
          ? agent.driver === "claude-code"
          : agent.driver === "codex" || agent.driver === "codex-app-server");
        if (accountAgents.length === 0) continue;
        const relDir = account.provider === "claude" ? ".claude/skills" : ".codex/skills";
        const accountResult = await reconcileSkills({
          dataDir: config.dataDir,
          home: homedir(),
          agents: metadata.agents,
          harnessDirectories: { [relDir]: resolve(account.directory, "skills") },
          harnessScope: [relDir],
          reportUnknownTargets: false,
          manageCanonical: false,
          providerAccountId,
          heldSkillNames: held,
          desired: desired ?? [],
          allowRemovals,
          log,
          acquireProviderHomeLease: () => scope.acquire(account.directory),
          isCurrent: stillCurrent,
          removedSkillRetentionMs: config.skillRetention.removedSkillDays * 24 * 60 * 60 * 1000,
          previousVersionGraceMs: config.skillRetention.previousVersionMinutes * 60 * 1000,
        });
        result = mergeReconcileSkillsResults(result, accountResult);
      }
      if (!result.superseded && stillCurrent() && process.platform === "win32" &&
          metadata.agents.some((agent) => agent.context?.kind === "wsl")) {
        const wsl = await reconcileWslSkills({
          dataDir: config.dataDir,
          ownerHash: dataDirLease.ownerHash,
          agents: metadata.agents,
          desired: desired ?? [],
          heldSkillNames: held,
          driftedVersions: driftedStoreVersions(result),
          ...(result.movableCopies ? { movableCopies: result.movableCopies } : {}),
          allowRemovals,
          log,
        });
        result = mergeWslSkillsResult(result, wsl, metadata.agents);
      }
    } catch (error) {
      result = {
        deployed: [],
        unmanaged: [],
        removedLinks: result?.removedLinks ?? [],
        ...(result?.superseded ? { superseded: true } : {}),
        error: `skill reconcile failed: ${errText(error)}`,
      };
    } finally {
      await providerHomes?.release();
    }
    // A failed handoff is transport failure, not a new empty reconciliation observation.
    skillStateReporter.report(result, request, stillCurrent(), generation);
  };
  skillsReconcileQueue = skillsReconcileQueue.then(run, run).catch(() => {
    log("skill state handoff failed; pending requests retain their original deadline");
  });
}

/** WSL adoption and recovery run inside each distro on a Windows runner, only when the control plane
 * can validate the WSL context their recovery operations carry. */
function wslAdoptionEnvironment(): WslAdoptionEnvironment | undefined {
  return process.platform === "win32" && runnerSupportsProtocol(controlPlaneProtocolVersion, "wslMachineSkillAdoption")
    ? { ownerHash: dataDirLease.ownerHash, dataDir: config.dataDir }
    : undefined;
}

function queueSkillAdoption(msg: SkillAdoptionMessage): void {
  const run = async () => {
    const wsl = wslAdoptionEnvironment();
    // An adoption that needs recovery (or threw) left a journaled mutation in the HOME, so its
    // references stay held until runner shutdown, as every skill reference did before.
    const providerHomes = sessions.skillProviderHomeScope();
    let settled = false;
    let result: Awaited<ReturnType<typeof handleSkillAdoption>>;
    try {
      result = await handleSkillAdoption({
        message: msg,
        runnerId: config.runnerId,
        home: homedir(),
        dataDir: config.dataDir,
        agents: metadata.agents,
        currentAgents: () => metadata.agents,
        providerAccounts: () => config.providerAccounts,
        snapshots: machineSkillSnapshots,
        desired: lastDesiredSkills,
        currentDesired: () => lastDesiredSkills,
        acquireProviderHomeLease: providerHomes.acquire,
        ...(wsl ? { wsl } : {}),
      });
      settled = result.status !== "recovery_required";
    } finally {
      if (settled) await providerHomes.release();
      else await providerHomes.retain();
    }
    sendUp(result);
    // A completed or interrupted transaction may have changed the source path. Reconcile and
    // inventory run next in the same queue so no link/GC pass can interleave with adoption.
    if (result.status !== "rejected") queueSkillsReconcile();
  };
  skillsReconcileQueue = skillsReconcileQueue.then(run, run);
}

function queueSkillAdoptionRecovery(msg: SkillAdoptionRecoveryMessage): void {
  const run = async () => {
    if (msg.runnerId !== config.runnerId) {
      sendUp(recoveryResult(config.runnerId, msg.requestId, {
        status: "blocked",
        error: "Recovery targeted a different runner.",
      }));
      return;
    }
    if (msg.operation === "list") {
      const listed = await listSkillAdoptionRecoveryWithWsl(
        homedir(),
        config.dataDir,
        metadata.agents,
        runnerSupportsProtocol(controlPlaneProtocolVersion, "accountScopedAgentSkills")
          ? config.providerAccounts
          : [],
        wslAdoptionEnvironment(),
      );
      sendUp(recoveryResult(config.runnerId, msg.requestId, { status: "listed", ...listed }));
      return;
    }
    if (msg.operation !== "restore" || msg.confirmation !== "explicit" || !msg.operationId) {
      sendUp(recoveryResult(config.runnerId, msg.requestId, {
        status: "blocked",
        error: "Restore requires one explicitly confirmed recovery operation.",
      }));
      return;
    }
    // Same rule as adoption: an unfinished restore keeps its references.
    const providerHomes = sessions.skillProviderHomeScope();
    let settled = false;
    let result: Awaited<ReturnType<typeof restoreSkillAdoptionRecoveryWithWsl>>;
    try {
      result = await restoreSkillAdoptionRecoveryWithWsl({
        home: homedir(),
        dataDir: config.dataDir,
        agents: metadata.agents,
        providerAccounts: runnerSupportsProtocol(controlPlaneProtocolVersion, "accountScopedAgentSkills")
          ? config.providerAccounts
          : [],
        operationId: msg.operationId,
        acquireProviderHomeLease: providerHomes.acquire,
      }, wslAdoptionEnvironment());
      settled = result.status !== "recovery_required";
    } finally {
      if (settled) await providerHomes.release();
      else await providerHomes.retain();
    }
    sendUp(recoveryResult(config.runnerId, msg.requestId, result));
    // A restore attempt can move a managed link or source directory. Publish converged inventory
    // next in this same queue and keep reconcile/store GC out of every recovery transaction.
    if (result.status === "restored" || result.status === "not_needed" ||
        result.status === "recovery_required") queueSkillsReconcile();
  };
  skillsReconcileQueue = skillsReconcileQueue.then(run, run);
}

function queueSkillDrift(msg: SkillDriftMessage): void {
  const run = async () => {
    const result = handleSkillDrift({ message: msg, runnerId: config.runnerId, dataDir: config.dataDir, log });
    sendUp(result);
    // A restore releases the hold; the next pass in this queue converges links and reports it.
    if (result.status === "restored") queueSkillsReconcile();
  };
  skillsReconcileQueue = skillsReconcileQueue.then(run, run);
}

function queueSkillKeptAside(msg: SkillKeptAsideMessage): void {
  const run = async () => {
    const result = handleSkillKeptAside({ message: msg, runnerId: config.runnerId, dataDir: config.dataDir, log });
    sendUp(result);
    if (result.status === "discarded") queueSkillsReconcile();
  };
  skillsReconcileQueue = skillsReconcileQueue.then(run, run);
}

/** Inspect the same account a new native launch would select, under its own lease. Installation
 * discovery remains independent when this HOME is held by another runner. */
async function authorizeDiscoveryLaunchHome(agent: AgentDefinition, env: Record<string, string>) {
  const configured = config.agents.find((candidate) => candidate.id === agent.id);
  const launchEnv = configured ? resolveRunnerLocalAgentEnvironment(configured, agent.env) : { ...env };
  const definition = configAgents.find((candidate) => candidate.id === agent.id) ?? agent;
  const account = selectProviderAccountForDiscovery(config.providerAccounts, definition, (candidate) => providerProfileGrants.usable(candidate));
  if (account) Object.assign(launchEnv, providerAccountEnvironment(account));
  return authorizeDiscoveryProbe(agent, launchEnv, { useLaunchHome: true });
}
/** Every HOME admission of a discovery pass goes through the coordinator, which asks a refused one again. */
function authorizeDiscoveryProbe(agent: AgentDefinition, env: Record<string, string>, options: { useLaunchHome?: boolean } = {}) {
  return discoveryCoordinator.admit(agent, env, options, () => sessions.prepareDiscoveryProbe(agent, env, options));
}
/** At least one discovery pass has completed — its result is baked into metadata.agents. */
let discoveryDone = false;
const DISCOVERY_REFRESH_MS = 5 * 60_000;
let discoveryTimer: ReturnType<typeof setInterval> | null = null;
const npmRecovery = new NpmRecovery({ dataDir: config.dataDir, ownerHash: dataDirLease.ownerHash, runnerId: config.runnerId, log });
const harnessUpdater = new HarnessUpdater(npmRecovery);
// Just one updater can be active. A late or replayed response can't authorize another attempt.
let pendingActivation: { requestId: string; finish: (allowed: boolean) => void } | undefined;
function authorizeActivation(requestId: string): Promise<boolean> {
  return new Promise(resolve => {
    const start = performance.now();
    const finish = (allowed: boolean) => {
      clearTimeout(timer);
      pendingActivation = undefined;
      resolve(allowed && performance.now() - start < 5_000);
    };
    const timer = setTimeout(() => finish(false), 5_000);
    pendingActivation = { requestId, finish };
    sendUp({ type: "idle_harness_update_ready", requestId });
  });
}
const discoveryCoordinator = new DiscoveryCoordinator(withCodexVerifications(discoverAndPublish), log,
  (error) => log(`discovery failed: ${(error as Error).message}`), () => harnessUpdater.running,
  (agent, env, options) => sessions.prepareDiscoveryProbe(agent, env, options));

function publishSubscriptionUsageInventory(refresh: boolean): void {
  if (!shouldPublishSubscriptionUsageInventory(discoveryDone, controlPlaneProtocolVersion)) return;
  sendUp({
    type: "subscription_usage_inventory",
    runnerId: config.runnerId,
    snapshots: subscriptionUsage.syncSources(),
  });
  if (!refresh) return;
  void subscriptionUsage.refreshAll()
    .then((snapshots) => {
      if (!shouldPublishSubscriptionUsageInventory(discoveryDone, controlPlaneProtocolVersion)) return;
      sendUp({
        type: "subscription_usage_inventory",
        runnerId: config.runnerId,
        snapshots,
      });
    })
    .catch((error) => log(`subscription usage refresh failed: ${errText(error)}`));
}

/** Probe installed agents, merge into the advertised list, and push to the control
 * plane if already registered. Safe to call repeatedly (e.g. on a rediscover) — a
 * call made while a pass is in flight is coalesced into a single trailing rerun. */
function runDiscovery(refreshModels = false, refreshSubscriptionUsage = true): Promise<void> {
  return discoveryCoordinator.run(refreshModels, refreshSubscriptionUsage);
}

async function discoverAndPublish(verifications: CodexVerifications, refreshModels: boolean, refreshSubscriptionUsage: boolean,
  onLost: () => void): Promise<readonly AgentDefinition[]> {
  const connection = ws;
  const verifyNpm = registered && !harnessUpdater.running && npmRecovery.pending
    ? await npmRecovery.beforeDiscovery(() => registered && ws === connection && ws?.readyState === WebSocket.OPEN &&
        runnerSupportsProtocol(controlPlaneProtocolVersion, "verifiedHarnessReleases") &&
        !harnessUpdater.running && sessions.liveSessionIds().length === 0 &&
        antigravitySetup.current().managedInstall?.operation?.status !== "running")
    : undefined;
  if (registered && runnerSupportsProtocol(controlPlaneProtocolVersion, "verifiedHarnessReleases")) {
    void antigravitySetup.refreshReleaseIfDue().catch(() => log("Antigravity release check failed."));
  }
  // Google Antigravity's row comes from its setup, not from this pass. A setup that found no agy
  // re-checks here once one appears; its outcome publishes the row as Check Again's does.
  void antigravitySetup.recheckIfRuntimeAppeared().catch((error) =>
    log(`Google Antigravity setup re-check after agy reappeared failed: ${errText(error)}`));
  const registryPromise = config.features.acpRegistry
    ? discoverRegistryAgents({
        dataDir: config.dataDir,
        allowedAgentIds: config.acpRegistryAgents,
        refresh: refreshModels,
        authorize: (agent, env) => authorizeDiscoveryProbe(agent, env),
      }).catch((error) => {
        log(`ACP Registry unavailable: ${(error as Error).message}`);
        return [];
      })
    : Promise.resolve([]);
  const [nativeAgents, registryAgents, configuredAcpAgents, editors] = await Promise.all([
    discoverAgents({ authorize: (agent, env) => authorizeDiscoveryProbe(agent, env), authorizeLaunchHome: authorizeDiscoveryLaunchHome,
      verifications, onLost }),
    registryPromise,
    probeConfiguredAcpAgents(configAgents, (agentId) => {
      const configured = config.agents.find((agent) => agent.id === agentId);
      if (!configured) throw new Error("configured agent is unavailable");
      return resolveAgentEnvironment(configured);
    }, { authorize: (agent, env) => authorizeDiscoveryProbe(agent, env) }),
    discoverEditors(),
  ]);
  verifyNpm?.(nativeAgents);
  const configuredPiAgents = await probeConfiguredPiAgents(configAgents, (agentId) => {
    const configured = config.agents.find((agent) => agent.id === agentId);
    if (!configured) throw new Error("configured agent is unavailable");
    return resolveAgentEnvironment(configured);
  }, { discovered: nativeAgents, authorize: (agent, env) => authorizeDiscoveryProbe(agent, env),
    authorizeLaunchHome: authorizeDiscoveryLaunchHome });
  const discovered = [...nativeAgents, ...registryAgents];
  freshSafeWslLaunches.clear();
  for (const agent of nativeAgents) {
    if (agent.wslAgentControl?.safeLauncherProtocolVersion !== 1) continue;
    const key = safeWslLaunchKey(agent);
    if (key) freshSafeWslLaunches.add(key);
  }
  // Enrich the merged list with dynamic per-version/context models (live app-server model/list,
  // labeled cache fallback, codex-exec cache, or Claude aliases), replacing the catalog list.
  const mergedAgents = mergeAgents(configAgents, discovered, [...configuredAcpAgents, ...configuredPiAgents],
    new Set(config.agents.filter((agent) => Object.keys(agent.env ?? {}).length > 0).map((agent) => agent.id)));
  const modelEnrichment = {
    refresh: refreshModels,
    authorize: (agent: AgentDefinition, env: Record<string, string>) => authorizeDiscoveryProbe(agent, env),
    authorizeLaunchHome: authorizeDiscoveryLaunchHome,
    resolveEnv: (agent: AgentDefinition) => {
      const configured = config.agents.find((candidate) => candidate.id === agent.id);
      return configured ? resolveRunnerLocalAgentEnvironment(configured, agent.env) : agent.env;
    },
    log,
  };
  metadata.agents = applyClaudeHookCapability(
    await enrichAgentModels(mergedAgents, modelEnrichment),
    claudeHookFeatureEnabled,
    log,
  );
  metadata.agents = withOrchestratorAdditiveRole(
    withOrchestratorPreset(metadata.agents, { isolationMode: config.executionIsolation.mode }),
  );
  // A definitive native discovery result is newer authoritative evidence than the process-local
  // failure overlay. Drop only its status (preserving ACP capability state) so a terminal login
  // followed by rediscovery cannot be overwritten by stale "unauthenticated" state.
  for (const agent of metadata.agents) {
    if ((agent.driver ?? "acp") === "acp" || agent.authStatus === undefined || agent.authStatus === "unknown") continue;
    const runtime = acpAuthStatus.get(agent.id);
    if (!runtime?.status) continue;
    if (runtime.capabilities) acpAuthStatus.set(agent.id, { capabilities: runtime.capabilities });
    else acpAuthStatus.delete(agent.id);
  }
  metadata.agents = withAntigravityAgent(metadata.agents, antigravityAgentRow, configuredAgentIds);
  metadata.agents = overlayAcpAuthStatus(metadata.agents, acpAuthStatus);
  metadata.editors = editors;
  if (refreshModels && metadata.executionTargets) {
    await Promise.all([containerTargets.refreshInstallations(), cloudTargets.refreshInstallations()]);
    metadata.executionTargets = [...containerTargets.definitions(), ...cloudTargets.definitions()];
  }
  const accountRefusals = new Map<string, string>();
  const accountStatus = await probeProviderAccountsForDiscovery({ accounts: config.providerAccounts, agents: metadata.agents,
    usable: (account) => providerProfileGrants.usable(account),
    environment: (agent) => runnerLocalAgentEnv(agent.id, agent.driver ?? "acp", agent.context ?? { kind: "native" }),
    // This probe takes the lease of the same launch HOME itself.
    probe: (agent, env, account) => discoveryCoordinator.admit(agent, env, { useLaunchHome: true },
      () => sessions.probeProviderAccountAuthentication(agent, env, ({ billing }) => {
        if (billing) providerAccountBilling.set(account.id, billing);
      })),
    failed: (account, error) => {
      if (error instanceof ProviderHomeLeaseError) accountRefusals.set(account.id, error.message);
      log(`${account.provider} provider-account authentication probe failed`);
    },
    observed: (account, report) => providerAccountReadiness.set(account.id, report),
  });
  for (const [accountId, status] of accountStatus) providerAccountAuthStatus.set(accountId, status);
  metadata.agents = endSignedOutRevalidation(projectProviderAccountDiscoveryReadiness(metadata.agents, config.providerAccounts, accountStatus,
    (account) => providerProfileGrants.usable(account), process.platform, accountRefusals));
  // A row whose native launch HOME another runner holds was unavailable during enrichment above;
  // its provider account can make it launchable here, and it must not keep the catalog models.
  metadata.agents = await enrichModelsForProjectedAvailability(mergedAgents, metadata.agents,
    (agents) => enrichAgentModels(agents, modelEnrichment));
  metadata.agents = metadata.agents.map((agent) => {
    if (agent.driver !== "claude-code" && agent.driver !== "codex-app-server") return agent;
    const installationReport = agent.providerReadiness ?? providerReadinessObservation(agent, agent.authStatus ?? "unknown");
    const accountId = agent.defaultProviderAccountId ?? agent.providerAccountReadiness?.defaultAccountId;
    const accountReport = accountId ? providerAccountReadiness.get(accountId) : undefined;
    return { ...agent, providerReadiness: mergeInstallationAndAccountReadiness(installationReport, accountReport) };
  });
  log(JSON.stringify({ event: "provider_discovery_completed", runnerId: config.runnerId,
    nativeProbeHome: "isolated", agents: metadata.agents.length,
    checkedAt: Date.now(),
    inUse: metadata.agents.filter((agent) => agent.providerReadiness?.reason === "in_use").length,
    restricted: metadata.agents.filter((agent) => agent.providerReadiness?.reason === "restricted").length,
    uninspected: metadata.agents.filter((agent) => agent.providerReadiness?.reason === "unknown").length,
    available: metadata.agents.filter((agent) => agent.available === true).length,
    signInRequired: metadata.agents.filter((agent) => agent.authStatus === "unauthenticated").length }));
  // The setup can settle while this pass awaits after its merge above (for example the re-check
  // this pass started). Before the first pass completes, publishAntigravityAgent only records the
  // row, so take the latest one here or the list this pass sends would omit it until the next pass.
  metadata.agents = overlayAcpAuthStatus(withAntigravityAgent(metadata.agents, antigravityAgentRow, configuredAgentIds),
    acpAuthStatus);
  discoveryDone = true;
  const extra = metadata.agents.length - configAgents.length;
  log(
    `discovery: ${nativeAgents.length} local + ${registryAgents.length} registry agent(s), ` +
      `${extra} added (${metadata.agents.length} total), ` +
      `${editors.length} editor(s)`,
  );
  // Always push the result. sendUp buffers in the outbox until the runner is
  // registered, so a pass that finishes after the register frame is sent (but
  // before the `registered` reply) still reaches the control plane via flush —
  // it isn't lost to the stale agent list in the already-sent register.
  const update: AgentsUpdatedMessage = {
    type: "agents_updated",
    runnerId: config.runnerId,
    agents: agentsForControlPlane(),
    providerAccounts: providerAccountsForControlPlane(),
    editors,
    ...(refreshModels && metadata.executionTargets ? { executionTargets: metadata.executionTargets } : {}),
  };
  sendUp(update);
  // The agent list may have gained a Claude Code installation (or its reviewer key) since the
  // last proof; a changed attestation republishes agents without waiting for a reconnect.
  refreshMediaReviewers();
  // Discovery may have changed the agent list, and harness skill dirs drift out of band: heal
  // links against the last authoritative desired list (scan-only, no removals, before the first
  // sync) and report fresh deployment + unmanaged state. Gated so a pre-v90 control plane never
  // receives an unsolicited message type it cannot parse.
  if (runnerSupportsProtocol(controlPlaneProtocolVersion, "agentSkills")) queueSkillsReconcile();
  if (registered) publishSubscriptionUsageInventory(refreshSubscriptionUsage);
  return metadata.agents;
}

let backoff = INITIAL_BACKOFF_MS;
let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let shuttingDown = false;
// Consecutive heartbeat pings sent without a pong reply on the current socket. Reset by the 'pong'
// handler attached in connect() and by startHeartbeat() when a fresh socket registers.
let missedHeartbeatPongs = 0;
let heartbeatPongObserved = false;
let reportedStaleInstallationKey = "[]";
const sessionCommandRecoveryTimer = setInterval(recoverStaleSessionCommands, 10_000);
sessionCommandRecoveryTimer.unref?.();
// A registration can also be lost without a reconnect (#1841). Retrying well inside the Agent
// Control relay's 10-second acknowledgement wait lets a request that is already waiting still
// succeed. A policy-hook call waits only 500 ms, so there the retry bounds how long the manager
// transport stays unavailable.
const credentialRegistrationRetryTimer = setInterval(() => {
  resendAgentControlRegistrations(CREDENTIAL_REGISTRATION_RETRY_MS);
  resendAssistantRegistrations();
  resendPolicyHookRegistrations(CREDENTIAL_REGISTRATION_RETRY_MS);
}, CREDENTIAL_REGISTRATION_RETRY_MS);
credentialRegistrationRetryTimer.unref?.();
recoverStaleSessionCommands();

function stopHeartbeat(): void {
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer);
    heartbeatTimer = null;
  }
}

function startHeartbeat(socket: WebSocket, intervalMs: number): void {
  stopHeartbeat();
  missedHeartbeatPongs = 0;
  heartbeatPongObserved = false;
  heartbeatTimer = setInterval(() => {
    if (socket.readyState !== WebSocket.OPEN) return;
    // Half-open detection: the socket still reads OPEN, but if the last several ws-level pings went
    // unanswered the peer is gone. Terminate now — ws emits 'close' immediately, so the close handler
    // enters the reconnect/backoff/outbox path instead of us writing frames into a dead socket until
    // the OS TCP timeout finally errors it (many minutes).
    const missedPongLimit = heartbeatPongObserved
      ? MAX_MISSED_HEARTBEAT_PONGS
      : MAX_INITIAL_MISSED_HEARTBEAT_PONGS;
    if (missedHeartbeatPongs >= missedPongLimit) {
      log(`control plane heartbeat unanswered (${missedHeartbeatPongs} missed pongs) — terminating socket to reconnect`);
      socket.terminate();
      return;
    }
    missedHeartbeatPongs++;
    const staleKey = staleNativeInstallationKey(metadata.agents);
    if (staleKey !== reportedStaleInstallationKey) {
      reportedStaleInstallationKey = staleKey;
      if (staleKey !== "[]") {
        sendUp({ type: "agents_updated", runnerId: config.runnerId,
          agents: agentsForControlPlane(), providerAccounts: providerAccountsForControlPlane(), editors: metadata.editors });
        void runDiscovery(false, false).catch((error) =>
          log(`harness rediscovery after native target change failed: ${errText(error)}`));
      }
    }
    const beat: HeartbeatMessage = { type: "heartbeat", runnerId: config.runnerId, ts: Date.now() };
    socket.send(JSON.stringify(beat));
    // A pong resets missedHeartbeatPongs via the connect() handler; a live peer therefore never
    // accumulates toward the terminate threshold.
    socket.ping();
  }, intervalMs);
}

function scheduleReconnect(): void {
  if (shuttingDown) return;
  log(`reconnecting in ${Math.round(backoff / 1000)}s`);
  reconnectTimer = setTimeout(connect, backoff);
  backoff = Math.min(backoff * 2, tunnel ? PRIVATE_TUNNEL_RETRY_MS : MAX_BACKOFF_MS);
}

// Contain a fire-and-forget async command handler. A malformed frame that reaches one of these
// (e.g. `git_action` with no `action`) rejects AFTER handleCommand's synchronous try/catch has
// returned, so without this the rejection reaches the process-level unhandledRejection net and
// shuts the runner down — defeating the whole point of isolating a bad frame. Log and drop instead.
const campaignLaunchInspections = new CampaignLaunchInspections();
const preferenceSyncQueue = new SessionPreferenceSyncQueue(
  (sessionId, update, priority) => sessions.applySyncedPreferences(sessionId, update, { priority }),
  {
    getSessionPriority: (sessionId, update) => sessions.preferenceSyncPriority(sessionId, update),
    onError: (sessionId, error) => log(`preference sync failed for ${sessionId}: ${errText(error)}`),
  },
);

function runCommandTask(kind: string, task: Promise<void>): void {
  void task.catch((error) => log(`dropping unhandled control-plane frame (${kind}): ${errText(error)}`));
}

function handleCommand(msg: ControlPlaneToRunner): void {
  if (controlPlanePeerRefused) return;
  flushPreferenceSyncBarrier(preferenceSyncQueue, msg);
  switch (msg.type) {
    case "registered": {
      const refusal = reviewRetirementPeerRefusal(msg.protocolVersion);
      if (refusal) { controlPlanePeerRefused = true; log(refusal); ws?.terminate(); break; }
      try {
        stagedRunnerCredential.promote();
      } catch (error) {
        log(`could not promote the registered runner credential: ${(error as Error).message}`);
        ws?.close();
        break;
      }
      backoff = INITIAL_BACKOFF_MS;
      registered = true;
      backgroundSessionCatchUp = !!tunnel && msg.backgroundSessionCatchUp === true &&
        runnerSupportsProtocol(msg.protocolVersion, "backgroundSessionCatchUp");
      clearInterval(parkDisconnected);
      parkDisconnected = undefined;
      controlPlaneProtocolVersion = msg.protocolVersion ?? null;
      backgroundPolicies?.replace(runnerSupportsProtocol(controlPlaneProtocolVersion, "backgroundApprovalPolicies")
        ? msg.backgroundApprovalSnapshots : undefined);
      // Before any live state, including restart recovery. v452–454 still consume
      // buffered events, v455 holds the inventory until this FIFO fence.
      try {
        const sendReceipt = (message: RunnerToControlPlane) => ws!.send(JSON.stringify(message));
        if (msg.backgroundApprovalSnapshots && runnerSupportsProtocol(controlPlaneProtocolVersion, "backgroundApprovalPolicies")) {
          backgroundPolicies?.replay(sendReceipt, log);
        }
        if (backgroundSessionCatchUp) sendReceipt({ type: "background_policy_replay_complete" });
      } catch {
        // A partial replay must restart on a fresh connection. Its completion
        // frame must never land in an outbox for a different control plane version.
        log("Policy replay interrupted during registration. Reconnecting.");
        ws?.terminate();
        break;
      }
      // Before anything that can throw (session recovery writes metadata): a setup that changed
      // after the register frame was built must still reach this control plane.
      publishAntigravitySetupOnRegistration();
      sessions.reconcileRunnerRestartRecovery(msg.rootOrchestratorSessionIds);
      skillStateReporter.resumeRequests(runnerSupportsProtocol(controlPlaneProtocolVersion, "skillRequestResumption")
        ? msg.pendingSkillRequests : undefined);
      harnessInstallationChoices = synchronizedHarnessChoices(controlPlaneProtocolVersion, msg.harnessInstallationChoices);
      {
        // Before any flush or re-publication, so this control plane's grants decide what it sees.
        const stale = providerProfileGrants.synchronize(controlPlaneProtocolVersion, msg.providerProfileGrants);
        runCommandTask("provider_profile_grants", revokeStaleProviderProfileGrants(providerProfileCommands, stale));
      }
      // Share one session-store scan across the synchronous registration handlers instead of
      // re-reading every meta.json four separate times on reconnect.
      const registeredSessions = store.listSessions();
      if (backgroundSessionCatchUp) registeredSessions.sort(catchUpOrder);
      // Every recorded review outcome goes up again; the control plane keeps the first (#3368).
      if (runnerSupportsProtocol(controlPlaneProtocolVersion, "reviewSession")) {
        for (const update of sessions.reviewSessionUpdates(registeredSessions)) sendUp(update);
        reviewSessionLauncher.outcomesSent();
      }
      automaticAccountSwitchConfigurationSynchronized = false;
      harnessSelectionGeneration++;
      subscriptionUsage.selectionChanged();
      if (msg.runnerCapacity && runnerSupportsProtocol(controlPlaneProtocolVersion, "machineRunnerCapacity")) {
        if (sessions.configureCapacity(msg.runnerCapacity)) {
          metadata.runtime!.maxConcurrentSessions = msg.runnerCapacity.configuredUnits;
        }
      }
      if (reviewerSecurity.register(runnerSupportsProtocol(controlPlaneProtocolVersion, "reviewerSecurityPolicy")
        ? msg.reviewerSecurity : undefined)) void runDiscovery(true);
      else if (npmRecovery.pending) void runDiscovery(false, false);
      if (msg.automaticAccountSwitching &&
          runnerSupportsProtocol(controlPlaneProtocolVersion, "automaticProviderAccountSwitch")) {
        automaticAccountSwitchConfigurationSynchronized =
          sessions.configureAutomaticAccountSwitch(msg.automaticAccountSwitching);
      }
      sessions.setAutomaticAccountSwitchAuthorityReady(automaticAccountSwitchAuthorityReady(
        controlPlaneProtocolVersion, harnessInstallationChoices, automaticAccountSwitchConfigurationSynchronized));
      log(`registered (heartbeat every ${msg.heartbeatIntervalMs}ms)`);
      if (ws) startHeartbeat(ws, msg.heartbeatIntervalMs);
      if (backgroundSessionCatchUp) {
        // Everything in this FIFO predates the negotiated inventory. Replaying even a suffix
        // can erase an already visible approval, replay old usage or revive a completed turn.
        outbox.drain();
        replayReconnectNotices(registeredSessions, sendUp);
        sendUp({ type: "provider_logins_updated", runnerId: config.runnerId, logins: metadata.providerLogins ?? [] });
      } else flushOutbox();
      // Whatever registration the previous socket lost, this control plane has not seen (#1841).
      if (runnerSupportsProtocol(controlPlaneProtocolVersion, "agentControlRecovery")) {
        revalidateLiveAgentControl(sessions.liveSessionIds());
      }
      resendAgentControlRegistrations(0);
      resendAssistantRegistrations();
      resendPolicyHookRegistrations(0);
      policyHookRegistrationGeneration++;
      // Registration snapshots are sent before the control plane's protocol version is known, so
      // they conservatively omit native capability overlays. Re-publish negotiated snapshots now;
      // v65 peers continue to receive no overlay, while v66+ peers get the hook transport truth.
      republishWindow?.close();
      republishWindow = null;
      if (ws && runnerSupportsProtocol(controlPlaneProtocolVersion, "runnerProcessingBarriers")) {
        const socket = ws;
        const republishId = randomUUID();
        republishWindow = republishReconnectState(sessions, projectMessageForCurrentProtocol, (wire) => {
          if (ws !== socket || socket.readyState !== WebSocket.OPEN || !registered) throw new Error("republish socket replaced");
          socket.send(wire);
        }, () => socket.terminate(), (details) => log(JSON.stringify({ ...details,
          entryPoint: "runner_republish", republishId })), { durable: durableCommands, invocations: sessionCommandReceipts },
        registeredSessions.map((session) => session.sessionId));
      } else {
        publishNegotiatedSessionSnapshots(sessions, sendUp);
      }
      // The CP may have restarted or missed live frames. Reconcile retained terminal processes
      // from bounded, sequence-addressed snapshots, then close the inventory with a fence.
      const shellSnapshots = shells.snapshots();
      for (const snapshot of shellSnapshots) sendUp(snapshot);
      sendUp({ type: "shell_inventory_complete", shellIds: shellSnapshots.map((s) => s.shellId) });
      // A register wipes the control plane's discovery-done marker (an empty agent list must read
      // as "still probing", not "none installed"), and a reconnect runs NO new discovery pass — so
      // re-push the last completed result to restore the marker. Idempotent: the CP replaces its
      // agent rows, and a duplicate next to a just-flushed agents_updated is harmless.
      if (discoveryDone) {
        sendUp({ type: "agents_updated", runnerId: config.runnerId, agents: agentsForControlPlane(), providerAccounts: providerAccountsForControlPlane(registeredSessions), editors: metadata.editors });
      }
      refreshMediaReviewers();
      publishSubscriptionUsageInventory(true);
      // New peers share processing credits for runtime and queue inventories. Older peers retain
      // their immediate reconnect path, including authoritative empty projections.
      if (!runnerSupportsProtocol(controlPlaneProtocolVersion, "runnerProcessingBarriers")) sessions.reportQueues(registeredSessions);
      sessions.reportCapacity(true, registeredSessions);
      if (!backgroundSessionCatchUp) sessions.reportGovernanceTrips();
      sessions.recoverAllOrphanedWork(registeredSessions);
      if (!runnerSupportsProtocol(controlPlaneProtocolVersion, "runnerProcessingBarriers")) {
        for (const receipt of durableCommands.recentUpdates()) sendDurableUpdate(receipt);
        for (const receipt of sessionCommandReceipts.recentUpdates()) sendSessionCommandUpdate(receipt);
      }
      break;
    }
    case "ssh_work_probe":
      if (registered && (msg.modeChange ? runnerSupportsProtocol(controlPlaneProtocolVersion, "sshModeChange")
        : tunnel && runnerSupportsProtocol(controlPlaneProtocolVersion, "backgroundSshLifecycle"))) {
        // A parked provider can be resumed. Detached jobs and pending continuations cannot.
        const active = msg.modeChange
          ? sessions.hasSshMigrationWork() || sessionStarts.busy || agentTuiPreparations.busy ||
            shells.snapshots().some(shell => shell.status !== "exited") || npmRecovery.running || harnessUpdater.running ||
            antigravitySetup.busyWithOperation() ||
            !!metadata.providerLogins?.some(login => ["starting", "awaiting_code", "waiting_for_provider"].includes(login.status))
          : sessions.liveSessionIds().length > 0 || store.listSessions().some(meta => !isTerminal(meta.status));
        // Never queue or replay this answer on a replacement connection.
        ws?.send(JSON.stringify({ type: "ssh_work_result", requestId: msg.requestId, active } satisfies RunnerToControlPlane));
      }
      break;
    case "register_rejected":
      if (tunnel && msg.removedBy && msg.removedBy === attestation.instanceId) {
        log("SSH machine removed; draining runner-owned work");
        if (!shuttingDown) shutdown();
        break;
      }
      log(`registration rejected: ${msg.reason}`);
      // Keep the staged bytes for the reconnect loop. A transient rejection can be followed by a
      // successful registration with the same pending token; discarding here would make promote()
      // a no-op and leave runner credential consumers on the revoked prior credential after cutover.
      ws?.close();
      break;
    case "configure_harness_installation_choices":
      if (!runnerSupportsProtocol(controlPlaneProtocolVersion, "harnessSelectionBackgroundConsumers")) break;
      harnessInstallationChoices = msg.choices;
      sessions.setAutomaticAccountSwitchAuthorityReady(automaticAccountSwitchAuthorityReady(
        controlPlaneProtocolVersion, harnessInstallationChoices, automaticAccountSwitchConfigurationSynchronized));
      harnessSelectionGeneration++;
      subscriptionUsage.selectionChanged();
      publishSubscriptionUsageInventory(true);
      void subscriptionUsage.refreshAll()
        .then(() => subscriptionUsage.refreshAll())
        .catch((error) => log(`subscription usage refresh after harness installation selection failed: ${errText(error)}`));
      break;
    case "runner_processing_ack":
      if (Number.isSafeInteger(msg.barrierId)) republishWindow?.acknowledge(msg.barrierId);
      break;
    case "background_approval_snapshot":
      if (runnerSupportsProtocol(controlPlaneProtocolVersion, "backgroundApprovalPolicies")) backgroundPolicies?.update(msg.snapshot);
      break;
    case "disconnected_policy_ack":
      backgroundPolicies?.acknowledge(msg.id);
      break;
    case "policy_hook_credential_registered":
      try {
        // Registrations are re-sent until answered, so an answer can name a credential that was
        // superseded or removed since. It must neither ready nor revoke the current one.
        if (!isCurrentPolicyHookCredential(claudeHookHost.configDir, msg.sessionId, msg.tokenHash)) break;
        if (msg.accepted) {
          markClaudeHookCredentialReady(claudeHookHost.configDir, msg.sessionId, msg.tokenHash);
        } else {
          markClaudeHookCredentialRejected(claudeHookHost.configDir, msg.sessionId);
          log(`Claude hooks ${msg.sessionId}: credential registration rejected (${msg.error ?? "unknown session binding"})`);
        }
      } catch (error) {
        log(`Claude hooks ${msg.sessionId}: credential acknowledgement rejected (${errText(error)})`);
      }
      break;
    case "record_policy_hook_decision": {
      runCommandTask("record_policy_hook_decision", (async () => {
        let recorded: Awaited<ReturnType<SessionManager["recordPolicyHookDecision"]>>;
        try {
          recorded = await sessions.recordPolicyHookDecision(msg.sessionId, msg.decision);
        } catch (error) {
          log(`policy-hook decision append ${msg.sessionId}: ${errText(error)}`);
          recorded = {
            accepted: false,
            auditId: typeof msg.decision?.auditId === "string" ? msg.decision.auditId : "",
            error: "decision history append failed",
          };
        }
        sendUp({
          type: "policy_hook_decision_recorded",
          requestId: msg.requestId,
          sessionId: msg.sessionId,
          auditId: recorded.auditId,
          accepted: recorded.accepted,
          ...(recorded.eventSeq !== undefined
            ? { eventSeq: store.projectedEventSeq(msg.sessionId, recorded.eventSeq, controlPlaneProtocolVersion) }
            : {}),
          ...(recorded.error ? { error: recorded.error } : {}),
        });
      })());
      break;
    }
    case "record_workflow_action_admission": {
      runCommandTask("record_workflow_action_admission", Promise.resolve().then(() => {
        const recorded = sessions.recordWorkflowActionAdmission(msg.sessionId, {
          occurrenceId: msg.occurrenceId,
          commandDigest: msg.commandDigest,
          sessionTurnId: msg.sessionTurnId,
        });
        sendUp({
          type: "workflow_action_admission_recorded",
          requestId: msg.requestId,
          sessionId: msg.sessionId,
          occurrenceId: recorded.occurrenceId,
          accepted: recorded.accepted,
          ...(recorded.sessionTurnId ? { sessionTurnId: recorded.sessionTurnId } : {}),
          ...(recorded.providerTurnId ? { providerTurnId: recorded.providerTurnId } : {}),
          ...(recorded.providerThreadId ? { providerThreadId: recorded.providerThreadId } : {}),
          ...(recorded.historyEpoch !== undefined
            ? { historyEpoch: store.projectedHistoryEpoch(recorded.historyEpoch, controlPlaneProtocolVersion) }
            : {}),
          ...(recorded.eventSeq !== undefined
            ? { eventSeq: store.projectedEventSeq(msg.sessionId, recorded.eventSeq, controlPlaneProtocolVersion) }
            : {}),
          ...(recorded.error ? { error: recorded.error } : {}),
        });
      }));
      break;
    }
    case "campaign_launch_inspect": {
      runCommandTask("campaign_launch_inspect", campaignLaunchInspections.run(msg, config.workspaces).then(sendUp));
      break;
    }
    case "campaign_launch_inspect_cancel": {
      campaignLaunchInspections.cancel(msg.requestId);
      break;
    }
    case "owner_administration": {
      runCommandTask("owner_administration", runAdministration(msg, config.runnerId, administrationGrant).then(sendUp));
      break;
    }
    case "campaign_issue_scope": {
      // The Orchestrator's own forge login and environment, as its agent would read the issues (#3539).
      runCommandTask("campaign_issue_scope", sessions.campaignIssueScope(msg, {
        agentEnv: (meta) => meta.adopted && !meta.agentId
          ? adoptedLaunchEnvironment(meta)
          : runnerLocalAgentEnv(meta.agentId, meta.driver, meta.context),
      }).then(sendUp));
      break;
    }
    case "github_issue_closure": {
      runCommandTask("github_issue_closure", sessions.githubIssueClosure(msg, {
        agentEnv: (meta) => meta.adopted && !meta.agentId
          ? adoptedLaunchEnvironment(meta)
          : runnerLocalAgentEnv(meta.agentId, meta.driver, meta.context),
      }).then(sendUp));
      break;
    }
    case "campaign_forge_observe": {
      // The same runner-local environment the Orchestrator's agent launches with (see prepareLaunch).
      runCommandTask("campaign_forge_observe", sessions.campaignForgeObserve(msg, {
        agentEnv: (meta) => meta.adopted && !meta.agentId
          ? adoptedLaunchEnvironment(meta)
          : runnerLocalAgentEnv(meta.agentId, meta.driver, meta.context),
      }).then(sendUp));
      break;
    }
    case "gitlab_merge_preflight": {
      // The child's own glab login and environment, as its agent would run the merge (#3602).
      runCommandTask("gitlab_merge_preflight", sessions.gitlabMergePreflight(msg, {
        agentEnv: (meta) => meta.adopted && !meta.agentId
          ? adoptedLaunchEnvironment(meta)
          : runnerLocalAgentEnv(meta.agentId, meta.driver, meta.context),
      }).then(sendUp));
      break;
    }
    case "github_merge_preflight": {
      // The child's own gh login and environment, as its agent would run the merge (#3713).
      runCommandTask("github_merge_preflight", sessions.githubMergePreflight(msg, {
        agentEnv: (meta) => meta.adopted && !meta.agentId
          ? adoptedLaunchEnvironment(meta)
          : runnerLocalAgentEnv(meta.agentId, meta.driver, meta.context),
      }).then(sendUp));
      break;
    }
    case "gitlab_merge_closures": {
      // The child's own glab login and environment, as its agent would run the merge (#3762).
      runCommandTask("gitlab_merge_closures", sessions.gitlabMergeClosures(msg, {
        agentEnv: (meta) => meta.adopted && !meta.agentId
          ? adoptedLaunchEnvironment(meta)
          : runnerLocalAgentEnv(meta.agentId, meta.driver, meta.context),
      }).then(sendUp));
      break;
    }
    case "merge_closure_watch": {
      // The child's own gh or glab login and environment, as its agent ran the merge (#4323).
      runCommandTask("merge_closure_watch", sessions.mergeClosureWatch(msg, {
        agentEnv: (meta) => meta.adopted && !meta.agentId
          ? adoptedLaunchEnvironment(meta)
          : runnerLocalAgentEnv(meta.agentId, meta.driver, meta.context),
      }).then(sendUp));
      break;
    }
    case "forge_decision_action": {
      // The child's own gh and git logins and environment, as its agent would run the action (#4067).
      runCommandTask("forge_decision_action", sessions.forgeDecisionAction(msg, {
        agentEnv: (meta) => meta.adopted && !meta.agentId
          ? adoptedLaunchEnvironment(meta)
          : runnerLocalAgentEnv(meta.agentId, meta.driver, meta.context),
      }).then(sendUp));
      break;
    }
    case "run_campaign_command": {
      runCommandTask("run_campaign_command", sessions.runConfinedCampaignCommand(msg, {
        agentEnv: (meta) => runnerLocalAgentEnv(meta.agentId, meta.driver, meta.context),
      }).then(sendUp));
      break;
    }
    case "reconcile_workflow_action": {
      runCommandTask("reconcile_workflow_action", sessions.reconcileWorkflowAction(msg.sessionId, {
        occurrenceId: msg.occurrenceId,
        command: msg.command,
        commandDigest: msg.commandDigest,
        pullRequestUrl: msg.pullRequestUrl,
        expectedHeadSha: msg.expectedHeadSha,
        ...(msg.armedAfterEventSeq !== undefined ? { armedAfterEventSeq: msg.armedAfterEventSeq } : {}),
        ...(msg.runnerHistoryEpoch !== undefined ? { runnerHistoryEpoch: msg.runnerHistoryEpoch } : {}),
        ...(msg.actionProviderThreadId ? { actionProviderThreadId: msg.actionProviderThreadId } : {}),
        ...(msg.actionProviderTurnId ? { actionProviderTurnId: msg.actionProviderTurnId } : {}),
      }, controlPlaneProtocolVersion, {
        agentEnv: (meta) => meta.adopted && !meta.agentId
          ? adoptedLaunchEnvironment(meta)
          : runnerLocalAgentEnv(meta.agentId, meta.driver, meta.context),
      }).then((reconciled) => {
        sendUp({
          type: "workflow_action_reconciliation_result",
          requestId: msg.requestId,
          sessionId: msg.sessionId,
          occurrenceId: reconciled.occurrenceId,
          accepted: reconciled.accepted,
          ...(reconciled.commandDigest ? { commandDigest: reconciled.commandDigest } : {}),
          ...(reconciled.providerThreadId ? { providerThreadId: reconciled.providerThreadId } : {}),
          ...(reconciled.providerTurnId ? { providerTurnId: reconciled.providerTurnId } : {}),
          ...(reconciled.providerAdmissionItemId
            ? { providerAdmissionItemId: reconciled.providerAdmissionItemId } : {}),
          ...(reconciled.providerItemId ? { providerItemId: reconciled.providerItemId } : {}),
          ...(reconciled.runnerHistoryEpoch !== undefined
            ? { runnerHistoryEpoch: reconciled.runnerHistoryEpoch } : {}),
          ...(reconciled.armedAfterEventSeq !== undefined
            ? { armedAfterEventSeq: reconciled.armedAfterEventSeq } : {}),
          ...(reconciled.providerReviewEventSeq !== undefined
            ? { providerReviewEventSeq: reconciled.providerReviewEventSeq } : {}),
          ...(reconciled.providerCompletionEventSeq !== undefined
            ? { providerCompletionEventSeq: reconciled.providerCompletionEventSeq } : {}),
          ...(reconciled.forgeHeadSha ? { forgeHeadSha: reconciled.forgeHeadSha } : {}),
          ...(reconciled.error ? { error: reconciled.error } : {}),
        });
      }));
      break;
    }
    case "assistant_credential_registered":
      assistantProxies.acknowledge(msg.sessionId, msg.tokenHash, msg.accepted, msg.expiresAt, msg.error);
      break;
    case "assistant_credential_revoked":
      // The thread was archived or its connection revoked: forget the credential, stop the proxy.
      void assistantProxies.revoke(msg.sessionId);
      break;
    case "agent_control_credential_registered":
      try {
        const pendingKey = agentControlRegistrationKey(msg.sessionId, msg.tokenHash);
        const pending = pendingAgentControlRegistrations.get(pendingKey);
        // Registrations are re-sent until answered (#1841), so an answer can arrive after its
        // credential was superseded, torn down, or re-armed by a relaunch. It says nothing about
        // the current fence, which it must neither open nor revoke.
        const outcome = applyAgentControlRegistrationAnswer(agentControlHost.configDir, msg);
        if (outcome === "suspended") break;
        if (outcome === "stale") {
          if (pending) {
            clearTimeout(pending.timer);
            pendingAgentControlRegistrations.delete(pendingKey);
            pending.reject(new Error("Agent Control credential was superseded before it was acknowledged"));
          }
          break;
        }
        if (outcome === "ready") {
          if (pending) {
            clearTimeout(pending.timer);
            pendingAgentControlRegistrations.delete(pendingKey);
            pending.resolve();
          }
        }
        else {
          if (pending) {
            clearTimeout(pending.timer);
            pendingAgentControlRegistrations.delete(pendingKey);
            pending.reject(new Error(msg.error ?? "Agent Control credential registration was rejected"));
          }
          log(`agent control ${msg.sessionId}: credential registration rejected (${msg.error ?? "unknown session binding"})`);
        }
      } catch (error) {
        const pendingKey = agentControlRegistrationKey(msg.sessionId, msg.tokenHash);
        const pending = pendingAgentControlRegistrations.get(pendingKey);
        if (pending) {
          clearTimeout(pending.timer);
          pendingAgentControlRegistrations.delete(pendingKey);
          pending.reject(error as Error);
        }
        markAgentControlCredentialRejected(agentControlHost.configDir, msg.sessionId);
        log(`agent control ${msg.sessionId}: credential acknowledgement rejected (${errText(error)})`);
      }
      break;
    case "set_session_artifact_uploads":
      preferenceSyncQueue.enqueue(msg.sessionId, { artifactUploads: msg.preference });
      break;
    case "set_session_agent_questions":
      preferenceSyncQueue.enqueue(msg.sessionId, { agentQuestions: msg.preference });
      break;
    case "set_session_prompt_suggestions":
      preferenceSyncQueue.enqueue(msg.sessionId, { promptSuggestions: msg.enabled });
      break;
    case "request_prompt_suggestion":
      sessions.requestPromptSuggestion(msg.sessionId, msg.turnId);
      break;
    case "set_session_project_memory":
      preferenceSyncQueue.enqueue(msg.sessionId, { projectMemory: msg.projectMemory });
      break;
    case "start_session":
      log(`start_session ${msg.spec.sessionId} (${msg.spec.agentId})`);
      if (!validatePromptImageInputs(msg.initialImages ?? []).ok) {
        log("ignored start_session with malformed prompt images");
        break;
      }
      // Hook provisioning follows runner-local launch authorization in prepareLaunch.
      startTrackedSession(msg);
      break;
    case "prompt_session":
      if (!validatePromptImageInputs(msg.images ?? []).ok) {
        log("ignored prompt_session with malformed prompt images");
        break;
      }
      if (msg.artifactUploads || msg.agentQuestions || msg.promptSuggestions !== undefined || msg.projectMemory) {
        sessions.applySyncedPreferences(msg.sessionId, {
          ...(msg.artifactUploads ? { artifactUploads: msg.artifactUploads } : {}),
          ...(msg.agentQuestions ? { agentQuestions: msg.agentQuestions } : {}),
          ...(msg.promptSuggestions !== undefined ? { promptSuggestions: msg.promptSuggestions } : {}),
          ...(msg.projectMemory ? { projectMemory: msg.projectMemory } : {}),
        });
      }
      sessions.promptFromControlPlane(msg);
      break;
    case "steer_session": {
      handleSteerSessionMessage(msg, sessions, sendUp);
      break;
    }
    case "resolve_steering_attempt": {
      handleResolveSteeringAttemptMessage(msg, sessions, sendUp);
      break;
    }
    case "invoke_session_command": {
      if (!isInvokeSessionCommandMessage(msg)) {
        log("ignored malformed invoke_session_command envelope");
        break;
      }
      let claim: ReturnType<SessionCommandReceiptStore["claim"]>;
      try {
        claim = sessionCommandReceipts.claim(msg);
      } catch (error) {
        log(`session command ${msg.invocationId} journal failure: ${errText(error)}`);
        // The journal may have committed before the filesystem error surfaced. Silence is safer
        // than a revision-zero rejection racing the durable owner; the CP will retry until expiry.
        break;
      }
      if (claim.kind === "busy") {
        log(`session command ${msg.invocationId} is owned by another journal operation; awaiting retry`);
        break;
      }
      const response: SessionCommandInvocationResultMessage = {
        type: "session_command_invocation_result",
        requestId: msg.requestId,
        invocationId: claim.receipt.invocationId,
        submissionId: claim.receipt.submissionId,
        sessionId: claim.receipt.sessionId,
        state: claim.receipt.state,
        revision: claim.receipt.revision,
        duplicate: claim.receipt.duplicate,
        ...(claim.receipt.error ? { error: claim.receipt.error } : {}),
        ...(claim.receipt.code ? { code: claim.receipt.code } : {}),
      };
      sendUp(response);
      if (!("handle" in claim)) break;
      const lifecycle = sessionCommandLifecycle(claim.handle);
      try {
        sessions.invokeSessionCommand(msg, lifecycle);
      } catch (error) {
        lifecycle.failed(`session command acceptance failed: ${errText(error)}`, "INVALID_COMMAND");
      }
      break;
    }
    case "durable_session_command": {
      if (!isDurableSessionCommandMessage(msg)) {
        log("ignored malformed durable_session_command envelope");
        break;
      }
      let claim: ReturnType<DurableCommandStore["claim"]>;
      try {
        claim = durableCommands.claim(msg);
      } catch (error) {
        log(`durable command ${msg.commandId} journal failure: ${errText(error)}`);
        // The exception may have happened after another process durably accepted this identity.
        // A revision-zero terminal response could beat that owner's ACK, so remain silent and let
        // the persistent sender retry or expire the command with an explicit unknown outcome.
        break;
      }
      if (claim.kind === "busy") {
        log(`durable command ${msg.commandId} is owned by another journal operation; awaiting sender retry`);
        break;
      }
      const response: DurableSessionCommandResultMessage = {
        type: "durable_session_command_result",
        requestId: msg.requestId,
        commandId: claim.receipt.commandId,
        sessionId: claim.receipt.sessionId,
        state: claim.receipt.state,
        revision: claim.receipt.revision,
        duplicate: claim.receipt.duplicate,
        ...(claim.receipt.error ? { error: claim.receipt.error } : {}),
        ...(claim.receipt.code ? { code: claim.receipt.code } : {}),
      };
      sendUp(response);
      if (!("handle" in claim)) break;
      const lifecycle = durableLifecycle(claim.handle);
      if (msg.command.type === "start_session") {
        if (msg.artifactUploads) msg.command.spec.artifactUploads = msg.artifactUploads;
        if (msg.agentQuestions) msg.command.spec.agentQuestions = msg.agentQuestions;
        if (msg.promptSuggestions !== undefined) msg.command.spec.promptSuggestions = msg.promptSuggestions;
        if (msg.projectMemory) msg.command.spec.projectMemory = msg.projectMemory;
      } else if (msg.artifactUploads || msg.agentQuestions || msg.promptSuggestions !== undefined || msg.projectMemory) {
        sessions.applySyncedPreferences(msg.command.sessionId, {
          ...(msg.artifactUploads ? { artifactUploads: msg.artifactUploads } : {}),
          ...(msg.agentQuestions ? { agentQuestions: msg.agentQuestions } : {}),
          ...(msg.promptSuggestions !== undefined ? { promptSuggestions: msg.promptSuggestions } : {}),
          ...(msg.projectMemory ? { projectMemory: msg.projectMemory } : {}),
        });
      }
      if (msg.command.type === "start_session") {
        startTrackedSession(msg.command, lifecycle);
      } else if (msg.command.type === "prompt_session") {
        try {
          sessions.promptFromControlPlane(msg.command, lifecycle);
        } catch (error) {
          lifecycle.failed(`prompt acceptance failed: ${errText(error)}`);
        }
      } else {
        try {
          sessions.answerRecoveredQuestion(
            msg.command.sessionId,
            msg.command.requestId,
            msg.command.recoveryId,
            msg.command.answers,
            lifecycle,
            msg.command.resolvedByParentSessionId,
            msg.command.answerSummary,
            msg.command.answeredByUserId,
          );
        } catch (error) {
          lifecycle.failed(`recovered answer acceptance failed: ${errText(error)}`);
        }
      }
      break;
    }
    case "cancel_session":
    case "interrupt_turn": {
      const reason = handleSessionCancellationCommand(msg, {
        cancelSessionStart: (sessionId) => sessionStarts.cancel(sessionId),
        cancelSession: (sessionId) => sessions.cancel(sessionId),
        interruptTurn: (sessionId, turnId) => sessions.interruptTurn(sessionId, turnId),
      });
      if (msg.type === "interrupt_turn" && msg.requestId && reason) {
        sendUp({
          type: "interrupt_turn_result",
          requestId: msg.requestId,
          sessionId: msg.sessionId,
          applied: reason === "applied" || reason === "already_requested",
          reason,
        });
      }
      break;
    }
    case "stop_background_job": {
      const { requestId, sessionId, jobId } = msg;
      void sessions.stopBackgroundJob(sessionId, jobId, msg.actor).then(
        (result) => sendUp({ type: "stop_background_job_result", requestId, sessionId, jobId, ...result }),
        (error) => {
          log(`stopping background job ${jobId} of ${sessionId} failed: ${errText(error)}`);
          sendUp({
            type: "stop_background_job_result", requestId, sessionId, jobId, outcome: "refused", reason: "unconfirmed",
          });
        },
      );
      break;
    }
    case "run_session_now": {
      const { requestId, sessionId, waitId } = msg;
      let admitted = false;
      try {
        admitted = sessions.runSessionNow(sessionId, waitId);
      } catch (error) {
        log(`Running queued session ${sessionId} failed: ${errText(error)}`);
      }
      sendUp({ type: "run_session_now_result", requestId, sessionId, waitId, admitted });
      break;
    }
    case "release_queue_hold": {
      const { requestId, sessionId, holdId } = msg;
      void sessions.releaseQueueHold(sessionId, holdId, msg.actor).then(
        (result) => sendUp({ type: "release_queue_hold_result", requestId, sessionId, holdId, ...result }),
        (error) => {
          log(`releasing queue hold ${holdId} of ${sessionId} failed: ${errText(error)}`);
          sendUp({
            type: "release_queue_hold_result", requestId, sessionId, holdId, outcome: "refused", reason: "in_progress",
          });
        },
      );
      break;
    }
    case "cancel_queued_prompt":
      sessions.removeQueuedPrompt(msg.sessionId, msg.promptId);
      break;
    case "read_queued_prompt":
      sendUp(sessions.readQueuedPrompt(msg));
      break;
    case "edit_queued_prompt":
      sendUp(sessions.editQueuedPrompt(msg));
      break;
    case "stop_session":
      try {
        sessions.stop(msg.sessionId);
        if (store.readMeta(msg.sessionId)?.config?.permissionMode === "orchestrator") {
          shells.closeForSession(msg.sessionId, "agent_tui");
        }
        if (msg.operationId) {
          sendUp({
            type: "stop_session_result",
            sessionId: msg.sessionId,
            operationId: msg.operationId,
            ...(msg.deliveryAttemptId ? { deliveryAttemptId: msg.deliveryAttemptId } : {}),
            accepted: true,
          });
        }
      } catch (error) {
        const detail = errText(error).replace(/[\u0000-\u001f\u007f]/gu, " ").slice(0, 240);
        if (msg.operationId) {
          sendUp({
            type: "stop_session_result", sessionId: msg.sessionId,
            operationId: msg.operationId, accepted: false, error: detail,
            ...(msg.deliveryAttemptId ? { deliveryAttemptId: msg.deliveryAttemptId } : {}),
          });
        } else log("session stop failed for " + msg.sessionId + ": " + detail);
      }
      break;
    case "rearm_governance":
      sessions.rearmGovernance(msg.sessionId, msg.config, msg.holdFor, msg.campaignBudgetDispatch);
      if (tunnel) settleReconnectNotice(store, msg);
      break;
    case "media_review_dispatch":
      runCommandTask("media_review_dispatch", mediaReviewers.dispatch(msg.dispatch));
      break;
    case "media_review_readback":
      mediaReviewers.readback(msg.identity);
      break;
    case "media_review_stop":
      mediaReviewers.stop(msg.request);
      break;
    case "campaign_review_job":
      sendUp(retiredReviewReceipt(config.dataDir, "campaign", msg.jobId, msg.nonce));
      break;
    case "cancel_campaign_review_job":
      sendUp(retiredReviewReceipt(config.dataDir, "campaign", msg.jobId, msg.nonce));
      break;
    case "session_review_job":
      sendUp(retiredReviewReceipt(config.dataDir, "bridge", msg.jobId, msg.nonce));
      break;
    case "cancel_session_review_job":
      sendUp(retiredReviewReceipt(config.dataDir, "bridge", msg.jobId, msg.nonce));
      break;
    case "pull_request_watch_start":
      pullRequestWatcher.start(msg);
      break;
    case "pull_request_watch_cancel":
      pullRequestWatcher.cancel(msg.watchId);
      break;
    case "priced_session_cost":
      sessions.syncPricedSessionCost(msg.sessionId, msg.costUsd, msg.costReconciliationRevision, msg.costReconciliationDeltaUsd, msg);
      break;
    case "delete_session":
      backgroundPolicies?.stop(msg.sessionId);
      preferenceSyncQueue.dropSession(msg.sessionId);
      sessionStarts.cancel(msg.sessionId);
      void sessions.delete(msg.sessionId).catch((error) => {
        log(`session deletion failed for ${msg.sessionId}: ${errText(error)}`);
      });
      agentTuiPreparations.cancel(msg.sessionId);
      shells.closeForSession(msg.sessionId);
      removeClaudeHookFiles(msg.sessionId, claudeHookHost.configDir);
      void guardSockets.close(msg.sessionId);
      removeAgentControlFiles(msg.sessionId, agentControlHost.configDir);
      void agentControlRelays.close(msg.sessionId);
      void agentControlFifoRelays?.close(msg.sessionId);
      void assistantProxies.revoke(msg.sessionId);
      break;
    case "provider_baseline_authorization_result":
      sessions.resolveProviderBaselineAuthorization(msg.requestId, msg.allowed);
      break;
    case "worktree_refusal_ack":
      if (backgroundSessionCatchUp) settleReconnectNotice(store, msg);
      break;
    case "resolve_permission":
      if (msg.occurrenceId && !pendingRequests(store.readMeta(msg.sessionId)?.pendingApproval)
        .some(item => item.requestId === msg.requestId && item.occurrenceId === msg.occurrenceId)) break;
      sessions.resolvePermission(msg.sessionId, msg.requestId, msg.optionId, msg.resolvedByParentSessionId, msg.resolvedBy,
        msg.automaticResponse, msg.providerBaselineOwnerUserId);
      if (backgroundSessionCatchUp && msg.occurrenceId) {
        sendUp({ type: "session_answer_received", sessionId: msg.sessionId, occurrenceId: msg.occurrenceId });
      }
      break;
    case "answer_question":
      if (backgroundSessionCatchUp && msg.occurrenceId && !pendingRequests(store.readMeta(msg.sessionId)?.pendingApproval)
        .some(item => item.requestId === msg.requestId && (item.occurrenceId === msg.occurrenceId ||
          (!item.occurrenceId && item.recoveryReason === "provider_restart")))) break;
      sessions.answerQuestion(msg.sessionId, msg.requestId, msg.answers, msg.action, msg.resolvedByParentSessionId,
        msg.occurrenceId, msg.answerSummary, msg.answeredByUserId, msg.automaticResponse);
      if (backgroundSessionCatchUp && msg.occurrenceId) {
        sendUp({ type: "session_answer_received", sessionId: msg.sessionId, occurrenceId: msg.occurrenceId });
      }
      break;
    case "rewind_session": {
      // Serialize behind the same per-session queue as mutating git actions: a rewind
      // restoring files while stage_hunk/commit/open_pr runs between its stale-check and
      // apply would corrupt the very state those actions just validated. The session turn
      // lock does NOT cover git actions — this queue is their only serializer.
      // Fence prompts IMMEDIATELY (not just inside rewind()): a prompt landing during the
      // queue wait would run a turn whose edits the delayed rewind then silently overwrote.
      if (!sessions.fenceRewind(msg.sessionId)) {
        sendUp({ type: "rewind_result", requestId: msg.requestId, ok: false, error: "a rewind is already in progress" });
        break;
      }
      const receivedAt = Date.now();
      const prior = gitActionQueues.get(msg.sessionId) ?? Promise.resolve();
      const run = prior.then(async () => {
        // Same expiry contract as queued git mutations: past the caller's budget the CP has
        // already reported failure — restoring NOW would be a ghost rewind.
        const budget = msg.timeoutMs ?? 30_000;
        if (Date.now() - receivedAt >= budget) {
          sessions.releaseRewindFence(msg.sessionId);
          sendUp({
            type: "rewind_result",
            requestId: msg.requestId,
            ok: false,
            error: "the rewind expired while waiting behind another git action — retry",
          });
          return;
        }
        const r = await sessions.rewind(msg.sessionId, msg.turn, /* alreadyFenced */ true);
        sendUp({ type: "rewind_result", requestId: msg.requestId, ok: r.ok, error: r.error });
      });
      gitActionQueues.set(msg.sessionId, run);
      void run
        // A rewind that rejects (an I/O fault in rewind(), or a malformed frame that slipped past
        // the fenceRewind guard) must not reach the process unhandledRejection net. Contain it on
        // the void-discarded branch; the stored `run` used for queue chaining is left untouched.
        .catch((error) => log(`dropping unhandled control-plane frame (rewind_session): ${errText(error)}`))
        .finally(() => {
          if (gitActionQueues.get(msg.sessionId) === run) gitActionQueues.delete(msg.sessionId);
        });
      break;
    }
    case "fork_session": {
      const destination = msg.handoff ? metadata.agents.find((agent) => agent.id === msg.handoff!.agentId) : undefined;
      if (msg.handoff && !destination) {
        sendUp({ type: "fork_result", requestId: msg.requestId, ok: false, error: "destination agent is not installed on this runner" });
        break;
      }
      if (msg.handoff?.expectedInstallationId &&
          destination?.installation?.id !== msg.handoff.expectedInstallationId) {
        sendUp({ type: "fork_result", requestId: msg.requestId, ok: false,
          error: "The selected destination harness installation changed; retry after Machine rediscovery." });
        break;
      }
      void sessions
        .forkConversation(msg.sourceSessionId, msg.targetSessionId, msg.turn, msg.title, msg.deferHistory === true,
          msg.handoff && destination ? { agent: destination, config: msg.handoff.config } : undefined,
          msg.recovery === true)
        .then((result) =>
          sendUp({
            type: "fork_result",
            requestId: msg.requestId,
            ok: result.ok,
            error: result.error,
            snapshot: result.snapshot,
            events: result.events,
            handoffDraft: result.handoffDraft,
            retainedPrompt: result.retainedPrompt,
            ...(result.providerHomeRefusal &&
              runnerSupportsProtocol(controlPlaneProtocolVersion, "providerHomeForkRefusals")
              ? { providerHomeRefusal: result.providerHomeRefusal } : {}),
          }),
        )
        .catch((err) =>
          sendUp({ type: "fork_result", requestId: msg.requestId, ok: false, error: errText(err) }),
        );
      break;
    }
    case "session_worktree": {
      const reportProgress = msg.operation === "create" && msg.progress === true &&
        runnerSupportsProtocol(controlPlaneProtocolVersion, "progressAwareSessionWorktrees")
        ? (phase: import("@wollipog/protocol").SessionWorktreeProgressPhase) => sendUp({
            type: "session_worktree_progress",
            requestId: msg.requestId,
            sessionId: msg.sessionId,
            phase,
          })
        : undefined;
      const operation: Promise<{
        snapshot: SessionSnapshot;
        worktree?: SessionWorktreeView;
        isolation?: import("@wollipog/protocol").SessionWorktreeIsolationNotice;
        retirement?: import("@wollipog/protocol").SessionWorktreeRetirementResult;
        retirementState?: import("@wollipog/protocol").CampaignWorktreeRetirementState;
        refDeletion?: import("@wollipog/protocol").SessionWorktreeRefDeletionResult;
        path?: ".wollipog.json";
        detected?: string[];
      }> = msg.operation === "create"
        ? sessions.requestWorktree(msg.sessionId, { branch: msg.branch, baseRef: msg.baseRef }, reportProgress,
          { requestedBySession: msg.requestedBySession === true })
        : msg.operation === "recover_branch"
          ? sessions.recoverWorktreeBranch(msg.sessionId, msg.recoveryId, msg.method)
        : msg.operation === "attach"
          ? sessions.attachWorktree(msg.sessionId, msg.path, { requestedBySession: msg.requestedBySession === true })
          : msg.operation === "select"
            ? sessions.selectWorktreeWithNotice(msg.sessionId, msg.path,
              { requestedBySession: msg.requestedBySession === true }).then(({ snapshot, isolation }) => ({
              snapshot,
              worktree: snapshot.worktrees?.find((item) => item.path === snapshot.worktreePath),
              isolation,
            }))
            : msg.operation === "retry_setup"
              ? sessions.retryWorktreeSetup(msg.sessionId, msg.path)
              : msg.operation === "generate_setup"
                ? sessions.generateWorktreeSetupConfig(msg.sessionId)
                : msg.operation === "reconcile_removal"
                  ? sessions.reconcileCampaignWorktreeRemoval(msg.sessionId, msg.path, msg.worktreeId, msg.requestId)
                : msg.operation === "inspect_retirement"
                  ? sessions.campaignWorktreeRetirement(msg.sessionId, { operation: "inspect", path: msg.path })
                : msg.operation === "confirm_retirement"
                  ? sessions.campaignWorktreeRetirement(msg.sessionId, { operation: "confirm", state: msg.state,
                    userId: msg.confirmedBy.userId, at: msg.confirmedBy.at })
                : msg.operation === "delete_refs"
                  ? sessions.deleteWorktreeRefs(msg.sessionId, msg.path, msg.refs)
                  : sessions.discardWorktree(msg.sessionId, msg.path, {
                  requireDelivered: msg.operation === "discard" && msg.requireDelivered === true,
                  campaignDeliveredPullRequests: msg.operation === "discard" ? msg.campaignDeliveredPullRequests : undefined,
                });
      void operation.then((result) => {
        if (result.retirement?.status === "deferred" &&
            !runnerSupportsProtocol(controlPlaneProtocolVersion, "sessionWorktreeRetirement")) {
          throw new Error("worktree retirement was durably deferred; update Wollipog to observe and report pending retirement");
        }
        sendUp({
          type: "session_worktree_result",
          requestId: msg.requestId,
          sessionId: msg.sessionId,
          operation: msg.operation,
          ok: true,
          snapshot: result.snapshot,
          ...(result.worktree ? { worktree: result.worktree } : {}),
          ...(result.isolation ? { isolation: result.isolation } : {}),
          ...(result.retirement ? { retirement: result.retirement } : {}),
          ...(result.retirementState ? { retirementState: result.retirementState } : {}),
          ...(result.refDeletion ? { refDeletion: result.refDeletion } : {}),
          ...(result.path && result.detected ? { generatedSetup: { path: result.path, detected: result.detected } } : {}),
        });
      }).catch((error) => sendUp({
        type: "session_worktree_result",
        requestId: msg.requestId,
        sessionId: msg.sessionId,
        operation: msg.operation,
        ok: false,
        error: errText(error),
      }));
      break;
    }
    case "workspace_worktree_setup": {
      // workspacePath is resolved from the authorized Project Location by the control plane; the
      // browser never supplies it. Resolve Git's root again here so generation cannot target an
      // arbitrary descendant filename and also works for CP-owned, dynamically created Locations.
      const operation = (async () => {
        const repository = await resolveWorktreeSetupRepositoryRoot({ kind: "native" }, msg.workspacePath);
        if (msg.operation === "generate") {
          const generated = await writeStarterWorktreeSetupConfig({ kind: "native" }, repository);
          return { status: generated.status, path: generated.path, detected: generated.detected };
        }
        return { status: await inspectCheckoutWorktreeSetupConfig({ kind: "native" }, repository) };
      })();
      void operation.then((result) => sendUp({
        type: "workspace_worktree_setup_result",
        requestId: msg.requestId,
        workspaceId: msg.workspaceId,
        operation: msg.operation,
        ok: true,
        status: result.status,
        ...("path" in result
          ? { path: result.path, detected: result.detected }
          : {}),
      })).catch((error) => sendUp({
        type: "workspace_worktree_setup_result", requestId: msg.requestId,
        workspaceId: msg.workspaceId, operation: msg.operation, ok: false, error: errText(error),
      }));
      break;
    }
    case "authorize_idle_harness_update":
      if (pendingActivation && pendingActivation.requestId === msg.requestId) pendingActivation.finish(msg.allowed === true);
      break;
    case "prepare_idle_harness_update":
    case "update_harness": {
      const automatic = msg.type === "prepare_idle_harness_update";
      if (automatic && !runnerSupportsProtocol(controlPlaneProtocolVersion, "automaticHarnessUpdates")) break;
      if (!runnerSupportsProtocol(controlPlaneProtocolVersion, "harnessUpdates") || msg.runnerId !== config.runnerId) break;
      const connection = ws;
      void harnessUpdater.apply({ ...msg, type: "update_harness" }, () => metadata.agents,
        () => registered && ws === connection && ws?.readyState === WebSocket.OPEN &&
          discoveryCoordinator.idle && sessions.liveSessionIds().length === 0 &&
          (!automatic || (!sessionStarts.busy && !agentTuiPreparations.busy && !npmRecovery.running &&
            !shells.snapshots().some(shell => shell.status !== "exited") &&
            !metadata.providerLogins?.some(login => ["starting", "awaiting_code", "waiting_for_provider"].includes(login.status)))) &&
          antigravitySetup.current().managedInstall?.operation?.status !== "running",
        async () => {
          await runDiscovery(false, false);
          return discoveryCoordinator.idle;
        }, runnerSupportsProtocol(controlPlaneProtocolVersion, "verifiedHarnessReleases"),
        automatic ? () => authorizeActivation(msg.requestId) : undefined)
        .then(outcome => sendUp({ type: "harness_update_result", requestId: msg.requestId, outcome }));
      break;
    }
    case "rediscover":
      log("rediscover requested");
      void runDiscovery(true);
      break;
    case "antigravity_setup": {
      if (!runnerSupportsProtocol(controlPlaneProtocolVersion, "antigravitySetup")) break;
      const reply = (result: { ok: true } | { ok: false; error: string }) => sendUp({
        type: "antigravity_setup_result", requestId: msg.requestId, ...result, setup: antigravitySetupForPeer(antigravitySetup.current()),
      });
      if (msg.runnerId !== config.runnerId) { reply({ ok: false, error: "Google Antigravity setup targeted a different machine." }); break; }
      try {
        if (msg.action === "check") {
          // The reply confirms the check started; its outcome arrives as antigravity_setup_updated.
          // A person's check also reads Google's latest release, to offer an update.
          void antigravitySetup.check("always");
        } else if (msg.action === "start_sign_in") {
          antigravitySetup.startSignIn();
        } else if (msg.action === "submit_code") {
          antigravitySetup.submitCode(msg.operationId ?? "", msg.code ?? "");
        } else if (msg.action === "cancel_sign_in") {
          antigravitySetup.cancelSignIn(msg.operationId ?? "");
        } else if (msg.action === "install") {
          // v404: an explicit Install or Update. Progress and outcome arrive as antigravity_setup_updated.
          if (!runnerSupportsProtocol(controlPlaneProtocolVersion, "antigravityManagedInstall")) {
            reply({ ok: false, error: "Update the control plane to install Google Antigravity from Connections." });
            break;
          }
          const connection = ws;
          antigravitySetup.startInstall({
            legacyControlPlane: !runnerSupportsProtocol(controlPlaneProtocolVersion, "verifiedHarnessReleases"),
            offerId: msg.offerId,
            idle: () => registered && ws === connection && ws?.readyState === WebSocket.OPEN &&
              !harnessUpdater.running && !npmRecovery.running && sessions.liveSessionIds().length === 0,
          });
        } else {
          reply({ ok: false, error: "Unknown Google Antigravity setup action." });
          break;
        }
        reply({ ok: true });
      } catch (error) {
        reply({ ok: false, error: errText(error) });
      }
      break;
    }
    case "configure_runner_capacity":
      if (!runnerSupportsProtocol(controlPlaneProtocolVersion, "machineRunnerCapacity")) break;
      if (sessions.configureCapacity(msg)) {
        metadata.runtime!.maxConcurrentSessions = msg.configuredUnits;
        log(`Runner Capacity updated to ${msg.configuredUnits} units (revision ${msg.revision})`);
      }
      break;
    case "configure_reviewer_security":
      if (!runnerSupportsProtocol(controlPlaneProtocolVersion, "reviewerSecurityPolicy")) break;
      if (reviewerSecurity.apply(msg)) {
        log(`Reviewer Executable Policy updated to ${msg.policy} (revision ${msg.revision})`);
        void runDiscovery(true);
      }
      break;
    case "configure_automatic_account_switch":
      if (!runnerSupportsProtocol(controlPlaneProtocolVersion, "automaticProviderAccountSwitch")) break;
      if (sessions.configureAutomaticAccountSwitch(msg)) {
        automaticAccountSwitchConfigurationSynchronized = true;
        sessions.setAutomaticAccountSwitchAuthorityReady(automaticAccountSwitchAuthorityReady(
          controlPlaneProtocolVersion, harnessInstallationChoices, automaticAccountSwitchConfigurationSynchronized));
        log(`Automatic Account Switching ${msg.enabled ? "enabled" : "disabled"} (revision ${msg.revision})`);
      }
      break;
    case "refresh_subscription_usage":
      if (!shouldPublishSubscriptionUsageInventory(discoveryDone, controlPlaneProtocolVersion)) {
        sendUp({
          type: "subscription_usage_refresh_result",
          requestId: msg.requestId,
          ok: false,
          error: "subscription usage refresh is unavailable until agent discovery completes",
        });
        break;
      }
      const refreshOptions = msg.staleOnly === true
        ? { staleOnly: true, ...(typeof msg.maxAgeMs === "number" ? { maxAgeMs: msg.maxAgeMs } : {}) }
        : undefined;
      void (msg.providerAccountId
        ? subscriptionUsage.refreshAccount(msg.providerAccountId, refreshOptions)
        : msg.sourceId
          ? subscriptionUsage.refreshSourceById(msg.sourceId, refreshOptions)
          : subscriptionUsage.refreshAll(refreshOptions))
        .then((snapshots) => sendUp({
          type: "subscription_usage_refresh_result",
          requestId: msg.requestId,
          ok: true,
          snapshots,
        }))
        .catch((error) => sendUp({
          type: "subscription_usage_refresh_result",
          requestId: msg.requestId,
          ok: false,
          error: `subscription usage refresh failed: ${errText(error)}`,
        }));
      break;
    case "start_provider_login":
      if (!runnerSupportsProtocol(controlPlaneProtocolVersion, "providerLogin")) break;
      if (msg.runnerId !== config.runnerId) {
        sendUp({
          type: "provider_login_result",
          requestId: msg.requestId,
          action: "start",
          ok: false,
          error: "Provider sign-in targeted a different Machine.",
        });
        break;
      }
      if (msg.accountId !== undefined && msg.newAccountId !== undefined) {
        sendUp({
          type: "provider_login_result",
          requestId: msg.requestId,
          action: "start",
          ok: false,
          error: "Provider sign-in cannot name both a new and an existing account.",
        });
        break;
      }
      runCommandTask("start_provider_login", providerLoginSupervisor.startAccount(
        msg.accountId ? { accountId: msg.accountId } : {
          provider: msg.provider!, label: msg.label!,
          newAccountId: msg.newAccountId,
          // A managed profile needs a v225 control plane's grant; anything else keeps today's HOME.
          ...(typeof msg.profileGrantId === "string" && runnerSupportsProtocol(controlPlaneProtocolVersion, "providerProfiles")
            ? { profileGrantId: msg.profileGrantId } : {}),
        },
        msg.installationSelections,
      ).then((login) => sendUp({
        type: "provider_login_result",
        requestId: msg.requestId,
        action: "start",
        ok: true,
        login,
      })).catch((error) => sendUp({
        type: "provider_login_result",
        requestId: msg.requestId,
        action: "start",
        ok: false,
        ...providerLoginStartFailure(error),
      })));
      break;
    case "import_provider_credential": {
      if (!runnerSupportsProtocol(controlPlaneProtocolVersion, "providerCredentialImport")) break;
      const refuse = (code: ProviderCredentialImportCode, error: string) =>
        sendUp({ type: "import_provider_credential_result", requestId: msg.requestId, ok: false, code, error });
      if (msg.runnerId !== config.runnerId) { refuse("FAILED", "The import targeted a different Machine."); break; }
      if (!runnerSupportsProtocol(controlPlaneProtocolVersion, "providerProfiles")) {
        refuse("UNSUPPORTED", "This control plane did not negotiate provider profiles.");
        break;
      }
      runCommandTask("import_provider_credential", providerLoginSupervisor.importAccount({
        provider: msg.provider, label: msg.label, source: msg.source, accountId: msg.accountId, profileGrantId: msg.profileGrantId,
      }).then(({ accountId, profileId }) => sendUp({
        type: "import_provider_credential_result", requestId: msg.requestId, ok: true, accountId, profileId,
      })).catch((error) => error instanceof ProviderCredentialImportError
        ? refuse(error.code, error.message)
        : refuse("FAILED", "The sign-in could not be copied. Sign in to create the profile instead.")));
      break;
    }
    case "submit_provider_login_code":
      if (!runnerSupportsProtocol(controlPlaneProtocolVersion, "providerLogin")) break;
      try {
        const login = providerLoginSupervisor.submitCode(msg.operationId, msg.code);
        sendUp({
          type: "provider_login_result",
          requestId: msg.requestId,
          action: "submit_code",
          ok: true,
          login,
        });
      } catch (error) {
        sendUp({
          type: "provider_login_result",
          requestId: msg.requestId,
          action: "submit_code",
          ok: false,
          error: errText(error),
        });
      }
      break;
    case "cancel_provider_login":
      if (!runnerSupportsProtocol(controlPlaneProtocolVersion, "providerLogin")) break;
      try {
        const login = providerLoginSupervisor.cancel(msg.operationId);
        sendUp({
          type: "provider_login_result",
          requestId: msg.requestId,
          action: "cancel",
          ok: true,
          login,
        });
      } catch (error) {
        sendUp({
          type: "provider_login_result",
          requestId: msg.requestId,
          action: "cancel",
          ok: false,
          error: errText(error),
        });
      }
      break;
    case "remove_provider_account":
      if (!runnerSupportsProtocol(controlPlaneProtocolVersion, "providerAccountRemoval")) break;
      if (msg.runnerId !== config.runnerId) {
        sendUp({
          type: "remove_provider_account_result",
          requestId: msg.requestId,
          ok: false,
          error: "Account removal targeted a different Machine.",
        });
        break;
      }
      runCommandTask("remove_provider_account", (runnerSupportsProtocol(controlPlaneProtocolVersion, "providerProfiles")
        ? removeProviderAccountWithProfile(providerProfileCommands, msg.accountId)
        : providerLoginSupervisor.removeAccount(msg.accountId))
        .then(({ credentialsRetained }) => sendUp({
          type: "remove_provider_account_result",
          requestId: msg.requestId,
          ok: true,
          credentialsRetained,
        }))
        .catch((error) => sendUp({
          type: "remove_provider_account_result",
          requestId: msg.requestId,
          ok: false,
          error: errText(error),
        })));
      break;
    case "remove_workspace": {
      if (!runnerSupportsProtocol(controlPlaneProtocolVersion, "workspaceRemoval")) break;
      const result = msg.runnerId !== config.runnerId
        ? { ok: false as const, error: "Workspace removal targeted a different machine." }
        : removeConfiguredWorkspace({
          workspaces: config.workspaces,
          removals: workspaceRemovals,
          workspaceId: msg.workspaceId,
          path: msg.path,
          sessionRunningIn: (workspaceId) => sessions.liveSessionIds()
            .some((sessionId) => store.readMeta(sessionId)?.workspaceId === workspaceId),
        });
      if (result.ok && result.removed) {
        // Every reader of the live configuration stops using it now; these two copied it at startup.
        metadata.workspaces = metadata.workspaces.filter((workspace) => workspace.id !== msg.workspaceId);
        sessions.configureSharedDirectories(config.workspaces, sharedDirectoryForbiddenRoots);
        sessions.setConfiguredProjectPaths(config.workspaces.map((workspace) => workspace.path));
        log(`workspace ${msg.workspaceId} (${msg.path}) removed; recorded in ${workspaceRemovals.file}`);
      }
      sendUp({
        type: "remove_workspace_result",
        requestId: msg.requestId,
        ok: result.ok,
        ...(result.ok ? {} : { error: result.error }),
      });
      break;
    }
    case "adopt_provider_profile":
      if (!runnerSupportsProtocol(controlPlaneProtocolVersion, "providerProfiles")) break;
      runCommandTask("adopt_provider_profile", adoptProviderProfileCommand(providerProfileCommands, msg).then(sendUp));
      break;
    case "revoke_provider_profile_grant":
      if (!runnerSupportsProtocol(controlPlaneProtocolVersion, "providerProfiles")) break;
      runCommandTask("revoke_provider_profile_grant", revokeProviderProfileGrantCommand(providerProfileCommands, msg).then(sendUp));
      break;
    case "inspect_provider_home_lease":
      if (!runnerSupportsProtocol(controlPlaneProtocolVersion, "providerHomeLeaseRecovery")) break;
      runCommandTask("inspect_provider_home_lease", inspectProviderHomeLeaseCommand(providerHomeLeaseCommands, msg).then(sendUp));
      break;
    case "recover_provider_home_lease":
      if (!runnerSupportsProtocol(controlPlaneProtocolVersion, "providerHomeLeaseRecovery")) break;
      runCommandTask("recover_provider_home_lease", recoverProviderHomeLeaseCommand(providerHomeLeaseCommands, msg).then(sendUp));
      break;
    case "generate_session_title": {
      if (msg.mode === "custom_model_endpoint") {
        if (!runnerSupportsProtocol(controlPlaneProtocolVersion, "sessionCustomModelNaming")) {
          sendUp({
            type: "generate_session_title_result",
            requestId: msg.requestId,
            ok: false,
            code: "provider_unsupported",
            phase: "preflight",
          });
          break;
        }
        runCommandTask(
          "generate_session_title",
          sessionNamingCustomModel.generateResult(msg).then((result) => sendUp(result)),
        );
        break;
      }
      if (msg.target && !runnerSupportsProtocol(controlPlaneProtocolVersion, "sessionNamingTargets")) {
        sendUp({
          type: "generate_session_title_result",
          requestId: msg.requestId,
          ok: false,
          code: "provider_unsupported",
          phase: "preflight",
        });
        break;
      }
      const meta = msg.target ? undefined : store.readMeta(msg.sessionId);
      const agent = msg.target
        ? metadata.agents.find((candidate) => candidate.id === msg.target!.agentId &&
            (candidate.driver ?? "acp") === msg.target!.driver)
        : meta?.agentId
          ? metadata.agents.find((candidate) =>
            candidate.id === meta.agentId &&
            (candidate.driver ?? "acp") === meta.driver &&
            JSON.stringify(candidate.context ?? { kind: "native" }) === JSON.stringify(meta.context),
          )
          : undefined;
      const env = agent
        ? runnerLocalAgentEnv(agent.id, agent.driver ?? "acp", agent.context ?? { kind: "native" })
        : {};
      if (meta?.providerCredentialHome && meta.providerAccountProvider) {
        Object.assign(env, providerAccountEnvironment({
          provider: meta.providerAccountProvider,
          credentialHome: meta.providerCredentialHome,
        }));
      } else if (agent && !meta) {
        let account: ReturnType<typeof selectProviderAccount>;
        try {
          account = selectProviderAccount(
            config.providerAccounts,
            agent,
            agent.driver ?? "acp",
            undefined,
            process.platform,
            (candidate) => providerProfileGrants.usable(candidate),
          );
        } catch {
          sendUp({
            type: "generate_session_title_result",
            requestId: msg.requestId,
            ok: false,
            code: "account_unavailable",
            phase: "preflight",
          });
          break;
        }
        if (account) Object.assign(env, providerAccountEnvironment(account));
      }
      runCommandTask("generate_session_title", sessionNaming.execute(
        msg,
        agent,
        env,
        controlPlaneProtocolVersion,
      ).then((result) => sendUp(result)));
      break;
    }
    case "run_decision": {
      const refuse = (errorClass: "runner_incapable" | "authentication") => sendUp({
        type: "run_decision_result",
        requestId: msg.requestId,
        ok: false,
        errorClass,
        phase: "preflight",
      });
      if (!runnerSupportsProtocol(controlPlaneProtocolVersion, "decisionModel")) {
        refuse("runner_incapable");
        break;
      }
      const agent = metadata.agents.find((candidate) => candidate.id === msg.target.agentId &&
        (candidate.driver ?? "acp") === msg.target.driver);
      const env = agent
        ? runnerLocalAgentEnv(agent.id, agent.driver ?? "acp", agent.context ?? { kind: "native" })
        : {};
      if (agent) {
        let account: ReturnType<typeof selectProviderAccount>;
        try {
          account = selectProviderAccount(
            config.providerAccounts,
            agent,
            agent.driver ?? "acp",
            undefined,
            process.platform,
            (candidate) => providerProfileGrants.usable(candidate),
          );
        } catch {
          refuse("authentication");
          break;
        }
        if (account) Object.assign(env, providerAccountEnvironment(account));
      }
      runCommandTask("run_decision", decisionCalls.execute(msg, agent, env).then((result) => sendUp(result)));
      break;
    }
    case "configure_session_naming_custom_model": {
      if (!runnerSupportsProtocol(controlPlaneProtocolVersion, "sessionCustomModelNaming")) break;
      const result = sessionNamingCustomModel.result(msg.requestId, "configure", () =>
        sessionNamingCustomModel.configure({ endpoint: msg.endpoint, model: msg.model, timeoutMs: msg.timeoutMs }, msg.apiKey),
      );
      metadata.sessionNamingCustomModel = sessionNamingCustomModel.status();
      sendUp(result);
      break;
    }
    case "delete_session_naming_custom_model_key": {
      if (!runnerSupportsProtocol(controlPlaneProtocolVersion, "sessionCustomModelNaming")) break;
      const result = sessionNamingCustomModel.result(msg.requestId, "delete_api_key", () =>
        sessionNamingCustomModel.deleteApiKey(),
      );
      metadata.sessionNamingCustomModel = sessionNamingCustomModel.status();
      sendUp(result);
      break;
    }
    case "test_session_naming_custom_model":
      if (runnerSupportsProtocol(controlPlaneProtocolVersion, "sessionCustomModelNaming")) {
        runCommandTask(
          "test_session_naming_custom_model",
          sessionNamingCustomModel.testResult(msg.requestId).then((result) => sendUp(result)),
        );
      }
      break;
    case "logout_agent":
      runCommandTask("logout_agent", sessions.logoutAgent(msg.sessionId).then((result) =>
        sendUp({
          type: "logout_agent_result",
          requestId: msg.requestId,
          ok: result.ok,
          error: result.error,
        }),
      ));
      break;
    case "assistant_harness_readiness":
      sendUp({
        type: "assistant_harness_readiness_result",
        requestId: msg.requestId,
        ok: sessions.assistantHarnessReady(msg),
      });
      break;
    case "switch_session_provider_account":
      runCommandTask(
        "switch_session_provider_account",
        (msg.assistantThread
          ? sessions.changeAssistantThreadAccount(msg.sessionId, msg.providerAccountId, msg.assistantThread)
          : sessions.switchProviderAccount(msg.sessionId, msg.providerAccountId)).then((result) =>
          sendUp({
            type: "switch_session_provider_account_result",
            requestId: msg.requestId,
            ok: result.ok,
            scheduled: result.scheduled,
            error: result.error,
          }),
        ),
      );
      break;
    case "session_location_switch":
      runCommandTask(
        "session_location_switch",
        sessions.requestLocationSwitch(msg).then((result) =>
          sendUp({
            type: "session_location_switch_result",
            requestId: msg.requestId,
            sessionId: msg.sessionId,
            ok: result.ok,
            ...(result.error ? { error: result.error } : {}),
          }),
        ),
      );
      break;
    case "registered_location_switch_lookup_result":
      if (typeof msg.workspacePath === "string" || msg.workspacePath === null) {
        registeredLocationSwitchLookups.get(msg.requestId)?.(msg.workspacePath);
      }
      break;
    case "prepare_session_role":
      runCommandTask("prepare_session_role", sessions.prepareSessionRole(msg, () => {
        removeAgentControlFiles(msg.sessionId, agentControlHost.configDir);
        removeClaudeHookFiles(msg.sessionId, claudeHookHost.configDir);
      }, () => shells.snapshots().some((shell) => shell.sessionId === msg.sessionId && shell.kind === "agent_tui" && shell.status !== "exited")).then(sendUp));
      break;
    case "commit_session_role":
      sendUp(sessions.commitSessionRole(msg));
      break;
    case "inspect_provider_authentication":
      runCommandTask(
        "inspect_provider_authentication",
        sessions.inspectProviderAuthentication(msg.sessionId, msg.recoveryRequestId)
          .catch(() => ({ ok: false as const, error: "the provider identity check failed" }))
          .then((result) => sendUp({
            type: "inspect_provider_authentication_result",
            requestId: msg.requestId,
            ok: result.ok,
            ...(result.ok ? { identity: result.identity } : { error: result.error }),
          })),
      );
      break;
    case "select_provider_authentication_account":
      runCommandTask(
        "select_provider_authentication_account",
        sessions.selectProviderAuthenticationAccount(
          msg.sessionId,
          msg.recoveryRequestId,
          msg.providerAccountId,
          msg.expectedProviderAccountId,
          msg.resolvedBy,
        ).catch((error: unknown) => {
          log(`provider authentication account selection failed: ${errText(error)}`);
          return { ok: false, code: undefined, error: "the account selection could not be completed" };
        }).then((result) => sendUp({
          type: "select_provider_authentication_account_result",
          requestId: msg.requestId,
          ok: result.ok,
          ...(result.code ? { code: result.code } : {}),
          ...(result.error ? { error: result.error } : {}),
        })),
      );
      break;
    case "acp_registry_approval":
      void (async () => {
        const fail = (error: string) => sendUp({
          type: "acp_registry_approval_result",
          requestId: msg.requestId,
          agentId: msg.agentId,
          action: msg.action,
          ok: false,
          error,
        });
        if (msg.runnerId !== config.runnerId) return fail("registry approval targeted a different runner");
        if (msg.confirmation !== "explicit") return fail("explicit registry confirmation is required");
        if (!config.features.acpRegistry) return fail("ACP Registry is disabled by runner policy");
        try {
          await updateRegistryApproval({
            dataDir: config.dataDir,
            allowedAgentIds: config.acpRegistryAgents,
            agentId: msg.agentId,
            schemaVersion: msg.schemaVersion,
            adapterVersion: msg.adapterVersion,
            action: msg.action,
          });
          sendUp({
            type: "acp_registry_approval_result",
            requestId: msg.requestId,
            agentId: msg.agentId,
            action: msg.action,
            ok: true,
          });
          void runDiscovery(true);
        } catch (error) {
          fail(errText(error));
        }
      })();
      break;
    case "skills_sync":
      chunkedSkillsSync.reset();
      if (msg.runnerId !== config.runnerId) {
        sendSkillState({
          type: "skills_state",
          runnerId: config.runnerId,
          ...(msg.requestId !== undefined ? { requestId: msg.requestId } : {}),
          deployed: [],
          unmanaged: [],
          removals: [],
          error: "skills sync targeted a different runner",
        });
        break;
      }
      lastDesiredSkills = msg.skills;
      queueSkillsReconcile(msg.requestId);
      break;
    case "skill_snapshot":
      if (msg.runnerId === config.runnerId) sendUp(machineSkillSnapshots.handle(msg));
      break;
    case "skill_adoption":
      queueSkillAdoption(msg);
      break;
    case "skill_adoption_recovery":
      if (runnerSupportsProtocol(controlPlaneProtocolVersion, "machineSkillAdoptionRecovery")) {
        queueSkillAdoptionRecovery(msg);
      }
      break;
    case "skill_drift":
      if (runnerSupportsProtocol(controlPlaneProtocolVersion, "skillDrift")) queueSkillDrift(msg);
      break;
    case "skill_kept_aside":
      if (runnerSupportsProtocol(controlPlaneProtocolVersion, "skillKeptAsideCopies")) queueSkillKeptAside(msg);
      break;
    case "skills_sync_manifest":
      beginChunkedSkillsSync(msg);
      break;
    case "skills_sync_content":
      acceptChunkedSkillContent(msg);
      break;
    case "skills_sync_complete":
      completeChunkedSkillsSync(msg);
      break;
    case "git_action":
      runCommandTask("git_action", handleGitAction(msg));
      break;
    case "session_history": {
      // Reply with the session's event log from the box store (control plane lazy-hydration).
      try {
        const events = sessions.history(msg.sessionId, msg.afterSeq);
        sendUp({ type: "session_history_result", requestId: msg.requestId, sessionId: msg.sessionId, ok: true, events });
      } catch (error) {
        const detail = errText(error).replace(/[\u0000-\u001f\u007f]/gu, " ").slice(0, 240);
        sendUp({ type: "session_history_result", requestId: msg.requestId, sessionId: msg.sessionId, ok: false, error: detail });
      }
      break;
    }
    case "session_history_page": {
      const result = sessions.historyPage(msg.sessionId, {
        afterSeq: msg.afterSeq,
        limit: msg.limit,
        ...(msg.logEpoch === undefined ? {} : { logEpoch: msg.logEpoch }),
        ...(msg.throughSeq === undefined ? {} : { throughSeq: msg.throughSeq }),
        ...(msg.opening === undefined ? {} : { opening: msg.opening }),
        ...(msg.indexedOnly === undefined ? {} : { indexedOnly: msg.indexedOnly }),
        ...(msg.maxBytes === undefined ? {} : { maxBytes: msg.maxBytes }),
      });
      sendUp(result.ok
        ? {
            type: "session_history_page_result",
            requestId: msg.requestId,
            sessionId: msg.sessionId,
            ok: true,
            events: result.events,
            page: result.page,
          }
        : {
            type: "session_history_page_result",
            requestId: msg.requestId,
            sessionId: msg.sessionId,
            ok: false,
            code: result.code,
            error: result.error,
          });
      break;
    }
    case "list_external_sessions":
      runCommandTask("list_external_sessions", handleListExternal(msg.requestId, msg.agentId));
      break;
    case "adopt_session":
      runCommandTask("adopt_session", handleAdopt(msg));
      break;
    case "trim_session_history":
      runCommandTask("trim_session_history", (async () => {
        try {
          const result = await sessions.trimArchivedHistory(msg);
          log(JSON.stringify({ event: "runner_history_retention", sessionId: msg.sessionId, requestId: msg.requestId, ...result }));
          sendUp({ type: "trim_session_history_result", requestId: msg.requestId, sessionId: msg.sessionId, ok: true, ...result });
        } catch (error) {
          log(JSON.stringify({ event: "runner_history_retention_deferred", sessionId: msg.sessionId, requestId: msg.requestId }));
          sendUp({ type: "trim_session_history_result", requestId: msg.requestId, sessionId: msg.sessionId, ok: false, error: errText(error) });
        }
      })());
      break;
    case "reprocess_session":
      runCommandTask("reprocess_session", handleReprocess(msg));
      break;
    case "list_directory":
      runCommandTask("list_directory", handleListDirectory(msg));
      break;
    case "list_session_files":
      runCommandTask("list_session_files", handleListSessionFiles(msg));
      break;
    case "read_session_file":
      runCommandTask("read_session_file", handleReadSessionFile(msg));
      break;
    case "search_workspace_references":
      runCommandTask("search_workspace_references", handleSearchWorkspaceReferences(msg));
      break;
    case "create_workspace_reference":
      runCommandTask("create_workspace_reference", handleCreateWorkspaceReference(msg));
      break;
    case "shell_open": {
      runCommandTask("shell_open", handleShellOpenCommand(msg, {
        waitForSessionStart: (sessionId) => sessionStarts.wait(sessionId),
        registerPending: (shellId) => pendingShellOpenCancellations.register(shellId),
        unregisterPending: (shellId) => pendingShellOpenCancellations.unregister(shellId),
        consumeCancellation: (shellId) => pendingShellOpenCancellations.consume(shellId),
        sessionCanOpen: (sessionId) => sessions.sessionCanOpen(sessionId),
        resolveTarget: (sessionId) => sessionFilesTarget(sessionId),
        targetError: (target) => sessionFilesTargetError(target),
        resolveCleanupBoundary: (sessionId, worktreePath) =>
          sessions.worktreeShellCleanupBoundary(sessionId, worktreePath),
        launchEpoch: (sessionId) => sessions.agentTuiLaunchEpoch(sessionId),
        resolveAgentTuiLaunch: (meta, assertCurrent) => agentTuiPreparations.run(meta.sessionId, (signal) => prepareAgentTuiLaunch(meta, {
          signal,
          controlPlaneProtocolVersion,
          acquireProviderHome: (prepared) => sessions.acquireAgentTuiProviderHome(prepared),
          executionIsolationMode: config.executionIsolation.mode,
          prepareScratch: (prepared) => sessions.prepareOrchestratorScratch(prepared),
          // Deletion arriving during that awaited scratch preparation must refuse the open before
          // `provision` writes an agent-control credential file or registers a credential (#1379).
          assertSessionNotDeleted: (sessionId) => void agentTuiSessionMeta(sessionId),
          assertLaunchCurrent: assertCurrent,
          agentEnvironment: sessionAgentEnvironment,
          provision: async (prepared) => {
            prepared.env = agentTuiProviderEnvironment(prepared, sessionAgentEnvironment(prepared));
            const providerRelay = await providerAgentControlRelay(prepared);
            // A session deleted while its relay was prepared mints no credential (#1735).
            agentTuiSessionMeta(prepared.sessionId);
            await provisionAgentControl(prepared, {
              signal,
              owner: signal, // One per open, so it identifies this launch.
              controlPlaneUrl: config.controlPlaneUrl, controlPlaneProtocolVersion,
              allowInsecureTransport, registerCredential: registerAgentControlCredential,
              executionIsolationMode: config.executionIsolation.mode,
              ...providerRelay,
              // Codex's own configuration governs a TUI's approvals, so its boundary stays unrecorded.
              commandNetwork: { namespace: currentNetworkNamespace() },
              orchestratorProjectPaths: config.workspaces.map((workspace) => workspace.path),
              assistantProxy: assistantProxies,
              assistantConfigDir: claudeHookHost.configDir,
            }, log, agentControlHost);
          },
          releaseProvisioned: (sessionId) => releaseDeletedSessionAgentControl({ sessionId, owner: signal }, {
            configDir: agentControlHost.configDir,
            isDeleted: (id) => store.isDeleted(id),
            closeRelays: (id) => Promise.all([agentControlRelays.close(id), agentControlFifoRelays?.close(id)]),
            log,
          }),
          // A Codex TUI denies the runner's hook state directory through its own sandbox (#1336).
          hookStateDir: claudeHookHost.configDir,
          // The TUI is a spawn like any other: it gets the same fresh settings document and the
          // same live protection list a runner-driven launch gets (#1337).
          provisionManagedWorktreeGuard: (prepared, cwd, observer) => provisionAgentTuiManagedWorktreeGuard(
            prepared,
            {
              controlPlaneUrl: config.controlPlaneUrl,
              controlPlaneProtocolVersion,
              enabled: claudeHookFeatureEnabled,
              onProcess: observer?.onProcess,
              allowInsecureTransport,
              registerCredential: registerPolicyHookCredential,
              // Resolved when provisioning runs, never from the launch snapshot: that snapshot
              // predates the awaited worktree proof and the Orchestrator's scratch and credential
              // preparation, and writing a stale inventory would overwrite the live refresh —
              // leaving a worktree created in that window unprotected for the running provider
              // too. A session deleted inside the same window is refused here, before the guard
              // writes anything (#1337).
              protections: () => sessions.managedWorktreeGuardProtections(
                agentTuiSessionMeta(prepared.sessionId),
              ),
              guardSocket: () => memoryGuardSocket(prepared, () => sessions.managedWorktreeGuardProtections(
                agentTuiSessionMeta(prepared.sessionId),
              )),
            },
            log,
            claudeHookHost,
            cwd,
          ),
        })),
        open: (message, target, launch, cleanupBoundary) => {
          // Once the TUI process exists it owns the launch's provider-HOME reference (#3238): the
          // reference settles on the TUI tree's proof when the TUI ends, however it ends.
          const providerHome = launch?.providerHome;
          const opened = shells.open(
            message.shellId,
            message.sessionId,
            target.root,
            target.context,
            { cols: message.cols, rows: message.rows },
            {
              name: message.name,
              createdAt: message.createdAt,
              kind: message.kind,
              launch,
              ...cleanupBoundary,
              ...(providerHome ? {
                onEnded: (proven: boolean) => {
                  void providerHome.settle(proven).catch((error) => {
                    log(`Agent TUI provider-home settlement failed: ${errText(error)}`);
                  });
                },
              } : {}),
            },
          );
          // Recorded only once the TUI really is running. The protection set is read NOW, not from
          // the launch: a worktree created while the launch was being prepared is as unprotected in
          // an unguarded TUI as one created afterwards (#1438).
          // The shell is already running, so bookkeeping must not fail the open it follows.
          try {
            const current = launch ? store.readMeta(message.sessionId) : null;
            const notice = launch && unguardedAgentTuis.opened(
              message.shellId,
              message.sessionId,
              launch.managedWorktreeGuard,
              current ? sessions.managedWorktreeGuardProtections(current).length : 0,
            );
            if (notice) sessions.noticeManagedWorktreeGuard(message.sessionId, notice);
          } catch (error) {
            log(`managed worktree guard notice failed: ${errText(error)}`);
          }
          return opened;
        },
        send: (result) => sendUp(result),
        errorText: (error) => errText(error),
        providerHomeRefusal: (error, meta) =>
          runnerSupportsProtocol(controlPlaneProtocolVersion, "providerHomeAgentTuiRefusals")
            ? providerHomeLaunchRefusal(error, meta) : undefined,
      }));
      break;
    }
    case "shell_resize":
      shells.resize(msg.shellId, msg.cols, msg.rows);
      break;
    case "shell_input":
      // Dead-target writes surface as a synthetic exit so the dashboard's tab closes cleanly
      // instead of swallowing keystrokes (phantom-resolution lesson from the approvals work).
      if (!shells.input(msg.shellId, msg.data)) {
        sendUp({ type: "shell_exit", sessionId: "", shellId: msg.shellId, code: null });
      }
      break;
    case "shell_close":
      pendingShellOpenCancellations.cancel(msg.shellId);
      shells.close(msg.shellId);
      break;
    case "host_action":
      runCommandTask("host_action", handleHostAction(msg));
      break;
  }
}

/** Open-in-editor / reveal: resolve the target like files/shells do, then hand off to the OS. */
async function handleHostAction(msg: HostActionMessage): Promise<void> {
  const reply = (r: { ok: true } | { ok: false; error: string }) =>
    sendUp({ type: "host_action_result", requestId: msg.requestId, ...r });
  let root: string;
  let context: AgentContext;
  if (msg.path) {
    // Explicit path (project-level reveal) — native host context. A POSIX-style path on a
    // Windows host is a WSL workspace root; without a distro there is no way to build the
    // \\wsl.localhost UNC path, so refuse clearly instead of opening a nonsense location.
    if (process.platform === "win32" && msg.path.startsWith("/")) {
      return reply({ ok: false, error: "this looks like a WSL path — project-level reveal can't resolve its distro yet" });
    }
    root = msg.path;
    context = { kind: "native" };
  } else {
    const target = msg.sessionId ? await sessionFilesTarget(msg.sessionId) : null;
    const targetError = sessionFilesTargetError(target);
    if (targetError || !target || target === "pending" || "invalid" in target) {
      return reply({ ok: false, error: targetError ?? "unknown session" });
    }
    root = target.root;
    context = target.context;
  }
  try {
    reply(await runHostAction(msg.action, root, context));
  } catch (err) {
    reply({ ok: false, error: errText(err) });
  }
}

/**
 * The session's CURRENT metadata for a Native TUI launch, or the shell-open refusal once deletion
 * has fenced it.
 *
 * Every preparation step that writes runner-owned state for a TUI open resolves the session
 * through this, and does so before it writes: `delete_session` removes this session's hook (#1337)
 * and agent-control (#1379) files synchronously, while the availability check that refuses the
 * open runs only after the launch has been built. Recreating either set in that window leaves
 * live-looking credential material behind, for a session that no longer exists, until the next
 * runner startup sweep. Reading the current metadata rather than the launch snapshot matters for
 * the same reason: the snapshot predates the awaited preparation this fence exists to cover.
 */
function agentTuiSessionMeta(sessionId: string): SessionMeta {
  const current = store.readMeta(sessionId);
  if (!current || store.isDeleted(sessionId)) throw new Error("session is being deleted");
  if (current.roleConversion && current.roleConversion.state !== "applied") throw new Error("wait for the session role change to finish");
  return current;
}

/** Files/shells: resolve the session's root from box meta (worktreePath ?? repoPath) — the
 * dashboard only ever names root-relative paths, in this box's own context (native or WSL).
 * "pending" while worktree setup is still in flight: falling back to repoPath in that window
 * would put a shell/browser in the shared base checkout while the agent lands in the worktree, and
 * the worktree a restart is reattaching is not verified yet. */
async function sessionFilesTarget(
  sessionId: string,
): Promise<{ root: string; context: AgentContext; meta: SessionMeta } | "pending" | { invalid: string } | null> {
  const meta = store.readMeta(sessionId);
  if (!meta || store.isDeleted(sessionId)) return null;
  if (meta.worktreePending) return "pending";
  // A selected worktree can disappear or be replaced between turns exactly as it can before a
  // provider launch, and shells, the Native TUI, and Files would otherwise open on whatever now
  // occupies the path — or report a bare ENOENT for a directory the user never chose.
  const failure = await sessions.sessionWorktreeRootFailure(meta);
  // Verification awaits Git. Answer with metadata read after that window, never the snapshot taken
  // before it: a selection that moved, or a session deleted, while the proof was in flight would
  // otherwise be served the coordinate that was proved instead of the one now recorded.
  const latest = store.readMeta(sessionId);
  if (!latest || store.isDeleted(sessionId)) return null;
  if (latest.worktreePending) return "pending";
  if ((latest.worktreePath ?? null) !== (meta.worktreePath ?? null)) {
    return { invalid: "the session's worktree selection changed while it was being verified — try again" };
  }
  if (failure) {
    return { invalid: `the session's worktree could not be verified: ${failure}` +
      ` — restore ${latest.worktreePath ?? latest.worktreeRecovery?.selectedPath} or select another worktree for this session` };
  }
  return { root: latest.worktreePath ?? latest.repoPath, context: latest.context, meta: latest };
}

/** The unusable outcomes of sessionFilesTarget(), as one error string. */
function sessionFilesTargetError(
  target: Awaited<ReturnType<typeof sessionFilesTarget>>,
): string | null {
  if (target === "pending") return WORKTREE_PENDING_ERROR;
  if (!target) return "unknown session";
  return "invalid" in target ? target.invalid : null;
}

const WORKTREE_PENDING_ERROR = "the session's worktree is still being prepared — try again in a moment";

async function handleListSessionFiles(msg: ListSessionFilesRequestMessage): Promise<void> {
  const target = await sessionFilesTarget(msg.sessionId);
  const targetError = sessionFilesTargetError(target);
  if (targetError || !target || target === "pending" || "invalid" in target) {
    return sendUp({ type: "list_session_files_result", requestId: msg.requestId, ok: false,
      error: targetError ?? "unknown session" });
  }
  try {
    const listing = await listSessionFiles(target.context, target.root, msg.path);
    sendUp({ type: "list_session_files_result", requestId: msg.requestId, ok: true, ...listing });
  } catch (err) {
    sendUp({ type: "list_session_files_result", requestId: msg.requestId, ok: false, error: errText(err) });
  }
}

async function handleReadSessionFile(msg: ReadSessionFileRequestMessage): Promise<void> {
  const target = await sessionFilesTarget(msg.sessionId);
  const targetError = sessionFilesTargetError(target);
  if (targetError || !target || target === "pending" || "invalid" in target) {
    return sendUp({ type: "read_session_file_result", requestId: msg.requestId, ok: false,
      error: targetError ?? "unknown session" });
  }
  try {
    const file = await readSessionFile(target.context, target.root, msg.path);
    sendUp({ type: "read_session_file_result", requestId: msg.requestId, ok: true, ...file });
  } catch (err) {
    sendUp({ type: "read_session_file_result", requestId: msg.requestId, ok: false, error: errText(err) });
  }
}

async function handleSearchWorkspaceReferences(msg: SearchWorkspaceReferencesRequestMessage): Promise<void> {
  const target = await sessionFilesTarget(msg.sessionId);
  const targetError = sessionFilesTargetError(target);
  if (targetError || !target || target === "pending" || "invalid" in target) {
    return sendUp({ type: "search_workspace_references_result", requestId: msg.requestId, ok: false,
      error: targetError ?? "unknown session" });
  }
  try {
    const found = await searchWorkspaceReferences(
      target.context, target.root, msg.query, msg.match, msg.fuzzyWithDirectories === true,
    );
    sendUp({ type: "search_workspace_references_result", requestId: msg.requestId, ok: true, ...found });
  } catch (err) {
    sendUp({ type: "search_workspace_references_result", requestId: msg.requestId, ok: false, error: errText(err) });
  }
}

async function handleCreateWorkspaceReference(msg: CreateWorkspaceReferenceRequestMessage): Promise<void> {
  const target = await sessionFilesTarget(msg.sessionId);
  const targetError = sessionFilesTargetError(target);
  if (targetError || !target || target === "pending" || "invalid" in target) {
    return sendUp({ type: "create_workspace_reference_result", requestId: msg.requestId, ok: false,
      error: targetError ?? "unknown session" });
  }
  try {
    await inspectWorkspaceReferenceDiff(msg.target, (scope) =>
      withGitExecutionContext(target.context, () => gitDiff(target.root, scope, {
        useWorktree: Boolean(target.meta.worktreePath),
        lastTurnBaseTree: target.meta.lastTurnBaseTree,
      })),
    );
    const reference = await createWorkspaceReference(target.context, target.root, msg.target);
    sendUp({ type: "create_workspace_reference_result", requestId: msg.requestId, ok: true, reference });
  } catch (err) {
    sendUp({ type: "create_workspace_reference_result", requestId: msg.requestId, ok: false, error: errText(err) });
  }
}

/** Browse the runner machine's filesystem so a dashboard can pick a workspace directory. */
async function handleListDirectory(msg: ListDirectoryRequestMessage): Promise<void> {
  try {
    const listing = await listDirectory(msg.context ?? { kind: "native" }, msg.path);
    sendUp({ type: "list_directory_result", requestId: msg.requestId, ok: true, ...listing });
  } catch (err) {
    sendUp({ type: "list_directory_result", requestId: msg.requestId, ok: false, error: errText(err) });
  }
}

/** Re-import an adopted session: re-read its original transcript with the current parser and replace
 * the stored event log, so formatting/parser improvements apply to an already-adopted session. */
async function handleReprocess(msg: ReprocessSessionMessage): Promise<void> {
  const { requestId, sessionId } = msg;
  const replyFail = (error: string) =>
    sendUp({ type: "reprocess_session_result", requestId, sessionId, ok: false, error });

  if (store.historyRetention(sessionId)) {
    return replyFail("Full history cannot be restored: the runner has trimmed this session’s log under archived-history retention.");
  }
  const meta = store.readMeta(sessionId);
  if (!meta || !meta.agentSessionId || !isAdoptedSession(meta)) {
    return replyFail("only adopted sessions can be re-imported");
  }
  if (sessions.isActive(sessionId)) {
    return replyFail("the session is busy — reprocess is only available when it's idle");
  }
  // Build the descriptor from the session's own (already trusted) metadata and read the transcript by
  // id directly — no capped enumeration, so an older adopted session is still found on disk.
  const descriptor: ExternalSessionDescriptor = {
    agentSessionId: meta.agentSessionId,
    driver: meta.driver,
    cwd: meta.repoPath,
    context: meta.context,
    title: meta.title,
    createdAt: meta.createdAt,
    updatedAt: meta.updatedAt,
    messageCount: 0,
  };
  try {
    const events = await readExternalTranscript(
      descriptor,
      undefined,
      meta.adoptedProviderState?.driver === "pi" ? meta.adoptedProviderState.sessionDir : undefined,
    );
    if (!events.length) return replyFail("the original CLI transcript could not be read (it may have been deleted)");
    const updated = sessions.reprocess(sessionId, events);
    if (!updated) return replyFail("the session is busy — try again when it's idle");
    sendUp({
      type: "reprocess_session_result",
      requestId,
      sessionId,
      ok: true,
      snapshot: sessions.snapshotForControlPlane(updated),
      ...(msg.deferHistory ? {} : {
        events: store.readEvents(sessionId), // exact until the socket-send peer projection
      }),
      eventCount: events.length,
    });
  } catch (err) {
    replyFail(errText(err));
  }
}

/** Phase 3: enumerate external (CLI-started) sessions on this box, excluding ones we already own. */
async function handleListExternal(requestId: string, agentId?: string): Promise<void> {
  try {
    const selectedAgent = agentId
      ? metadata.agents.find((agent) => agent.id === agentId && agent.available === true)
      : undefined;
    if (agentId && !selectedAgent) {
      sendUp({
        type: "list_external_sessions_result",
        requestId,
        ok: false,
        error: "the selected agent is not available on this runner",
      });
      return;
    }
    const selectedDriver = selectedAgent?.driver ?? (selectedAgent ? "acp" : undefined);
    const selectedContext = selectedAgent?.context ?? { kind: "native" as const };
    if (selectedDriver === "pi" && !runnerSupportsProtocol(controlPlaneProtocolVersion, "piExternalSessions")) {
      sendUp({
        type: "list_external_sessions_result",
        requestId,
        ok: false,
        error: "Pi session discovery requires a control-plane update",
      });
      return;
    }
    const stored = store.listSessions();
    const knownNative = new Set(
      stored.filter((m) => m.driver !== "acp").map((m) => m.agentSessionId).filter((id): id is string => id != null),
    );
    // Stamp each descriptor with whether THIS box can resume it (same resolver handleAdopt uses),
    // so the dashboard can label the action "Adopt & continue" vs "Adopt as read-only" truthfully.
    const knownAcp = new Set(
      stored.flatMap((m) => m.driver === "acp" && m.agentId && m.agentSessionId
        ? [acpSessionKey(m.agentId, m.agentSessionId)]
        : []),
    );
    const [nativeSessions, acpSessions] = await Promise.all([
      selectedDriver === "acp"
        ? Promise.resolve([])
        : listExternalSessions(
          knownNative,
          selectedDriver ? { driver: selectedDriver, context: selectedContext } : undefined,
        ).then((listed) => listed
          .filter((descriptor) => descriptor.driver !== "pi" ||
            runnerSupportsProtocol(controlPlaneProtocolVersion, "piExternalSessions"))
          .map((d) => ({
            ...d,
            resumable: resolveAdoptionLaunch(d.driver, d.context) != null,
          }))),
      selectedDriver && selectedDriver !== "acp"
        ? Promise.resolve([])
        : listAcpExternalSessions(
          withoutAntigravityAgent(selectedAgent ? [selectedAgent] : metadata.agents, configuredAgentIds),
          knownAcp,
          (reportedAgentId, capabilities) => {
            updateAgentAuthStatus(reportedAgentId, { capabilities });
          },
          (warning) => log(warning),
        ),
    ]);
    const externalSessions = [
      ...nativeSessions,
      ...acpSessions.map((session) => session.descriptor),
    ].sort((a, b) => b.updatedAt - a.updatedAt);
    sendUp({ type: "list_external_sessions_result", requestId, ok: true, sessions: externalSessions });
  } catch (err) {
    sendUp({ type: "list_external_sessions_result", requestId, ok: false, error: errText(err) });
  }
}

/** Phase 3: adopt an external session into the box store (optionally backfilling its transcript). */
async function handleAdopt(msg: AdoptSessionMessage): Promise<void> {
  const { requestId, sessionId, descriptor: claimed, backfill } = msg;
  const adoptionSelectionGeneration = harnessSelectionGeneration;
  const fail = (detail: string) => requestId
    ? sendUp({ type: "adopt_session_result", requestId, ok: false, error: detail })
    : sendUp({ type: "session_status", sessionId, status: "failed", detail });
  if (claimed.driver === "pi" && !runnerSupportsProtocol(controlPlaneProtocolVersion, "piExternalSessions")) {
    return fail("Pi session adoption requires a control-plane update");
  }

  // Never trust the client-supplied descriptor for execution state. ACP is re-queried through the
  // exact configured adapter; native sessions are re-read from box-owned transcript stores.
  const claimedAcpAgentId = typeof claimed.agentId === "string" && claimed.agentId ? claimed.agentId : null;
  let descriptor: ExternalSessionDescriptor;
  let launch: { command: string; args: string[]; env: Record<string, string> };
  let acpCapabilities: AcpRuntimeCapabilities | undefined;
  let adoptedProviderState: SessionMeta["adoptedProviderState"];
  let adoptionEvents: SessionEventPayload[] | undefined;
  if (claimedAcpAgentId) {
    const adoptable = withoutAntigravityAgent(metadata.agents, configuredAgentIds);
    const agent = configuredAcpAgent(adoptable, claimedAcpAgentId);
    if (!agent) return fail("that ACP agent is not configured or available on this box");
    const found = await findAcpExternalSession(adoptable, claimedAcpAgentId, claimed.agentSessionId);
    if (!found) return fail("that ACP session was not found on the selected agent");
    descriptor = found.descriptor;
    launch = launchForAcpAgent(agent);
    acpCapabilities = found.capabilities;
    updateAgentAuthStatus(claimedAcpAgentId, { capabilities: found.capabilities });
  } else {
    const known = new Set(
      store.listSessions().filter((m) => m.driver !== "acp").map((m) => m.agentSessionId).filter((id): id is string => id != null),
    );
    const found = await findExternalSession(claimed.agentSessionId, known, {
      driver: claimed.driver,
      context: claimed.context,
    });
    if (!found) return fail("that external session was not found on this box (it may already be adopted)");
    descriptor = retargetExternalSession(found.descriptor, claimed);
    const family = harnessFamily(descriptor.driver);
    if (family && harnessInstallationChoices === null) {
      return fail("This control plane cannot synchronize harness installation choices for adoption.");
    }
    launch = resolveAdoptionLaunch(descriptor.driver, descriptor.context) ??
      { command: "", args: [], env: {} };
    if (family && harnessInstallationChoices &&
        harnessChoiceFor(harnessInstallationChoices, family, descriptor.context) && !launch.command) {
      return fail("The selected harness installation is unavailable in this execution context; select an available installation before adopting.");
    }
    if (descriptor.driver === "pi") {
      try {
        const materialized = await materializePiExternalSession(found, sessionId, store.sessionPath(sessionId));
        descriptor = materialized.descriptor;
        adoptionEvents = materialized.events;
        adoptedProviderState = { driver: "pi", sessionDir: materialized.sessionDir };
        launch = {
          ...launch,
          // Pi gives the explicit CLI option precedence over environment/settings. The managed
          // directory contains the immutable adoption copy, never the external source file.
          args: [...launch.args, "--session-dir", materialized.sessionDir],
        };
      } catch (error) {
        return fail(`the Pi session could not be copied safely: ${errText(error)}`);
      }
    }
  }

  // No native agent on this box for the session's driver+context (e.g. a Claude *Desktop* session
  // with only a WSL claude installed): adopt anyway as READ-ONLY history — the transcript is the
  // value, and a dead "failed" card helps nobody. The empty command is the read-only sentinel the
  // resume path refuses with a clear message instead of ever spawning "".
  if (!launch.command) {
    log(`adopting ${descriptor.agentSessionId} as read-only — no ${descriptor.driver} agent for its context`);
  }

  // Create the store row BEFORE the (possibly slow) transcript read, so a prompt sent the moment the
  // UI shows the session isn't lost to a missing row.
  if (!claimedAcpAgentId && adoptionSelectionGeneration !== harnessSelectionGeneration) {
    if (adoptedProviderState) {
      await cleanupPiExternalSession(descriptor.context, adoptedProviderState.sessionDir, sessionId).catch(() => {});
    }
    return fail("The selected harness installation changed during adoption; retry with the current selection.");
  }
  let adopted = false;
  try {
    adopted = sessions.adopt(sessionId, descriptor, launch, acpCapabilities, adoptedProviderState);
  } catch (error) {
    if (adoptedProviderState) {
      await cleanupPiExternalSession(
        descriptor.context,
        adoptedProviderState.sessionDir,
        sessionId,
      ).catch(() => {});
    }
    return fail(`the session could not be persisted: ${errText(error)}`);
  }
  if (!adopted) {
    if (adoptedProviderState) {
      await cleanupPiExternalSession(
        descriptor.context,
        adoptedProviderState.sessionDir,
        sessionId,
      ).catch(() => {});
    }
    return fail("this session has already been adopted");
  }
  if (requestId) {
    const meta = store.readMeta(sessionId);
    if (!meta) return fail("the adopted session could not be persisted");
    sendUp({
      type: "adopt_session_result",
      requestId,
      ok: true,
      descriptor,
      snapshot: sessions.snapshotForControlPlane(meta),
    });
  }

  if (backfill) {
    try {
      const events: SessionEventPayload[] = adoptionEvents ?? await readExternalTranscript(descriptor);
      sessions.backfillTranscript(sessionId, events);
      sessions.recoverOrphanedWork(sessionId, false);
    } catch {
      /* best-effort — keep the adopted session without history rather than fail */
    }
  }
}

function errText(err: unknown): string {
  return err && typeof err === "object" && "message" in err ? String((err as { message: unknown }).message) : String(err);
}

/** Per-session promise-chain queue: MUTATING git actions for one session run strictly in order.
 * The dispatch is fire-and-forget (`void handleGitAction`), so without this two mutations could
 * interleave and our own applies could collide on index.lock or check-then-apply races. Reads
 * (status/diff) bypass the queue — they are index-safe on this build (snapshots use throwaway
 * temp indexes) and serializing them behind a slow open_pr would starve the pane for its whole
 * duration (the CP gives reads only 30s). */
const gitActionQueues = new Map<string, Promise<unknown>>();

const GIT_MUTATIONS = new Set<GitAction["kind"]>([
  "stage_hunk",
  "stage_lines",
  "discard_file",
  "commit",
  "open_pr",
  "merge_pull_request",
]);

/** Run a git/PR action in a session worktree and report the result upstream. */
async function handleGitAction(msg: GitActionRequestMessage): Promise<void> {
  if (!GIT_MUTATIONS.has(msg.action.kind)) return runOneGitAction(msg);
  const receivedAt = Date.now();
  const prior = gitActionQueues.get(msg.sessionId) ?? Promise.resolve();
  const run = prior.then(() => {
    // A mutation that waited past the control plane's timeout has already been reported as
    // FAILED to the caller — executing it now would silently diverge (ghost commits). Expire it.
    const budget = msg.timeoutMs ?? 30_000;
    if (Date.now() - receivedAt >= budget) {
      sendUp({
        type: "git_result",
        requestId: msg.requestId,
        ok: false,
        error: "the request expired while waiting behind another git action — retry",
      });
      return;
    }
    return runOneGitAction(msg);
  });
  gitActionQueues.set(msg.sessionId, run);
  await run.finally(() => {
    // Only the tail entry cleans up — a newer request may have chained past this one.
    if (gitActionQueues.get(msg.sessionId) === run) gitActionQueues.delete(msg.sessionId);
  });
}

async function runOneGitAction(msg: GitActionRequestMessage): Promise<void> {
  try {
    // Scope-aware reads (diff) need the session kind, and last_turn needs the turn-start
    // snapshot — both live in the box store's meta. Preserve undefined-vs-null on the tree
    // (never captured vs capture failed) — gitDiff words its error differently for each.
    const meta = store.readMeta(msg.sessionId);
    const execution = resolveGitActionExecution(msg.worktreePath, msg.action, meta);
    const data = await withGitExecutionContext(execution.context.context ?? { kind: "native" }, () =>
      runGitAction(execution.cwd, msg.action, execution.context));
    if (msg.action.kind === "open_pr" && (data.pr?.created ?? data.pr?.createdWithGh)) {
      await sessions.linkWorktreePullRequest(
        msg.sessionId,
        execution.cwd,
        data.pr.url,
        data.pr.provider,
        data.pr.kind,
      );
    }
    if (msg.action.kind === "merge_pull_request" && data.mergeResult?.outcome === "enqueued") {
      // The Inbox shows the queued state now rather than at the next reconciliation.
      void sessions.refreshWorktreeMergeQueueNow(msg.sessionId, execution.cwd, msg.action.pullRequestUrl);
    }
    sendUp({ type: "git_result", requestId: msg.requestId, ok: true, data });
  } catch (err) {
    const text = errText(err);
    const code = err instanceof GitOpError ? err.code : undefined;
    log(`git_action ${msg.action.kind} failed: ${text}`);
    sendUp({ type: "git_result", requestId: msg.requestId, ok: false, error: text, ...(code ? { code } : {}) });
  }
}

function connect(): void {
  log(`connecting to ${config.controlPlaneUrl}`);
  republishWindow?.close();
  republishWindow = null;
  registered = false;
  controlPlanePeerRefused = false;
  if (!tunnel) controlPlaneProtocolVersion = null;
  automaticAccountSwitchConfigurationSynchronized = false;
  sessions.setAutomaticAccountSwitchAuthorityReady(false);
  chunkedSkillsSync.reset();
  skillStateReporter.beginConnection();
  const socket = new WebSocket(validateControlPlaneUrl(config.controlPlaneUrl, allowInsecureTransport));
  if (tunnel) {
    const connection = new AbortController();
    tunnelConnection = connection;
    socket.once("close", () => connection.abort(new Error(TUNNEL_UNREACHABLE)));
  }
  ws = socket;

  socket.on("open", () => {
    if (ws !== socket) return;
    log("connected — registering");
    // One session-store scan per register frame, read here so every reconnect sees current metadata
    // (#5371). The account cooldowns and the session snapshots below share it.
    const storedSessions = store.registrationSessions();
    const register: RegisterMessage = {
      type: "register",
      token: config.token,
      runner: {
        ...metadata, agents: agentsForControlPlane(), providerAccounts: providerAccountsForControlPlane(storedSessions),
        ...(metadata.runtime ? { runtime: withSessionReviewRuntime(metadata.runtime) } : {}),
      },
      // Lets the dashboard flag this runner as outdated when its own PROTOCOL_VERSION is newer.
      protocolVersion: PROTOCOL_VERSION,
      liveSessions: sessions.liveSessionIds(),
      // Provider profiles (#3239): every configured HOME's profile id, even where this frame hides a
      // profile-bearing account from a not-yet-negotiated peer, so `registered` lists their grants.
      providerProfileIds: providerProfileGrants.reportedProfileIds(),
      // Phase 2: full metadata for every session in the box store, so this dashboard hydrates
      // sessions it didn't create (and ones from before a runner restart).
      // The peer profile is unknown until `registered`. Advertise complete metadata but no history
      // generation here; the ordered negotiated runtime updates below become authoritative.
      sessionSnapshots: registrationSessionSnapshots(sessions, storedSessions),
    };
    socket.send(JSON.stringify(register));
  });

  socket.on("message", (raw: Buffer) => {
    if (ws !== socket || controlPlanePeerRefused) return;
    const msg = parseMessage<ControlPlaneToRunner>(raw.toString());
    if (!msg) return;
    // A malformed frame (missing/mistyped fields survive the cast-only parseMessage) must not
    // throw out of this listener: an uncaught throw here becomes a fatal uncaughtException that
    // bypasses the graceful shutdown/lease-release path and strands the provider-home lease.
    // Drop the bad frame instead — one poisoned command can't take the runner down.
    try {
      handleCommand(msg);
    } catch (error) {
      log(`dropping unhandled control-plane frame (${msg.type}): ${errText(error)}`);
    }
  });

  socket.on("close", () => {
    if (ws !== socket) return;
    republishWindow?.close();
    republishWindow = null;
    stopHeartbeat();
    registered = false;
    forgetAgentControlRegistrationAnswers();
    for (const finish of registeredLocationSwitchLookups.values()) finish(undefined);
    // Retain the attested peer's protocol for already admitted launches during an outage.
    if (!tunnel) controlPlaneProtocolVersion = null;
    else if (!parkDisconnected) {
      parkDisconnected = setInterval(() => {
        if (!registered) sessions.parkDisconnectedProviders();
      }, 30_000);
      parkDisconnected.unref();
    }
    automaticAccountSwitchConfigurationSynchronized = false;
    sessions.setAutomaticAccountSwitchAuthorityReady(false);
    // Shell processes are runner-owned, not transport-owned. Their bounded snapshots reconcile
    // after registration; only explicit close, session deletion, or runner shutdown kills them.
    log("disconnected");
    if (ws === socket) ws = null;
    scheduleReconnect();
  });

  socket.on("error", (err: Error) => {
    if (ws !== socket) return;
    log(`socket error: ${err.message}`);
  });

  // Liveness: every heartbeat sends a ws-level ping; a pong proves the peer is still reachable, so
  // clear the missed-ping counter. Silence across MAX_MISSED_HEARTBEAT_PONGS pings terminates the
  // socket in startHeartbeat.
  socket.on("pong", () => {
    if (ws !== socket) return;
    heartbeatPongObserved = true;
    missedHeartbeatPongs = 0;
  });
}

function shutdown(exitCode = 0): void {
  // Second signal while draining = the user really means it — exit hard.
  if (shuttingDown) process.exit(1);
  shuttingDown = true;
  // shutdown() is also the uncaughtException path, so the triggering fault (e.g. a storage failure)
  // can make one of these cleanup steps throw. NONE of them may abort before the pending-kill drain
  // and provider-home lease release run: a throw out of the uncaughtException listener makes Node
  // exit IMMEDIATELY, stranding the lease and orphaning agent process trees — the exact failure this
  // path exists to prevent. Run each best-effort so control always reaches waitForPendingKills below.
  const bestEffort = (label: string, fn: () => void): void => {
    try {
      fn();
    } catch (error) {
      log(`shutdown step '${label}' failed: ${errText(error)}`);
    }
  };
  bestEffort("discard staged credential", () => stagedRunnerCredential.discard());
  bestEffort("stop heartbeat", () => stopHeartbeat());
  bestEffort("close private SSH tunnel", () => tunnel?.close());
  bestEffort("clear timers", () => {
    clearInterval(sessionCommandRecoveryTimer);
    clearInterval(credentialRegistrationRetryTimer);
    if (discoveryTimer) clearInterval(discoveryTimer);
    discoveryCoordinator.stop();
    if (reconnectTimer) clearTimeout(reconnectTimer);
    preferenceSyncQueue.stop();
    preferenceSyncQueue.flushAll(1_000);
  });
  bestEffort("stop discovery probes", shutdownDiscoveryProbes);
  bestEffort("stop subscription usage", () => subscriptionUsage.shutdown());
  bestEffort("stop provider sign-ins", () => providerLoginSupervisor.shutdown());
  bestEffort("stop Google Antigravity sign-in and install", () => antigravitySetup.shutdown());
  bestEffort("stop Google Antigravity suggestions", () => antigravitySuggestions.shutdown());
  // Track whether every provider driver was disposed. If not (a dispose threw), a provider may still
  // be alive with no registered kill, so we must NOT release its provider-home lease below even if
  // waitForPendingKills reports "reaped" — releasing it could let a replacement runner share the HOME.
  let sessionsCleanlyShutDown = false;
  bestEffort("shut down sessions", () => {
    sessionsCleanlyShutDown = sessions.shutdownAll();
  });
  bestEffort("dispose shells", () => shells.dispose());
  bestEffort("close guard sockets", () => { codexGuardSlotPool.shutdown(); void guardSockets.closeAll(); });
  // The FIFO channels close synchronously: their directories are unlistable, so one left behind
  // would block an ordinary recursive delete of the data directory until the next startup sweep.
  bestEffort("close Agent Control relays", () => { void agentControlRelays.closeAll(); agentControlFifoRelays?.closeAllNow(); });
  bestEffort("close Assistant thread proxies", () => { void assistantProxies.closeAll(); });
  // Providers that exited normally may have intentional background descendants retained under
  // their session boundary. Runner shutdown is the final owner and must drain every such scope.
  bestEffort("register retained descendant cleanup", () => terminateDescendantBoundariesAfterPendingKills());
  log("shutting down");
  // process.exit() cancels pending timers/exec callbacks — exiting immediately would drop
  // the SIGKILL escalation and the WSL in-distro reap, letting TERM-ignoring agents survive
  // the runner. Wait (bounded) until the kills have delivered — incl. SIGKILL: the WSL
  // sequence is pidfile retries + TERM + 2s + KILL. The deadline covers Claude's 5s clean-exit
  // interval plus the reap's 6s safety cap.
  // No active sessions ⇒ zero pending kills ⇒ instant exit (dev restarts stay snappy).
  void waitForPendingKills(
    CLAUDE_GRACEFUL_STOP_BUDGET_MS + DESCENDANT_BOUNDARY_TERMINATION_BUDGET_MS + 500,
  )
    .then(async (processTreesReaped) => {
      await sessions.retireReviewWritersAfterShutdown();
      // Never let a throw here skip the exit. Only release the lease when session cleanup completed
      // cleanly AND every tracked process tree was reaped; otherwise retain it (fail closed) so a
      // possibly-still-alive provider cannot share its HOME with a replacement runner.
      try {
        if (sessionsCleanlyShutDown) {
          const providerBoundaryEmpty = providerContainmentEmpty();
          // The same proof lets a Stop that shutdown interrupted release its campaign slot after restart (#3788).
          try {
            sessions.recordShutdownRetirementCheckpoints(processTreesReaped && providerBoundaryEmpty);
          } catch (error) {
            log(`shutdown retirement proof failed: ${errText(error)}`);
          }
          if (!providerBoundaryEmpty) log("provider-HOME boundary is still populated or uninspectable; retaining provider-HOME leases until containment is proven empty");
          if (!await sessions.releaseProviderHomeLeasesAfterShutdown(processTreesReaped && providerBoundaryEmpty)) {
            log("process-tree cleanup was incomplete — retaining provider-home lease; inspect the preceding survivor diagnostic before restarting this runner");
          }
        } else {
          log("session cleanup was incomplete — retaining provider-home lease to avoid concurrent HOME use");
        }
      } catch (error) {
        log(`provider-home lease release failed: ${errText(error)}`);
      }
    })
    .catch((error) => log(`pending-kill drain failed: ${errText(error)}`))
    .finally(async () => {
      // A ref deletion holds worktrees' HEAD and index locks; none may outlive the runner (#3316).
      try {
        if (!await sessions.drainWorktreeRefDeletions(REF_DELETION_DRAIN_MS)) {
          log("a ref deletion did not stop in time; its worktree locks are journaled and removed at the next start");
        }
      } catch (error) {
        log(`ref deletion drain failed: ${errText(error)}`);
      }
      process.exit(exitCode);
    });
}

// Wrapped so the signal name Node passes as the listener's first argument is never mistaken for
// shutdown()'s exitCode.
// The runner holds credentials in memory; a same-user agent must not open its inspector (#4663).
refuseSignalInspector(process, log);
process.on("SIGINT", () => shutdown());
process.on("SIGTERM", () => shutdown());
process.on("SIGHUP", () => shutdown());
onSshTransportClosed = () => { if (!shuttingDown) shutdown(); };
// A synchronous uncaughtException leaves the process in an unknown, possibly corrupt state, so run
// the graceful shutdown() (waits for pending kills, releases provider-home leases) before exiting —
// a hard crash would strand the lease and block every future agent. shutdown()'s own `shuttingDown`
// flag makes re-entry safe; a second fault exits immediately.
process.on("uncaughtException", (error) => {
  try {
    log(`uncaughtException — shutting down: ${errText(error)}`);
  } catch {
    /* logging must never mask the exit */
  }
  shutdown(1);
});
// An unhandled rejection is a LAST-RESORT net, NOT a shutdown trigger: this daemon supervises every
// session on the box, and one session's stray async fault (an unobserved rejection in a fire-and-
// forget command handler this file cannot enumerate exhaustively) must not tear down all the others.
// Node would otherwise terminate by default; log and keep running instead. Frame-dispatched handlers
// still contain their own errors at the source (runCommandTask / per-dispatch .catch) so expected
// failures surface as proper session errors rather than a bare log here.
process.on("unhandledRejection", (reason) => {
  try {
    log(`unhandledRejection (continuing) — ${errText(reason)}`);
  } catch {
    /* logging must never mask survival */
  }
});

log(
  `starting v${VERSION} — host=${metadata.hostname} os=${metadata.os} ` +
    `agents=[${metadata.agents.map((a) => a.id).join(", ")}] ` +
    `workspaces=[${metadata.workspaces.map((w) => w.id).join(", ")}]`,
);
// Eagerly warm the provider-HOME lease worker and guard sidecar self-tests so their startup
// overlaps with discovery/connect instead of stalling the first session launch or campaign relaunch.
sessions.warmProviderHomeLeaseWorker();
void warmVerifiedGuardLaunch(claudeHookHost);
void warmUnsandboxedGuardLaunch();
// Probe installed agents in the background; results are advertised on register or
// pushed via agents_updated once discovery completes.
void runDiscovery();
// At start, Google's latest release is read only when a managed copy exists, to offer its update.
void antigravitySetup.check("if_managed");
// Claude Code can update itself while the runner remains connected. A bounded periodic pass
// notices the new version and refreshes its flags/auth/slash commands; model discovery is already
// keyed by version, so a changed binary automatically bypasses the prior version's cache entry.
// Activation does its own rediscovery. A periodic pass mid-download would replace
// the selected snapshot and spuriously invalidate an otherwise unchanged offer.
discoveryTimer = setInterval(() => {
  if (!harnessUpdater.running) void runDiscovery(false, false);
}, DISCOVERY_REFRESH_MS);
discoveryTimer.unref?.();
// Registration waits for deterministic runner-owned target checks. Missing adapters/images/checks
// stay visible as unavailable; only an unexpected registry failure aborts startup.
void Promise.all([containerTargets.initialize(), cloudTargets.initialize()]).then(() => {
  metadata.executionTargets = [...containerTargets.definitions(), ...cloudTargets.definitions()];
  log(`execution targets=[${metadata.executionTargets.map((target) =>
    `${target.environment?.id}:${target.available ? "ready" : "unavailable"}`).join(", ")}]`);
  connect();
  // Stage and probe the Linux cgroup helper off the first session-launch path (after connect()
  // has initiated registration so runner boot stays responsive).
  if (process.platform === "linux") {
    setImmediate(() => {
      try { providerContainmentIdentity(); } catch { /* first launch retries with full diagnostics */ }
    });
  }
}).catch((error) => {
  console.error(`[runner] execution target checks failed unexpectedly: ${errText(error)}`);
  process.exit(1);
});
}

void startRunner(config, parsed.allowInsecureTransport).catch((error) => {
  console.error(`[runner ${config.runnerId}] startup blocked: ${(error as Error).message}`);
  process.exit(1);
});
