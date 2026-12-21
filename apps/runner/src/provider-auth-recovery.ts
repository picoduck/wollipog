import { createHash, createHmac, randomBytes } from "node:crypto";
import type { ProviderAccountBilling } from "@wollipog/protocol";
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { AgentDriverKind } from "@wollipog/protocol";
import type { RunnerConfig } from "./config.js";
import { codexLauncherBootstrap } from "./codex-plugins.js";
import { runContextCommand, type ContextCommandResult } from "./context-command.js";
import { supportsStructuredCodexDeviceLogin } from "./discovery/codex-app-server.js";
import {
  CLAUDE_HANDOFF_WAIT_MAX_MS,
  CLAUDE_PENDING_MAX_MS,
  CLAUDE_PERSISTENT_FLAG,
  CLAUDE_PERSISTENT_IDLE_MS,
  LEGACY_CLAUDE_PENDING_MAX_MS,
  LEGACY_CLAUDE_PERSISTENT_FLAG,
  LEGACY_CLAUDE_PERSISTENT_IDLE_MS,
} from "./drivers/claude-code.js";
import { killTree, provenProcessTreeExit, spawnAgent, type AgentProcess } from "./spawn.js";
import { providerHomeLeaseEnv } from "./provider-home-lease.js";
import type { ProviderLoginSupervisor } from "./provider-login.js";
import type {
  ProviderAuthIdentityEvidence,
  ProviderAuthIdentityField,
  SessionMeta,
} from "./session-store.js";

export type ProviderAuthStatus = "authenticated" | "unauthenticated" | "unknown";

export interface ProviderCredentialScope {
  id: string;
  provider: "claude" | "codex";
  canStartLogin: boolean;
  configuredCredential: boolean;
  /** Only validated Codex launch grammar supports an explicit scope transition. */
  baselineTransitionSupported?: boolean;
}

export interface ProviderAuthObservation {
  status: ProviderAuthStatus;
  /** Opaque runner-local digest. It is persisted only in SessionMeta and never enters snapshots. */
  identityId?: string;
  /** Runner-keyed per-field digests. Values and hashes never enter logs, events, or snapshots. */
  identityEvidence?: ProviderAuthIdentityEvidence;
  /** How the provider's status check says this credential bills (#4353). A coarse class only. */
  billing?: ProviderAccountBilling;
}

/** A fresh provider observation plus the provider-reported email, for one authorized viewer.
 * The email is transient: callers must return it directly and never persist or log it. */
export interface ProviderAuthIdentityInspection {
  observation: ProviderAuthObservation;
  emailSupported: boolean;
  email: string | null;
}

export interface ProviderAuthIdentityComparison {
  matches: boolean;
  evidenceAvailable: boolean;
  evidenceGenerationMismatch: boolean;
  differingFields: ProviderAuthIdentityField[];
  expectedMissingFields: ProviderAuthIdentityField[];
  observedMissingFields: ProviderAuthIdentityField[];
  sharedAccountFields: Array<Extract<ProviderAuthIdentityField, "email" | "orgId">>;
}

/** Learns about every provider process a probe starts. Each proof settles after that process
 * finished and is true only when its complete process tree is proven gone; a caller holding a
 * provider-HOME reference for the probe releases it only when every proof is true. */
export interface ProviderProcessObserver {
  onProcess(proof: Promise<boolean>): void;
}

export interface ProviderAuthRecoveryController {
  describe(meta: SessionMeta): ProviderCredentialScope | null;
  revalidate(
    meta: SessionMeta,
    observer?: ProviderProcessObserver,
    options?: { fresh?: boolean },
  ): Promise<ProviderAuthObservation>;
  /** Optional so older test doubles remain valid; absent means identity cannot be displayed. */
  inspect?(meta: SessionMeta, observer?: ProviderProcessObserver): Promise<ProviderAuthIdentityInspection>;
  /** Optional cache invalidation hook called when a scope parks on an authentication error. */
  invalidateScope?(scopeId: string): void;
  /** Monotonic sequence counter for probes; lets callers detect scope invalidation across awaits. */
  probeSequence?(): number;
  /** True while `observation` (from a probe started after `probeSeqBefore`) has neither been
   * superseded by a newer invalidation/sign-out nor contradicted by a newer authenticated identity. */
  isObservationStillCurrent?(
    scopeId: string,
    probeSeqBefore: number,
    observation: ProviderAuthObservation,
  ): boolean;
  startLogin(meta: SessionMeta): Promise<"completed" | "cancelled" | "failed">;
  cancel(scopeId: string): boolean;
}

type CommandRunner = typeof runContextCommand;
type DigestKey = string | Buffer;

const PROVIDER_AUTH_EVIDENCE_KEY_FILE = "provider-auth-evidence-hmac.key";
const PROVIDER_AUTH_EVIDENCE_KEY_BYTES = 32;

const CLAUDE_CREDENTIAL_ENV = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
] as const;
const CODEX_CREDENTIAL_ENV = ["OPENAI_API_KEY"] as const;
const CLAUDE_ACCOUNT_FIELDS = ["email", "orgId", "authMethod", "apiProvider"] as const satisfies readonly ProviderAuthIdentityField[];
const CLAUDE_ACCOUNT_ANCHORS = ["email", "orgId"] as const;

function digest(value: unknown, key?: DigestKey): string {
  const payload = JSON.stringify(value);
  return key
    ? createHmac("sha256", key).update(payload).digest("hex")
    : createHash("sha256").update(payload).digest("hex");
}

function identityEvidence(
  account: Record<ProviderAuthIdentityField, string | null>,
  key?: DigestKey,
  version: ProviderAuthIdentityEvidence["version"] = 1,
): ProviderAuthIdentityEvidence {
  const fields: ProviderAuthIdentityEvidence["fields"] = {};
  for (const field of CLAUDE_ACCOUNT_FIELDS) {
    if (account[field] !== null) fields[field] = digest([field, account[field]], key);
  }
  return { version, fields };
}

export function compareProviderAuthIdentity(
  expectedIdentityId: string | undefined,
  expectedEvidence: ProviderAuthIdentityEvidence | undefined,
  observed: ProviderAuthObservation,
): ProviderAuthIdentityComparison {
  const observedEvidence = observed.identityEvidence;
  if (expectedEvidence && observedEvidence && expectedEvidence.version !== observedEvidence.version) {
    // Version 2 changes only the evidence-generation marker. Any equal field digest proves a
    // forward v1 -> v2 observation kept the same stable HMAC key, after which the ordinary
    // field-level comparison can distinguish partial observations from real account changes.
    // Rollbacks and changed-key migrations remain incomparable and fail closed.
    const sharedDigest = CLAUDE_ACCOUNT_FIELDS.some((field) =>
      expectedEvidence.fields[field] !== undefined &&
      expectedEvidence.fields[field] === observedEvidence.fields[field]);
    const sameAggregate = !!expectedIdentityId && observed.identityId === expectedIdentityId;
    if (expectedEvidence.version > observedEvidence.version || (!sharedDigest && !sameAggregate)) {
      return {
        matches: false,
        evidenceAvailable: false,
        evidenceGenerationMismatch: true,
        differingFields: [],
        expectedMissingFields: [],
        observedMissingFields: [],
        sharedAccountFields: [],
      };
    }
  }
  if (expectedIdentityId && observed.identityId === expectedIdentityId) {
    return {
      matches: true,
      evidenceAvailable: !!expectedEvidence && !!observed.identityEvidence,
      evidenceGenerationMismatch: false,
      differingFields: [],
      expectedMissingFields: [],
      observedMissingFields: [],
      sharedAccountFields: [],
    };
  }
  if (!expectedEvidence || !observedEvidence) {
    return {
      matches: false,
      evidenceAvailable: false,
      evidenceGenerationMismatch: false,
      differingFields: [],
      expectedMissingFields: [],
      observedMissingFields: [],
      sharedAccountFields: [],
    };
  }
  const expectedMissingFields = CLAUDE_ACCOUNT_FIELDS.filter((field) => expectedEvidence.fields[field] === undefined);
  const observedMissingFields = CLAUDE_ACCOUNT_FIELDS.filter((field) => observedEvidence.fields[field] === undefined);
  const differingFields = CLAUDE_ACCOUNT_FIELDS.filter((field) =>
    expectedEvidence.fields[field] !== undefined && observedEvidence.fields[field] !== undefined &&
    expectedEvidence.fields[field] !== observedEvidence.fields[field]);
  const sharedAccountFields = CLAUDE_ACCOUNT_ANCHORS.filter((field) =>
    expectedEvidence.fields[field] !== undefined && observedEvidence.fields[field] !== undefined &&
    expectedEvidence.fields[field] === observedEvidence.fields[field]);
  return {
    matches: differingFields.length === 0 && sharedAccountFields.length > 0,
    evidenceAvailable: true,
    evidenceGenerationMismatch: false,
    differingFields,
    expectedMissingFields,
    observedMissingFields,
    sharedAccountFields,
  };
}

export function mergeProviderAuthIdentityEvidence(
  expected: ProviderAuthIdentityEvidence | undefined,
  observed: ProviderAuthIdentityEvidence | undefined,
): ProviderAuthIdentityEvidence | undefined {
  if (!expected) return observed;
  if (!observed) return expected;
  if (expected.version !== observed.version) {
    const sharedDigest = expected.version < observed.version && CLAUDE_ACCOUNT_FIELDS.some((field) =>
      expected.fields[field] !== undefined && expected.fields[field] === observed.fields[field]);
    return sharedDigest
      ? { version: observed.version, fields: { ...expected.fields, ...observed.fields } }
      : observed;
  }
  return { version: observed.version, fields: { ...expected.fields, ...observed.fields } };
}

export function describeProviderAuthIdentityMismatch(comparison: ProviderAuthIdentityComparison): string {
  if (comparison.evidenceGenerationMismatch) {
    return "The recorded provider identity evidence uses a previous evidence-key generation and cannot be " +
      "compared with the current authenticated state. Wollipog cannot determine whether the account changed. " +
      "Choose Use Current Account to accept the current authenticated state for this session, or restore the " +
      "recorded authentication and choose Retry. Credential and account values are redacted.";
  }
  if (!comparison.evidenceAvailable) {
    return "Wollipog cannot match the current authenticated state to the state recorded for this session " +
      "with the available evidence, so it cannot determine whether the account changed. Choose Use Current Account " +
      "to accept the current authenticated state for this session, or restore the recorded authentication and choose " +
      "Retry. Credential and account values are redacted.";
  }
  const details: string[] = [];
  if (comparison.differingFields.length) {
    details.push(`${comparison.differingFields.join(", ")} differed`);
  }
  if (comparison.expectedMissingFields.length) {
    details.push(`${comparison.expectedMissingFields.join(", ")} ${comparison.expectedMissingFields.length === 1 ? "was" : "were"} missing from the recorded observation`);
  }
  if (comparison.observedMissingFields.length) {
    details.push(`${comparison.observedMissingFields.join(", ")} ${comparison.observedMissingFields.length === 1 ? "was" : "were"} missing from the current observation`);
  }
  if (!comparison.differingFields.length && !comparison.sharedAccountFields.length) {
    details.push("the observations share no comparable email or orgId field");
  }
  if (!details.length) details.push("no differing or missing field was identified");
  return `Provider account identity mismatch: ${details.join("; ")}. Account values are redacted.`;
}

function providerFamily(driver: AgentDriverKind): "claude" | "codex" | null {
  if (driver === "claude-code") return "claude";
  if (driver === "codex" || driver === "codex-app-server") return "codex";
  return null;
}

function credentialEnvNames(meta: SessionMeta, provider: "claude" | "codex"): string[] {
  const names = provider === "claude" ? CLAUDE_CREDENTIAL_ENV : CODEX_CREDENTIAL_ENV;
  return names.filter((name) => !!meta.env[name]);
}

function legacyLaunchFingerprint(meta: SessionMeta): { command: string; bootstrap: string[] } {
  // Version-manager launches use `node /absolute/provider-cli.js`; the script is part of the
  // installation identity. Provider turn/model flags are deliberately not credential selectors.
  const bootstrap = meta.args.length && /(?:^|[\\/])node(?:\.exe)?$/i.test(meta.command)
    ? [meta.args[0]!]
    : [];
  return { command: meta.command, bootstrap };
}

function launchFingerprint(meta: SessionMeta) {
  const legacy = legacyLaunchFingerprint(meta);
  if (providerFamily(meta.driver) !== "codex") return legacy;
  try {
    const bootstrap = codexRecoveryBootstrap(meta);
    // Preserve old evidence only where it already described the complete installation.
    // Never alias the lossy package/env/flagged-Node identity to a newly distinguished launch.
    return JSON.stringify(bootstrap) === JSON.stringify(legacy.bootstrap)
      ? legacy
      : { version: 2, command: meta.command, bootstrap };
  } catch {
    // Keep a scope (and therefore durable blocks), but never run an unrecognized launcher.
    return { version: 2, command: meta.command, bootstrap: [], unsupported: true };
  }
}

function codexRecoveryBootstrap(meta: SessionMeta): string[] {
  // Match account sign-in: selected direct executables (including discovered codex.js
  // targets) with no arguments need no prefix. Nonempty launchers require the shared grammar.
  return meta.args.length === 0 ? [] : codexLauncherBootstrap(meta.command, meta.args);
}

function providerArgs(meta: SessionMeta, tail: string[]): string[] {
  return [...(providerFamily(meta.driver) === "codex"
    ? codexRecoveryBootstrap(meta)
    : legacyLaunchFingerprint(meta).bootstrap), ...tail];
}

function contextIdentity(meta: SessionMeta): unknown {
  return {
    context: meta.context.kind === "wsl" ? { kind: "wsl", distro: meta.context.distro } : { kind: "native" },
    target: meta.executionTarget ? { adapter: meta.executionTarget.adapter, id: meta.executionTarget.id } : null,
  };
}

function credentialHome(meta: SessionMeta, provider: "claude" | "codex"): string {
  if (provider === "claude" && meta.env.CLAUDE_CONFIG_DIR) return meta.env.CLAUDE_CONFIG_DIR;
  if (provider === "codex" && meta.env.CODEX_HOME) return meta.env.CODEX_HOME;
  // The literal path remains runner-local inside the digest. The fallback is still exact within a
  // runner/context pair; WSL distro and native process identity are already part of the scope.
  return meta.env.HOME ?? "<context-default-home>";
}

export function describeProviderCredentialScope(
  meta: SessionMeta,
  digestKey?: DigestKey,
  loginAvailable = false,
): ProviderCredentialScope | null {
  const provider = providerFamily(meta.driver);
  // Container/cloud adapters own their provider process and credential projection, but do not yet
  // expose a provider-native status probe. Persisting a runner-owned block for one would create a
  // durable state that Recheck can never prove or clear. Keep the pre-existing process-local
  // fail-closed behavior until an adapter supplies an exact-context probe.
  if (!provider || (meta.executionTarget && meta.executionTarget.adapter !== "host")) return null;
  const credentialNames = credentialEnvNames(meta, provider);
  const configuredCredential = credentialNames.length > 0;
  const id = digest({
    version: 1,
    provider,
    launch: launchFingerprint(meta),
    placement: contextIdentity(meta),
    credentialHome: credentialHome(meta, provider),
    credentialSource: configuredCredential ? { kind: "environment", names: credentialNames } : { kind: "provider-home" },
  }, digestKey);
  return {
    id,
    provider,
    configuredCredential,
    baselineTransitionSupported: provider === "codex" && !("unsupported" in launchFingerprint(meta)),
    canStartLogin: loginAvailable && !configuredCredential && meta.context.kind === "native" &&
      !("unsupported" in launchFingerprint(meta)),
  };
}

const MAX_DISPLAY_EMAIL_LENGTH = 254;

/** Accept only a plausible single address for display. Anything else is treated as not supplied
 * rather than shown, so provider diagnostics cannot reach the card through this field. */
export function displayableProviderEmail(value: string | null): string | null {
  if (value === null) return null;
  const email = value.trim();
  if (!email || email.length > MAX_DISPLAY_EMAIL_LENGTH) return null;
  return /^[^\s@\p{Cc}]+@[^\s@\p{Cc}]+$/u.test(email) ? email : null;
}

function claudeInspection(
  result: ContextCommandResult,
  digestKey?: DigestKey,
  evidenceVersion: ProviderAuthIdentityEvidence["version"] = 1,
): { observation: ProviderAuthObservation; email: string | null } {
  let parsed: Record<string, unknown> | undefined;
  try {
    const value = JSON.parse(result.stdout);
    if (value && typeof value === "object" && !Array.isArray(value)) parsed = value as Record<string, unknown>;
  } catch {
    return { observation: { status: "unknown" }, email: null };
  }
  if (parsed?.loggedIn === false) return { observation: { status: "unauthenticated" }, email: null };
  if (parsed?.loggedIn !== true) return { observation: { status: "unknown" }, email: null };
  const account = {
    email: typeof parsed.email === "string" ? parsed.email : null,
    orgId: typeof parsed.orgId === "string" ? parsed.orgId : null,
    authMethod: typeof parsed.authMethod === "string" ? parsed.authMethod : null,
    apiProvider: typeof parsed.apiProvider === "string" ? parsed.apiProvider : null,
  };
  const hasAccountIdentity = account.email !== null || account.orgId !== null;
  return {
    observation: {
      status: "authenticated",
      billing: claudeBilling(parsed),
      ...(hasAccountIdentity ? {
        identityId: digest(account, digestKey),
        identityEvidence: identityEvidence(account, digestKey, evidenceVersion),
      } : {}),
    },
    email: displayableProviderEmail(account.email),
  };
}

/** Matches discovery's classification (`discovery/claude-code.ts`). Claude.ai sign-in is a
 * subscription; a console sign-in or cloud route spends credits; anything else stays unverified. */
function claudeBilling(status: Record<string, unknown>): ProviderAccountBilling {
  if (status.apiProvider === "bedrock" || status.apiProvider === "vertex" || status.authMethod === "console") return "api";
  return status.authMethod === "claude.ai" || typeof status.subscriptionType === "string" ? "subscription" : "unknown";
}

/** `codex login status` names its method on stdout or stderr, depending on the version. */
export function codexBilling(output: { stdout?: unknown; stderr?: unknown }): ProviderAccountBilling {
  const text = [output.stdout, output.stderr].filter((part): part is string => typeof part === "string").join("\n");
  if (/\bapi[ -]?key\b/iu.test(text)) return "api";
  return /\bchatgpt\b/iu.test(text) ? "subscription" : "unknown";
}

function claudeObservation(
  result: ContextCommandResult,
  digestKey?: DigestKey,
  evidenceVersion: ProviderAuthIdentityEvidence["version"] = 1,
): ProviderAuthObservation {
  return claudeInspection(result, digestKey, evidenceVersion).observation;
}

function codexIdentity(meta: SessionMeta, digestKey?: DigestKey): string | undefined {
  const credentialNames = credentialEnvNames(meta, "codex");
  if (credentialNames.length) {
    // Only the digest is persisted. Raw values never leave this function or enter logs/events.
    const credentials = credentialNames.map((name) => [name, meta.env[name]]);
    const launch = launchFingerprint(meta);
    // Old key-only evidence cannot authorize a package/env/flagged-Node installation that
    // the old fingerprint could not distinguish. No metadata or legacy aliases are rewritten.
    return digest("version" in launch ? { version: 2, launch, credentials } : credentials, digestKey);
  }
  // Codex's documented `login status` currently proves method/readiness but exposes no stable
  // account identifier. Hashing auth.json would identify a token rotation, not an account, so
  // provider-home recovery requires explicit per-session acceptance and never auto-fans out.
  return undefined;
}

function authenticatedObservationsAgree(
  newer: ProviderAuthObservation,
  older: ProviderAuthObservation,
): boolean {
  if (newer === older) return true;
  if (!newer.identityId && !newer.identityEvidence && !older.identityId && !older.identityEvidence) {
    return newer.billing === older.billing;
  }
  return compareProviderAuthIdentity(newer.identityId, newer.identityEvidence, older).matches;
}

class NativeProviderAuthRecovery implements ProviderAuthRecoveryController {
  private readonly spawn: typeof spawnAgent;
  private readonly kill: typeof killTree;
  private readonly customSpawn: boolean;
  private readonly loginAccounts = new Map<string, { accountId: string; attempt: symbol }>();
  /** In-flight auth revalidations coalesced by scope + invalidation floor + fingerprint so
   * concurrent launches/relaunch campaigns share one provider CLI status check instead of spawning
   * N duplicates. */
  private readonly inFlightRevalidations = new Map<string, {
    scopeId: string;
    probeSeq: number;
    promise: Promise<ProviderAuthObservation>;
    proofs: Promise<boolean>[];
  }>();
  /** Monotonic sequence assigned when each status probe starts so non-authenticated results only
   * invalidate probes started at or before them, never newer probes (such as Retry after terminal
   * sign-in). */
  private nextProbeSeq = 0;
  /** Highest probe sequence known to be invalid per scope. Any probe with `probeSeq <= floor`
   * cannot return or cache a positive observation. */
  private readonly invalidatedThroughSeq = new Map<string, number>();
  /** Latest authenticated observation per scope (by highest probeSeq), so an older probe whose
   * identity contradicts a newer authenticated observation is fenced as unknown while probes that
   * agree on the same identity remain valid. */
  private readonly latestAuthenticatedByScope = new Map<string, {
    probeSeq: number;
    observation: ProviderAuthObservation;
  }>();
  /** Monotonic per-scope sign-in counter bumped ONLY when a managed sign-in completes, so stale
   * pre-sign-in negative probes are discarded without letting inconclusive inspections suppress a
   * confirmed sign-out when no sign-in occurred. */
  private readonly signInGeneration = new Map<string, number>();
  /** Short-TTL positive auth cache keyed by scope, binary stat, credential-env digest, and
   * credential-file stats so consecutive launches within 30s skip spawning status probes. */
  private readonly positiveAuthCache = new Map<string, {
    fingerprint: string;
    probeSeq: number;
    observation: ProviderAuthObservation;
    expiresAt: number;
  }>();
  /** The runner's own environment, which a native sign-in inherits beneath the session's launch
   * environment; its lease reads it through `providerHomeLeaseEnv` (#3903). */
  private readonly runnerEnvironment: NodeJS.ProcessEnv = process.env;

  constructor(
    private readonly injectedRun?: CommandRunner,
    private readonly digestKey?: DigestKey,
    deps: Partial<{ spawn: typeof spawnAgent; kill: typeof killTree }> = {},
    private readonly evidenceVersion: ProviderAuthIdentityEvidence["version"] = 1,
    private readonly loginSupervisor?: ProviderLoginSupervisor,
    private readonly loginAvailable: () => boolean = () => true,
  ) {
    this.spawn = deps.spawn ?? spawnAgent;
    this.kill = deps.kill ?? killTree;
    this.customSpawn = deps.spawn !== undefined;
  }

  private invalidateScopeThrough(scopeId: string, throughSeq: number): void {
    const prev = this.invalidatedThroughSeq.get(scopeId) ?? 0;
    const floor = Math.max(prev, throughSeq);
    if (floor > prev) {
      this.invalidatedThroughSeq.set(scopeId, floor);
    }
    const cached = this.positiveAuthCache.get(scopeId);
    if (cached && cached.probeSeq <= floor) {
      this.positiveAuthCache.delete(scopeId);
    }
    const latestAuth = this.latestAuthenticatedByScope.get(scopeId);
    if (latestAuth && latestAuth.probeSeq <= floor) {
      this.latestAuthenticatedByScope.delete(scopeId);
    }
    for (const [key, entry] of this.inFlightRevalidations) {
      if (entry.scopeId === scopeId && entry.probeSeq <= floor) {
        this.inFlightRevalidations.delete(key);
      }
    }
  }

  private bumpSignInGeneration(scopeId: string): number {
    const next = (this.signInGeneration.get(scopeId) ?? 0) + 1;
    this.signInGeneration.set(scopeId, next);
    return next;
  }

  /** Drop any cached positive auth result and fence all probes started so far for a credential
   * scope (called on sign-in, live provider auth failure, or explicit recovery). */
  invalidateScope(scopeId: string): void {
    this.invalidateScopeThrough(scopeId, this.nextProbeSeq);
  }

  probeSequence(): number {
    return this.nextProbeSeq;
  }

  isObservationStillCurrent(
    scopeId: string,
    probeSeqBefore: number,
    observation: ProviderAuthObservation,
  ): boolean {
    if ((this.invalidatedThroughSeq.get(scopeId) ?? 0) > probeSeqBefore) {
      return false;
    }
    if (observation.status === "authenticated") {
      const latestAuth = this.latestAuthenticatedByScope.get(scopeId);
      if (latestAuth && latestAuth.probeSeq > probeSeqBefore &&
          !authenticatedObservationsAgree(latestAuth.observation, observation)) {
        return false;
      }
    }
    return true;
  }

  private recordOrFenceAuthenticatedObservation(
    scopeId: string,
    probeSeq: number,
    observation: ProviderAuthObservation,
  ): boolean {
    if (probeSeq <= (this.invalidatedThroughSeq.get(scopeId) ?? 0)) {
      return false;
    }
    const latestAuth = this.latestAuthenticatedByScope.get(scopeId);
    if (latestAuth && latestAuth.probeSeq > probeSeq) {
      return authenticatedObservationsAgree(latestAuth.observation, observation);
    }
    this.latestAuthenticatedByScope.set(scopeId, { probeSeq, observation });
    const cached = this.positiveAuthCache.get(scopeId);
    if (cached && cached.probeSeq < probeSeq &&
        !authenticatedObservationsAgree(observation, cached.observation)) {
      this.positiveAuthCache.delete(scopeId);
    }
    return true;
  }

  private fileStatFingerprint(path: string): string {
    try {
      const s = statSync(path, { bigint: true });
      return `${s.dev}:${s.ino}:${s.mtimeNs}:${s.size}`;
    } catch {
      return "missing";
    }
  }

  private authCacheFingerprint(scope: ProviderCredentialScope, meta: SessionMeta): string | null {
    let argsJson: string;
    try {
      argsJson = JSON.stringify(providerArgs(meta, []));
    } catch {
      // Unsupported launcher arguments must stay on the protected status-probe path, which
      // resolves cleanly to `{ status: "unknown" }` without executing a status command.
      return null;
    }
    const leaseEnv = providerHomeLeaseEnv(meta, this.runnerEnvironment);
    const home = meta.env.HOME ?? this.runnerEnvironment.HOME ?? homedir();
    const credPaths = scope.provider === "claude"
      ? [
          join(leaseEnv.CLAUDE_CONFIG_DIR ?? join(home, ".claude"), ".credentials.json"),
          join(leaseEnv.CLAUDE_CONFIG_DIR ?? join(home, ".claude"), "settings.json"),
          join(home, ".claude.json"),
        ]
      : [
          join(leaseEnv.CODEX_HOME ?? join(home, ".codex"), "auth.json"),
          join(leaseEnv.CODEX_HOME ?? join(home, ".codex"), "config.toml"),
        ];
    const credEnvNames = scope.provider === "claude" ? CLAUDE_CREDENTIAL_ENV : CODEX_CREDENTIAL_ENV;
    // Bind both cache and coalescing keys to a digest of the actual configured credential values
    // (never storing raw secret values) so rotating a key under the same variable name misses
    // immediately and cannot reuse a prior identity observation.
    const credEnvDigest = digest(
      credEnvNames.map((name) => [name, meta.env[name] ?? null]),
      this.digestKey,
    );
    return [
      meta.context.kind,
      meta.context.kind === "wsl" ? meta.context.distro : "",
      meta.command,
      meta.context.kind === "native" ? this.fileStatFingerprint(meta.command) : "",
      argsJson,
      credEnvDigest,
      ...credPaths.map((p) => this.fileStatFingerprint(p)),
    ].join("\u0000");
  }

  private scrubInheritedEnv(meta: SessionMeta): string[] {
    return providerFamily(meta.driver) === "claude"
      ? [
          "ANTHROPIC_API_KEY",
          CLAUDE_PERSISTENT_FLAG,
          CLAUDE_PERSISTENT_IDLE_MS,
          CLAUDE_PENDING_MAX_MS,
          CLAUDE_HANDOFF_WAIT_MAX_MS,
          LEGACY_CLAUDE_PERSISTENT_FLAG,
          LEGACY_CLAUDE_PERSISTENT_IDLE_MS,
          LEGACY_CLAUDE_PENDING_MAX_MS,
        ]
      : ["OPENAI_API_KEY"];
  }

  private stableCwd(meta: SessionMeta): string {
    if (meta.context.kind === "wsl") return meta.env.HOME ?? "/";
    return meta.env.HOME ?? homedir();
  }

  private runExact(
    meta: SessionMeta,
    command: string,
    args: string[],
    timeoutMs: number,
    maxBuffer: number,
    observer?: ProviderProcessObserver,
  ): Promise<ContextCommandResult> {
    if (this.injectedRun) {
      // The injected runner's processes are invisible here, so they can never prove a tree exit.
      observer?.onProcess(Promise.resolve(false));
      return this.injectedRun(meta.context, command, args, {
        cwd: this.stableCwd(meta), env: meta.env, timeoutMs, maxBuffer,
      });
    }
    return new Promise((resolve, reject) => {
      let child: AgentProcess;
      try {
        child = this.spawn({
          command,
          args,
          cwd: this.stableCwd(meta),
          env: meta.env,
          context: meta.context,
          scrubInheritedEnv: this.scrubInheritedEnv(meta),
          windowsShell: false,
        });
      } catch (error) {
        reject(Object.assign(new Error("provider auth command unavailable"), { code: "SPAWN_FAILED", cause: error }));
        return;
      }
      let markFinished!: () => void;
      const finished = new Promise<void>((done) => { markFinished = done; });
      // Proven only after the command finished (closed, timed out, or overflowed and was killed).
      observer?.onProcess(finished.then(() => provenProcessTreeExit(child)));
      const stdout: Buffer[] = [];
      const stderr: Buffer[] = [];
      let bytes = 0;
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (error?: unknown) => {
        if (settled) return;
        settled = true;
        markFinished();
        if (timer) clearTimeout(timer);
        const result = { stdout: Buffer.concat(stdout).toString("utf8"), stderr: Buffer.concat(stderr).toString("utf8") };
        if (error) reject(Object.assign(new Error("provider auth command failed"), { code: error, ...result }));
        else resolve(result);
      };
      const capture = (target: Buffer[]) => (chunk: Buffer) => {
        bytes += chunk.length;
        if (bytes > maxBuffer) {
          this.kill(child);
          finish("MAX_BUFFER");
          return;
        }
        target.push(Buffer.from(chunk));
      };
      child.stdout.on("data", capture(stdout));
      child.stderr.on("data", capture(stderr));
      child.once("error", () => finish("SPAWN_FAILED"));
      child.once("close", (code) => finish(code === 0 ? undefined : code ?? "NO_EXIT_CODE"));
      child.stdin.end();
      timer = setTimeout(() => {
        this.kill(child);
        finish("TIMEOUT");
      }, timeoutMs);
      timer.unref?.();
    });
  }

  describe(meta: SessionMeta): ProviderCredentialScope | null {
    return describeProviderCredentialScope(
      meta,
      this.digestKey,
      !!this.loginSupervisor && this.loginAvailable(),
    );
  }

  async revalidate(
    meta: SessionMeta,
    observer?: ProviderProcessObserver,
    options: { fresh?: boolean } = {},
  ): Promise<ProviderAuthObservation> {
    const scope = this.describe(meta);
    if (!scope) return { status: "unknown" };
    const useRealCache = !this.injectedRun && !this.customSpawn;
    const fingerprint = useRealCache ? this.authCacheFingerprint(scope, meta) : null;
    const cacheable = useRealCache && fingerprint !== null;
    const startedInvalidationFloor = this.invalidatedThroughSeq.get(scope.id) ?? 0;
    const startedSignInGeneration = this.signInGeneration.get(scope.id) ?? 0;
    if (cacheable && !options.fresh) {
      const cached = this.positiveAuthCache.get(scope.id);
      if (cached && cached.fingerprint === fingerprint && Date.now() < cached.expiresAt &&
          cached.probeSeq > startedInvalidationFloor) {
        return cached.observation;
      }
    }
    const flightKey = cacheable ? `${scope.id}\u0000${startedInvalidationFloor}\u0000${fingerprint}` : "";
    if (cacheable && !options.fresh) {
      const existing = this.inFlightRevalidations.get(flightKey);
      if (existing) {
        for (const proof of existing.proofs) observer?.onProcess(proof);
        return existing.promise;
      }
    }
    const probeSeq = ++this.nextProbeSeq;
    const proofs: Promise<boolean>[] = [];
    const fanOutObserver: ProviderProcessObserver = {
      onProcess: (proof) => {
        proofs.push(proof);
        observer?.onProcess(proof);
      },
    };
    const run = (async (): Promise<ProviderAuthObservation> => {
      let observation: ProviderAuthObservation;
      try {
        if (scope.provider === "claude") {
          const result = await this.runExact(meta, meta.command, providerArgs(meta, ["auth", "status"]), 15_000, 64 * 1024, fanOutObserver);
          observation = claudeObservation(result, this.digestKey, this.evidenceVersion);
        } else {
          const status = await this.runExact(meta, meta.command, providerArgs(meta, ["login", "status"]), 15_000, 64 * 1024, fanOutObserver);
          const identityId = codexIdentity(meta, this.digestKey);
          observation = { status: "authenticated", billing: scope.configuredCredential ? "api" : codexBilling(status), ...(identityId ? { identityId } : {}) };
        }
      } catch (error) {
        // Exit status alone is not authentication evidence: old CLIs without the status subcommand,
        // transient provider failures, and a real sign-out can all be numeric non-zero exits. Claude
        // sometimes still emits its structured status payload before that exit, so accept only that
        // positive provider-native evidence and otherwise remain unknown/fail closed.
        if (scope.provider === "claude" && error && typeof error === "object" && "stdout" in error) {
          const stdout = (error as { stdout?: unknown }).stdout;
          if (typeof stdout === "string") {
            observation = claudeObservation({ stdout, stderr: "" }, this.digestKey, this.evidenceVersion);
          } else {
            observation = { status: "unknown" };
          }
        } else {
          observation = { status: "unknown" };
        }
      }
      if (observation.status === "authenticated") {
        // Any probe started at or before the scope's invalidation floor, or contradicted by a
        // newer authenticated observation for a different account, is stale and must neither cache
        // nor return authenticated evidence. Probes agreeing with the latest identity stay valid.
        if (!this.recordOrFenceAuthenticatedObservation(scope.id, probeSeq, observation)) {
          return { status: "unknown" };
        }
        if (cacheable) {
          const cached = this.positiveAuthCache.get(scope.id);
          if (!cached || probeSeq >= cached.probeSeq) {
            this.positiveAuthCache.set(scope.id, {
              fingerprint: fingerprint!,
              probeSeq,
              observation,
              expiresAt: Date.now() + 30_000,
            });
          }
        }
        return observation;
      }
      // Advance the invalidation floor only through THIS probe's start sequence so newer probes
      // (such as an explicit Retry started after terminal sign-in) are never clobbered by a
      // delayed older denial, while older positive probes (probeSeq <= this probeSeq) are fenced.
      // For Claude, only confirmed `unauthenticated` advances the floor; an inconclusive `unknown`
      // only clears older cached positive entries without invalidating concurrent Retry probes.
      if (observation.status === "unauthenticated" || scope.provider !== "claude") {
        this.invalidateScopeThrough(scope.id, probeSeq);
      } else {
        const cached = this.positiveAuthCache.get(scope.id);
        if (cached && cached.probeSeq <= probeSeq) this.positiveAuthCache.delete(scope.id);
      }
      if (observation.status === "unauthenticated" &&
          (this.signInGeneration.get(scope.id) ?? 0) !== startedSignInGeneration) {
        // A managed sign-in completed after this probe started; discard the stale pre-sign-in
        // denial so launch preflight neither parks nor invalidates the post-sign-in recheck.
        return { status: "unknown" };
      }
      return observation;
    })();
    if (cacheable && !options.fresh) {
      this.inFlightRevalidations.set(flightKey, { scopeId: scope.id, probeSeq, promise: run, proofs });
    }
    try {
      return await run;
    } finally {
      if (cacheable && !options.fresh && this.inFlightRevalidations.get(flightKey)?.promise === run) {
        this.inFlightRevalidations.delete(flightKey);
      }
    }
  }

  async inspect(meta: SessionMeta, observer?: ProviderProcessObserver): Promise<ProviderAuthIdentityInspection> {
    const scope = this.describe(meta);
    if (scope?.provider !== "claude") {
      return { observation: await this.revalidate(meta, observer, { fresh: true }), emailSupported: false, email: null };
    }
    const probeSeq = ++this.nextProbeSeq;
    const startedSignInGeneration = this.signInGeneration.get(scope.id) ?? 0;
    let stdout: string;
    try {
      stdout = (await this.runExact(meta, meta.command, providerArgs(meta, ["auth", "status"]), 15_000, 64 * 1024, observer)).stdout;
    } catch (error) {
      // Same positive-evidence rule as revalidate(): a non-zero exit may still carry the payload.
      const partial = error && typeof error === "object" && "stdout" in error
        ? (error as { stdout?: unknown }).stdout
        : undefined;
      if (typeof partial !== "string") {
        const cached = this.positiveAuthCache.get(scope.id);
        if (cached && cached.probeSeq <= probeSeq) this.positiveAuthCache.delete(scope.id);
        return { observation: { status: "unknown" }, emailSupported: true, email: null };
      }
      stdout = partial;
    }
    const inspected = claudeInspection({ stdout, stderr: "" }, this.digestKey, this.evidenceVersion);
    if (inspected.observation.status === "authenticated") {
      if (!this.recordOrFenceAuthenticatedObservation(scope.id, probeSeq, inspected.observation)) {
        return { observation: { status: "unknown" }, emailSupported: true, email: null };
      }
      return { ...inspected, emailSupported: true };
    }
    if (inspected.observation.status === "unauthenticated") {
      this.invalidateScopeThrough(scope.id, probeSeq);
      if ((this.signInGeneration.get(scope.id) ?? 0) !== startedSignInGeneration) {
        return { observation: { status: "unknown" }, emailSupported: true, email: null };
      }
    } else {
      const cached = this.positiveAuthCache.get(scope.id);
      if (cached && cached.probeSeq <= probeSeq) this.positiveAuthCache.delete(scope.id);
    }
    return { ...inspected, emailSupported: true };
  }

  async startLogin(meta: SessionMeta): Promise<"completed" | "cancelled" | "failed"> {
    const scope = this.describe(meta);
    if (scope) this.invalidateScope(scope.id);
    if (!scope?.canStartLogin || !this.loginSupervisor || this.loginAccounts.has(scope.id)) return "failed";
    // The sign-in inherits the runner's `CLAUDE_CONFIG_DIR` / `CODEX_HOME` whenever the launch sets
    // none, so its lease, working directory and credential home are that home (#3903). Its own
    // environment stays the launch's: the runner's value reaches it by inheritance.
    const leaseEnv = providerHomeLeaseEnv(meta, this.runnerEnvironment);
    const directory = (scope.provider === "claude" ? leaseEnv.CLAUDE_CONFIG_DIR : leaseEnv.CODEX_HOME) ??
      meta.env.HOME ?? homedir();
    const accountId = meta.providerAccountId ?? `default-${scope.provider}-${scope.id.slice(0, 12)}`;
    let entry: { accountId: string; attempt: symbol } | undefined;
    let completed = false;
    try {
      entry = { accountId, attempt: Symbol("provider-login") };
      this.loginAccounts.set(scope.id, entry);
      const operation = await this.loginSupervisor.startResolved({
        accountId,
        label: meta.providerAccountLabel ?? `Default ${scope.provider === "claude" ? "Claude" : "Codex"} Account`,
        provider: scope.provider,
        directory,
        command: meta.command,
        args: providerArgs(meta, []),
        context: meta.context,
        env: meta.env,
        persistAccount: false,
        sessionId: meta.sessionId,
        structuredCodex: scope.provider === "codex" && meta.driver === "codex-app-server" &&
          supportsStructuredCodexDeviceLogin(meta.agentVersion),
      });
      const outcome = await operation.completion;
      completed = outcome === "completed";
      return outcome;
    } catch {
      return "failed";
    } finally {
      if (entry && this.loginAccounts.get(scope.id) === entry) this.loginAccounts.delete(scope.id);
      if (completed) this.bumpSignInGeneration(scope.id);
      this.invalidateScope(scope.id);
    }
  }

  cancel(scopeId: string): boolean {
    const entry = this.loginAccounts.get(scopeId);
    return entry ? this.loginSupervisor?.cancelAccount(entry.accountId) ?? false : false;
  }
}

/** Construct the runner-owned recovery controller with evidence that survives transport token
 * rotation. Existing evidence produced with the legacy transport-token key intentionally fails
 * comparison once, requiring explicit acceptance before the stable baseline is recorded. */
export function createRunnerProviderAuthRecovery(
  config: Pick<RunnerConfig, "dataDir">,
  injectedRun?: CommandRunner,
  loginSupervisor?: ProviderLoginSupervisor,
  loginAvailable?: () => boolean,
): ProviderAuthRecoveryController {
  return new NativeProviderAuthRecovery(
    injectedRun,
    loadOrCreateProviderAuthEvidenceKey(config.dataDir),
    {},
    2,
    loginSupervisor,
    loginAvailable,
  );
}

/** Unit-test seam for exact provider observations. Production assembly cannot import the native
 * implementation directly and must use createRunnerProviderAuthRecovery with the runner config. */
export function createTestProviderAuthRecovery(
  injectedRun?: CommandRunner,
  digestKey?: DigestKey,
  deps: Partial<{ spawn: typeof spawnAgent; kill: typeof killTree }> = {},
  evidenceVersion: ProviderAuthIdentityEvidence["version"] = 1,
): ProviderAuthRecoveryController {
  return new NativeProviderAuthRecovery(injectedRun, digestKey, deps, evidenceVersion);
}

function loadOrCreateProviderAuthEvidenceKey(dataDir: string): Buffer {
  const directory = join(dataDir, "credentials");
  const file = join(directory, PROVIDER_AUTH_EVIDENCE_KEY_FILE);
  const directoryExisted = existsSync(directory);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  if (!directoryExisted) fsyncDirectory(dirname(directory));
  if (existsSync(file)) return readProviderAuthEvidenceKey(file);

  const key = randomBytes(PROVIDER_AUTH_EVIDENCE_KEY_BYTES);
  const temp = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  const fd = openSync(temp, "wx", 0o600);
  try {
    writeFileSync(fd, key);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    // Publish without replacement so even an unexpected concurrent constructor can observe only
    // one complete key. The runner data-directory lease normally provides exclusive ownership.
    linkSync(temp, file);
    fsyncDirectory(directory);
    return key;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    return readProviderAuthEvidenceKey(file);
  } finally {
    rmSync(temp, { force: true });
  }
}

function readProviderAuthEvidenceKey(file: string): Buffer {
  const key = readFileSync(file);
  if (key.length !== PROVIDER_AUTH_EVIDENCE_KEY_BYTES) {
    throw new Error("provider authentication evidence key is malformed");
  }
  try { chmodSync(file, 0o600); } catch { /* Windows ACLs are managed by the owning account. */ }
  return key;
}

function fsyncDirectory(directory: string): void {
  let fd: number | undefined;
  try {
    fd = openSync(directory, "r");
    fsyncSync(fd);
  } catch (error) {
    if (process.platform !== "win32") throw error;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}
