import assert from "node:assert/strict";
import Fastify from "fastify";
import { sessionCredentialRefusal } from "./session-credential-refusal.js";
import { registerAuthGate, UNAUTHORIZED } from "./http-auth.js";
import { hashToken, isAuthenticatedAgentControlClaim } from "./auth.js";
import { archiveSessionType, WOLLIPOG_AGENT_ACTOR_SESSION_HEADER } from "@wollipog/protocol";
import { test } from "node:test";
import { once } from "node:events";
import { Worker } from "node:worker_threads";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { spawnSync } from "@wollipog/test-support/bounded-child-process";
import { DatabaseSync } from "node:sqlite";
import { createHash, randomUUID } from "node:crypto";
import type {
  AgentDefinition,
  ArchiveSessionFacets,
  ExecutionTargetDefinition,
  AutomationSpec,
  PendingApproval,
  RunnerMetadata,
  ReviewFinding,
  ForgeReviewSyncInfo,
  GitHubReviewSyncInfo,
  SessionConfig,
  SessionEventPayload,
  SessionSnapshot,
  WorkflowDecisionView,
  Artifact,
  ArtifactView,
  type UsageAmount,
  AgentDriverKind,
  RatePricedUsageTotal,
} from "@wollipog/protocol";
import {
  accrueRatePricedUsage,
  BACKGROUND_HANDOFF_WAIT_MAX_MS,
  BACKGROUND_JOB_STALL_MS,
  DEFAULT_ORCHESTRATOR_DEFAULTS,
  PROTOCOL_VERSION,
  RUNNER_CAPABILITY_MIN_PROTOCOL,
  type ManagedBackgroundJobSnapshot,
  type OrchestratorCampaignPolicy,
} from "@wollipog/protocol";
import { archiveSessionPage, readArchiveSessionPage, type ArchiveSessionPageQuery } from "./archive-session-page.js";
import { artifactReadSession, buildAuthorizedArtifactExport } from "./artifact-exports.js";
import { artifactBlobFilePath } from "./artifact-blob-store.js";
import { parseRateTable } from "./usage-pricing.js";
import { resolveOrchestratorCampaignPolicy } from "./orchestrator-settings.js";
import {
  CONTROL_PLANE_DB_BUSY_TIMEOUT_MS,
  ControlPlaneDb,
  GOVERNANCE_AUDIT_RETENTION_MS,
  RUNNER_REPORTED_STOP,
  TAIL_TURN_ALIGNMENT_MAX_EVENTS,
  TAIL_TURN_ALIGNMENT_MAX_PAYLOAD_BYTES,
  type NewSessionInput,
} from "./db.js";
import { Hub } from "./hub.js";
import type { HumanPrincipal } from "./identity.js";

/* ----------------------------- Fixtures -------------------------------- */

function acpAgent(): AgentDefinition {
  return {
    id: "acp-agent",
    name: "ACP Agent",
    command: "acp-bin",
    args: ["--stdio", "--foo"],
    env: { TOKEN: "abc", DEBUG: "1" },
    driver: "acp",
    acpTransport: "stdio",
    context: { kind: "native" },
    capabilities: {
      models: [{ id: "default", displayName: "Default", default: true }],
      effortLevels: ["low", "high"],
      slashCommands: [{ name: "help", source: "builtin" }],
      supportsImages: true,
      supportsApprovals: true,
      permissionModes: ["default", "acceptEdits"],
    },
    source: "registry",
    version: "9.1.0",
    available: true,
    acp: { logout: true, loadSession: true, sessionList: true, sessionDelete: false, sessionResume: true, sessionClose: true },
    registry: {
      id: "acp-agent",
      schemaVersion: "1.0.0",
      adapterVersion: "9.1.0",
      description: "Registry test agent",
      transport: "stdio",
      distribution: "npx",
      installPreview: "npx --yes acp-agent@9.1.0",
      installStatus: "installed",
      authentication: "required-live-verification",
    },
  };
}

function claudeAgent(): AgentDefinition {
  return {
    id: "claude-agent",
    name: "Claude Code",
    command: "claude",
    args: [],
    env: {},
    driver: "claude-code",
    context: { kind: "wsl", distro: "Ubuntu" },
    available: true,
    claudeCode: {
      status: "ready",
      installedVersion: "2.1.205",
      effortLevels: ["low", "high"],
      permissionModes: ["acceptEdits", "auto"],
      streamJsonInput: true,
      streamJsonImages: true,
      controlProtocol: true,
      forkSession: true,
      replayUserMessages: true,
      auth: { status: "authenticated", method: "claude.ai", provider: "firstParty", billingSource: "subscription", subscriptionType: "max" },
    },
    nativeTuiAccounting: {
      status: "unavailable",
      provider: "claude-code",
      installedVersion: "2.1.205",
      verification: "live-cli-contract",
      nearestStructuredSurface: "print-mode-only",
      missingRequirements: ["authoritative_usage_events", "stable_event_identity", "replay_watermark", "gap_detection"],
    },
    // no capabilities -> should round-trip as undefined
  };
}

function meta(overrides: Partial<RunnerMetadata> = {}): RunnerMetadata {
  return {
    runnerId: "runner-1",
    hostname: "host-1",
    os: "windows",
    version: "1.2.3",
    agents: [acpAgent(), claudeAgent()],
    workspaces: [
      { id: "ws-1", name: "Repo One", path: "C:/code/one", additionalDirectoryGrants: ["C:/code/shared"] },
      { id: "ws-2", name: "Repo Two", path: "C:/code/two" },
    ],
    ...overrides,
  };
}

function newSession(overrides: Partial<NewSessionInput> = {}): NewSessionInput {
  return {
    id: "sess-1",
    runnerId: "runner-1",
    workspaceId: "ws-1",
    agentId: "acp-agent",
    title: "My session",
    useWorktree: false,
    driver: "acp",
    config: {},
    now: 1000,
    ...overrides,
  };
}

/** Open an in-memory db with a runner already registered. */
function withRunner(): ControlPlaneDb {
  const db = ControlPlaneDb.open(":memory:");
  db.registerRunner(meta(), 500);
  return db;
}

function createScreenshotArtifact(
  db: ControlPlaneDb,
  owner: { sessionId: string },
  artifactId: string,
  metadata: Record<string, unknown> = { purpose: "prompt_image" },
): ArtifactView {
  const bytes = Buffer.from("/9j/2Q==", "base64");
  const artifact: ArtifactView = {
    artifactId,
    ...owner,
    kind: "screenshot",
    name: `${artifactId}.jpg`,
    mimeType: "image/jpeg",
    encoding: "base64",
    sizeBytes: bytes.byteLength,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    createdBy: { kind: "system", id: "steering-test" },
    metadata,
    createdAt: 1,
  };
  return db.createArtifactBytes(artifact, bytes);
}

function createSteeringPromptImage(db: ControlPlaneDb, sessionId: string, artifactId: string): ArtifactView {
  return createScreenshotArtifact(db, { sessionId }, artifactId);
}

/** Expected-shape helper: the v103 ledger fields with the defaults an unbroken-down event yields. */
function usageAmount<T extends { inputTokens: number; outputTokens: number; costUsd: number }>(
  amount: T & Partial<UsageAmount>,
): T & UsageAmount {
  return {
    uncachedInputTokens: amount.inputTokens,
    cachedInputTokens: 0,
    cacheCreationTokens: 0,
    reasoningTokens: 0,
    cacheSavingsUsd: 0,
    costSource: amount.inputTokens + amount.outputTokens + amount.costUsd > 0 ? "providerReported" : "unpriced",
    unpricedRecords: 0,
    processedTokens: amount.inputTokens + amount.outputTokens,
    ...amount,
  };
}

test("Orchestrator control preference migrates and persists without changing existing campaigns", () => {
  const directory = mkdtempSync(join(tmpdir(), "wollipog-control-preference-"));
  const path = join(directory, "preferences.db");
  let db = ControlPlaneDb.open(path);
  try {
    const userId = db.localIdentityContext().userId;
    db.registerRunner(meta(), 500);
    db.createSession(newSession({ orchestratorPolicy: resolveOrchestratorCampaignPolicy(DEFAULT_ORCHESTRATOR_DEFAULTS, "system_default") }));
    const before = db.getSession("sess-1");
    db.setOrchestratorDefaults(userId, DEFAULT_ORCHESTRATOR_DEFAULTS);
    // A prior installation has this table and row but no optional preference column.
    db.raw().exec("ALTER TABLE orchestrator_settings DROP COLUMN control_mode");
    db.close();
    db = ControlPlaneDb.open(path);
    assert.equal(db.getOrchestratorDefaults(userId)!.defaults.controlMode, undefined);
    const full = { ...DEFAULT_ORCHESTRATOR_DEFAULTS, controlMode: "full_control" as const };
    db.setOrchestratorDefaults(userId, full);
    db.close();
    db = ControlPlaneDb.open(path);
    assert.deepEqual(db.getOrchestratorDefaults(userId)!.defaults, full);
    db.setOrchestratorDefaults(userId, DEFAULT_ORCHESTRATOR_DEFAULTS);
    assert.equal(db.getOrchestratorDefaults(userId)!.defaults.controlMode, "full_control", "legacy omission preserves the human preference");
    db.setOrchestratorDefaults(userId, { ...full, controlMode: "custom" });
    assert.equal(db.getOrchestratorDefaults(userId)!.defaults.controlMode, "custom");
    assert.equal(db.getOrchestratorDefaults("other-user"), null);
    assert.deepEqual(db.getSession("sess-1"), before, "default edits never rewrite a campaign snapshot");
    assert.throws(() => db.raw().prepare("UPDATE orchestrator_settings SET control_mode=? WHERE user_id=?").run("invalid", userId), /CHECK/);
  } finally { db.close(); rmSync(directory, { recursive: true, force: true }); }
});

test("descendant control projection follows current root enable and revoke without rewriting its snapshot", () => {
  const db = withRunner();
  try {
    const userId = db.localIdentityContext().userId;
    const policy = resolveOrchestratorCampaignPolicy(DEFAULT_ORCHESTRATOR_DEFAULTS, "system_default");
    policy.issueScope = { repository: "owner/repo", issueNumbers: [12], revision: 1, authorizedByUserId: userId, authorizedAt: 1 };
    policy.issueNumbers = [12];
    const input = { ...newSession({ id: "root", role: "orchestrator", orchestratorPolicy: policy,
      parentControlPolicy: { decisions: { ...DEFAULT_ORCHESTRATOR_DEFAULTS.delegation.decisions } } }) };
    db.createSession(input);
    const control = { mode: "full_control" as const, boundary: { version: 1 as const, revision: 2, issueScopeRevision: 1,
      repository: "owner/repo", objective: "Deliver #12", authorizedByUserId: userId, authorizedAt: 2,
      operations: ["implementation_question" as const], delegatablePolicyIds: [] } };
    assert.equal(db.updateSessionCampaignControl("root", control, 1, 2), true);
    const inherited = db.sessionOrchestratorPolicy("root")!;
    db.createSession(newSession({ id: "nested", parentSessionId: "root", role: "orchestrator", orchestratorPolicy: inherited,
      parentControlPolicy: { decisions: { ...DEFAULT_ORCHESTRATOR_DEFAULTS.delegation.decisions } } }));
    const snapshot = db.sessionOrchestratorPolicy("nested");
    assert.equal(db.campaignProjection("nested")!.control!.mode, "full_control");
    assert.equal(db.campaignProjection("nested")!.policyRevision, 2, "the child's own revision is not the root revision");
    assert.equal(db.updateSessionCampaignControl("root", { mode: "custom" }, 2, 3), true);
    assert.equal(db.campaignProjection("nested")!.control!.mode, "custom");
    assert.equal(db.campaignProjection("nested")!.policyRevision, 3);
    assert.deepEqual(db.sessionOrchestratorPolicy("nested"), snapshot);
    // An audience broader than the root's cannot receive the root's authority payload.
    db.setResourceScope({ resource: "session", resourceId: "root", scope: {
      organizationId: db.localIdentityContext().organizationId, owner: { kind: "user", userId },
    }, now: 4 });
    db.setResourceScope({ resource: "session", resourceId: "nested", scope: {
      organizationId: db.localIdentityContext().organizationId, owner: { kind: "organization", organizationId: db.localIdentityContext().organizationId },
    }, now: 4 });
    assert.equal(db.campaignProjection("nested")!.control, undefined);
    assert.equal(db.campaignProjection("root")!.control!.mode, "custom");
    db.raw().prepare("UPDATE sessions SET parent_session_id=? WHERE id=?").run("nested", "root");
    assert.equal(db.campaignProjection("nested"), null, "refused ancestry cannot expose control");
  } finally { db.close(); }
});

test("steering attempts preserve idempotency, reconcile late receipts, compact, and cascade", () => {
  const db = withRunner();
  db.createSession(newSession());
  const input = {
    requestId: "steer-1",
    sessionId: "sess-1",
    submissionId: "submission-1",
    turnId: "turn-1",
    source: "direct" as const,
    requestSha256: "a".repeat(64),
    text: "Please inspect the failing check",
    images: [{ artifactId: "art-1", mimeType: "image/png", sizeBytes: 12, sha256: "b".repeat(64) }],
    config: { model: "default", effort: "high" },
    now: 1_000,
  };
  assert.equal(db.createSteeringAttempt(input).kind, "inserted");
  assert.equal(db.createSteeringAttempt({ ...input, requestId: "never-sent" }).kind, "duplicate");
  assert.equal(db.createSteeringAttempt({ ...input, requestId: "conflict", requestSha256: "c".repeat(64) }).kind, "conflict");
  const stored = db.raw().prepare(
    "SELECT images_json,disposition,receipt_json FROM session_steering_attempts WHERE request_id=?",
  ).get("steer-1") as unknown as { images_json: string; disposition: string; receipt_json: string | null };
  assert.equal(stored.images_json.includes("data"), false, "only externalized image metadata is durable");
  assert.equal(stored.disposition, "pending");
  assert.doesNotThrow(() => {
    assert.equal(db.recordSteeringResult("runner-1", {
      type: "steer_session_result", requestId: "steer-1", sessionId: "sess-1",
      submissionId: "submission-1", turnId: "turn-1", disposition: "accepted",
      reason: "provider_rejected",
    } as unknown as Parameters<ControlPlaneDb["recordSteeringResult"]>[1], 1_500), null);
    assert.equal(db.recordSteeringResult("runner-1", {
      type: "steer_session_result", requestId: "steer-1", sessionId: "sess-1",
      submissionId: "submission-1", turnId: "turn-1", disposition: "future_disposition",
      reason: "accepted",
    } as unknown as Parameters<ControlPlaneDb["recordSteeringResult"]>[1], 1_501), null);
    assert.equal(db.recordSteeringResult("runner-1", {
      type: "steer_session_result", requestId: "steer-1", sessionId: "sess-1",
      submissionId: "submission-1", turnId: "turn-1", disposition: "converted_to_queue",
      reason: "provider_rejected",
    } as unknown as Parameters<ControlPlaneDb["recordSteeringResult"]>[1], 1_502), null);
    assert.equal(db.recordSteeringResult("runner-1", {
      type: "steer_session_result", requestId: "steer-1", sessionId: "sess-1",
      submissionId: "submission-1", turnId: "turn-1", disposition: "uncertain",
      reason: "provider_rejected",
    } as unknown as Parameters<ControlPlaneDb["recordSteeringResult"]>[1], 1_503), null);
    assert.equal(db.recordSteeringResult("runner-1", {
      type: "steer_session_result", requestId: "steer-1", sessionId: "sess-1",
      submissionId: "submission-1", turnId: "turn-1", disposition: "accepted", reason: "accepted",
      futureField: true,
    } as unknown as Parameters<ControlPlaneDb["recordSteeringResult"]>[1], 1_504), null);
  }, "malformed or future websocket input must fail closed before SQLite checks");
  assert.equal(db.getSteeringAttemptByRequestId("steer-1")?.state, "pending");

  assert.equal(db.markSteeringAttemptUncertain("steer-1", 2_000)?.state, "uncertain");
  assert.equal(db.recordSteeringResult("wrong-runner", {
    type: "steer_session_result", requestId: "steer-1", sessionId: "sess-1",
    submissionId: "submission-1", turnId: "turn-1", disposition: "accepted", reason: "accepted",
  }, 3_000), null);
  assert.equal(db.recordSteeringResult("runner-1", {
    type: "steer_session_result", requestId: "steer-1", sessionId: "sess-1",
    submissionId: "submission-1", turnId: "turn-1", disposition: "accepted", reason: "accepted",
  }, 3_000)?.state, "accepted", "a late authoritative receipt repairs CP-local uncertainty");
  assert.equal(db.recordSteeringResult("runner-1", {
    type: "steer_session_result", requestId: "steer-1", sessionId: "sess-1",
    submissionId: "submission-1", turnId: "turn-1", disposition: "rejected", reason: "provider_rejected",
  }, 4_000)?.state, "accepted", "a terminal runner receipt is immutable");

  db.createSteeringAttempt({
    ...input, requestId: "steer-unresolved", submissionId: "submission-unresolved",
    requestSha256: "e".repeat(64), text: "retain while uncertain", now: 1_500,
  });
  db.markSteeringAttemptUncertain("steer-unresolved", 2_500);

  assert.equal(db.compactSteeringAttempts(30 * 24 * 60 * 60_000 + 2_999), 0);
  assert.equal(db.compactSteeringAttempts(30 * 24 * 60 * 60_000 + 3_000), 1);
  const compact = db.raw().prepare(
    `SELECT text_snapshot,images_json,config_json,receipt_json,request_sha256,disposition
     FROM session_steering_attempts WHERE request_id='steer-1'`,
  ).get() as unknown as Record<string, unknown>;
  assert.equal(compact.text_snapshot, null);
  assert.equal(compact.images_json, null);
  assert.equal(compact.config_json, null);
  assert.equal(compact.receipt_json, null);
  assert.equal(compact.request_sha256, "a".repeat(64));
  assert.equal(compact.disposition, "accepted");

  const unresolved = db.raw().prepare(
    "SELECT text_snapshot,compacted_at FROM session_steering_attempts WHERE request_id='steer-unresolved'",
  ).get() as unknown as { text_snapshot: string | null; compacted_at: number | null };
  assert.equal(unresolved.text_snapshot, "retain while uncertain");
  assert.equal(unresolved.compacted_at, null, "unresolved uncertainty never enters retention");
  const resolvedAt = 40 * 24 * 60 * 60_000;
  assert.equal(db.resolveUncertainSteeringAttempt("sess-1", "submission-unresolved", resolvedAt), true);
  assert.equal(db.compactSteeringAttempts(resolvedAt + 30 * 24 * 60 * 60_000 - 1), 0);
  assert.equal(db.compactSteeringAttempts(resolvedAt + 30 * 24 * 60 * 60_000), 1);
  assert.equal(db.recordSteeringResult("runner-1", {
    type: "steer_session_result", requestId: "steer-unresolved", sessionId: "sess-1",
    submissionId: "submission-unresolved", turnId: "turn-1", disposition: "accepted", reason: "accepted",
  }, resolvedAt + 31 * 24 * 60 * 60_000)?.state, "uncertain",
  "a compact idempotency tombstone cannot be repopulated by a very late receipt");
  assert.equal((db.raw().prepare(
    "SELECT receipt_json FROM session_steering_attempts WHERE request_id='steer-unresolved'",
  ).get() as unknown as { receipt_json: string | null }).receipt_json, null);

  db.deleteSession("sess-1");
  assert.equal((db.raw().prepare("SELECT COUNT(*) AS count FROM session_steering_attempts").get() as
    unknown as { count: number }).count, 0);
});

test("a durable steered user message resolves a lost accepted receipt", () => {
  const db = withRunner();
  db.createSession(newSession());
  db.createSteeringAttempt({
    requestId: "steer-history", sessionId: "sess-1", submissionId: "submission-history",
    turnId: "turn-1", source: "direct", requestSha256: "d".repeat(64), text: "continue", now: 1,
  });
  db.markSteeringAttemptUncertain("steer-history", 2);
  assert.equal(db.resolveSteeringAttemptFromUserMessage("sess-1", "submission-history", "wrong-turn", 3), false);
  assert.equal(db.getSteeringAttemptByRequestId("steer-history")?.state, "uncertain");
  assert.equal(db.resolveSteeringAttemptFromUserMessage("sess-1", "submission-history", "turn-1", 4), true);
  assert.equal(db.getSteeringAttemptByRequestId("steer-history")?.state, "accepted");
  assert.equal(db.recordSteeringResult("runner-1", {
    type: "steer_session_result", requestId: "steer-history", sessionId: "sess-1",
    submissionId: "submission-history", turnId: "turn-1", disposition: "rejected",
    reason: "provider_rejected",
  }, 5)?.state, "accepted", "accepted history evidence cannot be downgraded by a later receipt");
  assert.equal(db.resolveSteeringAttemptFromUserMessage("sess-1", "unknown", "turn-1", 5), false);
});

test("durable steering evidence strengthens runner uncertainty but never rejection or recovery decisions", () => {
  const db = withRunner();
  db.createSession(newSession());
  for (const disposition of ["uncertain", "rejected"] as const) {
    db.createSteeringAttempt({ requestId: disposition, sessionId: "sess-1", submissionId: disposition,
      turnId: "turn-1", source: "direct", requestSha256: "d".repeat(64), text: "continue", now: 1 });
    db.recordSteeringResult("runner-1", { type: "steer_session_result", requestId: disposition,
      sessionId: "sess-1", submissionId: disposition, turnId: "turn-1", disposition,
      reason: disposition === "uncertain" ? "transport_uncertain" : "provider_rejected" }, 2);
    assert.equal(db.resolveSteeringAttemptFromUserMessage("sess-1", disposition, "wrong-turn", 3), false);
    assert.equal(db.resolveSteeringAttemptFromUserMessage("sess-1", disposition, "turn-1", 4), disposition === "uncertain");
    assert.equal(db.getSteeringAttemptByRequestId(disposition)?.state, disposition === "uncertain" ? "accepted" : "rejected");
  }
  db.createSteeringAttempt({ requestId: "recovered", sessionId: "sess-1", submissionId: "recovered",
    turnId: "turn-1", source: "direct", requestSha256: "e".repeat(64), text: "continue", now: 1 });
  db.markSteeringAttemptUncertain("recovered", 2);
  db.resolveUncertainSteeringAttempt("sess-1", "recovered", 3);
  assert.equal(db.resolveSteeringAttemptFromUserMessage("sess-1", "recovered", "turn-1", 4), false);
  db.close();
});

test("a refused Queue Again reconciles exact durable acceptance that raced its staged request", () => {
  const db = withRunner();
  db.createSession(newSession());
  for (const evidenceTurn of ["wrong-turn", "turn-1"]) {
    db.createSteeringAttempt({ requestId: evidenceTurn, sessionId: "sess-1", submissionId: evidenceTurn,
      turnId: "turn-1", source: "direct", requestSha256: "f".repeat(64), text: "continue", now: 1 });
    db.recordSteeringResult("runner-1", { type: "steer_session_result", requestId: evidenceTurn,
      sessionId: "sess-1", submissionId: evidenceTurn, turnId: "turn-1", disposition: "uncertain",
      reason: "transport_uncertain" }, 2);
    const resolutionId = `resolve-${evidenceTurn}`;
    assert.equal(db.stageSteeringResolution("sess-1", evidenceTurn, "queue_again", resolutionId, 3).kind, "staged");
    db.appendEvent("sess-1", { kind: "user_message", text: "continue", turnId: evidenceTurn,
      submissionId: evidenceTurn, deliveryIntent: "steer" }, 4);
    assert.equal(db.resolveSteeringAttemptFromUserMessage("sess-1", evidenceTurn, evidenceTurn, 4), false);
    db.recordSteeringResolutionResult("runner-1", { type: "resolve_steering_attempt_result",
      requestId: resolutionId, sessionId: "sess-1", submissionId: evidenceTurn, action: "queue_again",
      applied: false, reason: "attempt_not_uncertain" }, 5);
    assert.equal(db.clearRejectedSteeringResolution(resolutionId), true);
    assert.equal(db.getSteeringAttemptByRequestId(evidenceTurn)?.state,
      evidenceTurn === "turn-1" ? "accepted" : "uncertain");
    assert.equal(db.getSteeringAttemptByRequestId(evidenceTurn)?.resolution, undefined);
  }
  db.close();
});

/** The synchronous level in force at each COMMIT the database issues: 1 is NORMAL, 2 is FULL. */
function recordCommitSynchronousLevels(db: ControlPlaneDb): number[] {
  const raw = db.raw();
  const levels: number[] = [];
  const exec = raw.exec.bind(raw);
  raw.exec = (sql: string) => {
    if (sql === "COMMIT") levels.push(Number(Object.values(raw.prepare("PRAGMA synchronous").get()!)[0]));
    return exec(sql);
  };
  return levels;
}

test("file-backed database connections use a 32 MiB page cache", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-db-page-cache-"));
  const path = join(root, "control-plane.db");
  try {
    const server = ControlPlaneDb.open(path);
    try {
      assert.equal(server.raw().prepare("PRAGMA cache_size").get()?.cache_size, -32_768);
      for (const readOnly of [false, true]) {
        const attached = ControlPlaneDb.attach(path, { readOnly });
        try {
          assert.equal(attached.raw().prepare("PRAGMA cache_size").get()?.cache_size, -32_768);
        } finally { attached.close(); }
      }
    } finally { server.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("in-memory databases retain SQLite's default page cache setting", () => {
  const defaults = new DatabaseSync(":memory:");
  try {
    const db = ControlPlaneDb.open(":memory:");
    try {
      assert.equal(db.raw().prepare("PRAGMA cache_size").get()?.cache_size,
        defaults.prepare("PRAGMA cache_size").get()?.cache_size);
    } finally { db.close(); }
  } finally { defaults.close(); }
});

test("a connection attached beside a live writer reads through its lock and waits out its commit (#3789)", async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-attached-db-"));
  const path = join(root, "control-plane.db");
  try {
    assert.throws(() => ControlPlaneDb.attach(path), /already initialized/u, "attach never creates a schema");
    const server = ControlPlaneDb.open(path);
    server.registerRunner(meta(), 1);
    server.createSession(newSession());
    const schemaVersion = () => Number(Object.values(server.raw().prepare("PRAGMA schema_version").get()!)[0]);
    const schemaBefore = schemaVersion();
    // The live server mid-commit: it holds the write lock past every 250 ms wait.
    const writer = new DatabaseSync(path);
    writer.exec("BEGIN IMMEDIATE; UPDATE sessions SET title='server write' WHERE id='sess-1';");
    try {
      assert.throws(() => ControlPlaneDb.open(path), /database is locked/u, "open writes its schema, so the lock refuses it");
      const reader = ControlPlaneDb.attach(path, { readOnly: true });
      try {
        assert.equal((reader.raw().prepare("SELECT status FROM sessions WHERE id=?").get("sess-1") as { status: string }).status, "queued");
        assert.throws(() => reader.updateSessionStatus("sess-1", "running", 2), /readonly database/u);
      } finally { reader.close(); }
    } finally { writer.exec("ROLLBACK"); writer.close(); }

    // A writer in another thread holds the lock for 750 ms; the attached write waits for it.
    const holder = new Worker(`
      const { DatabaseSync } = require("node:sqlite");
      const { parentPort, workerData } = require("node:worker_threads");
      const db = new DatabaseSync(workerData);
      db.exec("BEGIN IMMEDIATE; UPDATE sessions SET title='server write' WHERE id='sess-1';");
      parentPort.postMessage("locked");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 750);
      db.exec("COMMIT");
      db.close();
    `, { eval: true, workerData: path });
    const exited = once(holder, "exit");
    await once(holder, "message");
    const started = Date.now();
    const attached = ControlPlaneDb.attach(path);
    try {
      attached.updateSessionStatus("sess-1", "running", 3);
      assert.ok(Date.now() - started >= CONTROL_PLANE_DB_BUSY_TIMEOUT_MS, "the write waited past the server's own timeout");
    } finally { attached.close(); }
    await exited;
    assert.equal(server.getSession("sess-1")?.status, "running");
    assert.equal(server.getSession("sess-1")?.title, "server write");
    // Neither attached connection rewrote a table, index or trigger under the live server.
    assert.equal(schemaVersion(), schemaBefore);
    server.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an attached connection leaves artifact blob collection to the control plane that stages them (#3789 CR-1.1)", async () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-attached-blobs-"));
  const path = join(root, "control-plane.db");
  try {
    const server = ControlPlaneDb.open(path);
    const bytes = Buffer.from("restaged blob");
    const key = createHash("sha256").update(bytes).digest("hex");
    // A deleted artifact queued its blob for collection; the server is now staging the same bytes
    // again, ahead of the row that will reference them. Only the server's own map knows that.
    server.raw().prepare("INSERT INTO artifact_blob_gc (blob_key, queued_at) VALUES (?, 1)").run(key);
    await server.stageArtifactBlob(key, bytes, 2);
    const blobFile = artifactBlobFilePath(server.artifactBlobRoot()!, key);
    try {
      for (const readOnly of [true, false]) {
        const attached = ControlPlaneDb.attach(path, { readOnly });
        assert.deepEqual(attached.collectArtifactBlobs(), { examined: 0, deleted: 0, retained: 0 });
        attached.close();
        assert.ok(existsSync(blobFile), `closing a ${readOnly ? "read-only" : "writable"} attached connection keeps the staged blob`);
        assert.ok(server.raw().prepare("SELECT 1 FROM artifact_blob_gc WHERE blob_key=?").get(key), "the queue stays for the server");
      }
    } finally { server.releaseStagedArtifactBlob(key); }
    server.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("only runner-replayable event ingest commits without a per-commit WAL flush", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-commit-durability-"));
  let db: ControlPlaneDb | undefined;
  try {
    db = ControlPlaneDb.open(join(root, "control-plane.db"));
    const pragma = (name: string) => Object.values(db!.raw().prepare(`PRAGMA ${name}`).get()!)[0];
    // Control-plane decisions (consumed approvals, revocations, prompts) must stay durable once
    // acknowledged; docs/control-plane-database-durability.md explains why only ingest relaxes.
    assert.equal(pragma("journal_mode"), "wal");
    assert.equal(pragma("synchronous"), 2, "the connection keeps synchronous=FULL");
    assert.equal(pragma("busy_timeout"), CONTROL_PLANE_DB_BUSY_TIMEOUT_MS);
    db.registerRunner(meta(), 1);
    db.createSession(newSession());
    const levels = recordCommitSynchronousLevels(db);

    // Due again, so the first accruing append also runs usage retention maintenance.
    (db as unknown as { lastUsageMaintenance: number }).lastUsageMaintenance = 0;
    const runnerEvent = { runnerSeq: 1, historyEpoch: null, accrueUsage: true };
    db.appendEvent("sess-1", { kind: "agent_message", text: "streamed" }, 2, runnerEvent);
    const usage = { kind: "token_usage", inputTokens: 10, outputTokens: 2, costUsd: 0.01 } as const;
    db.appendEvent("sess-1", usage, 3, { ...runnerEvent, runnerSeq: 2 });
    db.appendEvent("sess-1", { kind: "stderr", text: "control-plane authored" }, 4);
    db.reconcileRunnerHistory("sess-1", 7, 3);
    const hydrate = (payload: Parameters<ControlPlaneDb["appendEvent"]>[1]) => db!.appendHydratedPage(
      "sess-1",
      { afterSeq: db!.getHydratedSeq("sess-1"), historyEpoch: 7, eventEpoch: 0 },
      [{ seq: db!.getHydratedSeq("sess-1") + 1, ts: 5, payload }],
    );
    assert.equal(hydrate({ kind: "agent_message", text: "hydrated" }).applied, true);
    assert.equal(hydrate(usage).applied, true);
    assert.deepEqual(levels, [
      1, // live runner event
      2, // usage retention maintenance after it
      2, // runner token_usage: a lost one could not be re-accounted in detail
      2, // control-plane event
      2, // history-state reconciliation
      1, // hydrated runner event
      2, // hydrated token_usage
    ]);
    assert.equal(pragma("synchronous"), 2, "the connection returns to FULL after each relaxed commit");

    assert.throws(() => db!.appendEvent("missing-session", { kind: "agent_message", text: "x" }, 5, {
      runnerSeq: 1, historyEpoch: null,
    }));
    assert.equal(pragma("synchronous"), 2, "a failed relaxed commit still restores FULL");
  } finally {
    db?.close();
    rmSync(root, { recursive: true, force: true });
  }

  const memory = withRunner();
  try {
    memory.createSession(newSession());
    const levels = recordCommitSynchronousLevels(memory);
    memory.appendEvent("sess-1", { kind: "agent_message", text: "streamed" }, 2, { runnerSeq: 1, historyEpoch: null });
    assert.equal(Object.values(memory.raw().prepare("PRAGMA journal_mode").get()!)[0], "memory");
    assert.deepEqual(levels, [2], "NORMAL is only corruption-safe under WAL, so any other journal keeps FULL");
  } finally {
    memory.close();
  }
});

test("archived-history prune removals commit without a WAL flush, and closing a run flushes", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-prune-durability-"));
  let db: ControlPlaneDb | undefined;
  try {
    db = ControlPlaneDb.open(join(root, "control-plane.db"));
    db.registerRunner(meta(), 1);
    db.createSession(newSession());
    for (let seq = 1; seq <= 3; seq += 1) {
      db.appendEvent("sess-1", { kind: "stderr", text: `noise ${seq}` }, seq + 1, { runnerSeq: seq, historyEpoch: null });
    }
    db.updateSessionStatus("sess-1", "completed", 10);
    db.setSessionArchived("sess-1", true, 10);
    const levels = recordCommitSynchronousLevels(db);
    const input = { cutoff: 100, retentionDays: 30, now: 100, maxEvents: 2, maxPayloadBytes: 1 << 20, maxSearchLength: 1 << 20 };
    while (!db.pruneArchivedHistoryBatch("sess-1", input).finished) { /* one bounded batch at a time */ }
    // A removal is idempotent, so the next pass repeats one an OS crash rolls back. The close records
    // the prune and advances the event epoch, and payload blobs are deleted only after it is durable.
    assert.deepEqual(levels, [1, 1, 1, 2]);
    assert.equal(Object.values(db.raw().prepare("PRAGMA synchronous").get()!)[0], 2);
    assert.equal(db.getSession("sess-1")!.historyPruned?.eventCount, 3);
  } finally {
    db?.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a runner heartbeat's last_seen commits without a WAL flush (#3874)", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-heartbeat-durability-"));
  let db: ControlPlaneDb | undefined;
  try {
    db = ControlPlaneDb.open(join(root, "control-plane.db"));
    db.registerRunner(meta(), 1);
    const levels = recordCommitSynchronousLevels(db);
    db.touch("runner-1", 2);
    db.touch("runner-1", 3);
    // The next heartbeat rewrites last_seen and liveness also reads in-memory frame activity, so a
    // heartbeat an OS crash rolls back loses nothing.
    assert.deepEqual(levels, [1, 1]);
    assert.equal(Object.values(db.raw().prepare("PRAGMA synchronous").get()!)[0], 2,
      "the connection returns to FULL after each heartbeat");
    assert.equal(db.getRunner("runner-1")?.lastSeen, 3);
  } finally {
    db?.close();
    rmSync(root, { recursive: true, force: true });
  }

  const memory = withRunner();
  try {
    const levels = recordCommitSynchronousLevels(memory);
    memory.touch("runner-1", 2);
    assert.deepEqual(levels, [2], "NORMAL is only corruption-safe under WAL, so any other journal keeps FULL");
  } finally {
    memory.close();
  }
});

test("startup indexes prompt-image references from previously committed user messages", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-steering-image-backfill-"));
  const path = join(root, "control-plane.db");
  let db: ControlPlaneDb | undefined;
  try {
    db = ControlPlaneDb.open(path);
    db.registerRunner(meta(), 1);
    db.createSession(newSession());
    const artifact = createSteeringPromptImage(db, "sess-1", "backfilled-prompt-image");
    db.raw().prepare(
      `INSERT INTO session_events (session_id,seq,ts,kind,payload) VALUES (?,?,?,?,?)`,
    ).run("sess-1", 1, 2, "user_message", JSON.stringify({
      kind: "user_message", text: "legacy accepted image", images: [{
        artifactId: artifact.artifactId,
        mimeType: artifact.mimeType,
        sizeBytes: artifact.sizeBytes,
        sha256: artifact.sha256,
      }],
    }));
    db.raw().prepare("UPDATE session_prompt_image_reference_state SET backfilled=0 WHERE id=1").run();
    db.close();
    db = ControlPlaneDb.open(path);
    assert.equal(Number((db.raw().prepare(
      "SELECT COUNT(*) AS count FROM session_event_artifacts WHERE artifact_id=?",
    ).get(artifact.artifactId) as unknown as { count: number }).count), 1);
  } finally {
    db?.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a pre-v166 workflow decision table gains the child-facing message column on open", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-workflow-child-message-migration-"));
  const path = join(root, "control-plane.db");
  let db: ControlPlaneDb | undefined;
  try {
    ControlPlaneDb.open(path).close();
    const legacy = new DatabaseSync(path);
    legacy.exec("ALTER TABLE workflow_decisions DROP COLUMN child_message");
    legacy.close();

    db = ControlPlaneDb.open(path);
    const columns = (db.raw().prepare("SELECT name FROM pragma_table_info('workflow_decisions')").all() as unknown as
      Array<{ name: string }>).map((column) => column.name);
    assert.ok(columns.includes("child_message"));
  } finally {
    db?.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("legacy global event-artifact identity migrates to reusable event-scoped references", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-event-artifact-key-migration-"));
  const path = join(root, "control-plane.db");
  let db: ControlPlaneDb | undefined;
  try {
    db = ControlPlaneDb.open(path);
    db.registerRunner(meta(), 1);
    db.createSession(newSession());
    const artifact = createSteeringPromptImage(db, "sess-1", "legacy-shared-prompt-image");
    const reference = {
      artifactId: artifact.artifactId, mimeType: artifact.mimeType,
      sizeBytes: artifact.sizeBytes, sha256: artifact.sha256,
    };
    db.appendEvent("sess-1", { kind: "user_message", text: "first", images: [reference] }, 1);
    db.close();
    db = undefined;

    const legacy = new DatabaseSync(path);
    legacy.exec(
      `PRAGMA foreign_keys=OFF;
       ALTER TABLE session_event_artifacts RENAME TO session_event_artifacts_current;
       CREATE TABLE session_event_artifacts (
         event_id INTEGER NOT NULL,
         artifact_id TEXT NOT NULL PRIMARY KEY,
         FOREIGN KEY (event_id) REFERENCES session_events(id) ON DELETE CASCADE,
         FOREIGN KEY (artifact_id) REFERENCES artifacts(id) ON DELETE CASCADE
       );
       INSERT INTO session_event_artifacts SELECT event_id,artifact_id FROM session_event_artifacts_current;
       DROP TABLE session_event_artifacts_current;`,
    );
    legacy.close();

    db = ControlPlaneDb.open(path);
    const primaryKey = db.raw().prepare(
      "SELECT name,pk FROM pragma_table_info('session_event_artifacts') WHERE name IN ('event_id','artifact_id') ORDER BY pk",
    ).all() as unknown as Array<{ name: string; pk: number }>;
    assert.deepEqual(primaryKey.map((column) => ({ ...column })), [
      { name: "event_id", pk: 1 },
      { name: "artifact_id", pk: 2 },
    ]);
    db.appendEvent("sess-1", { kind: "user_message", text: "second", images: [reference] }, 2);
    assert.equal(Number((db.raw().prepare(
      "SELECT COUNT(*) AS count FROM session_event_artifacts WHERE artifact_id=?",
    ).get(artifact.artifactId) as unknown as { count: number }).count), 2);
  } finally {
    db?.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("legacy question policy attributions gain the occurrence key of the question they answered (#2529)", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-question-policy-occurrence-migration-"));
  const path = join(root, "control-plane.db");
  let db: ControlPlaneDb | undefined;
  try {
    db = ControlPlaneDb.open(path);
    db.registerRunner(meta(), 1);
    db.createSession(newSession());
    const questions = [{ id: "q", header: "Review", question: "Continue?", options: [{ label: "Proceed" }] }];
    const digest = createHash("sha256").update(JSON.stringify(questions)).digest("hex");
    db.appendEvent("sess-1", { kind: "question_request", requestId: "ask", occurrenceId: "request_answered", questions },
      100, { runnerSeq: 1 });
    db.appendEvent("sess-1", { kind: "question_request", requestId: "ask", occurrenceId: "request_changed",
      questions: [{ ...questions[0]!, question: "Deploy?" }] }, 200, { runnerSeq: 2 });
    db.close();
    db = undefined;

    const attribution = (seq: number) => JSON.stringify({ kind: "question_policy_answered", requestId: "ask",
      questionEventSeq: seq, policies: [{ policyId: "routine", name: "Routine Review" }] });
    const legacy = new DatabaseSync(path);
    legacy.exec(
      `DROP INDEX idx_question_policy_answers_occurrence;
       DROP INDEX idx_question_policy_answers_runner_seq;
       DROP TABLE question_policy_answers;
       CREATE TABLE question_policy_answers (
         session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
         request_id TEXT NOT NULL,
         question_digest TEXT NOT NULL,
         runner_seq INTEGER NOT NULL,
         history_epoch INTEGER NOT NULL,
         payload TEXT NOT NULL,
         created_at INTEGER NOT NULL,
         PRIMARY KEY(session_id, runner_seq, history_epoch)
       );`,
    );
    const insert = legacy.prepare(`INSERT INTO question_policy_answers
      (session_id, request_id, question_digest, runner_seq, history_epoch, payload, created_at) VALUES ('sess-1', 'ask', ?, ?, -1, ?, ?)`);
    insert.run(digest, 1, attribution(1), 100); // recorded before the epoch was known
    insert.run(digest, 2, attribution(2), 200); // the cached question at that position differs
    insert.run(digest, 3, attribution(3), 300); // the cache no longer holds the question
    legacy.close();

    db = ControlPlaneDb.open(path);
    const keyed = db.raw().prepare(
      "SELECT runner_seq, occurrence_id FROM question_policy_answers ORDER BY runner_seq",
    ).all() as unknown as Array<{ runner_seq: number; occurrence_id: string | null }>;
    assert.deepEqual(keyed.map((row) => ({ ...row })), [
      { runner_seq: 1, occurrence_id: "request_answered" },
      { runner_seq: 2, occurrence_id: null },
      { runner_seq: 3, occurrence_id: null },
    ]);
    db.close();
    db = ControlPlaneDb.open(path); // the rebuilt table is not migrated again
    db.reconcileRunnerHistory("sess-1", 4, 2);
    const [answered, changed] = db.listEvents("sess-1");
    assert.equal(db.questionPolicyAnswer(answered!)?.payload.policies[0]?.name, "Routine Review",
      "the migrated row restores after the epoch is adopted");
    assert.equal(db.questionPolicyAnswer(changed!), null);
  } finally {
    db?.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("steering projection prioritizes every bounded recovery obligation over newer receipts", () => {
  const db = withRunner();
  db.createSession(newSession());
  for (let index = 0; index < 50; index++) {
    db.createSteeringAttempt({
      requestId: `unresolved-${index}`, sessionId: "sess-1", submissionId: `unresolved-${index}`,
      turnId: "turn-1", source: "direct", requestSha256: index.toString(16).padStart(64, "0"),
      text: `recover ${index}`, now: index,
    });
    db.markSteeringAttemptUncertain(`unresolved-${index}`, 100 + index);
  }
  for (let index = 0; index < 20; index++) {
    const requestId = `terminal-${index}`;
    db.createSteeringAttempt({
      requestId, sessionId: "sess-1", submissionId: requestId, turnId: "turn-1", source: "direct",
      requestSha256: (100 + index).toString(16).padStart(64, "0"), text: `done ${index}`, now: 1_000 + index,
    });
    db.recordSteeringResult("runner-1", {
      type: "steer_session_result", requestId, sessionId: "sess-1", submissionId: requestId,
      turnId: "turn-1", disposition: "accepted", reason: "accepted",
    }, 2_000 + index);
  }
  const projected = db.getSession("sess-1")!.steeringAttempts!;
  assert.equal(projected.length, 50);
  assert.equal(projected.every((attempt) => attempt.state === "uncertain"), true);
  assert.equal(new Set(projected.map((attempt) => attempt.submissionId)).size, 50);
  assert.equal(projected.some((attempt) => attempt.submissionId === "unresolved-0"), true,
    "the oldest unresolved recovery remains visible behind newer terminal receipts");
  assert.equal(db.steeringRecoveryAdmissionCount("sess-1"), 50);
});

test("malformed queue snapshots fail closed without freezing a later valid overlay", () => {
  const db = withRunner();
  db.createSession(newSession());
  assert.equal(db.recordSteeringQueueSnapshot("sess-1", ["ordinary-queued"], 1), true);
  assert.equal(db.recordSteeringQueueSnapshot("sess-1", ["duplicate", "duplicate"], 2), false);
  assert.equal(db.recordSteeringQueueSnapshot(
    "sess-1", Array.from({ length: 101 }, (_, index) => `overflow-${index}`), 3,
  ), false);
  let snapshot = db.raw().prepare(
    "SELECT revision,prompt_ids_json FROM session_steering_queue_snapshots WHERE session_id='sess-1'",
  ).get() as unknown as { revision: number; prompt_ids_json: string };
  assert.equal(snapshot.revision, 1);
  assert.deepEqual(JSON.parse(snapshot.prompt_ids_json), ["ordinary-queued"]);
  assert.equal(db.recordSteeringQueueSnapshot("sess-1", ["later-valid"], 4), true);
  snapshot = db.raw().prepare(
    "SELECT revision,prompt_ids_json FROM session_steering_queue_snapshots WHERE session_id='sess-1'",
  ).get() as unknown as { revision: number; prompt_ids_json: string };
  assert.equal(snapshot.revision, 2);
  assert.deepEqual(JSON.parse(snapshot.prompt_ids_json), ["later-valid"]);
});

test("steering resolution results validate and correlate before resolving recovery", () => {
  const db = withRunner();
  db.createSession(newSession());
  db.createSteeringAttempt({
    requestId: "steer-resolution-db", sessionId: "sess-1", submissionId: "submission-resolution-db",
    turnId: "turn-1", source: "direct", requestSha256: "7".repeat(64), text: "recover", now: 1,
  });
  db.markSteeringAttemptUncertain("steer-resolution-db", 2);
  const staged = db.stageSteeringResolution(
    "sess-1", "submission-resolution-db", "dismiss", "resolve-db", 3,
  );
  assert.equal(staged.kind, "staged");
  assert.equal(db.recordSteeringResolutionResult("runner-1", {
    type: "resolve_steering_attempt_result", requestId: "resolve-db", sessionId: "sess-1",
    submissionId: "submission-resolution-db", action: "dismiss", applied: true,
    queuedPromptId: "illegal-for-dismiss",
  }, 4), null);
  assert.equal(db.recordSteeringResolutionResult("wrong-runner", {
    type: "resolve_steering_attempt_result", requestId: "resolve-db", sessionId: "sess-1",
    submissionId: "submission-resolution-db", action: "dismiss", applied: true,
  }, 5), null);
  assert.equal(db.steeringRecoveryAdmissionCount("sess-1"), 1);
  const resolved = db.recordSteeringResolutionResult("runner-1", {
    type: "resolve_steering_attempt_result", requestId: "resolve-db", sessionId: "sess-1",
    submissionId: "submission-resolution-db", action: "dismiss", applied: true,
  }, 6);
  assert.deepEqual(resolved?.resolution, { action: "dismiss", state: "applied" });
  assert.equal(db.steeringRecoveryAdmissionCount("sess-1"), 0);
});

test("Queue Again receipts retire only from exact canonical queue identity and dismiss locally", () => {
  const db = withRunner();
  db.createSession(newSession());
  db.createSteeringAttempt({
    requestId: "steer-queue-again-db", sessionId: "sess-1", submissionId: "submission-queue-again-db",
    turnId: "turn-1", source: "direct", requestSha256: "6".repeat(64), text: "recover", now: 1,
  });
  db.markSteeringAttemptUncertain("steer-queue-again-db", 2);
  assert.equal(db.stageSteeringResolution(
    "sess-1", "submission-queue-again-db", "queue_again", "resolve-queue-again-db", 3,
  ).kind, "staged");
  assert.deepEqual(db.recordSteeringResolutionResult("runner-1", {
    type: "resolve_steering_attempt_result", requestId: "resolve-queue-again-db", sessionId: "sess-1",
    submissionId: "submission-queue-again-db", action: "queue_again", applied: true,
    queuedPromptId: "queue-exact",
  }, 4)?.resolution, { action: "queue_again", state: "applied", queuedPromptId: "queue-exact" });

  const lateOriginalResult = db.recordSteeringResult("runner-1", {
    type: "steer_session_result", requestId: "steer-queue-again-db", sessionId: "sess-1",
    submissionId: "submission-queue-again-db", turnId: "turn-1",
    disposition: "converted_to_queue", reason: "stale_turn", queuedPromptId: "queue-original-late",
  }, 4);
  assert.equal(lateOriginalResult?.queuedPromptId, "queue-original-late");
  assert.deepEqual(lateOriginalResult?.resolution, {
    action: "queue_again", state: "applied", queuedPromptId: "queue-exact",
  }, "a late original receipt cannot overwrite the Queue Again delivery identity");

  assert.equal(db.recordSteeringQueueSnapshot("sess-1", [], 5), true);
  assert.equal(db.listSteeringAttempts("sess-1").length, 1,
    "queue disappearance can mean cancellation and cannot retire the receipt");
  assert.equal(db.retireQueuedAgainSteeringReceiptFromUserMessage("sess-1", "queue-other", 6), false);
  assert.equal(db.listSteeringAttempts("sess-1").length, 1);
  assert.equal(db.retireQueuedAgainSteeringReceiptFromUserMessage("sess-1", "queue-exact", 7), true);
  assert.deepEqual(db.listSteeringAttempts("sess-1"), []);
  assert.equal(db.retireQueuedAgainSteeringReceiptFromUserMessage("sess-1", "queue-exact", 8), false,
    "retirement is idempotent");

  const durable = db.findSteeringAttemptBySubmission("sess-1", "submission-queue-again-db")?.attempt;
  assert.deepEqual(durable?.resolution, {
    action: "queue_again", state: "applied",
  }, "retirement hides the receipt and discards its no-longer-needed queue identity");
});

test("manual Queue Again receipt dismissal is durable without staging a runner command", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-queue-again-dismiss-"));
  const path = join(root, "control-plane.db");
  let db: ControlPlaneDb | undefined;
  try {
    db = ControlPlaneDb.open(path);
    db.registerRunner(meta(), 1);
    db.createSession(newSession());
    db.createSteeringAttempt({
      requestId: "steer-dismiss-queue-again", sessionId: "sess-1",
      submissionId: "submission-dismiss-queue-again", turnId: "turn-1", source: "direct",
      requestSha256: "5".repeat(64), text: "recover", now: 2,
    });
    db.markSteeringAttemptUncertain("steer-dismiss-queue-again", 3);
    db.stageSteeringResolution(
      "sess-1", "submission-dismiss-queue-again", "queue_again", "resolve-dismiss-queue-again", 4,
    );
    db.recordSteeringResolutionResult("runner-1", {
      type: "resolve_steering_attempt_result", requestId: "resolve-dismiss-queue-again",
      sessionId: "sess-1", submissionId: "submission-dismiss-queue-again", action: "queue_again",
      applied: true, queuedPromptId: "queue-still-live",
    }, 5);

    const dismissed = db.stageSteeringResolution(
      "sess-1", "submission-dismiss-queue-again", "dismiss", "acknowledge-only", 6,
    );
    assert.equal(dismissed.kind, "staged");
    assert.deepEqual(dismissed.attempt?.resolution, { action: "queue_again", state: "applied" });
    assert.deepEqual(db.pendingSteeringResolutionMessages("runner-1"), []);
    assert.deepEqual(db.listSteeringAttempts("sess-1"), []);
    db.close();

    db = ControlPlaneDb.open(path);
    assert.deepEqual(db.listSteeringAttempts("sess-1"), [], "dismissal survives a database restart");
    assert.deepEqual(db.findSteeringAttemptBySubmission(
      "sess-1", "submission-dismiss-queue-again",
    )?.attempt.resolution, { action: "queue_again", state: "applied" });
  } finally {
    db?.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("legacy Queue Again receipt identities migrate safely, including malformed receipt JSON", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-queue-again-migration-"));
  const path = join(root, "control-plane.db");
  let db: ControlPlaneDb | undefined;
  try {
    db = ControlPlaneDb.open(path);
    db.registerRunner(meta(), 1);
    db.createSession(newSession());
    for (const [suffix, now] of [["valid", 2], ["malformed", 10]] as const) {
      db.createSteeringAttempt({
        requestId: `steer-migration-${suffix}`, sessionId: "sess-1",
        submissionId: `submission-migration-${suffix}`, turnId: `turn-${suffix}`,
        source: "direct", requestSha256: (suffix === "valid" ? "1" : "0").repeat(64),
        text: "recover", now,
      });
      db.markSteeringAttemptUncertain(`steer-migration-${suffix}`, now + 1);
      db.stageSteeringResolution(
        "sess-1", `submission-migration-${suffix}`, "queue_again", `resolve-migration-${suffix}`, now + 2,
      );
    }
    db.recordSteeringResolutionResult("runner-1", {
      type: "resolve_steering_attempt_result", requestId: "resolve-migration-valid",
      sessionId: "sess-1", submissionId: "submission-migration-valid",
      action: "queue_again", applied: true, queuedPromptId: "queue-migrated",
    }, 5);
    db.raw().prepare(
      `UPDATE session_steering_attempts
       SET resolution_receipt_json='not json',resolved_at=13
       WHERE request_id='steer-migration-malformed'`,
    ).run();
    db.close();
    db = undefined;

    const legacy = new DatabaseSync(path);
    legacy.exec("ALTER TABLE session_steering_attempts DROP COLUMN resolution_queued_prompt_id");
    legacy.close();

    assert.doesNotThrow(() => { db = ControlPlaneDb.open(path); },
      "malformed legacy JSON must not make database startup fail");
    assert.equal(db!.findSteeringAttemptBySubmission(
      "sess-1", "submission-migration-valid",
    )?.attempt.resolution?.queuedPromptId, "queue-migrated");
    assert.equal(db!.retireQueuedAgainSteeringReceiptFromUserMessage(
      "sess-1", "queue-migrated", 20,
    ), true, "the backfilled identity remains eligible for exact retirement");
    assert.deepEqual(db!.findSteeringAttemptBySubmission(
      "sess-1", "submission-migration-malformed",
    )?.attempt.resolution, { action: "queue_again", state: "applied" });
  } finally {
    db?.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("rejected steering receipts can be durably acknowledged without a runner round trip", () => {
  const db = withRunner();
  db.createSession(newSession());
  db.createSteeringAttempt({
    requestId: "steer-rejected-db", sessionId: "sess-1", submissionId: "submission-rejected-db",
    turnId: "turn-1", source: "direct", requestSha256: "8".repeat(64), text: "rejected", now: 1,
  });
  db.markSteeringAttemptNotSent("steer-rejected-db", 2);

  const dismissed = db.stageSteeringResolution(
    "sess-1", "submission-rejected-db", "dismiss", "resolve-rejected-db", 3,
  );
  assert.equal(dismissed.kind, "staged");
  assert.deepEqual(dismissed.attempt?.resolution, { action: "dismiss", state: "applied" });
  assert.deepEqual(db.findSteeringAttemptBySubmission("sess-1", "submission-rejected-db")?.attempt.resolution, {
    action: "dismiss", state: "applied",
  });
  assert.deepEqual(db.pendingSteeringResolutionMessages("runner-1"), []);

  const replayed = db.stageSteeringResolution(
    "sess-1", "submission-rejected-db", "dismiss", "different-request-id", 4,
  );
  assert.equal(replayed.kind, "existing");
  assert.equal(replayed.requestId, "resolve-rejected-db");
});

test("compacted rejected steering receipts remain dismissible without restoring retained payloads", () => {
  const db = withRunner();
  db.createSession(newSession());
  db.createSteeringAttempt({
    requestId: "steer-compacted-rejected-db", sessionId: "sess-1",
    submissionId: "submission-compacted-rejected-db", turnId: "turn-1", source: "direct",
    requestSha256: "9".repeat(64), text: "remove after retention",
    images: [{ artifactId: "removed-image", mimeType: "image/png", sizeBytes: 1, sha256: "a".repeat(64) }],
    config: { model: "retained-model", effort: "high" }, now: 1,
  });
  assert.equal(db.recordSteeringResult("runner-1", {
    type: "steer_session_result", requestId: "steer-compacted-rejected-db", sessionId: "sess-1",
    submissionId: "submission-compacted-rejected-db", turnId: "turn-1", disposition: "rejected",
    reason: "provider_rejected",
  }, 2)?.state, "rejected");

  const retention = 30 * 24 * 60 * 60_000;
  assert.equal(db.compactSteeringAttempts(retention + 2), 1);
  const beforeDismissal = db.raw().prepare(
    `SELECT text_snapshot,images_json,config_json,receipt_json,resolution_receipt_json,compacted_at
     FROM session_steering_attempts WHERE request_id=?`,
  ).get("steer-compacted-rejected-db") as unknown as Record<string, unknown>;
  assert.equal(beforeDismissal.compacted_at, retention + 2);
  for (const field of ["text_snapshot", "images_json", "config_json", "receipt_json", "resolution_receipt_json"]) {
    assert.equal(beforeDismissal[field], null, `${field} stays removed after compaction`);
  }

  const dismissed = db.stageSteeringResolution(
    "sess-1", "submission-compacted-rejected-db", "dismiss", "resolve-compacted-rejected-db", retention + 3,
  );
  assert.equal(dismissed.kind, "staged");
  assert.deepEqual(dismissed.attempt?.resolution, { action: "dismiss", state: "applied" });
  assert.deepEqual(db.pendingSteeringResolutionMessages("runner-1"), []);

  const afterDismissal = db.raw().prepare(
    `SELECT text_snapshot,images_json,config_json,receipt_json,resolution_receipt_json,
            resolution_action,resolution_request_id,resolved_at
     FROM session_steering_attempts WHERE request_id=?`,
  ).get("steer-compacted-rejected-db") as unknown as Record<string, unknown>;
  for (const field of ["text_snapshot", "images_json", "config_json", "receipt_json", "resolution_receipt_json"]) {
    assert.equal(afterDismissal[field], null, `${field} is not rehydrated by dismissal`);
  }
  assert.equal(afterDismissal.resolution_action, "dismiss");
  assert.equal(afterDismissal.resolution_request_id, "resolve-compacted-rejected-db");
  assert.equal(afterDismissal.resolved_at, retention + 3);

  const replayed = db.stageSteeringResolution(
    "sess-1", "submission-compacted-rejected-db", "dismiss", "different-request-id", retention + 4,
  );
  assert.equal(replayed.kind, "existing");
  assert.equal(replayed.requestId, "resolve-compacted-rejected-db");
  assert.equal(db.stageSteeringResolution(
    "sess-1", "submission-compacted-rejected-db", "queue_again", "conflicting-request-id", retention + 5,
  ).kind, "conflict");
});

test("pending steering resolution commands survive a control-plane database restart", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-steering-resolution-restart-"));
  const path = join(root, "control-plane.db");
  let db: ControlPlaneDb | undefined;
  try {
    db = ControlPlaneDb.open(path);
    db.registerRunner(meta(), 1);
    db.createSession(newSession());
    db.createSteeringAttempt({
      requestId: "steer-restart", sessionId: "sess-1", submissionId: "submission-restart",
      turnId: "turn-1", source: "direct", requestSha256: "e".repeat(64), text: "recover", now: 2,
    });
    db.markSteeringAttemptUncertain("steer-restart", 3);
    const staged = db.stageSteeringResolution(
      "sess-1", "submission-restart", "dismiss", "resolve-restart", 4,
    );
    assert.equal(staged.kind, "staged");
    db.close();

    db = ControlPlaneDb.open(path);
    assert.deepEqual(db.pendingSteeringResolutionMessages("runner-1"), [{
      type: "resolve_steering_attempt",
      requestId: "resolve-restart",
      sessionId: "sess-1",
      submissionId: "submission-restart",
      action: "dismiss",
    }]);
    assert.equal(db.steeringRecoveryAdmissionCount("sess-1"), 1);
  } finally {
    db?.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("converted steering retains owned images while queued and releases them after authoritative absence", () => {
  const db = withRunner();
  db.createSession(newSession());
  const artifact = createSteeringPromptImage(db, "sess-1", "converted-owned-image");
  assert.equal(db.recordSteeringQueueSnapshot("sess-1", [], 1), true);
  db.createSteeringAttempt({
    requestId: "steer-converted", sessionId: "sess-1", submissionId: "submission-converted",
    turnId: "turn-1", source: "direct", requestSha256: "8".repeat(64), text: "queue me",
    images: [artifact], ownedArtifactIds: [artifact.artifactId], now: 2,
  });
  assert.equal(db.recordSteeringQueueSnapshot("sess-1", ["queued-converted"], 3), true,
    "the authoritative queue frame may arrive before its steering receipt");
  assert.equal(db.recordSteeringResult("runner-1", {
    type: "steer_session_result", requestId: "steer-converted", sessionId: "sess-1",
    submissionId: "submission-converted", turnId: "turn-1", disposition: "converted_to_queue",
    reason: "stale_turn", queuedPromptId: "queued-converted",
  }, 4)?.state, "converted_to_queue");
  db.raw().prepare("UPDATE session_steering_attempts SET terminal_at=0 WHERE request_id='steer-converted'").run();
  const retention = 30 * 24 * 60 * 60_000;
  assert.equal(db.compactSteeringAttempts(retention), 0,
    "a converted image remains owned even after retention while its queue id is present");
  assert.ok(db.raw().prepare("SELECT id FROM artifacts WHERE id=?").get(artifact.artifactId));

  assert.equal(db.recordSteeringQueueSnapshot("sess-1", [], retention + 1), true);
  assert.equal(db.compactSteeringAttempts(retention + 1), 1,
    "queue drain or cancellation authoritatively releases the converted attachment");
  assert.equal(db.raw().prepare("SELECT id FROM artifacts WHERE id=?").get(artifact.artifactId), undefined);
});

test("hydrated history can reuse one prompt image across multiple committed events", () => {
  const db = withRunner();
  db.createSession(newSession({ id: "hydrated-image-session" }));
  db.createSession(newSession({ id: "hydrated-image-outsider" }));
  const artifact = createScreenshotArtifact(
    db, { sessionId: "hydrated-image-session" }, "hydrated-shared-image", { contract: "workflow-screenshot" },
  );
  const outsiderArtifact = createScreenshotArtifact(
    db, { sessionId: "hydrated-image-outsider" }, "hydrated-outsider-image", { contract: "workflow-screenshot" },
  );
  const reference = {
    artifactId: artifact.artifactId,
    mimeType: artifact.mimeType,
    sizeBytes: artifact.sizeBytes,
    sha256: artifact.sha256,
  };
  const outsiderReference = {
    artifactId: outsiderArtifact.artifactId,
    mimeType: outsiderArtifact.mimeType,
    sizeBytes: outsiderArtifact.sizeBytes,
    sha256: outsiderArtifact.sha256,
  };
  db.reconcileRunnerHistory("hydrated-image-session", 11, 5);
  const applied = db.appendHydratedPage(
    "hydrated-image-session",
    { afterSeq: 0, historyEpoch: 11, eventEpoch: 0 },
    [
      { seq: 1, ts: 1, payload: { kind: "user_message", text: "first use", images: [reference] } },
      { seq: 2, ts: 2, payload: {
        kind: "user_message", text: "tampered", images: [{ ...reference, sha256: "0".repeat(64) }],
      } },
      { seq: 3, ts: 3, payload: {
        kind: "user_message", text: "malformed", images: [{ mimeType: "image/jpeg", data: "not-base64" }],
      } },
      { seq: 4, ts: 4, payload: {
        kind: "user_message", text: "cross scope", images: [outsiderReference],
      } },
      { seq: 5, ts: 5, payload: { kind: "user_message", text: "second use", images: [reference] } },
    ],
  );
  assert.equal(applied.applied, true);
  assert.equal(db.getHydratedSeq("hydrated-image-session"), 5);
  assert.equal(db.listEvents("hydrated-image-session").length, 5);
  assert.equal(Number((db.raw().prepare(
    "SELECT COUNT(*) AS count FROM session_event_artifacts WHERE artifact_id=?",
  ).get(artifact.artifactId) as unknown as { count: number }).count), 2);
  assert.equal(Number((db.raw().prepare(
    "SELECT COUNT(*) AS count FROM session_event_artifacts WHERE artifact_id=?",
  ).get(outsiderArtifact.artifactId) as unknown as { count: number }).count), 0);
});

test("user-message image linking matches exact session and fork screenshot ownership", () => {
  const db = withRunner();
  db.createSession(newSession({ id: "image-owner" }));
  db.createSession(newSession({ id: "image-child" }));
  db.createSession(newSession({ id: "image-unrelated" }));
  db.recordSessionFork("image-child", "image-owner", 1, 1);
  const artifact = createScreenshotArtifact(
    db, { sessionId: "image-owner" }, "workflow-session-screenshot", { contract: "workflow-screenshot" },
  );
  const reference = {
    artifactId: artifact.artifactId, mimeType: artifact.mimeType,
    sizeBytes: artifact.sizeBytes, sha256: artifact.sha256,
  };
  assert.doesNotThrow(() => db.appendEvent(
    "image-owner", { kind: "user_message", text: "exact", images: [reference] }, 1,
  ));
  assert.doesNotThrow(() => db.appendEvent(
    "image-child", { kind: "user_message", text: "inherited", images: [reference] }, 2,
  ));
  assert.doesNotThrow(() => db.appendEvent(
    "image-unrelated", { kind: "user_message", text: "cross scope", images: [reference] }, 3,
  ));
  assert.doesNotThrow(() => db.appendEvent(
    "image-owner", {
      kind: "user_message", text: "tampered", images: [{ ...reference, sha256: "0".repeat(64) }],
    }, 4,
  ));
  assert.equal(db.listEvents("image-unrelated").length, 1);
  assert.equal(db.listEvents("image-owner").length, 2);
  assert.equal(Number((db.raw().prepare(
    "SELECT COUNT(*) AS count FROM session_event_artifacts WHERE artifact_id=?",
  ).get(artifact.artifactId) as unknown as { count: number }).count), 2,
  "only the exact-session and recorded-fork events receive artifact reachability");
});

test("steering compaction rolls back artifact release and retries after a failed delete", () => {
  const db = withRunner();
  db.createSession(newSession());
  const artifact = createSteeringPromptImage(db, "sess-1", "crash-safe-owned-image");
  db.createSteeringAttempt({
    requestId: "steer-delete-failure", sessionId: "sess-1", submissionId: "submission-delete-failure",
    turnId: "turn-1", source: "direct", requestSha256: "9".repeat(64), text: "reject me",
    images: [artifact], ownedArtifactIds: [artifact.artifactId], now: 1,
  });
  db.recordSteeringResult("runner-1", {
    type: "steer_session_result", requestId: "steer-delete-failure", sessionId: "sess-1",
    submissionId: "submission-delete-failure", turnId: "turn-1", disposition: "rejected",
    reason: "provider_rejected",
  }, 2);
  db.raw().prepare("UPDATE session_steering_attempts SET terminal_at=0 WHERE request_id='steer-delete-failure'").run();
  db.raw().exec(
    `CREATE TRIGGER fail_owned_image_delete BEFORE DELETE ON artifacts
     WHEN OLD.id='crash-safe-owned-image' BEGIN SELECT RAISE(ABORT, 'simulated delete failure'); END;`,
  );
  const retention = 30 * 24 * 60 * 60_000;
  assert.throws(() => db.compactSteeringAttempts(retention), /simulated delete failure/);
  const retained = db.raw().prepare(
    `SELECT attempt.compacted_at, COUNT(owned.artifact_id) AS owners
       FROM session_steering_attempts attempt
       LEFT JOIN session_steering_attempt_artifacts owned ON owned.request_id=attempt.request_id
      WHERE attempt.request_id='steer-delete-failure' GROUP BY attempt.request_id`,
  ).get() as unknown as { compacted_at: number | null; owners: number };
  assert.equal(retained.compacted_at, null);
  assert.equal(Number(retained.owners), 1);
  assert.ok(db.raw().prepare("SELECT id FROM artifacts WHERE id=?").get(artifact.artifactId));

  db.raw().exec("DROP TRIGGER fail_owned_image_delete");
  assert.equal(db.compactSteeringAttempts(retention), 1);
  assert.equal(db.raw().prepare("SELECT id FROM artifacts WHERE id=?").get(artifact.artifactId), undefined);
});

test("legacy session tombstones migrate to the durable pruning policy", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-session-tombstone-migration-"));
  const path = join(root, "control-plane.db");
  try {
    const legacy = new DatabaseSync(path);
    legacy.exec(
      `CREATE TABLE session_tombstones (
         session_id TEXT PRIMARY KEY,
         runner_id TEXT NOT NULL,
         created_at INTEGER NOT NULL
       )`,
    );
    legacy.prepare(
      "INSERT INTO session_tombstones (session_id, runner_id, created_at) VALUES (?, ?, ?)",
    ).run("ordinary-delete", "runner-1", 100);
    legacy.close();

    const migrated = ControlPlaneDb.open(path);
    assert.deepEqual(migrated.prunableTombstoneIds("runner-1"), ["ordinary-delete"]);
    migrated.addTombstone("late-fork", "runner-1", 200, "retain");
    migrated.addTombstone("late-fork", "runner-1", 300);
    assert.deepEqual(
      migrated.tombstoneIds("runner-1").sort(),
      ["late-fork", "ordinary-delete"],
    );
    assert.deepEqual(
      migrated.prunableTombstoneIds("runner-1"),
      ["ordinary-delete"],
      "a retained cleanup tombstone cannot be downgraded by a later ordinary insert",
    );
    migrated.close();

    const reopened = ControlPlaneDb.open(path);
    assert.equal(reopened.isTombstoned("late-fork"), true);
    assert.deepEqual(reopened.prunableTombstoneIds("runner-1"), ["ordinary-delete"]);
    reopened.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("session stop intents survive control-plane restart and cascade with their session", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-session-stop-intent-"));
  const path = join(root, "control-plane.db");
  try {
    const initial = ControlPlaneDb.open(path);
    initial.registerRunner(meta(), 500);
    initial.createSession(newSession());
    initial.addSessionStopIntent("sess-1", "runner-1", 1_100);
    assert.equal(initial.sessionArchiveStatus("sess-1"), undefined);
    initial.setSessionStopRestartLaunchId("sess-1", "launch-proof-1");
    initial.addSessionStopIntent("sess-1", "runner-1", 1_200, true);
    assert.equal(initial.listSessions()[0]?.archiveStatus, "stop_pending");
    assert.equal(initial.sessionStopRestartLaunchId("sess-1"), null);
    initial.setSessionStopRestartLaunchId("sess-1", "launch-proof-2");
    assert.deepEqual(initial.sessionStopIntentIds("runner-1"), ["sess-1"]);
    const operation = initial.getSession("sess-1")?.archiveOperation;
    assert.ok(operation?.operationId.startsWith("stop_"));
    assert.equal(operation?.attemptCount, 1);
    assert.equal(operation?.capacityReleased, false);
    initial.close();

    const reopened = ControlPlaneDb.open(path);
    assert.equal(reopened.hasSessionStopIntent("sess-1"), true);
    assert.equal(reopened.getSession("sess-1")?.archiveStatus, "stop_pending");
    assert.deepEqual(reopened.getSession("sess-1")?.archiveOperation, operation);
    reopened.cancelSessionArchiveAfterStop("sess-1");
    assert.equal(reopened.getSession("sess-1")?.archiveStatus, undefined);
    assert.equal(reopened.sessionStopRestartLaunchId("sess-1"), "launch-proof-2");
    assert.deepEqual(reopened.sessionStopIntentIds("runner-1"), ["sess-1"]);
    reopened.deleteSession("sess-1");
    assert.equal(reopened.hasSessionStopIntent("sess-1"), false);
    reopened.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("accepted Stop completion state survives restart and explicit recovery clears it", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-session-stop-accepted-"));
  const path = join(root, "control-plane.db");
  try {
    const initial = ControlPlaneDb.open(path);
    initial.registerRunner(meta(), 500, PROTOCOL_VERSION);
    initial.createSession(newSession());
    const intent = initial.addSessionStopIntent("sess-1", "runner-1", 1_100, true);
    assert.equal(initial.recordSessionStopAcceptance(
      "sess-1",
      intent.operation.operationId,
      intent.deliveryAttemptId,
      1_200,
    ), true);
    assert.equal(initial.getSession("sess-1")?.archiveOperation?.acceptedAt, 1_200);
    assert.equal(initial.getSession("sess-1")?.archiveOperation?.capacityReleased, false);
    initial.close();

    const reopened = ControlPlaneDb.open(path);
    const accepted = reopened.sessionStopIntent("sess-1")!;
    assert.equal(accepted.operation.acceptedAt, 1_200);
    assert.equal(accepted.operation.status, "stop_pending");
    assert.equal(reopened.failSessionStopIntent(
      "sess-1",
      accepted.operation.operationId,
      accepted.deliveryAttemptId,
      "timeout",
      "Accepted Stop completion timed out.",
      1_300,
    ), true);
    const retried = reopened.retrySessionStopIntent("sess-1", 1_400)!;
    assert.equal(retried.operation.operationId, accepted.operation.operationId);
    assert.equal(retried.operation.acceptedAt, undefined);
    assert.equal(retried.operation.requestedAt, 1_400);
    assert.equal(retried.operation.attemptCount, 1);
    assert.notEqual(retried.deliveryAttemptId, accepted.deliveryAttemptId);
    reopened.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Stop Failed metadata and idempotent recovery survive control-plane restart", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-session-stop-failure-"));
  const path = join(root, "control-plane.db");
  try {
    const initial = ControlPlaneDb.open(path);
    initial.registerRunner(meta(), 500, PROTOCOL_VERSION);
    initial.createSession(newSession());
    const intent = initial.addSessionStopIntent("sess-1", "runner-1", 1_100, true);
    assert.match(intent.deliveryAttemptId, /^stop_delivery_/u);
    assert.equal(initial.failSessionStopIntent(
      "sess-1",
      intent.operation.operationId,
      intent.deliveryAttemptId,
      "runner_rejected",
      "The runner rejected the Stop request.",
      1_200,
    ), true);
    assert.equal(initial.getSession("sess-1")?.archiveStatus, "stop_failed");
    initial.close();

    const reopened = ControlPlaneDb.open(path);
    const failed = reopened.getSession("sess-1")?.archiveOperation;
    assert.equal(failed?.operationId, intent.operation.operationId);
    assert.equal(failed?.failure?.code, "runner_rejected");
    assert.equal(failed?.failure?.failedAt, 1_200);
    assert.equal(reopened.sessionStopIntent("sess-1")?.deliveryAttemptId, intent.deliveryAttemptId);
    const retried = reopened.retrySessionStopIntent("sess-1", 1_300);
    assert.equal(retried?.operation.operationId, intent.operation.operationId);
    assert.notEqual(retried?.deliveryAttemptId, intent.deliveryAttemptId);
    assert.equal(retried?.operation.status, "stop_pending");
    assert.equal(retried?.operation.attemptCount, 1, "explicit recovery receives a fresh retry budget");
    assert.equal(retried?.operation.requestedAt, 1_300, "explicit recovery receives a fresh timeout window");
    const duplicate = reopened.retrySessionStopIntent("sess-1", 1_400);
    assert.equal(duplicate?.operation.attemptCount, 1);
    assert.equal(duplicate?.deliveryAttemptId, retried?.deliveryAttemptId);
    reopened.close();

    const restartedAgain = ControlPlaneDb.open(path);
    assert.equal(restartedAgain.sessionStopIntent("sess-1")?.deliveryAttemptId, retried?.deliveryAttemptId);
    restartedAgain.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("plain Stop Failed metadata and idempotent recovery survive control-plane restart", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-plain-session-stop-failure-"));
  const path = join(root, "control-plane.db");
  try {
    const initial = ControlPlaneDb.open(path);
    initial.registerRunner(meta(), 500, PROTOCOL_VERSION);
    initial.createSession(newSession());
    const intent = initial.addSessionStopIntent("sess-1", "runner-1", 1_100);
    assert.equal(initial.failSessionStopIntent(
      "sess-1",
      intent.operation.operationId,
      intent.deliveryAttemptId,
      "runner_rejected",
      "The runner rejected the Stop request.",
      1_200,
    ), true);
    const projected = initial.getSession("sess-1");
    assert.equal(projected?.stopOperation?.status, "stop_failed");
    assert.equal(projected?.archiveStatus, undefined);
    assert.equal(projected?.archiveOperation, undefined);
    initial.close();

    const reopened = ControlPlaneDb.open(path);
    const failed = reopened.getSession("sess-1")?.stopOperation;
    assert.equal(failed?.operationId, intent.operation.operationId);
    assert.equal(failed?.failure?.code, "runner_rejected");
    assert.equal(failed?.failure?.failedAt, 1_200);
    const retried = reopened.retrySessionStopIntent("sess-1", 1_300);
    assert.equal(retried?.operation.operationId, intent.operation.operationId);
    assert.equal(retried?.operation.status, "stop_pending");
    assert.equal(retried?.operation.attemptCount, 1);
    assert.equal(reopened.retrySessionStopIntent("sess-1", 1_400)?.operation.attemptCount, 1);
    reopened.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("automatic Stop recovery advances delivery metadata without hiding recoverable failure", () => {
  for (const code of ["timeout", "retry_exhausted"] as const) {
    const db = withRunner();
    db.createSession(newSession({ id: `recover-${code}` }));
    const intent = db.addSessionStopIntent(`recover-${code}`, "runner-1", 1_100, true);
    assert.equal(db.failSessionStopIntent(
      intent.sessionId,
      intent.operation.operationId,
      intent.deliveryAttemptId,
      code,
      "Automatic Stop delivery failed.",
      1_200,
    ), true);

    const recovery = db.recordSessionStopRecoveryAttempt(intent.sessionId, 1_300)!;

    assert.equal(recovery.operation.operationId, intent.operation.operationId, code);
    assert.notEqual(recovery.deliveryAttemptId, intent.deliveryAttemptId, code);
    assert.equal(recovery.operation.status, "stop_failed", code);
    assert.equal(recovery.operation.failure?.code, code, code);
    assert.equal(recovery.operation.lastAttemptAt, 1_300, code);
    assert.equal(recovery.operation.attemptCount, 2, code);
    assert.equal(recovery.operation.capacityReleased, false, code);
    assert.equal(db.getSession(intent.sessionId)?.archived, false, code);
    assert.equal(db.recordSessionStopRecoveryAttempt(intent.sessionId, 1_400), undefined, code);
    assert.equal(db.sessionStopIntent(intent.sessionId)?.operation.attemptCount, 2, code);
  }

  const rejectedDb = withRunner();
  rejectedDb.createSession(newSession({ id: "rejected" }));
  const rejected = rejectedDb.addSessionStopIntent("rejected", "runner-1", 2_100, true);
  assert.equal(rejectedDb.failSessionStopIntent(
    rejected.sessionId,
    rejected.operation.operationId,
    rejected.deliveryAttemptId,
    "runner_rejected",
    "The runner rejected Stop.",
    2_200,
  ), true);
  assert.equal(rejectedDb.recordSessionStopRecoveryAttempt(rejected.sessionId, 2_300), undefined);
  assert.equal(rejectedDb.sessionStopIntent(rejected.sessionId)?.deliveryAttemptId, rejected.deliveryAttemptId);
  assert.equal(rejectedDb.sessionStopIntent(rejected.sessionId)?.operation.attemptCount, 1);
  assert.equal(rejectedDb.sessionStopIntent(rejected.sessionId)?.operation.failure?.code, "runner_rejected");
});

function localOwner(): HumanPrincipal {
  return {
    kind: "human",
    actorId: "usr_local_owner",
    userId: "usr_local_owner",
    userName: "Local owner",
    organizationId: "org_personal",
    organizationName: "Personal",
    role: "owner",
    deviceId: null,
    localBootstrap: true,
  };
}

/* ------------------------ Control-plane identity ------------------------ */

test("control-plane instance identity is a persistent UUID across database reopen", () => {
  const temp = mkdtempSync(join(tmpdir(), "wollipog-instance-identity-"));
  const location = join(temp, "control-plane.db");
  try {
    const initial = ControlPlaneDb.open(location);
    const instanceId = initial.instanceId();
    assert.match(instanceId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
    initial.close();

    const reopened = ControlPlaneDb.open(location);
    assert.equal(reopened.instanceId(), instanceId);
    reopened.close();
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test("independent control-plane databases receive distinct instance identities", () => {
  const first = ControlPlaneDb.open(":memory:");
  const second = ControlPlaneDb.open(":memory:");
  try {
    assert.notEqual(first.instanceId(), second.instanceId());
  } finally {
    first.close();
    second.close();
  }
});

test("startup settlement waits for explicit ownership and still settles a genuine cold start", () => {
  const temp = mkdtempSync(join(tmpdir(), "wollipog-startup-settlement-"));
  const location = join(temp, "control-plane.db");
  let db: ControlPlaneDb | undefined;
  try {
    db = ControlPlaneDb.open(location);
    db.createBox({
      boxId: "box-1",
      runnerId: "runner-1",
      sshTarget: "test@host",
      sshPort: 22,
      workspaces: [],
      autoReconnect: false,
      runnerDataDir: null,
      now: 900,
    });
    db.registerRunner(meta(), 1_000);
    db.createSession(newSession());
    db.setBoxStatus("box-1", "online", 1_001);
    db.updateSessionStatus("sess-1", "running", 1_002);
    db.stageSessionPromptCommand({
      commandId: "cmd-startup-fence",
      sessionId: "sess-1",
      runnerId: "runner-1",
      payloadJson: JSON.stringify({ text: "undelivered" }),
      payloadSha256: "0".repeat(64),
      expiresAt: 100_000,
      now: 1_003,
    });
    db.close();
    db = undefined;

    db = ControlPlaneDb.open(location);
    assert.equal(db.getRunner("runner-1")?.status, "online", "opening SQLite alone does not claim the instance");
    assert.equal(db.getBox("box-1")?.status, "online");
    assert.equal(db.getSession("sess-1")?.status, "running");

    db.settleStartupState(2_000);
    assert.equal(db.getRunner("runner-1")?.status, "offline");
    assert.equal(db.getRunner("runner-1")?.connectedAt, null);
    assert.equal(db.getBox("box-1")?.status, "offline");
    assert.equal(db.getSession("sess-1")?.status, "stopped");
    assert.equal(db.getSession("sess-1")?.updatedAt, 2_000);
    const fenced = db.getSessionPromptCommand("cmd-startup-fence")!;
    assert.equal(fenced.state, "failed", "a never-sent prompt is fenced when settlement stops its session");
    assert.equal(fenced.errorCode, "COMMAND_CANCELLED");
    assert.deepEqual(db.dueSessionPromptCommands(100_000, "runner-1"), []);
  } finally {
    db?.close();
    rmSync(temp, { recursive: true, force: true });
  }
});

/* ----------------------------- Runners --------------------------------- */

test("registerRunner + getRunner round-trips driver/context/capabilities via JSON columns", () => {
  const db = ControlPlaneDb.open(":memory:");
  db.registerRunner(meta(), 500, 121);
  const view = db.getRunner("runner-1");
  assert.ok(view, "runner exists");
  assert.equal(view!.runnerId, "runner-1");
  assert.equal(view!.hostname, "host-1");
  assert.equal(view!.os, "windows");
  assert.equal(view!.version, "1.2.3");
  assert.equal(view!.status, "online");
  assert.equal(view!.connectedAt, 500);
  assert.equal(view!.lastSeen, 500);

  // workspaces ordered by id
  assert.deepEqual(
    view!.workspaces,
    [
      { id: "ws-1", name: "Repo One", path: "C:/code/one", additionalDirectoryGrants: ["C:/code/shared"], source: "configured" },
      { id: "ws-2", name: "Repo Two", path: "C:/code/two", source: "configured" },
    ],
  );

  // agents ordered by agent_id -> acp-agent then claude-agent
  assert.equal(view!.agents.length, 2);
  const acp = view!.agents.find((a) => a.id === "acp-agent")!;
  assert.deepEqual(acp.args, ["--stdio", "--foo"]);
  assert.deepEqual(acp.env, {}, "runner views never expose launch environment values");
  assert.equal(acp.driver, "acp");
  assert.equal(acp.acpTransport, "stdio");
  assert.deepEqual(acp.context, { kind: "native" });
  assert.ok(acp.capabilities, "acp capabilities round-tripped");
  assert.deepEqual(acp.capabilities!.permissionModes, ["default", "acceptEdits"]);
  assert.deepEqual(acp.capabilities!.models, [
    { id: "default", displayName: "Default", default: true },
  ]);
  assert.equal(acp.source, "registry");
  assert.equal(acp.registry?.adapterVersion, "9.1.0");
  assert.equal(acp.registry?.installPreview, "npx --yes acp-agent@9.1.0");
  assert.equal(acp.acp?.sessionResume, true);

  const claude = view!.agents.find((a) => a.id === "claude-agent")!;
  assert.equal(claude.driver, "claude-code");
  assert.deepEqual(claude.context, { kind: "wsl", distro: "Ubuntu" });
  assert.equal(claude.capabilities, undefined, "missing caps -> undefined");
  assert.deepEqual(claude.args, []);
  assert.deepEqual(claude.env, {});
  assert.equal(claude.claudeCode?.status, "ready");
  assert.equal(claude.claudeCode?.auth.billingSource, "subscription");
  assert.equal(claude.nativeTuiAccounting?.status, "unavailable");
  assert.deepEqual(claude.nativeTuiAccounting?.missingRequirements, [
    "authoritative_usage_events", "stable_event_identity", "replay_watermark", "gap_detection",
  ]);

  db.registerRunner(meta(), 600, 120);
  assert.equal(
    db.getRunner("runner-1")?.agents.find((candidate) => candidate.id === "claude-agent")?.nativeTuiAccounting,
    undefined,
    "pre-v121 runners cannot publish the diagnostic",
  );
});

test("runner runtime storage/admission diagnostics round-trip only for v32+", () => {
  const db = ControlPlaneDb.open(":memory:");
  const runtime = {
    dataDir: "C:/wollipog",
    worktreeRoot: "C:/wollipog/worktrees",
    maxConcurrentSessions: 6,
    admission: { agentLimits: { claude: 2 }, agentWeights: { claude: 2 } },
    executionIsolation: {
      mode: "bwrap" as const, network: "deny" as const,
      providerStateRetentionDays: 7, providerStateMaxBytes: 5 * 1024 ** 3,
    },
  };
  db.registerRunner(meta({ runtime }), 100, 32);
  assert.deepEqual(db.getRunner("runner-1")?.runtime, runtime);
  db.registerRunner(meta({ runtime }), 200, 31);
  assert.equal(db.getRunner("runner-1")?.runtime, undefined, "an older runner cannot advertise v32 diagnostics");
});

test("Machine Runner Capacity is durable, conflict-safe, and re-established after reconnect", () => {
  const temp = mkdtempSync(join(tmpdir(), "wollipog-runner-capacity-"));
  const location = join(temp, "control-plane.sqlite");
  let db: ControlPlaneDb | undefined;
  const dimensions = {
    activeTurns: { used: 3, limit: 24, available: 21 },
    residentProcessUnits: { used: 20, limit: 24, available: 4 },
    retainedSessions: { used: 18, limit: null, available: null },
    parkedSessions: 2,
    idleProcessPolicy: "retain" as const,
  };
  try {
    db = ControlPlaneDb.open(location);
    db.registerRunner(meta({ runtime: {
      dataDir: "C:/wollipog",
      worktreeRoot: "C:/wollipog/worktrees",
      maxConcurrentSessions: 16,
    } }), 100, PROTOCOL_VERSION);
    db.setMachineDisplayName("runner-1", "Build Machine");
    const first = db.setMachineRunnerCapacity("runner-1", 24, 0, 110);
    assert.deepEqual(first, { ok: true, configuration: { configuredUnits: 24, revision: 1 } });
    assert.deepEqual(db.setMachineRunnerCapacity("runner-1", 32, 0, 111), {
      ok: false,
      configuration: { configuredUnits: 24, revision: 1 },
    }, "a concurrent stale writer receives the current authoritative revision");
    assert.equal(db.updateRunnerCapacityStatus("runner-1", {
      configuredUnits: 24,
      revision: 1,
      authority: "control_plane",
      usedUnits: 20,
      availableUnits: 4,
      queuedSessions: 2,
      dimensions,
      blockers: [{
        kind: "agent_quota",
        description: "claude is using 4 of 4 provider slots",
        usedUnits: 4,
        limitUnits: 4,
        requiredUnits: 1,
        waitingSessions: 2,
        agentId: "claude",
      }],
    }, 120), true);
    assert.equal(db.getRunner("runner-1")?.capacity?.usedUnits, 20);
    assert.equal(db.getRunner("runner-1")?.capacity?.blockers[0]?.kind, "agent_quota");
    assert.equal(db.updateRunnerCapacityStatus("runner-1", {
      configuredUnits: 24,
      revision: 1,
      authority: "control_plane",
      usedUnits: 20,
      availableUnits: 4,
      queuedSessions: 1,
      dimensions,
      blockers: [{
        kind: "not-a-real-limit" as never,
        description: "untrusted",
        usedUnits: 1,
        limitUnits: 1,
        requiredUnits: 1,
        waitingSessions: 1,
      }],
    }, 121), false, "runner-authored diagnostics accept only the closed blocker vocabulary");

    db.setMachineDisplayName("runner-1", "");
    assert.deepEqual(db.machineRunnerCapacityConfiguration("runner-1"), { configuredUnits: 24, revision: 1 },
      "clearing an unrelated Machine name cannot erase its capacity setting");
    db.close();
    db = undefined;

    db = ControlPlaneDb.open(location);
    assert.deepEqual(db.machineRunnerCapacityConfiguration("runner-1"), { configuredUnits: 24, revision: 1 });
    db.registerRunner(meta({ runtime: {
      dataDir: "C:/wollipog",
      worktreeRoot: "C:/wollipog/worktrees",
      maxConcurrentSessions: 16,
    } }), 200, PROTOCOL_VERSION);
    assert.deepEqual(db.getRunner("runner-1")?.capacity, {
      configuredUnits: 24,
      revision: 1,
      authority: "control_plane",
    }, "re-registration keeps CP authority while waiting for a fresh live lease report");
    assert.equal(db.updateRunnerCapacityStatus("runner-1", {
      configuredUnits: 16,
      revision: 0,
      authority: "runner_local",
      usedUnits: 0,
      availableUnits: 16,
      queuedSessions: 0,
      dimensions: {
        activeTurns: { used: 0, limit: 16, available: 16 },
        residentProcessUnits: { used: 0, limit: 16, available: 16 },
        retainedSessions: { used: 0, limit: null, available: null },
        parkedSessions: 0,
        idleProcessPolicy: "retain",
      },
      blockers: [],
    }, 201), false, "a stale runner-local report cannot override the durable control-plane setting");
  } finally {
    db?.close();
    rmSync(temp, { recursive: true, force: true });
  }
});

test("Automatic Account Switching is disabled by default and persists revisioned Machine choices", () => {
  const temp = mkdtempSync(join(tmpdir(), "wollipog-automatic-account-switch-"));
  const location = join(temp, "control-plane.sqlite");
  let db: ControlPlaneDb | undefined;
  try {
    db = ControlPlaneDb.open(location);
    db.registerRunner(meta(), 100, PROTOCOL_VERSION);
    assert.deepEqual(db.getRunner("runner-1")?.automaticAccountSwitching, {
      enabled: false,
      revision: 0,
    });
    assert.deepEqual(db.setMachineAutomaticAccountSwitch("runner-1", true, 0, 110), {
      ok: true,
      configuration: { enabled: true, revision: 1 },
    });
    assert.deepEqual(db.setMachineAutomaticAccountSwitch("runner-1", false, 0, 111), {
      ok: false,
      configuration: { enabled: true, revision: 1 },
    });
    db.setMachineDisplayName("runner-1", "");
    db.close();
    db = ControlPlaneDb.open(location);
    assert.deepEqual(db.machineAutomaticAccountSwitchConfiguration("runner-1"), {
      enabled: true,
      revision: 1,
    });
    db.registerRunner(meta(), 200, PROTOCOL_VERSION);
    assert.deepEqual(db.getRunner("runner-1")?.automaticAccountSwitching, {
      enabled: true,
      revision: 1,
    });
  } finally {
    db?.close();
    rmSync(temp, { recursive: true, force: true });
  }
});

test("provider account defaults persist per Machine and provider across reconnects", () => {
  const temp = mkdtempSync(join(tmpdir(), "wollipog-provider-account-default-"));
  const location = join(temp, "control-plane.sqlite");
  let db: ControlPlaneDb | undefined;
  const accountMeta = meta({ providerAccounts: [
    { id: "claude-work", label: "Work", provider: "claude", authStatus: "authenticated" },
    { id: "codex-personal", label: "Personal", provider: "codex", authStatus: "authenticated" },
  ] });
  try {
    db = ControlPlaneDb.open(location);
    db.registerRunner(accountMeta, 100, PROTOCOL_VERSION);
    assert.deepEqual(db.getRunner("runner-1")?.providerAccountDefaults, []);
    assert.deepEqual(db.setMachineProviderAccountDefault("runner-1", "claude", "claude-work", 0, 101), {
      ok: true, choice: { provider: "claude", accountId: "claude-work", revision: 1 },
    });
    assert.deepEqual(db.setMachineProviderAccountDefault("runner-1", "codex", "codex-personal", 0, 102), {
      ok: true, choice: { provider: "codex", accountId: "codex-personal", revision: 1 },
    });
    assert.deepEqual(db.setMachineProviderAccountDefault("runner-1", "claude", null, 0, 103), {
      ok: false, choice: { provider: "claude", accountId: "claude-work", revision: 1 },
    });
    db.close();
    db = ControlPlaneDb.open(location);
    db.registerRunner(accountMeta, 200, PROTOCOL_VERSION);
    assert.deepEqual(db.getRunner("runner-1")?.providerAccountDefaults, [
      { provider: "claude", accountId: "claude-work", revision: 1 },
      { provider: "codex", accountId: "codex-personal", revision: 1 },
    ]);
    db.updateRunnerAgents("runner-1", accountMeta.agents, 201, undefined, []);
    assert.equal(db.getRunner("runner-1")?.providerAccountDefaults?.[0]?.accountId, "claude-work",
      "a removed account remains an explicit unresolved preference");
    assert.deepEqual(db.setMachineProviderAccountDefault("runner-1", "claude", null, 1, 202), {
      ok: true, choice: { provider: "claude", accountId: null, revision: 2 },
    });
    db.registerRunner(accountMeta, 203, RUNNER_CAPABILITY_MIN_PROTOCOL.providerAccounts - 1);
    assert.equal(db.getRunner("runner-1")?.providerAccountDefaults, undefined,
      "older runners must not advertise a preference they cannot enforce");
  } finally {
    db?.close();
    rmSync(temp, { recursive: true, force: true });
  }
});

test("a Machine's account policy migrates, persists across restarts and detects conflicting edits (#4353)", () => {
  const temp = mkdtempSync(join(tmpdir(), "wollipog-account-policy-"));
  const location = join(temp, "control-plane.db");
  let db: ControlPlaneDb | undefined;
  const accountMeta = meta({ providerAccounts: [
    { id: "claude-work", label: "Work", provider: "claude", authStatus: "authenticated" },
    { id: "claude-personal", label: "Personal", provider: "claude", authStatus: "authenticated" },
  ] });
  try {
    db = ControlPlaneDb.open(location);
    db.registerRunner(accountMeta, 100, PROTOCOL_VERSION);
    db.close();
    db = undefined;
    // A database from before versioned policies, holding a default and a cleared preference.
    const legacy = new DatabaseSync(location);
    legacy.exec("DROP TABLE machine_provider_account_defaults");
    legacy.exec(`CREATE TABLE machine_provider_account_defaults (
      runner_id TEXT NOT NULL, provider TEXT NOT NULL CHECK (provider IN ('claude', 'codex')), account_id TEXT,
      revision INTEGER NOT NULL CHECK (revision > 0), updated_at INTEGER NOT NULL,
      PRIMARY KEY (runner_id, provider), FOREIGN KEY (runner_id) REFERENCES runners(runner_id) ON DELETE CASCADE)`);
    legacy.exec(`INSERT INTO machine_provider_account_defaults VALUES ('runner-1', 'claude', 'claude-work', 4, 90), ('runner-1', 'codex', NULL, 2, 91)`);
    legacy.close();

    db = ControlPlaneDb.open(location);
    db.registerRunner(accountMeta, 200, PROTOCOL_VERSION);
    assert.deepEqual(db.getRunner("runner-1")?.providerAccountDefaults, [
      { provider: "claude", accountId: "claude-work", revision: 4 },
      { provider: "codex", accountId: null, revision: 2 },
    ], "a migrated default keeps its account and revision, and a cleared one its legacy fallback");

    const order = ["claude-personal", "claude-work"];
    assert.deepEqual(db.setMachineProviderAccountPolicy("runner-1", "claude",
      { mode: "priority", fixedAccountId: "claude-work", priorityAccountIds: order }, 3, 201), {
      ok: false, policy: { provider: "claude", accountId: "claude-work", revision: 4 },
    }, "a stale revision writes nothing and shows what is saved");
    const saved = db.setMachineProviderAccountPolicy("runner-1", "claude",
      { mode: "priority", fixedAccountId: "claude-work", priorityAccountIds: order }, 4, 202);
    const expected = { provider: "claude" as const, accountId: null, revision: 5, mode: "priority" as const, schemaVersion: 1,
      fixedAccountId: "claude-work", priorityAccountIds: order };
    assert.deepEqual(saved, { ok: true, policy: expected });

    assert.deepEqual(db.setMachineProviderAccountDefault("runner-1", "claude", "claude-personal", 5, 203), {
      ok: false, choice: expected, notFixed: true,
    }, "an older client can't overwrite a policy it can't show, even at the current revision");

    db.close();
    db = ControlPlaneDb.open(location);
    db.registerRunner(accountMeta, 300, PROTOCOL_VERSION);
    assert.deepEqual(db.machineProviderAccountDefault("runner-1", "claude"), expected, "the policy survives a restart");
    db.updateRunnerAgents("runner-1", accountMeta.agents, 301, undefined, []);
    assert.deepEqual(db.machineProviderAccountDefault("runner-1", "claude")?.priorityAccountIds, order,
      "removed accounts stay ranked until a person removes them");

    const restored = db.setMachineProviderAccountPolicy("runner-1", "claude",
      { mode: "fixed", fixedAccountId: "claude-work", priorityAccountIds: order }, 5, 302);
    assert.ok(restored.ok);
    assert.equal(restored.policy.accountId, "claude-work", "returning to Default Account restores the default");
    assert.deepEqual(restored.policy.priorityAccountIds, order, "and keeps the order for next time");
    const overwritten = db.setMachineProviderAccountDefault("runner-1", "claude", "claude-personal", 6, 303);
    assert.ok(overwritten.ok, "a fixed policy still accepts the older route");
    assert.deepEqual(overwritten.choice.priorityAccountIds, order);
  } finally {
    db?.close();
    rmSync(temp, { recursive: true, force: true });
  }
});

test("account usage reaches selection only for accounts, whatever the reading's age (#4353)", () => {
  const db = ControlPlaneDb.open(":memory:");
  try {
    db.registerRunner(meta({}), 100, PROTOCOL_VERSION);
    const base = { runnerId: "runner-1", agentId: "agent-1", provider: "claude" as const, state: "available" as const, buckets: [] };
    db.upsertSubscriptionUsageSnapshot({ ...base, sourceId: "s-account", providerAccountId: "work", fetchedAt: 1 }, 2);
    db.upsertSubscriptionUsageSnapshot({ ...base, sourceId: "s-legacy", fetchedAt: 1 }, 2);
    assert.deepEqual(db.providerAccountUsageSnapshots("runner-1").map((snapshot) => snapshot.providerAccountId), ["work"]);
    assert.deepEqual(db.providerAccountUsageSnapshots("another-runner"), []);
  } finally {
    db.close();
  }
});

test("capacity dimensions and overflow diagnostics are accepted only from protocol-v135 runners", () => {
  const db = ControlPlaneDb.open(":memory:");
  const runtime = {
    dataDir: "/data",
    worktreeRoot: "/data/worktrees",
    maxConcurrentSessions: 8,
    admission: {
      agentLimits: {},
      agentWeights: {},
      activeTurnLimit: 2,
      idleProcessPolicy: "park_when_needed" as const,
    },
  };
  db.registerRunner(meta({ runtime }), 100, PROTOCOL_VERSION);
  const status = {
    configuredUnits: 8,
    revision: 0,
    authority: "runner_local" as const,
    usedUnits: 6,
    availableUnits: 2,
    queuedSessions: 300,
    blockers: [{
      kind: "diagnostic_overflow" as const,
      description: "45 additional capacity bottlenecks are summarized",
      usedUnits: 6,
      limitUnits: 8,
      requiredUnits: 1,
      waitingSessions: 300,
    }],
    dimensions: {
      activeTurns: { used: 2, limit: 2, available: 0 },
      residentProcessUnits: { used: 6, limit: 8, available: 2 },
      retainedSessions: { used: 9, limit: null, available: null },
      parkedSessions: 3,
      idleProcessPolicy: "park_when_needed" as const,
    },
  };
  assert.equal(db.updateRunnerCapacityStatus("runner-1", status, 110), true);
  const capacityLockStatus = {
    ...status,
    queuedSessions: 1,
    blockers: [{
      kind: "capacity_lock" as const,
      description: "Waiting for a concurrent Runner Capacity update",
      usedUnits: 1,
      limitUnits: 1,
      requiredUnits: 1,
      waitingSessions: 1,
    }],
  };
  assert.equal(db.updateRunnerCapacityStatus("runner-1", capacityLockStatus, 111), true,
    "v137 Machine diagnostics accept the cross-process synchronization boundary");
  assert.equal(db.updateRunnerCapacityStatus("runner-1", {
    ...status,
    dimensions: { idleProcessPolicy: "park_when_needed", parkedSessions: 0 } as never,
  }, 112), false, "a partial untrusted dimensions object is rejected without throwing");
  assert.equal(db.updateRunnerCapacityStatus("runner-1", {
    ...status,
    dimensions: { ...status.dimensions, activeTurns: null } as never,
  }, 113), false, "a malformed nested dimension is rejected without throwing");

  db.createSession(newSession());
  db.updateSessionStatus("sess-1", "queued", 120);
  assert.equal(db.setSessionCapacityWait("sess-1", {
    kind: "active_turn_capacity",
    description: "Active Turn Capacity is 2 of 2 turns used",
    usedUnits: 2,
    limitUnits: 2,
    requiredUnits: 1,
    agentId: "acp-agent",
  }), true);
  assert.equal(db.getSession("sess-1")?.capacityWait?.kind, "active_turn_capacity");
  assert.equal(db.setSessionCapacityWait("sess-1", {
    kind: "capacity_lock",
    description: "Waiting for a concurrent Runner Capacity update",
    usedUnits: 1,
    limitUnits: 1,
    requiredUnits: 1,
  }), true);
  assert.equal(db.getSession("sess-1")?.capacityWait?.kind, "capacity_lock",
    "session detail and search projections retain the same v137 reason");
  assert.equal(db.setSessionCapacityWait("sess-1", {
    kind: "diagnostic_overflow",
    description: "aggregate only",
    usedUnits: 1,
    limitUnits: 1,
    requiredUnits: 1,
  }), false, "the aggregate overflow sentinel is never valid as one session's reason");

  db.registerRunner(
    meta({ runnerId: "legacy", runtime }),
    130,
    RUNNER_CAPABILITY_MIN_PROTOCOL.runnerCapacityDimensions - 1,
  );
  assert.equal(db.updateRunnerCapacityStatus("legacy", status, 140), false,
    "a rolling-deployment peer cannot introduce fields or enum members outside its vocabulary");
  assert.equal(db.updateRunnerCapacityStatus("legacy", capacityLockStatus, 141), false,
    "a pre-v137 runner cannot introduce the capacity-lock blocker vocabulary");
  db.close();
});

test("Codex app-server compatibility diagnostics round-trip and old rows may omit them", () => {
  const db = ControlPlaneDb.open(":memory:");
  db.registerRunner(meta({
    agents: [{
      id: "codex",
      name: "Codex",
      command: "codex",
      args: [],
      env: {},
      driver: "codex",
      codexAppServer: {
        status: "unsupported",
        installedVersion: "0.142.3",
        appServerAvailable: true,
        transport: "stdio",
        failure: { code: "version_unverified", message: "Use the exec fallback." },
      },
    }, claudeAgent()],
  }), 500);
  const agents = db.getRunner("runner-1")!.agents;
  assert.equal(agents.find((a) => a.id === "codex")!.codexAppServer?.failure?.code, "version_unverified");
  assert.equal(agents.find((a) => a.id === "claude-agent")!.codexAppServer, undefined);
});

test("registerRunner is idempotent: re-register replaces workspaces/agents and updates fields", () => {
  const db = withRunner();
  db.registerRunner(
    meta({
      hostname: "host-renamed",
      version: "2.0.0",
      agents: [claudeAgent()],
      workspaces: [{ id: "ws-9", name: "Only", path: "/only" }],
    }),
    900,
  );
  const view = db.getRunner("runner-1")!;
  assert.equal(view.hostname, "host-renamed");
  assert.equal(view.version, "2.0.0");
  assert.equal(view.connectedAt, 900);
  assert.equal(view.agents.length, 1);
  assert.equal(view.agents[0].id, "claude-agent");
  assert.deepEqual(view.workspaces, [{ id: "ws-9", name: "Only", path: "/only", source: "configured" }]);
});

test("createWorkspace: CP-owned project is listed, path-resolvable, and survives re-register", () => {
  const db = withRunner();
  const ws = db.createWorkspace("runner-1", { name: "My Project", path: "C:/code/mine" });
  assert.match(ws.id, /^ws_/, "namespaced id avoids collision with runner-advertised ids");
  assert.equal(ws.name, "My Project");
  assert.equal(ws.path, "C:/code/mine");

  // Appears in the runner view (after the runner-reported workspaces) and resolves a path.
  const before = db.getRunner("runner-1")!.workspaces;
  assert.deepEqual(before.map((w) => w.id), ["ws-1", "ws-2", ws.id]);
  assert.equal(db.getWorkspacePath("runner-1", ws.id), "C:/code/mine");
  db.createSession(newSession({ id: "created-project-session", workspaceId: ws.id }));
  assert.equal(db.getSession("created-project-session")!.workspaceName, "My Project");
  // Re-register wipes the runner-reported workspaces but the created project must persist.
  db.registerRunner(meta({ workspaces: [{ id: "ws-9", name: "Only", path: "/only" }] }), 900);
  const after = db.getRunner("runner-1")!.workspaces;
  assert.deepEqual(after.map((w) => w.id), ["ws-9", ws.id], "extras survive; reported list replaced");
  assert.equal(db.getWorkspacePath("runner-1", ws.id), "C:/code/mine");

  // A later rename override applies to the created project too.
  db.renameWorkspace("runner-1", ws.id, "Renamed");
  assert.equal(db.getRunner("runner-1")!.workspaces.find((w) => w.id === ws.id)!.name, "Renamed");
  assert.equal(db.getSession("created-project-session")!.workspaceName, "Renamed");
});

test("Machine names and Machine-scoped Workspaces survive re-register without creating a Project", () => {
  const db = withRunner();
  db.setMachineDisplayName("runner-1", "Primary Development Machine");
  const workspace = db.registerMachineWorkspace("runner-1", { name: "Repository", path: "/repos/example" });

  assert.equal(db.getRunner("runner-1")!.displayName, "Primary Development Machine");
  assert.equal(db.getWorkspacePath("runner-1", workspace.id), "/repos/example");
  assert.deepEqual(db.projectIdsForWorkspace("runner-1", workspace.id), []);

  db.registerRunner(meta({ hostname: "same-host", workspaces: [] }), 1_000);
  const next = db.getRunner("runner-1")!;
  assert.equal(next.displayName, "Primary Development Machine");
  assert.deepEqual(next.workspaces, [{ ...workspace, source: "managed" }]);

  db.deleteRunner("runner-1");
  db.registerRunner(meta(), 1_100);
  assert.equal(db.getRunner("runner-1")!.displayName, undefined);
  assert.equal(db.getWorkspacePath("runner-1", workspace.id), null);
});

test("deleteRunner clears CP-owned workspace_extras (no leak onto a reused runner id)", () => {
  const db = withRunner();
  const ws = db.createWorkspace("runner-1", { name: "Mine", path: "/mine" });
  db.deleteRunner("runner-1");
  // A fresh runner reusing the id must not inherit the old project.
  db.registerRunner(meta(), 1000);
  assert.equal(db.getWorkspacePath("runner-1", ws.id), null);
  assert.ok(!db.getRunner("runner-1")!.workspaces.some((w) => w.id === ws.id));
});

test("registerRunner round-trips the reported protocol version, and null means unknown (gap 5)", () => {
  const db = ControlPlaneDb.open(":memory:");
  // A pre-v15 runner reports nothing — the view says "unknown", not 0.
  db.registerRunner(meta(), 500);
  assert.equal(db.getRunner("runner-1")!.protocolVersion, null);

  // A current runner reports its build's PROTOCOL_VERSION; re-register updates it in place.
  db.registerRunner(meta(), 600, 15);
  assert.equal(db.getRunner("runner-1")!.protocolVersion, 15);
  assert.equal(db.listRunners()[0]!.protocolVersion, 15);

  // A downgrade back to an old runner must not leave the stale newer number behind.
  db.registerRunner(meta(), 700);
  assert.equal(db.getRunner("runner-1")!.protocolVersion, null);
});

test("protocol-v61 runner container targets persist, go unavailable offline, and clear on downgrade", () => {
  const db = ControlPlaneDb.open(":memory:");
  const image = `example/agent@sha256:${"1".repeat(64)}`;
  const container = {
    id: "runner:runner-1:container:offline-tools", runnerId: "runner-1", name: "host-1 · Offline tools",
    kind: "container" as const, workspaceStrategy: "worktree" as const, adapter: "container" as const,
    boundaries: { filesystem: "container" as const, network: "deny" as const, secrets: "none" as const, billing: "none" as const },
    environment: { id: "offline-tools", revision: 1, image, setupCheckDigest: "2".repeat(64) },
    compatibleAgentIds: ["acp-agent"], available: true,
  };
  db.registerRunner(meta({ executionTargets: [container] }), 500, PROTOCOL_VERSION);
  assert.deepEqual(db.getRunner("runner-1")!.executionTargets?.at(-1), container);

  db.markOffline("runner-1", 600);
  const offline = db.getRunner("runner-1")!.executionTargets?.at(-1)!;
  assert.equal(offline.available, false);
  assert.equal(offline.unavailableReason, "runner is offline");

  db.registerRunner(meta({ executionTargets: [container] }), 700, 60);
  assert.equal(db.getRunner("runner-1")!.executionTargets?.length, 2, "pre-v61 downgrade clears container claims");
});

test("protocol-v62 runner cloud targets persist policy and disappear on downgrade", () => {
  const db = ControlPlaneDb.open(":memory:");
  const cloud = {
    id: "runner:runner-1:cloud:metered-tools", runnerId: "runner-1", name: "host-1 · Metered tools",
    kind: "cloud" as const, workspaceStrategy: "snapshot" as const, adapter: "cloud" as const,
    boundaries: { filesystem: "snapshot" as const, network: "policy" as const, secrets: "references" as const, billing: "target_metered" as const },
    environment: {
      id: "metered-tools", revision: 1, image: `example/cloud@sha256:${"3".repeat(64)}`,
      setupCheckDigest: "4".repeat(64),
    },
    policy: {
      cost: { currency: "USD" as const, estimatedHourlyRateUsd: 1.25, minimumBudgetUsd: 0.5, maximumBudgetUsd: 20 },
      admission: { maxConcurrentSessions: 2, queue: "fifo" as const },
    },
    compatibleAgentIds: ["acp-agent"], available: true,
  };
  db.registerRunner(meta({ executionTargets: [cloud] }), 500, 62);
  assert.deepEqual(db.getRunner("runner-1")!.executionTargets?.at(-1), cloud);
  db.registerRunner(meta({ executionTargets: [] }), 600, 61);
  assert.equal(db.getRunner("runner-1")!.executionTargets?.some((target) => target.adapter === "cloud"), false);
});

test("editors: persist across a pre-discovery re-register, but hide when the runner is pre-v22", () => {
  const db = ControlPlaneDb.open(":memory:");
  const editors = [{ id: "code", name: "VS Code" }];

  // v22 runner registers with editors → visible.
  db.registerRunner(meta({ editors }), 500, 22);
  assert.deepEqual(db.getRunner("runner-1")!.editors, editors);

  // A reconnect whose register frame predates the discovery pass (no editors field) keeps
  // the previous list (COALESCE) — the button must not flicker away on every reconnect.
  db.registerRunner(meta(), 600, 22);
  assert.deepEqual(db.getRunner("runner-1")!.editors, editors);

  // Discovery pushes a fresh list → replaced.
  db.updateRunnerAgents("runner-1", [], 700, [{ id: "zed", name: "Zed" }]);
  assert.deepEqual(db.getRunner("runner-1")!.editors, [{ id: "zed", name: "Zed" }]);

  // Downgrade: an old (or version-less) runner reusing this id can't handle host_action —
  // the persisted column must not leak stale editors into the view.
  db.registerRunner(meta(), 800, 15);
  assert.equal(db.getRunner("runner-1")!.editors, undefined);
  db.registerRunner(meta(), 900);
  assert.equal(db.getRunner("runner-1")!.editors, undefined);

  // Upgrading back to v22 re-exposes the persisted list.
  db.registerRunner(meta(), 1000, 22);
  assert.deepEqual(db.getRunner("runner-1")!.editors, [{ id: "zed", name: "Zed" }]);
});

test("provider account inventory is principal-safe, version-gated, and session-durable", () => {
  const db = ControlPlaneDb.open(":memory:");
  db.registerRunner(meta({
    providerAccounts: [
      { id: "work", label: "Work", provider: "codex", authStatus: "authenticated" },
      { id: "personal", label: "Personal", provider: "claude", authStatus: "unauthenticated" },
    ],
  }), 500, RUNNER_CAPABILITY_MIN_PROTOCOL.providerAccounts);
  assert.deepEqual(db.getRunner("runner-1")?.providerAccounts, [
    { id: "work", label: "Work", provider: "codex", authStatus: "authenticated" },
    { id: "personal", label: "Personal", provider: "claude", authStatus: "unauthenticated" },
  ]);
  assert.doesNotMatch(JSON.stringify(db.getRunner("runner-1")?.providerAccounts), /credential|directory|home|path/i);
  assert.throws(() => db.registerRunner(meta({
    providerAccounts: [{
      id: 123, label: "Numeric", provider: "codex", authStatus: "authenticated",
    }] as never,
  }), 550, RUNNER_CAPABILITY_MIN_PROTOCOL.providerAccounts), /provider account inventory/);

  const session = db.createSession(newSession({
    providerAccountId: "work",
    providerAccountLabel: "Work",
  }));
  assert.equal(session.providerAccountId, "work");
  assert.equal(session.providerAccountLabel, "Work");

  db.registerRunner(meta({ providerAccounts: [] }), 600, RUNNER_CAPABILITY_MIN_PROTOCOL.providerAccounts - 1);
  assert.equal(db.getRunner("runner-1")?.providerAccounts, undefined);
  assert.equal(db.getSession(session.id)?.providerAccountId, "work", "runner downgrade cannot rewrite session history");
});

test("provider sign-in projections are validated, version-gated, and replace atomically", () => {
  const db = ControlPlaneDb.open(":memory:");
  const login = {
    operationId: "login_12345678-1234-4123-8123-123456789abc",
    accountId: "work",
    label: "Work",
    provider: "claude" as const,
    status: "awaiting_code" as const,
    verificationUrl: "https://claude.ai/oauth/authorize",
    expectsCode: true,
    startedAt: 500,
  };
  db.registerRunner(meta({ providerLogins: [login] }), 500, RUNNER_CAPABILITY_MIN_PROTOCOL.providerLogin);
  assert.deepEqual(db.getRunner("runner-1")?.providerLogins, [login]);
  db.updateRunnerProviderLogins("runner-1", [{ ...login, expectsCode: undefined }], 525);
  assert.equal(db.getRunner("runner-1")?.providerLogins?.[0]?.expectsCode, false,
    "optional protocol fields receive a compatible false default");
  db.updateRunnerProviderLogins("runner-1", [{
    ...login,
    status: "failed",
    expectsCode: false,
    verificationUrl: undefined,
    error: "The provider did not confirm authentication.",
  }], 550);
  assert.equal(db.getRunner("runner-1")?.providerLogins?.[0]?.status, "failed");
  assert.equal(db.getRunner("runner-1")?.providerLogins?.[0]?.verificationUrl, undefined);
  assert.throws(() => db.updateRunnerProviderLogins("runner-1", [{
    ...login,
    verificationUrl: "http://provider.example/login",
  }], 575), /provider sign-in inventory/);

  db.registerRunner(meta({ providerLogins: [] }), 600, RUNNER_CAPABILITY_MIN_PROTOCOL.providerLogin - 1);
  assert.equal(db.getRunner("runner-1")?.providerLogins, undefined);
});

test("an over-long sign-in error is shortened, never discarding the runner's whole sign-in inventory", () => {
  const db = ControlPlaneDb.open(":memory:");
  const login = {
    operationId: "login_12345678-1234-4123-8123-123456789abc",
    accountId: "work",
    label: "Work",
    provider: "claude" as const,
    status: "waiting_for_provider" as const,
    startedAt: 500,
  };
  db.registerRunner(meta({ providerLogins: [login] }), 500, RUNNER_CAPABILITY_MIN_PROTOCOL.providerLogin);
  // A v0.37 runner's unverifiable-store ending is 659 characters; rejecting it froze the dashboard
  // on the last accepted status, where Cancel then reports the sign-in is no longer running.
  const error = `Authentication succeeded, but the runner configuration could not be updated. ${"x".repeat(600)}`;
  db.updateRunnerProviderLogins("runner-1", [{ ...login, status: "failed", error }], 550);
  const stored = db.getRunner("runner-1")?.providerLogins?.[0];
  assert.equal(stored?.status, "failed");
  assert.equal(stored?.error?.length, 500);
  assert.ok(stored?.error?.startsWith("Authentication succeeded, but the runner configuration could not be updated."));
  assert.ok(stored?.error?.endsWith("…"));
  assert.throws(() => db.updateRunnerProviderLogins("runner-1", [{ ...login, status: "failed", error: `bad\u0000${error}` }], 575),
    /provider sign-in inventory/, "control characters are still refused");
});

test("a failed sign-in's failure code is only ever one from the closed set, and its error is validated as before (#3519)", () => {
  const db = ControlPlaneDb.open(":memory:");
  const duplicate = {
    operationId: "login_12345678-1234-4123-8123-123456789abc",
    accountId: "work",
    label: "Work",
    provider: "claude" as const,
    status: "failed" as const,
    expectsCode: false,
    error: "This Claude account is already on this Machine. The duplicate sign-in was discarded.",
    startedAt: 500,
  };
  const stored = () => db.getRunner("runner-1")?.providerLogins?.[0];
  db.registerRunner(meta({ providerLogins: [duplicate] }), 500, RUNNER_CAPABILITY_MIN_PROTOCOL.providerLogin);
  assert.deepEqual(stored(), duplicate, "a login without the code, from an older runner, is stored as it was");
  assert.equal(stored()?.failureCode, undefined);

  db.updateRunnerProviderLogins("runner-1", [{ ...duplicate, failureCode: "account_already_on_machine" }], 525);
  assert.deepEqual(stored(), { ...duplicate, failureCode: "account_already_on_machine" }, "the known code passes with its sentence");

  // A code outside the closed set never passes, and is not simply dropped either: without a code the
  // dashboard would match this duplicate sentence and show Already on This Machine for what the
  // newer runner reported as some other failure. `unrecognized` keeps it a plain failure.
  for (const failureCode of ["account_already_on_this_machine", "", 7, { code: "account_already_on_machine" }]) {
    db.updateRunnerProviderLogins("runner-1", [{ ...duplicate, failureCode } as never], 550);
    assert.deepEqual(stored(), { ...duplicate, failureCode: "unrecognized" },
      `an unknown code is replaced, and the login and its sentence kept: ${JSON.stringify(failureCode)}`);
  }
  db.updateRunnerProviderLogins("runner-1", [{ ...duplicate, failureCode: null } as never], 560);
  assert.deepEqual(stored(), duplicate, "a null code reads as none");
  db.updateRunnerProviderLogins("runner-1", [{
    ...duplicate, status: "awaiting_code", error: undefined, failureCode: "account_already_on_machine",
  }], 575);
  assert.equal(stored()?.failureCode, undefined, "only a failed sign-in carries a failure code");

  db.updateRunnerProviderLogins("runner-1", [{
    ...duplicate, failureCode: "account_already_on_machine", error: "x".repeat(501),
  }], 600);
  assert.equal(stored()?.error?.length, 500, "the error sentence is still bounded beside a code");
  assert.equal(stored()?.failureCode, "account_already_on_machine");
  assert.throws(() => db.updateRunnerProviderLogins("runner-1", [{
    ...duplicate, failureCode: "account_already_on_machine", error: "bad\u0000sentence",
  }], 625), /provider sign-in inventory/);
});

test("machine sign-in dismissals persist per user, runner, and completed attempt", () => {
  const temp = mkdtempSync(join(tmpdir(), "wollipog-login-dismiss-"));
  const location = join(temp, "control-plane.db");
  let db = ControlPlaneDb.open(location);
  try {
    const failed = {
      operationId: "login_failed-first", accountId: "work", label: "Work",
      provider: "claude" as const, status: "failed" as const, expectsCode: false, startedAt: 500,
      error: "The provider did not confirm authentication.",
    };
    const next = { ...failed, operationId: "login_failed-next", status: "timed_out" as const };
    db.registerRunner(meta({ providerLogins: [failed, next] }), 500, PROTOCOL_VERSION);
    db.registerRunner(meta({ runnerId: "runner-2", providerLogins: [failed] }), 500, PROTOCOL_VERSION);
    const visible = (principal = localOwner(), runnerId = "runner-1") =>
      db.listRunnersForPrincipal(principal).find(runner => runner.runnerId === runnerId)?.providerLogins;
    db.dismissProviderLoginNotice(localOwner().userId, "runner-1", failed.operationId, 600);
    db.dismissProviderLoginNotice(localOwner().userId, "runner-1", failed.operationId, 601);
    assert.deepEqual(visible()?.map(login => login.operationId), [next.operationId]);
    assert.equal(visible({ ...localOwner(), userId: "another-user" })?.length, 2);
    assert.equal(visible(localOwner(), "runner-2")?.length, 1);
    assert.deepEqual(db.getRunner("runner-1")?.providerLogins, [failed, next],
      "acknowledgment does not modify runner-owned operations");
    db.close();
    db = ControlPlaneDb.open(location);
    assert.deepEqual(visible()?.map(login => login.operationId), [next.operationId],
      "a database restart preserves the acknowledgment");
    db.registerRunner(meta({ providerLogins: [failed, next] }), 700, PROTOCOL_VERSION);
    assert.deepEqual(visible()?.map(login => login.operationId), [next.operationId],
      "a runner reconnect cannot resurrect a dismissed failure");
    db.updateRunnerProviderLogins("runner-1", [
      { ...failed, status: "waiting_for_provider", error: undefined },
      { ...next, sessionId: "session-recovery" },
    ], 800);
    assert.equal(visible()?.length, 2, "active and session recovery attempts are never suppressed");
  } finally {
    db.close();
    rmSync(temp, { recursive: true, force: true });
  }
});

test("agentsRefreshed: register resets the marker, a discovery push sets it (gap 15 gating)", () => {
  const db = withRunner();
  // Fresh register: discovery hasn't reported yet — an empty agent list means "probing", so the
  // UI must not show install guidance off it.
  assert.equal(db.getRunner("runner-1")!.agentsRefreshed, false);

  // agents_updated (a completed discovery pass) flips it — even for an EMPTY result, which is
  // exactly the "no agent CLIs installed" case the install hints exist for.
  db.updateRunnerAgents("runner-1", [], 800);
  assert.equal(db.getRunner("runner-1")!.agentsRefreshed, true);
  assert.equal(db.listRunners()[0]!.agentsRefreshed, true);

  // A re-register (reconnect / runner restart) resets it until the next agents_updated.
  db.registerRunner(meta(), 900);
  assert.equal(db.getRunner("runner-1")!.agentsRefreshed, false);
});

test("implicit launch admission uses effective default readiness and retains explicit selection", () => {
  const db = withRunner();
  const agent: AgentDefinition = { ...claudeAgent(), context: { kind: "native" }, defaultProviderAccountId: "a",
    providerAccountReadiness: { defaultAccountId: "a", defaultAuthStatus: "unauthenticated", readyAccountIds: ["b"] } };
  db.updateRunnerAgents("runner-1", [agent], 901);
  assert.deepEqual(db.getRunner("runner-1")?.agents[0]?.providerAccountReadiness, agent.providerAccountReadiness);
  assert.equal(db.getAgentLaunch("runner-1", agent.id), null, "automatic launch must not choose signed-out A");
  assert.ok(db.getAgentLaunch("runner-1", agent.id, false, { allowAccountSelection: true }), "manual selection can still offer B");
  assert.ok(db.getAgentLaunch("runner-1", agent.id, false, { providerAccountId: "b" }));
  assert.equal(db.getAgentLaunch("runner-1", agent.id, false, { providerAccountId: "a" }), null);
  assert.ok(db.getAgentLaunch("runner-1", agent.id, true), "target-local credentials do not use the host default");
  db.setMachineProviderAccountDefault("runner-1", "claude", "b", 0, 902);
  assert.ok(db.getAgentLaunch("runner-1", agent.id), "a saved Machine default B takes precedence");
  assert.equal(db.getRunner("runner-1")?.agents[0]?.defaultProviderAccountId, "a");
  db.close();
});

test("getAgentLaunch returns command/args/env/driver/context/version", () => {
  const db = withRunner();
  const launch = db.getAgentLaunch("runner-1", "acp-agent");
  assert.ok(launch);
  assert.equal(launch!.command, "acp-bin");
  assert.deepEqual(launch!.args, ["--stdio", "--foo"]);
  assert.deepEqual(launch!.env, { TOKEN: "abc", DEBUG: "1" });
  assert.equal(launch!.driver, "acp");
  assert.deepEqual(launch!.context, { kind: "native" });
  assert.equal(launch!.version, "9.1.0");

  const wsl = db.getAgentLaunch("runner-1", "claude-agent")!;
  assert.equal(wsl.driver, "claude-code");
  assert.deepEqual(wsl.context, { kind: "wsl", distro: "Ubuntu" });

  assert.equal(db.getAgentLaunch("runner-1", "nope"), null);
  assert.equal(db.getAgentLaunch("nope", "acp-agent"), null);
});

test("discovered installation provenance survives runner registration and rediscovery", () => {
  const db = ControlPlaneDb.open(":memory:");
  const system = { ...acpAgent(), id: "codex-system", name: "Codex System",
    command: "/usr/bin/codex", driver: "codex" as const,
    installation: { id: "system", path: "/usr/bin/codex", via: "path" as const },
    update: { status: "managed_externally" as const, checkedAt: 500, channel: "stable" as const,
      evidenceSource: "Executable installation provenance", managedExternally: true as const,
      guidance: "Use the original manager." } };
  const local = { ...acpAgent(), id: "codex-local", name: "Codex Local",
    command: "/home/u/.local/bin/codex", driver: "codex" as const,
    installation: { id: "local", path: "/home/u/.local/bin/codex", via: "common-dir" as const } };
  db.registerRunner(meta({ agents: [system, local] }), 500, PROTOCOL_VERSION);
  assert.deepEqual(db.getRunner("runner-1")?.agents.map((agent) => agent.installation?.id), ["local", "system"]);
  assert.equal(db.getRunner("runner-1")?.agents.find((agent) => agent.id === system.id)?.update?.checkedAt, 500);
  db.updateRunnerAgents("runner-1", [local, system], 600);
  assert.equal(db.getRunner("runner-1")?.agents.find((agent) => agent.id === local.id)?.installation?.path,
    "/home/u/.local/bin/codex");
});

test("Machine installation selection survives PATH reorder and fails closed when the target disappears", () => {
  const db = ControlPlaneDb.open(":memory:");
  const system = { ...acpAgent(), id: "codex", name: "Codex", driver: "codex" as const,
    command: "/usr/bin/codex", available: true,
    installation: { id: "system", path: "/usr/bin/codex", via: "path" as const } };
  const local = { ...system, id: "codex-installation-local", command: "/home/u/.local/bin/codex",
    installation: { id: "local", path: "/home/u/.local/bin/codex", via: "common-dir" as const } };
  db.registerRunner(meta({ agents: [system, local] }), 500, PROTOCOL_VERSION);
  assert.equal(db.selectHarnessInstallation("runner-1", "codex", "wrong"), null);
  assert.equal(db.selectHarnessInstallation("runner-1", "codex", "system")?.installationId, "system");
  const saved = db.savedHarnessInstallation("runner-1", "codex");
  assert.deepEqual(saved, { driver: "codex", context: { kind: "native" }, installationId: "system" });
  assert.equal(db.getAgentLaunch("runner-1", "codex")?.command, "/usr/bin/codex");
  assert.equal(db.getAgentLaunch("runner-1", "codex-installation-local"), null);

  const reordered = [
    { ...local, id: "codex" },
    { ...system, id: "codex-installation-system" },
  ];
  db.updateRunnerAgents("runner-1", reordered, 600);
  assert.equal(db.getAgentLaunch("runner-1", "codex"), null);
  assert.equal(db.getAgentLaunch("runner-1", "codex-installation-system")?.command, "/usr/bin/codex");
  assert.equal(db.resolveSavedHarnessInstallation("runner-1", saved!), "codex-installation-system");
  assert.equal(db.getRunner("runner-1")?.harnessSelections?.[0]?.agentId, "codex-installation-system");

  db.updateRunnerAgents("runner-1", [reordered[0]!], 700);
  assert.equal(db.getRunner("runner-1")?.harnessSelections?.[0]?.agentId, null);
  assert.equal(db.getRunner("runner-1")?.harnessSelections?.[0]?.path, "/usr/bin/codex");
  assert.equal(db.getAgentLaunch("runner-1", "codex"), null);
  assert.equal(db.resolveSavedHarnessInstallation("runner-1", saved!), null);
  db.registerRunner(meta({ agents: reordered }), 800, RUNNER_CAPABILITY_MIN_PROTOCOL.harnessInstallations - 1);
  assert.equal(db.getAgentLaunch("runner-1", "codex-installation-system"), null,
    "an older runner cannot claim to enforce the saved choice");
  assert.equal(db.resolveSavedHarnessInstallation("runner-1", saved!), null);
});

test("target harness selection is scoped to its exact target and survives unavailable rediscovery", () => {
  const db = ControlPlaneDb.open(":memory:");
  const makeTarget = (name: string, installationId: string): ExecutionTargetDefinition => ({
    id: `runner:runner-1:container:${name}`, runnerId: "runner-1", name,
    kind: "container", adapter: "container", workspaceStrategy: "worktree",
    boundaries: { filesystem: "container", network: "deny", secrets: "none", billing: "none" },
    environment: { id: name, revision: 1, image: `example/agent@sha256:${"a".repeat(64)}`,
      setupCheckDigest: "b".repeat(64) },
    compatibleAgentIds: ["acp-agent"], available: true,
    harnessInstallations: [{ agentId: "acp-agent", id: installationId, path: "/usr/bin/agent",
      version: "1.2.3", provenance: "container-image", authentication: "unknown",
      capability: "unknown", available: true }],
  });
  const alpha = makeTarget("alpha", "a".repeat(24));
  const beta = makeTarget("beta", "b".repeat(24));
  db.registerRunner(meta({ executionTargets: [alpha, beta] }), 500, PROTOCOL_VERSION);
  assert.equal(db.selectTargetHarnessInstallation("runner-1", alpha.id, "acp-agent", "b".repeat(24)), null);
  assert.equal(db.selectTargetHarnessInstallation("runner-1", alpha.id, "acp-agent", "a".repeat(24))?.available, true);
  assert.equal(db.getRunner("runner-1")?.targetHarnessSelections?.[0]?.targetId, alpha.id);
  db.updateRunnerAgents("runner-1", [acpAgent()], 600, undefined, undefined,
    [{ ...alpha, harnessInstallations: [] }, beta]);
  assert.equal(db.getRunner("runner-1")?.targetHarnessSelections?.[0]?.available, false);
  assert.equal(db.getRunner("runner-1")?.targetHarnessSelections?.[0]?.path, "/usr/bin/agent");
  db.registerRunner(meta({ executionTargets: [alpha, beta] }), 700,
    RUNNER_CAPABILITY_MIN_PROTOCOL.targetHarnessInstallations - 1);
  assert.equal(db.getRunner("runner-1")?.targetHarnessSelections?.[0]?.available, false,
    "an older runner cannot claim to enforce the saved target choice");
});

test("a configured WSL wrapper is blocked by a selection regardless of context field order", () => {
  const db = ControlPlaneDb.open(":memory:");
  const selected = { ...acpAgent(), id: "codex", driver: "codex-app-server" as const,
    command: "/usr/bin/codex", available: true, context: { kind: "wsl" as const, distro: "Ubuntu" },
    installation: { id: "system", path: "/usr/bin/codex", via: "path" as const } };
  const wrapper = { ...selected, id: "wrapper", command: "/opt/wrap/codex",
    context: { distro: "Ubuntu", kind: "wsl" as const }, installation: undefined };
  db.registerRunner(meta({ agents: [selected, wrapper] }), 500, PROTOCOL_VERSION);
  assert.equal(db.selectHarnessInstallation("runner-1", "codex", "system")?.installationId, "system");
  assert.equal(db.getRunner("runner-1")?.agents.find((agent) => agent.id === "wrapper")?.harnessSelectionBlocked, true);
  assert.equal(db.getAgentLaunch("runner-1", "wrapper"), null);
});

test("getAgentLaunch fails closed for unavailable and legacy unverified agents", () => {
  const db = ControlPlaneDb.open(":memory:");
  const unavailable = {
    ...acpAgent(),
    id: "unavailable-agent",
    name: "Unavailable Agent",
    available: false,
    unavailableReason: "The configured launch did not return a valid ACP initialize response.",
  };
  const unverified = {
    ...acpAgent(),
    id: "legacy-unverified-agent",
    name: "Legacy Unverified Agent",
    available: undefined,
  };
  db.registerRunner(meta({ agents: [unavailable, unverified] }), 500, PROTOCOL_VERSION);

  assert.equal(db.getAgentLaunch("runner-1", unavailable.id), null);
  assert.equal(db.getAgentLaunch("runner-1", unverified.id), null);
  assert.equal(
    db.getRunner("runner-1")!.agents.find((agent) => agent.id === unavailable.id)!.unavailableReason,
    unavailable.unavailableReason,
  );
  assert.equal(
    db.getRunner("runner-1")!.agents.find((agent) => agent.id === unverified.id)!.available,
    undefined,
  );
  db.close();
});

test("Direct WSL safe-launcher attestation round-trips only from a v124+ runner", () => {
  const db = ControlPlaneDb.open(":memory:");
  const safe = {
    ...claudeAgent(),
    wslAgentControl: {
      protocolVersion: 1 as const,
      nodeRuntime: "/usr/bin/node",
      safeLauncherProtocolVersion: 1 as const,
      bwrapRuntime: "/usr/bin/bwrap",
    },
  };
  db.registerRunner(meta({ agents: [safe] }), 500, RUNNER_CAPABILITY_MIN_PROTOCOL.wslSafeLauncher);
  assert.deepEqual(db.getAgentLaunch("runner-1", safe.id)?.wslAgentControl, safe.wslAgentControl);
  assert.deepEqual(db.getRunner("runner-1")?.agents[0]?.wslAgentControl, safe.wslAgentControl);

  db.registerRunner(meta({ agents: [safe] }), 600, RUNNER_CAPABILITY_MIN_PROTOCOL.wslSafeLauncher - 1);
  assert.equal(db.getAgentLaunch("runner-1", safe.id)?.wslAgentControl, undefined);
  assert.equal(db.getRunner("runner-1")?.agents[0]?.wslAgentControl, undefined,
    "an older runner cannot persist the newer authority-bearing attestation shape");
  db.close();
});

test("protocol-v54 runner agent environment is never persisted by the control plane", () => {
  const db = ControlPlaneDb.open(":memory:");
  db.registerRunner(meta(), 500, 54);
  assert.deepEqual(db.getAgentLaunch("runner-1", "acp-agent")?.env, {});
  assert.deepEqual(db.getRunner("runner-1")?.agents.find((agent) => agent.id === "acp-agent")?.env, {});

  db.updateRunnerAgents("runner-1", [acpAgent()], 600);
  assert.deepEqual(db.getAgentLaunch("runner-1", "acp-agent")?.env, {});
  db.close();
});

test("side-chat relationships persist separately from provider forks and cascade on child deletion", () => {
  const dir = mkdtempSync(join(tmpdir(), "wollipog-side-chat-"));
  const path = join(dir, "control-plane.db");
  try {
    const initial = ControlPlaneDb.open(path);
    initial.registerRunner(meta(), 500);
    initial.createSession(newSession({ id: "primary" }));
    initial.createSession(newSession({ id: "auxiliary", archived: true, useWorktree: true }));
    initial.recordSideChat("primary", "auxiliary", 1_234);
    assert.equal(initial.sessionForkIncludesAncestor("auxiliary", "primary"), false);
    initial.close();

    const reopened = ControlPlaneDb.open(path);
    assert.deepEqual(reopened.getSideChat("primary"), {
      parentSessionId: "primary",
      childSessionId: "auxiliary",
      createdAt: 1_234,
    });
    assert.equal(reopened.sideChatParent("auxiliary"), "primary");
    reopened.deleteSession("auxiliary");
    assert.equal(reopened.getSideChat("primary"), null);
    reopened.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("startup scrub clears legacy agent env and settles durable commands containing values", () => {
  const dir = mkdtempSync(join(tmpdir(), "wollipog-secret-scrub-"));
  const path = join(dir, "control-plane.db");
  try {
    const initial = ControlPlaneDb.open(path);
    initial.registerRunner(meta(), 500, 53);
    initial.close();

    const raw = new DatabaseSync(path);
    raw.exec("PRAGMA foreign_keys=OFF");
    raw.prepare(
      `INSERT INTO automation_executions
       (execution_id, automation_id, idempotency_key, scheduled_for, action_kind, status, actor_kind, created_at)
       VALUES ('exec_secret', 'legacy', 'secret-key', 1, 'create_session', 'running', 'system', 1)`,
    ).run();
    const payload = JSON.stringify({ type: "start_session", spec: { env: { TOKEN: "durable-secret-sentinel" } } });
    const insert = raw.prepare(
      `INSERT INTO automation_commands
       (command_id, execution_id, ordinal, runner_id, session_id, kind, payload_json, payload_sha256,
        state, created_at, updated_at)
       VALUES (?, 'exec_secret', ?, 'runner-1', ?, 'start_session', ?, ?, ?, 1, 1)`,
    );
    insert.run("cmd_pending", 0, "session-pending", payload, "a".repeat(64), "pending");
    insert.run("cmd_started", 1, "session-started", payload, "b".repeat(64), "started");
    raw.close();

    const reopened = ControlPlaneDb.open(path);
    assert.deepEqual(reopened.scrubLegacyAgentSecrets(1_000), { agentRows: 1, commands: 2 });
    assert.deepEqual(reopened.getAgentLaunch("runner-1", "acp-agent")?.env, {});
    reopened.close();

    const checked = new DatabaseSync(path);
    const commands = checked.prepare(
      "SELECT command_id, state, payload_json FROM automation_commands ORDER BY command_id",
    ).all() as unknown as Array<{ command_id: string; state: string; payload_json: string }>;
    checked.close();
    assert.deepEqual(commands.map((command) => ({ ...command })), [
      { command_id: "cmd_pending", state: "rejected", payload_json: "null" },
      { command_id: "cmd_started", state: "uncertain", payload_json: "null" },
    ]);
    assert.equal(readFileSync(path).includes(Buffer.from("durable-secret-sentinel")), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("driver telemetry stores content-free hourly aggregates and clamps durations", () => {
  const db = withRunner();
  const event = {
    type: "driver_telemetry" as const,
    metric: "launch" as const,
    driver: "codex-app-server" as const,
    version: "0.144.1",
    context: "native" as const,
    outcome: "success" as const,
    durationMs: 250,
    reason: "fresh" as const,
  };
  db.recordDriverTelemetry(event, false, 3_700_000);
  db.recordDriverTelemetry({ ...event, durationMs: 400 }, false, 3_799_000);
  db.recordDriverTelemetry({ ...event, durationMs: Number.MAX_SAFE_INTEGER }, true, 7_300_000);

  const rows = db.listDriverTelemetry(0);
  assert.equal(rows.length, 2);
  assert.deepEqual(rows[0], {
    bucketTs: 3_600_000,
    driver: "codex-app-server",
    version: "0.144.1",
    context: "native",
    remote: false,
    metric: "launch",
    outcome: "success",
    reason: "fresh",
    count: 2,
    totalMs: 650,
    maxMs: 400,
  });
  assert.equal(rows[1]!.totalMs, 86_400_000, "one observation is capped at 24 hours");
  const summary = db.summarizeDriverTelemetry(0);
  assert.equal(summary.length, 2, "local and remote dimensions remain distinct");
  assert.deepEqual(summary[0], {
    driver: "codex-app-server",
    version: "0.144.1",
    context: "native",
    remote: false,
    metric: "launch",
    outcome: "success",
    reason: "fresh",
    count: 2,
    totalMs: 650,
    maxMs: 400,
  });
  db.recordDriverTelemetry({ ...event, durationMs: Number.NaN, outcome: "failure" }, false, 3_800_000);
  const nonFinite = db.listDriverTelemetry(0).find((row) => row.outcome === "failure");
  assert.equal(nonFinite?.totalMs, 0, "direct DB callers cannot persist a non-finite duration");
});

test("driver telemetry prunes hourly buckets older than 180 days while the control plane stays up", () => {
  const db = withRunner();
  const event = {
    type: "driver_telemetry" as const,
    metric: "crash" as const,
    driver: "claude-code" as const,
    context: "native" as const,
    outcome: "failure" as const,
    reason: "agent_exit" as const,
  };
  db.recordDriverTelemetry(event, false, 86_400_000);
  db.recordDriverTelemetry(event, false, 182 * 86_400_000);
  const rows = db.listDriverTelemetry(0);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.bucketTs, 182 * 86_400_000);
});

test("usage accounting is exact, parentless-only, and transactionally follows accepted events", () => {
  const db = withRunner();
  db.createSession(newSession());
  db.appendEvent("sess-1", { kind: "token_usage", inputTokens: 10, outputTokens: 2, costUsd: 0.1 }, 3_600_100, { accrueUsage: true });
  db.appendEvent("sess-1", { kind: "token_usage", inputTokens: 5, outputTokens: 1, costUsd: 0.2 }, 3_600_200, { accrueUsage: true });
  db.appendEvent("sess-1", {
    kind: "token_usage", inputTokens: 999, outputTokens: 999, costUsd: 99, parentToolUseId: "subagent",
  }, 3_600_300, { accrueUsage: true });

  const usage = db.queryUsageAggregation(localOwner(), {
    since: 0, through: 10_000_000, granularity: "hour",
  });
  assert.deepEqual(usage.totals, usageAmount({ inputTokens: 15, outputTokens: 3, costUsd: 0.3 }));
  assert.deepEqual(usage.series, [usageAmount({ bucketTs: 3_600_000, inputTokens: 15, outputTokens: 3, costUsd: 0.3 })]);
  assert.equal(db.getSession("sess-1")!.costUsd, 0.3, "the session total moves in the same transaction");
  assert.equal(db.raw().prepare("SELECT cost_microusd FROM usage_hourly").get()!.cost_microusd, 300_000);
});

test("usage aggregation returns newest buckets first across hourly and daily boundaries", () => {
  const db = withRunner();
  db.createSession(newSession());
  const olderHour = Date.UTC(2025, 11, 31, 23);
  const newerHour = Date.UTC(2026, 0, 1, 0);
  const partialHour = Date.UTC(2026, 0, 1, 1);
  db.appendEvent("sess-1", { kind: "token_usage", inputTokens: 2 }, newerHour + 1, { accrueUsage: true });
  db.appendEvent("sess-1", { kind: "token_usage", inputTokens: 1 }, olderHour + 1, { accrueUsage: true });
  db.appendEvent("sess-1", { kind: "token_usage", inputTokens: 4 }, partialHour + 1, { accrueUsage: true });
  db.appendEvent("sess-1", { kind: "token_usage", inputTokens: 8 }, newerHour + 2, { accrueUsage: true });

  const hourly = db.queryUsageAggregation(localOwner(), {
    since: olderHour, through: partialHour + 3_600_000, granularity: "hour",
  });
  assert.deepEqual(hourly.series.map((bucket) => bucket.bucketTs), [partialHour, newerHour, olderHour]);
  assert.equal(hourly.series[1]!.inputTokens, 10);

  const daily = db.queryUsageAggregation(localOwner(), {
    since: olderHour, through: partialHour + 3_600_000, granularity: "day",
  });
  assert.deepEqual(daily.series.map((bucket) => bucket.bucketTs), [Date.UTC(2026, 0, 1), Date.UTC(2025, 11, 31)]);
});

test("weekly usage uses Monday UTC boundaries and preserves partial-range totals and driver splits", () => {
  const db = withRunner();
  db.createSession(newSession());
  const sunday = Date.UTC(2026, 8, 20, 23);
  const monday = Date.UTC(2026, 8, 21);
  const wednesday = Date.UTC(2026, 8, 23);
  db.appendEvent("sess-1", { kind: "token_usage", inputTokens: 2 }, sunday + 1, { accrueUsage: true });
  db.appendEvent("sess-1", { kind: "token_usage", inputTokens: 3 }, monday + 1, { accrueUsage: true });
  db.appendEvent("sess-1", { kind: "token_usage", inputTokens: 5 }, wednesday + 1, { accrueUsage: true });

  const window = { since: Date.UTC(2026, 8, 20), through: wednesday, granularity: "week" as const };
  const weekly = db.queryUsageAggregation(localOwner(), window);
  const daily = db.queryUsageAggregation(localOwner(), { ...window, granularity: "day" });
  assert.deepEqual(
    weekly.series.map((bucket) => [bucket.bucketTs, bucket.inputTokens]),
    [[monday, 3], [Date.UTC(2026, 8, 14), 2]],
    "the partial current week contains only rows before through",
  );
  assert.equal(weekly.totals.inputTokens, 5);
  assert.deepEqual(weekly.totals, daily.totals, "changing aggregation preserves the selected range total");
  assert.equal(
    weekly.seriesByDriver.reduce((sum, bucket) => sum + bucket.inputTokens, 0),
    weekly.series.reduce((sum, bucket) => sum + bucket.inputTokens, 0),
    "driver-stacked values agree with the exact-value series",
  );
});

test("sub-micro event costs accumulate without exceeding an authoritative cumulative snapshot", () => {
  const db = withRunner();
  db.createSession(newSession());
  db.appendEvent("sess-1", { kind: "token_usage", costUsd: 0.0000006 }, 1_000, { accrueUsage: true });
  db.appendEvent("sess-1", { kind: "token_usage", costUsd: 0.0000006 }, 2_000, { accrueUsage: true });
  assert.equal(db.getSession("sess-1")!.costUsd, 0.0000012);
  db.updateSessionFromSnapshot("sess-1", snapshot({ id: "sess-1", costUsd: 0.0000012, seq: 2 }), 3_000);
  assert.equal(db.getSession("sess-1")!.costUsd, 0.0000012, "authoritative cumulative truth cannot be exceeded by per-event rounding");
  assert.equal(db.queryUsageAggregation(localOwner(), { since: 0, through: 10_000, granularity: "hour" }).totals.costUsd, 0.000001);
});

test("a stale snapshot cannot replace a newer fractional cost within the same rounded micro-USD", () => {
  const db = withRunner();
  db.createSessionFromSnapshot(snapshot({ id: "fractional-stale", costUsd: 0.0000014 }), "runner-1", 1_000);
  db.updateSessionFromSnapshot("fractional-stale", snapshot({ id: "fractional-stale", costUsd: 0.0000011 }), 2_000);
  assert.equal(db.getSession("fractional-stale")!.costUsd, 0.0000014);
  db.appendEvent("fractional-stale", { kind: "token_usage", costUsd: 0.0000002 }, 3_000, { accrueUsage: true });
  assert.ok(Math.abs(db.getSession("fractional-stale")!.costUsd - 0.0000016) < 1e-15);
  assert.equal(db.queryUsageAggregation(localOwner(), { since: 0, through: 10_000, granularity: "hour" }).totals.costUsd, 0.000002);
});

test("snapshot fractional cost becomes the baseline for later sub-micro events", () => {
  const db = withRunner();
  db.createSessionFromSnapshot(snapshot({ id: "fractional-snapshot", costUsd: 0.0000012 }), "runner-1", 1_000);
  db.appendEvent("fractional-snapshot", { kind: "token_usage", costUsd: 0.0000008 }, 2_000, { accrueUsage: true });
  const usage = db.queryUsageAggregation(localOwner(), { since: 0, through: 10_000, granularity: "hour" });
  assert.equal(usage.totals.costUsd, 0.000002);
  assert.equal(db.getSession("fractional-snapshot")!.costUsd, 0.000002);
});

test("a queue hold keeps the runner's bound on the wait, and its way out is waiting, not restart (#1778)", () => {
  const db = withRunner();
  const queueHold = {
    kind: "worktree_rebind" as const, holdId: "worktree-rebind:5000", since: 5_000, target: "/w/next",
    queuedPrompts: 2, unfinishedBackgroundJobs: 1,
    oldestUnfinishedJob: { launchType: "monitor" as const, startedAt: 4_000 },
    endsAt: 5_000 + 3_600_000,
  };
  db.createSessionFromSnapshot(snapshot({ id: "bounded-hold", status: "queued", queueHold }), "runner-1", 6_000);
  const held = db.getSession("bounded-hold")!;
  assert.deepEqual(held.queueHold, queueHold);
  assert.match(held.holds?.[0]?.recoveryAction ?? "", /If it is still running at 1970-01-01T01:00Z, Wollipog ends it, records it as killed/u);
  assert.match(held.holds?.[0]?.recoveryAction ?? "", /Do not restart the session to get past this hold/u);
  assert.doesNotMatch(held.holds?.[0]?.recoveryAction ?? "", /restart_session/u);

  // An end before the hold began is not a bound; the hold is unreadable rather than misreported.
  db.createSessionFromSnapshot(snapshot({
    id: "backwards-hold", status: "queued", queueHold: { ...queueHold, endsAt: 4_999 },
  }), "runner-1", 6_000);
  assert.equal(db.getSession("backwards-hold")!.queueHold, undefined);
});

test("a queue hold keeps the runner's word that one job can be stopped (#1780)", () => {
  const db = withRunner();
  const queueHold = {
    kind: "worktree_rebind" as const, holdId: "worktree-rebind:5000", since: 5_000, target: "/w/next",
    queuedPrompts: 1, unfinishedBackgroundJobs: 1, canStopJobs: true as const,
  };
  db.createSessionFromSnapshot(snapshot({ id: "stoppable-hold", status: "queued", queueHold }), "runner-1", 6_000);
  const held = db.getSession("stoppable-hold")!;
  assert.deepEqual(held.queueHold, queueHold);
  assert.match(held.holds?.[0]?.recoveryAction ?? "", /stop_background_job/u);
  db.createSessionFromSnapshot(snapshot({
    id: "not-stoppable-hold", status: "queued", queueHold: { ...queueHold, canStopJobs: "yes" as never },
  }), "runner-1", 6_000);
  assert.equal(db.getSession("not-stoppable-hold")!.queueHold?.canStopJobs, undefined, "only an exact true is kept");
});

test("a queue hold keeps the runner's word that it can be released now (#3752)", () => {
  const db = withRunner();
  const queueHold = {
    kind: "provider_account_switch" as const, holdId: "provider-account-switch:5000", since: 5_000, target: "Work",
    queuedPrompts: 2, unfinishedBackgroundJobs: 1, canRelease: true as const,
  };
  db.createSessionFromSnapshot(snapshot({ id: "releasable-hold", status: "queued", queueHold }), "runner-1", 6_000);
  const held = db.getSession("releasable-hold")!;
  assert.deepEqual(held.queueHold, queueHold);
  assert.match(held.holds?.[0]?.recoveryAction ?? "", /release_queue_hold \(hold provider-account-switch:5000\)/u);
  db.createSessionFromSnapshot(snapshot({
    id: "not-releasable-hold", status: "queued", queueHold: { ...queueHold, canRelease: "yes" as never },
  }), "runner-1", 6_000);
  const unreleasable = db.getSession("not-releasable-hold")!;
  assert.equal(unreleasable.queueHold?.canRelease, undefined, "only an exact true is kept");
  assert.doesNotMatch(unreleasable.holds?.[0]?.recoveryAction ?? "", /release_queue_hold/u);
});

test("a queue hold keeps the unlisted work it waits on, dropping malformed entries (#3752)", () => {
  const db = withRunner();
  const unlistedJobs = [{ id: "tool:toolu_watch", kind: "provisional" as const }, { id: "b5p3g2lyb", kind: "unregistered" as const }];
  const queueHold = {
    kind: "worktree_rebind" as const, holdId: "worktree-rebind:5000", since: 5_000, target: "/w/next",
    queuedPrompts: 1, unfinishedBackgroundJobs: 2, unlistedJobs,
  };
  db.createSessionFromSnapshot(snapshot({ id: "unlisted-hold", status: "queued", queueHold }), "runner-1", 6_000);
  const held = db.getSession("unlisted-hold")!;
  assert.deepEqual(held.queueHold?.unlistedJobs, unlistedJobs);
  assert.match(held.holds?.[0]?.reason ?? "", /none of which Background Work lists\.$/u);
  db.createSessionFromSnapshot(snapshot({
    id: "malformed-unlisted-hold", status: "queued",
    queueHold: { ...queueHold, unlistedJobs: [{ id: "", kind: "provisional" }, { id: "x", kind: "other" }, unlistedJobs[0]] as never },
  }), "runner-1", 6_000);
  const malformed = db.getSession("malformed-unlisted-hold")!;
  assert.equal(malformed.queueHold?.holdId, "worktree-rebind:5000", "the hold itself is kept");
  assert.deepEqual(malformed.queueHold?.unlistedJobs, [unlistedJobs[0]]);
});

test("unlisted hold start times and full count survive storage (#3894)", () => {
  const db = withRunner();
  const queueHold = {
    kind: "worktree_rebind" as const, holdId: "times", since: 5000, target: "/w/next",
    queuedPrompts: 1, unfinishedBackgroundJobs: 25, unlistedJobCount: 25,
    oldestUnfinishedJob: { launchType: "unregistered" as const, startedAt: 1000 },
    unlistedJobs: Array.from({ length: 20 }, (_, i) => ({ id: `task-${i}`, kind: "provisional" as const, startedAt: 2000 + i })),
  };
  db.createSessionFromSnapshot(snapshot({ id: "times", status: "queued", queueHold }), "runner-1", 6000);
  assert.deepEqual(db.getSession("times")!.queueHold, queueHold);
  assert.match(db.getSession("times")!.holds![0]!.reason, /an unregistered task started at/u);
  assert.match(db.getSession("times")!.holds![0]!.reason, /none of which Background Work lists/u);
});

test("a queue hold keeps the runner's word that a restart keeps the queue (#1779)", () => {
  const db = withRunner();
  const queueHold = {
    kind: "worktree_rebind" as const, holdId: "worktree-rebind:5000", since: 5_000, target: "/w/next",
    queuedPrompts: 1, unfinishedBackgroundJobs: 1, restartKeepsQueue: true as const,
  };
  db.createSessionFromSnapshot(snapshot({ id: "keeping-hold", status: "queued", queueHold }), "runner-1", 6_000);
  const held = db.getSession("keeping-hold")!;
  assert.deepEqual(held.queueHold, queueHold);
  assert.match(held.holds?.[0]?.recoveryAction ?? "", /the queued message is kept and runs after the restart/u);
  db.createSessionFromSnapshot(snapshot({
    id: "discarding-hold", status: "queued", queueHold: { ...queueHold, restartKeepsQueue: "yes" as never },
  }), "runner-1", 6_000);
  const discarding = db.getSession("discarding-hold")!;
  assert.equal(discarding.queueHold?.restartKeepsQueue, undefined, "only an exact true is kept");
  assert.match(discarding.holds?.[0]?.recoveryAction ?? "", /the queued message is discarded and must be sent again/u);
});

test("snapshot residuals and indexed source coverage prevent cold-history and replay double counting", () => {
  const db = withRunner();
  db.createSessionFromSnapshot(snapshot({
    id: "usage-history", historyEpoch: 7, seq: 2, tokensIn: 10, tokensOut: 4, costUsd: 1,
  }), "runner-1", 2_000);

  const cold = db.appendHydratedPage(
    "usage-history",
    { afterSeq: 0, historyEpoch: 7, eventEpoch: 0 },
    [
      { seq: 1, ts: 100, payload: { kind: "token_usage", inputTokens: 10, outputTokens: 4, costUsd: 1 } },
      { seq: 2, ts: 101, payload: { kind: "agent_message", text: "already covered" } },
    ],
  );
  assert.equal(cold.applied, true);
  let usage = db.queryUsageAggregation(localOwner(), { since: 0, through: 10_000, granularity: "hour" });
  assert.deepEqual(usage.totals, usageAmount({ inputTokens: 10, outputTokens: 4, costUsd: 1 }));

  db.reconcileRunnerHistory("usage-history", 7, 3);
  db.appendHydratedPage(
    "usage-history",
    { afterSeq: 2, historyEpoch: 7, eventEpoch: 0 },
    [{ seq: 3, ts: 3_000, payload: { kind: "token_usage", inputTokens: 5, outputTokens: 1, costUsd: 0.5 } }],
  );
  db.updateSessionFromSnapshot("usage-history", snapshot({
    id: "usage-history", historyEpoch: 7, seq: 3, tokensIn: 15, tokensOut: 5, costUsd: 1.5,
  }), 4_000);
  db.updateSessionFromSnapshot("usage-history", snapshot({
    id: "usage-history", historyEpoch: 7, seq: 3, tokensIn: 12, tokensOut: 4, costUsd: 1,
  }), 4_100);
  db.updateSessionFromSnapshot("usage-history", snapshot({
    id: "usage-history", historyEpoch: 7, seq: 3, tokensIn: 20, tokensOut: 6, costUsd: 2,
  }), 5_000);

  usage = db.queryUsageAggregation(localOwner(), { since: 0, through: 10_000, granularity: "hour" });
  assert.deepEqual(usage.totals, usageAmount({ inputTokens: 20, outputTokens: 6, costUsd: 2 }));
  assert.equal(db.getSession("usage-history")!.costUsd, 2, "a stale lower snapshot cannot roll the session back");

  db.updateSessionFromSnapshot("usage-history", snapshot({
    id: "usage-history", historyEpoch: 8, seq: 1, tokensIn: 20, tokensOut: 6, costUsd: 2,
  }), 6_000);
  db.appendHydratedPage(
    "usage-history",
    { afterSeq: 0, historyEpoch: 8, eventEpoch: 1 },
    [{ seq: 1, ts: 50, payload: { kind: "token_usage", inputTokens: 20, outputTokens: 6, costUsd: 2 } }],
  );
  usage = db.queryUsageAggregation(localOwner(), { since: 0, through: 10_000, granularity: "hour" });
  assert.deepEqual(usage.totals, usageAmount({ inputTokens: 20, outputTokens: 6, costUsd: 2 }), "reissued history in a new epoch is covered by the snapshot");
});

test("the first known history epoch preserves legacy coverage and accrues its first uncovered event", () => {
  const db = withRunner();
  db.createSessionFromSnapshot(snapshot({
    id: "usage-adopt", historyEpoch: undefined, seq: 1, tokensIn: 10, costUsd: 1,
  }), "runner-1", 1_000);
  db.raw().prepare("UPDATE sessions SET runner_history_epoch=7, hydrated_seq=1, runner_history_tail_seq=2 WHERE id='usage-adopt'").run();
  const applied = db.appendHydratedPage(
    "usage-adopt",
    { afterSeq: 1, historyEpoch: 7, eventEpoch: 0 },
    [{ seq: 2, ts: 2_000, payload: { kind: "token_usage", inputTokens: 5, costUsd: 0.5 } }],
  );
  assert.equal(applied.applied, true);
  const usage = db.queryUsageAggregation(localOwner(), { since: 0, through: 10_000, granularity: "hour" });
  assert.deepEqual(usage.totals, usageAmount({ inputTokens: 15, outputTokens: 0, costUsd: 1.5 }));
});

test("legacy unknown-epoch hydration cannot claim a known generation was replaced", () => {
  const db = withRunner();
  db.createSessionFromSnapshot(snapshot({
    id: "usage-downgrade", historyEpoch: 7, seq: 1, tokensIn: 10, costUsd: 1,
  }), "runner-1", 1_000);
  db.appendEvent(
    "usage-downgrade",
    { kind: "token_usage", inputTokens: 5, costUsd: 0.5 },
    2_000,
    { accrueUsage: true, runnerSeq: 2, historyEpoch: null },
  );
  const usage = db.queryUsageAggregation(localOwner(), { since: 0, through: 10_000, granularity: "hour" });
  assert.deepEqual(usage.totals, usageAmount({ inputTokens: 15, outputTokens: 0, costUsd: 1.5 }));
});

test("a page-first replacement epoch covers the whole replay page before usage accounting", () => {
  const db = withRunner();
  db.createSessionFromSnapshot(snapshot({
    id: "usage-page-first-reset", historyEpoch: 7, seq: 2, tokensIn: 10, costUsd: 1,
  }), "runner-1", 1_000);
  db.reconcileRunnerHistory("usage-page-first-reset", 8, 2);
  const applied = db.appendHydratedPage(
    "usage-page-first-reset",
    { afterSeq: 0, historyEpoch: 8, eventEpoch: 1 },
    [
      { seq: 1, ts: 2_000, payload: { kind: "token_usage", inputTokens: 6, costUsd: 0.6 } },
      { seq: 2, ts: 2_001, payload: { kind: "token_usage", inputTokens: 4, costUsd: 0.4 } },
    ],
  );
  assert.equal(applied.applied, true);
  const usage = db.queryUsageAggregation(localOwner(), { since: 0, through: 10_000, granularity: "hour" });
  assert.deepEqual(usage.totals, usageAmount({ inputTokens: 10, outputTokens: 0, costUsd: 1 }));
  assert.equal(db.getSession("usage-page-first-reset")!.costUsd, 1);
});

test("a page-first replacement epoch closes a live Claude window it never charges (#3112)", () => {
  const db = withRunner();
  db.createSessionFromSnapshot(snapshot({ id: "live-page-reset", historyEpoch: 7, seq: 0 }), "runner-1", 1_000);
  db.appendEvent("live-page-reset", { kind: "token_usage", model: "claude-unrated", inputTokens: 10, outputTokens: 5,
    liveUsage: "provisional" }, 1_500, { accrueUsage: true });
  assert.equal(db.sessionLiveUsageUnpriced("live-page-reset"), true);
  assert.equal(db.getSession("live-page-reset")!.liveUsage?.tokensIn, 10);
  db.reconcileRunnerHistory("live-page-reset", 8, 1);
  db.appendHydratedPage("live-page-reset", { afterSeq: 0, historyEpoch: 8, eventEpoch: 1 },
    [{ seq: 1, ts: 2_000, payload: { kind: "token_usage", liveUsage: "settled" } }]);
  assert.equal(db.sessionLiveUsageUnpriced("live-page-reset"), false, "a stale unpriced mark would keep tripping cost_unpriced");
  assert.equal(db.getSession("live-page-reset")!.liveUsage, undefined);
});

test("retention rolls hourly usage into UTC days before deletion and late rows remain idempotent", () => {
  const db = withRunner();
  assert.throws(() => db.setUsageRetentionPolicy("org_personal", { hourlyDays: 7.5, dailyDays: 30 }), /hourlyDays/);
  db.createSession(newSession());
  const day = 86_400_000;
  const now = 40 * day;
  db.appendEvent("sess-1", { kind: "token_usage", inputTokens: 3, costUsd: 0.125001 }, 10 * day + 3_599_999, { accrueUsage: true });
  db.appendEvent("sess-1", { kind: "token_usage", outputTokens: 4, costUsd: 0.25 }, 10 * day + 3_600_000, { accrueUsage: true });
  db.setUsageRetentionPolicy("org_personal", { hourlyDays: 1, dailyDays: 30 }, now);
  assert.equal(db.raw().prepare("SELECT COUNT(*) AS count FROM usage_hourly").get()!.count, 0);
  assert.equal(db.raw().prepare("SELECT COUNT(*) AS count FROM usage_daily").get()!.count, 1, "both UTC hours roll into one day");

  db.appendEvent("sess-1", { kind: "token_usage", inputTokens: 2, costUsd: 0.000001 }, 10 * day + 7_200_000, { accrueUsage: true });
  let usage = db.queryUsageAggregation(localOwner(), { since: 9 * day, through: 11 * day, granularity: "day" });
  assert.deepEqual(usage.totals, usageAmount({ inputTokens: 5, outputTokens: 4, costUsd: 0.375002 }));
  db.maintainUsageAggregation(now, "org_personal");
  usage = db.queryUsageAggregation(localOwner(), { since: 9 * day, through: 11 * day, granularity: "day" });
  assert.deepEqual(usage.totals, usageAmount({ inputTokens: 5, outputTokens: 4, costUsd: 0.375002 }), "rerolling a late hour adds it once");
  const weekly = db.queryUsageAggregation(localOwner(), { since: 9 * day, through: 11 * day, granularity: "week" });
  assert.deepEqual(weekly.totals, usage.totals, "weekly queries retain daily provenance and totals");
  assert.equal(weekly.hourlyDataAvailable, false, "the response disables hours that were already rolled up");
  assert.equal(db.listEvents("sess-1").length, 3, "aggregate retention never touches transcripts");
  assert.equal(db.getSession("sess-1")!.costUsd, 0.375002, "aggregate retention never changes session budget totals");

  db.setUsageRetentionPolicy("org_personal", { hourlyDays: 30, dailyDays: 30 }, now);
  assert.throws(
    () => db.queryUsageAggregation(localOwner(), { since: 9 * day, through: 11 * day, granularity: "hour" }),
    /choose day or week/,
    "rolled rows are never silently presented at a different granularity",
  );
});

test("runner timestamps cannot trigger retention maintenance for another organization", () => {
  const db = withRunner();
  db.createSession(newSession());
  const currentDay = Math.floor(Date.now() / 86_400_000) * 86_400_000;
  db.raw().prepare("INSERT INTO usage_retention_policy VALUES ('org_other', 1, 30, ?, ?)").run(currentDay - 86_400_000, Date.now());
  db.raw().prepare(
    `INSERT INTO usage_daily
       (bucket_ts, organization_id, owner_kind, owner_id, runner_id, workspace_id, agent_id, driver, model,
        input_tokens, output_tokens, cost_microusd)
     VALUES (?, 'org_other', 'organization', 'org_other', 'other-runner', '', '', 'acp', '', 1, 0, 1)`,
  ).run(currentDay - 86_400_000);
  const farFuture = Date.now() + 10 * 365 * 86_400_000;
  db.appendEvent("sess-1", { kind: "token_usage", inputTokens: 1 }, farFuture, { accrueUsage: true });
  assert.throws(() => db.appendHydratedPage(
    "sess-1",
    { afterSeq: 0, historyEpoch: 1, eventEpoch: 0 },
    [{ seq: 2, ts: farFuture, payload: { kind: "agent_message", text: "invalid gap" } }],
  ), /contiguous/);
  assert.equal(db.raw().prepare("SELECT COUNT(*) AS count FROM usage_daily WHERE organization_id='org_other'").get()!.count, 1);
});

test("daily pruning advances the advertised aggregate coverage frontier", () => {
  const db = withRunner();
  const day = 86_400_000;
  const now = Date.now();
  db.raw().prepare("UPDATE usage_retention_policy SET coverage_started_at=? WHERE organization_id='org_personal'")
    .run(now - 200 * day);
  db.raw().prepare(
    `INSERT INTO usage_daily
       (bucket_ts, organization_id, owner_kind, owner_id, runner_id, workspace_id, agent_id, driver, model,
        input_tokens, output_tokens, cost_microusd)
     VALUES (?, 'org_personal', 'organization', 'org_personal', 'runner-1', '', '', 'acp', '', 1, 0, 1)`,
  ).run(Math.floor((now - 100 * day) / day) * day);
  db.setUsageRetentionPolicy("org_personal", { hourlyDays: 7, dailyDays: 30 }, now);
  const shortened = db.getUsageRetentionPolicy("org_personal");
  assert.ok(shortened.coverageStartedAt >= Math.floor((now - 30 * day) / day) * day);
  db.setUsageRetentionPolicy("org_personal", { hourlyDays: 30, dailyDays: 365 }, now + 1);
  assert.equal(db.getUsageRetentionPolicy("org_personal").coverageStartedAt, shortened.coverageStartedAt,
    "re-expansion cannot advertise data that shortening permanently deleted");
});

test("usage migration seeds an unbucketed lifetime baseline exactly once", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-usage-baseline-"));
  const file = join(root, "control-plane.db");
  try {
    const initial = ControlPlaneDb.open(file);
    initial.registerRunner(meta(), 500);
    initial.createSession(newSession());
    initial.raw().prepare("UPDATE sessions SET input_tokens=100, output_tokens=20, cost_usd=3.25 WHERE id='sess-1'").run();
    // Model a pre-feature database at cutover: usage tables exist only because this test runs the
    // current schema, so remove the marker/state the upgrader would not have seen yet.
    initial.raw().prepare("DELETE FROM usage_session_state").run();
    initial.raw().prepare("DELETE FROM usage_aggregation_meta").run();
    initial.raw().prepare("DELETE FROM usage_retention_policy").run();
    initial.close();

    const upgraded = ControlPlaneDb.open(file);
    let usage = upgraded.queryUsageAggregation(localOwner(), { since: 0, through: Date.now() + 1, granularity: "hour" });
    assert.deepEqual(usage.totals, usageAmount({ inputTokens: 0, outputTokens: 0, costUsd: 0 }), "lifetime totals are not fabricated into a historical bucket");
    upgraded.updateSessionFromSnapshot("sess-1", snapshot({
      id: "sess-1", tokensIn: 100, tokensOut: 20, costUsd: 3.25, seq: 4,
    }), Date.now());
    usage = upgraded.queryUsageAggregation(localOwner(), { since: 0, through: Date.now() + 1, granularity: "hour" });
    assert.deepEqual(usage.totals, usageAmount({ inputTokens: 0, outputTokens: 0, costUsd: 0 }), "the first matching reconnect cannot charge the baseline again");
    upgraded.updateSessionFromSnapshot("sess-1", snapshot({
      id: "sess-1", tokensIn: 105, tokensOut: 22, costUsd: 3.5, seq: 5,
    }), Date.now());
    usage = upgraded.queryUsageAggregation(localOwner(), { since: 0, through: Date.now() + 1, granularity: "hour" });
    assert.deepEqual(usage.totals, usageAmount({ inputTokens: 5, outputTokens: 2, costUsd: 0.25 }));
    upgraded.close();

    const reopened = ControlPlaneDb.open(file);
    reopened.updateSessionFromSnapshot("sess-1", snapshot({
      id: "sess-1", tokensIn: 105, tokensOut: 22, costUsd: 3.5, seq: 5,
    }), Date.now());
    usage = reopened.queryUsageAggregation(localOwner(), { since: 0, through: Date.now() + 1, granularity: "hour" });
    assert.deepEqual(usage.totals, usageAmount({ inputTokens: 5, outputTokens: 2, costUsd: 0.25 }), "reopen does not silently re-baseline or duplicate usage");
    reopened.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/* ----------------------------- Sessions -------------------------------- */

test("typed workflow decisions preserve their exact approval snapshot across a database restart", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-workflow-decision-restart-"));
  const file = join(root, "control-plane.db");
  try {
    const initial = ControlPlaneDb.open(file);
    initial.registerRunner(meta(), 500, PROTOCOL_VERSION);
    initial.createSession(newSession({ id: "parent" }));
    initial.createSession(newSession({ id: "child", parentSessionId: "parent" }));
    const snapshot = {
      category: "ui_evidence_approval" as const,
      evidence: [{ evidenceId: "desktop-after", uri: "https://evidence.example/after.png", sha256: "a".repeat(64) }],
    };
    const created = initial.createWorkflowDecision({
      requestId: "ui-review", occurrenceId: "workflow-ui-review", sessionId: "child",
      controllingSessionId: "parent", category: "ui_evidence_approval", resourceKey: "pr-1094-ui",
      resourceSnapshot: snapshot, resourceDigest: "b".repeat(64), policyRevision: 3,
      authority: "human", createdAt: 1_000,
    });
    assert.ok(created && !created.replay);
    assert.ok(initial.resolveWorkflowDecision(
      "workflow-ui-review", "human", "approved", 2_000, undefined, ["desktop-after"], "c".repeat(64),
    ));
    initial.close();

    const reopened = ControlPlaneDb.open(file);
    const decision = reopened.workflowDecisionByOccurrence("workflow-ui-review");
    assert.deepEqual(decision?.resourceSnapshot, snapshot);
    assert.equal(decision?.status, "approved");
    assert.deepEqual(decision?.evidenceReviewed, ["desktop-after"]);
    assert.equal(decision?.policyRevision, 3);
    assert.equal(decision?.resourceDigest, "b".repeat(64));
    assert.equal(reopened.consumeWorkflowDecision("workflow-ui-review", 3_000)?.status, "consumed");
    reopened.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("#4301 superseded closure approvals retain their actor and approval time across restart", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-closure-approval-"));
  const file = join(root, "control-plane.db");
  try {
    const db = ControlPlaneDb.open(file);
    db.registerRunner(meta(), 500, PROTOCOL_VERSION);
    db.createSession(newSession({ id: "parent" }));
    const snapshot: WorkflowDecisionView["resourceSnapshot"] = { category: "issue_closure", repository: "team/repo", issue: 100,
      title: "Task", url: "https://github.com/team/repo/issues/100", forgeDigest: "a".repeat(64), openPullRequests: [],
      reason: "completed", explanation: "Delivered", evidence: ["Merged"], activeChildren: [], excludedChildren: [] };
    const create = (n: number) => db.createWorkflowDecision({ requestId: `closure-${n}`, occurrenceId: `closure-${n}`,
      sessionId: "parent", controllingSessionId: "parent", category: "issue_closure", resourceKey: "issue_closure:team/repo#100",
      resourceSnapshot: snapshot, resourceDigest: "b".repeat(64), policyRevision: 1, authority: "human", createdAt: n * 1000 });
    assert.ok(create(1));
    const actor = { kind: "human" as const, id: "owner" };
    assert.ok(db.resolveWorkflowDecision("closure-1", "human", "approved", 1500,
      undefined, undefined, undefined, undefined, false, undefined, undefined, actor));
    // Exercise the storage supersession path directly, including legacy/internal callers. The
    // public service refuses an approved re-request instead of reaching this path.
    assert.ok(create(2));
    db.close();
    const reopened = ControlPlaneDb.open(file);
    try {
      const old = reopened.workflowDecisionByOccurrence("closure-1")!;
      assert.equal(old.status, "superseded");
      assert.equal(old.supersededBy, "closure-2");
      assert.equal(old.resolvedAt, 1500);
      assert.deepEqual(old.approval, { actor, at: 1500 });
    } finally { reopened.close(); }
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("resolving a decision records its resume as owed in the same write only when asked (#1759)", () => {
  const db = ControlPlaneDb.open(":memory:");
  try {
    db.registerRunner(meta(), 500, PROTOCOL_VERSION);
    db.createSession(newSession({ id: "parent" }));
    db.createSession(newSession({ id: "child", parentSessionId: "parent" }));
    const snapshot = {
      category: "pr_merge" as const, repository: "picoduck/wollipog", pullRequest: 1759,
      headSha: "a".repeat(40), reviewResult: "merge" as const,
      requiredChecks: { headSha: "a".repeat(40), status: "passed" as const, checkedAt: 1,
        checks: [{ name: "Required", state: "passed" as const }] },
    };
    const create = (suffix: string) => assert.ok(db.createWorkflowDecision({
      requestId: `merge-${suffix}`, occurrenceId: `workflow-${suffix}`, sessionId: "child",
      controllingSessionId: "parent", category: "pr_merge", resourceKey: `picoduck/wollipog#${suffix}`,
      resourceSnapshot: snapshot, resourceDigest: "b".repeat(64), policyRevision: 3,
      authority: "orchestrator", createdAt: 1_000,
    }));
    const resume = (occurrenceId: string) => ({ ...(db.raw().prepare(
      "SELECT resume_state, resume_command_id, resume_updated_at FROM workflow_decisions WHERE occurrence_id=?",
    ).get(occurrenceId) as { resume_state: string | null; resume_command_id: string | null; resume_updated_at: number | null }) });

    // Owed: the resolving statement itself records the held resume, so no later write is needed
    // for the resume to exist.
    create("owed");
    const owed = db.resolveWorkflowDecision("workflow-owed", "orchestrator", "approved", 2_000,
      undefined, undefined, undefined, "Land it.", true);
    assert.equal(owed?.status, "approved");
    assert.equal(owed?.childMessage, "Land it.");
    assert.deepEqual(resume("workflow-owed"), { resume_state: "held", resume_command_id: null, resume_updated_at: 2_000 });
    assert.deepEqual(db.heldWorkflowDecisionResumes("child").map((held) => held.occurrenceId), ["workflow-owed"]);
    assert.deepEqual(db.sessionsWithHeldWorkflowDecisionResumes(), ["child"]);
    // Staging claims it exactly as a recovery-held resume is claimed.
    const staged = db.stageWorkflowDecisionResume({
      occurrenceId: "workflow-owed", from: "held",
      command: {
        commandId: "prompt_owed", sessionId: "child", runnerId: "runner-1", payloadJson: "{}",
        payloadSha256: "0".repeat(64), expiresAt: 60_000, now: 3_000,
      },
    });
    assert.deepEqual(resume("workflow-owed"), { resume_state: "delivering", resume_command_id: staged.commandId, resume_updated_at: 3_000 });

    // Not owed (an older runner keeps the ordinary prompt): the resume columns stay untouched.
    create("plain");
    assert.equal(db.resolveWorkflowDecision("workflow-plain", "orchestrator", "denied", 4_000)?.status, "denied");
    assert.deepEqual(resume("workflow-plain"), { resume_state: null, resume_command_id: null, resume_updated_at: null });

    // A decision that is no longer pending is not resolved, and owes nothing.
    assert.equal(db.resolveWorkflowDecision("workflow-plain", "orchestrator", "approved", 5_000,
      undefined, undefined, undefined, undefined, true), null);
    assert.deepEqual(resume("workflow-plain"), { resume_state: null, resume_command_id: null, resume_updated_at: null });
  } finally {
    db.close();
  }
});

test("PR merge action admission stays durable and consumes only its matching digest", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-workflow-action-restart-"));
  const file = join(root, "control-plane.db");
  try {
    const initial = ControlPlaneDb.open(file);
    initial.registerRunner(meta(), 500, PROTOCOL_VERSION);
    initial.createSession(newSession({ id: "parent" }));
    initial.createSession(newSession({ id: "child", parentSessionId: "parent" }));
    const snapshot = {
      category: "pr_merge" as const, repository: "picoduck/wollipog", pullRequest: 42,
      headSha: "a".repeat(40), reviewResult: "merge" as const,
      requiredChecks: { headSha: "a".repeat(40), status: "passed" as const, checkedAt: 1,
        checks: [{ name: "Required", state: "passed" as const }] },
    };
    assert.ok(initial.createWorkflowDecision({
      requestId: "merge-42", occurrenceId: "workflow-merge-42", sessionId: "child",
      controllingSessionId: "parent", category: "pr_merge", resourceKey: "picoduck/wollipog#42",
      resourceSnapshot: snapshot, resourceDigest: "b".repeat(64), policyRevision: 3,
      authority: "orchestrator", createdAt: 1_000,
    }));
    assert.ok(initial.resolveWorkflowDecision("workflow-merge-42", "orchestrator", "approved", 2_000));
    const admission = {
      kind: "pr_merge_enqueue" as const,
      command: `gh pr merge https://github.com/picoduck/wollipog/pull/42 --squash --match-head-commit ${snapshot.headSha}`,
      commandDigest: "c".repeat(64),
      armedAt: 3_000,
      armedAfterEventSeq: 7,
      sessionTurnId: "session-turn-42",
      providerTurnId: "turn-42",
      providerThreadId: "thread-42",
      runnerHistoryEpoch: 3,
    };
    assert.equal(initial.armWorkflowDecisionAction("workflow-merge-42", admission)?.status, "approved");
    initial.close();

    const reopened = ControlPlaneDb.open(file);
    assert.deepEqual(reopened.workflowDecisionByOccurrence("workflow-merge-42")?.actionAdmission, admission);
    assert.equal(reopened.consumeWorkflowDecisionAction(
      "workflow-merge-42", "d".repeat(64), 4_000,
    ), null, "a mismatched command digest cannot consume the grant");
    assert.equal(reopened.workflowDecisionByOccurrence("workflow-merge-42")?.status, "approved");
    assert.equal(reopened.consumeWorkflowDecisionAction(
      "workflow-merge-42", admission.commandDigest, 5_000,
    )?.status, "consumed");
    reopened.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("action invocation correlation uses runner order when an older item reaches the control plane late", () => {
  const db = ControlPlaneDb.open(":memory:");
  try {
    db.registerRunner(meta(), 500, PROTOCOL_VERSION);
    db.createSession(newSession({ id: "parent" }));
    db.createSession(newSession({ id: "child", parentSessionId: "parent" }));
    db.reconcileRunnerHistory("child", 0, 0);
    const boundary = 2;
    db.appendEvent("child", {
      kind: "workflow_action_admission_armed", occurrenceId: "workflow-1",
      commandDigest: "a".repeat(64), sessionTurnId: "session-turn-1", providerTurnId: "turn-1",
    }, 1_000, { runnerSeq: boundary, historyEpoch: 0 });
    db.appendEvent("child", { kind: "agent_thought", text: "control-plane-only interleave" }, 1_500);
    db.appendEvent("child", {
      kind: "tool_call", toolCallId: "stale", title: "Run", toolKind: "execute", status: "in_progress",
    }, 1_750, { runnerSeq: 1, historyEpoch: 0 });
    db.appendEvent("child", {
      kind: "tool_call", toolCallId: "fresh", title: "Run", toolKind: "execute", status: "in_progress",
    }, 2_000, { runnerSeq: 3, historyEpoch: 0 });
    assert.equal(db.isActiveRootToolCallStartedAfterRunnerSeq("child", "stale", boundary), false);
    assert.equal(db.isActiveRootToolCallStartedAfterRunnerSeq("child", "fresh", boundary), true);
    db.appendEvent("child", {
      kind: "tool_call_update", toolCallId: "fresh", status: "completed",
    }, 3_000, { runnerSeq: 4, historyEpoch: 0 });
    assert.equal(db.isActiveRootToolCallStartedAfterRunnerSeq("child", "fresh", boundary), false,
      "a completed item is no longer an active invocation");
    db.appendEvent("child", {
      kind: "tool_call", toolCallId: "nested", title: "Run", toolKind: "execute", status: "in_progress",
      parentToolUseId: "parent-tool",
    }, 4_000, { runnerSeq: 5, historyEpoch: 0 });
    assert.equal(db.isActiveRootToolCallStartedAfterRunnerSeq("child", "nested", boundary), false,
      "a subagent item cannot correlate a root action admission");
  } finally {
    db.close();
  }
});

test("provider action receipt claims survive restart and cannot consume a re-armed command", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-workflow-receipt-replay-"));
  const file = join(root, "control-plane.db");
  const commandDigest = "c".repeat(64);
  const receiptDigest = "e".repeat(64);
  const createDecision = (db: ControlPlaneDb, suffix: string, createdAt: number) => {
    assert.ok(db.createWorkflowDecision({
      requestId: `merge-${suffix}`, occurrenceId: `workflow-${suffix}`, sessionId: "child",
      controllingSessionId: "parent", category: "pr_merge", resourceKey: `repo#${suffix}`,
      resourceSnapshot: { marker: suffix } as unknown as WorkflowDecisionView["resourceSnapshot"],
      resourceDigest: "b".repeat(64), policyRevision: 3, authority: "orchestrator", createdAt,
    }));
    assert.ok(db.resolveWorkflowDecision(`workflow-${suffix}`, "orchestrator", "approved", createdAt + 1));
    assert.ok(db.armWorkflowDecisionAction(`workflow-${suffix}`, {
      kind: "pr_merge_enqueue", command: "exact-command", commandDigest, armedAt: createdAt + 2,
    }));
  };
  try {
    const initial = ControlPlaneDb.open(file);
    initial.registerRunner(meta(), 500, PROTOCOL_VERSION);
    initial.createSession(newSession({ id: "parent" }));
    initial.createSession(newSession({ id: "child", parentSessionId: "parent" }));
    createDecision(initial, "first", 1_000);
    assert.equal(initial.consumeWorkflowDecisionActionWithReceipt(
      "child", "workflow-first", commandDigest, receiptDigest, 2_000,
    )?.status, "consumed");
    initial.close();

    const reopened = ControlPlaneDb.open(file);
    createDecision(reopened, "second", 3_000);
    assert.equal(reopened.consumeWorkflowDecisionActionWithReceipt(
      "child", "workflow-second", commandDigest, receiptDigest, 4_000,
    ), null, "the same provider invocation cannot consume a later identical command grant");
    assert.equal(reopened.workflowDecisionByOccurrence("workflow-second")?.status, "approved");
    reopened.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("campaign report verification and normalized follow-up deduplication survive a database restart", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-campaign-restart-"));
  const file = join(root, "control-plane.db");
  try {
    const initial = ControlPlaneDb.open(file);
    initial.registerRunner(meta(), 500, PROTOCOL_VERSION);
    initial.createSession(newSession({ id: "campaign", config: { permissionMode: "orchestrator" } }));
    initial.createSession(newSession({ id: "child", parentSessionId: "campaign" }));
    initial.updateSessionStatus("child", "idle", 999);
    initial.updateSessionStatus("campaign", "idle", 999); // A queued root is live work (#4146).
    const report = initial.appendEvent("child", {
      kind: "agent_message", text: "Final report", final: true,
    }, 1_000);
    initial.verifyCampaignChildReport("campaign", "child", report.seq, 1_001);
    const first = initial.recordCampaignFollowUp({
      campaignSessionId: "campaign", originSessionId: "child", repository: "picoduck/wollipog",
      title: "Persist Campaign State", followUpsMode: "recommend_only", now: 1_002,
    });
    const duplicate = initial.recordCampaignFollowUp({
      campaignSessionId: "campaign", originSessionId: "child", repository: "PICODUCK/WOLLIPOG",
      title: " persist   campaign state ", followUpsMode: "recommend_only", now: 1_003,
    });
    assert.equal(first.duplicate, false);
    assert.equal(duplicate.duplicate, true);
    initial.close();

    const reopened = ControlPlaneDb.open(file);
    assert.equal(reopened.campaignChildReportVerified("campaign", "child"), true);
    assert.equal(reopened.hasCompletedAgentReportAt("child", report.seq), true);
    assert.equal(reopened.campaignProjection("campaign")?.status, "verified_complete");
    assert.deepEqual(reopened.campaignProjection("campaign")?.followUps, { unique: 1, duplicates: 1 });
    reopened.updateSessionStatus("child", "running", 2_000);
    assert.equal(reopened.campaignChildReportVerified("campaign", "child"), false,
      "a retained child starting more work invalidates its prior verification");
    assert.equal(reopened.campaignProjection("campaign")?.status, "active");
    reopened.updateSessionStatus("child", "stopped", 2_001);
    assert.equal(reopened.campaignChildReportVerified("campaign", "child"), false,
      "ending resumed work without a new report cannot resurrect an old verification");
    assert.equal(reopened.campaignProjection("campaign")?.status, "stuck");
    reopened.updateSessionStatus("child", "idle", 2_002);
    const newerReport = reopened.appendEvent("child", {
      kind: "agent_message", text: "New final report", final: true,
    }, 2_003);
    assert.equal(reopened.campaignChildReportVerified("campaign", "child"), false,
      "a newer final response invalidates the stored exact report sequence");
    reopened.verifyCampaignChildReport("campaign", "child", newerReport.seq, 2_004);
    assert.equal(reopened.campaignChildReportVerified("campaign", "child"), true);
    assert.equal(reopened.campaignProjection("campaign")?.status, "verified_complete");
    reopened.appendEvent("child", { kind: "user_message", text: "Another assignment" }, 2_005);
    assert.equal(reopened.campaignChildReportVerified("campaign", "child"), false,
      "a later assignment invalidates verification even before lifecycle evidence arrives");
    reopened.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("verifications a nested Orchestrator recorded under its own id move to the root campaign on open (#1462)", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-nested-campaign-rekey-"));
  const file = join(root, "control-plane.db");
  try {
    const policy = resolveOrchestratorCampaignPolicy(DEFAULT_ORCHESTRATOR_DEFAULTS, "system_default");
    const initial = ControlPlaneDb.open(file);
    initial.registerRunner(meta(), 500, PROTOCOL_VERSION);
    initial.createSession(newSession({ id: "campaign", config: { permissionMode: "orchestrator" }, orchestratorPolicy: policy }));
    initial.createSession(newSession({ id: "nested", parentSessionId: "campaign",
      config: { permissionMode: "orchestrator" }, orchestratorPolicy: policy }));
    for (const id of ["grandchild", "reverified"]) {
      initial.createSession(newSession({ id, parentSessionId: "nested" }));
      initial.updateSessionStatus(id, "idle", 999);
    }
    initial.createSession(newSession({ id: "orphan", config: { permissionMode: "orchestrator" }, orchestratorPolicy: policy }));
    initial.createSession(newSession({ id: "orphan-child", parentSessionId: "orphan" }));
    initial.updateSessionStatus("orphan-child", "idle", 999);
    const grandchildReport = initial.appendEvent("grandchild", { kind: "agent_message", text: "Report", final: true }, 1_000);
    const staleReport = initial.appendEvent("reverified", { kind: "agent_message", text: "Old report", final: true }, 1_000);
    const orphanReport = initial.appendEvent("orphan-child", { kind: "agent_message", text: "Report", final: true }, 1_000);
    // The keys a pre-#1462 control plane wrote: the nested caller's own id.
    initial.verifyCampaignChildReport("nested", "grandchild", grandchildReport.seq, 1_001);
    initial.verifyCampaignChildReport("nested", "reverified", staleReport.seq, 1_001);
    const currentReport = initial.appendEvent("reverified", { kind: "agent_message", text: "New report", final: true }, 1_002);
    initial.verifyCampaignChildReport("campaign", "reverified", currentReport.seq, 1_003);
    initial.verifyCampaignChildReport("orphan", "orphan-child", orphanReport.seq, 1_001);
    // A cyclic ancestry the projection refuses keeps its row unreachable rather than inventing a root.
    initial.raw().prepare("UPDATE sessions SET parent_session_id='orphan-child' WHERE id='orphan'").run();
    assert.equal(initial.campaignChildReportVerified("campaign", "grandchild"), false);
    initial.close();

    const reopened = ControlPlaneDb.open(file);
    const rows = reopened.raw().prepare(
      `SELECT campaign_session_id, child_session_id, report_event_seq FROM orchestrator_campaign_child_reports
       ORDER BY child_session_id`,
    ).all();
    assert.deepEqual(rows.map((row) => ({ ...row })), [
      { campaign_session_id: "campaign", child_session_id: "grandchild", report_event_seq: grandchildReport.seq },
      { campaign_session_id: "orphan", child_session_id: "orphan-child", report_event_seq: orphanReport.seq },
      { campaign_session_id: "campaign", child_session_id: "reverified", report_event_seq: currentReport.seq },
    ], "nested rows move to the root, the later verification wins a conflict, refused ancestry is untouched");
    assert.equal(reopened.campaignChildReportVerified("campaign", "grandchild"), true);
    assert.equal(reopened.campaignChildReportVerified("campaign", "reverified"), true);
    assert.equal(reopened.campaignForVerifiedChild("grandchild"), "campaign");
    assert.equal(reopened.campaignForVerifiedChild("orphan-child"), null,
      "a row under a refused ancestry never names a campaign for cleanup");
    assert.equal(reopened.campaignProjection("campaign")?.children.verified, 2);
    reopened.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("campaign root resolution fails closed past its depth bound, so re-keying stays idempotent (#1462)", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-deep-campaign-rekey-"));
  const file = join(root, "control-plane.db");
  try {
    const policy = resolveOrchestratorCampaignPolicy(DEFAULT_ORCHESTRATOR_DEFAULTS, "system_default");
    const initial = ControlPlaneDb.open(file);
    initial.registerRunner(meta(), 500, PROTOCOL_VERSION);
    // 66 nested Orchestrators: the deepest is 65 hops below the root, past the 64-hop walk.
    for (let depth = 0; depth <= 65; depth += 1) {
      initial.createSession(newSession({
        id: `deep${depth}`, config: { permissionMode: "orchestrator" }, orchestratorPolicy: policy,
        ...(depth > 0 ? { parentSessionId: `deep${depth - 1}` } : {}),
      }));
    }
    initial.createSession(newSession({ id: "deep-child", parentSessionId: "deep65" }));
    initial.updateSessionStatus("deep-child", "idle", 999);
    const report = initial.appendEvent("deep-child", { kind: "agent_message", text: "Report", final: true }, 1_000);
    initial.verifyCampaignChildReport("deep65", "deep-child", report.seq, 1_001);
    assert.equal(initial.resolvedCampaignSessionId("deep65"), null,
      "a truncated walk names no root rather than an intermediate Orchestrator");
    assert.equal(initial.campaignProjection("deep65"), null);
    assert.equal(initial.resolvedCampaignSessionId("deep1"), "deep0", "a walk within the bound still resolves");
    initial.close();

    for (let open = 0; open < 2; open += 1) {
      const reopened = ControlPlaneDb.open(file);
      assert.deepEqual(reopened.raw().prepare(
        "SELECT campaign_session_id FROM orchestrator_campaign_child_reports WHERE child_session_id='deep-child'",
      ).all().map((row) => ({ ...row })), [{ campaign_session_id: "deep65" }],
      `open ${open + 1} leaves a row under a refused ancestry where it was`);
      reopened.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("verified campaign children survive an event cache reset without a history read", () => {
  const db = withRunner();
  try {
    db.registerRunner(meta(), 500, PROTOCOL_VERSION);
    db.createSession(newSession({ id: "campaign", config: { permissionMode: "orchestrator" },
      orchestratorPolicy: resolveOrchestratorCampaignPolicy(DEFAULT_ORCHESTRATOR_DEFAULTS, "system_default"),
    }));
    db.createSession(newSession({ id: "child", parentSessionId: "campaign" }));
    db.updateSessionStatus("child", "idle", 999);
    db.updateSessionStatus("campaign", "idle", 999); // A queued root is live work (#4146).
    db.reconcileRunnerHistory("child", 1, 1);
    const report = db.appendEvent("child", {
      kind: "agent_message", text: "Final report", final: true,
    }, 1_000, { runnerSeq: 1, historyEpoch: 1 });
    db.verifyCampaignChildReport("campaign", "child", report.seq, 1_001);
    assert.equal(db.campaignProjection("campaign")?.children.verified, 1);
    db.reconcileRunnerHistory("child", 2, 1);
    assert.deepEqual(db.listEvents("child"), []);
    assert.equal(db.campaignProjection("campaign")?.children.verified, 1);
    assert.equal(db.campaignProjection("campaign")?.status, "verified_complete");
  } finally {
    db.close();
  }
});

test("a Full Control root's summary carries its campaign status, identical to the projection, in both directions (#2940)", () => {
  const db = withRunner();
  try {
    db.registerRunner(meta(), 500, PROTOCOL_VERSION);
    const userId = db.localIdentityContext().userId;
    const policy = resolveOrchestratorCampaignPolicy(DEFAULT_ORCHESTRATOR_DEFAULTS, "system_default");
    policy.behavior.completion = "retain";
    policy.issueScope = { repository: "owner/repo", issueNumbers: [12], revision: 1, authorizedByUserId: userId, authorizedAt: 1 };
    policy.issueNumbers = [12];
    db.createSession(newSession({ id: "campaign", role: "orchestrator", config: { permissionMode: "orchestrator" }, orchestratorPolicy: policy,
      parentControlPolicy: { decisions: { ...DEFAULT_ORCHESTRATOR_DEFAULTS.delegation.decisions } } }));
    db.createSession(newSession({ id: "custom", role: "orchestrator", config: { permissionMode: "orchestrator" }, orchestratorPolicy: policy }));
    assert.equal(db.updateSessionCampaignControl("campaign", { mode: "full_control", boundary: { version: 1, revision: 2, issueScopeRevision: 1,
      repository: "owner/repo", objective: "Deliver #12", authorizedByUserId: userId, authorizedAt: 2,
      operations: ["implementation_question"], delegatablePolicyIds: [] } }, 1, 2), true);
    db.createSession(newSession({ id: "child", parentSessionId: "campaign" }));
    db.updateSessionStatus("child", "idle", 999);
    db.updateSessionStatus("campaign", "idle", 999); // A queued root is live work (#4146).
    const report = db.appendEvent("child", { kind: "agent_message", text: "Final report", final: true }, 1_000);
    db.verifyCampaignChildReport("campaign", "child", report.seq, 1_001);

    const summaryOf = (id: string) => db.listSessionSummaries().find((session) => session.id === id)!;
    const facts = (id: string) => {
      const summary = summaryOf(id), detail = db.getSession(id)!;
      return { summary: summary.fullControlCampaignStatus, summaryProjection: summary.orchestratorCampaign,
        detail: detail.fullControlCampaignStatus, projection: detail.orchestratorCampaign?.status };
    };
    assert.equal(summaryOf("campaign").projection, "summary");
    assert.deepEqual(facts("campaign"), { summary: "verified_complete", summaryProjection: undefined,
      detail: "verified_complete", projection: "verified_complete" }, "summary, detail and projection agree");
    assert.equal(db.campaignStatusOnly("campaign"), db.campaignProjection("campaign")!.status);
    assert.equal(facts("custom").summary, undefined, "a Custom root carries no Full Control status");
    assert.equal(facts("custom").detail, undefined);
    assert.equal(facts("child").summary, undefined, "a descendant carries none");
    assert.equal(facts("child").detail, undefined);

    // New work reopens the campaign: the summary follows, and so does completion again.
    db.createSession(newSession({ id: "second", parentSessionId: "campaign" }));
    db.updateSessionStatus("second", "running", 1_002);
    assert.deepEqual(facts("campaign"), { summary: "active", summaryProjection: undefined, detail: "active", projection: "active" });
    db.updateSessionStatus("second", "idle", 1_003);
    const second = db.appendEvent("second", { kind: "agent_message", text: "Second report", final: true }, 1_004);
    db.verifyCampaignChildReport("campaign", "second", second.seq, 1_005);
    assert.equal(facts("campaign").summary, "verified_complete");
    // Revoking Full Control removes the fact rather than leaving a stale completion.
    assert.equal(db.updateSessionCampaignControl("campaign", { mode: "custom" }, 2, 3), true);
    assert.equal(facts("campaign").summary, undefined);
    assert.equal(facts("campaign").detail, undefined);
  } finally {
    db.close();
  }
});

test("a failed or result-less campaign continuation is visible at the projection root (#1352)", () => {
  const db = withRunner();
  try {
    db.registerRunner(meta(), 500, PROTOCOL_VERSION);
    const policy = resolveOrchestratorCampaignPolicy(DEFAULT_ORCHESTRATOR_DEFAULTS, "system_default");
    db.createSession(newSession({ id: "campaign", config: { permissionMode: "orchestrator" }, orchestratorPolicy: policy }));
    db.createSession(newSession({ id: "child", parentSessionId: "campaign" }));
    db.createSession(newSession({ id: "nested", parentSessionId: "campaign",
      config: { permissionMode: "orchestrator" }, orchestratorPolicy: policy }));
    db.updateSessionStatus("child", "running", 1_001);
    db.updateSessionStatus("nested", "running", 1_001);
    db.updateSessionStatus("campaign", "idle", 1_001);
    db.recordCampaignContinuationEvent({
      eventId: "child-ready:campaign:child", campaignSessionId: "campaign", kind: "child_ready", now: 1_002,
    });
    const [event] = db.campaignContinuationEvents("campaign", 2_000);
    assert.ok(db.stageCampaignContinuation({
      continuationId: "first", commandId: "cmd-first", campaignSessionId: "campaign", runnerId: "runner-1",
      eventFromSeq: event!.seq, eventThroughSeq: event!.seq, payloadJson: "{}", payloadSha256: "a".repeat(64),
      expiresAt: 61_003, attemptCount: 1, now: 1_003,
    }));
    assert.equal(db.campaignProjection("campaign")?.status, "active");
    assert.equal(db.campaignProjection("campaign")?.stalled, undefined, "a pending continuation is not stalled");

    db.updateCampaignContinuationForCommand("cmd-first", "failed", 1_004, "provider refused the turn");
    let projection = db.campaignProjection("campaign")!;
    assert.equal(projection.continuation?.state, "failed");
    assert.equal(projection.children.active, 2);
    // #4146: running children are live work, so the campaign is Active beside the stall.
    assert.equal(projection.status, "active", "the running children keep the campaign active");
    assert.equal(projection.stalled, "continuation_failed");
    db.updateSessionStatus("child", "idle", 1_004);
    db.updateSessionStatus("nested", "idle", 1_004);
    projection = db.campaignProjection("campaign")!;
    assert.equal(projection.status, "stuck", "with nothing live, a stalled continuation leaves the campaign stuck");
    assert.ok(projection.stuck?.items.some((item) => item.kind === "continuation" && item.state === "failed"));

    db.updateCampaignContinuationForCommand("cmd-first", "missing_result", 1_005, "no terminal result");
    projection = db.campaignProjection("campaign")!;
    assert.equal(projection.status, "stuck");
    assert.equal(projection.stalled, "continuation_missing_result");
    assert.equal(db.campaignProjection("nested")?.stalled, undefined,
      "like continuation, the stall belongs to the root campaign's own view");
    assert.equal(db.campaignProjection("nested")?.status, "stuck", "a nested view reads the same campaign status");

    assert.ok(db.createWorkflowDecision({
      requestId: "human-merge", occurrenceId: "workflow-human-merge", sessionId: "child",
      controllingSessionId: "campaign", category: "pr_merge", resourceKey: "repo#1",
      resourceSnapshot: { marker: "human" } as unknown as WorkflowDecisionView["resourceSnapshot"],
      resourceDigest: "b".repeat(64), policyRevision: 1, authority: "human", createdAt: 1_006,
    }));
    projection = db.campaignProjection("campaign")!;
    assert.equal(projection.status, "waiting_human", "human attention keeps precedence over a stall");
    assert.equal(projection.stalled, "continuation_missing_result", "the stall stays visible at the root");
    assert.equal(projection.continuation?.state, "missing_result");

    assert.ok(db.resolveWorkflowDecision("workflow-human-merge", "human", "denied", 1_007));
    db.updateCampaignContinuationForCommand("cmd-first", "acknowledged", 1_008);
    projection = db.campaignProjection("campaign")!;
    assert.equal(projection.stalled, undefined, "acknowledgement clears the stall");
    assert.equal(projection.status, "stuck", "the children's reports still wait for verification, and nothing is live");
  } finally {
    db.close();
  }
});

test("campaign attestation rebinds to its report after CP sequences shift, and invalidations survive resets", () => {
  const db = withRunner();
  try {
    db.createSession(newSession({ id: "campaign",
      orchestratorPolicy: resolveOrchestratorCampaignPolicy(DEFAULT_ORCHESTRATOR_DEFAULTS, "system_default"),
    }));
    db.createSession(newSession({ id: "child", parentSessionId: "campaign" }));
    db.updateSessionStatus("child", "idle", 999);
    db.reconcileRunnerHistory("child", 1, 2);
    db.appendEvent("child", { kind: "agent_thought", text: "CP-only interleave" }, 999);
    const payload = { kind: "agent_message", text: "Final report", final: true } as const;
    const report = db.appendEvent("child", payload, 1_000, { runnerSeq: 1, historyEpoch: 1 });
    db.verifyCampaignChildReport("campaign", "child", report.seq, 1_001);
    db.reconcileRunnerHistory("child", 2, 2);
    const state = db.getRunnerHistoryState("child")!;
    db.appendHydratedPage("child", { afterSeq: 0, historyEpoch: 2, eventEpoch: state.eventEpoch }, [
      { seq: 1, ts: 1_000, payload },
      { seq: 2, ts: 1_002, payload: { kind: "agent_thought", text: "After report" } },
    ]);
    db.finishCampaignReportHistoryHydration("child");
    assert.equal(db.campaignChildReportVerified("campaign", "child"), true,
      "the old CP seq now names a thought, but the exact report moved to seq 1");
    db.appendEvent("child", { kind: "user_message", text: "More work" }, 2_000);
    assert.equal(db.campaignChildReportVerified("campaign", "child"), false);
    db.reconcileRunnerHistory("child", 3, 3);
    assert.equal(db.campaignChildReportVerified("campaign", "child"), false);
  } finally { db.close(); }
});

test("a replacement report at the old sequence cannot inherit verification", () => {
  const db = withRunner();
  try {
    db.createSession(newSession({ id: "campaign" }));
    db.createSession(newSession({ id: "child", parentSessionId: "campaign" }));
    db.updateSessionStatus("child", "idle", 999);
    db.reconcileRunnerHistory("child", 1, 1);
    const report = db.appendEvent("child", { kind: "agent_message", text: "Original", final: true },
      1_000, { runnerSeq: 1, historyEpoch: 1 });
    db.verifyCampaignChildReport("campaign", "child", report.seq, 1_001);
    db.reconcileRunnerHistory("child", 2, 1);
    const state = db.getRunnerHistoryState("child")!;
    db.appendHydratedPage("child", { afterSeq: 0, historyEpoch: 2, eventEpoch: state.eventEpoch }, [
      { seq: 1, ts: 1_000, payload: { kind: "agent_message", text: "Replacement", final: true } },
    ]);
    db.finishCampaignReportHistoryHydration("child");
    assert.equal(db.campaignChildReportVerified("campaign", "child"), false);
  } finally { db.close(); }
});

for (const payload of [
  { kind: "agent_message", text: "Same text", final: true } as const,
  { kind: "agent_response_completed" } as const,
]) {
  test(`${payload.kind} reports with different timestamps cannot inherit verification`, () => {
    const db = withRunner();
    try {
      db.createSession(newSession({ id: "campaign" }));
      db.createSession(newSession({ id: "child", parentSessionId: "campaign" }));
      db.updateSessionStatus("child", "idle", 999);
      db.reconcileRunnerHistory("child", 1, 1);
      const report = db.appendEvent("child", payload, 1_000, { runnerSeq: 1 });
      db.verifyCampaignChildReport("campaign", "child", report.seq, 1_001);
      db.reconcileRunnerHistory("child", 2, 1);
      const state = db.getRunnerHistoryState("child")!;
      db.appendHydratedPage("child", { afterSeq: 0, historyEpoch: 2, eventEpoch: state.eventEpoch }, [
        { seq: 1, ts: 2_000, payload },
      ]);
      db.finishCampaignReportHistoryHydration("child");
      assert.equal(db.campaignChildReportVerified("campaign", "child"), false);
    } finally { db.close(); }
  });
}

test("upgrading archive cleanup preserves prior records and persists the next check (#5354)", () => {
  const directory = mkdtempSync(join(tmpdir(), "wollipog-cleanup-"));
  const path = join(directory, "cleanup.db");
  let db = ControlPlaneDb.open(path);
  try {
    db.registerRunner(meta(), 500);
    db.createSession(newSession({ id: "child" }));
    db.setWorktreePath("child", "/tree");
    db.recordCampaignWorktreeCleanup("child", "/tree", "", "pending", "prior reason", 1_000);
    for (const column of ["attempts", "next_check_at", "delay_ms"]) {
      db.raw().exec(`ALTER TABLE orchestrator_campaign_worktree_cleanup DROP COLUMN ${column}`);
    }
    db.close();
    db = ControlPlaneDb.open(path);
    const prior = db.campaignWorktreeCleanup("child")[0]!;
    assert.equal(prior.reason, "prior reason");
    assert.equal(prior.retry, undefined);
    db.recordCampaignWorktreeCleanup("child", "/tree", "", "pending", "forge state unavailable", 2_000,
      { attempts: 1, nextCheckAt: 302_000, delayMs: 300_000 });
    db.close();
    db = ControlPlaneDb.open(path);
    const retry = db.campaignWorktreeCleanup("child")[0]!.retry!;
    assert.equal(retry.attempts, 1);
    assert.equal(retry.lastCheckAt, 2_000);
    assert.equal(retry.nextCheckAt, 302_000);
    assert.equal(retry.delayMs, 300_000);
  } finally {
    db.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("live work arriving before replay invalidates durable proof and prior cleanup refusals", () => {
  const db = withRunner();
  try {
    db.createSession(newSession({ id: "campaign" }));
    db.createSession(newSession({ id: "child", parentSessionId: "campaign" }));
    db.updateSessionStatus("child", "idle", 999);
    db.reconcileRunnerHistory("child", 1, 1);
    const payload = { kind: "agent_message", text: "Original", final: true } as const;
    const report = db.appendEvent("child", payload, 1_000, { runnerSeq: 1 });
    db.verifyCampaignChildReport("campaign", "child", report.seq, 1_001);
    db.recordCampaignWorktreeCleanup("child", "/repos/demo/child", "tree-1", "refused", "dirty", 1_002);
    db.reconcileRunnerHistory("child", 2, 1);
    assert.equal(db.campaignChildReportVerified("campaign", "child"), true);
    db.appendEvent("child", { kind: "user_message", text: "New assignment" }, 2_000);
    assert.equal(db.campaignChildReportVerified("campaign", "child"), false);
    assert.equal(db.raw().prepare("SELECT COUNT(*) AS count FROM orchestrator_campaign_worktree_cleanup WHERE child_session_id='child'")
      .get()?.count, 0);
  } finally { db.close(); }
});

test("legacy attestations are preserved only if valid before their cache reset", () => {
  const db = withRunner();
  try {
    db.createSession(newSession({ id: "campaign" }));
    db.createSession(newSession({ id: "child", parentSessionId: "campaign" }));
    db.updateSessionStatus("child", "idle", 999);
    const report = db.appendEvent("child", { kind: "agent_message", text: "Original", final: true }, 1_000);
    db.raw().prepare(`INSERT INTO orchestrator_campaign_child_reports
      (campaign_session_id, child_session_id, report_event_seq, verified_at) VALUES (?, ?, ?, ?)`)
      .run("campaign", "child", report.seq, 1_001);
    db.clearSessionEvents("child");
    assert.equal(db.campaignChildReportVerified("campaign", "child"), true);
    // A replayed historical assignment precedes the report, so it must not invalidate proof.
    db.appendEvent("child", { kind: "user_message", text: "Original assignment" }, 900, { runnerSeq: 1 });
    const rebound = db.appendEvent("child", { kind: "agent_message", text: "Original", final: true }, 1_000, { runnerSeq: 2 });
    assert.equal(db.campaignChildReportVerified("campaign", "child"), true);
    db.appendEvent("child", { kind: "agent_message", text: "Newer", final: true }, 2_000, { runnerSeq: 3 });
    assert.equal(db.campaignChildReportVerified("campaign", "child"), false);
    db.clearSessionEvents("child");
    assert.equal(db.campaignChildReportVerified("campaign", "child"), false);
    assert.equal(rebound.seq, 2);
  } finally { db.close(); }
});

test("durable report identity survives repeated resets and a database restart", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-campaign-cache-reset-"));
  const file = join(root, "cp.db");
  try {
    const db = ControlPlaneDb.open(file);
    db.registerRunner(meta(), 500, PROTOCOL_VERSION);
    db.createSession(newSession({ id: "campaign", config: { permissionMode: "orchestrator" } }));
    db.createSession(newSession({ id: "child", parentSessionId: "campaign" }));
    db.updateSessionStatus("child", "stopped", 999, RUNNER_REPORTED_STOP);
    db.reconcileRunnerHistory("child", 1, 1);
    const report = db.appendEvent("child", { kind: "agent_response_completed" }, 1_000, { runnerSeq: 1 });
    db.verifyCampaignChildReport("campaign", "child", report.seq, 1_001);
    db.setSessionArchived("child", true, 1_002);
    db.reconcileRunnerHistory("child", 2, 1);
    db.reconcileRunnerHistory("child", 3, 1);
    db.close();
    const reopened = ControlPlaneDb.open(file);
    assert.equal(reopened.campaignProjection("campaign")?.children.verified, 1);
    assert.equal(reopened.campaignProjection("campaign")?.children.blocked, 0);
    reopened.close();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("old campaign report tables migrate without losing an existing verification", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-campaign-report-migration-"));
  const file = join(root, "cp.db");
  try {
    const db = ControlPlaneDb.open(file);
    db.registerRunner(meta(), 500, PROTOCOL_VERSION);
    db.createSession(newSession({ id: "campaign", config: { permissionMode: "orchestrator" } }));
    db.createSession(newSession({ id: "child", parentSessionId: "campaign" }));
    db.updateSessionStatus("child", "idle", 999);
    const report = db.appendEvent("child", { kind: "agent_message", text: "Original", final: true }, 1_000);
    db.verifyCampaignChildReport("campaign", "child", report.seq, 1_001);
    for (const column of ["report_event_epoch", "report_ts", "report_digest"]) {
      db.raw().exec(`ALTER TABLE orchestrator_campaign_child_reports DROP COLUMN ${column}`);
    }
    db.close();
    const reopened = ControlPlaneDb.open(file);
    assert.equal(reopened.campaignChildReportVerified("campaign", "child"), true);
    reopened.clearSessionEvents("child");
    assert.equal(reopened.campaignChildReportVerified("campaign", "child"), true);
    reopened.close();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("old campaign request resolutions migrate, keep their resolver and record a server revocation's reason (#3916)", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-campaign-resolution-migration-"));
  const file = join(root, "cp.db");
  try {
    const db = ControlPlaneDb.open(file);
    db.registerRunner(meta(), 500, PROTOCOL_VERSION);
    db.createSession(newSession({ id: "campaign", config: { permissionMode: "orchestrator" } }));
    for (const column of ["revocation_reason", "triggered_by"]) {
      db.raw().exec(`ALTER TABLE orchestrator_campaign_request_resolutions DROP COLUMN ${column}`);
    }
    db.raw().prepare(`INSERT INTO orchestrator_campaign_request_resolutions
      (campaign_session_id,request_token,subject_session_id,occurrence_id,category,outcome,resolved_by,resolved_at)
      VALUES ('campaign','old','campaign','wd_old','campaign_issue_scope','revoked','human',?)`).run(Date.now());
    db.close();
    const reopened = ControlPlaneDb.open(file);
    const old = reopened.campaignRequestResolution("campaign", "old");
    assert.equal(old?.resolvedBy, "human");
    assert.equal(old?.revocationReason, undefined);
    assert.equal(old?.triggeredBy, undefined);
    reopened.recordCampaignRequestResolution({ campaignSessionId: "campaign", requestToken: "new", subjectSessionId: "campaign",
      occurrenceId: "wd_new", category: "campaign_issue_scope", outcome: "revoked", resolvedBy: "system", resolvedAt: Date.now(),
      revocationReason: "approval_refused_stale", triggeredBy: "human" });
    const recorded = reopened.campaignRequestResolution("campaign", "new");
    assert.equal(recorded?.revocationReason, "approval_refused_stale");
    assert.equal(recorded?.triggeredBy, "human");
    reopened.close();
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("createSession persists driver + config and sessionView reflects them", () => {
  const db = withRunner();
  const config: SessionConfig = {
    model: "opus",
    effort: "high",
    permissionMode: "acceptEdits",
  };
  const view = db.createSession(
    newSession({ driver: "claude-code", config, useWorktree: true, now: 1234 }),
  );

  assert.equal(view.id, "sess-1");
  assert.equal(view.runnerId, "runner-1");
  assert.equal(view.status, "queued");
  assert.equal(view.driver, "claude-code");
  assert.equal(view.model, "opus");
  assert.equal(view.effort, "high");
  assert.equal(view.permissionMode, "acceptEdits");
  assert.equal(view.useWorktree, true);
  assert.equal(view.archived, false);
  assert.equal(view.createdAt, 1234);
  assert.equal(view.updatedAt, 1234);
  assert.equal(view.messageCount, 0);
  assert.equal(view.lastEventAt, null);

  // denormalised names resolved from definitions/workspaces
  assert.equal(view.agentName, "ACP Agent");
  assert.equal(view.workspaceName, "Repo One");

  // column derived from status when not manually filed
  assert.equal(view.column, "queued");

  // getSession returns the same shape
  assert.deepEqual(db.getSession("sess-1"), view);
});

test("policy hook credentials are hash-only, exact-session, runner-bound, replaceable, and cascading", () => {
  const db = withRunner();
  db.createSession(newSession({ id: "hook-session", agentId: "claude-agent", driver: "claude-code" }));
  const first = createHash("sha256").update("hook-secret-1").digest("hex");
  const second = createHash("sha256").update("hook-secret-2").digest("hex");
  assert.equal(db.setPolicyHookCredential("hook-session", "runner-1", first, 1_000), true);
  assert.equal(db.policyHookCredentialValid("hook-session", "runner-1", first), true);
  assert.equal(db.policyHookCredentialValid("hook-session", "runner-other", first), false);
  assert.equal(db.setPolicyHookCredential("hook-session", "runner-other", second, 2_000), false);
  assert.equal(db.setPolicyHookCredential("missing", "runner-1", second, 2_000), false);
  assert.equal(db.setPolicyHookCredential("hook-session", "runner-1", second, 2_000), true);
  assert.equal(db.policyHookCredentialValid("hook-session", "runner-1", first), false);
  assert.equal(db.policyHookCredentialValid("hook-session", "runner-1", second), true);
  db.deleteSession("hook-session");
  assert.equal(db.policyHookCredentialValid("hook-session", "runner-1", second), false);
});

test("agent-control credentials are hash-only, exact-session, runner-bound, replaceable, and cascading", () => {
  const db = withRunner();
  db.createSession(newSession({ id: "agent-session" }));
  const first = "1".repeat(64);
  const second = "2".repeat(64);
  assert.equal(db.setAgentControlCredential("agent-session", "runner-1", first, 1), true);
  assert.equal(db.agentControlCredentialValid("agent-session", "runner-1", first), true);
  assert.equal(db.agentControlCredentialValid("agent-session", "runner-other", first), false);
  assert.equal(db.agentControlCredentialValid("other-session", "runner-1", first), false);
  assert.equal(db.setAgentControlCredential("agent-session", "runner-1", second, 2), true);
  assert.equal(db.agentControlCredentialValid("agent-session", "runner-1", first), false);
  assert.equal(db.agentControlCredentialValid("agent-session", "runner-1", second), true);
  db.deleteSession("agent-session");
  assert.equal(db.agentControlCredentialValid("agent-session", "runner-1", second), false);
});

test("runner registration identifies only its own root Orchestrators, including provisionally stopped roots", () => {
  const db = withRunner();
  try {
    db.createSession(newSession({ id: "root", role: "orchestrator" }));
    db.createSession(newSession({ id: "nested", role: "orchestrator", parentSessionId: "root" }));
    db.createSession(newSession({ id: "ordinary" }));
    db.updateSessionStatus("root", "stopped", 2, { cause: "runner_disconnect" });
    assert.deepEqual(db.runnerRootOrchestratorIds("runner-1"), ["root"]);
    assert.deepEqual(db.runnerRootOrchestratorIds("other-runner"), []);
  } finally { db.close(); }
});

test("Agent Control warnings survive provisional disconnects but not termination or archival", () => {
  const db = withRunner();
  try {
    db.createSession(newSession({ id: "root" }));
    const refused = () => db.getSession("root")!.agentControlRefused;
    for (const end of ["completed", "failed", "stopped", "confirmed", "archived"] as const) {
      db.updateSessionStatus("root", "running", 2);
      assert.equal(db.setAgentControlRefused("root", "runner-1", true), true);
      if (end === "archived") db.setSessionArchived("root", true, 3);
      else if (end === "confirmed") {
        db.updateSessionStatus("root", "stopped", 3, { cause: "runner_disconnect" });
        assert.equal(refused(), true);
        db.confirmSessionStop("root", "runner_absent", 4);
      } else db.updateSessionStatus("root", end, 3);
      assert.equal(refused(), undefined, end);
      assert.equal(db.setAgentControlRefused("root", "runner-1", true), false, "ignore delayed reports");
    }
  } finally { db.close(); }
});

test("root credential refusals name owner recovery rather than referring the root to itself", () => {
  const db = withRunner();
  try {
    db.createSession(newSession({ id: "root", role: "orchestrator", permissionMode: "orchestrator" }));
    db.setAgentControlCredential("root", "runner-1", hashToken("known-secret"), 1);
    const headers = { authorization: "Bearer known-secret", [WOLLIPOG_AGENT_ACTOR_SESSION_HEADER]: "root" };
    for (const state of ["running", "idle", "stopped"] as const) {
      db.updateSessionStatus("root", state, 2);
      const refusal = sessionCredentialRefusal(headers, db)!;
      assert.equal(refusal.reason, state === "stopped" ? "session_stopped" : state === "running" ? "session_unavailable" : "root_unavailable");
      if (state === "running") {
        assert.match(refusal.error!, /unavailable to the session credential.*owner-only actions/);
        assert.doesNotMatch(refusal.error!, /restart/u);
      } else assert.match(refusal.error!, /session owner restart.*credential and guard/);
      assert.doesNotMatch(refusal.error!, /ask the Orchestrator|with the Orchestrator/);
    }
    db.updateSessionStatus("root", "running", 3);
    db.updateSessionStatus("root", "stopped", 4, { cause: "runner_disconnect" });
    assert.equal(sessionCredentialRefusal(headers, db)!.reason, "runner_reconnecting");
    assert.match(sessionCredentialRefusal(headers, db)!.error!, /retry after the runner reconnects/);
    assert.deepEqual(sessionCredentialRefusal({ ...headers, authorization: "Bearer wrong" }, db), { reason: "unknown_credential" });
  } finally { db.close(); }
});

test("refused session credentials disclose stop provenance only to the matching bearer", async () => {
  const db = withRunner();
  db.createSession(newSession({ id: "agent-session" }));
  db.setAgentControlCredential("agent-session", "runner-1", hashToken("known-secret"), 1);
  const app = Fastify();
  const reasons: string[] = [];
  registerAuthGate(app, {
    authenticate: () => null,
    isAllowedOrigin: () => true,
    authenticationRefusal: (req) => {
      const refusal = sessionCredentialRefusal(req.headers, db);
      if (refusal) reasons.push(refusal.reason);
      return refusal?.error;
    },
  });
  app.get("/api/compatibility", async () => assert.fail("refused request reached the handler"));
  const request = (token: string, actor = "agent-session") => app.inject({
    url: "/api/compatibility", headers: {
      authorization: `Bearer ${token}`, [WOLLIPOG_AGENT_ACTOR_SESSION_HEADER]: actor,
    },
  });
  try {
    db.updateSessionStatus("agent-session", "stopped", 2, { cause: "runner_disconnect" });
    assert.equal(db.agentControlCredentialValid("agent-session", "runner-1", hashToken("known-secret")), true);
    assert.equal(isAuthenticatedAgentControlClaim({ credentialValid: true, claimedSessionId: "agent-session",
      session: db.getSession("agent-session") }), false, "diagnostics do not make stopped credentials accepted");
    const reconnecting = await request("known-secret");
    assert.equal(reconnecting.statusCode, 401);
    assert.match(reconnecting.json().error, /runner reconnecting; retry/);
    for (const [token, actor] of [["wrong", "agent-session"], ["known-secret", "missing"], ["", "agent-session"]]) {
      const unknown = await request(token!, actor!);
      assert.equal(unknown.statusCode, 401);
      assert.equal(unknown.json().error, UNAUTHORIZED);
    }
    db.confirmSessionStop("agent-session", "runner_absent", 3);
    assert.match((await request("known-secret")).json().error, /session stopped.*Orchestrator.*restart/);
    db.updateSessionStatus("agent-session", "running", 4);
    assert.equal(isAuthenticatedAgentControlClaim({ credentialValid: true, claimedSessionId: "agent-session",
      session: db.getSession("agent-session") }), true);
    for (const state of ["running", "idle"] as const) {
      db.updateSessionStatus("agent-session", state, 5);
      const unavailable = await request("known-secret");
      assert.equal(unavailable.statusCode, 401);
      assert.match(unavailable.json().error, /check the requested operation, session state and delegated access/);
      assert.doesNotMatch(unavailable.json().error, /restart|reconnect|stopped/);
    }
    db.raw().prepare(`INSERT INTO session_role_conversions
      (session_id, conversion_id, command, state, created_at) VALUES (?, ?, ?, ?, ?)`)
      .run("agent-session", "conversion-test", "{}", "preparing", 6);
    const fenced = await request("known-secret");
    assert.equal(fenced.statusCode, 401);
    assert.equal(fenced.json().error, UNAUTHORIZED);
    assert.deepEqual(reasons, ["runner_reconnecting", "unknown_credential", "unknown_credential", "unknown_credential", "session_stopped", "session_unavailable", "session_unavailable", "unknown_credential"]);
    assert.doesNotMatch(JSON.stringify(reasons), /known-secret|agent-session|runner-1/);
  } finally { await app.close(); db.close(); }
});

test("policy hook reconciliation queries use session/status indexes instead of optional-filter scans", () => {
  const db = withRunner();
  const plans = [
    db.raw().prepare(
      `EXPLAIN QUERY PLAN SELECT request_id, session_id FROM policy_hook_approvals
       WHERE status IN ('queued','pending') AND expires_at IS NOT NULL AND expires_at<=?`,
    ).all(1_000),
    db.raw().prepare(
      `EXPLAIN QUERY PLAN SELECT request_id, session_id FROM policy_hook_approvals
       WHERE session_id=? AND status IN ('queued','pending') AND expires_at IS NOT NULL AND expires_at<=?`,
    ).all("sess-1", 1_000),
    db.raw().prepare(
      `EXPLAIN QUERY PLAN SELECT request_id, session_id FROM policy_hook_approvals
       WHERE status IN ('queued','pending') AND last_polled_at<=?`,
    ).all(1_000),
    db.raw().prepare(
      `EXPLAIN QUERY PLAN SELECT request_id, session_id FROM policy_hook_approvals
       WHERE session_id=? AND status IN ('queued','pending') AND last_polled_at<=?`,
    ).all("sess-1", 1_000),
    db.raw().prepare(
      `EXPLAIN QUERY PLAN SELECT DISTINCT session_id FROM policy_hook_approvals
       WHERE session_id=? AND status='queued'`,
    ).all("sess-1"),
  ].flat() as unknown as Array<{ detail: string }>;
  assert.match(plans[0]!.detail, /idx_policy_hook_approvals_status_expiry/);
  assert.match(plans[1]!.detail, /idx_policy_hook_approvals_(?:session|status_expiry)/);
  assert.match(plans[2]!.detail, /idx_policy_hook_approvals_status_polled/);
  assert.match(plans[3]!.detail, /idx_policy_hook_approvals_(?:session|status_polled)/);
  assert.match(plans[4]!.detail, /idx_policy_hook_approvals_session/);
  assert.ok(plans.every((row) => !/\bSCAN policy_hook_approvals\b/.test(row.detail)));
});

test("policy hook heartbeat migration gives legacy open approvals a fresh liveness horizon", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-policy-hook-heartbeat-migration-"));
  const path = join(root, "control-plane.db");
  try {
    const initial = ControlPlaneDb.open(path);
    initial.registerRunner(meta(), 500);
    initial.createSession(newSession({
      id: "legacy-hook",
      agentId: "claude-agent",
      driver: "claude-code",
    }));
    initial.close();

    const legacy = new DatabaseSync(path);
    legacy.exec(`
      DROP TABLE policy_hook_approvals;
      CREATE TABLE policy_hook_approvals (
        request_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        request_fingerprint TEXT NOT NULL,
        governance_policy_id TEXT NOT NULL,
        approval_json TEXT,
        status TEXT NOT NULL DEFAULT 'queued',
        expires_at INTEGER,
        created_at INTEGER NOT NULL,
        resolved_at INTEGER
      );
    `);
    legacy.prepare(
      `INSERT INTO policy_hook_approvals
       (request_id, session_id, request_fingerprint, governance_policy_id, approval_json, status,
        expires_at, created_at, resolved_at)
       VALUES (?, ?, ?, ?, ?, 'pending', NULL, ?, NULL)`,
    ).run(
      "legacy-request",
      "legacy-hook",
      "a".repeat(64),
      "legacy-policy",
      JSON.stringify({
        requestId: "legacy-request",
        title: "Legacy Approval",
        kind: "policy_hook",
        options: [],
      }),
      1_234,
    );
    legacy.close();

    const migrationStarted = Date.now();
    const migrated = ControlPlaneDb.open(path);
    const lastPolledAt = migrated.getPolicyHookApproval("legacy-hook", "legacy-request")?.lastPolledAt;
    assert.ok(lastPolledAt != null && lastPolledAt >= migrationStarted);
    assert.deepEqual(migrated.listAbandonedPolicyHookApprovals(lastPolledAt - 1, "legacy-hook"), []);
    assert.deepEqual(
      migrated.listAbandonedPolicyHookApprovals(lastPolledAt, "legacy-hook")
        .map((approval) => approval.requestId),
      ["legacy-request"],
    );
    migrated.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a child-creation approval outlives the hook fence only while its parent's turn is live", () => {
  const db = withRunner();
  try {
    const polledAt = 10_000_000;
    const cutoff = polledAt;
    const spawnCutoff = polledAt - 1;
    const ask = (sessionId: string, requestId: string) => {
      db.createSession(newSession({ id: sessionId }));
      db.updateSessionStatus(sessionId, "running", polledAt);
      assert.equal(db.beginPolicyHookApproval({
        sessionId,
        requestId,
        requestFingerprint: "f".repeat(64),
        governancePolicyId: "ask-child",
        approval: { requestId, title: "Create Child?", kind: "policy_hook", options: [] },
        now: polledAt,
      }).kind, "created");
    };
    const abandoned = (spawn = spawnCutoff) => db.listAbandonedPolicyHookApprovals(cutoff, undefined, spawn)
      .map((approval) => approval.requestId).sort();

    ask("hook-parent", "hook_tool");
    ask("live-parent", "spawn_live");
    ask("settled-parent", "spawn_settled");
    db.notePolicyResumeStatus("settled-parent", "idle");
    ask("archived-parent", "spawn_archived");
    db.setSessionArchived("archived-parent", true, polledAt);
    ask("ended-parent", "spawn_ended");
    db.updateSessionStatus("ended-parent", "completed", polledAt);
    ask("stopped-parent", "spawn_stopped");
    db.updateSessionStatus("stopped-parent", "stopped", polledAt);
    ask("hook-settled-parent", "hook_settled");
    assert.equal(db.noteSpawnApprovalsSettled("hook-settled-parent"), 0, "a passed-through settle never marks a hook row");
    ask("passed-parent", "spawn_passed");
    assert.equal(db.noteSpawnApprovalsSettled("passed-parent"), 1);

    assert.deepEqual(abandoned(), [
      "hook_settled", "hook_tool", "spawn_archived", "spawn_ended", "spawn_passed", "spawn_settled", "spawn_stopped",
    ], "tool-call hooks and uncollectable spawn approvals keep the hook fence");
    assert.deepEqual(db.listAbandonedPolicyHookApprovals(cutoff - 1, undefined, spawnCutoff), [],
      "nothing is abandoned before the hook fence");
    assert.deepEqual(abandoned(polledAt), [
      "hook_settled", "hook_tool", "spawn_archived", "spawn_ended", "spawn_live", "spawn_passed",
      "spawn_settled", "spawn_stopped",
    ], "a live parent's spawn approval is abandoned at the spawn fence");
    assert.equal(db.getPolicyHookApproval("hook-settled-parent", "hook_settled")?.resumeStatus, undefined);
    assert.deepEqual(db.listAbandonedPolicyHookApprovals(cutoff, "live-parent"), [
      db.getPolicyHookApproval("live-parent", "spawn_live"),
    ], "omitting the spawn cutoff keeps the single hook fence");
    assert.deepEqual(db.listAbandonedPolicyHookApprovals(cutoff, "live-parent", spawnCutoff), [],
      "the session-scoped sweep applies the same classification");

    db.settleStartupState(polledAt + 100);
    const polled = (sessionId: string, requestId: string) => db.getPolicyHookApproval(sessionId, requestId)?.lastPolledAt;
    assert.equal(polled("live-parent", "spawn_live"), polledAt + 100, "startup restarts a mid-flight spawn fence");
    assert.equal(polled("hook-parent", "hook_tool"), polledAt, "startup leaves tool-call hook liveness alone");
    assert.equal(polled("stopped-parent", "spawn_stopped"), polledAt, "an already-ended parent gets no grace");
  } finally {
    db.close();
  }
});

test("policy hook approval slot, queue, and terminal decisions survive a database restart", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-policy-hook-restart-"));
  const path = join(root, "control-plane.db");
  const artifactBlobDir = join(tmpdir(), `wollipog-policy-hook-artifacts-${randomUUID()}`);
  try {
    const dbModule = pathToFileURL(join(process.cwd(), "apps/control-plane/src/db.ts")).href;
    const child = (phase: "seed" | "verify") => spawnSync(
      process.execPath,
      ["--import", "tsx", "--input-type=module", "--eval", `
        const { ControlPlaneDb } = await import(process.env.WOLLIPOG_DB_MODULE);
        const db = ControlPlaneDb.open(process.env.WOLLIPOG_DB_PATH, {
          artifactBlobDir: process.env.WOLLIPOG_ARTIFACT_DIR,
        });
        const approval = (requestId) => ({
          requestId,
          title: "Approve Tool?",
          kind: "policy_hook",
          options: [
            { optionId: "allow", name: "Allow", kind: "allow_once" },
            { optionId: "deny", name: "Deny", kind: "reject_once" },
          ],
          governancePolicyId: "ask-tool",
        });
        if (process.env.WOLLIPOG_RESTART_PHASE === "seed") {
          db.registerRunner({
            runnerId: "runner-1",
            hostname: "host-1",
            os: "windows",
            version: "test",
            agents: [],
            workspaces: [{ id: "ws-1", name: "Repo", path: "C:/repo" }],
          }, 500, Number(process.env.WOLLIPOG_PROTOCOL_VERSION));
          db.createSession({
            id: "hook-restart",
            runnerId: "runner-1",
            workspaceId: "ws-1",
            agentId: "claude-agent",
            title: "Hook restart",
            useWorktree: false,
            driver: "claude-code",
            config: {},
            now: 1_000,
          });
          db.updateSessionStatus("hook-restart", "running", 1_000);
          if (db.beginPolicyHookApproval({
            sessionId: "hook-restart",
            requestId: "hook-1",
            requestFingerprint: "a".repeat(64),
            governancePolicyId: "ask-tool",
            approval: approval("hook-1"),
            now: 1_100,
          }).approval.status !== "pending") throw new Error("first ask was not pending");
          if (db.beginPolicyHookApproval({
            sessionId: "hook-restart",
            requestId: "hook-2",
            requestFingerprint: "b".repeat(64),
            governancePolicyId: "ask-tool",
            approval: approval("hook-2"),
            now: 1_200,
          }).approval.status !== "queued") throw new Error("second ask was not queued");
        } else {
          if (db.getSession("hook-restart")?.pendingApproval?.requestId !== "hook-1") {
            throw new Error("pending ask did not survive restart");
          }
          if (db.getPolicyHookApproval("hook-restart", "hook-2")?.status !== "queued") {
            throw new Error("queued ask did not survive restart");
          }
          // Startup conservatively marks an unconfirmed runner process stopped. Its registration
          // snapshot restores the live session before the durable queue is promoted.
          db.updateSessionStatus("hook-restart", "running", 1_290);
          if (!db.resolvePolicyHookApproval("hook-restart", "hook-1", "allowed", 1_300)?.changed) {
            throw new Error("terminal decision could not be recorded");
          }
          const promoted = db.promoteNextPolicyHookApproval("hook-restart", 1_300);
          if (promoted?.requestId !== "hook-2") {
            throw new Error("queued ask was not promoted: " + JSON.stringify({
              promoted,
              session: db.getSession("hook-restart"),
              queued: db.getPolicyHookApproval("hook-restart", "hook-2"),
            }));
          }
          if (db.getSession("hook-restart")?.pendingApproval?.requestId !== "hook-2") {
            throw new Error("promoted card was not restored");
          }
        }
        db.close();
      `],
      {
        cwd: process.cwd(),
        encoding: "utf8",
        env: {
          ...process.env,
          WOLLIPOG_DB_MODULE: dbModule,
          WOLLIPOG_DB_PATH: path,
          WOLLIPOG_ARTIFACT_DIR: artifactBlobDir,
          WOLLIPOG_RESTART_PHASE: phase,
          WOLLIPOG_PROTOCOL_VERSION: String(PROTOCOL_VERSION),
        },
      },
    );
    for (const phase of ["seed", "verify"] as const) {
      const result = child(phase);
      assert.equal(result.status, 0, `${phase} child failed: ${result.stderr || result.stdout}`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(artifactBlobDir, { recursive: true, force: true });
  }
});

test("createSession with empty config persists nulls", () => {
  const db = withRunner();
  const view = db.createSession(newSession());
  assert.equal(view.model, null);
  assert.equal(view.effort, null);
  assert.equal(view.permissionMode, null);
});

test("updateSessionStatus updates status and derived column", () => {
  const db = withRunner();
  db.createSession(newSession());

  db.updateSessionStatus("sess-1", "running", 2000);
  let v = db.getSession("sess-1")!;
  assert.equal(v.status, "running");
  assert.equal(v.column, "running");
  assert.equal(v.updatedAt, 2000);

  db.updateSessionStatus("sess-1", "completed", 3000);
  v = db.getSession("sess-1")!;
  assert.equal(v.status, "completed");
  assert.equal(v.column, "done");
});

test("queued capacity reasons persist for discovery and clear on the next lifecycle state", () => {
  const db = withRunner();
  db.createSession(newSession());
  db.updateSessionStatus("sess-1", "queued", 2_000);
  db.setSessionCapacityWait("sess-1", {
    kind: "runner_capacity",
    description: "Runner Capacity is 16 of 16 units used; this session needs 2",
    usedUnits: 16,
    limitUnits: 16,
    requiredUnits: 2,
    agentId: "acp-agent",
  });
  assert.equal(db.getSession("sess-1")?.capacityWait?.requiredUnits, 2);
  assert.equal(db.setSessionCapacityWait("sess-1", {
    kind: "not-a-real-limit" as never,
    description: "untrusted",
    usedUnits: 1,
    limitUnits: 1,
    requiredUnits: 1,
  }), false);
  assert.equal(db.getSession("sess-1")?.capacityWait?.requiredUnits, 2,
    "an invalid runner frame cannot overwrite the last valid queue reason");
  db.updateSessionStatus("sess-1", "starting", 2_001);
  assert.equal(db.getSession("sess-1")?.capacityWait, undefined);
});

test("updateSessionStatus clears pending approval when leaving input_required", () => {
  const db = withRunner();
  db.createSession(newSession());

  const approval: PendingApproval = {
    requestId: "req-1",
    title: "Allow edit?",
    options: [{ optionId: "yes", name: "Yes", kind: "allow_once" }],
  };
  db.updateSessionStatus("sess-1", "input_required", 2000);
  db.setPendingApproval("sess-1", approval);
  const identified = db.getSession("sess-1")!.pendingApproval!;
  assert.match(identified.occurrenceId ?? "", /^request_[0-9a-f]{32}$/u);
  const { occurrenceId: _occurrenceId, requestedAt, ...persistedApproval } = identified;
  assert.equal(typeof requestedAt, "number");
  assert.deepEqual(persistedApproval, approval);

  // staying in input_required keeps it
  db.updateSessionStatus("sess-1", "input_required", 2100);
  assert.deepEqual(db.getSession("sess-1")!.pendingApproval, identified);

  // leaving clears it
  db.updateSessionStatus("sess-1", "running", 2200);
  assert.equal(db.getSession("sess-1")!.pendingApproval, null);
});

test("durable queued rows report how many of their attachments are images, workspace references excluded", () => {
  const db = withRunner();
  db.createSession(newSession());
  const image = { mimeType: "image/png", data: "AAAA" };
  const referencedImage = { artifactId: "art_image", mimeType: "image/png", sizeBytes: 42, sha256: "a".repeat(64) };
  const reference = {
    artifactId: "workspace:lines", mimeType: "application/vnd.wollipog.workspace-reference+json", sizeBytes: 0,
    sha256: "c".repeat(64), referenceVersion: 1, kind: "lines", path: "src/session.ts",
    rootFingerprint: "b".repeat(64), targetFingerprint: "c".repeat(64), startLine: 18, endLine: 21,
  };
  const attachmentSets = [[image], [image, reference, referencedImage, image], [reference], undefined];
  attachmentSets.forEach((images, index) => {
    const payloadJson = JSON.stringify({
      type: "prompt_session", sessionId: "sess-1", text: "", ...(images ? { images } : {}),
    });
    db.stageSessionPromptCommand({
      commandId: `prompt-${index}`, sessionId: "sess-1", runnerId: "runner-1",
      payloadJson, payloadSha256: createHash("sha256").update(payloadJson).digest("hex"),
      expiresAt: 100_000, now: 2_000 + index,
    });
  });
  const queued = db.getSession("sess-1")?.queued ?? [];
  assert.deepEqual(queued.map(({ id, hasImages, imageCount }) => ({ id, hasImages, imageCount })), [
    { id: "prompt-0", hasImages: true, imageCount: 1 },
    { id: "prompt-1", hasImages: true, imageCount: 3 },
    { id: "prompt-2", hasImages: true, imageCount: 0 },
    { id: "prompt-3", hasImages: false, imageCount: undefined },
  ]);
  assert.equal(Object.hasOwn(queued[3]!, "imageCount"), false, "a message without attachments sends no count");
});

test("accepted async answers suppress stale snapshots and hydration by exact occurrence", () => {
  const db = withRunner();
  db.createSession(newSession());
  const question: PendingApproval = {
    requestId: "codex-async:queued", occurrenceId: "occurrence-1", recoveryId: "occurrence-1",
    kind: "question", async: true, title: "Which path?", options: [],
    questions: [{ id: "0", question: "Which path?", options: [{ label: "Patch" }] }],
  };
  db.setPendingApproval("sess-1", question);
  const payloadJson = JSON.stringify({
    type: "answer_recovered_question", sessionId: "sess-1",
    requestId: question.requestId, recoveryId: question.occurrenceId, answers: { "0": "Patch" },
  });
  const commandId = `answer_${createHash("sha256")
    .update(JSON.stringify(["sess-1", question.requestId, question.occurrenceId])).digest("hex")}`;
  db.stageSessionPromptCommand({
    commandId, sessionId: "sess-1", runnerId: "runner-1",
    payloadJson, payloadSha256: createHash("sha256").update(payloadJson).digest("hex"),
    expiresAt: 100_000, now: 2_000,
  });
  db.setPendingApproval("sess-1", question);
  assert.equal(db.getSession("sess-1")?.pendingApproval, null);
  assert.equal(db.getSession("sess-1")?.queued?.[0]?.text, "Answer: Patch");
  assert.equal(db.getSession("sess-1")?.pendingPrompts?.[0]?.commandId, commandId);
  db.updateSessionFromSnapshot("sess-1", snapshot({
    id: "sess-1", status: "running", pendingApproval: question,
  }), 3_000);
  assert.equal(db.getSession("sess-1")?.pendingApproval, null);
  const blocking: PendingApproval = { requestId: "tool-approval", title: "Run Command", options: [] };
  db.setPendingApproval("sess-1", { ...blocking, additionalRequests: [question] });
  assert.equal(db.getSession("sess-1")?.pendingApproval?.requestId, "tool-approval");
  assert.equal(db.getSession("sess-1")?.pendingApproval?.additionalRequests, undefined);
  db.recordSessionPromptCommandReceipt({
    commandId, runnerId: "runner-1", sessionId: "sess-1",
    state: "uncertain", revision: 4, error: "Delivery unknown", now: 3_100,
  });
  assert.equal(db.getSession("sess-1")?.queued?.[0]?.durableDeliveryState, "uncertain");
  assert.equal(db.getSession("sess-1")?.pendingPrompts?.[0]?.canDismiss, true);
  db.recordSessionPromptCommandReceipt({
    commandId, runnerId: "runner-1", sessionId: "sess-1",
    state: "completed", revision: 5, now: 3_200,
  });
  db.setPendingApproval("sess-1", question);
  assert.equal(db.getSession("sess-1")?.pendingApproval, null, "scrubbed completion still fences stale questions");
  assert.equal(db.getSession("sess-1")?.queued, undefined);
  const newer = { ...question, occurrenceId: "occurrence-2", recoveryId: "occurrence-2" };
  db.setPendingApproval("sess-1", newer);
  assert.equal(db.getSession("sess-1")?.pendingApproval?.occurrenceId, "occurrence-2");
  db.close();
});

test("known-undelivered async answers remain retryable and scrubbed retries fence stale snapshots", () => {
  const db = withRunner();
  db.createSession(newSession());
  const question: PendingApproval = {
    requestId: "codex-async:failed", occurrenceId: "occurrence-failed", recoveryId: "occurrence-failed",
    kind: "question", async: true, title: "Choose", options: [],
    questions: [{ id: "0", question: "Choose", options: [] }],
  };
  const payloadJson = JSON.stringify({ type: "answer_recovered_question", sessionId: "sess-1",
    requestId: question.requestId, recoveryId: question.occurrenceId, answers: { "0": "Patch" } });
  const baseCommandId = `answer_${createHash("sha256")
    .update(JSON.stringify(["sess-1", question.requestId, question.occurrenceId])).digest("hex")}`;
  const input = { baseCommandId, sessionId: "sess-1", runnerId: "runner-1", payloadJson,
    payloadSha256: createHash("sha256").update(payloadJson).digest("hex"), expiresAt: 100_000, now: 2_000 };
  db.stageRetriableSessionPromptCommand(input);
  db.recordSessionPromptCommandReceipt({ commandId: baseCommandId, sessionId: "sess-1",
    runnerId: "runner-1", state: "failed", revision: 2, code: "QUEUE_FULL", now: 2_100 });
  db.setPendingApproval("sess-1", question);
  assert.equal(db.getSession("sess-1")?.pendingApproval?.occurrenceId, question.occurrenceId);
  const retry = db.stageRetriableSessionPromptCommand({ ...input, now: 2_200 });
  assert.equal(retry.disposition, "deliverable");
  assert.equal(retry.command.commandId, baseCommandId + ".retry-1");
  db.setPendingApproval("sess-1", question);
  assert.equal(db.getSession("sess-1")?.pendingApproval, null);
  db.recordSessionPromptCommandReceipt({ commandId: retry.command.commandId, sessionId: "sess-1",
    runnerId: "runner-1", state: "completed", revision: 5, now: 2_300 });
  db.setPendingApproval("sess-1", question);
  assert.equal(db.getSession("sess-1")?.pendingApproval, null, "a scrubbed retry still proves delivery");
  db.close();
});

test("async questions survive nonterminal status changes while blocking asks clear", () => {
  const db = withRunner();
  db.createSession(newSession());
  const asyncQuestion: PendingApproval = {
    requestId: "codex-async:ask-1", kind: "question", async: true,
    title: "Which path?", options: [],
    questions: [{ id: "0", question: "Which path?", options: [{ label: "Patch" }] }],
  };
  db.setPendingApproval("sess-1", asyncQuestion);
  const identified = db.getSession("sess-1")!.pendingApproval!;
  db.updateSessionStatus("sess-1", "idle", 2_000);
  assert.deepEqual(db.getSession("sess-1")!.pendingApproval, identified);
  assert.equal(db.getSession("sess-1")!.status, "idle");
  db.updateSessionStatus("sess-1", "running", 2_100);
  assert.deepEqual(db.getSession("sess-1")!.pendingApproval, identified);
  db.setPendingApproval("sess-1", {
    requestId: "blocking-ask", kind: "question", title: "Block?", options: [],
    questions: [{ id: "0", question: "Block?", options: [] }],
    additionalRequests: [identified],
  });
  db.updateSessionStatus("sess-1", "idle", 2_200);
  assert.deepEqual(db.getSession("sess-1")!.pendingApproval, identified);
  db.updateSessionStatus("sess-1", "stopped", 2_300);
  assert.equal(db.getSession("sess-1")!.pendingApproval, null);
});

test("updateSessionConfig persists changes and sessionView shows them", () => {
  const db = withRunner();
  db.createSession(
    newSession({ config: { model: "opus", effort: "low", serviceTier: "fast", permissionMode: "plan" } }),
  );
  db.raw().prepare("UPDATE sessions SET resolved_model=?, context_window=? WHERE id=?")
    .run("claude-opus-5[1m]", 1_000_000, "sess-1");

  db.updateSessionConfig(
    "sess-1",
    { model: "sonnet", effort: "high", serviceTier: "flex", permissionMode: "default" },
    5000,
  );
  const v = db.getSession("sess-1")!;
  assert.equal(v.model, "sonnet");
  assert.equal(v.resolvedModel, null);
  assert.equal(v.contextWindow, undefined, "the served window belonged to the previous model");
  assert.equal(v.effort, "high");
  assert.equal(v.serviceTier, "flex");
  assert.equal(v.permissionMode, "default");
  assert.equal(v.updatedAt, 5000);

  db.raw().prepare("UPDATE sessions SET resolved_model=?, context_window=? WHERE id=?")
    .run("claude-sonnet-5", 1_000_000, "sess-1");
  db.updateSessionConfig(
    "sess-1",
    { model: "sonnet", effort: "low", serviceTier: "default", permissionMode: "default" },
    5200,
  );
  assert.equal(db.getSession("sess-1")?.resolvedModel, "claude-sonnet-5");
  assert.equal(db.getSession("sess-1")?.contextWindow, 1_000_000, "an effort-only change keeps the served window");

  // partial config nulls out the omitted fields (update writes ?? null)
  db.updateSessionConfig("sess-1", { model: "haiku" }, 5500);
  const v2 = db.getSession("sess-1")!;
  assert.equal(v2.model, "haiku");
  assert.equal(v2.effort, null);
  assert.equal(v2.serviceTier, null);
  assert.equal(v2.permissionMode, null);
});

test("governance thresholds retain a fixed step across repeated re-arms", () => {
  const db = withRunner();
  db.createSession(newSession());

  db.updateSessionCostBudget("sess-1", 5, 1000);
  assert.equal(db.rearmSessionCostBudget("sess-1", 6, 1100), 11);
  assert.equal(db.rearmSessionCostBudget("sess-1", 12, 1200), 17);
  let view = db.getSession("sess-1")!;
  assert.equal(view.costBudgetUsd, 17);
  assert.equal(view.costBudgetStepUsd, 5);

  db.updateSessionMaxToolCalls("sess-1", 3, 1300);
  assert.equal(db.rearmSessionMaxToolCalls("sess-1", 3, 1400), 6);
  assert.equal(db.rearmSessionMaxToolCalls("sess-1", 7, 1500), 10);
  view = db.getSession("sess-1")!;
  assert.equal(view.maxToolCalls, 10);
  assert.equal(view.maxToolCallsStep, 3);
});

test("legacy raw NULL guardrail steps fall back to the current threshold when re-armed", () => {
  const db = withRunner();
  db.createSession(newSession());
  db.updateSessionCostBudget("sess-1", 5, 1000);
  db.updateSessionMaxToolCalls("sess-1", 3, 1000);
  db.raw().prepare("UPDATE sessions SET cost_budget_step_usd=NULL, max_tool_calls_step=NULL WHERE id=?").run("sess-1");

  assert.equal(db.rearmSessionCostBudget("sess-1", 6, 1100), 11);
  assert.equal(db.rearmSessionMaxToolCalls("sess-1", 4, 1100), 7);
});

test("setSessionColumn overrides the derived column", () => {
  const db = withRunner();
  db.createSession(newSession());
  db.setSessionColumn("sess-1", "review", 2000);
  assert.equal(db.getSession("sess-1")!.column, "review");
  // clearing falls back to derived
  db.setSessionColumn("sess-1", null, 2100);
  assert.equal(db.getSession("sess-1")!.column, "queued");
});

test("setSessionArchived hides from default listSessions but visible with includeArchived", () => {
  const db = withRunner();
  db.createSession(newSession());
  db.setSessionArchived("sess-1", true, 2000);
  assert.equal(db.getSession("sess-1")!.archived, true);
  assert.equal(db.listSessions().length, 0);
  assert.equal(db.listSessions({ includeArchived: true }).length, 1);
});

test("runnerSessionInventory matches listSessions for one runner without materializing other runners", () => {
  const db = withRunner();
  db.registerRunner(meta({ runnerId: "runner-2", hostname: "host-2" }), 500);
  db.createSession(newSession({ id: "old", now: 1000 }));
  db.createSession(newSession({ id: "archived", now: 2000 }));
  db.createSession(newSession({ id: "other", runnerId: "runner-2", now: 3000 }));
  db.createSession(newSession({ id: "new", now: 4000 }));
  db.setSessionArchived("archived", true, 5000);
  db.setWorktreePath("archived", "/worktrees/archived");
  db.raw().prepare("UPDATE sessions SET worktrees=? WHERE id=?")
    .run(JSON.stringify([{ id: "wt", path: "/worktrees/archived", branch: "agent/archived", source: "created" }]), "archived");
  db.updateSessionStatus("old", "completed", 6000);
  const fields = ["id", "runnerId", "projectId", "status", "archived", "worktreePath", "worktrees"] as const;
  const expected = db.listSessions({ includeArchived: true }).filter((session) => session.runnerId === "runner-1")
    .map((session) => Object.fromEntries(fields.map((field) => [field, session[field]])));
  assert.deepEqual(db.runnerSessionInventory("runner-1"), expected);
  assert.deepEqual(expected.map((session) => session.id), ["new", "archived", "old"]);
  assert.deepEqual(db.runnerSessionInventory("runner-2").map((session) => session.id), ["other"]);
});

/* ----------------------------- Events ---------------------------------- */

test("appendEvent + listEvents return events in seq order with stable ids", () => {
  const db = withRunner();
  db.createSession(newSession());

  const e1 = db.appendEvent("sess-1", { kind: "user_message", text: "hi" }, 100);
  const e2 = db.appendEvent("sess-1", { kind: "agent_message", text: "hello" }, 200);
  const e3 = db.appendEvent("sess-1", { kind: "agent_thought", text: "hmm" }, 300);

  assert.equal(e1.seq, 1);
  assert.equal(e2.seq, 2);
  assert.equal(e3.seq, 3);
  assert.equal(e1.sessionId, "sess-1");
  assert.equal(typeof e1.id, "number");
  // ids are stable + increasing (autoincrement)
  assert.ok(e2.id > e1.id);
  assert.ok(e3.id > e2.id);

  const events = db.listEvents("sess-1");
  assert.equal(events.length, 3);
  assert.deepEqual(events.map((e) => e.seq), [1, 2, 3]);
  assert.deepEqual(events.map((e) => e.id), [e1.id, e2.id, e3.id]);
  assert.deepEqual(events[1].payload, { kind: "agent_message", text: "hello" });
  assert.equal(events[2].ts, 300);

  // afterSeq filter
  const after = db.listEvents("sess-1", 1);
  assert.deepEqual(after.map((e) => e.seq), [2, 3]);
});

test("child registry history scans SQL-filter ordinary tools and page child evidence", () => {
  const db = withRunner();
  db.createSession(newSession());
  for (let index = 0; index < 205; index += 1) {
    db.appendEvent("sess-1", { kind: "tool_call", toolCallId: `root-${index}`, toolKind: "read",
      title: `/private/${index}`, status: "completed", text: `secret-${index}` }, index + 1);
  }
  db.appendEvent("sess-1", { kind: "tool_call", toolCallId: "early", parentToolUseId: "child",
    toolKind: "read", title: "/private/early", status: "completed" }, 299);
  db.appendEvent("sess-1", { kind: "tool_call", toolCallId: "child", toolKind: "agent",
    title: "Task: secret prompt", status: "in_progress" }, 300);
  db.appendEvent("sess-1", { kind: "tool_call", toolCallId: "nested", parentToolUseId: "child",
    toolKind: "bash", title: "curl Authorization:secret", status: "running" }, 301);

  const throughSeq = db.sessionEventTailSeq("sess-1");
  assert.equal(throughSeq, 208);
  assert.deepEqual(db.listAgentToolCallIds("sess-1", 0, throughSeq), ["child"]);
  const pages = [];
  let after = 0;
  while (true) {
    const page = db.listChildSessionProjectionPage("sess-1", ["child"], after, throughSeq, 1);
    assert.ok(page.length <= 1);
    pages.push(...page);
    if (page.length < 1) break;
    after = page.at(-1)!.seq;
  }
  assert.deepEqual(pages.map((entry) => entry.payload.kind), ["tool_call", "tool_call", "tool_call"]);
  assert.deepEqual(pages.map((entry) => entry.seq), [206, 207, 208]);
  assert.equal(JSON.stringify(pages).includes("root-"), false);
  assert.deepEqual(db.listChildSessionProjectionPage("sess-1", [], 0, throughSeq, 10), []);
  assert.throws(() => db.listChildSessionProjectionPage("sess-1", ["child"], 0, throughSeq, 2_001), /invalid event scan page/);

  const agentPlan = db.raw().prepare(
    `EXPLAIN QUERY PLAN SELECT DISTINCT json_extract(payload,'$.toolCallId') AS tool_call_id
       FROM session_events WHERE session_id=? AND seq>? AND seq<=? AND kind='tool_call'
        AND json_extract(payload,'$.toolKind')='agent'
        AND json_type(payload,'$.toolCallId')='text' ORDER BY tool_call_id`,
  ).all("sess-1", 0, throughSeq) as unknown as Array<{ detail: string }>;
  assert.ok(agentPlan.some((row) => /idx_session_events_agent_spawn_id/.test(row.detail)), agentPlan.map((row) => row.detail).join("\n"));

  const lanes = [
    ["kind='tool_call' AND json_extract(payload,'$.toolCallId')=?", "idx_session_events_tool_call_id"],
    ["kind='tool_call_update' AND json_extract(payload,'$.toolCallId')=?", "idx_session_events_tool_update_id"],
    ["json_type(payload,'$.parentToolUseId')='text' AND json_extract(payload,'$.parentToolUseId')=?",
      "idx_session_events_parent_tool_use_id"],
  ] as const;
  for (const [predicate, expectedIndex] of lanes) {
    const plan = db.raw().prepare(
      `EXPLAIN QUERY PLAN SELECT id FROM session_events WHERE session_id=? AND seq>? AND seq<=? AND ${predicate} ORDER BY seq`,
    ).all("sess-1", 0, throughSeq, "child") as unknown as Array<{ detail: string }>;
    assert.ok(plan.some((row) => row.detail.includes(expectedIndex)), plan.map((row) => row.detail).join("\n"));
  }
  const productionPlan = db.raw().prepare(
    `EXPLAIN QUERY PLAN WITH candidate_ids(id) AS (SELECT value FROM json_each(?))
     SELECT id, session_id, seq, ts, payload FROM (
       SELECT id, session_id, seq, ts, payload FROM session_events INDEXED BY idx_session_events_tool_call_id
        WHERE session_id=? AND seq>? AND seq<=? AND kind='tool_call'
          AND json_extract(payload,'$.toolCallId') IN (SELECT id FROM candidate_ids)
       UNION
       SELECT id, session_id, seq, ts, payload FROM session_events INDEXED BY idx_session_events_tool_update_id
        WHERE session_id=? AND seq>? AND seq<=? AND kind='tool_call_update'
          AND json_extract(payload,'$.toolCallId') IN (SELECT id FROM candidate_ids)
       UNION
       SELECT id, session_id, seq, ts, payload FROM session_events INDEXED BY idx_session_events_parent_tool_use_id
        WHERE session_id=? AND seq>? AND seq<=?
          AND json_type(payload,'$.parentToolUseId')='text'
          AND json_extract(payload,'$.parentToolUseId') IN (SELECT id FROM candidate_ids)
     ) ORDER BY seq LIMIT ?`,
  ).all(JSON.stringify(["child"]),
    "sess-1", 0, throughSeq,
    "sess-1", 0, throughSeq,
    "sess-1", 0, throughSeq,
    10) as unknown as Array<{ detail: string }>;
  for (const [, expectedIndex] of lanes) {
    assert.ok(productionPlan.some((row) => row.detail.includes(expectedIndex)),
      productionPlan.map((row) => row.detail).join("\n"));
  }
});

test("event export snapshots retain an immutable sequence boundary", () => {
  const db = withRunner();
  db.createSession(newSession());
  const before = { kind: "user_message", text: "before" } as const;
  const answer = { kind: "agent_message", text: "answer" } as const;
  const future = { kind: "agent_message", text: "future" } as const;
  db.appendEvent("sess-1", before, 100);
  db.appendEvent("sess-1", answer, 200);
  const snapshot = db.sessionEventSnapshot("sess-1");
  const firstBytes = Buffer.byteLength(JSON.stringify(before)) + Buffer.byteLength(JSON.stringify(answer));
  assert.deepEqual(snapshot, { throughSeq: 2, eventCount: 2, sourceBytes: firstBytes });

  db.appendEvent("sess-1", future, 300);
  assert.deepEqual(
    db.listEventsThrough("sess-1", snapshot.throughSeq, snapshot.eventCount).map((event) => event.seq),
    [1, 2],
  );
  assert.deepEqual(
    db.listTranscriptEventsThrough("sess-1", snapshot.throughSeq, snapshot.eventCount).map((event) => event.payload),
    [before, answer],
  );
  assert.deepEqual(db.sessionEventSnapshot("sess-1"), {
    throughSeq: 3,
    eventCount: 3,
    sourceBytes: firstBytes + Buffer.byteLength(JSON.stringify(future)),
  });
});

test("transcript snapshot reads leave excluded large payload members inside SQLite", () => {
  const db = withRunner();
  db.createSession(newSession());
  db.appendEvent("sess-1", {
    kind: "user_message",
    text: "visible",
    images: [{ mimeType: "image/png", data: "SU1BR0VfREFUQQ==" }],
  }, 100);
  db.appendEvent("sess-1", {
    kind: "tool_call",
    toolCallId: "tool",
    title: "hidden",
    status: "completed",
    text: "TOOL_DATA",
  }, 200);
  const snapshot = db.sessionEventSnapshot("sess-1");
  assert.deepEqual(db.listTranscriptEventsThrough("sess-1", snapshot.throughSeq, snapshot.eventCount).map((event) => event.payload), [
    { kind: "user_message", text: "visible" },
    { kind: "tool_call" },
  ]);
});

test("bounded transcript reads round-trip string message identity and reject malformed identity", () => {
  const db = withRunner();
  db.createSession(newSession());
  db.appendEvent("sess-1", { kind: "agent_message", text: "first", messageId: "provider-message" }, 100);
  assert.deepEqual(db.listTranscriptEventsThrough("sess-1", 1, 1).map((event) => event.payload), [
    { kind: "agent_message", text: "first", messageId: "provider-message" },
  ]);

  db.raw().prepare(
    "UPDATE session_events SET payload=json_set(payload, '$.messageId', 17) WHERE session_id=? AND seq=?",
  ).run("sess-1", 1);
  assert.equal(db.listTranscriptEventsThrough("sess-1", 1, 1)[0]?.payload.kind, "__invalid_transcript_source");
});

test("token_usage persistence accepts both pre-v31 totals and v31 subagent attribution", () => {
  const db = withRunner();
  db.createSession(newSession());
  db.appendEvent("sess-1", { kind: "token_usage", inputTokens: 10, outputTokens: 2 }, 100);
  db.appendEvent("sess-1", {
    kind: "token_usage",
    inputTokens: 4,
    outputTokens: 1,
    cachedInputTokens: 3,
    parentToolUseId: "task-1",
    durationMs: 1500,
  }, 200);

  assert.deepEqual(db.listEvents("sess-1").map((event) => event.payload), [
    { kind: "token_usage", inputTokens: 10, outputTokens: 2 },
    { kind: "token_usage", inputTokens: 4, outputTokens: 1, cachedInputTokens: 3, parentToolUseId: "task-1", durationMs: 1500 },
  ]);
});

function snapshot(overrides: Partial<SessionSnapshot> = {}): SessionSnapshot {
  return {
    id: "snap-1",
    workspaceId: null,
    agentId: null,
    title: "Adopted",
    status: "idle",
    driver: "codex",
    useWorktree: false,
    worktreePath: null,
    config: {},
    preview: null,
    pendingApproval: null,
    tokensIn: 0,
    tokensOut: 0,
    costUsd: 0,
    seq: 0,
    createdAt: 1000,
    updatedAt: 1000,
    ...overrides,
  };
}

test("a runner recovery action survives snapshots beside a control-plane owner question", () => {
  const db = withRunner();
  try {
    const id = "recovery-with-owner-question";
    db.createSessionFromSnapshot(snapshot({ id }), "runner-1", 2_000);
    const question: PendingApproval = { requestId: "owner-question", kind: "workflow_decision", async: true,
      title: "Owner Question", options: [] };
    const recovery: PendingApproval = { requestId: "runner-recovery:test", kind: "runner_recovery",
      title: "Relaunch Orchestrator After Runner Restart",
      options: [{ optionId: "relaunch", name: "Relaunch Orchestrator", kind: "allow_once" }] };
    db.setPendingApproval(id, question);
    db.updateSessionFromSnapshot(id, snapshot({ id, status: "input_required", pendingApproval: recovery }), 3_000);
    const current = db.getSession(id)!;
    const cards = [current.pendingApproval!, ...(current.pendingApproval?.additionalRequests ?? [])];
    assert.ok(cards.some((card) => card.kind === "runner_recovery"), "the owner must be able to relaunch without first answering the question");
    assert.ok(cards.some((card) => card.requestId === question.requestId), "the owner question remains pending");
    db.updateSessionFromSnapshot(id, snapshot({ id, status: "input_required", pendingApproval: recovery }), 4_000);
    assert.equal(db.getSession(id)!.pendingApproval?.additionalRequests?.length, 1, "replays do not duplicate the recovery action");
    db.updateSessionFromSnapshot(id, snapshot({ id, status: "idle" }), 5_000);
    assert.equal(db.getSession(id)!.status, "idle");
    assert.equal(db.getSession(id)!.pendingApproval?.requestId, question.requestId);
    assert.equal(db.getSession(id)!.pendingApproval?.additionalRequests, undefined, "a successful relaunch retires the old recovery action");
  } finally { db.close(); }
});

test("the provider-resolved model round-trips through create and update snapshots", () => {
  const db = withRunner();
  db.createSessionFromSnapshot(
    snapshot({ id: "resolved-model", config: { model: "opus" }, resolvedModel: "claude-opus-5[1m]" }),
    "runner-1",
    2_000,
  );
  assert.equal(db.getSession("resolved-model")?.model, "opus");
  assert.equal(db.getSession("resolved-model")?.resolvedModel, "claude-opus-5[1m]");

  db.updateSessionFromSnapshot(
    "resolved-model",
    snapshot({ id: "resolved-model", config: { model: "opus" }, resolvedModel: "claude-opus-5-20260701" }),
    3_000,
  );
  assert.equal(db.getSession("resolved-model")?.resolvedModel, "claude-opus-5-20260701");
});

test("provider account switch failures round-trip and clear through runner snapshots", () => {
  const db = withRunner();
  const failure = {
    providerAccountId: "personal",
    providerAccountLabel: "Personal",
    reason: "the provider could not resume this conversation",
    detectedAt: 2_000,
  };
  db.createSessionFromSnapshot(snapshot({
    id: "account-switch-failure",
    providerAccountId: "personal",
    providerAccountLabel: "Personal",
    providerAccountSwitchFailure: failure,
  }), "runner-1", 2_000);
  assert.deepEqual(db.getSession("account-switch-failure")?.providerAccountSwitchFailure, failure);

  db.updateSessionFromSnapshot(
    "account-switch-failure",
    snapshot({
      id: "account-switch-failure",
      providerAccountId: "work",
      providerAccountLabel: "Work",
      providerAccountSwitchFailure: null,
    }),
    3_000,
  );
  assert.equal(db.getSession("account-switch-failure")?.providerAccountSwitchFailure, undefined);
  assert.equal(db.getSession("account-switch-failure")?.providerAccountId, "work");
});

test("provider-HOME launch refusals round-trip, survive an older runner's snapshot, and clear (#3240)", () => {
  const db = withRunner();
  const refusal = { code: "foreign_owner" as const, provider: "claude" as const, providerAccountId: "work",
    providerAccountLabel: "Work", detectedAt: 2_000 };
  db.createSessionFromSnapshot(snapshot({ id: "launch-refusal", providerHomeRefusal: refusal }), "runner-1", 2_000);
  assert.deepEqual(db.getSession("launch-refusal")?.providerHomeRefusal, refusal);

  db.updateSessionFromSnapshot("launch-refusal", snapshot({ id: "launch-refusal" }), 3_000);
  assert.deepEqual(db.getSession("launch-refusal")?.providerHomeRefusal, refusal, "an absent field keeps it");

  db.updateSessionFromSnapshot("launch-refusal", snapshot({ id: "launch-refusal",
    providerHomeRefusal: { ...refusal, home: "/home/user/.claude" } as never }), 4_000);
  assert.equal(db.getSession("launch-refusal")?.providerHomeRefusal, undefined, "a malformed refusal is not stored");

  db.updateSessionFromSnapshot("launch-refusal", snapshot({ id: "launch-refusal", providerHomeRefusal: refusal }), 5_000);
  db.updateSessionFromSnapshot("launch-refusal", snapshot({ id: "launch-refusal", providerHomeRefusal: null }), 6_000);
  assert.equal(db.getSession("launch-refusal")?.providerHomeRefusal, undefined, "null clears it");
});

test("a starting session's provider-HOME wait is stored, projected only while starting, and cleared (#3240)", () => {
  const db = withRunner();
  const summary = (id: string) => db.listSessionSummaries().find((session) => session.id === id);
  const wait = { provider: "codex" as const, cause: "holder_alive" as const, providerAccountId: "work",
    providerAccountLabel: "Work", waitingSince: 2_000, waitUntil: 3_000 };
  db.createSessionFromSnapshot(snapshot({ id: "waiting", status: "starting", providerHomeWait: wait }), "runner-1", 2_000);
  assert.deepEqual(db.getSession("waiting")?.providerHomeWait, wait);
  assert.deepEqual(summary("waiting")?.providerHomeWait, wait, "lists show it too");

  db.updateSessionFromSnapshot("waiting", snapshot({ id: "waiting", status: "starting", seq: 1 }), 3_000);
  assert.deepEqual(db.getSession("waiting")?.providerHomeWait, wait, "an older runner's absent field keeps it");

  db.updateSessionFromSnapshot("waiting", snapshot({ id: "waiting", status: "starting", seq: 2,
    providerHomeWait: { ...wait, home: "/home/user/.codex" } as never }), 4_000);
  assert.equal(db.getSession("waiting")?.providerHomeWait, undefined, "a malformed wait is not stored");

  db.updateSessionFromSnapshot("waiting", snapshot({ id: "waiting", status: "starting", seq: 3, providerHomeWait: wait }), 5_000);
  db.updateSessionFromSnapshot("waiting", snapshot({ id: "waiting", status: "starting", seq: 4, providerHomeWait: null }), 6_000);
  assert.equal(db.getSession("waiting")?.providerHomeWait, undefined, "null clears it");

  // A wait never outlives its launch: any other status hides it, and a status change ends it.
  db.updateSessionFromSnapshot("waiting", snapshot({ id: "waiting", status: "running", seq: 5, providerHomeWait: wait }), 7_000);
  assert.equal(db.getSession("waiting")?.providerHomeWait, undefined);
  assert.equal(summary("waiting")?.providerHomeWait, undefined);
  db.updateSessionStatus("waiting", "failed", 8_000);
  db.updateSessionStatus("waiting", "starting", 9_000);
  assert.equal(db.getSession("waiting")?.providerHomeWait, undefined, "a later launch starts without the old wait");
});

test("a session's worktree switch is stored, projected while it lives, kept when absent and cleared by null (#3810)", () => {
  const db = withRunner();
  const summary = (id: string) => db.listSessionSummaries().find((session) => session.id === id);
  const pending = { phase: "pending" as const, branch: "fix/switch", since: 2_000 };
  db.createSessionFromSnapshot(snapshot({ id: "switching", status: "idle", worktreeSwitch: pending }), "runner-1", 2_000);
  assert.deepEqual(db.getSession("switching")?.worktreeSwitch, pending);
  assert.deepEqual(summary("switching")?.worktreeSwitch, pending, "lists show it too");

  db.updateSessionFromSnapshot("switching", snapshot({ id: "switching", status: "starting", seq: 1 }), 3_000);
  assert.deepEqual(db.getSession("switching")?.worktreeSwitch, pending, "an older runner's absent field keeps it");

  const relaunching = { ...pending, phase: "relaunching" as const };
  db.updateSessionFromSnapshot("switching", snapshot({ id: "switching", status: "starting", seq: 2,
    worktreeSwitch: relaunching }), 4_000);
  assert.deepEqual(db.getSession("switching")?.worktreeSwitch, relaunching);

  db.updateSessionFromSnapshot("switching", snapshot({ id: "switching", status: "starting", seq: 3,
    worktreeSwitch: { ...pending, path: "/home/user/worktrees/fix" } as never }), 5_000);
  assert.equal(db.getSession("switching")?.worktreeSwitch, undefined, "a malformed switch, or one naming a path, is not stored");

  db.updateSessionFromSnapshot("switching", snapshot({ id: "switching", status: "idle", seq: 4, worktreeSwitch: pending }), 6_000);
  db.updateSessionFromSnapshot("switching", snapshot({ id: "switching", status: "idle", seq: 5, worktreeSwitch: null }), 7_000);
  assert.equal(db.getSession("switching")?.worktreeSwitch, undefined, "null clears it");

  // A finished session is switching nothing, even if the clearing snapshot never arrived.
  db.updateSessionFromSnapshot("switching", snapshot({ id: "switching", status: "idle", seq: 6, worktreeSwitch: pending }), 8_000);
  db.updateSessionStatus("switching", "stopped", 9_000);
  assert.equal(db.getSession("switching")?.worktreeSwitch, undefined);
  assert.equal(summary("switching")?.worktreeSwitch, undefined);
});

test("a session's recorded provider profile id is stored, projected, kept when absent and cleared by null (#3239)", () => {
  const db = withRunner();
  const profileId = "6f1c2d3e-4a5b-4c6d-8e7f-001122334455";
  const summary = (id: string) => db.listSessionSummaries().find((session) => session.id === id);
  db.createSessionFromSnapshot(snapshot({ id: "profiled", providerAccountId: "work", providerAccountLabel: "Work", providerProfileId: profileId }),
    "runner-1", 2_000);
  assert.equal(db.getSession("profiled")?.providerProfileId, profileId);
  assert.equal(summary("profiled")?.providerProfileId, profileId);

  // A pre-negotiation registration snapshot (or an older runner) carries no information.
  db.updateSessionFromSnapshot("profiled", snapshot({ id: "profiled", providerAccountId: "work", providerAccountLabel: "Work", seq: 1 }), 3_000);
  assert.equal(db.getSession("profiled")?.providerProfileId, profileId);

  // A malformed id is ignored rather than stored.
  db.updateSessionFromSnapshot("profiled", snapshot({ id: "profiled", providerAccountId: "work", providerProfileId: "../home", seq: 2 }), 4_000);
  assert.equal(db.getSession("profiled")?.providerProfileId, profileId);

  // A handoff to an unprofiled account reports an explicit null.
  db.updateSessionFromSnapshot("profiled", snapshot({ id: "profiled", providerAccountId: "personal", providerAccountLabel: "Personal",
    providerProfileId: null, seq: 3 }), 5_000);
  assert.equal(db.getSession("profiled")?.providerProfileId, undefined);
  assert.equal(summary("profiled")?.providerProfileId, undefined);
  assert.equal("providerProfileId" in db.getSession("profiled")!, false);

  db.createSessionFromSnapshot(snapshot({ id: "legacy", providerAccountId: "work", providerAccountLabel: "Work" }), "runner-1", 2_000);
  assert.equal(db.getSession("legacy")?.providerProfileId, undefined, "a binding made before adoption records none");
});

test("session worktree identity round-trips through create and update snapshots", () => {
  const db = withRunner();
  const first = {
    id: "wt-one", path: "/repo/wt-one", branch: "fix/one", baseRef: "origin/main",
    baseCommit: "a".repeat(40), source: "created" as const,
  };
  db.createSessionFromSnapshot(snapshot({
    id: "session-worktrees", useWorktree: true, worktreePath: first.path, worktrees: [first],
  }), "runner-1", 2_000);
  assert.deepEqual(db.getSession("session-worktrees")?.worktrees, [first]);

  const linked = { ...first, pullRequest: { url: "https://github.com/acme/repo/pull/1", state: "open" as const } };
  db.updateSessionFromSnapshot("session-worktrees", snapshot({
    id: "session-worktrees", useWorktree: true, worktreePath: first.path, worktrees: [linked],
  }), 3_000);
  assert.deepEqual(db.getSession("session-worktrees")?.worktrees, [linked]);
});

test("the adopted marker round-trips through create/update snapshot into SessionView", () => {
  const db = withRunner();
  db.createSessionFromSnapshot(snapshot({ id: "ad", adopted: true }), "runner-1", 2000);
  db.createSessionFromSnapshot(snapshot({ id: "no", adopted: false }), "runner-1", 2000);
  assert.equal(db.getSession("ad")?.adopted, true);
  assert.equal(db.getSession("no")?.adopted, false);
  // a manager-created session defaults to not-adopted
  db.createSession(newSession({ id: "mgr" }));
  assert.equal(db.getSession("mgr")?.adopted, false);
  // adopted is runner-authoritative — an updated snapshot carries it through
  db.updateSessionFromSnapshot("no", snapshot({ id: "no", adopted: true }), 3000);
  assert.equal(db.getSession("no")?.adopted, true);
});

test("follow-up facts round-trip through full and summary views, and old peers clear live claims", () => {
  const db = withRunner();
  const followUp = { state: "queued" as const, queuedAt: 1_000, retryScheduled: true };
  const snap = snapshot({ backgroundWorkState: "continuation_pending", backgroundFollowUp: followUp });
  db.createSessionFromSnapshot(snap, "runner-1", 2_000);
  const summary = () => db.listSessionSummaries().find((session) => session.id === snap.id)!;
  assert.deepEqual(db.getSession(snap.id)?.backgroundFollowUp, followUp);
  assert.deepEqual(summary().backgroundFollowUp, followUp);
  const blocked = { state: "blocked" as const, queuedAt: 1_000, blocker: "budget" as const };
  db.updateSessionFromSnapshot(snap.id, { ...snap, backgroundFollowUp: blocked }, 3_000);
  assert.deepEqual(db.getSession(snap.id)?.backgroundFollowUp, blocked);
  assert.deepEqual(summary().backgroundFollowUp, blocked);
  // Persisted rows survive projection/reload without inventing a new queue start time.
  assert.match(db.raw().prepare("SELECT background_follow_up FROM sessions WHERE id=?").get(snap.id)!.background_follow_up as string,
    /"queuedAt":1000/);
  db.updateSessionFromSnapshot(snap.id, { ...snap, backgroundFollowUp: undefined }, 4_000);
  assert.equal(db.getSession(snap.id)?.backgroundFollowUp, undefined);
  assert.equal(summary().backgroundFollowUp, undefined);
  db.close();
});

test("background work state round-trips while legacy settled sentinels clear current status", () => {
  const db = withRunner();
  db.createSessionFromSnapshot(
    snapshot({ id: "background-work", driver: "claude_code", backgroundWorkState: "running", backgroundWorkTracking: "managed" }),
    "runner-1",
    2_000,
  );
  assert.equal(db.getSession("background-work")?.backgroundWorkState, "running");
  assert.equal(db.getSession("background-work")?.backgroundWorkTracking, "managed");

  db.updateSessionFromSnapshot(
    "background-work",
    snapshot({ id: "background-work", driver: "claude_code", backgroundWorkState: "continuation_pending" }),
    2_500,
  );
  assert.equal(db.getSession("background-work")?.backgroundWorkState, "continuation_pending");
  assert.equal(db.getSession("background-work")?.backgroundWorkTracking, "managed",
    "an old-runner snapshot cannot erase the explicit tracking boundary");

  db.updateSessionFromSnapshot(
    "background-work",
    snapshot({ id: "background-work", driver: "claude_code", backgroundWorkState: "orphaned" }),
    3_000,
  );
  assert.equal(db.getSession("background-work")?.backgroundWorkState, "orphaned");

  db.updateSessionFromSnapshot(
    "background-work",
    snapshot({ id: "background-work", driver: "claude_code", backgroundWorkState: "resumed" }),
    4_000,
  );
  assert.equal(db.getSession("background-work")?.backgroundWorkState, undefined);
});

test("runner snapshots ignore missing-result evidence until the continuation is accepted", () => {
  const db = withRunner();
  const job = {
    id: "job-missing-order",
    parentTurnId: "turn-missing-order",
    runnerId: "runner-1",
    workspaceId: null,
    launchType: "agent" as const,
    registeredAt: 1_000,
    terminalStatus: "completed" as const,
    terminalObservedAt: 1_100,
    continuationRequired: true,
    continuationId: "bgcont-missing-order",
    continuationMissingResultAt: 1_300,
  };

  db.createSessionFromSnapshot(snapshot({
    id: "background-missing-order",
    driver: "claude_code",
    backgroundJobs: [job],
  }), "runner-1", 2_000);

  const unaccepted = db.getSession("background-missing-order");
  assert.equal(unaccepted?.backgroundJobs?.[0]?.continuationMissingResultAt, undefined,
    "out-of-order evidence is omitted from the public job lifecycle");
  assert.equal(unaccepted?.backgroundDeliveries?.[0]?.missingResultAt, undefined,
    "out-of-order evidence is omitted from the public delivery lifecycle");
  assert.equal(unaccepted?.backgroundDeliveries?.[0]?.watchdogState, undefined,
    "out-of-order evidence cannot manufacture an actionable terminal-missing state");

  db.updateSessionFromSnapshot("background-missing-order", snapshot({
    id: "background-missing-order",
    driver: "claude_code",
    backgroundJobs: [{
      ...job,
      continuationAcceptedAt: 1_250,
    }],
  }), 2_100);

  const accepted = db.getSession("background-missing-order");
  assert.equal(accepted?.backgroundJobs?.[0]?.continuationMissingResultAt, 1_300);
  assert.equal(accepted?.backgroundDeliveries?.[0]?.missingResultAt, 1_300);
  assert.equal(accepted?.backgroundDeliveries?.[0]?.watchdogState, "accepted_without_result",
    "accepted missing-result evidence remains actionable");
  db.close();
});

for (const parentTurnId of ["unknown", "known-parent"]) test(`historical ${parentTurnId} stopped-job snapshots remove only confirmed Result Blocked siblings`, () => {
  const db = ControlPlaneDb.open(":memory:");
  try {
    db.registerRunner(meta(), 500, PROTOCOL_VERSION);
    const job = { parentTurnId, runnerId: "runner-1", workspaceId: null,
      launchType: "workflow" as const, registeredAt: 1_000 };
    const finished = { ...job, id: "finished", terminalStatus: "completed" as const,
      terminalObservedAt: 1_100, continuationRequired: true };
    const stopped = { ...job, id: "stopped" };
    const unresolved = { ...job, id: "unresolved" };
    const state = (jobs: typeof stopped[]) => snapshot({ id: "historical-stops", driver: "claude_code",
      backgroundJobs: jobs });
    db.createSessionFromSnapshot(state([finished, stopped, unresolved]), "runner-1", 2_000);
    assert.equal(db.getSession("historical-stops")?.backgroundDeliveries?.[0]?.unfinishedSiblingJobs, 2);
    const confirmed = { ...stopped, terminalStatus: "killed" as const, terminalObservedAt: 3_000,
      continuationRequired: false, assistantResultPersistedAt: 3_000 };
    db.updateSessionFromSnapshot("historical-stops", state([finished, confirmed, unresolved]), 3_000);
    const partial = db.getSession("historical-stops")!;
    assert.equal(partial.backgroundDeliveries?.[0]?.watchdogState, "continuation_blocked");
    assert.equal(partial.backgroundDeliveries?.[0]?.unfinishedSiblingJobs, 1);
    assert.equal(partial.backgroundJobs?.find((row) => row.id === "stopped")?.terminalStatus, "killed");
    db.updateSessionFromSnapshot("historical-stops", state([finished, confirmed,
      { ...confirmed, id: "unresolved" }]), 4_000);
    assert.equal(db.getSession("historical-stops")?.backgroundDeliveries?.some((delivery) =>
      delivery.watchdogState === "continuation_blocked"), false);
    const terminal = db.getSession("historical-stops")!;
    assert.equal(terminal.backgroundWorkState, undefined);
    assert.equal(terminal.backgroundDeliveries?.[0]?.watchdogState, "terminal_without_continuation");
    assert.equal(terminal.backgroundDeliveries?.[0]?.continuationId, undefined);
  } finally { db.close(); }
});

test("acknowledging blocked results persists and never acknowledges a new result or changes jobs (#3408)", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const dir = mkdtempSync(join(tmpdir(), "blocked-ack-"));
  const path = join(dir, "control-plane.sqlite");
  let db = ControlPlaneDb.open(path);
  try {
    db.registerRunner(meta(), 500, PROTOCOL_VERSION);
    const finished = { id: "finished", parentTurnId: "turn-1", runnerId: "runner-1", workspaceId: null,
      launchType: "agent" as const, registeredAt: 1_000, terminalStatus: "completed" as const,
      terminalObservedAt: 1_100, continuationRequired: true };
    const monitor = { id: "monitor", parentTurnId: "turn-1", runnerId: "runner-1", workspaceId: null,
      launchType: "monitor" as const, registeredAt: 1_000 };
    const report = (jobs = [finished, monitor]) => snapshot({ id: "ack-blocked", driver: "claude_code",
      backgroundWorkState: "running", backgroundJobs: jobs });
    db.createSessionFromSnapshot(report(), "runner-1", 2_000);
    const blocked = db.getSession("ack-blocked")!.backgroundDeliveries![0]!;
    assert.equal(blocked.watchdogState, "continuation_blocked");
    assert.ok(blocked.blockedResultRevision);
    const targets = [{ parentTurnId: blocked.parentTurnId, revision: blocked.blockedResultRevision }];
    const jobsBefore = db.listManagedBackgroundJobs("ack-blocked");
    assert.equal(db.acknowledgeBackgroundBlockedResults("ack-blocked", targets, Date.now()), 1);
    assert.equal(db.acknowledgeBackgroundBlockedResults("ack-blocked", targets, Date.now()), 0);
    assert.deepEqual(db.listManagedBackgroundJobs("ack-blocked"), jobsBefore);
    assert.equal(db.getSession("ack-blocked")!.backgroundDeliveries![0]!.watchdogState, undefined);
    assert.ok(db.getSession("ack-blocked")!.backgroundDeliveries![0]!.blockedResultAcknowledgedAt);
    assert.deepEqual(db.listSessionSummaries().find((s) => s.id === "ack-blocked")!.backgroundDeliveries,
      db.getSession("ack-blocked")!.backgroundDeliveries);
    assert.ok(!db.getSession("ack-blocked")!.attention!.humanActions.some((a) => a.requestId.includes("background")));
    db.close();
    db = ControlPlaneDb.open(path);
    db.updateSessionFromSnapshot("ack-blocked", report(), Date.now());
    assert.ok(db.getSession("ack-blocked")!.backgroundDeliveries![0]!.blockedResultAcknowledgedAt);
    // A different result, even in the same launching turn, must raise fresh attention. A stale
    // click from another device must never acknowledge it.
    db.updateSessionFromSnapshot("ack-blocked", report([finished, monitor, { ...finished, id: "new-result" }]), Date.now());
    assert.equal(db.acknowledgeBackgroundBlockedResults("ack-blocked", targets, Date.now()), 0);
    const fresh = db.getSession("ack-blocked")!.backgroundDeliveries![0]!;
    assert.equal(fresh.watchdogState, "continuation_blocked");
    assert.notEqual(fresh.blockedResultRevision, blocked.blockedResultRevision);
    assert.equal(fresh.blockedResultAcknowledgedAt, undefined);
    assert.deepEqual(db.listSessionSummaries().find((s) => s.id === "ack-blocked")!.backgroundDeliveries,
      db.getSession("ack-blocked")!.backgroundDeliveries);
    assert.equal(db.acknowledgeBackgroundBlockedResults("ack-blocked", [{ parentTurnId: fresh.parentTurnId,
      revision: fresh.blockedResultRevision! }], Date.now()), 1);
    t.mock.timers.tick(BACKGROUND_HANDOFF_WAIT_MAX_MS);
    // A runner drops an old finished result from its inventory. The remaining acknowledged result
    // stays quiet; changing the aggregate set must not resurrect its alert.
    db.updateSessionFromSnapshot("ack-blocked", report([monitor, { ...finished, id: "new-result" }]), Date.now());
    assert.equal(db.getSession("ack-blocked")!.backgroundDeliveries![0]!.watchdogState, undefined);
    assert.ok(db.getSession("ack-blocked")!.backgroundDeliveries![0]!.blockedResultAcknowledgedAt);
    // Real terminal evidence releases the barrier normally; acknowledgement grants no retry.
    db.updateSessionFromSnapshot("ack-blocked", report([finished, { ...monitor, ...finished, id: "monitor" },
      { ...finished, id: "new-result" }]), Date.now());
    assert.equal(db.getSession("ack-blocked")!.backgroundDeliveries![0]!.watchdogState, "terminal_without_continuation");
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("blocked acknowledgement leaves concurrent results and other alerts visible beyond the projection bound (#3408)", () => {
  const db = ControlPlaneDb.open(":memory:");
  try {
    db.registerRunner(meta(), 500, PROTOCOL_VERSION);
    const jobs = Array.from({ length: 34 }, (_, index) => {
      const parentTurnId = `turn-${String(index).padStart(2, "0")}`;
      const base = { parentTurnId, runnerId: "runner-1", workspaceId: null, launchType: "agent" as const, registeredAt: 1_000 };
      return [{ ...base, id: `finished-${index}`, terminalStatus: "completed" as const,
        terminalObservedAt: 1_100, continuationRequired: true }, { ...base, id: `monitor-${index}` }];
    }).flat();
    const state = () => snapshot({ id: "many-blocked", driver: "claude_code", backgroundWorkState: "running", backgroundJobs: jobs });
    db.createSessionFromSnapshot(state(), "runner-1", 2_000);
    const targets = db.getSession("many-blocked")!.backgroundDeliveries!.map((delivery) => ({
      parentTurnId: delivery.parentTurnId, revision: delivery.blockedResultRevision!,
    }));
    assert.equal(targets.length, 32);
    // A new result appears after this dashboard rendered, before its acknowledgement reaches us.
    jobs.push({ ...jobs[0]!, id: "concurrent-result" });
    db.updateSessionFromSnapshot("many-blocked", state(), Date.now());
    assert.equal(db.acknowledgeBackgroundBlockedResults("many-blocked", targets, Date.now()), 32);
    const view = db.getSession("many-blocked")!;
    const blocked = view.backgroundDeliveries!.filter((delivery) => delivery.watchdogState === "continuation_blocked");
    assert.deepEqual(blocked.map((delivery) => delivery.parentTurnId), ["turn-00", "turn-32", "turn-33"]);
    assert.deepEqual(db.listSessionSummaries().find((s) => s.id === view.id)!.backgroundDeliveries, view.backgroundDeliveries);
    assert.equal(db.listManagedBackgroundJobs(view.id).filter((job) => !job.terminalStatus).length, 34);
  } finally { db.close(); }
});

test("a finished job whose sibling never finishes is a blocked delivery, and a listed job past the bound is reported as stalled (#1651)", () => {
  const db = ControlPlaneDb.open(":memory:");
  try {
    db.registerRunner(meta(), 500, PROTOCOL_VERSION);
    const finished = {
      id: "shell-1", parentTurnId: "turn-1", runnerId: "runner-1", workspaceId: null,
      launchType: "shell" as const, registeredAt: 1_000,
      terminalStatus: "completed" as const, terminalObservedAt: 1_100, continuationRequired: true,
    };
    const monitor = {
      id: "monitor-1", parentTurnId: "turn-1", runnerId: "runner-1", workspaceId: null,
      launchType: "monitor" as const, registeredAt: 900,
    };
    db.createSessionFromSnapshot(snapshot({
      id: "blocked", driver: "claude_code", backgroundWorkState: "running", backgroundJobs: [finished, monitor],
    }), "runner-1", 2_000);
    // The runner records a continuation only once every job from the turn is terminal, so the
    // finished job's result is blocked, not pending.
    assert.deepEqual(db.getSession("blocked")?.backgroundDeliveries, [{
      parentTurnId: "turn-1", jobCount: 1, terminalCount: 1,
      watchdogState: "continuation_blocked", unfinishedSiblingJobs: 1,
      blockedResultRevision: '[["shell-1",1000]]',
    }]);
    const before = db.listManagedBackgroundJobs("blocked", 2_000 + BACKGROUND_JOB_STALL_MS - 1);
    assert.equal(before.find((job) => job.id === "monitor-1")?.stalledSince, undefined);
    const after = db.listManagedBackgroundJobs("blocked", 2_000 + BACKGROUND_JOB_STALL_MS);
    assert.equal(after.find((job) => job.id === "monitor-1")?.stalledSince, 2_000 + BACKGROUND_JOB_STALL_MS,
      "a listed job with no terminal status past the bound is reported as stalled");
    assert.equal(after.find((job) => job.id === "shell-1")?.stalledSince, undefined, "a terminal job never stalls");

    // A sibling the runner no longer lists cannot block: only present work counts.
    db.updateSessionFromSnapshot("blocked", snapshot({
      id: "blocked", driver: "claude_code", backgroundWorkState: "continuation_pending", backgroundJobs: [finished],
    }), 3_000);
    assert.deepEqual(db.getSession("blocked")?.backgroundDeliveries, [{
      parentTurnId: "turn-1", jobCount: 1, terminalCount: 1, watchdogState: "terminal_without_continuation",
    }]);
    assert.equal(db.listManagedBackgroundJobs("blocked", 2_000 + 2 * BACKGROUND_JOB_STALL_MS)
      .find((job) => job.id === "monitor-1")?.stalledSince, undefined, "a job that is no longer listed is not stalled");

    // The monitor ends: the same turn is merely pending its continuation.
    db.updateSessionFromSnapshot("blocked", snapshot({
      id: "blocked", driver: "claude_code", backgroundWorkState: "continuation_pending",
      backgroundJobs: [finished, { ...monitor, terminalStatus: "killed" as const, terminalObservedAt: 2_500, continuationRequired: true }],
    }), 4_000);
    assert.deepEqual(db.getSession("blocked")?.backgroundDeliveries, [{
      parentTurnId: "turn-1", jobCount: 2, terminalCount: 2, watchdogState: "terminal_without_continuation",
    }]);
  } finally {
    db.close();
  }
});

for (const skewHours of [-2, 2]) {
  test(`job bounds follow first receipts across replay with runner offset ${skewHours}h (#3138)`, (t) => {
    const start = Date.now();
    t.mock.timers.enable({ apis: ["Date"], now: start });
    const db = ControlPlaneDb.open(":memory:");
    t.after(() => db.close());
    db.registerRunner(meta(), start, PROTOCOL_VERSION);
    const hub = new Hub(db);
    hub.attachRunner("runner-1", { send() {} });
    const id = "skew";
    const registeredAt = start + skewHours * 3_600_000;
    const monitor = { id: "monitor", parentTurnId: "turn", runnerId: "runner-1", workspaceId: null,
      launchType: "monitor" as const, registeredAt };
    const report = (done: boolean) => snapshot({ id, driver: "claude_code", backgroundWorkState: "running",
      backgroundJobs: [monitor, { ...monitor, id: "shell", launchType: "shell", ...(done ? {
        terminalStatus: "completed" as const, terminalObservedAt: registeredAt + 100, continuationRequired: true,
      } : {}) }] });
    db.createSessionFromSnapshot(report(false), "runner-1", start);
    db.updateSessionFromSnapshot(id, report(false), start + 50);
    db.updateSessionFromSnapshot(id, report(true), start + 100);
    db.updateSessionFromSnapshot(id, report(false), start + 150);
    db.updateSessionFromSnapshot(id, report(true), start + 200);

    const stall = start + 3_600_000;
    const blocked = stall + 100;
    const running = (now: number) => db.listManagedBackgroundJobs(id, now).find(job => job.id === "monitor")!;
    assert.equal(running(stall).registeredAt, registeredAt);
    assert.equal(running(stall - 1).stalledSince, undefined);
    assert.equal(running(stall).stalledSince, stall);
    assert.equal(db.campaignChildWait(id, stall - 1), "background_job");
    assert.equal(db.campaignChildWait(id, stall), null);
    const published: Array<ReturnType<typeof db.getSession>> = [];
    hub.addUiClient({ send(data) {
      const message = JSON.parse(data);
      if (message.type === "session_upsert") published.push(message.session);
    } });
    const summary = () => db.listSessionSummaries().find(session => session.id === id)!;
    t.mock.timers.setTime(blocked - 1);
    assert.equal(db.getSession(id)!.backgroundDeliveries![0]!.watchdogState, undefined);
    assert.equal(summary().backgroundDeliveries![0]!.watchdogState, undefined);
    assert.deepEqual(db.getSession(id)!.attention?.humanActions ?? [], []);
    assert.equal(hub.publishHeldResultsReachingBound(blocked - 5_001, blocked - 1), 0);
    t.mock.timers.setTime(blocked);
    assert.equal(hub.publishHeldResultsReachingBound(blocked - 1, blocked), 1);
    assert.equal(hub.publishHeldResultsReachingBound(blocked, blocked + 5_000), 0);
    assert.equal(published.length, 1);
    for (const view of [db.getSession(id)!, summary(), published[0]!]) {
      assert.equal(view.backgroundDeliveries![0]!.watchdogState, "continuation_blocked");
      assert.deepEqual(view.attention?.humanActions.map(action => action.requestId), ["background-recovery:turn"]);
    }
  });
}

test("upgrading and replaying legacy jobs does not reset either bound (#3138)", () => {
  const dir = mkdtempSync(join(tmpdir(), "legacy-jobs-"));
  const path = join(dir, "control-plane.sqlite");
  let db = ControlPlaneDb.open(path);
  try {
    db.registerRunner(meta(), 500, PROTOCOL_VERSION);
    const job = { id: "monitor", parentTurnId: "turn", runnerId: "runner-1", workspaceId: null,
      launchType: "monitor" as const, registeredAt: 1_000 };
    const report = snapshot({ id: "legacy", driver: "claude_code", backgroundWorkState: "running",
      backgroundJobs: [job, { ...job, id: "done", terminalStatus: "completed", terminalObservedAt: 1_500,
        continuationRequired: true }] });
    db.createSessionFromSnapshot(report, "runner-1", 2_000);
    db.raw().exec(`DROP INDEX idx_managed_background_jobs_held_receipts;
      ALTER TABLE managed_background_jobs DROP COLUMN registration_received_at;
      ALTER TABLE managed_background_jobs DROP COLUMN terminal_received_at;`);
    db.close();
    db = ControlPlaneDb.open(path);
    db.updateSessionFromSnapshot("legacy", report, 3_000);
    assert.equal(db.raw().prepare(`SELECT 1 FROM managed_background_jobs
      WHERE registration_received_at IS NOT NULL OR terminal_received_at IS NOT NULL`).get(), undefined);
    const stall = 1_000 + BACKGROUND_JOB_STALL_MS;
    assert.equal(db.listManagedBackgroundJobs("legacy", stall).find(row => row.id === "monitor")?.stalledSince, stall);
    const blocked = 1_500 + BACKGROUND_HANDOFF_WAIT_MAX_MS;
    assert.deepEqual(db.sessionsWithHeldResultsReachingBound(blocked - 1, blocked), ["legacy"]);
  } finally { db.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("a held-back result is not blocked while its parent turn runs, and is Result Blocked only past the bound (#3073)", () => {
  const db = ControlPlaneDb.open(":memory:");
  try {
    db.registerRunner(meta(), 500, PROTOCOL_VERSION);
    let liveTurn: string | undefined = "turn-1";
    db.setLiveTurnSource((sessionId) => sessionId === "held" ? liveTurn : undefined);
    const job = (id: string, parentTurnId: string, finishedAt?: number) => ({
      id, parentTurnId, runnerId: "runner-1", workspaceId: null, launchType: "agent" as const, registeredAt: 1_000,
      ...(finishedAt === undefined ? {} : { terminalStatus: "completed" as const, terminalObservedAt: finishedAt, continuationRequired: true }),
    });
    const report = (finishedAt: number, parentTurnId = "turn-1") => db.updateSessionFromSnapshot("held", snapshot({
      id: "held", driver: "claude_code", backgroundWorkState: "running",
      backgroundJobs: [job(`shell-${parentTurnId}`, parentTurnId, finishedAt), job(`agent-${parentTurnId}`, parentTurnId)],
    }), finishedAt);
    const delivery = () => db.getSession("held")?.backgroundDeliveries;
    const summary = () => db.listSessionSummaries().find((session) => session.id === "held");
    const recovery = () => db.getSession("held")?.attention?.humanActions.map((action) => action.requestId) ?? [];
    db.createSessionFromSnapshot(snapshot({ id: "held", driver: "claude_code", status: "running" }), "runner-1", 1_000);
    const long = Date.now() - BACKGROUND_HANDOFF_WAIT_MAX_MS - 60_000;
    report(long);
    const waiting = [{ parentTurnId: "turn-1", jobCount: 1, terminalCount: 1, unfinishedSiblingJobs: 1 }];
    // The parent turn is still running: however long the result has waited, it is not blocked.
    assert.deepEqual(delivery(), waiting);
    assert.deepEqual(summary()?.backgroundDeliveries, waiting, "the Sessions list agrees with the session");
    assert.deepEqual(recovery(), [], "nothing asks the person while the turn runs");

    // A job started outside any runner turn may belong to whichever turn is running.
    db.updateSessionFromSnapshot("held", snapshot({ id: "held", driver: "claude_code", backgroundJobs: [] }), Date.now());
    report(long, "unknown");
    liveTurn = "provider:3";
    assert.deepEqual(delivery(), [{ ...waiting[0], parentTurnId: "unknown" }]);

    // After the turn, a result an unfinished sibling has held back for less than the bound only waits.
    liveTurn = undefined;
    db.raw().prepare("DELETE FROM managed_background_jobs WHERE session_id='held'").run();
    const recent = Date.now() - 60_000;
    report(recent);
    assert.deepEqual(delivery(), waiting);
    assert.deepEqual(summary()?.backgroundDeliveries, waiting);
    assert.deepEqual(recovery(), []);
    // A later turn running is not the parent turn.
    liveTurn = "turn-2";
    assert.deepEqual(delivery(), waiting);

    // Past the bound it is Result Blocked, everywhere, and the sweep names the session when it crosses.
    db.raw().prepare("UPDATE managed_background_jobs SET terminal_received_at=? WHERE session_id='held' AND job_id='shell-turn-1'")
      .run(long);
    const blocked = [{ ...waiting[0], watchdogState: "continuation_blocked", blockedResultRevision: '[["shell-turn-1",1000]]' }];
    assert.deepEqual(delivery(), blocked);
    assert.deepEqual(summary()?.backgroundDeliveries, blocked);
    assert.deepEqual(recovery(), ["background-recovery:turn-1"]);
    const crossed = long + BACKGROUND_HANDOFF_WAIT_MAX_MS;
    assert.deepEqual(db.sessionsWithHeldResultsReachingBound(crossed - 5_000, crossed), ["held"]);
    assert.deepEqual(db.sessionsWithHeldResultsReachingBound(crossed, crossed + 5_000), [],
      "a session is republished once, when its bound passes");
    // The live turn is read on every view, not captured when the job was reported.
    liveTurn = "turn-1";
    assert.deepEqual(delivery(), waiting);
  } finally {
    db.close();
  }
});

test("linking a previously listed provider task to its launch preserves the earlier receipt (#3138)", () => {
  const db = withRunner();
  try {
    const launch = { id: "tool:launch", parentTurnId: "turn", runnerId: "runner-1", workspaceId: null,
      launchType: "agent" as const, registeredAt: 1_000 };
    const provider = { ...launch, id: "provider", registeredAt: 1_010 };
    const base = snapshot({ driver: "claude_code", backgroundWorkState: "running" });
    db.createSessionFromSnapshot({ ...base, backgroundJobs: [launch] }, "runner-1", 2_000);
    db.updateSessionFromSnapshot(base.id, { ...base, backgroundJobs: [launch, provider] }, 2_100);
    const linked = { ...base, backgroundJobs: [{ ...provider, replacesJobId: launch.id }] };
    db.updateSessionFromSnapshot(base.id, linked, 2_200);
    db.updateSessionFromSnapshot(base.id, linked, 2_300);
    const cutoff = 2_000 + BACKGROUND_JOB_STALL_MS;
    assert.deepEqual(db.listManagedBackgroundJobs(base.id, cutoff).map(job =>
      [job.id, job.registeredAt, job.stalledSince]), [["provider", provider.registeredAt, cutoff]]);
  } finally { db.close(); }
});

test("a provider task id that supersedes its launch's provisional record leaves one job row (#3073)", () => {
  const db = ControlPlaneDb.open(":memory:");
  try {
    db.registerRunner(meta(), 500, PROTOCOL_VERSION);
    const agent = { parentTurnId: "turn-1", runnerId: "runner-1", workspaceId: null, launchType: "agent" as const, registeredAt: 1_000 };
    db.createSessionFromSnapshot(snapshot({ id: "promoted", driver: "claude_code", backgroundWorkState: "running",
      backgroundJobs: [{ ...agent, id: "tool:toolu_1" }, { ...agent, id: "tool:toolu_2" }] }), "runner-1", 2_000);
    // A runner that names the superseded record: the provisional row goes. One that does not leaves
    // a tombstone it no longer lists, as before.
    db.updateSessionFromSnapshot("promoted", snapshot({ id: "promoted", driver: "claude_code", backgroundWorkState: "running",
      backgroundJobs: [{ ...agent, id: "a01157", replacesJobId: "tool:toolu_1" }, { ...agent, id: "a05678" }] }), 2_100);
    const jobs = () => db.listManagedBackgroundJobs("promoted").map((job) => [job.id, job.sourcePresent]);
    assert.deepEqual(jobs().sort(), [["a01157", true], ["a05678", true], ["tool:toolu_2", false]]);
    const cutoff = 2_000 + BACKGROUND_JOB_STALL_MS;
    assert.deepEqual(db.listManagedBackgroundJobs("promoted", cutoff).filter((job) => job.stalledSince)
      .map((job) => job.id), ["a01157"], "a promotion keeps the launch receipt");
    // A record the snapshot still lists is never dropped this way.
    db.updateSessionFromSnapshot("promoted", snapshot({ id: "promoted", driver: "claude_code", backgroundWorkState: "running",
      backgroundJobs: [{ ...agent, id: "a01157", replacesJobId: "tool:toolu_1" },
        { ...agent, id: "a05678", replacesJobId: "a01157" }] }), 2_200);
    assert.deepEqual(jobs().sort(), [["a01157", true], ["a05678", true], ["tool:toolu_2", false]]);
  } finally {
    db.close();
  }
});

test("who ended a killed job reaches the job view by role, keeps its first account, and survives a restart (#1849)", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-background-ended-by-"));
  const dbPath = join(root, "control-plane.db");
  const killed = (id: string, endedBy?: unknown) => ({
    id, parentTurnId: "turn-1", runnerId: "runner-1", workspaceId: null,
    launchType: "monitor" as const, registeredAt: 1_000,
    terminalStatus: "killed" as const, terminalObservedAt: 1_500, continuationRequired: false,
    ...(endedBy === undefined ? {} : { endedBy: endedBy as ManagedBackgroundJobSnapshot["endedBy"] }),
  });
  const owner = { actor: { kind: "user" }, reason: "stop_request", endedAt: 1_500 };
  const orchestrator = { actor: { kind: "orchestrator", sessionId: "s_parent" }, reason: "stop_request", endedAt: 1_510 };
  const bound = { actor: { kind: "runner" }, reason: "handoff_wait_bound", endedAt: 1_520 };
  const restart = { actor: { kind: "runner" }, reason: "session_restart", endedAt: 1_530 };
  const jobs = [
    killed("owner", owner),
    killed("orchestrator", orchestrator),
    killed("bound", bound),
    killed("restart", restart),
    killed("on-its-own"),
    // Malformed accounts drop only the account: an account id, an unknown reason, a bare
    // orchestrator, and an account on a job that did not end killed.
    killed("with-account", { actor: { kind: "user", userId: "usr_private" }, reason: "stop_request", endedAt: 1_500 }),
    killed("unknown-reason", { actor: { kind: "runner" }, reason: "tidy_up", endedAt: 1_500 }),
    killed("bare-orchestrator", { actor: { kind: "orchestrator" }, reason: "stop_request", endedAt: 1_500 }),
    { ...killed("completed", owner), terminalStatus: "completed" as const },
  ];
  let db = ControlPlaneDb.open(dbPath);
  try {
    db.registerRunner(meta(), 500, PROTOCOL_VERSION);
    db.createSessionFromSnapshot(snapshot({ id: "ended", driver: "claude_code", backgroundJobs: jobs }), "runner-1", 2_000);
    const expected = new Map<string, unknown>([
      ["owner", owner], ["orchestrator", orchestrator], ["bound", bound], ["restart", restart],
      ["on-its-own", undefined], ["with-account", undefined], ["unknown-reason", undefined],
      ["bare-orchestrator", undefined], ["completed", undefined],
    ]);
    const endedBy = () => new Map(db.listManagedBackgroundJobs("ended", 3_000).map((job) => [job.id, job.endedBy]));
    assert.deepEqual(endedBy(), expected);
    assert.deepEqual(new Map(db.getSession("ended")?.backgroundJobs?.map((job) => [job.id, job.endedBy])), expected);
    assert.equal(JSON.stringify(db.getSession("ended")).includes("usr_private"), false);

    // A later snapshot cannot rewrite who ended a job, and one without the field (a pre-v192
    // runner reconnecting) does not erase it.
    db.updateSessionFromSnapshot("ended", snapshot({
      id: "ended", driver: "claude_code",
      backgroundJobs: [
        killed("owner", orchestrator), killed("orchestrator"), killed("on-its-own", bound),
        // A conflicting report cannot attach an account to a job already recorded as completed.
        killed("completed", owner),
      ],
    }), 4_000);
    assert.deepEqual(endedBy().get("owner"), owner);
    assert.deepEqual(endedBy().get("orchestrator"), orchestrator);
    assert.deepEqual(endedBy().get("on-its-own"), bound, "an account arriving after the terminal status is kept");
    const completed = db.listManagedBackgroundJobs("ended", 3_000).find((job) => job.id === "completed");
    assert.deepEqual([completed?.terminalStatus, completed?.endedBy], ["completed", undefined]);

    db.close();
    db = ControlPlaneDb.open(dbPath);
    assert.deepEqual(endedBy().get("orchestrator"), orchestrator, "the account survives a control-plane restart");
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("managed background delivery stages survive reconnect, hydration, acknowledgement, and restart", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-background-delivery-"));
  const dbPath = join(root, "control-plane.db");
  try {
    let db = ControlPlaneDb.open(dbPath);
    db.registerRunner(meta(), 500, PROTOCOL_VERSION);
    const baseJob = {
      id: "job-1",
      parentTurnId: "turn-1",
      runnerId: "runner-1",
      workspaceId: null,
      launchType: "agent" as const,
      registeredAt: 1_000,
      terminalStatus: "completed" as const,
      terminalObservedAt: 1_100,
      continuationRequired: true,
    };
    db.createSessionFromSnapshot(snapshot({
      id: "background-delivery",
      driver: "claude_code",
      historyEpoch: 4,
      backgroundWorkState: "continuation_pending",
      backgroundJobs: [baseJob],
    }), "runner-1", 2_000);
    assert.deepEqual({ ...db.raw().prepare(
      `SELECT runner_id, workspace_id, project_location_id
         FROM managed_background_jobs WHERE session_id=? AND job_id=?`,
    ).get("background-delivery", "job-1") }, {
      runner_id: "runner-1",
      workspace_id: null,
      project_location_id: null,
    });
    assert.deepEqual(db.getSession("background-delivery")?.backgroundDeliveries, [{
      parentTurnId: "turn-1",
      jobCount: 1,
      terminalCount: 1,
      watchdogState: "terminal_without_continuation",
    }]);
    assert.deepEqual(db.getSession("background-delivery")?.backgroundJobs, [{
      id: "job-1",
      parentTurnId: "turn-1",
      launchType: "agent",
      registeredAt: 1_000,
      lastObservedAt: 2_000,
      sourcePresent: true,
      terminalStatus: "completed",
      terminalObservedAt: 1_100,
      continuationRequired: true,
    }]);

    db.updateSessionFromSnapshot("background-delivery", snapshot({
      id: "background-delivery",
      driver: "claude_code",
      backgroundWorkState: "continuation_pending",
      backgroundJobs: [{
        ...baseJob,
        continuationId: "bgcont-1",
        continuationQueuedAt: 1_200,
        continuationSubmittedAt: 1_300,
        continuationAcceptedAt: 1_400,
      }],
    }), 2_100);
    assert.equal(
      db.getSession("background-delivery")?.backgroundDeliveries?.[0]?.watchdogState,
      undefined,
      "provider acceptance alone remains plausibly in flight",
    );

    db.updateSessionFromSnapshot("background-delivery", snapshot({
      id: "background-delivery",
      driver: "claude_code",
      backgroundJobs: [{
        ...baseJob,
        continuationId: "bgcont-1",
        continuationQueuedAt: 1_200,
        continuationSubmittedAt: 1_300,
        continuationAcceptedAt: 1_400,
        continuationMissingResultAt: 1_450,
      }],
    }), 2_150);
    assert.equal(
      db.getSession("background-delivery")?.backgroundDeliveries?.[0]?.watchdogState,
      "accepted_without_result",
    );
    assert.equal(db.acknowledgeBackgroundMissingResult("background-delivery", "bgcont-1", 1_475), true);
    assert.equal(db.acknowledgeBackgroundMissingResult("background-delivery", "bgcont-1", 1_476), false);
    assert.equal(db.getSession("background-delivery")?.backgroundDeliveries?.[0]?.watchdogState, undefined);

    db.updateSessionFromSnapshot("background-delivery", snapshot({
      id: "background-delivery",
      driver: "claude_code",
      backgroundWorkState: "resumed",
      backgroundJobs: [{
        ...baseJob,
        continuationId: "bgcont-1",
        continuationQueuedAt: 1_200,
        continuationSubmittedAt: 1_300,
        continuationAcceptedAt: 1_400,
        assistantResultPersistedAt: 1_500,
      }],
    }), 2_200);
    assert.equal(
      db.getSession("background-delivery")?.backgroundDeliveries?.[0]?.watchdogState,
      "result_not_projected",
    );

    db.appendEvent("background-delivery", {
      kind: "background_continuation_delivered",
      continuationId: "bgcont-1",
      parentTurnId: "turn-1",
    }, 1_500);
    const projected = db.getSession("background-delivery")?.backgroundDeliveries?.[0];
    assert.equal(projected?.missingResultAt, 1_450, "late proof preserves the missing-result audit boundary");
    assert.equal(projected?.missingResultAcknowledgedAt, 1_475);
    assert.equal(projected?.transcriptProjectedAt, 1_500);
    assert.equal(projected?.notificationQueuedAt, 1_500);
    assert.equal(projected?.watchdogState, "dashboard_observation_pending");
    assert.equal(db.acknowledgeBackgroundDelivery("background-delivery", "bgcont-1", 1_600), true);
    assert.equal(db.acknowledgeBackgroundDelivery("background-delivery", "bgcont-1", 1_700), false);
    assert.equal(db.getSession("background-delivery")?.backgroundDeliveries?.[0]?.watchdogState, undefined);

    // A pre-v82 reconnect omits the inventory; it must not erase already-acknowledged evidence.
    db.updateSessionFromSnapshot("background-delivery", snapshot({
      id: "background-delivery",
      driver: "claude_code",
      backgroundWorkState: "resumed",
    }), 2_300);
    assert.equal(db.getSession("background-delivery")?.backgroundDeliveries?.[0]?.dashboardObservedAt, 1_600);

    const reset = db.reconcileRunnerHistory("background-delivery", 5, 1);
    assert.equal(reset?.reset, true);
    assert.equal(
      db.getSession("background-delivery")?.backgroundDeliveries?.[0]?.watchdogState,
      "result_not_projected",
    );
    assert.equal(
      db.getSession("background-delivery")?.backgroundDeliveries?.[0]?.dashboardObservedAt,
      1_600,
      "history replacement invalidates projection without inventing a second notification",
    );
    assert.equal(db.appendHydratedPage(
      "background-delivery",
      { afterSeq: 0, historyEpoch: 5, eventEpoch: reset!.eventEpoch },
      [{
        seq: 1,
        ts: 1_500,
        payload: {
          kind: "background_continuation_delivered",
          continuationId: "bgcont-1",
          parentTurnId: "turn-1",
        },
      }],
    ).applied, true);
    assert.equal(db.getSession("background-delivery")?.backgroundDeliveries?.[0]?.watchdogState, undefined);

    db.createSessionFromSnapshot(snapshot({
      id: "background-required-promotion",
      backgroundJobs: [{
        id: "job-promote",
        parentTurnId: "turn-promote",
        runnerId: "runner-1",
        workspaceId: null,
        launchType: "unknown",
        registeredAt: 10,
        continuationRequired: false,
      }],
    }), "runner-1", 2_350);
    db.updateSessionFromSnapshot("background-required-promotion", snapshot({
      id: "background-required-promotion",
      backgroundJobs: [{
        id: "job-promote",
        parentTurnId: "turn-promote",
        runnerId: "runner-1",
        workspaceId: null,
        launchType: "agent",
        registeredAt: 10,
        terminalStatus: "completed",
        terminalObservedAt: 20,
        continuationRequired: true,
        continuationId: "bgcont-promote",
        continuationAcceptedAt: 30,
        continuationMissingResultAt: 31,
      }],
    }), 2_360);
    assert.equal(
      db.getSession("background-required-promotion")?.backgroundDeliveries?.[0]?.watchdogState,
      "accepted_without_result",
      "runner facts advance monotonically from provisional false/unknown values",
    );

    assert.doesNotThrow(() => db.createSessionFromSnapshot(snapshot({
      id: "background-malformed",
      backgroundJobs: [
        null,
        { ...baseJob, id: null },
        { ...baseJob, workspaceId: undefined },
        { ...baseJob, continuationAcceptedAt: "not-a-timestamp" },
      ] as never,
    }), "runner-1", 2_370));
    assert.equal(Number(db.raw().prepare(
      "SELECT COUNT(*) AS count FROM managed_background_jobs WHERE session_id=?",
    ).get("background-malformed")?.count), 0, "malformed runtime JSON is ignored instead of throwing");

    db.createSessionFromSnapshot(snapshot({
      id: "background-stopped",
      status: "running",
      backgroundJobs: [{
        ...baseJob,
        id: "job-stopped",
        continuationId: "bgcont-stopped",
        continuationAcceptedAt: 40,
        continuationMissingResultAt: 41,
      }],
    }), "runner-1", 2_380);
    assert.equal(
      db.getSession("background-stopped")?.backgroundDeliveries?.[0]?.watchdogState,
      "accepted_without_result",
    );
    db.updateSessionFromSnapshot("background-stopped", snapshot({
      id: "background-stopped",
      status: "stopped",
      backgroundJobs: [],
    }), 2_390);
    assert.equal(
      db.getSession("background-stopped")?.backgroundDeliveries?.[0]?.watchdogState,
      undefined,
      "a deliberately stopped session retains evidence without a permanent incomplete-stage alarm",
    );
    assert.equal(Number((db.raw().prepare(
      "SELECT source_present FROM managed_background_jobs WHERE session_id=? AND job_id=?",
    ).get("background-stopped", "job-stopped") as { source_present: number }).source_present), 0);
    db.updateSessionFromSnapshot("background-stopped", snapshot({
      id: "background-stopped",
      status: "starting",
      backgroundJobs: [],
    }), 2_400);
    assert.equal(
      db.getSession("background-stopped")?.backgroundDeliveries?.[0]?.watchdogState,
      undefined,
      "same-session restart cannot resurrect evidence retired by the authoritative empty inventory",
    );
    db.close();

    db = ControlPlaneDb.open(dbPath);
    assert.equal(db.getSession("background-delivery")?.backgroundDeliveries?.[0]?.dashboardObservedAt, 1_600);
    assert.equal(db.getSession("background-delivery")?.backgroundDeliveries?.[0]?.missingResultAcknowledgedAt, 1_475,
      "missing-result acknowledgement survives a control-plane restart");
    assert.equal(db.getSession("background-delivery")?.backgroundJobs?.[0]?.assistantResultPersistedAt, 1_500,
      "job inventory survives a control-plane restart with its delivery timestamp");

    db.createSessionFromSnapshot(snapshot({
      id: "background-indexed",
      driver: "claude_code",
      historyEpoch: 4,
      seq: 1,
      backgroundJobs: [{
        ...baseJob,
        id: "job-2",
        parentTurnId: "turn-2",
        continuationId: "bgcont-2",
        continuationAcceptedAt: 2_400,
        assistantResultPersistedAt: 2_500,
      }],
    }), "runner-1", 2_400);
    const applied = db.appendHydratedPage(
      "background-indexed",
      { afterSeq: 0, historyEpoch: 4, eventEpoch: 0 },
      [{
        seq: 1,
        ts: 2_500,
        payload: {
          kind: "background_continuation_delivered",
          continuationId: "bgcont-2",
          parentTurnId: "turn-2",
        },
      }],
    );
    assert.equal(applied.applied, true);
    assert.equal(
      db.getSession("background-indexed")?.backgroundDeliveries?.[0]?.watchdogState,
      "dashboard_observation_pending",
    );
    db.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("managed background job views are bounded, prioritize active work, and omit runner-local fields", () => {
  const db = withRunner();
  const jobs = Array.from({ length: 140 }, (_, index) => ({
    id: `job-${String(index).padStart(3, "0")}`,
    parentTurnId: `turn-${index}`,
    runnerId: "runner-1",
    workspaceId: null,
    launchType: index === 0 ? "monitor" as const : "shell" as const,
    registeredAt: index + 1,
    ...(index === 0 ? {} : {
      terminalStatus: "completed" as const,
      terminalObservedAt: index + 101,
      continuationRequired: false,
      assistantResultPersistedAt: index + 201,
    }),
  }));
  db.createSessionFromSnapshot(snapshot({
    id: "background-bounded",
    driver: "claude_code",
    backgroundWorkState: "running",
    backgroundJobs: jobs,
  }), "runner-1", 1_000);

  const session = db.getSession("background-bounded");
  const view = session?.backgroundJobs ?? [];
  assert.equal(view.length, 128);
  assert.equal(session?.backgroundJobsTruncated, true);
  assert.equal(session?.backgroundJobsAvailable, true);
  const listed = db.listSessions({ includeArchived: true })
    .find((candidate) => candidate.id === "background-bounded");
  assert.equal(listed?.backgroundJobs, undefined,
    "bulk session projections do not query or broadcast the per-job inspection payload");
  assert.equal(listed?.backgroundJobsTruncated, undefined);
  assert.equal(listed?.backgroundJobsAvailable, true,
    "bulk projections retain the compact signal needed to load the inspection payload on demand");
  db.createSession(newSession({ id: "background-empty" }));
  assert.equal(db.getSession("background-empty")?.backgroundJobsAvailable, false,
    "current control planes explicitly distinguish an empty inventory from an unsupported projection");
  assert.ok(view.some((job) => job.id === "job-000"), "unresolved active work survives history truncation");
  const safeKeys = new Set([
    "id", "parentTurnId", "launchType", "registeredAt", "lastObservedAt", "sourcePresent",
    "terminalStatus", "terminalObservedAt", "continuationRequired", "continuationId",
    "continuationQueuedAt", "continuationSubmittedAt", "continuationAcceptedAt",
    "continuationMissingResultAt", "assistantResultPersistedAt",
    // A read-time report that a listed job has had no terminal status for over an hour (#1651).
    "stalledSince",
  ]);
  assert.ok(view.every((job) => Object.keys(job).every((key) => safeKeys.has(key))),
    "the dashboard projection contains only its explicit privacy-safe allowlist");
});

test("multiple terminal missing continuations remain individually resolvable", () => {
  const db = withRunner();
  const job = (id: string, continuationId: string, missingAt: number) => ({
    id,
    parentTurnId: "shared-parent",
    runnerId: "runner-1",
    workspaceId: null,
    launchType: "agent" as const,
    registeredAt: missingAt - 30,
    terminalStatus: "completed" as const,
    terminalObservedAt: missingAt - 20,
    continuationRequired: true,
    continuationId,
    continuationQueuedAt: missingAt - 10,
    continuationSubmittedAt: missingAt - 5,
    continuationAcceptedAt: missingAt - 2,
    continuationMissingResultAt: missingAt,
  });
  db.createSessionFromSnapshot(snapshot({
    id: "background-multiple-missing",
    driver: "claude_code",
    backgroundJobs: [job("job-a", "bgcont-a", 100), job("job-b", "bgcont-b", 200)],
  }), "runner-1", 300);

  assert.deepEqual(
    db.getSession("background-multiple-missing")?.backgroundDeliveries?.map((delivery) =>
      [delivery.continuationId, delivery.watchdogState]).sort(),
    [["bgcont-a", "accepted_without_result"], ["bgcont-b", "accepted_without_result"]],
  );
  assert.equal(db.acknowledgeBackgroundMissingResult("background-multiple-missing", "bgcont-a", 400), true);
  assert.deepEqual(
    db.getSession("background-multiple-missing")?.backgroundDeliveries?.map((delivery) =>
      [delivery.continuationId, delivery.watchdogState, delivery.missingResultAcknowledgedAt]).sort(),
    [["bgcont-a", undefined, 400], ["bgcont-b", "accepted_without_result", undefined]],
  );
  db.appendEvent("background-multiple-missing", {
    kind: "background_continuation_delivered",
    continuationId: "bgcont-b",
    parentTurnId: "shared-parent",
  }, 500);
  assert.equal(
    db.getSession("background-multiple-missing")?.backgroundDeliveries?.find((delivery) =>
      delivery.continuationId === "bgcont-b")?.watchdogState,
    "dashboard_observation_pending",
    "a late valid proof independently clears the missing-result watchdog",
  );
});

test("jobs the runner moves to an overflow continuation before submission are grouped under it (#1858)", () => {
  const db = withRunner();
  const job = (index: number, continuationId: string, stages: Record<string, number> = {}) => ({
    id: `job-${String(index).padStart(3, "0")}`,
    parentTurnId: "wide-barrier",
    runnerId: "runner-1",
    workspaceId: null,
    launchType: "shell" as const,
    registeredAt: 100 + index,
    terminalStatus: "completed" as const,
    terminalObservedAt: 400,
    continuationRequired: true,
    continuationId,
    continuationQueuedAt: 500,
    ...stages,
  });
  const barrier = (overflowId: string, stages: (index: number) => Record<string, number> = () => ({})) =>
    Array.from({ length: 130 }, (_, index) => job(index, index < 128 ? "bgcont-first" : overflowId, stages(index)));
  const counts = () => new Map(db.getSession("background-overflow")?.backgroundDeliveries?.map((delivery) =>
    [delivery.continuationId, [delivery.jobCount, delivery.terminalCount, delivery.watchdogState]]));

  // The runner queues the whole barrier under one id, then splits the jobs past the 128 one
  // prompt lists onto their own continuation before anything is submitted.
  db.createSessionFromSnapshot(snapshot({
    id: "background-overflow",
    driver: "claude_code",
    backgroundJobs: barrier("bgcont-first"),
  }), "runner-1", 1_000);
  assert.deepEqual(counts(), new Map([["bgcont-first", [130, 130, undefined]]]));
  db.updateSessionFromSnapshot("background-overflow", snapshot({
    id: "background-overflow",
    driver: "claude_code",
    backgroundJobs: barrier("bgcont-overflow"),
  }), 1_100);
  assert.deepEqual(counts(), new Map([
    ["bgcont-first", [128, 128, undefined]],
    ["bgcont-overflow", [2, 2, undefined]],
  ]));

  // The overflow continuation's own watchdog sees its jobs.
  db.updateSessionFromSnapshot("background-overflow", snapshot({
    id: "background-overflow",
    driver: "claude_code",
    backgroundJobs: barrier("bgcont-overflow", (index) => index < 128
      ? { continuationSubmittedAt: 600, continuationAcceptedAt: 610, assistantResultPersistedAt: 620 }
      : { continuationSubmittedAt: 700, continuationAcceptedAt: 710, continuationMissingResultAt: 720 }),
  }), 1_200);
  assert.equal(counts().get("bgcont-overflow")?.[2], "accepted_without_result");

  // Once a job's continuation was submitted, its id is settled: a later report cannot move it.
  db.updateSessionFromSnapshot("background-overflow", snapshot({
    id: "background-overflow",
    driver: "claude_code",
    backgroundJobs: barrier("bgcont-first", (index) => index < 128
      ? { continuationSubmittedAt: 600, continuationAcceptedAt: 610, assistantResultPersistedAt: 620 }
      : { continuationSubmittedAt: 700, continuationAcceptedAt: 710, continuationMissingResultAt: 720 }),
  }), 1_300);
  assert.deepEqual(counts().get("bgcont-first")?.[0], 128);
  assert.deepEqual(counts().get("bgcont-overflow")?.[0], 2);
});

test("a job the runner records under a reused task id replaces the earlier job's row (#1858)", () => {
  const db = withRunner();
  const restartEnd = { actor: { kind: "runner" as const }, reason: "session_restart" as const, endedAt: 2_000 };
  const carried = {
    id: "task-a",
    parentTurnId: "turn-before",
    runnerId: "runner-1",
    workspaceId: null,
    launchType: "agent" as const,
    registeredAt: 1_000,
    terminalStatus: "killed" as const,
    terminalObservedAt: 2_000,
    continuationRequired: false,
    endedBy: restartEnd,
  };
  db.createSessionFromSnapshot(snapshot({
    id: "background-reused",
    driver: "claude_code",
    backgroundJobs: [carried],
  }), "runner-1", 2_100);

  // The restarted conversation starts a job that repeats the id. The runner gives it a fresh record
  // and moves the carried one aside under a distinct id.
  const reused = {
    id: "task-a",
    parentTurnId: "turn-after",
    runnerId: "runner-1",
    workspaceId: null,
    launchType: "monitor" as const,
    registeredAt: 3_000,
  };
  const sibling = {
    id: "task-b",
    parentTurnId: "turn-after",
    runnerId: "runner-1",
    workspaceId: null,
    launchType: "shell" as const,
    registeredAt: 3_010,
    terminalStatus: "completed" as const,
    terminalObservedAt: 3_100,
    continuationRequired: true,
  };
  db.updateSessionFromSnapshot("background-reused", snapshot({
    id: "background-reused",
    driver: "claude_code",
    backgroundJobs: [{ ...carried, id: "task-a~restart-2000" }, reused, sibling],
  }), 3_200);

  const now = 3_200 + BACKGROUND_JOB_STALL_MS;
  const jobs = new Map(db.listManagedBackgroundJobs("background-reused", now).map((job) => [job.id, job]));
  assert.deepEqual(jobs.get("task-a"), {
    id: "task-a",
    parentTurnId: "turn-after",
    launchType: "monitor",
    registeredAt: 3_000,
    lastObservedAt: 3_200,
    sourcePresent: true,
    stalledSince: now,
  }, "the unfinished job is neither shown as the earlier job's result nor exempt from the stall watchdog");
  assert.deepEqual(
    [jobs.get("task-a~restart-2000")?.terminalStatus, jobs.get("task-a~restart-2000")?.endedBy],
    ["killed", restartEnd],
  );
  assert.deepEqual(
    db.getSession("background-reused")?.backgroundDeliveries?.map((delivery) =>
      [delivery.parentTurnId, delivery.watchdogState, delivery.unfinishedSiblingJobs]),
    [["turn-after", "continuation_blocked", 1]],
    "the finished sibling is held behind the unfinished job, not reported as missing its continuation",
  );

  // Later reports of the same record merge monotonically as before.
  db.updateSessionFromSnapshot("background-reused", snapshot({
    id: "background-reused",
    driver: "claude_code",
    backgroundJobs: [
      { ...carried, id: "task-a~restart-2000" },
      { ...reused, terminalStatus: "completed", terminalObservedAt: 3_300, continuationRequired: true },
      sibling,
    ],
  }), 3_400);
  db.updateSessionFromSnapshot("background-reused", snapshot({
    id: "background-reused",
    driver: "claude_code",
    backgroundJobs: [{ ...carried, id: "task-a~restart-2000" }, reused, sibling],
  }), 3_500);
  const settled = db.listManagedBackgroundJobs("background-reused", now).find((job) => job.id === "task-a");
  assert.deepEqual([settled?.terminalStatus, settled?.terminalObservedAt, settled?.registeredAt],
    ["completed", 3_300, 3_000]);
});

test("background push receipts are per-endpoint, retryable, capability-authenticated, and restart durable", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-background-push-"));
  const dbPath = join(root, "control-plane.db");
  try {
    let db = ControlPlaneDb.open(dbPath);
    db.registerRunner(meta(), 500, PROTOCOL_VERSION);
    db.createSessionFromSnapshot(snapshot({
      id: "background-push",
      driver: "claude_code",
      backgroundWorkTracking: "managed",
    }), "runner-1", 1_000);
    db.upsertPushSubscription({
      endpoint: "https://push.example/capability/secret",
      p256dh: "public-key",
      auth: "auth-key",
      deviceId: null,
      now: 1_010,
    });
    const stagedBefore = Date.now();
    db.appendEvent("background-push", {
      kind: "background_continuation_delivered",
      continuationId: "bgcont-push",
      parentTurnId: "turn-push",
      results: [{ id: "job-push", launchType: "shell", status: "completed", terminalAt: 1_020 }],
    }, 1_020);
    const stagedAfter = Date.now();

    let receipts = db.getSession("background-push")?.backgroundDeliveries?.[0]?.notifications ?? [];
    assert.equal(receipts.length, 1);
    assert.equal(receipts[0]?.state, "pending");
    assert.equal(JSON.stringify(receipts).includes("capability/secret"), false, "endpoint capability is never projected");

    const schedule = db.raw().prepare(
      "SELECT next_attempt_at, expires_at FROM background_push_deliveries WHERE continuation_id=?",
    ).get("bgcont-push") as { next_attempt_at: number; expires_at: number };
    assert.ok(schedule.next_attempt_at >= stagedBefore && schedule.next_attempt_at <= stagedAfter,
      "delivery is scheduled from the control-plane observation clock, not stale runner time");
    assert.equal(schedule.expires_at - schedule.next_attempt_at, 7 * 24 * 60 * 60_000);
    const first = db.claimDueBackgroundPushDeliveries(stagedAfter);
    assert.equal(first.length, 1);
    assert.equal(first[0]!.message.ts, 1_020, "the runner timestamp remains informational evidence");
    assert.match(first[0]!.ackToken, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(db.settleBackgroundPushDelivery(first[0]!.deliveryId, {
      kind: "retry", status: 503, error: "push_service_rejected",
    }, stagedAfter + 10), true);
    assert.deepEqual(db.claimDueBackgroundPushDeliveries(stagedAfter + 5_009), []);
    const retry = db.claimDueBackgroundPushDeliveries(stagedAfter + 5_010);
    assert.equal(retry.length, 1);
    assert.equal(db.settleBackgroundPushDelivery(retry[0]!.deliveryId, {
      kind: "service_accepted", status: 201,
    }, stagedAfter + 5_020), true);
    assert.equal(db.settleBackgroundPushDelivery(retry[0]!.deliveryId, {
      kind: "retry", error: "stale_response_lost",
    }, stagedAfter + 5_021), false, "a stale settle cannot regress terminal push-service evidence");
    assert.equal(
      db.getSession("background-push")?.backgroundDeliveries?.[0]?.notifications?.[0]?.state,
      "service_accepted",
    );
    assert.equal(db.acknowledgeBackgroundPushReceipt(
      retry[0]!.deliveryId, "wrong", "shown", stagedAfter + 5_030,
    ), false);
    assert.equal(db.acknowledgeBackgroundPushReceipt(
      retry[0]!.deliveryId, retry[0]!.ackToken, "shown", stagedAfter + 5_030,
    ), true);
    assert.equal(db.acknowledgeBackgroundPushReceipt(
      retry[0]!.deliveryId, retry[0]!.ackToken, "clicked", stagedAfter + 5_040,
    ), true);
    assert.equal((db.raw().prepare(
      "SELECT endpoint FROM background_push_deliveries WHERE delivery_id=?",
    ).get(retry[0]!.deliveryId) as { endpoint: string | null }).endpoint, null,
    "terminal receipt evidence no longer retains the push endpoint capability");

    db.appendEvent("background-push", {
      kind: "background_continuation_delivered",
      continuationId: "bgcont-race",
      parentTurnId: "turn-race",
    }, 7_000);
    const racedAt = Date.now();
    const raced = db.claimDueBackgroundPushDeliveries(racedAt).find((delivery) =>
      delivery.continuationId === "bgcont-race");
    assert.ok(raced);
    assert.equal(db.acknowledgeBackgroundPushReceipt(
      raced.deliveryId, raced.ackToken, "shown", racedAt + 10,
    ), true);
    assert.equal(db.settleBackgroundPushDelivery(raced.deliveryId, {
      kind: "retry", error: "response_lost",
    }, racedAt + 20), false);
    assert.equal(
      db.getSession("background-push")?.backgroundDeliveries
        ?.find((delivery) => delivery.continuationId === "bgcont-race")
        ?.notifications?.[0]?.state,
      "shown",
      "a display receipt wins a race with a lost push-service response",
    );
    assert.equal(db.claimDueBackgroundPushDeliveries(racedAt + 100_000).some((delivery) =>
      delivery.deliveryId === raced.deliveryId), false, "shown notifications are never resent");
    db.close();

    db = ControlPlaneDb.open(dbPath);
    receipts = db.getSession("background-push")?.backgroundDeliveries
      ?.find((delivery) => delivery.continuationId === "bgcont-push")?.notifications ?? [];
    assert.deepEqual(receipts.map(({ endpointKey, ...receipt }) => receipt), [{
      deliveryId: retry[0]!.deliveryId,
      state: "clicked",
      attemptCount: 2,
      serviceAcceptedAt: stagedAfter + 5_020,
      shownAt: stagedAfter + 5_030,
      clickedAt: stagedAfter + 5_040,
      lastStatus: 201,
    }]);
    db.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("secret-free ACP context hydrates from runner snapshots and survives an old-runner update", () => {
  const db = withRunner();
  const acpSessionContext = {
    mcpServers: [{ type: "http" as const, name: "docs", url: "https://mcp.example/rpc", headers: { Authorization: { fromEnv: "MCP_AUTH" } } }],
    additionalDirectories: ["C:/code/shared"],
  };
  db.createSessionFromSnapshot(snapshot({ id: "acp-context", driver: "acp", acpSessionContext }), "runner-1", 2000);
  assert.deepEqual(db.getAcpSessionContext("acp-context"), acpSessionContext);
  db.updateSessionFromSnapshot("acp-context", snapshot({ id: "acp-context", driver: "acp" }), 3000);
  assert.deepEqual(db.getAcpSessionContext("acp-context"), acpSessionContext);
});

test("execution targets persist immutably and only a newer target-bearing snapshot replaces them", () => {
  const db = withRunner();
  const target = {
    id: "runner:runner-1:host:worktree", runnerId: "runner-1", kind: "ssh" as const,
    workspaceStrategy: "worktree" as const, adapter: "host" as const,
    boundaries: { filesystem: "worktree" as const, network: "inherit" as const,
      secrets: "runner_local" as const, billing: "agent_account" as const },
  };
  db.createSession(newSession({ id: "targeted", useWorktree: true, executionTarget: target }));
  assert.deepEqual(db.getSession("targeted")?.executionTarget, target);

  db.updateSessionFromSnapshot("targeted", snapshot({ id: "targeted", useWorktree: true }), 2_000);
  assert.deepEqual(db.getSession("targeted")?.executionTarget, target, "pre-v60 snapshots preserve launch provenance");

  const changed = { ...target, boundaries: { ...target.boundaries, network: "deny" as const } };
  db.updateSessionFromSnapshot("targeted", snapshot({ id: "targeted", useWorktree: true, executionTarget: changed }), 3_000);
  assert.deepEqual(db.getSession("targeted")?.executionTarget, changed);
});

test("cloud handoff receipts round-trip only with their exact target and remain durable", () => {
  const db = withRunner();
  const target = {
    id: "runner:runner-1:cloud:metered-tools", runnerId: "runner-1", kind: "cloud" as const,
    workspaceStrategy: "snapshot" as const, adapter: "cloud" as const,
    boundaries: { filesystem: "snapshot" as const, network: "policy" as const,
      secrets: "references" as const, billing: "target_metered" as const },
    environment: { id: "metered-tools", revision: 1, image: `example/cloud@sha256:${"5".repeat(64)}`, setupCheckDigest: "6".repeat(64) },
    policy: {
      cost: { currency: "USD" as const, estimatedHourlyRateUsd: 1, minimumBudgetUsd: 0.5, maximumBudgetUsd: 10 },
      admission: { maxConcurrentSessions: 1, queue: "fifo" as const },
    },
  };
  const receipt = {
    targetId: target.id, manifestDigest: "7".repeat(64), adapterHandoffIdHash: "8".repeat(64),
    git: { headCommit: "9".repeat(40), headTree: "a".repeat(40), workingTreeDigest: "b".repeat(64), dirty: false, untrackedFiles: 0 },
    artifacts: [], budgetUsd: 5, quotedCostUsd: 1, acceptedAt: 2_000,
  };
  db.createSessionFromSnapshot(snapshot({
    id: "cloud-session", useWorktree: true, executionTarget: target, executionHandoff: receipt,
  }), "runner-1", 2_000);
  assert.deepEqual(db.getSession("cloud-session")?.executionHandoff, receipt);
  db.updateSessionFromSnapshot("cloud-session", snapshot({ id: "cloud-session", useWorktree: true }), 3_000);
  assert.deepEqual(db.getSession("cloud-session")?.executionHandoff, receipt, "older snapshots cannot erase accepted provenance");
  assert.throws(() => db.updateSessionFromSnapshot("cloud-session", snapshot({
    id: "cloud-session", useWorktree: true, executionTarget: target,
    executionHandoff: { ...receipt, quotedCostUsd: 6, budgetUsd: 5 },
  }), 4_000), /invalid cloud handoff/);
});

test("cloud handoff requests survive pre-acceptance restart and bind the later receipt", () => {
  const db = withRunner();
  const target = {
    id: "runner:runner-1:cloud:metered-tools", runnerId: "runner-1", kind: "cloud" as const,
    workspaceStrategy: "snapshot" as const, adapter: "cloud" as const,
    boundaries: { filesystem: "snapshot" as const, network: "policy" as const,
      secrets: "references" as const, billing: "target_metered" as const },
    environment: { id: "metered-tools", revision: 1, image: `example/cloud@sha256:${"5".repeat(64)}`, setupCheckDigest: "6".repeat(64) },
    policy: {
      cost: { currency: "USD" as const, estimatedHourlyRateUsd: 1, minimumBudgetUsd: 0.5, maximumBudgetUsd: 10 },
      admission: { maxConcurrentSessions: 1, queue: "fifo" as const },
    },
  };
  const request = {
    sourceSessionId: "source-session",
    artifacts: [{ artifactId: "artifact-1", kind: "patch" as const, sizeBytes: 12, sha256: "c".repeat(64) }],
  };
  db.createSession(newSession({
    id: "cloud-request", useWorktree: true, executionTarget: target, executionHandoffRequest: request,
  }));
  db.updateSessionCostBudget("cloud-request", 5, 1_500);
  assert.deepEqual(db.getExecutionHandoffRequest("cloud-request"), request);

  const receipt = {
    targetId: target.id, sourceSessionId: request.sourceSessionId,
    manifestDigest: "7".repeat(64), adapterHandoffIdHash: "8".repeat(64),
    git: { headCommit: "9".repeat(40), headTree: "a".repeat(40), workingTreeDigest: "b".repeat(64), dirty: false, untrackedFiles: 0 },
    artifacts: request.artifacts, budgetUsd: 5, quotedCostUsd: 1, acceptedAt: 2_000,
  };
  db.updateSessionFromSnapshot("cloud-request", snapshot({
    id: "cloud-request", useWorktree: true, executionTarget: target, executionHandoff: receipt,
  }), 2_000);
  assert.deepEqual(db.getSession("cloud-request")?.executionHandoff, receipt);

  assert.equal(db.rearmSessionCostBudget("cloud-request", 5, 2_500), 10);
  assert.doesNotThrow(() => db.updateSessionFromSnapshot("cloud-request", snapshot({
    id: "cloud-request", useWorktree: true, executionTarget: target, executionHandoff: receipt,
    costUsd: 6, status: "running",
  }), 2_600));
  assert.equal(db.getSession("cloud-request")?.costBudgetUsd, 10, "runner snapshots preserve the rearmed control-plane budget");
  assert.equal(db.getSession("cloud-request")?.costUsd, 6, "runtime reconciliation continues after a budget rearm");
  assert.deepEqual(db.getSession("cloud-request")?.executionHandoff, receipt, "the accepted receipt keeps its original budget");

  assert.throws(() => db.updateSessionFromSnapshot("cloud-request", snapshot({
    id: "cloud-request", useWorktree: true, executionTarget: target,
    executionHandoff: { ...receipt, sourceSessionId: "another-source" },
  }), 3_000), /does not match its durable request/);
  assert.throws(() => db.updateSessionFromSnapshot("cloud-request", snapshot({
    id: "cloud-request", useWorktree: true, executionTarget: target,
    executionHandoff: { ...receipt, budgetUsd: 6 },
  }), 3_000), /invalid cloud handoff/);
});

test("legacy execution-target projection is bounded per runner when listing sessions", () => {
  const db = withRunner();
  db.registerRunner(meta(), 600, PROTOCOL_VERSION);
  for (let index = 0; index < 25; index += 1) {
    db.createSession(newSession({ id: `legacy-target-${index}`, now: 1_000 + index }));
  }

  const internals = db as unknown as {
    legacyExecutionTargets(runnerId: string): unknown;
  };
  const original = internals.legacyExecutionTargets.bind(db);
  let projections = 0;
  internals.legacyExecutionTargets = (runnerId: string): unknown => {
    projections += 1;
    return original(runnerId);
  };

  const sessions = db.listSessions();
  assert.equal(sessions.length, 25);
  assert.equal(projections, 1, "legacy target metadata is loaded once per distinct runner");
  assert.ok(sessions.every((session) => session.executionTarget?.runnerId === "runner-1"));
});

test("worktree setup notice dismissals are durable and isolated per user and project", () => {
  const db = withRunner();
  const first = db.createProject({ name: "First" });
  const second = db.createProject({ name: "Second" });
  assert.deepEqual(db.worktreeSetupNoticeDismissals("user-a"), []);
  db.dismissWorktreeSetupNotice("user-a", first.id, 100);
  db.dismissWorktreeSetupNotice("user-a", first.id, 200);
  db.dismissWorktreeSetupNotice("user-b", second.id, 300);
  assert.deepEqual(db.worktreeSetupNoticeDismissals("user-a"), [first.id]);
  assert.deepEqual(db.worktreeSetupNoticeDismissals("user-b"), [second.id]);
});

test("snapshot context gauges round-trip while a user title resists provider replacement", () => {
  const db = withRunner();
  db.createSessionFromSnapshot(snapshot({
    id: "owned-title",
    title: "Provider generated",
    titleSource: "provider",
    providerUpdatedAt: "2026-07-11T00:00:00.000Z",
    contextTokensUsed: 12_000,
    contextWindow: 200_000,
  }), "runner-1", 2000);
  let session = db.getSession("owned-title")!;
  assert.equal(session.titleSource, "provider");
  assert.equal(session.providerUpdatedAt, "2026-07-11T00:00:00.000Z");
  assert.equal(session.contextTokensUsed, 12_000);
  assert.equal(session.contextWindow, 200_000);

  db.setSessionTitle("owned-title", "My explicit name", 2100, "user");
  db.updateSessionFromSnapshot("owned-title", snapshot({
    id: "owned-title",
    title: "Provider replacement",
    titleSource: "provider",
    providerUpdatedAt: "2026-07-12T00:00:00.000Z",
    contextTokensUsed: 20_000,
    contextWindow: 250_000,
  }), 2200);
  session = db.getSession("owned-title")!;
  assert.equal(session.title, "My explicit name");
  assert.equal(session.titleSource, "user");
  assert.equal(session.providerUpdatedAt, "2026-07-12T00:00:00.000Z");
  assert.equal(session.contextTokensUsed, 20_000);
  assert.equal(session.contextWindow, 250_000);

  db.updateSessionFromSnapshot("owned-title", snapshot({
    id: "owned-title",
    title: "Older runner-side user title",
    titleSource: "user",
    providerUpdatedAt: "2026-07-13T00:00:00.000Z",
  }), 2300);
  session = db.getSession("owned-title")!;
  assert.equal(session.title, "My explicit name", "a stale runner user title cannot undo the CP rename");
  assert.equal(session.titleSource, "user");
  assert.equal(session.providerUpdatedAt, "2026-07-13T00:00:00.000Z");
});

test("semantic titles survive stale generated snapshots but yield to provider metadata", () => {
  const db = withRunner();
  db.createSessionFromSnapshot(snapshot({
    id: "semantic-title", title: "Initial fallback", titleSource: "generated",
  }), "runner-1", 2_000);
  db.setSemanticSessionTitle("semantic-title", "Semantic objective", 2_100, "generated");

  db.updateSessionFromSnapshot("semantic-title", snapshot({
    id: "semantic-title", title: "Initial fallback", titleSource: "generated",
  }), 2_200);
  assert.equal(db.getSession("semantic-title")?.title, "Semantic objective");
  assert.equal(db.getSession("semantic-title")?.titleSource, "generated");

  db.updateSessionFromSnapshot("semantic-title", snapshot({
    id: "semantic-title", title: "Provider objective", titleSource: "provider",
  }), 2_300);
  assert.equal(db.getSession("semantic-title")?.title, "Provider objective");
  assert.equal(db.getSession("semantic-title")?.titleSource, "provider");
});

test("session title context queries keep the original objective and a bounded semantic tail", () => {
  const db = withRunner();
  db.createSession(newSession({ id: "title-context" }));
  db.appendEvent("title-context", { kind: "user_message", text: "Original", final: true }, 1);
  db.appendEvent("title-context", { kind: "agent_thought", text: "Excluded", final: true }, 2);
  db.appendEvent("title-context", { kind: "user_message", text: "Partial", final: false }, 3);
  for (let index = 0; index < 5; index += 1) {
    db.appendEvent("title-context", { kind: "agent_message", text: `Answer ${index}`, final: true }, 4 + index);
  }

  assert.equal(db.hasCompletedUserMessage("title-context"), true);
  assert.deepEqual(
    db.listSessionTitleContextEvents("title-context", 2).map((entry) => entry.payload.kind === "user_message"
      ? entry.payload.text
      : entry.payload.kind === "agent_message" ? entry.payload.text : "excluded"),
    ["Original", "Answer 3", "Answer 4"],
  );
});

test("title context reassembles bounded identified deltas before redaction and deduplicates final output", () => {
  const db = withRunner();
  db.createSession(newSession({ id: "title-stream" }));
  db.appendEvent("title-stream", { kind: "user_message", text: "Pick priority work", final: true }, 1);
  db.appendEvent("title-stream", { kind: "agent_message", text: "Earlier relevant answer", final: true }, 1);
  for (const text of ["Selected issues ", "#123", " and ", "#124", ". token", "=", "secret-value"]) {
    db.appendEvent("title-stream", { kind: "agent_message", messageId: "active", text }, 2);
  }
  db.appendEvent("title-stream", { kind: "agent_message", text: "legacy partial" }, 3);
  const active = db.listSessionTitleContextEvents("title-stream", 2);
  assert.equal(active.length, 3, "one streamed message must not displace all other recent messages");
  assert.equal((active[2]!.payload as { text: string }).text, "Selected issues #123 and #124. token=secret-value");
  db.appendEvent("title-stream", { kind: "agent_message", messageId: "active", text: "Fixed #123 and #124", final: true }, 4);
  assert.equal(db.hasCompletedAgentMessage("title-stream"), true);
  const completed = db.listSessionTitleContextEvents("title-stream");
  assert.deepEqual(completed.map((entry) => (entry.payload as { text: string }).text), ["Pick priority work", "Earlier relevant answer", "Fixed #123 and #124"]);
});

test("oversized title streams fail closed without preventing later bounded streams", () => {
  const db = withRunner();
  db.createSession(newSession({ id: "title-bounds" }));
  db.appendEvent("title-bounds", { kind: "user_message", text: "Original", final: true }, 1);
  db.appendEvent("title-bounds", { kind: "agent_message", messageId: "oversized", text: "x".repeat(65_537) }, 2);
  assert.equal(db.listSessionTitleContextEvents("title-bounds").length, 1);
  db.appendEvent("title-bounds", { kind: "agent_message", messageId: "bounded", text: "Selected #123" }, 3);
  const context = db.listSessionTitleContextEvents("title-bounds");
  assert.deepEqual(context.map((event) => (event.payload as { text: string }).text), ["Original", "Selected #123"]);
});

test("createSessionFromSnapshot auto-files an adopted session by its workspacePath", () => {
  const db = withRunner();
  // Adopted from ANOTHER dashboard (or delete-then-rehydrate): the snapshot carries no workspaceId
  // — the path match assigns the project. Windows drive-letter paths compare case-insensitively
  // with either separator.
  db.createSessionFromSnapshot(
    snapshot({ id: "ad", adopted: true, workspacePath: "c:\\CODE\\one\\packages" }),
    "runner-1",
    2000,
  );
  const v = db.getSession("ad")!;
  assert.equal(v.workspaceId, "ws-1");
  assert.equal(v.workspaceName, "Repo One");
});

test("adopted cold hydration prefers an exact managed Project Location over a reported parent", () => {
  const db = withRunner();
  const project = db.createProject({ name: "Nested Project" });
  const workspace = db.createProjectWorkspace(project.id, "runner-1", {
    name: "Nested Repo",
    path: "C:/code/one/nested",
  }, 1_500);

  db.createSessionFromSnapshot(
    snapshot({
      id: "managed-exact",
      adopted: true,
      workspacePath: "C:/code/one/nested/packages/core",
    }),
    "runner-1",
    2_000,
  );

  const session = db.getSession("managed-exact")!;
  assert.equal(session.workspaceId, workspace.id);
  assert.equal(session.projectId, project.id);
  assert.equal(session.projectLocationId, db.findProjectLocationForProject(
    project.id,
    "runner-1",
    workspace.id,
  )!.id);
});

test("legacy adopted promotion never pairs a snapshot Workspace with another Location", () => {
  const db = withRunner();
  const nestedProject = db.createProject({ name: "Nested Import" });
  db.createProjectWorkspace(nestedProject.id, "runner-1", {
    name: "Nested Import",
    path: "C:/code/one/nested-import",
  }, 1_500);
  db.createSessionFromSnapshot(snapshot({
    id: "legacy-import-placeholder",
    adopted: true,
    workspaceId: null,
    workspacePath: null,
  }), "runner-1", 1_600);

  db.updateSessionFromSnapshot("legacy-import-placeholder", snapshot({
    id: "legacy-import-placeholder",
    adopted: true,
    workspaceId: "ws-2",
    workspacePath: "C:/code/one/nested-import/packages/core",
  }), 1_700);

  const promoted = db.getSession("legacy-import-placeholder")!;
  const workspaceLocation = db.findProjectLocation("runner-1", "ws-2");
  assert.equal(promoted.workspaceId, "ws-2");
  assert.equal(promoted.projectLocationId, workspaceLocation?.id ?? null);
  assert.equal(promoted.projectId, workspaceLocation?.projectId ?? null);
});

test("an exact shared imported Location retains its workspace but declines Project inference", () => {
  const db = withRunner();
  const first = db.createProject({ name: "First Project" });
  const second = db.createProject({ name: "Second Project" });
  const workspace = db.createProjectWorkspace(first.id, "runner-1", {
    name: "Shared Nested Repo",
    path: "C:/code/one/shared-nested",
  }, 1_500);
  db.addProjectLocation(second.id, { runnerId: "runner-1", workspaceId: workspace.id }, 1_600);

  db.createSessionFromSnapshot(
    snapshot({
      id: "managed-shared",
      adopted: true,
      workspacePath: "C:/code/one/shared-nested/src",
    }),
    "runner-1",
    2_000,
  );

  const session = db.getSession("managed-shared")!;
  assert.equal(session.workspaceId, workspace.id);
  assert.equal(session.projectId, null);
  assert.equal(session.projectLocationId, null);
});

test("adopted cold hydration prefers a more-specific unlinked managed Workspace over a Project parent", () => {
  const db = withRunner();
  const local = db.localIdentityContext();
  const managedScope = {
    organizationId: local.organizationId,
    owner: { kind: "user" as const, userId: local.userId },
  };
  const managed = db.registerMachineWorkspace("runner-1", {
    name: "Private Nested Workspace",
    path: "C:/code/one/private-nested",
  }, managedScope, 1_500);

  db.createSessionFromSnapshot(snapshot({
    id: "managed-unlinked",
    adopted: true,
    workspacePath: "C:/code/one/private-nested/src",
  }), "runner-1", 2_000);

  const session = db.getSession("managed-unlinked")!;
  assert.equal(session.workspaceId, managed.id);
  assert.equal(session.projectId, null, "an unlinked Machine Workspace must not inherit its reported parent Project");
  assert.deepEqual(db.sessionScope(session.id), managedScope);
});

test("adopted cold hydration declines canonically identical Workspace identities", () => {
  const db = withRunner();
  db.registerMachineWorkspace("runner-1", {
    name: "Alias One",
    path: "C:/code/one/ambiguous",
  }, undefined, 1_500);
  db.registerMachineWorkspace("runner-1", {
    name: "Alias Two",
    path: "c:\\CODE\\one\\ambiguous\\",
  }, undefined, 1_600);

  db.createSessionFromSnapshot(snapshot({
    id: "managed-ambiguous",
    adopted: true,
    workspacePath: "C:/code/one/ambiguous/src",
  }), "runner-1", 2_000);

  const session = db.getSession("managed-ambiguous")!;
  assert.equal(session.workspaceId, null);
  assert.equal(session.projectId, null);
});

test("createSessionFromSnapshot leaves a non-adopted null workspaceId alone (ad-hoc stays Chats)", () => {
  const db = withRunner();
  // An ad-hoc browsed directory was a deliberate "no workspace" choice — even inside ws-1's path.
  db.createSessionFromSnapshot(snapshot({ id: "adhoc", workspacePath: "C:/code/one/sub" }), "runner-1", 2000);
  assert.equal(db.getSession("adhoc")!.workspaceId, null);
});

test("clearSessionEvents drops the cached log and resets the hydration high-water (reprocess)", () => {
  const db = withRunner();
  db.createSession(newSession());
  assert.equal(db.getSession("sess-1")!.eventEpoch, 0);
  db.appendEvent("sess-1", { kind: "agent_message", text: "a" }, 100);
  db.appendEvent("sess-1", { kind: "agent_message", text: "b" }, 200);
  db.setHydratedSeq("sess-1", 2);
  assert.equal(db.listEvents("sess-1").length, 2);
  assert.equal(db.getHydratedSeq("sess-1"), 2);

  db.clearSessionEvents("sess-1");
  assert.deepEqual(db.listEvents("sess-1"), []);
  assert.equal(db.getHydratedSeq("sess-1"), 0); // so hydrateHistory re-pulls the whole log
  assert.equal(db.getSession("sess-1")!.eventEpoch, 1);

  db.appendEvent("sess-1", { kind: "agent_message", text: "replacement" }, 300);
  assert.equal(db.getSession("sess-1")!.eventEpoch, 1, "ordinary appends stay in the current generation");
  db.clearSessionEvents("sess-1");
  assert.equal(db.getSession("sess-1")!.eventEpoch, 2, "each complete replacement gets a new generation");
});

test("legacy session rows add event_epoch at zero before the first replacement", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-event-epoch-migration-"));
  const path = join(root, "control-plane.db");
  try {
    const initial = ControlPlaneDb.open(path);
    initial.registerRunner(meta(), 500);
    initial.createSession(newSession());
    initial.close();

    const legacy = new DatabaseSync(path);
    legacy.exec("ALTER TABLE sessions DROP COLUMN event_epoch");
    legacy.close();

    const upgraded = ControlPlaneDb.open(path);
    assert.equal(upgraded.getSession("sess-1")!.eventEpoch, 0);
    upgraded.clearSessionEvents("sess-1");
    assert.equal(upgraded.getSession("sess-1")!.eventEpoch, 1);
    upgraded.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("legacy stopped rows start provisional until their runner confirms the stop (#1466)", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-stop-provenance-migration-"));
  const path = join(root, "control-plane.db");
  try {
    const initial = ControlPlaneDb.open(path);
    initial.registerRunner(meta(), 500);
    initial.createSession(newSession({ id: "requested" }));
    initial.createSession(newSession({ id: "unrecorded" }));
    initial.createSession(newSession({ id: "live" }));
    initial.updateSessionStatus("requested", "stopped", 600, { cause: "requested" });
    initial.addSessionStopIntent("requested", "runner-1", 600);
    initial.updateSessionStatus("unrecorded", "stopped", 600, RUNNER_REPORTED_STOP);
    initial.updateSessionStatus("live", "idle", 600);
    initial.close();

    const legacy = new DatabaseSync(path);
    for (const column of ["stop_cause", "stop_confirmation", "stop_confirmed_at"]) {
      legacy.exec(`ALTER TABLE sessions DROP COLUMN ${column}`);
    }
    legacy.close();

    const upgraded = ControlPlaneDb.open(path);
    assert.deepEqual(upgraded.sessionStopProvenance("requested"),
      { cause: "requested", confirmation: null, confirmedAt: null });
    assert.deepEqual(upgraded.sessionStopProvenance("unrecorded"),
      { cause: "unrecorded", confirmation: null, confirmedAt: null },
      "a stop recorded without provenance has no evidence its runner confirmed it");
    assert.equal(upgraded.sessionStopProvenance("live"), null);
    assert.equal(upgraded.confirmSessionStop("unrecorded", "runner_absent", 700), true);
    assert.deepEqual(upgraded.sessionStopProvenance("unrecorded"),
      { cause: "unrecorded", confirmation: "runner_absent", confirmedAt: 700 });
    assert.equal(upgraded.confirmSessionStop("unrecorded", "runner_terminal", 800), false,
      "an already confirmed stop keeps its first evidence");
    assert.equal(upgraded.confirmSessionStop("live", "runner_terminal", 800), false,
      "only a stopped session has a stop to confirm");
    upgraded.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a partially applied stop-provenance migration completes on the next open (#1466)", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-stop-provenance-partial-"));
  const path = join(root, "control-plane.db");
  try {
    const initial = ControlPlaneDb.open(path);
    initial.registerRunner(meta(), 500);
    initial.createSession(newSession({ id: "stopped" }));
    initial.updateSessionStatus("stopped", "stopped", 600, RUNNER_REPORTED_STOP);
    initial.close();

    // An upgrade interrupted after its first column, before the backfill.
    const legacy = new DatabaseSync(path);
    legacy.exec("ALTER TABLE sessions DROP COLUMN stop_confirmation");
    legacy.exec("ALTER TABLE sessions DROP COLUMN stop_confirmed_at");
    legacy.exec("UPDATE sessions SET stop_cause=NULL");
    legacy.close();

    const upgraded = ControlPlaneDb.open(path);
    assert.deepEqual(upgraded.sessionStopProvenance("stopped"),
      { cause: "unrecorded", confirmation: null, confirmedAt: null });
    upgraded.settleStartupState(700);
    assert.equal(upgraded.confirmSessionStop("stopped", "runner_terminal", 800), true);
    upgraded.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a stop write while already stopped can confirm the stop but never downgrade it (#1466)", () => {
  const db = withRunner();
  try {
    db.createSession(newSession({ id: "sess" }));
    db.updateSessionStatus("sess", "stopped", 1_000, { cause: "guardrail" });
    db.updateSessionStatus("sess", "stopped", 1_100, { cause: "requested" });
    assert.deepEqual(db.sessionStopProvenance("sess"), { cause: "guardrail", confirmation: null, confirmedAt: null },
      "a second provisional write keeps the episode's original cause");
    db.updateSessionStatus("sess", "stopped", 1_200, RUNNER_REPORTED_STOP);
    assert.deepEqual(db.sessionStopProvenance("sess"),
      { cause: "guardrail", confirmation: "runner_terminal", confirmedAt: 1_200 });
    db.updateSessionStatus("sess", "stopped", 1_300, { cause: "requested" });
    assert.equal(db.sessionStopProvenance("sess")?.confirmation, "runner_terminal",
      "a redundant Stop cannot make a confirmed stop provisional again");
    db.updateSessionStatus("sess", "starting", 1_400);
    assert.equal(db.sessionStopProvenance("sess"), null);
    db.updateSessionStatus("sess", "stopped", 1_500, { cause: "runner_disconnect" });
    assert.deepEqual(db.sessionStopProvenance("sess"),
      { cause: "runner_disconnect", confirmation: null, confirmedAt: null },
      "a new stop episode starts from its own path, not the previous confirmation");
  } finally {
    db.close();
  }
});

test("child charges settle to actual usage at terminal transitions and survive deletion", () => {
  const db = withRunner();
  try {
    const charged = () => {
      const { costBudgetUsd, maxToolCalls } = db.childSessionAllocations("parent");
      return { costBudgetUsd: Math.round(costBudgetUsd * 1e6) / 1e6, maxToolCalls };
    };
    const toolCall = (sessionId: string, toolCallId: string) =>
      db.appendEvent(sessionId, { kind: "tool_call", toolCallId, title: "Read", status: "completed" }, 2_000);
    db.createSession(newSession({ id: "parent" }));
    db.createSession(newSession({ id: "child", parentSessionId: "parent", config: { costBudgetUsd: 5, maxToolCalls: 50 } }));
    toolCall("child", "t1");
    toolCall("child", "t1");
    toolCall("child", "t2");
    db.addSessionUsage("child", { costUsd: 0.4 }, 2_000);
    assert.deepEqual(charged(), { costBudgetUsd: 5, maxToolCalls: 50 }, "a live child holds its full limits");
    db.updateSessionStatus("child", "running", 2_000);
    assert.deepEqual(charged(), { costBudgetUsd: 5, maxToolCalls: 50 }, "live-to-live transitions do not settle");

    db.updateSessionStatus("child", "completed", 3_000);
    assert.deepEqual(charged(), { costBudgetUsd: 0.4, maxToolCalls: 2 });
    db.updateSessionStatus("child", "failed", 3_000);
    assert.deepEqual(charged(), { costBudgetUsd: 0.4, maxToolCalls: 2 }, "terminal-to-terminal transitions are stable");
    db.addSessionUsage("child", { costUsd: 0.1 }, 3_000);
    toolCall("child", "t3");
    assert.deepEqual(charged(), { costBudgetUsd: 0.5, maxToolCalls: 3 }, "late usage raises a settled charge");
    db.clearSessionEvents("child");
    toolCall("child", "t1");
    assert.deepEqual(charged(), { costBudgetUsd: 0.5, maxToolCalls: 3 }, "replaying history never lowers a settled charge");

    db.updateSessionStatus("child", "starting", 4_000);
    assert.deepEqual(charged(), { costBudgetUsd: 5, maxToolCalls: 50 }, "a resumed child re-reserves its limits");
    assert.deepEqual(db.childSessionRestartReservation("child"), { costBudgetUsd: 0, maxToolCalls: 0 });
    db.raw().prepare("UPDATE sessions SET cost_usd=0.2 WHERE id='child'").run();
    db.updateSessionStatus("child", "stopped", 5_000);
    assert.deepEqual(charged(), { costBudgetUsd: 0.5, maxToolCalls: 3 },
      "a replaced transcript or a lower cost report never releases usage that already happened");
    toolCall("child", "t2");
    toolCall("child", "t3");
    assert.deepEqual(charged(), { costBudgetUsd: 0.5, maxToolCalls: 3 });
    assert.deepEqual(db.childSessionRestartReservation("child"), { costBudgetUsd: 4.5, maxToolCalls: 47 });
    db.deleteSession("child");
    assert.deepEqual(charged(), { costBudgetUsd: 0.5, maxToolCalls: 3 }, "deletion never replenishes the allowance");

    db.createSession(newSession({ id: "overrun", parentSessionId: "parent", config: { costBudgetUsd: 1, maxToolCalls: 1 } }));
    db.addSessionUsage("overrun", { costUsd: 1.5 }, 6_000);
    toolCall("overrun", "o1");
    toolCall("overrun", "o2");
    assert.deepEqual(charged(), { costBudgetUsd: 2, maxToolCalls: 4 },
      "live spend beyond the limit is charged at once; live tool calls are held at the limit");
    db.updateSessionStatus("overrun", "completed", 7_000);
    assert.deepEqual(charged(), { costBudgetUsd: 2, maxToolCalls: 5 }, "settlement charges the actual overrun");
    assert.equal(db.childSessionAllocations("parent").count, 2);
  } finally {
    db.close();
  }
});

test("a child's charge covers its own children and reaches its parent when they settle", () => {
  const db = withRunner();
  try {
    const charged = () => {
      const { costBudgetUsd, maxToolCalls } = db.childSessionAllocations("root");
      return { costBudgetUsd: Math.round(costBudgetUsd * 1e6) / 1e6, maxToolCalls };
    };
    db.createSession(newSession({ id: "root" }));
    db.createSession(newSession({ id: "lead", parentSessionId: "root", config: { costBudgetUsd: 5, maxToolCalls: 50 } }));
    db.createSession(newSession({ id: "helper", parentSessionId: "lead", config: { costBudgetUsd: 2, maxToolCalls: 20 } }));
    assert.deepEqual(charged(), { costBudgetUsd: 5, maxToolCalls: 50 }, "a helper is carved out of its lead's limits");

    db.addSessionUsage("lead", { costUsd: 0.25 }, 2_000);
    db.appendEvent("lead", { kind: "tool_call", toolCallId: "l1", title: "Read", status: "completed" }, 2_000);
    db.updateSessionStatus("lead", "stopped", 3_000);
    assert.deepEqual(charged(), { costBudgetUsd: 2.25, maxToolCalls: 21 },
      "a stopped lead stays charged for its still-live helper");
    db.addSessionUsage("helper", { costUsd: 0.5 }, 4_000);
    for (const toolCallId of ["h1", "h2", "h3", "h4"]) {
      db.appendEvent("helper", { kind: "tool_call", toolCallId, title: "Read", status: "completed" }, 4_000);
    }
    db.updateSessionStatus("helper", "completed", 5_000);
    assert.deepEqual(charged(), { costBudgetUsd: 0.75, maxToolCalls: 5 }, "the helper's settlement reaches the root");
    db.addSessionUsage("helper", { costUsd: 0.125 }, 6_000);
    db.appendEvent("helper", { kind: "tool_call", toolCallId: "h5", title: "Read", status: "completed" }, 6_000);
    assert.deepEqual(charged(), { costBudgetUsd: 0.875, maxToolCalls: 6 }, "late helper usage reaches the root");
    db.deleteSession("helper");
    assert.deepEqual(charged(), { costBudgetUsd: 0.875, maxToolCalls: 6 });
    db.updateSessionStatus("lead", "starting", 7_000);
    assert.deepEqual(charged(), { costBudgetUsd: 5, maxToolCalls: 50 });
  } finally {
    db.close();
  }
});

test("a settlement deep in a tree reaches every ancestor", () => {
  const db = withRunner();
  try {
    const charged = () => {
      const { costBudgetUsd, maxToolCalls } = db.childSessionAllocations("root");
      return { costBudgetUsd: Math.round(costBudgetUsd * 1e6) / 1e6, maxToolCalls };
    };
    db.createSession(newSession({ id: "root" }));
    db.createSession(newSession({ id: "lead", parentSessionId: "root", config: { costBudgetUsd: 5, maxToolCalls: 50 } }));
    db.createSession(newSession({ id: "helper", parentSessionId: "lead", config: { costBudgetUsd: 2, maxToolCalls: 20 } }));
    db.createSession(newSession({ id: "worker", parentSessionId: "helper", config: { costBudgetUsd: 1, maxToolCalls: 10 } }));
    db.updateSessionStatus("lead", "stopped", 2_000);
    assert.deepEqual(charged(), { costBudgetUsd: 2, maxToolCalls: 20 });
    db.updateSessionStatus("helper", "stopped", 3_000);
    assert.deepEqual(charged(), { costBudgetUsd: 1, maxToolCalls: 10 });
    db.addSessionUsage("worker", { costUsd: 0.25 }, 4_000);
    db.appendEvent("worker", { kind: "tool_call", toolCallId: "w1", title: "Read", status: "completed" }, 4_000);
    db.appendEvent("worker", { kind: "tool_call", toolCallId: "w2", title: "Read", status: "completed" }, 4_000);
    db.updateSessionStatus("worker", "completed", 5_000);
    assert.deepEqual(charged(), { costBudgetUsd: 0.25, maxToolCalls: 2 });
    db.addSessionUsage("worker", { costUsd: 1 }, 6_000);
    assert.deepEqual(charged(), { costBudgetUsd: 1.25, maxToolCalls: 2 }, "a late overrun is charged to the root");
  } finally {
    db.close();
  }
});

test("legacy lifetime child reservations are settled once and keep deleted children's charges", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-child-charge-migration-"));
  const path = join(root, "control-plane.db");
  try {
    const initial = ControlPlaneDb.open(path);
    initial.registerRunner(meta(), 500);
    initial.createSession(newSession({ id: "parent" }));
    initial.createSession(newSession({ id: "pruned" }));
    const createChild = (id: string, parentSessionId: string, costBudgetUsd: number, maxToolCalls: number) => {
      initial.createSession(newSession({ id, parentSessionId, config: { costBudgetUsd, maxToolCalls } }));
      initial.updateSessionCostBudget(id, costBudgetUsd, 1_000);
      initial.updateSessionMaxToolCalls(id, maxToolCalls, 1_000);
    };
    const toolCalls = (id: string, count: number) => {
      for (let call = 0; call < count; call++) {
        initial.appendEvent(id, { kind: "tool_call", toolCallId: `${id}-${call}`, title: "Read", status: "completed" }, 1_000);
      }
    };
    for (const id of ["live", "done", "lead"]) createChild(id, "parent", 5, 50);
    createChild("helper", "lead", 2, 20);
    for (const id of ["kept", "gone"]) createChild(id, "pruned", 5, 50);
    initial.updateSessionCostBudget("live", 7, 1_000, 5);
    initial.addSessionUsage("live", { costUsd: 1 }, 1_000);
    initial.updateSessionStatus("live", "running", 1_000);
    initial.addSessionUsage("done", { costUsd: 0.4 }, 1_000);
    toolCalls("done", 2);
    initial.updateSessionStatus("done", "completed", 1_000);
    initial.addSessionUsage("helper", { costUsd: 0.2 }, 1_000);
    toolCalls("helper", 3);
    initial.updateSessionStatus("helper", "completed", 1_000);
    initial.addSessionUsage("lead", { costUsd: 0.3 }, 1_000);
    toolCalls("lead", 1);
    initial.updateSessionStatus("lead", "completed", 1_000);
    initial.updateSessionCostBudget("kept", 10, 1_000);
    initial.addSessionUsage("kept", { costUsd: 0.1 }, 1_000);
    initial.updateSessionStatus("kept", "completed", 1_000);
    initial.close();

    const legacy = new DatabaseSync(path);
    for (const trigger of [
      "campaign_budget_session_usage",
      "sessions_settle_child_charge",
      "sessions_raise_child_cost_charge",
      "sessions_settle_grandchild_cost_charge",
      "sessions_settle_grandchild_tool_call_charge",
    ]) legacy.exec(`DROP TRIGGER ${trigger}`);
    for (const column of [
      "parent_reserved_cost_usd",
      "parent_reserved_tool_calls",
      "parent_charged_cost_usd",
      "parent_charged_tool_calls",
      "usage_peak_cost_usd",
      "usage_peak_tool_calls",
    ]) legacy.exec(`ALTER TABLE sessions DROP COLUMN ${column}`);
    legacy.exec("UPDATE sessions SET child_cost_reserved_usd=15, child_tool_calls_reserved=150 WHERE id='parent'");
    legacy.exec("UPDATE sessions SET child_cost_reserved_usd=2, child_tool_calls_reserved=20 WHERE id='lead'");
    legacy.exec("UPDATE sessions SET child_cost_reserved_usd=10, child_tool_calls_reserved=100 WHERE id='pruned'");
    legacy.exec("DELETE FROM sessions WHERE id='gone'");
    legacy.close();

    const upgraded = ControlPlaneDb.open(path);
    const charged = (db: ControlPlaneDb, id = "parent") => {
      const { costBudgetUsd, maxToolCalls } = db.childSessionAllocations(id);
      return { costBudgetUsd: Math.round(costBudgetUsd * 1e6) / 1e6, maxToolCalls };
    };
    assert.deepEqual(charged(upgraded, "lead"), { costBudgetUsd: 0.2, maxToolCalls: 3 });
    assert.deepEqual(charged(upgraded), { costBudgetUsd: 5.9, maxToolCalls: 56 },
      "the live child keeps its original window and finished subtrees settle");
    assert.deepEqual(charged(upgraded, "pruned"), { costBudgetUsd: 10, maxToolCalls: 100 },
      "a deleted child's share cannot be told apart from an edited sibling's limit, so nothing is released");
    upgraded.updateSessionStatus("kept", "starting", 2_000);
    assert.deepEqual(charged(upgraded, "pruned"), { costBudgetUsd: 19.9, maxToolCalls: 150 });
    upgraded.updateSessionStatus("kept", "stopped", 2_000);
    assert.deepEqual(charged(upgraded, "pruned"), { costBudgetUsd: 10, maxToolCalls: 100 });
    upgraded.close();

    const reopened = ControlPlaneDb.open(path);
    assert.deepEqual(charged(reopened), { costBudgetUsd: 5.9, maxToolCalls: 56 }, "the backfill runs once");
    reopened.updateSessionStatus("live", "stopped", 2_000);
    assert.deepEqual(charged(reopened), { costBudgetUsd: 1.9, maxToolCalls: 6 });
    reopened.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Parent Control defaults off and persists opt-in across restart", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-parent-control-"));
  const path = join(root, "control-plane.db");
  try {
    const initial = ControlPlaneDb.open(path);
    initial.registerRunner(meta(), 500);
    const created = initial.createSession(newSession());
    assert.equal(created.parentControl, "off");
    assert.deepEqual(created.parentControlPolicy, {
      revision: 0,
      decisions: {
        implementation_question: "human",
        pr_merge: "human",
        merged_branch_deletion: "human",
        follow_up_issue_publication: "human",
        ui_evidence_approval: "human",
        review_round_extension: "human",
      },
    }, "legacy rows gain no implicit granular delegation");
    initial.updateSessionParentControl("sess-1", "questions_and_approvals", 2_000);
    assert.deepEqual(initial.updateSessionParentControlPolicy("sess-1", {
      implementation_question: "human",
      pr_merge: "orchestrator",
      merged_branch_deletion: "human",
      follow_up_issue_publication: "human",
      ui_evidence_approval: "human",
      review_round_extension: "human",
    }, 2_000, 0), {
      revision: 1,
      decisions: {
        implementation_question: "human",
        pr_merge: "orchestrator",
        merged_branch_deletion: "human",
        follow_up_issue_publication: "human",
        ui_evidence_approval: "human",
        review_round_extension: "human",
      },
    });
    assert.equal(initial.updateSessionParentControlPolicy("sess-1", {
      implementation_question: "human", pr_merge: "human", merged_branch_deletion: "human",
      follow_up_issue_publication: "human", ui_evidence_approval: "human", review_round_extension: "human",
    }, 2_001, 0), null, "stale policy revisions cannot overwrite a newer human choice");
    assert.equal(initial.getSession("sess-1")?.parentControl, "questions_and_approvals");
    initial.close();

    const reopened = ControlPlaneDb.open(path);
    assert.equal(reopened.getSession("sess-1")?.parentControl, "questions_and_approvals");
    assert.equal(reopened.getSession("sess-1")?.parentControlPolicy?.revision, 1);
    assert.equal(reopened.getSession("sess-1")?.parentControlPolicy?.decisions.pr_merge, "orchestrator");
    reopened.close();

    const malformed = new DatabaseSync(path);
    malformed.prepare(
      "UPDATE sessions SET parent_control_policy=?, parent_control_policy_revision=99 WHERE id='sess-1'",
    ).run(JSON.stringify({ pr_merge: "orchestrator", future_category: "orchestrator" }));
    malformed.close();
    const conservative = ControlPlaneDb.open(path);
    assert.deepEqual(conservative.getSession("sess-1")?.parentControlPolicy, {
      revision: 99,
      decisions: {
        implementation_question: "human",
        pr_merge: "human",
        merged_branch_deletion: "human",
        follow_up_issue_publication: "human",
        ui_evidence_approval: "human",
        review_round_extension: "human",
      },
    }, "malformed or future granular policies fail closed after a rolling restart");
    assert.equal(conservative.updateSessionParentControlPolicy("sess-1", {
      implementation_question: "human", pr_merge: "human", merged_branch_deletion: "human",
      follow_up_issue_publication: "human", ui_evidence_approval: "human", review_round_extension: "human",
    }, 3_000, 99)?.revision, 100, "the surfaced durable revision lets the conservative UI repair the row");
    conservative.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("legacy Orchestrator sessions gain an inspectable fail-closed campaign snapshot", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-orchestrator-policy-migration-"));
  const path = join(root, "control-plane.db");
  try {
    const initial = ControlPlaneDb.open(path);
    initial.registerRunner(meta(), 500);
    initial.createSession({
      ...newSession(),
      config: { permissionMode: "orchestrator", maxChildSessions: 9 },
      parentControl: "questions",
    });
    initial.close();

    const legacy = new DatabaseSync(path);
    // Drop partial indexes referencing orchestrator_policy before simulating a pre-column database.
    legacy.exec("DROP INDEX IF EXISTS idx_sessions_first_message_delivering; DROP INDEX IF EXISTS idx_sessions_live_orchestrator_campaigns;");
    legacy.exec("ALTER TABLE sessions DROP COLUMN orchestrator_policy");
    legacy.close();

    const upgraded = ControlPlaneDb.open(path);
    const policy = upgraded.getSession("sess-1")?.orchestratorPolicy;
    assert.ok(policy);
    assert.equal(policy.behavior.childHarness, null,
      "legacy campaigns retain Automatic Harness rather than acquiring a fixed identity");
    assert.equal(policy.sources.behavior.childHarness, "legacy_session");
    assert.equal(policy.behavior.maximumConcurrentChildren, 9);
    assert.equal(policy.delegation.parentControl, "questions");
    assert.equal(policy.execution.strictProjectIsolation, true,
      "legacy Orchestrators retain their original strict boundary");
    assert.deepEqual(Object.values(policy.delegation.decisions), ["human", "human", "human", "human", "human", "human"]);
    assert.deepEqual(new Set(Object.values(policy.sources.behavior)), new Set(["legacy_session"]));
    assert.deepEqual(new Set(Object.values(policy.sources.delegation.decisions)), new Set(["legacy_session"]));
    assert.equal(policy.sources.execution.strictProjectIsolation, "legacy_session");
    assert.equal(upgraded.sessionWasHumanCreatedOrchestrator("sess-1"), false,
      "ambiguous legacy configuration does not acquire spawn authority");
    upgraded.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("stored campaign harness identities discard presentation and credential-adjacent fields on read", () => {
  const db = ControlPlaneDb.open(":memory:");
  try {
    db.registerRunner(meta(), 500);
    db.createSession(newSession());
    const policy = {
      version: 1,
      behavior: {
        childHarness: {
          agentId: "codex", driver: "codex-app-server", context: { kind: "native" },
          name: "Presentation Only", credentialHint: "must-not-surface",
        },
        childModel: null, childEffort: null, maximumConcurrentChildren: 4,
        followUps: "recommend_only", completion: "retain",
      },
      delegation: {
        parentControl: "off",
        decisions: {
          implementation_question: "human", pr_merge: "human", merged_branch_deletion: "human",
          follow_up_issue_publication: "human", ui_evidence_approval: "human", review_round_extension: "human",
        },
      },
      execution: { strictProjectIsolation: false },
      sources: {
        behavior: {
          childHarness: "session_override", childModel: "system_default", childEffort: "system_default",
          maximumConcurrentChildren: "system_default", followUps: "system_default", completion: "system_default",
        },
        delegation: {
          parentControl: "system_default",
          decisions: {
            implementation_question: "system_default", pr_merge: "system_default",
            merged_branch_deletion: "system_default", follow_up_issue_publication: "system_default",
            ui_evidence_approval: "system_default",
            review_round_extension: "system_default",
          },
        },
        execution: { strictProjectIsolation: "system_default" },
      },
    };
    db.raw().prepare("UPDATE sessions SET orchestrator_policy=? WHERE id=?")
      .run(JSON.stringify(policy), "sess-1");
    assert.deepEqual(db.getSession("sess-1")?.orchestratorPolicy?.behavior.childHarness, {
      agentId: "codex", driver: "codex-app-server", context: { kind: "native" },
    });
  } finally {
    db.close();
  }
});

test("malformed campaign policy containers fail closed during legacy normalization", () => {
  const db = ControlPlaneDb.open(":memory:");
  try {
    db.registerRunner(meta(), 500);
    db.createSession(newSession());
    const malformedPolicies = [
      { version: 1, behavior: "invalid", delegation: {}, sources: { behavior: {} } },
      { version: 1, behavior: {}, delegation: {}, sources: { behavior: "invalid" } },
      { version: 1, behavior: {}, delegation: {}, sources: "invalid" },
    ];
    for (const policy of malformedPolicies) {
      db.raw().prepare("UPDATE sessions SET orchestrator_policy=? WHERE id=?")
        .run(JSON.stringify(policy), "sess-1");
      assert.equal(db.getSession("sess-1")?.orchestratorPolicy, undefined);
    }
  } finally {
    db.close();
  }
});

test("established human Orchestrator provenance survives the creation-actor migration", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-orchestrator-creator-migration-"));
  const path = join(root, "control-plane.db");
  try {
    const initial = ControlPlaneDb.open(path);
    initial.registerRunner(meta(), 500);
    const decisions = {
      implementation_question: "human" as const,
      pr_merge: "human" as const,
      merged_branch_deletion: "human" as const,
      follow_up_issue_publication: "human" as const,
      ui_evidence_approval: "human", review_round_extension: "human" as const,
    };
    initial.createSession({
      ...newSession(),
      creationActor: "human",
      config: { permissionMode: "orchestrator", maxChildSessions: 4 },
      parentControl: "questions_and_approvals",
      orchestratorPolicy: {
        version: 1,
        behavior: {
          childModel: null,
          childEffort: null,
          maximumConcurrentChildren: 4,
          followUps: "recommend_only",
          completion: "retain",
        },
        delegation: { parentControl: "questions_and_approvals", decisions },
        sources: {
          behavior: {
            childModel: "system_default",
            childEffort: "system_default",
            maximumConcurrentChildren: "system_default",
            followUps: "system_default",
            completion: "system_default",
          },
          delegation: {
            parentControl: "system_default",
            decisions: {
              implementation_question: "system_default",
              pr_merge: "system_default",
              merged_branch_deletion: "system_default",
              follow_up_issue_publication: "system_default",
              ui_evidence_approval: "system_default",
              review_round_extension: "system_default",
            },
          },
        },
      },
    });
    initial.close();

    const old = new DatabaseSync(path);
    old.exec("ALTER TABLE sessions DROP COLUMN creation_actor");
    old.close();

    const upgraded = ControlPlaneDb.open(path);
    assert.equal(upgraded.sessionWasHumanCreatedOrchestrator("sess-1"), true);
    upgraded.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("creation-actor migration does not promote a detached agent-created Orchestrator", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-orchestrator-detached-child-migration-"));
  const path = join(root, "control-plane.db");
  try {
    const initial = ControlPlaneDb.open(path);
    initial.registerRunner(meta(), 500);
    initial.createSession(newSession({ id: "parent", creationActor: "human" }));
    initial.createSession(newSession({
      id: "child",
      parentSessionId: "parent",
      creationActor: "agent",
      config: { permissionMode: "orchestrator", maxChildSessions: 2 },
      orchestratorPolicy: {
        version: 1,
        behavior: {
          childModel: null,
          childEffort: null,
          maximumConcurrentChildren: 2,
          followUps: "recommend_only",
          completion: "retain",
        },
        delegation: {
          parentControl: "off",
          decisions: {
            implementation_question: "human",
            pr_merge: "human",
            merged_branch_deletion: "human",
            follow_up_issue_publication: "human",
            ui_evidence_approval: "human",
            review_round_extension: "human",
          },
        },
        sources: {
          behavior: {
            childModel: "system_default",
            childEffort: "system_default",
            maximumConcurrentChildren: "session_override",
            followUps: "system_default",
            completion: "system_default",
          },
          delegation: {
            parentControl: "system_default",
            decisions: {
              implementation_question: "system_default",
              pr_merge: "system_default",
              merged_branch_deletion: "system_default",
              follow_up_issue_publication: "system_default",
              ui_evidence_approval: "system_default",
              review_round_extension: "system_default",
            },
          },
        },
      },
    }));
    initial.deleteSession("parent");
    assert.equal(initial.getSession("child")?.parentSessionId, null,
      "deleting a parent retains its child and clears the relationship");
    initial.close();

    const old = new DatabaseSync(path);
    old.exec("ALTER TABLE sessions DROP COLUMN creation_actor");
    old.close();

    const upgraded = ControlPlaneDb.open(path);
    assert.equal(upgraded.sessionWasHumanCreatedOrchestrator("child"), false,
      "an agent-set behavior override is not proof of human creation");
    upgraded.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("pending request occurrences remain stable until settlement and rotate after clearing", () => {
  const db = withRunner();
  try {
    db.createSession(newSession());
    const pending = { requestId: "provider-reused", title: "Run", options: [] };
    db.setPendingApproval("sess-1", pending);
    const first = db.getSession("sess-1")!.pendingApproval!.occurrenceId!;
    assert.match(first, /^request_[0-9a-f]{32}$/u);
    db.setPendingApproval("sess-1", pending);
    assert.equal(db.getSession("sess-1")!.pendingApproval!.occurrenceId, first);
    db.setPendingApproval("sess-1", null);
    db.setPendingApproval("sess-1", pending);
    assert.notEqual(db.getSession("sess-1")!.pendingApproval!.occurrenceId, first);
  } finally {
    db.close();
  }
});

test("appendEvent maintains lastEventAt and preview", () => {
  const db = withRunner();
  db.createSession(newSession());

  db.appendEvent("sess-1", { kind: "agent_message", text: "first " }, 100);
  db.appendEvent("sess-1", { kind: "agent_message", text: "second" }, 250);
  let v = db.getSession("sess-1")!;
  assert.equal(v.lastEventAt, 250);
  assert.equal(v.messageCount, 2);
  assert.equal(v.preview, "first second"); // concatenated

  // a user_message resets the preview to empty
  db.appendEvent("sess-1", { kind: "user_message", text: "ignored" }, 300);
  v = db.getSession("sess-1")!;
  assert.equal(v.preview, "");
  assert.equal(v.lastEventAt, 300);
});

test("appendEvent never moves lastEventAt backward for any event kind (#2528)", () => {
  const db = withRunner();
  try {
    db.createSession(newSession());
    db.appendEvent("sess-1", { kind: "error", message: "control-plane note" }, 500);
    // A runner whose clock trails the control plane, live and through the legacy history path.
    db.appendEvent("sess-1", { kind: "user_message", text: "older" }, 100);
    db.appendEvent("sess-1", { kind: "agent_message", text: "older" }, 200, { runnerSeq: 1, historyEpoch: null });
    db.appendEvent("sess-1", { kind: "tool_call", toolCallId: "t", title: "Read", status: "completed" }, 300,
      { runnerSeq: 2 });
    let v = db.getSession("sess-1")!;
    assert.equal(v.lastEventAt, 500);
    assert.equal(v.messageCount, 4);
    assert.equal(v.preview, "older", "an older event still maintains the card preview");

    db.appendEvent("sess-1", { kind: "agent_message", text: " newer" }, 600);
    v = db.getSession("sess-1")!;
    assert.equal(v.lastEventAt, 600);

    // Legacy history for an adopted session replaces the snapshot's updatedAt seed, then folds.
    db.createSessionFromSnapshot(snapshot({ id: "legacy-adopted", seq: 2, updatedAt: 5_000 }), "runner-1", 1_000);
    db.appendEvent("legacy-adopted", { kind: "agent_message", text: "a" }, 300, { runnerSeq: 1, historyEpoch: null });
    assert.equal(db.getSession("legacy-adopted")?.lastEventAt, 300);
    db.appendEvent("legacy-adopted", { kind: "agent_message", text: "b" }, 200, { runnerSeq: 2, historyEpoch: null });
    assert.equal(db.getSession("legacy-adopted")?.lastEventAt, 300);
  } finally {
    db.close();
  }
});

test("multi-page hydration keeps lastEventAt at the latest held event, and a cleared cache recomputes it (#2528)", () => {
  const db = withRunner();
  try {
    const id = "monotonic-history";
    db.createSessionFromSnapshot(snapshot({ id, historyEpoch: 4, seq: 4, updatedAt: 5_000 }), "runner-1", 1_000);
    assert.equal(db.getSession(id)?.lastEventAt, 5_000, "adoption seeds the snapshot's updatedAt");
    // The first page replaces that seed, which is not an event time. It carries the latest
    // timestamp out of order, and a later page is older.
    db.appendHydratedPage(id, { afterSeq: 0, historyEpoch: 4, eventEpoch: 0 }, [
      { seq: 1, ts: 100, payload: { kind: "agent_message", text: "one" } },
      { seq: 2, ts: 400, payload: { kind: "agent_message", text: "two" } },
      { seq: 3, ts: 150, payload: { kind: "agent_message", text: "three" } },
    ]);
    assert.equal(db.getSession(id)?.lastEventAt, 400, "a page uses its latest event, not its final one");
    // A control-plane-authored event later than every runner event, restored between pages.
    db.appendEvent(id, { kind: "error", message: "control-plane note" }, 900);
    db.appendHydratedPage(id, { afterSeq: 3, historyEpoch: 4, eventEpoch: 0 }, [
      { seq: 4, ts: 200, payload: { kind: "agent_message", text: "four" } },
    ]);
    let v = db.getSession(id)!;
    assert.equal(v.lastEventAt, 900);
    assert.equal(v.messageCount, 5);
    assert.equal(v.preview, "onetwothreefour");

    db.clearSessionEvents(id);
    assert.equal(db.getSession(id)?.lastEventAt, null);
    const eventEpoch = db.reconcileRunnerHistory(id, 4, 4)!.eventEpoch;
    db.appendHydratedPage(id, { afterSeq: 0, historyEpoch: 4, eventEpoch }, [
      { seq: 1, ts: 100, payload: { kind: "agent_message", text: "one" } },
      { seq: 2, ts: 400, payload: { kind: "agent_message", text: "two" } },
    ]);
    db.appendHydratedPage(id, { afterSeq: 2, historyEpoch: 4, eventEpoch }, [
      { seq: 3, ts: 150, payload: { kind: "agent_message", text: "three" } },
      { seq: 4, ts: 200, payload: { kind: "agent_message", text: "four" } },
    ]);
    v = db.getSession(id)!;
    assert.equal(v.lastEventAt, 400, "a full rehydration recomputes from the replayed events alone");
  } finally {
    db.close();
  }
});

test("the first unsequenced event replaces a snapshot seed, as a legacy fork or old runner sends (#2528)", () => {
  const db = withRunner();
  try {
    // A legacy fork copies its one-response history without runner seqs, then advances the cursor.
    db.createSessionFromSnapshot(snapshot({ id: "legacy-fork", seq: 2, updatedAt: 5_000 }), "runner-1", 1_000);
    db.appendEvent("legacy-fork", { kind: "user_message", text: "one" }, 300);
    db.appendEvent("legacy-fork", { kind: "agent_message", text: "two" }, 400);
    db.setHydratedSeq("legacy-fork", 2);
    assert.equal(db.getSession("legacy-fork")?.lastEventAt, 400, "the seed is not an event time");
    db.appendEvent("legacy-fork", { kind: "agent_message", text: "three" }, 350, { runnerSeq: 3 });
    assert.equal(db.getSession("legacy-fork")?.lastEventAt, 400);

    // A runner that sends no seq at all, for a session adopted with a later snapshot time.
    db.createSessionFromSnapshot(snapshot({ id: "unsequenced", updatedAt: 5_000 }), "runner-1", 1_000);
    db.appendEvent("unsequenced", { kind: "tool_call", toolCallId: "t", title: "Read", status: "completed" }, 300);
    assert.equal(db.getSession("unsequenced")?.lastEventAt, 300);
    db.appendEvent("unsequenced", { kind: "agent_message", text: "older" }, 200);
    assert.equal(db.getSession("unsequenced")?.lastEventAt, 300);
  } finally {
    db.close();
  }
});

test("replacement history replay keeps a retained attachment's later time as the last activity (#2528)", () => {
  const db = withRunner();
  try {
    const id = "monotonic-replacement";
    db.createSessionFromSnapshot(snapshot({ id, historyEpoch: 4, seq: 1 }), "runner-1", 1_000);
    const image = createScreenshotArtifact(db, { sessionId: id }, "retained-image",
      { purpose: "session_attachment" });
    db.appendEvent(id, { kind: "artifact_attached", artifact: image }, 900);
    const reset = db.reconcileRunnerHistory(id, 5, 2)!;
    assert.equal(reset.reset, true);
    assert.equal(db.getSession(id)?.lastEventAt, 900);
    // The replacement history comes from a runner whose clock trails the control plane's.
    db.appendHydratedPage(id, { afterSeq: 0, historyEpoch: 5, eventEpoch: reset.eventEpoch }, [
      { seq: 1, ts: 300, payload: { kind: "agent_message", text: "one" } },
    ]);
    db.appendHydratedPage(id, { afterSeq: 1, historyEpoch: 5, eventEpoch: reset.eventEpoch }, [
      { seq: 2, ts: 400, payload: { kind: "agent_message", text: "two" } },
    ]);
    assert.equal(db.getSession(id)?.lastEventAt, 900);
  } finally {
    db.close();
  }
});

test("appendEvent seq is per-session", () => {
  const db = withRunner();
  db.createSession(newSession({ id: "sess-1" }));
  db.createSession(newSession({ id: "sess-2" }));
  db.appendEvent("sess-1", { kind: "agent_message", text: "a" }, 100);
  const s2e1 = db.appendEvent("sess-2", { kind: "agent_message", text: "b" }, 100);
  assert.equal(s2e1.seq, 1, "sess-2 starts its own seq at 1");
  assert.equal(db.listEvents("sess-1").length, 1);
  assert.equal(db.listEvents("sess-2").length, 1);
});

test("legacy runner event append atomically persists provenance and advances hydration", () => {
  const db = withRunner();
  db.createSession(newSession());

  db.appendEvent(
    "sess-1",
    { kind: "agent_message", text: "committed once" },
    100,
    { runnerSeq: 1, historyEpoch: null },
  );

  assert.equal(db.getHydratedSeq("sess-1"), 1);
  const persisted = db.raw().prepare(
    "SELECT seq, runner_seq FROM session_events WHERE session_id=?",
  ).get("sess-1") as unknown as { seq: number; runner_seq: number | null };
  assert.equal(persisted.seq, 1);
  assert.equal(persisted.runner_seq, 1);

  db.raw().exec(
    `CREATE TRIGGER fail_legacy_cursor_update BEFORE UPDATE OF hydrated_seq ON sessions
     WHEN NEW.id='sess-1' AND NEW.hydrated_seq=2
     BEGIN SELECT RAISE(ABORT, 'simulated cursor failure'); END;`,
  );
  assert.throws(() => db.appendEvent(
    "sess-1",
    { kind: "agent_message", text: "must roll back" },
    200,
    { runnerSeq: 2, historyEpoch: null },
  ), /simulated cursor failure/);
  assert.equal(db.getHydratedSeq("sess-1"), 1);
  assert.equal(db.listEvents("sess-1").length, 1, "cursor failure rolls back the event row");

  db.raw().exec("DROP TRIGGER fail_legacy_cursor_update");
  db.raw().prepare("UPDATE sessions SET hydrated_seq=0 WHERE id=?").run("sess-1");
  assert.throws(() => db.appendEvent(
    "sess-1",
    { kind: "agent_message", text: "replayed after crash" },
    300,
    { runnerSeq: 1, historyEpoch: null },
  ), /UNIQUE/);
  assert.equal(db.listEvents("sess-1").length, 1, "runner provenance rejects a replay despite a stale cursor");
});

test("runner history snapshots persist epoch/tail and replace cache only on a known epoch change", () => {
  const db = withRunner();
  db.createSessionFromSnapshot(snapshot({ id: "history", historyEpoch: 4, seq: 2 }), "runner-1", 2_000);
  assert.deepEqual(db.getRunnerHistoryState("history"), {
    historyEpoch: 4,
    tailSeq: 2,
    hydratedSeq: 0,
    eventEpoch: 0,
    complete: false,
  });

  const first = db.appendHydratedPage("history", { afterSeq: 0, historyEpoch: 4, eventEpoch: 0 }, [
    { seq: 1, ts: 10, payload: { kind: "user_message", text: "hello" } },
    { seq: 2, ts: 11, payload: { kind: "agent_message", text: "world" } },
  ]);
  assert.equal(first.applied, true);
  assert.equal(db.getRunnerHistoryState("history")?.complete, true);

  db.updateSessionFromSnapshot("history", snapshot({ id: "history", historyEpoch: 4, seq: 3 }), 3_000);
  assert.equal(db.listEvents("history").length, 2, "same generation preserves the cache");
  assert.equal(db.getRunnerHistoryState("history")?.complete, false);

  db.updateSessionFromSnapshot("history", snapshot({
    id: "history",
    historyEpoch: 5,
    seq: 1,
    preview: "new generation",
  }), 4_000);
  assert.deepEqual(db.listEvents("history"), []);
  assert.deepEqual(db.getRunnerHistoryState("history"), {
    historyEpoch: 5,
    tailSeq: 1,
    hydratedSeq: 0,
    eventEpoch: 1,
    complete: false,
  });
  assert.equal(db.getSession("history")?.messageCount, 0);
  assert.equal(db.getSession("history")?.preview, "new generation", "the fresh snapshot replaces cleared preview state");
  assert.equal(db.searchEvents("world").length, 0, "epoch replacement clears transcript FTS rows");
});

test("neutral registration followed by negotiated history does not re-fence reconnects", () => {
  for (const negotiated of [
    { id: "handshake-v86", historyEpoch: 1, seq: 2 },
    { id: "handshake-v87", historyEpoch: 0, seq: 3 },
  ]) {
    const db = withRunner();
    db.createSessionFromSnapshot(snapshot({ ...negotiated, historyEpoch: undefined, seq: 0 }), "runner-1", 1_000);

    const firstNegotiated = db.reconcileRunnerHistory(
      negotiated.id,
      negotiated.historyEpoch,
      negotiated.seq,
    );
    assert.equal(firstNegotiated?.reset, false, `${negotiated.id}: first known generation is adopted`);
    const eventEpoch = firstNegotiated?.eventEpoch;

    const reconnectRegister = db.reconcileRunnerHistory(negotiated.id, undefined, 0);
    assert.equal(reconnectRegister?.reset, false, `${negotiated.id}: neutral reconnect preserves generation`);
    assert.deepEqual(
      [reconnectRegister?.historyEpoch, reconnectRegister?.tailSeq, reconnectRegister?.eventEpoch],
      [negotiated.historyEpoch, negotiated.seq, eventEpoch],
      `${negotiated.id}: neutral history cannot lower or replace the negotiated fence`,
    );

    const reconnectNegotiated = db.reconcileRunnerHistory(
      negotiated.id,
      negotiated.historyEpoch,
      negotiated.seq,
    );
    assert.equal(reconnectNegotiated?.reset, false, `${negotiated.id}: negotiated republish is idempotent`);
    assert.equal(reconnectNegotiated?.eventEpoch, eventEpoch);
    db.close();
  }
});

test("runner history resets preserve attachment rows, timestamps, and retry identity", () => {
  const db = withRunner();
  try {
    const id = "attachment-history";
    db.createSessionFromSnapshot(snapshot({ id, historyEpoch: 4, seq: 1 }), "runner-1", 1_000);
    db.appendHydratedPage(id, { afterSeq: 0, historyEpoch: 4, eventEpoch: 0 }, [
      { seq: 1, ts: 10, payload: { kind: "agent_message", text: "old runner history" } },
    ]);
    const image = createScreenshotArtifact(db, { sessionId: id }, "reset-image",
      { purpose: "session_attachment" });
    const videoBytes = Buffer.from("attachment video");
    const video = db.createArtifactBytes({
      ...image,
      artifactId: "reset-video",
      kind: "video",
      name: "reset-video.webm",
      mimeType: "video/webm",
      sizeBytes: videoBytes.length,
      sha256: createHash("sha256").update(videoBytes).digest("hex"),
      createdAt: 20,
    }, videoBytes);
    const imageEvent = db.appendEvent(id, { kind: "artifact_attached", artifact: image }, 100);
    const videoEvent = db.appendEvent(id, { kind: "artifact_attached", artifact: video }, 200);
    const originalIds = [imageEvent.id, videoEvent.id];

    for (const [epoch, eventEpoch] of [[5, 1], [6, 2]] as const) {
      const reset = db.reconcileRunnerHistory(id, epoch, 1);
      assert.equal(reset?.reset, true);
      assert.equal(reset?.eventEpoch, eventEpoch);
      const attachments = db.listEvents(id);
      assert.deepEqual(attachments.map((event) => event.id), originalIds);
      assert.deepEqual(attachments.map((event) => event.seq), [1, 2]);
      assert.deepEqual(attachments.map((event) => event.ts), [100, 200]);
      assert.deepEqual(attachments.map((event) => event.payload.kind),
        ["artifact_attached", "artifact_attached"]);
      assert.equal(db.getSession(id)?.messageCount, 2);
      assert.equal(db.getSession(id)?.lastEventAt, 200);
      assert.equal(db.hasAttachmentEvent(id, image.artifactId), true);
      assert.equal(db.hasAttachmentEvent(id, video.artifactId), true);
      assert.ok(db.getArtifact(image.artifactId));
      assert.ok(db.getArtifact(video.artifactId));

      const hydrated = db.appendHydratedPage(
        id, { afterSeq: 0, historyEpoch: epoch, eventEpoch },
        [{ seq: 1, ts: 300 + epoch, payload: { kind: "agent_message", text: "new runner history" } }],
      );
      assert.equal(hydrated.applied, true);
      assert.deepEqual(db.listEvents(id).map((event) => event.seq), [1, 2, 3]);
      const firstAttachmentPage = db.listRetainedAttachmentEventPage(id, 0, 1);
      assert.deepEqual(firstAttachmentPage.events.map((event) => event.id), [imageEvent.id]);
      assert.equal(firstAttachmentPage.hasMore, true);
      const secondAttachmentPage = db.listRetainedAttachmentEventPage(id, firstAttachmentPage.nextAfterSeq, 1);
      assert.deepEqual(secondAttachmentPage.events.map((event) => event.id), [videoEvent.id]);
      assert.deepEqual(secondAttachmentPage.events.map((event) => event.ts), [200]);
      assert.equal(secondAttachmentPage.hasMore, false);
      assert.equal(db.appendHydratedPage(id, { afterSeq: 0, historyEpoch: epoch, eventEpoch }, []).applied,
        false, "replaying hydration cannot duplicate attachment rows");
    }
    const laterImage = createScreenshotArtifact(db, { sessionId: id }, "later-image",
      { purpose: "session_attachment" });
    db.appendEvent(id, { kind: "artifact_attached", artifact: laterImage }, 500);
    assert.deepEqual(db.listRetainedAttachmentEventPage(id, 0, 200).events.map((event) => event.id), originalIds,
      "a live attachment after runner history is not part of the retained reset prefix");
  } finally {
    db.close();
  }
});

test("a live attachment between reset and hydration stays outside the retained prefix", () => {
  const db = withRunner();
  try {
    const id = "attachment-reset-window";
    db.createSessionFromSnapshot(snapshot({ id, historyEpoch: 4, seq: 1 }), "runner-1", 1_000);
    db.appendHydratedPage(id, { afterSeq: 0, historyEpoch: 4, eventEpoch: 0 }, [
      { seq: 1, ts: 10, payload: { kind: "agent_message", text: "old history" } },
    ]);
    const original = createScreenshotArtifact(db, { sessionId: id }, "original-attachment",
      { purpose: "session_attachment" });
    const originalEvent = db.appendEvent(id, { kind: "artifact_attached", artifact: original }, 20);
    assert.equal(db.reconcileRunnerHistory(id, 5, 1)?.eventEpoch, 1);

    const live = createScreenshotArtifact(db, { sessionId: id }, "live-attachment",
      { purpose: "session_attachment" });
    const liveEvent = db.appendEvent(id, { kind: "artifact_attached", artifact: live }, 30);
    assert.deepEqual(db.listRetainedAttachmentEventPage(id, 0, 200).events.map((event) => event.id),
      [originalEvent.id]);
    db.appendHydratedPage(id, { afterSeq: 0, historyEpoch: 5, eventEpoch: 1 }, [
      { seq: 1, ts: 40, payload: { kind: "agent_message", text: "replayed history" } },
    ]);
    assert.deepEqual(db.listEvents(id).map((event) => event.id).slice(0, 2),
      [originalEvent.id, liveEvent.id]);
    assert.deepEqual(db.listRetainedAttachmentEventPage(id, 0, 200).events.map((event) => event.id),
      [originalEvent.id]);
  } finally {
    db.close();
  }
});

test("appendHydratedPage is atomic, crash-idempotent, stale-safe, and keeps CP seq independent", () => {
  const db = withRunner();
  db.createSession(newSession({ id: "history-page" }));
  const synthetic = db.appendEvent("history-page", { kind: "stderr", text: "CP notice" }, 5);
  assert.equal(synthetic.seq, 1);
  assert.equal(db.reconcileRunnerHistory("history-page", 9, 2)?.reset, false);

  const applied = db.appendHydratedPage(
    "history-page",
    { afterSeq: 0, historyEpoch: 9, eventEpoch: 0 },
    [
      { seq: 1, ts: 10, payload: { kind: "user_message", text: "indexed prompt" } },
      { seq: 2, ts: 11, payload: { kind: "agent_message", text: "indexed answer" } },
    ],
  );
  assert.equal(applied.applied, true);
  assert.deepEqual(applied.events.map((event) => event.seq), [2, 3], "CP sequence remains local and includes synthetic rows");
  assert.deepEqual(db.listEvents("history-page").map((event) => event.seq), [1, 2, 3]);
  assert.equal(db.getHydratedSeq("history-page"), 2);
  assert.equal(db.getSession("history-page")?.messageCount, 3);
  assert.equal(db.getSession("history-page")?.preview, "indexed answer");
  assert.equal(db.searchEvents("indexed").length, 1, "hydrated pages maintain FTS in the same commit");

  const retry = db.appendHydratedPage(
    "history-page",
    { afterSeq: 0, historyEpoch: 9, eventEpoch: 0 },
    [{ seq: 1, ts: 10, payload: { kind: "user_message", text: "duplicate" } }],
  );
  assert.deepEqual(retry, { applied: false, events: [] });
  assert.equal(db.listEvents("history-page").length, 3, "a committed page retry cannot duplicate source events");

  assert.throws(
    () => db.appendHydratedPage(
      "history-page",
      { afterSeq: 2, historyEpoch: 9, eventEpoch: 0 },
      [{ seq: 4, ts: 12, payload: { kind: "agent_message", text: "gap" } }],
    ),
    /contiguous/,
  );
  assert.equal(db.getHydratedSeq("history-page"), 2, "invalid input fails before opening a transaction");

  const staleEpoch = db.appendHydratedPage(
    "history-page",
    { afterSeq: 2, historyEpoch: 8, eventEpoch: 0 },
    [{ seq: 3, ts: 12, payload: { kind: "agent_message", text: "stale" } }],
  );
  assert.equal(staleEpoch.applied, false);
  assert.equal(db.getHydratedSeq("history-page"), 2);

  db.createSession(newSession({ id: "history-rollback" }));
  db.reconcileRunnerHistory("history-rollback", 3, 2);
  // Seed an impossible future source seq without advancing the cursor. The second page insert hits
  // the partial unique index after the first succeeded, proving the whole page rolls back.
  db.raw().prepare(
    `INSERT INTO session_events (session_id, seq, runner_seq, ts, kind, payload)
     VALUES ('history-rollback', 1, 2, 1, 'stderr', ?)`,
  ).run(JSON.stringify({ kind: "stderr", text: "preexisting corruption" }));
  assert.throws(() => db.appendHydratedPage(
    "history-rollback",
    { afterSeq: 0, historyEpoch: 3, eventEpoch: 0 },
    [
      { seq: 1, ts: 20, payload: { kind: "agent_message", text: "must roll back" } },
      { seq: 2, ts: 21, payload: { kind: "agent_message", text: "conflict" } },
    ],
  ), /UNIQUE/);
  assert.equal(db.listEvents("history-rollback").length, 1);
  assert.equal(db.getHydratedSeq("history-rollback"), 0);
  assert.equal(db.getSession("history-rollback")?.messageCount, 0);
  assert.equal(db.searchEvents("must roll back").length, 0);
});

test("listCachedEventPage uses a limit-plus-one boundary and stable CP cursors", () => {
  const db = withRunner();
  db.createSession(newSession({ id: "paged-cache" }));
  for (let index = 1; index <= 5; index++) {
    db.appendEvent("paged-cache", { kind: "agent_message", text: String(index) }, index);
  }
  const first = db.listCachedEventPage("paged-cache", 0, 2);
  assert.deepEqual(first.events.map((event) => event.seq), [1, 2]);
  assert.equal(first.nextAfterSeq, 2);
  assert.equal(first.hasMore, true);
  const last = db.listCachedEventPage("paged-cache", first.nextAfterSeq, 10);
  assert.deepEqual(last.events.map((event) => event.seq), [3, 4, 5]);
  assert.equal(last.nextAfterSeq, 5);
  assert.equal(last.hasMore, false);
  assert.deepEqual(db.listCachedEventPage("paged-cache", 5, 2), {
    events: [], nextAfterSeq: 5, hasMore: false,
  });
  assert.throws(() => db.listCachedEventPage("paged-cache", 0, 0), /positive safe integer/);
});

test("listCachedEventTailPage reads the newest rows first and pages older below a cursor", () => {
  const db = withRunner();
  db.createSession(newSession({ id: "windowed-cache" }));
  for (let index = 1; index <= 5; index++) {
    db.appendEvent("windowed-cache", { kind: "agent_message", text: String(index) }, index);
  }
  // The opening window is the TAIL, whatever the session's length: never seq 1 first.
  const newest = db.listCachedEventTailPage("windowed-cache", undefined, 2);
  assert.deepEqual(newest.events.map((event) => event.seq), [4, 5]);
  assert.equal(newest.nextBeforeSeq, 4);
  assert.equal(newest.hasMoreOlder, true);
  const older = db.listCachedEventTailPage("windowed-cache", newest.nextBeforeSeq, 2);
  assert.deepEqual(older.events.map((event) => event.seq), [2, 3]);
  assert.equal(older.nextBeforeSeq, 2);
  assert.equal(older.hasMoreOlder, true);
  const oldest = db.listCachedEventTailPage("windowed-cache", older.nextBeforeSeq, 2);
  assert.deepEqual(oldest.events.map((event) => event.seq), [1]);
  assert.equal(oldest.nextBeforeSeq, 1);
  assert.equal(oldest.hasMoreOlder, false);
  // Paging below the first event yields an empty page with no cursor to follow.
  assert.deepEqual(db.listCachedEventTailPage("windowed-cache", 1, 2), {
    events: [], hasMoreOlder: false,
  });
  // A window wider than the log reports no older rows rather than an unreachable cursor.
  const whole = db.listCachedEventTailPage("windowed-cache", undefined, 200);
  assert.deepEqual(whole.events.map((event) => event.seq), [1, 2, 3, 4, 5]);
  assert.equal(whole.hasMoreOlder, false);
  assert.deepEqual(db.listCachedEventTailPage("no-such-session", undefined, 5), {
    events: [], hasMoreOlder: false,
  });
  assert.throws(() => db.listCachedEventTailPage("windowed-cache", undefined, 0), /positive safe integer/);
  assert.throws(() => db.listCachedEventTailPage("windowed-cache", -1, 2), /non-negative safe integer/);
});

test("current-turn opening reads its start once even beyond the backward alignment cap", () => {
  const db = withRunner();
  try {
    db.createSession(newSession({ id: "long-opening" }));
    db.appendEvent("long-opening", { kind: "user_message", text: "previous" }, 1);
    db.appendEvent("long-opening", { kind: "user_message", text: "current" }, 2);
    for (let index = 0; index < 3_000; index++) {
      db.appendEvent("long-opening", { kind: "agent_message", text: `Step ${index}` }, 3 + index);
    }
    db.appendEvent("long-opening", { kind: "user_message", text: "steer", deliveryIntent: "steer" }, 3_004);
    const page = db.listCachedCurrentTurnOpening("long-opening", 200);
    assert.equal(page.turnStartSeq, 2);
    assert.equal(page.turnAligned, true);
    assert.equal(page.events.length, 200);
    assert.equal(page.events[0]!.payload.kind, "user_message");
    assert.equal(page.nextAfter, 201);
    assert.equal(page.tailSeq, 3_003);
    assert.equal(page.hasMoreLater, true);
    assert.equal(page.hasMoreOlder, true);
    const next = db.listCachedEventPage("long-opening", page.nextAfter, 200);
    assert.equal(next.events[0]!.seq, 202, "the existing forward cursor continues without omission");
    assert.equal(db.listCachedEventTailPage("long-opening", undefined, 200, { alignToTurn: true }).turnAligned,
      false, "the existing backward alignment safety cap remains unchanged");
    const plan = db.raw().prepare(`EXPLAIN QUERY PLAN SELECT seq FROM session_events WHERE session_id=?
      AND kind='user_message' AND COALESCE(json_extract(payload, '$.deliveryIntent'), '')!='steer'
      AND json_type(payload, '$.commandInvocation') IS NULL ORDER BY seq DESC LIMIT 1`).all("long-opening");
    assert.match(JSON.stringify(plan), /idx_session_events_turn_start/);
    assert.throws(() => db.listCachedCurrentTurnOpening("long-opening", 201), /at most 200/);
    const absent = db.listCachedCurrentTurnOpening("missing", 200);
    assert.equal(absent.turnStartSeq, 0);
    assert.equal(absent.turnAligned, false);
    assert.deepEqual(absent.events, []);
  } finally { db.close(); }
});

test("current-turn opening without a semantic anchor reports an unaligned bounded prefix", () => {
  const db = withRunner();
  try {
    db.createSession(newSession({ id: "adopted-opening" }));
    for (let i = 0; i < 250; i++) db.appendEvent("adopted-opening", { kind: "agent_message", text: "adopted" }, i);
    const page = db.listCachedCurrentTurnOpening("adopted-opening", 200);
    assert.equal(page.turnAligned, false);
    assert.equal(page.turnStartSeq, 1);
    assert.equal(page.hasMoreLater, true);
    assert.equal(page.events.length, 200);
  } finally { db.close(); }
});

test("a turn-aligned tail page begins at an invocation rather than orphaned updates", () => {
  const db = withRunner();
  db.createSession(newSession({ id: "aligned-cache" }));
  db.appendEvent("aligned-cache", { kind: "user_message", text: "first" }, 1);
  db.appendEvent("aligned-cache", { kind: "user_message", text: "second" }, 2);
  for (let index = 3; index <= 6; index++) {
    db.appendEvent("aligned-cache", { kind: "agent_message", text: String(index) }, index);
  }
  // A count-bounded window of 2 starts at seq 5 — mid-turn, with updates whose invocation is gone.
  const unaligned = db.listCachedEventTailPage("aligned-cache", undefined, 2);
  assert.deepEqual(unaligned.events.map((event) => event.seq), [5, 6]);
  assert.equal(unaligned.turnAligned, undefined, "alignment is opt-in");

  const aligned = db.listCachedEventTailPage("aligned-cache", undefined, 2, { alignToTurn: true });
  assert.deepEqual(aligned.events.map((event) => event.seq), [2, 3, 4, 5, 6],
    "the page extends down to its own turn's user message");
  assert.equal(aligned.turnAligned, true);
  assert.equal(aligned.nextBeforeSeq, 2);
  assert.equal(aligned.hasMoreOlder, true, "seq 1 remains below the aligned page");

  // A page whose own first row is a user message is already aligned: reaching past it would drag
  // in the previous turn.
  const atBoundary = db.listCachedEventTailPage("aligned-cache", undefined, 5, { alignToTurn: true });
  assert.deepEqual(atBoundary.events.map((event) => event.seq), [2, 3, 4, 5, 6]);
  assert.equal(atBoundary.turnAligned, true);
  assert.equal(atBoundary.hasMoreOlder, true, "seq 1 is still below it");

  // Reaching the session's first turn leaves nothing older to ask for.
  const whole = db.listCachedEventTailPage("aligned-cache", undefined, 6, { alignToTurn: true });
  assert.deepEqual(whole.events.map((event) => event.seq), [1, 2, 3, 4, 5, 6]);
  assert.equal(whole.hasMoreOlder, false);
});

test("turn alignment includes a streamed Markdown response beyond the former opening bound", () => {
  const db = withRunner();
  db.createSession(newSession({ id: "long-markdown-cache" }));
  db.appendEvent("long-markdown-cache", { kind: "user_message", text: "Draft the issue" }, 1);
  const markdownChunks = [
    "## Summary\n\n",
    "- [x] Complete\n\n",
    "> Context\n\n",
    "| Area | Status |\n| --- | --- |\n| History | Fixed |\n\n",
    "```ts\n",
    ...Array.from({ length: 644 }, (_, index) => `const line${index} = true;\n`),
    "```\n",
  ];
  for (const [index, text] of markdownChunks.entries()) {
    db.appendEvent("long-markdown-cache", {
      kind: "agent_message",
      text,
      messageId: "formatted-draft",
      final: false,
    }, index + 2);
  }

  const page = db.listCachedEventTailPage("long-markdown-cache", undefined, 200, { alignToTurn: true });
  assert.equal(markdownChunks.length, 650);
  assert.equal(page.events.length, 651,
    "one bounded response includes the whole semantic turn instead of a 200-event suffix");
  assert.equal(page.events[0]!.payload.kind, "user_message");
  assert.equal(page.turnAligned, true);
  assert.equal(page.hasMoreOlder, false);
  assert.equal(
    page.events.slice(1).map((entry) =>
      entry.payload.kind === "agent_message" ? entry.payload.text : "").join(""),
    markdownChunks.join(""),
    "Markdown delimiters on both sides of the former boundary remain in one response",
  );
});

test("turn alignment keeps a payload-byte safety bound even within the event cap", () => {
  const db = withRunner();
  db.createSession(newSession({ id: "large-turn-cache" }));
  db.appendEvent("large-turn-cache", { kind: "user_message", text: "go" }, 1);
  const chunk = "x".repeat(16 * 1024);
  for (let index = 0; index < 300; index += 1) {
    db.appendEvent("large-turn-cache", {
      kind: "agent_message",
      text: chunk,
      messageId: "large-response",
      final: false,
    }, index + 2);
  }
  assert.ok(300 * Buffer.byteLength(chunk, "utf8") > TAIL_TURN_ALIGNMENT_MAX_PAYLOAD_BYTES);

  const page = db.listCachedEventTailPage("large-turn-cache", undefined, 200, { alignToTurn: true });
  assert.equal(page.events.length, 200, "the count-bounded page stands when extension is too large");
  assert.equal(page.events[0]!.seq, 102);
  assert.equal(page.turnAligned, false);
  assert.equal(page.hasMoreOlder, true);
});

test("a page already starting at a user message is left as it is", () => {
  const db = withRunner();
  db.createSession(newSession({ id: "boundary-cache" }));
  db.appendEvent("boundary-cache", { kind: "user_message", text: "first" }, 1);
  db.appendEvent("boundary-cache", { kind: "agent_message", text: "reply" }, 2);
  db.appendEvent("boundary-cache", { kind: "user_message", text: "second" }, 3);
  db.appendEvent("boundary-cache", { kind: "agent_message", text: "reply" }, 4);
  // The count boundary already lands on seq 3, so alignment must not reach back to seq 1 and drag
  // in a whole extra turn the reader did not ask for.
  const page = db.listCachedEventTailPage("boundary-cache", undefined, 2, { alignToTurn: true });
  assert.deepEqual(page.events.map((event) => event.seq), [3, 4]);
  assert.equal(page.turnAligned, true);
  assert.equal(page.nextBeforeSeq, 3);
  assert.equal(page.hasMoreOlder, true);
});

test("an oversized page already starting at a user message is still aligned", () => {
  const db = withRunner();
  db.createSession(newSession({ id: "large-boundary-cache" }));
  db.appendEvent("large-boundary-cache", { kind: "agent_message", text: "older turn" }, 1);
  db.appendEvent("large-boundary-cache", { kind: "user_message", text: "second" }, 2);
  const chunk = "x".repeat(22 * 1024);
  for (let seq = 3; seq <= 201; seq += 1) {
    db.appendEvent("large-boundary-cache", {
      kind: "agent_message",
      text: chunk,
      messageId: "large-response",
      final: false,
    }, seq);
  }
  assert.ok(199 * Buffer.byteLength(chunk, "utf8") > TAIL_TURN_ALIGNMENT_MAX_PAYLOAD_BYTES);

  const page = db.listCachedEventTailPage(
    "large-boundary-cache", undefined, 200, { alignToTurn: true },
  );
  assert.equal(page.events.length, 200);
  assert.equal(page.events[0]!.seq, 2);
  assert.equal(page.turnAligned, true, "the byte cap only limits extension beyond the base page");
  assert.equal(page.hasMoreOlder, true);
});

test("turn alignment stops at its cap and never extends a page without bound", () => {
  const db = withRunner();
  db.createSession(newSession({ id: "verbose-turn" }));
  db.appendEvent("verbose-turn", { kind: "user_message", text: "go" }, 1);
  const total = TAIL_TURN_ALIGNMENT_MAX_EVENTS + 60;
  for (let seq = 2; seq <= total; seq++) {
    db.appendEvent("verbose-turn", { kind: "agent_message", text: String(seq) }, seq);
  }
  // The invocation is beyond the cap, so the count boundary stands rather than the page growing to
  // swallow an arbitrarily long turn.
  const page = db.listCachedEventTailPage("verbose-turn", undefined, 10, { alignToTurn: true });
  assert.equal(page.events.length, 10);
  assert.equal(page.turnAligned, false);
  assert.equal(page.hasMoreOlder, true);
});

test("an unaligned opening window can split an older response and retain complete newer turns", () => {
  const db = withRunner();
  db.createSession(newSession({ id: "older-split-cache" }));
  db.appendEvent("older-split-cache", { kind: "user_message", text: "start the long response" }, 1);
  const longResponseEvents = TAIL_TURN_ALIGNMENT_MAX_EVENTS + 200;
  for (let seq = 2; seq <= longResponseEvents + 1; seq += 1) {
    db.appendEvent("older-split-cache", {
      kind: "agent_message",
      text: String(seq),
      messageId: "older-long-response",
      final: seq === longResponseEvents + 1,
    }, seq);
  }
  const newerTurns = [
    { kind: "user_message", text: "first newer question" },
    { kind: "agent_message", text: "first newer answer", final: true },
    { kind: "user_message", text: "second newer question" },
    { kind: "agent_message", text: "second newer answer", final: true },
  ] as const;
  for (const [index, payload] of newerTurns.entries()) {
    db.appendEvent("older-split-cache", payload, longResponseEvents + index + 2);
  }

  const page = db.listCachedEventTailPage(
    "older-split-cache", undefined, 200, { alignToTurn: true },
  );
  const newestSeq = longResponseEvents + newerTurns.length + 1;
  assert.equal(page.events.length, 200, "the unaligned page retains its count boundary");
  assert.equal(page.events[0]?.seq, newestSeq - 199);
  assert.equal(page.events[0]?.payload.kind, "agent_message",
    "the count boundary splits the older exceptionally long response");
  assert.deepEqual(page.events.slice(-4).map((entry) => entry.payload.kind), [
    "user_message", "agent_message", "user_message", "agent_message",
  ], "both newer complete turns remain in the opening window");
  assert.equal(page.turnAligned, false,
    "alignment metadata describes the split at the window's leading edge");
  assert.equal(page.hasMoreOlder, true);
});

test("a transcript with no user message keeps its count boundary and reports it unaligned", () => {
  const db = withRunner();
  db.createSession(newSession({ id: "adopted-cache" }));
  for (let seq = 1; seq <= 6; seq++) {
    db.appendEvent("adopted-cache", { kind: "agent_message", text: String(seq) }, seq);
  }
  const page = db.listCachedEventTailPage("adopted-cache", undefined, 2, { alignToTurn: true });
  assert.deepEqual(page.events.map((event) => event.seq), [5, 6]);
  assert.equal(page.turnAligned, false);
});

test("history columns/index migrate additively and an unknown epoch adopts without clearing", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-history-v54-migration-"));
  const path = join(root, "control-plane.db");
  try {
    const initial = ControlPlaneDb.open(path);
    initial.registerRunner(meta(), 500);
    initial.createSession(newSession());
    initial.appendEvent("sess-1", { kind: "agent_message", text: "legacy one" }, 1);
    initial.appendEvent("sess-1", { kind: "agent_message", text: "legacy two" }, 2);
    initial.setHydratedSeq("sess-1", 2);
    initial.close();

    const legacy = new DatabaseSync(path);
    legacy.exec("DROP TRIGGER usage_uncounted_suggestion_event");
    legacy.exec("DROP INDEX idx_session_events_runner_seq");
    legacy.exec("ALTER TABLE session_events DROP COLUMN runner_seq");
    legacy.exec("ALTER TABLE sessions DROP COLUMN runner_history_epoch");
    legacy.exec("ALTER TABLE sessions DROP COLUMN runner_history_tail_seq");
    // A migration that renames a table runs before those columns are back (#5539).
    legacy.exec(`ALTER TABLE session_naming_preferences RENAME TO naming_now;
      CREATE TABLE session_naming_preferences AS SELECT * FROM naming_now; DROP TABLE naming_now`);
    legacy.close();

    const upgraded = ControlPlaneDb.open(path);
    assert.deepEqual(upgraded.getRunnerHistoryState("sess-1"), {
      historyEpoch: null,
      tailSeq: 0,
      hydratedSeq: 2,
      eventEpoch: 0,
      complete: false,
    });
    const adopted = upgraded.reconcileRunnerHistory("sess-1", 7, 3)!;
    assert.equal(adopted.reset, false);
    assert.equal(upgraded.listEvents("sess-1").length, 2, "first known epoch preserves migrated cache");
    const page = upgraded.appendHydratedPage(
      "sess-1",
      { afterSeq: 2, historyEpoch: 7, eventEpoch: 0 },
      [{ seq: 3, ts: 3, payload: { kind: "agent_message", text: "current" } }],
    );
    assert.equal(page.applied, true);
    assert.equal(upgraded.getRunnerHistoryState("sess-1")?.complete, true);
    upgraded.close();

    const raw = new DatabaseSync(path);
    const columns = raw.prepare("PRAGMA table_info(session_events)").all() as Array<{ name: string }>;
    assert.ok(columns.some((column) => column.name === "runner_seq"));
    assert.throws(() => raw.prepare(
      "INSERT INTO session_events (session_id, seq, runner_seq, ts, kind, payload) VALUES ('sess-1', 4, 3, 4, 'agent_message', ?)",
    ).run(JSON.stringify({ kind: "agent_message", text: "duplicate source" })), /UNIQUE/);
    raw.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/* ------------------------------- Runs ---------------------------------- */

test("review findings persist anchors, enforce stale-safe triage, summarize completion, and cascade", () => {
  const db = withRunner();
  db.createSession(newSession());
  const finding = {
    findingId: "rf_abcdefgh1234",
    sessionId: "sess-1",
    scope: "uncommitted",
    diffHash: "a".repeat(64),
    filePath: "src/example.ts",
    side: "right",
    line: 12,
    body: "Preserve the invariant.",
    severity: "major",
    required: true,
    status: "open",
    source: "local",
    author: { kind: "human", id: "device-1" },
    createdAt: 1_100,
    updatedAt: 1_100,
  } satisfies ReviewFinding;
  db.createReviewFinding(finding);
  assert.deepEqual(db.listReviewFindings("sess-1"), [finding]);
  assert.deepEqual(db.reviewFindingSummary("sess-1"), {
    total: 1, unresolved: 1, requiredUnresolved: 1, sent: 0, resolved: 0, dismissed: 0, completion: "blocked",
  });

  assert.deepEqual(db.updateReviewFindingStatus({
    sessionId: "sess-1", findingId: finding.findingId, status: "resolved",
    expectedUpdatedAt: 1_099, now: 1_200, actor: { kind: "human", id: "device-2" },
  }), { kind: "stale" });
  const resolved = db.updateReviewFindingStatus({
    sessionId: "sess-1", findingId: finding.findingId, status: "resolved",
    expectedUpdatedAt: 1_100, now: 1_200, actor: { kind: "human", id: "device-2" },
  });
  assert.equal(resolved.kind, "ok");
  if (resolved.kind === "ok") {
    assert.equal(resolved.finding.status, "resolved");
    assert.deepEqual(resolved.finding.resolvedBy, { kind: "human", id: "device-2" });
  }
  assert.equal(db.reviewFindingSummary("sess-1").completion, "complete");

  const reopened = db.updateReviewFindingStatus({
    sessionId: "sess-1", findingId: finding.findingId, status: "open",
    expectedUpdatedAt: 1_200, now: 1_300, actor: { kind: "human", id: "device-2" },
  });
  assert.equal(reopened.kind, "ok");
  const sent = db.markReviewFindingsSent("sess-1", [{ findingId: finding.findingId, expectedUpdatedAt: 1_300 }], 1_400);
  assert.equal(sent?.[0]?.status, "sent");
  assert.equal(sent?.[0]?.sentAt, 1_400);
  assert.equal(db.markReviewFindingsSent("sess-1", [{ findingId: finding.findingId, expectedUpdatedAt: 1_300 }], 1_500), null);

  db.deleteSession("sess-1");
  assert.deepEqual(db.listReviewFindings("sess-1"), []);
});

test("a finding's anchored line text round-trips, keeping 'not recorded' distinct from a blank line", () => {
  // The durable half of #1286: without this the client has nothing to compare after a reload.
  const db = withRunner();
  db.createSession(newSession());
  const base = {
    sessionId: "sess-1",
    scope: "uncommitted",
    diffHash: "a".repeat(64),
    filePath: "src/example.ts",
    side: "right",
    body: "Preserve the invariant.",
    severity: "major",
    required: true,
    status: "open",
    source: "local",
    author: { kind: "human", id: "device-1" },
    createdAt: 1_100,
    updatedAt: 1_100,
  } as const;
  const legacy = { ...base, findingId: "rf_legacy123456", line: 12 } satisfies ReviewFinding;
  const anchored = { ...base, findingId: "rf_anchored1234", line: 13, anchorText: "  const x = 1;" } satisfies ReviewFinding;
  // A blank line is anchorable content, and `""` must survive as itself: reading it back as absent
  // would silently downgrade such a finding to the pre-#1286 hash fallback.
  const blank = { ...base, findingId: "rf_blankline123", line: 14, anchorText: "" } satisfies ReviewFinding;
  for (const finding of [legacy, anchored, blank]) db.createReviewFinding(finding);
  // Listed by status group, then creation time, then id — all three are open and share a timestamp.
  assert.deepEqual(db.listReviewFindings("sess-1"), [anchored, blank, legacy]);
  const readBack = db.listReviewFindings("sess-1");
  assert.equal("anchorText" in readBack[2]!, false, "an unrecorded anchor stays absent, not empty");
});

test("GitHub review reconciliation is idempotent, remote-owned, and dismisses only after a complete sync", () => {
  const db = withRunner();
  db.createSession(newSession());
  const thread = {
    threadId: "PRRT_1",
    commentId: 101,
    url: "https://github.com/acme/repo/pull/7#discussion_r101",
    path: "src/retry.ts",
    side: "right",
    line: 12,
    body: "Preserve the retry invariant.",
    author: "octocat",
    createdAt: 1_000,
    updatedAt: 1_100,
    commitId: "b".repeat(40),
    subjectType: "line",
    resolved: false,
    outdated: false,
  } as const;
  const sync = {
    repository: "acme/repo",
    pullRequestNumber: 7,
    pullRequestUrl: "https://github.com/acme/repo/pull/7",
    pullRequestHeadOid: "a".repeat(40),
    pullRequestBaseOid: "e".repeat(40),
    localHeadOid: "a".repeat(40),
    diffHash: "d".repeat(64),
    threads: [thread],
    synchronizedAt: 1_200,
  } satisfies GitHubReviewSyncInfo;

  assert.deepEqual(db.reconcileGitHubReviewFindings("sess-1", sync), {
    imported: 1, updated: 0, resolved: 0, reopened: 0, dismissedMissing: 0,
  });
  let findings = db.listReviewFindings("sess-1");
  assert.equal(findings.length, 1);
  assert.equal(findings[0]?.diffHash, sync.diffHash, "exact PR head uses the visible all-branch identity");
  assert.equal(findings[0]?.required, true);
  assert.equal(findings[0]?.status, "open");
  assert.deepEqual(findings[0]?.remote, {
    provider: "github", repository: "acme/repo", pullRequestNumber: 7, threadId: "PRRT_1",
    commentId: 101, url: thread.url, commitId: thread.commitId, outdated: false, subjectType: "line", synchronizedAt: 1_200,
  });

  assert.deepEqual(db.reconcileGitHubReviewFindings("sess-1", { ...sync, synchronizedAt: 1_300 }), {
    imported: 0, updated: 0, resolved: 0, reopened: 0, dismissedMissing: 0,
  }, "a repeated authoritative snapshot does not create or revise the finding");

  const resolved = {
    ...sync,
    localHeadOid: "c".repeat(40),
    synchronizedAt: 1_500,
    threads: [{ ...thread, body: "Updated remotely.", updatedAt: 1_400, resolved: true, outdated: true }],
  } satisfies GitHubReviewSyncInfo;
  assert.deepEqual(db.reconcileGitHubReviewFindings("sess-1", resolved), {
    imported: 0, updated: 1, resolved: 1, reopened: 0, dismissedMissing: 0,
  });
  findings = db.listReviewFindings("sess-1");
  assert.equal(findings[0]?.status, "resolved");
  assert.equal(findings[0]?.body, "Updated remotely.");
  assert.equal(findings[0]?.remote?.outdated, true);
  assert.equal(
    findings[0]?.diffHash,
    createHash("sha256").update(`github:${sync.repository}:${sync.pullRequestNumber}:${thread.threadId}:${thread.commitId}`).digest("hex"),
    "outdated GitHub findings retain their pre-v106 snapshot identity",
  );

  assert.deepEqual(db.reconcileGitHubReviewFindings("sess-1", { ...resolved, threads: [], synchronizedAt: 1_600 }), {
    imported: 0, updated: 0, resolved: 0, reopened: 0, dismissedMissing: 1,
  });
  assert.equal(db.listReviewFindings("sess-1")[0]?.status, "dismissed");
});

test("GitLab review reconciliation isolates projects, preserves provenance, and reopens remotely", () => {
  const db = withRunner();
  db.createSession(newSession());
  const sync = {
    provider: "gitlab",
    host: "gitlab.example.test",
    project: "team/sub/repo",
    changeRequestNumber: 19,
    changeRequestUrl: "https://gitlab.example.test/team/sub/repo/-/merge_requests/19",
    changeRequestHeadOid: "a".repeat(40),
    changeRequestBaseOid: "b".repeat(40),
    localHeadOid: "a".repeat(40),
    diffHash: "d".repeat(64),
    synchronizedAt: 2_000,
    threads: [{
      threadId: "discussion-1", commentId: 101,
      url: "https://gitlab.example.test/team/sub/repo/-/merge_requests/19#note_101",
      path: "src/a.ts", side: "right", line: 4, body: "Remote issue", author: "reviewer",
      createdAt: 1_000, updatedAt: 1_100, commitId: "a".repeat(40), subjectType: "line", resolved: false, outdated: false,
    }],
  } satisfies ForgeReviewSyncInfo;
  assert.deepEqual(db.reconcileForgeReviewFindings("sess-1", sync), {
    imported: 1, updated: 0, resolved: 0, reopened: 0, dismissedMissing: 0,
  });
  let finding = db.listReviewFindings("sess-1")[0]!;
  assert.equal(finding.source, "gitlab");
  assert.equal(finding.diffHash, sync.diffHash);
  assert.deepEqual(finding.remote, {
    provider: "gitlab", repository: sync.project, pullRequestNumber: 19, threadId: "discussion-1",
    commentId: 101, url: sync.threads[0].url, commitId: "a".repeat(40), outdated: false,
    subjectType: "line", synchronizedAt: 2_000,
  });
  assert.deepEqual(db.reconcileForgeReviewFindings("sess-1", {
    ...sync, synchronizedAt: 2_200, threads: [{ ...sync.threads[0], resolved: true, updatedAt: 2_100 }],
  }), { imported: 0, updated: 1, resolved: 1, reopened: 0, dismissedMissing: 0 });
  assert.deepEqual(db.reconcileForgeReviewFindings("sess-1", {
    ...sync, synchronizedAt: 2_400, threads: [{ ...sync.threads[0], resolved: false, outdated: true, updatedAt: 2_300 }],
  }), { imported: 0, updated: 1, resolved: 0, reopened: 1, dismissedMissing: 0 });
  finding = db.listReviewFindings("sess-1")[0]!;
  assert.equal(finding.status, "open");
  assert.notEqual(finding.diffHash, sync.diffHash, "outdated positions remain remote-only");
});

test("GitLab review findings survive a control-plane reconnect", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-gitlab-review-"));
  const path = join(root, "control-plane.db");
  try {
    const initial = ControlPlaneDb.open(path);
    initial.registerRunner(meta(), 500);
    initial.createSession(newSession());
    initial.reconcileForgeReviewFindings("sess-1", {
      provider: "gitlab", host: "gitlab.com", project: "team/repo", changeRequestNumber: 7,
      changeRequestUrl: "https://gitlab.com/team/repo/-/merge_requests/7",
      changeRequestHeadOid: "a".repeat(40), changeRequestBaseOid: "b".repeat(40),
      localHeadOid: "a".repeat(40), diffHash: "d".repeat(64), synchronizedAt: 2_000,
      threads: [{
        threadId: "discussion-7", commentId: 107,
        url: "https://gitlab.com/team/repo/-/merge_requests/7#note_107",
        path: "__remote__/gitlab-discussion-107", side: "left", line: 1,
        body: "General review", author: "reviewer", createdAt: 1_000, updatedAt: 1_100,
        commitId: "a".repeat(40), subjectType: "remote", resolved: false, outdated: true,
      }],
    });
    initial.close();

    const reconnected = ControlPlaneDb.open(path);
    const [finding] = reconnected.listReviewFindings("sess-1");
    assert.equal(finding?.source, "gitlab");
    assert.equal(finding?.remote?.provider, "gitlab");
    assert.equal(finding?.remote?.subjectType, "remote");
    assert.equal(reconnected.reviewFindingSummary("sess-1").completion, "blocked");
    reconnected.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("review finding v106 migration preserves legacy GitHub provenance and indexes", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-review-v106-migration-"));
  const path = join(root, "control-plane.db");
  try {
    const initial = ControlPlaneDb.open(path);
    initial.registerRunner(meta(), 500);
    initial.createSession(newSession());
    const sync = {
      repository: "acme/repo", pullRequestNumber: 7,
      pullRequestUrl: "https://github.com/acme/repo/pull/7",
      pullRequestHeadOid: "a".repeat(40), pullRequestBaseOid: "b".repeat(40),
      localHeadOid: "c".repeat(40), diffHash: "d".repeat(64), synchronizedAt: 2_000,
      threads: [{
        threadId: "PRRT_legacy", commentId: 101,
        url: "https://github.com/acme/repo/pull/7#discussion_r101",
        path: "src/legacy.ts", side: "left", line: 9, body: "Legacy review", author: "octocat",
        createdAt: 1_000, updatedAt: 1_100, commitId: "e".repeat(40),
        subjectType: "line", resolved: false, outdated: true,
      }],
    } satisfies GitHubReviewSyncInfo;
    initial.reconcileGitHubReviewFindings("sess-1", sync);
    const before = initial.listReviewFindings("sess-1")[0]!;
    initial.close();

    const legacy = new DatabaseSync(path);
    legacy.exec(`
      PRAGMA foreign_keys = OFF;
      BEGIN;
      CREATE TABLE review_findings_v105 (
        finding_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, scope TEXT NOT NULL,
        diff_hash TEXT NOT NULL, file_path TEXT NOT NULL, side TEXT NOT NULL, line INTEGER NOT NULL,
        body TEXT NOT NULL, severity TEXT NOT NULL, required INTEGER NOT NULL, status TEXT NOT NULL,
        source TEXT NOT NULL, author_kind TEXT NOT NULL, author_id TEXT, created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL, sent_at INTEGER, resolved_at INTEGER, resolved_by_kind TEXT,
        resolved_by_id TEXT, remote_provider TEXT, remote_repository TEXT, remote_pr_number INTEGER,
        remote_thread_id TEXT, remote_comment_id INTEGER, remote_url TEXT, remote_commit_id TEXT,
        remote_outdated INTEGER, remote_subject_type TEXT, remote_synchronized_at INTEGER,
        FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE,
        CHECK (scope IN ('uncommitted','all_branch','last_turn')),
        CHECK (side IN ('left','right')), CHECK (line > 0),
        CHECK (severity IN ('blocker','major','minor','nit')), CHECK (required IN (0,1)),
        CHECK (status IN ('open','sent','resolved','dismissed')),
        CHECK (source IN ('local','github'))
      );
      INSERT INTO review_findings_v105 SELECT
        finding_id, session_id, scope, diff_hash, file_path, side, line, body, severity, required,
        status, source, author_kind, author_id, created_at, updated_at, sent_at, resolved_at,
        resolved_by_kind, resolved_by_id, remote_provider, remote_repository, remote_pr_number,
        remote_thread_id, remote_comment_id, remote_url, remote_commit_id, remote_outdated,
        remote_subject_type, remote_synchronized_at
      FROM review_findings;
      DROP TABLE review_findings;
      ALTER TABLE review_findings_v105 RENAME TO review_findings;
      CREATE INDEX idx_review_findings_session ON review_findings(session_id, status, created_at, finding_id);
      COMMIT;
      PRAGMA foreign_keys = ON;
    `);
    legacy.close();

    const upgraded = ControlPlaneDb.open(path);
    assert.deepEqual(upgraded.listReviewFindings("sess-1")[0], before);
    upgraded.close();
    const verified = new DatabaseSync(path);
    const tableSql = verified.prepare(
      "SELECT sql FROM sqlite_master WHERE type='table' AND name='review_findings'",
    ).get() as { sql: string };
    assert.match(tableSql.sql, /'gitlab'/);
    const indexes = verified.prepare("PRAGMA index_list(review_findings)").all() as Array<{ name: string }>;
    assert.equal(indexes.some((index) => index.name === "idx_review_findings_session"), true);
    // The legacy table above predates the anchored-line column (#1286); the upgrade has to re-add
    // it, or findings written after the upgrade lose what keeps them anchored across a reload.
    const columns = verified.prepare("PRAGMA table_info(review_findings)").all() as Array<{ name: string }>;
    assert.equal(columns.some((column) => column.name === "anchor_text"), true);
    verified.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("review finding v106 migration upgrades a table that predates the remote columns (#1381)", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-review-pre-remote-migration-"));
  const path = join(root, "control-plane.db");
  try {
    const initial = ControlPlaneDb.open(path);
    initial.registerRunner(meta(), 500);
    initial.createSession(newSession());
    const finding = {
      findingId: "rf_preremote0001", sessionId: "sess-1", scope: "uncommitted",
      diffHash: "a".repeat(64), filePath: "src/example.ts", side: "right", line: 12,
      body: "Preserve the invariant.", severity: "major", required: true, status: "open",
      source: "local", author: { kind: "human", id: "device-1" }, createdAt: 1_100, updatedAt: 1_100,
    } satisfies ReviewFinding;
    initial.createReviewFinding(finding);
    initial.close();

    const legacy = new DatabaseSync(path);
    legacy.exec(`
      PRAGMA foreign_keys = OFF;
      BEGIN;
      CREATE TABLE review_findings_pre_remote (
        finding_id TEXT PRIMARY KEY, session_id TEXT NOT NULL, scope TEXT NOT NULL,
        diff_hash TEXT NOT NULL, file_path TEXT NOT NULL, side TEXT NOT NULL, line INTEGER NOT NULL,
        body TEXT NOT NULL, severity TEXT NOT NULL, required INTEGER NOT NULL, status TEXT NOT NULL,
        source TEXT NOT NULL, author_kind TEXT NOT NULL, author_id TEXT, created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL, sent_at INTEGER, resolved_at INTEGER, resolved_by_kind TEXT,
        resolved_by_id TEXT,
        FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE,
        CHECK (scope IN ('uncommitted','all_branch','last_turn')),
        CHECK (side IN ('left','right')), CHECK (line > 0),
        CHECK (severity IN ('blocker','major','minor','nit')), CHECK (required IN (0,1)),
        CHECK (status IN ('open','sent','resolved','dismissed')),
        CHECK (source IN ('local','github'))
      );
      INSERT INTO review_findings_pre_remote SELECT
        finding_id, session_id, scope, diff_hash, file_path, side, line, body, severity, required,
        status, source, author_kind, author_id, created_at, updated_at, sent_at, resolved_at,
        resolved_by_kind, resolved_by_id
      FROM review_findings;
      DROP TABLE review_findings;
      ALTER TABLE review_findings_pre_remote RENAME TO review_findings;
      CREATE INDEX idx_review_findings_session ON review_findings(session_id, status, created_at, finding_id);
      COMMIT;
      PRAGMA foreign_keys = ON;
    `);
    legacy.close();

    const upgraded = ControlPlaneDb.open(path);
    assert.deepEqual(upgraded.listReviewFindings("sess-1"), [finding]);
    upgraded.close();
    const verified = new DatabaseSync(path);
    assert.deepEqual({ ...verified.prepare(
      `SELECT remote_provider, remote_repository, remote_pr_number, remote_thread_id,
        remote_comment_id, remote_url, remote_commit_id, remote_outdated, remote_subject_type,
        remote_synchronized_at, anchor_text
      FROM review_findings WHERE finding_id = ?`,
    ).get(finding.findingId) }, {
      remote_provider: null, remote_repository: null, remote_pr_number: null, remote_thread_id: null,
      remote_comment_id: null, remote_url: null, remote_commit_id: null, remote_outdated: null,
      remote_subject_type: null, remote_synchronized_at: null, anchor_text: null,
    });
    verified.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("automation schedules claim each occurrence once and retain actor-attributed terminal audit", () => {
  const db = withRunner();
  const spec: AutomationSpec = {
    name: "Morning builder",
    cron: "0 9 * * 1-5",
    timezone: "America/Chicago",
    enabled: true,
    misfirePolicy: { kind: "fire_once" },
    runnerPolicy: { kind: "wait" },
    concurrencyPolicy: "skip",
    limits: { maxCostUsd: 2, maxToolCalls: 20 },
    notifications: { pushEvents: ["failed"] },
    action: {
      kind: "create_session",
      request: { runnerId: "runner-1", workspaceId: "ws-1", agentId: "acp-agent", prompt: "Build" },
    },
  };
  const created = db.createAutomation({
    automationId: "auto-1", spec, nextFireAt: 1_000,
    actor: { kind: "human", id: "device-1" }, now: 100,
  });
  assert.equal(created.nextFireAt, 1_000);
  assert.equal(created.revision, 1);
  assert.equal(db.dueAutomations(999).length, 0);
  assert.equal(db.dueAutomations(1_000)[0]?.automationId, "auto-1");

  const claimed = db.claimAutomationExecution({
    executionId: "execution-1", automationId: "auto-1", expectedNextFireAt: 1_000,
    scheduledFor: 1_000, nextFireAt: 2_000, actionKind: "create_session", status: "dispatching",
    actor: { kind: "system", id: "automation:auto-1" }, now: 1_001,
  });
  assert.equal(claimed?.idempotencyKey, "auto-1:1000");
  assert.equal(claimed?.automationRevision, 1);
  assert.equal(claimed?.specSnapshot?.name, "Morning builder");
  assert.equal(db.claimAutomationExecution({
    executionId: "duplicate", automationId: "auto-1", expectedNextFireAt: 1_000,
    scheduledFor: 1_000, nextFireAt: 2_000, actionKind: "create_session", status: "dispatching",
    actor: { kind: "system", id: "automation:auto-1" }, now: 1_002,
  }), null, "the next-fire CAS rejects a duplicate scheduler wake");
  assert.equal(db.settleAutomationExecution({
    executionId: "execution-1", status: "running", runnerId: "runner-1", sessionId: "sess-auto",
    actor: { kind: "system", id: "automation:auto-1" }, now: 1_010,
  })?.status, "running");
  assert.equal(db.settleAutomationExecution({
    executionId: "execution-1", status: "succeeded",
    actor: { kind: "system", id: "automation:auto-1" }, now: 1_100,
  })?.completedAt, 1_100);
  assert.equal(db.settleAutomationExecution({
    executionId: "execution-1", status: "failed", error: "late",
    actor: { kind: "system", id: "late" }, now: 1_200,
  }), null, "terminal execution history is immutable");

  const updated = db.updateAutomation({
    automationId: "auto-1", spec: { ...spec, name: "Renamed builder" }, nextFireAt: 2_000,
    actor: { kind: "human", id: "device-1" }, now: 1_500,
  });
  assert.equal(updated?.revision, 2);

  const second = db.claimAutomationExecution({
    executionId: "execution-2", automationId: "auto-1", expectedNextFireAt: 2_000,
    scheduledFor: 2_000, nextFireAt: 3_000, actionKind: "create_session", status: "dispatching",
    actor: { kind: "system", id: "automation:auto-1" }, now: 2_000,
  });
  assert.equal(second?.automationRevision, 2);
  assert.equal(second?.specSnapshot?.name, "Renamed builder");
  assert.equal(claimed?.specSnapshot?.name, "Morning builder", "later edits cannot rewrite claimed provenance");
  assert.equal(db.failInterruptedAutomationExecutions(2_100), 1);
  assert.match(db.getAutomationExecution("execution-2")?.error ?? "", /delivery uncertain.*not replayed/);
  assert.deepEqual(db.listAutomationExecutions("auto-1").map((entry) => entry.executionId),
    ["execution-2", "execution-1"]);
  assert.ok(db.listAutomationEvents("auto-1").some((event) =>
    event.kind === "execution_status_changed" && event.actor.id === "scheduler-recovery"));

  assert.equal(db.deleteAutomation("auto-1", { kind: "human", id: "device-1" }, 3_000), true);
  assert.equal(db.getAutomation("auto-1"), null);
  assert.equal(db.listAutomationExecutions("auto-1").length, 2, "soft deletion retains execution audit");
  assert.equal(db.listAutomationEvents("auto-1")[0]?.kind, "deleted");
});

test("automation delivery plans stage atomically, gate dependencies, and apply receipts monotonically", () => {
  const db = withRunner();
  const spec: AutomationSpec = {
    name: "Receipted workflow", cron: "* * * * *", timezone: "UTC", enabled: true,
    misfirePolicy: { kind: "fire_once" }, runnerPolicy: { kind: "wait" }, concurrencyPolicy: "wait",
    limits: { maxCostUsd: 1, maxToolCalls: 10 }, notifications: { pushEvents: [] },
    action: { kind: "create_session", request: { runnerId: "runner-1", workspaceId: "repo", agentId: "agent-1" } },
  };
  db.createAutomation({ automationId: "auto-receipt", spec, nextFireAt: 1_000,
    actor: { kind: "human", id: "device" }, now: 100 });
  db.claimAutomationExecution({
    executionId: "exec-receipt", automationId: "auto-receipt", expectedNextFireAt: 1_000,
    scheduledFor: 1_000, nextFireAt: 2_000, actionKind: "create_session", status: "dispatching",
    deliveryMode: "receipted_v53", actor: { kind: "system", id: "scheduler" }, now: 1_000,
  });
  const firstPayload = JSON.stringify({ type: "start_session", spec: { sessionId: "worker" } });
  const secondPayload = JSON.stringify({ type: "start_session", spec: { sessionId: "orchestrator" } });
  const staged = db.stageAutomationDeliveryPlan({
    executionId: "exec-receipt", runnerId: "runner-1",
    planJson: JSON.stringify({ kind: "create_session", runId: "run-1" }), now: 1_001,
    commands: [
      { commandId: "cmd-worker", ordinal: 0, runnerId: "runner-1", sessionId: "worker",
        kind: "start_session", payloadJson: firstPayload, payloadSha256: "a".repeat(64), expiresAt: 90_000,
        deliveryDeadlineAt: 2_000 },
      { commandId: "cmd-orchestrator", ordinal: 1, runnerId: "runner-1", sessionId: "orchestrator",
        kind: "start_session", payloadJson: secondPayload, payloadSha256: "b".repeat(64), expiresAt: 90_000,
        deliveryDeadlineAt: 2_000,
        dependencyCommandId: "cmd-worker" },
    ],
  });
  assert.deepEqual(staged.map((command) => [command.commandId, command.state]), [
    ["cmd-worker", "staged"], ["cmd-orchestrator", "staged"],
  ]);
  assert.deepEqual(staged.map((command) => command.deliveryDeadlineAt), [2_000, 2_000]);
  assert.equal(db.hasActiveAutomationCommandForSession("worker"), true);
  assert.equal(db.hasActiveAutomationCommandForSession("orchestrator"), true);
  assert.equal(db.hasActiveAutomationCommandForSession("unowned"), false);
  assert.equal(db.getAutomationExecution("exec-receipt")?.deliveryMode, "receipted_v53");
  assert.equal(db.failInterruptedAutomationExecutions(1_002), 0, "receipted plans survive CP restart recovery");

  db.activateAutomationCommands("exec-receipt", 1_010);
  assert.deepEqual(db.dueAutomationCommands(1_010).map((command) => command.commandId), ["cmd-worker"]);
  assert.equal(db.dueAutomationCommands(2_000).length, 0, "the due query excludes a command at its deadline");
  assert.equal(db.markAutomationCommandSent("cmd-worker", "req-worker-1", 1_011, 1_100)?.attemptCount, 1);
  assert.equal(db.dueAutomationCommands(1_050).length, 0);
  const accepted = db.recordAutomationCommandReceipt({
    commandId: "cmd-worker", runnerId: "runner-1", state: "accepted", revision: 1, now: 1_020,
  });
  assert.equal(accepted?.executionId, "exec-receipt");
  assert.equal(accepted?.advanced, true);
  assert.equal(accepted?.command.acceptedAt, 1_020);
  assert.deepEqual(db.dueAutomationCommands(40_000).map((command) => command.commandId), ["cmd-worker"],
    "an acknowledged command remains due for runner-journal recovery after the delivery bound");
  db.recordAutomationCommandReceipt({
    commandId: "cmd-worker", runnerId: "runner-1", state: "started", revision: 2, userEventSeq: 7, now: 1_030,
  });
  db.recordAutomationCommandReceipt({
    commandId: "cmd-worker", runnerId: "runner-1", state: "completed", revision: 3, duplicate: false, now: 1_040,
  });
  assert.equal(db.hasActiveAutomationCommandForSession("worker"), false);
  assert.equal(db.getAutomationCommand("cmd-worker")?.payloadJson, "null", "terminal outbox rows redact launch content");
  assert.deepEqual(db.dueAutomationCommands(1_040).map((command) => command.commandId), ["cmd-orchestrator"]);
  const stale = db.recordAutomationCommandReceipt({
    commandId: "cmd-worker", runnerId: "runner-1", state: "accepted", revision: 1, now: 1_050,
  });
  assert.equal(stale?.command.state, "completed", "a delayed receipt cannot regress terminal state");
  assert.equal(stale?.advanced, false, "a delayed receipt is recognized without triggering reconciliation");
  assert.equal(db.recordAutomationCommandReceipt({
    commandId: "cmd-worker", runnerId: "runner-2", state: "completed", revision: 4, now: 1_060,
  }), null, "a receipt from the wrong runner cannot mutate the outbox");
  db.markAutomationCommandSent("cmd-orchestrator", "req-orchestrator-1", 1_061, 1_100);
  assert.deepEqual(db.dueAutomationCommands(40_000).map((command) => command.commandId), ["cmd-orchestrator"],
    "an unacknowledged workflow sibling remains recoverable once another member reached the runner");
  const validationFailure = db.recordAutomationCommandReceipt({
    commandId: "cmd-orchestrator", runnerId: "runner-1", state: "rejected", revision: 0,
    code: "INVALID_COMMAND", error: "runner rejected the envelope before journaling", now: 1_062,
  });
  assert.equal(validationFailure?.command.state, "rejected",
    "a pre-journal revision-zero rejection must not be mistaken for a stale receipt");
  assert.deepEqual(db.getAutomationExecution("exec-receipt")?.commands?.map((command) => command.commandId),
    ["cmd-worker", "cmd-orchestrator"]);
  const publicCommand = db.getAutomationExecution("exec-receipt")?.commands?.[1] as unknown as Record<string, unknown>;
  assert.equal("payloadJson" in publicCommand, false, "public execution views must not expose the durable payload");
  assert.equal("payloadSha256" in publicCommand, false, "public execution views must not expose the payload digest");
  assert.equal("nextAttemptAt" in publicCommand, false, "public execution views must not expose retry metadata");
});

test("prerelease automation tables migrate provenance and nullable delivery deadlines additively", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-automation-migration-"));
  const path = join(root, "control-plane.db");
  try {
    const raw = new DatabaseSync(path);
    raw.exec(`
      CREATE TABLE automations (
        automation_id TEXT PRIMARY KEY, name TEXT NOT NULL, cron_expression TEXT NOT NULL,
        timezone TEXT NOT NULL, enabled INTEGER NOT NULL, next_fire_at INTEGER, last_fired_at INTEGER,
        misfire_policy TEXT NOT NULL, runner_policy TEXT NOT NULL, concurrency_policy TEXT NOT NULL,
        limits_json TEXT NOT NULL, notifications_json TEXT NOT NULL, action_json TEXT NOT NULL,
        created_by_kind TEXT NOT NULL, created_by_id TEXT, created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL, deleted_at INTEGER
      );
      CREATE TABLE automation_executions (
        execution_id TEXT PRIMARY KEY, automation_id TEXT NOT NULL, idempotency_key TEXT NOT NULL UNIQUE,
        scheduled_for INTEGER NOT NULL, action_kind TEXT NOT NULL, status TEXT NOT NULL,
        actor_kind TEXT NOT NULL, actor_id TEXT, runner_id TEXT, session_id TEXT, run_id TEXT,
        workflow_instance_id TEXT, error TEXT, created_at INTEGER NOT NULL, started_at INTEGER,
        completed_at INTEGER, UNIQUE (automation_id, scheduled_for)
      );
      CREATE TABLE automation_triggers (
        trigger_id TEXT PRIMARY KEY, automation_id TEXT NOT NULL, kind TEXT NOT NULL,
        name TEXT NOT NULL, secret_key TEXT NOT NULL, generation INTEGER NOT NULL DEFAULT 1,
        created_by_kind TEXT NOT NULL, created_by_id TEXT, created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL, deleted_at INTEGER
      );
      CREATE TABLE automation_trigger_invocations (
        invocation_id TEXT PRIMARY KEY, trigger_id TEXT NOT NULL, automation_id TEXT NOT NULL,
        event_id TEXT NOT NULL, body_sha256 TEXT NOT NULL, sender_hash TEXT,
        automation_revision INTEGER NOT NULL, spec_json TEXT NOT NULL, state TEXT NOT NULL,
        execution_id TEXT, received_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        UNIQUE (trigger_id, event_id)
      );
      CREATE TABLE automation_commands (
        command_id TEXT PRIMARY KEY, execution_id TEXT NOT NULL, ordinal INTEGER NOT NULL,
        runner_id TEXT NOT NULL, session_id TEXT NOT NULL, kind TEXT NOT NULL,
        payload_json TEXT NOT NULL, payload_sha256 TEXT NOT NULL, expires_at INTEGER,
        dependency_command_id TEXT, state TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0,
        attempt_count INTEGER NOT NULL DEFAULT 0, next_attempt_at INTEGER, last_error TEXT,
        error_code TEXT, duplicate INTEGER, user_event_seq INTEGER, created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL, last_sent_at INTEGER, accepted_at INTEGER,
        started_at INTEGER, completed_at INTEGER
      );
    `);
    raw.prepare(`INSERT INTO automations VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      "legacy-auto", "Legacy", "* * * * *", "UTC", 1, 1_000, null,
      JSON.stringify({ kind: "fire_once" }), JSON.stringify({ kind: "wait" }), "wait",
      JSON.stringify({ maxCostUsd: 1, maxToolCalls: 1 }), JSON.stringify({ pushEvents: [] }),
      JSON.stringify({ kind: "create_session", request: { runnerId: "r", workspaceId: "w", agentId: "a" } }),
      "human", "local", 1, 1, null,
    );
    raw.prepare(`INSERT INTO automation_executions VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      "legacy-execution", "legacy-auto", "legacy-auto:1000", 1_000, "create_session", "dispatching",
      "system", "legacy", "legacy-runner", "legacy-session", null, null, null, 1_000, null, null,
    );
    raw.prepare(
      `INSERT INTO automation_commands
       (command_id,execution_id,ordinal,runner_id,session_id,kind,payload_json,payload_sha256,
        expires_at,dependency_command_id,state,revision,attempt_count,next_attempt_at,last_error,
        error_code,duplicate,user_event_seq,created_at,updated_at,last_sent_at,accepted_at,started_at,completed_at)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ).run(
      "legacy-command", "legacy-execution", 0, "legacy-runner", "legacy-session", "start_session",
      "{}", "a".repeat(64), null, null, "pending", 0, 0, 1, null, null, null, null, 1, 1, null, null, null, null,
    );
    raw.prepare(`INSERT INTO automation_triggers VALUES (?,?,?,?,?,?,?,?,?,?,?)`).run(
      "legacy-trigger", "legacy-auto", "webhook", "Legacy hook", "legacy-secret", 1,
      "human", "local", 1, 1, null,
    );
    const insertInvocation = raw.prepare(
      `INSERT INTO automation_trigger_invocations VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
    );
    insertInvocation.run(
      "legacy-invocation-1", "legacy-trigger", "legacy-auto", "delivery-1", "a".repeat(64), null,
      1, "{}", "rejected", null, 10, 10,
    );
    insertInvocation.run(
      "legacy-invocation-2", "legacy-trigger", "legacy-auto", "delivery-2", "b".repeat(64), null,
      1, "{}", "rejected", null, 20, 20,
    );
    raw.close();

    const db = ControlPlaneDb.open(path);
    assert.equal(db.getAutomation("legacy-auto")?.revision, 1);
    const execution = db.getAutomationExecution("legacy-execution");
    assert.equal(execution?.automationRevision, 1);
    assert.equal(execution?.specSnapshot, undefined, "legacy history stays readable without invented provenance");
    assert.equal(db.getAutomationCommand("legacy-command")?.deliveryDeadlineAt, undefined,
      "a pre-migration command remains explicitly unbounded");
    assert.deepEqual(db.dueAutomationCommands(10).map((command) => command.commandId), ["legacy-command"],
      "a null migrated deadline remains deliverable");
    const trigger = db.listAutomationTriggers("legacy-auto")[0]!;
    assert.equal(trigger.invocationCount, 2);
    assert.equal(trigger.lastInvokedAt, 20);
    db.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("upgrading keeps stored automation delivery modes and records never sent for new skips only (#3595)", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-automation-skip-reason-"));
  const path = join(root, "control-plane.db");
  const spec: AutomationSpec = {
    name: "Nightly", cron: "* * * * *", timezone: "UTC", enabled: true,
    misfirePolicy: { kind: "skip" }, runnerPolicy: { kind: "wait" }, concurrencyPolicy: "skip",
    limits: { maxCostUsd: 1, maxToolCalls: 10 }, notifications: { pushEvents: [] },
    action: { kind: "create_session", request: { runnerId: "runner-1", workspaceId: "repo", agentId: "agent-1" } },
  };
  const columns = (raw: DatabaseSync) => raw.prepare("PRAGMA table_info(automation_executions)").all()
    .map((column) => String(column.name));
  const executions = (db: ControlPlaneDb) => db.listAutomationExecutions("auto-1")
    .map(({ executionId, status, deliveryMode, skipReason, error }) => ({ executionId, status, deliveryMode, skipReason, error }));
  const stored = [
    { executionId: "old-signed-skip", status: "skipped", deliveryMode: "receipted_v53", skipReason: undefined,
      error: "execution 'old-sent' is still active" },
    { executionId: "old-expired", status: "expired", deliveryMode: "legacy_at_most_once", skipReason: undefined,
      error: "The machine is offline" },
    { executionId: "old-skipped", status: "skipped", deliveryMode: "legacy_at_most_once", skipReason: undefined,
      error: "misfire policy skipped 3 overdue occurrence(s)" },
    { executionId: "old-sent", status: "succeeded", deliveryMode: "legacy_at_most_once", skipReason: undefined, error: undefined },
  ];
  try {
    const seeded = ControlPlaneDb.open(path);
    seeded.createAutomation({ automationId: "auto-1", spec, nextFireAt: 5_000, actor: { kind: "human", id: "owner" }, now: 100 });
    seeded.close();
    // The table as the previous release left it, with the rows it wrote.
    const raw = new DatabaseSync(path);
    if (columns(raw).includes("skip_reason")) raw.exec("ALTER TABLE automation_executions DROP COLUMN skip_reason");
    const insert = raw.prepare(`INSERT INTO automation_executions
      (execution_id, automation_id, idempotency_key, scheduled_for, automation_revision, spec_json, delivery_mode,
       action_kind, status, actor_kind, actor_id, error, created_at, completed_at)
      VALUES (?,'auto-1',?,?,1,NULL,?,'create_session',?,'system','automation:auto-1',?,?,?)`);
    stored.forEach((row, index) => {
      const at = 4_000 - index * 1_000;
      insert.run(row.executionId, `auto-1:${at}`, at, row.deliveryMode, row.status, row.error ?? null, at, at);
    });
    raw.close();

    for (const attempt of ["the upgrade", "a later restart"]) {
      const db = ControlPlaneDb.open(path);
      assert.equal(columns(db.raw()).includes("skip_reason"), true, attempt);
      assert.deepEqual(executions(db), stored, `${attempt} leaves stored rows as they were`);
      db.close();
    }

    const db = ControlPlaneDb.open(path);
    assert.ok(db.claimAutomationExecution({
      executionId: "new-skipped", automationId: "auto-1", expectedNextFireAt: 5_000, scheduledFor: 5_000, nextFireAt: 6_000,
      actionKind: "create_session", status: "skipped", skipReason: "misfire", error: "reworded",
      actor: { kind: "system", id: "automation:auto-1" }, now: 5_000,
    }));
    assert.deepEqual(executions(db), [
      { executionId: "new-skipped", status: "skipped", deliveryMode: "never_sent", skipReason: "misfire", error: "reworded" },
      ...stored,
    ]);
    assert.equal(db.failInterruptedAutomationExecutions(6_000), 0, "restart recovery ignores a run that was never sent");
    db.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/* ----------------------------- Deletion -------------------------------- */

test("deleteSession removes its events (no orphans)", () => {
  const db = withRunner();
  db.createSession(newSession({ id: "sess-1" }));
  db.appendEvent("sess-1", { kind: "agent_message", text: "x" }, 100);
  db.appendEvent("sess-1", { kind: "agent_message", text: "y" }, 200);

  assert.equal(db.listEvents("sess-1").length, 2);

  db.deleteSession("sess-1");

  assert.equal(db.getSession("sess-1"), null);
  // events cascade-deleted (FK) — no orphans
  assert.equal(db.listEvents("sess-1").length, 0);
});

test("governance audit is query-bounded, retention-bounded, and survives session deletion", () => {
  const db = withRunner();
  db.createSession(newSession());
  const first = db.appendGovernanceAudit({
    requestId: "perm-1",
    approvalKind: "permission",
    stage: "request",
    outcome: "pending",
    actor: { kind: "agent", id: "acp-agent" },
    scope: { sessionId: "sess-1", runnerId: "runner-1", workspaceId: "ws-1", toolName: "shell" },
    contentDigest: "a".repeat(64),
    timestamp: 1001,
  });
  const second = db.appendGovernanceAudit({
    requestId: "perm-1",
    approvalKind: "permission",
    stage: "resolution",
    outcome: "allowed",
    actor: { kind: "human", id: "device-1" },
    scope: { sessionId: "sess-1", runnerId: "runner-1", workspaceId: "ws-1", toolName: "shell" },
    optionId: "allow-once",
    governancePolicyId: "policy-shell",
    timestamp: 1002,
  });

  assert.notEqual(first.auditId, second.auditId);
  assert.deepEqual(db.listGovernanceAudit("sess-1", 1), [second]);
  assert.deepEqual(db.listGovernanceAudit("sess-1", 2), [first, second]);
  assert.deepEqual(db.governanceRequestProvenance("sess-1", "perm-1"), {
    source: "audit",
    requestedAt: 1001,
    actor: { kind: "agent", id: "acp-agent" },
    scope: { sessionId: "sess-1", runnerId: "runner-1", workspaceId: "ws-1", toolName: "shell" },
    auditId: first.auditId,
    contentDigest: "a".repeat(64),
  });
  assert.equal(db.governanceRequestProvenance("sess-1", "missing"), null);
  assert.deepEqual(db.listGovernanceAudit("sess-1", Number.NaN), [first, second]);

  db.deleteSession("sess-1");
  assert.equal(db.getSession("sess-1"), null);
  assert.deepEqual(db.listGovernanceAudit("sess-1", 2), [first, second], "audit has no cascading session FK");
  const plan = db.raw().prepare(
    `EXPLAIN QUERY PLAN SELECT row_id FROM governance_audit
     WHERE created_at<? ORDER BY created_at, row_id LIMIT ?`,
  ).all(2_000, 1) as unknown as Array<{ detail: string }>;
  assert.ok(plan.some((row) => /idx_governance_audit_created/.test(row.detail)));
  const maintenanceNow = GOVERNANCE_AUDIT_RETENTION_MS + 2_000;
  const retentionCutoff = maintenanceNow - GOVERNANCE_AUDIT_RETENTION_MS;
  assert.equal(retentionCutoff, 2_000, "maintenance uses the shared exact 90-day horizon");
  assert.equal(db.pruneGovernanceAudit(retentionCutoff, 1), 1, "each maintenance pass is bounded");
  assert.deepEqual(db.listGovernanceAudit("sess-1", 2), [second]);
  assert.equal(db.pruneGovernanceAudit(retentionCutoff, 1), 1);
  assert.deepEqual(db.listGovernanceAudit("sess-1", 2), []);
});

test("governance audit cursor pages tied timestamps without crossing sessions", () => {
  const db = withRunner();
  db.createSession(newSession());
  db.createSession(newSession({ id: "sess-2" }));
  const append = (sessionId: string, requestId: string, timestamp: number) => db.appendGovernanceAudit({
    requestId,
    approvalKind: "policy_hook",
    stage: "resolution",
    outcome: "denied",
    actor: { kind: "human", id: "device-1" },
    scope: { sessionId, runnerId: "runner-1", workspaceId: "ws-1" },
    timestamp,
  });
  const first = append("sess-1", "first", 1_000);
  const second = append("sess-1", "second", 1_000);
  const third = append("sess-1", "third", 1_000);
  const foreign = append("sess-2", "foreign", 1_000);

  assert.deepEqual(db.governanceAuditPage("sess-1", 2), {
    entries: [second, third],
    nextBefore: second.auditId,
    hasMore: true,
  });
  assert.deepEqual(db.governanceAuditPage("sess-1", 2, second.auditId), {
    entries: [first],
    hasMore: false,
  });
  assert.equal(db.governanceAuditPage("sess-1", 2, foreign.auditId), null);
  assert.deepEqual(db.listGovernanceAudit("sess-1", 2), [second, third], "legacy newest-N callers are unchanged");
  assert.equal(db.policyHookDecisionAudit("sess-1", "second")?.auditId, second.auditId);
  assert.equal(db.policyHookDecisionAudit("sess-1", "foreign"), null, "decision lookup is session-scoped");
});

test("governance policies persist ordered selectors/conditions and support update/delete", () => {
  const db = withRunner();
  const first = db.upsertGovernancePolicy({
    policyId: "workspace-shell",
    name: "Workspace shell",
    effect: "ask",
    priority: 10,
    enabled: true,
    askTimeout: 30,
    scope: { organizationId: "local", runnerId: "runner-1", workspaceId: "ws-1", toolName: "Bash", path: "/repo/*", network: "*.example.com", branch: "feature/*" },
    conditions: { statuses: ["running"], minCostUsd: 1, minToolCalls: 2, escalated: true },
  }, 1000);
  assert.equal(first.createdAt, 1000);
  assert.equal(first.updatedAt, 1000);
  assert.equal(first.askTimeout, 30);
  const updated = db.upsertGovernancePolicy({ ...first, effect: "deny", priority: 20, askTimeout: undefined }, 2000);
  assert.equal(updated.effect, "deny");
  assert.equal(updated.createdAt, 1000);
  assert.equal(updated.updatedAt, 2000);
  assert.deepEqual(db.listGovernancePolicies(), [updated]);
  assert.equal(db.deleteGovernancePolicy("workspace-shell"), true);
  assert.equal(db.deleteGovernancePolicy("workspace-shell"), false);
});

test("upgrading populated Pods, workflow runs and comparison runs preserves sessions, artifacts and automations", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-workflow-removal-"));
  const path = join(root, "cp.db");
  const imageBytes = Buffer.from("/9j/2Q==", "base64");
  const prompt: SessionEventPayload = {
    kind: "user_message", text: "Compare this image",
    images: [{
      artifactId: "comparison-image", mimeType: "image/jpeg", sizeBytes: imageBytes.length,
      sha256: createHash("sha256").update(imageBytes).digest("hex"),
    }],
  };
  const spec: AutomationSpec = {
    name: "Nightly", cron: "0 2 * * *", timezone: "UTC", enabled: true,
    misfirePolicy: { kind: "skip" }, runnerPolicy: { kind: "wait" }, concurrencyPolicy: "wait",
    limits: { maxCostUsd: 5, maxToolCalls: 20 }, notifications: { pushEvents: [] },
    action: { kind: "create_session", request: { runnerId: "runner-1", workspaceId: "ws-1", agentId: "acp-agent" } },
  };
  try {
    const legacy = ControlPlaneDb.open(path);
    try {
      legacy.registerRunner(meta(), 500);
      legacy.createSession(newSession());
      legacy.createSession(newSession({ id: "sess-compare", title: "Comparison Member", useWorktree: true }));
      const comparisonImage = createScreenshotArtifact(legacy, { sessionId: "sess-compare" }, "comparison-image");
      legacy.appendEvent("sess-compare", prompt, 700);
      const unindexedPrompt = legacy.appendEvent("sess-compare", prompt, 701);
      legacy.appendEvent("sess-1", prompt, 702);
      createScreenshotArtifact(legacy, { sessionId: "sess-1" }, "workflow-output");
      createScreenshotArtifact(legacy, { sessionId: "sess-1" }, "session-image");
      const compareBlob = comparisonImage.sha256;
      for (const automationId of ["still-working", "old-workflow"]) {
        legacy.createAutomation({ automationId, spec, nextFireAt: 2000, actor: { kind: "human", id: "owner" }, now: 1000 });
      }
      legacy.createAutomation({ automationId: "build-review", spec: { ...spec, name: "Build and Review the Main Branch", cron: "0 9 * * 1" },
        nextFireAt: 3000, actor: { kind: "human", id: "owner" }, now: 1000 });
      assert.ok(legacy.claimAutomationExecution({
        automationId: "old-workflow", executionId: "running-execution", expectedNextFireAt: 2000, scheduledFor: 2000,
        nextFireAt: 3000, actionKind: "create_session", status: "dispatching", actor: { kind: "system" }, now: 2000,
      }));
      const payloadJson = JSON.stringify({ type: "start_session", spec: { sessionId: "not-launched" } });
      legacy.stageAutomationDeliveryPlan({
        executionId: "running-execution", runnerId: "runner-1", planJson: "{}", now: 2000,
        commands: [{
          commandId: "old-command", ordinal: 0, runnerId: "runner-1", sessionId: "not-launched",
          kind: "start_session", payloadJson, payloadSha256: createHash("sha256").update(payloadJson).digest("hex"),
          deliveryDeadlineAt: 3000,
        }],
      });
      const raw = legacy.raw();
      assert.equal(raw.prepare("PRAGMA foreign_keys").get()?.foreign_keys, 1);
      raw.exec(`
        CREATE TABLE pods (id TEXT PRIMARY KEY);
        CREATE TABLE pod_members (
          pod_id TEXT REFERENCES pods(id) ON DELETE CASCADE,
          session_id TEXT REFERENCES sessions(id) ON DELETE CASCADE
        );
        INSERT INTO pods VALUES ('pod-legacy');
        INSERT INTO pod_members VALUES ('pod-legacy', 'sess-compare');
        CREATE TABLE multi_agent_runs (id TEXT PRIMARY KEY);
        CREATE TABLE multi_agent_run_members (
          run_id TEXT REFERENCES multi_agent_runs(id) ON DELETE CASCADE,
          session_id TEXT NOT NULL, agent_id TEXT, PRIMARY KEY (run_id, session_id)
        );
        INSERT INTO multi_agent_runs VALUES ('run-legacy'), ('run-compare');
        INSERT INTO multi_agent_run_members VALUES
          ('run-legacy', 'sess-1', 'acp-agent'), ('run-compare', 'sess-compare', 'acp-agent');
        ALTER TABLE sessions ADD COLUMN run_id TEXT;
        CREATE INDEX idx_sessions_run ON sessions(run_id) WHERE run_id IS NOT NULL;
        UPDATE sessions SET run_id=CASE id WHEN 'sess-1' THEN 'run-legacy' ELSE 'run-compare' END;
        ALTER TABLE artifacts ADD COLUMN run_id TEXT REFERENCES multi_agent_runs(id) ON DELETE CASCADE;
        CREATE INDEX idx_artifacts_run ON artifacts(run_id, created_at, id);
        UPDATE artifacts SET run_id='run-compare', session_id=NULL WHERE id='comparison-image';
        UPDATE artifacts SET run_id='run-legacy', session_id=NULL WHERE id='workflow-output';
        DELETE FROM control_plane_metadata WHERE key='workflow_engine_retired';
        CREATE TABLE workflow_definitions (workflow_id TEXT, version INTEGER, PRIMARY KEY (workflow_id, version));
        CREATE TABLE workflow_instances (
          instance_id TEXT PRIMARY KEY, workflow_id TEXT, workflow_version INTEGER,
          run_id TEXT REFERENCES multi_agent_runs(id) ON DELETE CASCADE,
          FOREIGN KEY (workflow_id, workflow_version) REFERENCES workflow_definitions(workflow_id, version)
        );
        CREATE TABLE workflow_node_states (
          instance_id TEXT REFERENCES workflow_instances(instance_id) ON DELETE CASCADE,
          node_id TEXT, PRIMARY KEY (instance_id, node_id)
        );
        CREATE TABLE workflow_attempts (
          attempt_id TEXT PRIMARY KEY, instance_id TEXT, node_id TEXT,
          FOREIGN KEY (instance_id, node_id) REFERENCES workflow_node_states(instance_id, node_id) ON DELETE CASCADE
        );
        CREATE TABLE workflow_attempt_artifacts (
          attempt_id TEXT REFERENCES workflow_attempts(attempt_id) ON DELETE CASCADE,
          artifact_id TEXT REFERENCES artifacts(id), PRIMARY KEY (attempt_id, artifact_id)
        );
        CREATE TABLE workflow_events (instance_id TEXT REFERENCES workflow_instances(instance_id) ON DELETE CASCADE);
        CREATE TABLE workflow_event_prunes (instance_id TEXT REFERENCES workflow_instances(instance_id) ON DELETE CASCADE);
        CREATE TABLE workflow_event_retention_policy (retention_days INTEGER);
        CREATE TABLE workflow_event_retention_runs (finished_at INTEGER);
        INSERT INTO workflow_definitions VALUES ('builtin:build-review', 1);
        INSERT INTO workflow_instances VALUES ('instance', 'builtin:build-review', 1, 'run-legacy');
        INSERT INTO workflow_node_states VALUES ('instance', 'build');
        INSERT INTO workflow_attempts VALUES ('attempt', 'instance', 'build');
        INSERT INTO workflow_attempt_artifacts VALUES ('attempt', 'workflow-output');
        INSERT INTO workflow_events VALUES ('instance');
        INSERT INTO workflow_event_prunes VALUES ('instance');
        INSERT INTO workflow_event_retention_policy VALUES (90);
        INSERT INTO workflow_event_retention_runs VALUES (2000);
        UPDATE automations SET action_json='{"kind":"workflow_run","request":{"workflowId":"builtin:build-review"}}'
        WHERE automation_id='old-workflow';
        UPDATE automations SET action_json='{"kind":"workflow_run","request":{"runnerId":"runner-1","workspaceId":"workspace-1","workflowId":"build-review","task":"Build and review main."}}'
        WHERE automation_id='build-review';
        UPDATE artifacts SET run_id='run-legacy' WHERE id='session-image';
        ALTER TABLE automation_executions ADD COLUMN run_id TEXT;
        ALTER TABLE automation_executions ADD COLUMN workflow_instance_id TEXT;
        UPDATE automation_executions SET action_kind='workflow_run', workflow_instance_id='instance'
        WHERE execution_id='running-execution';
      `);
      assert.equal(raw.prepare("DELETE FROM session_event_artifacts WHERE event_id=? AND artifact_id='comparison-image'")
        .run(unindexedPrompt.seq).changes, 1);
      raw.prepare("UPDATE session_events SET payload=json_insert(payload, '$.images[#]', 'invalid legacy image') WHERE id=?")
        .run(unindexedPrompt.seq);
      assert.equal(raw.prepare("SELECT blob_key FROM artifacts WHERE id='comparison-image'").get()?.blob_key, compareBlob);
      assert.deepEqual(raw.prepare("PRAGMA foreign_key_check").all(), []);
    } finally {
      legacy.close();
    }
    const upgrade = () => {
      const db = ControlPlaneDb.open(path);
      try {
        const raw = db.raw();
        assert.equal(raw.prepare("PRAGMA foreign_keys").get()?.foreign_keys, 1);
        assert.deepEqual(raw.prepare("PRAGMA foreign_key_check").all(), []);
        const tables = raw.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name GLOB 'workflow_*' ORDER BY name").all();
        assert.deepEqual(tables.map((table) => table.name), [
          "workflow_decision_action_receipts", "workflow_decisions", "workflow_merge_claims", "workflow_merge_settlement_checks",
        ]);
        assert.equal(raw.prepare("PRAGMA table_info(automation_executions)").all().some((column) => column.name === "workflow_instance_id"), false);
        const retiredTables = raw.prepare(
          "SELECT name FROM sqlite_schema WHERE type='table' AND (name='pods' OR name GLOB 'pod_*' OR name GLOB 'multi_agent_run*')",
        ).all();
        assert.deepEqual(retiredTables, []);
        for (const table of ["sessions", "artifacts", "automation_executions"]) {
          assert.ok(!raw.prepare("SELECT 1 FROM pragma_table_info(?) WHERE name='run_id'").get(table));
        }
        assert.equal(db.getSession("sess-1")?.title, "My session");
        const comparison = db.getSession("sess-compare");
        assert.equal(comparison?.title, "Comparison Member");
        assert.equal(comparison?.useWorktree, true);
        assert.equal(comparison?.role, "normal");
        assert.ok(comparison && !Object.hasOwn(comparison, "runId"));
        assert.deepEqual(db.listEvents("sess-compare")[0]?.payload, prompt);
        assert.equal(db.getArtifact("session-image")?.sessionId, "sess-1");
        assert.equal(db.getArtifact("workflow-output")?.data, "/9j/2Q==");
        assert.equal(db.getArtifact("comparison-image")?.data, "/9j/2Q==");
        assert.equal(db.getArtifact("comparison-image")?.sessionId, undefined);
        assert.ok(db.sessionEventReferencesArtifact("sess-compare", "comparison-image"));
        assert.ok(!db.sessionEventReferencesArtifact("sess-1", "comparison-image"));
        assert.equal(raw.prepare("SELECT COUNT(*) AS count FROM session_event_artifacts WHERE artifact_id='comparison-image'")
          .get()?.count, 2, "the historical prompt is indexed only for a member of the same run");
        const identity = db.localIdentityContext();
        const owner: HumanPrincipal = { kind: "human", actorId: identity.userId, ...identity };
        const outsider: HumanPrincipal = { ...owner, actorId: "outsider", userId: "outsider", organizationId: "other-org" };
        const scope = db.artifactScope("comparison-image");
        assert.ok(scope);
        assert.equal(artifactReadSession(db, owner, scope), "sess-compare");
        assert.equal(artifactReadSession(db, outsider, scope), undefined);
        const exported = buildAuthorizedArtifactExport(db, owner, "comparison-image");
        assert.ok(exported.ok);
        assert.deepEqual(exported.body, imageBytes);
        assert.deepEqual(buildAuthorizedArtifactExport(db, outsider, "comparison-image"), {
          ok: false, status: 404, error: "artifact not found", code: "not_found",
        });
        assert.equal(buildAuthorizedArtifactExport(db, owner, "workflow-output").ok, false);
        const artifactIndexes = raw.prepare(
          "SELECT name FROM sqlite_schema WHERE type='index' AND tbl_name='artifacts' ORDER BY name",
        ).all().map((row) => row.name);
        assert.deepEqual(artifactIndexes, ["idx_artifacts_blob_key", "idx_artifacts_session", "sqlite_autoindex_artifacts_1"]);
        assert.deepEqual(db.getAutomation("still-working")?.action, spec.action);
        assert.equal(db.getAutomation("still-working")?.nextFireAt, 2000);
        for (const automationId of ["old-workflow", "build-review"]) {
          const paused = db.getAutomation(automationId)!;
          assert.equal(paused.enabled, false);
          assert.equal(paused.nextFireAt, undefined);
          assert.equal(paused.revision, 2);
          assert.deepEqual(paused.action, { kind: "retired", reason: "workflow_removed" });
        }
        const execution = db.getAutomationExecution("running-execution")!;
        assert.equal(execution.status, "failed");
        assert.equal(execution.commands?.[0]?.state, "rejected");
      } finally {
        db.close();
      }
    };
    upgrade();
    upgrade();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("artifacts persist immutable content, provenance, metadata, and session indexes", () => {
  const db = withRunner();
  db.createSession(newSession());
  const artifact: Artifact = {
    artifactId: "art-1",
    sessionId: "sess-1",
    kind: "review_report",
    name: "review.md",
    mimeType: "text/markdown",
    encoding: "utf8",
    data: "# Review\nUPVOTE",
    sizeBytes: 15,
    sha256: createHash("sha256").update(Buffer.from("# Review\nUPVOTE", "utf8")).digest("hex"),
    createdBy: { kind: "agent", id: "reviewer" },
    metadata: { round: 1, accepted: true },
    createdAt: 2000,
  };
  db.createArtifact(artifact);
  const stored = db.raw().prepare("SELECT data, blob_key FROM artifacts WHERE id=?").get(artifact.artifactId) as unknown as
    { data: string; blob_key: string };
  assert.deepEqual({ ...stored }, { data: "", blob_key: artifact.sha256 }, "SQLite retains metadata but not artifact bytes");
  assert.deepEqual(db.getArtifact("art-1"), artifact);
  const artifacts = db.listSessionArtifacts("sess-1");
  assert.equal(artifacts.length, 1);
  assert.equal("data" in artifacts[0]!, false, "list endpoints never copy artifact bodies");
  assert.deepEqual(db.listSessionArtifacts("sess-1"), artifacts);
  db.deleteSession("sess-1");
  assert.equal(db.getArtifact("art-1"), null, "the artifact follows explicit session deletion");
});

test("legacy dead artifact rows migrate content-safely into the current artifact schema", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-artifact-migration-"));
  const path = join(root, "cp.db");
  try {
    const raw = new DatabaseSync(path);
    raw.exec("CREATE TABLE artifacts (id TEXT PRIMARY KEY, session_id TEXT NOT NULL, kind TEXT NOT NULL, path TEXT, data TEXT, created_at INTEGER NOT NULL)");
    raw.prepare("INSERT INTO artifacts VALUES (?, ?, ?, ?, ?, ?)").run("legacy-1", "gone-session", "unknown", "logs/old.txt", "legacy data", 1234);
    raw.close();
    const db = ControlPlaneDb.open(path);
    const artifact = db.getArtifact("legacy-1")!;
    assert.deepEqual([artifact.kind, artifact.name, artifact.data, artifact.createdBy], [
      "test_log", "old.txt", "legacy data", { kind: "system", id: "legacy-migration" },
    ]);
    assert.match(artifact.sha256, /^[a-f0-9]{64}$/);
    const migrated = db.raw().prepare("SELECT data, blob_key FROM artifacts WHERE id='legacy-1'").get() as unknown as
      { data: string; blob_key: string };
    assert.deepEqual({ ...migrated }, { data: "", blob_key: artifact.sha256 });
    db.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("startup migrates legacy inline large event bodies once and preserves exact artifact bytes", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-event-payload-migration-"));
  const path = join(root, "cp.db");
  const original = `start-${"large-event-body-".repeat(2_000)}-end`;
  try {
    const initial = ControlPlaneDb.open(path);
    initial.registerRunner(meta(), 500);
    initial.createSession(newSession());
    initial.appendEvent("sess-1", { kind: "command_output", text: original }, 1_000);
    assert.deepEqual(initial.listSessionArtifacts("sess-1"), []);
    initial.close();

    const migrated = ControlPlaneDb.open(path);
    const event = migrated.listEvents("sess-1")[0]!;
    assert.equal(event.payload.kind, "command_output");
    if (event.payload.kind !== "command_output") return;
    assert.notEqual(event.payload.text, original);
    assert.ok(event.payload.textRefs?.length);
    const artifactIds = event.payload.textRefs!.map((ref) => ref.artifactId);
    assert.equal(
      (migrated.raw().prepare("SELECT COUNT(*) AS n FROM session_event_artifacts WHERE event_id=?")
        .get(event.id) as { n: number }).n,
      artifactIds.length,
    );
    assert.equal(
      Buffer.concat(artifactIds.map((artifactId) => migrated.readArtifactBytes(artifactId)!)).toString("utf8"),
      original,
    );
    migrated.close();

    // Simulate a pre-reference-table database that already stored externalized payload refs.
    const legacyRefs = new DatabaseSync(path);
    legacyRefs.exec("DROP TABLE session_event_artifacts; DROP TABLE session_event_artifact_reference_state;");
    legacyRefs.close();

    const reopened = ControlPlaneDb.open(path);
    const again = reopened.listEvents("sess-1")[0]!;
    assert.equal(again.payload.kind, "command_output");
    if (again.payload.kind !== "command_output") return;
    assert.deepEqual(again.payload.textRefs?.map((ref) => ref.artifactId), artifactIds, "migration is idempotent");
    assert.equal(reopened.listSessionArtifacts("sess-1").length, artifactIds.length);
    assert.equal(
      (reopened.raw().prepare("SELECT backfilled FROM session_event_artifact_reference_state WHERE id=1")
        .get() as { backfilled: number }).backfilled,
      1,
    );
    assert.equal(reopened.collectOrphanedEventPayloadArtifacts(), 0, "one-time backfill protects legacy refs");
    reopened.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("startup removes crash-window event payload artifacts that no committed event references", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-event-payload-orphan-"));
  const path = join(root, "cp.db");
  try {
    const initial = ControlPlaneDb.open(path);
    initial.registerRunner(meta(), 500);
    initial.createSession(newSession());
    const data = "orphaned event body";
    initial.createArtifact({
      artifactId: "orphan-event-artifact",
      sessionId: "sess-1",
      kind: "test_log",
      name: "event.txt",
      mimeType: "text/plain",
      encoding: "utf8",
      data,
      sizeBytes: Buffer.byteLength(data),
      sha256: createHash("sha256").update(data).digest("hex"),
      createdBy: { kind: "system", id: "event-payload" },
      metadata: { purpose: "session_event_payload" },
      createdAt: 1_000,
    });
    initial.close();

    const reopened = ControlPlaneDb.open(path);
    assert.equal(reopened.getArtifact("orphan-event-artifact"), null);
    reopened.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/* --------------------------- Misc lifecycle ---------------------------- */

test("upgrading a populated Pods database preserves sessions, worktrees, transcripts, artifacts and automations", (t) => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-retire-pods-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const path = join(root, "cp.db");

  const before = ControlPlaneDb.open(path);
  before.registerRunner(meta(), 500);
  before.createSession(newSession());
  before.setWorktreePath("sess-1", "/worktrees/sess-1");
  before.appendEvent("sess-1", { kind: "agent_message", text: "Saved transcript", final: true }, 1_000);
  const data = "Saved test log";
  const artifact: Artifact = {
    artifactId: "member-artifact",
    sessionId: "sess-1",
    kind: "test_log",
    name: "log.txt",
    mimeType: "text/plain",
    encoding: "utf8",
    data,
    sizeBytes: Buffer.byteLength(data),
    sha256: createHash("sha256").update(data).digest("hex"),
    createdBy: { kind: "agent", id: "sess-1" },
    createdAt: 1_000,
  };
  before.createArtifact(artifact);
  const automation = before.createAutomation({
    automationId: "member-automation", nextFireAt: 2_000,
    actor: { kind: "human", id: "device-1" }, now: 1_000,
    spec: {
      name: "Daily Check",
      cron: "0 9 * * *",
      timezone: "UTC",
      enabled: true,
      misfirePolicy: { kind: "fire_once" },
      runnerPolicy: { kind: "wait" },
      concurrencyPolicy: "skip",
      limits: { maxCostUsd: 2, maxToolCalls: 20 },
      notifications: { pushEvents: [] },
      action: {
        kind: "create_session",
        request: { runnerId: "runner-1", workspaceId: "ws-1", agentId: "acp-agent", prompt: "Check" },
      },
    },
  });
  const transcript = before.listEvents("sess-1");

  // The previous schema and a row in every retired table, including the old membership
  // foreign key to a live session. The production database connection enforces foreign keys.
  before.raw().exec(`
    CREATE TABLE pods (
      id         TEXT PRIMARY KEY,
      title      TEXT NOT NULL,
      objective  TEXT NOT NULL DEFAULT '',
      status     TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'closed')),
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE pod_members (
      pod_id               TEXT NOT NULL,
      session_id           TEXT NOT NULL,
      joined_at            INTEGER NOT NULL,
      role                 TEXT NOT NULL DEFAULT 'worker' CHECK (role IN ('lead', 'worker', 'reviewer')),
      context_token_budget INTEGER,
      last_context_seq     INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (pod_id, session_id),
      FOREIGN KEY (pod_id) REFERENCES pods(id) ON DELETE CASCADE,
      FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
    );
    CREATE INDEX idx_pod_members_pod ON pod_members(pod_id, joined_at, session_id);

    CREATE TABLE pod_orchestration (
      pod_id                 TEXT PRIMARY KEY,
      mode                   TEXT NOT NULL DEFAULT 'manual' CHECK (mode IN ('manual', 'round_robin', 'lead_driven', 'event_triggered')),
      context_token_budget   INTEGER NOT NULL DEFAULT 4096,
      summary_token_budget   INTEGER NOT NULL DEFAULT 512,
      max_turns              INTEGER NOT NULL DEFAULT 12,
      max_repeated_outputs   INTEGER NOT NULL DEFAULT 2,
      status                 TEXT NOT NULL DEFAULT 'idle' CHECK (status IN ('idle', 'running', 'paused', 'stopped')),
      run_id                 TEXT,
      turns_used             INTEGER NOT NULL DEFAULT 0,
      current_session_id     TEXT,
      last_session_id        TEXT,
      stop_reason            TEXT,
      started_at             INTEGER,
      updated_at             INTEGER NOT NULL,
      FOREIGN KEY (pod_id) REFERENCES pods(id) ON DELETE CASCADE
    );

    CREATE TABLE pod_orchestration_steps (
      step_id              TEXT PRIMARY KEY,
      pod_id               TEXT NOT NULL,
      run_id               TEXT NOT NULL,
      turn                 INTEGER NOT NULL,
      target_session_id    TEXT NOT NULL,
      trigger_session_id   TEXT,
      selected_entry_ids   TEXT NOT NULL,
      summarized_from_seq  INTEGER,
      summarized_to_seq    INTEGER,
      estimated_tokens     INTEGER NOT NULL,
      output_entry_id      TEXT,
      output_hash          TEXT,
      status               TEXT NOT NULL CHECK (status IN ('dispatching', 'running', 'settled', 'failed')),
      error                TEXT,
      created_at           INTEGER NOT NULL,
      settled_at           INTEGER,
      UNIQUE (pod_id, run_id, turn),
      FOREIGN KEY (pod_id) REFERENCES pods(id) ON DELETE CASCADE
    );
    CREATE INDEX idx_pod_orchestration_steps_run
      ON pod_orchestration_steps(pod_id, run_id, turn DESC);

    CREATE TABLE pod_reconciliations (
      reconciliation_id TEXT PRIMARY KEY,
      pod_id             TEXT NOT NULL,
      source_session_id  TEXT NOT NULL,
      target_session_id  TEXT NOT NULL,
      actor_id           TEXT NOT NULL,
      status             TEXT NOT NULL CHECK (status IN ('running', 'applied', 'already_applied', 'conflicted', 'failed')),
      source_head        TEXT,
      target_head        TEXT,
      merge_base         TEXT,
      result_head        TEXT,
      conflict_paths     TEXT,
      error              TEXT,
      created_at         INTEGER NOT NULL,
      completed_at       INTEGER,
      FOREIGN KEY (pod_id) REFERENCES pods(id) ON DELETE CASCADE
    );
    CREATE INDEX idx_pod_reconciliations_pod
      ON pod_reconciliations(pod_id, created_at DESC, reconciliation_id DESC);
    CREATE UNIQUE INDEX idx_pod_reconciliations_running
      ON pod_reconciliations(pod_id) WHERE status='running';

    CREATE TABLE pod_context_entries (
      id              TEXT PRIMARY KEY,
      pod_id          TEXT NOT NULL,
      seq             INTEGER NOT NULL,
      ts              INTEGER NOT NULL,
      source_kind     TEXT NOT NULL CHECK (source_kind IN ('human', 'session')),
      source          TEXT NOT NULL,
      source_session_id TEXT,
      source_from_seq INTEGER,
      source_to_seq   INTEGER,
      content         TEXT NOT NULL,
      UNIQUE (pod_id, seq),
      FOREIGN KEY (pod_id) REFERENCES pods(id) ON DELETE CASCADE
    );
    CREATE INDEX idx_pod_context_entries_pod ON pod_context_entries(pod_id, seq DESC);
    CREATE UNIQUE INDEX idx_pod_context_member_output
      ON pod_context_entries(pod_id, source_session_id, source_from_seq, source_to_seq)
      WHERE source_kind='session';

    INSERT INTO pods (id, title, created_at, updated_at) VALUES ('pod-1', 'Old Pod', 700, 800);
    INSERT INTO pod_members (pod_id, session_id, joined_at) VALUES ('pod-1', 'sess-1', 700);
    INSERT INTO pod_orchestration (pod_id, status, run_id, updated_at) VALUES ('pod-1', 'running', 'rotation', 800);
    INSERT INTO pod_orchestration_steps
      (step_id, pod_id, run_id, turn, target_session_id, selected_entry_ids, estimated_tokens, status, created_at)
      VALUES ('step', 'pod-1', 'rotation', 1, 'sess-1', '[]', 0, 'running', 800);
    INSERT INTO pod_reconciliations
      (reconciliation_id, pod_id, source_session_id, target_session_id, actor_id, status, created_at)
      VALUES ('reconcile', 'pod-1', 'sess-1', 'other', 'device-1', 'running', 800);
    INSERT INTO pod_context_entries (id, pod_id, seq, ts, source_kind, source, content)
      VALUES ('context', 'pod-1', 1, 800, 'human', '{}', 'Old note');
  `);
  assert.equal(before.raw().prepare("PRAGMA foreign_keys").get()?.foreign_keys, 1);
  before.close();

  for (let open = 0; open < 2; open++) {
    const after = ControlPlaneDb.open(path);
    try {
      assert.deepEqual(after.raw().prepare("PRAGMA foreign_key_check").all(), []);
      assert.deepEqual(after.raw().prepare(
        "SELECT name FROM sqlite_schema WHERE type = 'table' AND (name = 'pods' OR name GLOB 'pod_*')",
      ).all(), []);
      assert.equal(after.getSession("sess-1")?.worktreePath, "/worktrees/sess-1");
      assert.deepEqual(after.listEvents("sess-1"), transcript);
      assert.deepEqual(after.getArtifact("member-artifact"), artifact);
      assert.deepEqual(after.getAutomation("member-automation"), automation);
    } finally {
      after.close();
    }
  }
});

test("setWorktreePath persists onto the session view", () => {
  const db = withRunner();
  db.createSession(newSession({ useWorktree: true }));
  db.setWorktreePath("sess-1", "C:/wt/sess-1");
  assert.equal(db.getSession("sess-1")!.worktreePath, "C:/wt/sess-1");
  db.setWorktreePath("sess-1", null);
  assert.equal(db.getSession("sess-1")!.worktreePath, null);
});

test("touch and markOffline update runner status", () => {
  const db = withRunner();
  db.touch("runner-1", 700);
  assert.equal(db.getRunner("runner-1")!.lastSeen, 700);
  assert.equal(db.getRunner("runner-1")!.status, "online");

  db.markOffline("runner-1", 800);
  const v = db.getRunner("runner-1")!;
  assert.equal(v.status, "offline");
  assert.equal(v.connectedAt, null);
  assert.equal(v.lastSeen, 800);
});

test("setPendingApproval tolerates being set and cleared", () => {
  const db = withRunner();
  db.createSession(newSession());
  const approval: PendingApproval = {
    requestId: "r",
    title: "t",
    options: [{ optionId: "o", name: "O" }],
  };
  db.setPendingApproval("sess-1", approval);
  const identified = db.getSession("sess-1")!.pendingApproval!;
  assert.match(identified.occurrenceId ?? "", /^request_[0-9a-f]{32}$/u);
  const { occurrenceId: _occurrenceId, requestedAt, ...persistedApproval } = identified;
  assert.equal(typeof requestedAt, "number");
  assert.deepEqual(persistedApproval, approval);
  db.setPendingApproval("sess-1", null);
  assert.equal(db.getSession("sess-1")!.pendingApproval, null);
});

test("getRunner/getSession return null for unknown ids", () => {
  const db = withRunner();
  assert.equal(db.getRunner("ghost"), null);
  assert.equal(db.getSession("ghost"), null);
});

test("messageCount is a maintained counter: increments per event, resets on clearSessionEvents", () => {
  const db = withRunner();
  db.createSession(newSession());
  const id = newSession().id;
  assert.equal(db.getSession(id)!.messageCount, 0);

  db.appendEvent(id, { kind: "user_message", text: "hi" }, 1);
  db.appendEvent(id, { kind: "agent_message", text: "hello" }, 2);
  db.appendEvent(id, { kind: "token_usage", inputTokens: 1, outputTokens: 1 }, 3);
  assert.equal(db.getSession(id)!.messageCount, 3);
  // preview still maintained through the merged UPDATE
  assert.equal(db.getSession(id)!.preview, "hello");

  db.clearSessionEvents(id);
  assert.equal(db.getSession(id)!.messageCount, 0);
  db.appendEvent(id, { kind: "agent_message", text: "again" }, 4);
  assert.equal(db.getSession(id)!.messageCount, 1);
});

test("transcript FTS: indexed on append, searchable with snippets, dropped on session delete", () => {
  const db = withRunner();
  db.createSession(newSession());
  const id = newSession().id;
  db.appendEvent(id, { kind: "user_message", text: "please fix the flux capacitor" }, 1);
  db.appendEvent(id, { kind: "agent_message", text: "the flux capacitor is now aligned" }, 2);
  db.appendEvent(id, { kind: "token_usage", inputTokens: 1 }, 3); // not indexed

  const hits = db.searchEvents("flux capacitor");
  assert.equal(hits.length, 1, "hits group to distinct sessions — both rows are one session");
  assert.ok(hits[0]!.snippet.includes("⟪flux⟫"));
  // Operators/quotes in user input must not be FTS syntax errors.
  assert.doesNotThrow(() => db.searchEvents('AND OR NEAR( "unbalanced'));

  db.deleteSession(id);
  assert.equal(db.searchEvents("flux").length, 0, "deleted sessions leave no stale hits");
});

test("FTS catch-up is idempotent: events written past the cursor are indexed at next open", () => {
  const path = join(mkdtempSync(join(tmpdir(), "wollipog-fts-")), "cp.db");
  try {
    // Build 1 writes an indexed event, then an out-of-band writer (an "older build") appends
    // a session_events row WITHOUT maintaining FTS or the cursor.
    const db1 = ControlPlaneDb.open(path);
    db1.registerRunner(meta(), 500);
    db1.createSession(newSession());
    const id = newSession().id;
    db1.appendEvent(id, { kind: "user_message", text: "first indexed" }, 1);
    db1.raw().prepare(
      "INSERT INTO session_events (session_id, seq, ts, kind, payload) VALUES (?, 2, 2, 'agent_message', ?)",
    ).run(id, JSON.stringify({ kind: "agent_message", text: "drifted unindexed row" }));
    db1.close();

    const db2 = ControlPlaneDb.open(path); // catch-up runs here
    assert.equal(db2.searchEvents("drifted").length, 1, "the drifted row is searchable after reopen");
    assert.equal(db2.searchEvents("first").length, 1, "already-indexed rows are not duplicated");
    const rows = db2.raw().prepare("SELECT COUNT(*) AS c FROM session_events_fts").get() as { c: number };
    assert.equal(rows.c, 2);
    db2.close(); // Windows: rmSync fails on open db handles
  } finally {
    rmSync(dirname(path), { recursive: true, force: true });
  }
});

test("searchEvents groups hits to distinct sessions and indexes stderr/thought text", () => {
  const db = withRunner();
  db.createSession(newSession());
  db.createSession(newSession({ id: "s_other" }));
  const id = newSession().id;
  for (let i = 0; i < 30; i++) db.appendEvent(id, { kind: "agent_message", text: `needle chunk ${i}` }, i);
  db.appendEvent("s_other", { kind: "stderr", text: "needle in stderr" }, 99);

  const hits = db.searchEvents("needle", 20);
  const sessions = new Set(hits.map((h) => h.sessionId));
  assert.equal(hits.length, sessions.size, "one hit per session");
  assert.ok(sessions.has("s_other"), "a chatty session must not crowd out other sessions");
});

test("searchEvents applies authorized session scope before its ranking window and limit", () => {
  const db = withRunner();
  db.createSession(newSession({ id: "authorized" }));
  db.createSession(newSession({ id: "inaccessible" }));
  for (let i = 0; i < 30; i++) {
    db.appendEvent("inaccessible", { kind: "agent_message", text: `needle inaccessible ${i}` }, i);
  }
  db.appendEvent("authorized", { kind: "agent_message", text: "needle authorized result" }, 100);

  assert.deepEqual(
    db.searchEvents("needle", 1, ["authorized"]).map((hit) => hit.sessionId),
    ["authorized"],
    "inaccessible higher-ranked rows cannot consume the authorized result bound",
  );
  assert.deepEqual(db.searchEvents("needle", 1, []), []);
  assert.deepEqual(
    new Set(db.searchEventsForPrincipal("needle", 20, localOwner()).map((hit) => hit.sessionId)),
    new Set(["authorized", "inaccessible"]),
    "principal authorization runs inside the ranked FTS query without a catalog-id materialization",
  );
});

test("archive page SQL bounds candidate materialization before cursor hydration", () => {
  const db = withRunner();
  for (let index = 0; index < 60; index++) {
    const id = `archive-${String(index).padStart(2, "0")}`;
    db.createSession(newSession({ id, title: `Archive ${index}`, now: 1_000 + index }));
    db.setSessionArchived(id, true, 2_000 + index);
  }
  const firstCandidates = db.archiveSessionCandidatePageForPrincipal(localOwner(), {});
  assert.ok(!("error" in firstCandidates));
  if ("error" in firstCandidates) throw new Error(firstCandidates.error);
  assert.equal(firstCandidates.sessions.length, 51, "SQLite returns one bounded page plus lookahead");
  assert.equal(firstCandidates.totalCount, 60);
  const first = archiveSessionPage({ sessions: firstCandidates.sessions, query: {} });
  assert.ok(!("error" in first));
  if ("error" in first) throw new Error(first.error);
  assert.equal(first.sessionIds.length, 50);
  assert.ok(first.nextCursor);

  const secondQuery = { cursor: first.nextCursor! };
  const secondCandidates = db.archiveSessionCandidatePageForPrincipal(localOwner(), secondQuery);
  assert.ok(!("error" in secondCandidates));
  if ("error" in secondCandidates) throw new Error(secondCandidates.error);
  assert.equal(secondCandidates.sessions.length, 10);
  assert.equal(secondCandidates.totalCount, 60);
  const second = archiveSessionPage({ sessions: secondCandidates.sessions, query: secondQuery });
  assert.ok(!("error" in second));
  if ("error" in second) throw new Error(second.error);
  assert.equal(second.sessionIds.length, 10);
  assert.equal(second.hasMore, false);
  assert.equal(new Set([...first.sessionIds, ...second.sessionIds]).size, 60);
});

test("archive SQL counts matching rows within the principal and assistant project scopes", () => {
  const db = withRunner();
  const owner = localOwner();
  const reader = { ...owner, userId: "reader", role: "viewer" as const, localBootstrap: false };
  const first = db.createProject({ name: "First" });
  const second = db.createProject({ name: "Second" });
  for (const [id, projectId, status] of [
    ["waiting", first.id, "input_required"],
    ["resting", second.id, "idle"],
    ["private", first.id, "input_required"],
  ] as const) {
    db.createSession(newSession({ id, projectId, title: "Shared search terms" }));
    db.updateSessionStatus(id, status, 1_500);
    db.setSessionArchived(id, true, 2_000);
  }
  db.setResourceScope({ resource: "session", resourceId: "private",
    scope: { organizationId: owner.organizationId, owner: { kind: "user", userId: owner.userId } }, now: 2_100 });
  const matches = (q: string, projectIds?: string[]) => {
    const result = db.archiveSessionCandidatePageForPrincipal(reader, { q }, projectIds);
    if ("error" in result) throw new Error(result.error);
    assert.equal(result.totalCount, result.sessions.length);
    return result.sessions.map((session) => session.id);
  };
  assert.deepEqual(matches("Awaiting Input"), ["waiting"]);
  assert.deepEqual(matches("Input Required"), ["waiting"]);
  assert.deepEqual(matches("Awaiting Prompt"), ["resting"]);
  assert.deepEqual(matches("Idle"), ["resting"]);
  assert.deepEqual(matches("shared search", [first.id]), ["waiting"]);
  assert.deepEqual(matches("shared search", []), []);
});

test("archive exact lookup bypasses filters, reports match sources, and avoids FTS in ID and Metadata scopes", () => {
  const db = withRunner();
  const principal = localOwner();
  const id = "s_0123456789ab";
  const project = db.createProject({ name: "Release" });
  db.createSession(newSession({ id, projectId: project.id, title: "Original session" }));
  db.createSession(newSession({ id: "metadata-only", title: `Title mentions ${id}` }));
  db.createSession(newSession({ id: "transcript-only", title: "Follow-up session" }));
  db.setSessionArchived("metadata-only", true, 2_000);
  db.setSessionArchived("transcript-only", true, 3_000);
  db.appendEvent("transcript-only", { kind: "agent_message", text: `The earlier discussion was in ${id}.` }, 3_001);
  const read = (query: ArchiveSessionPageQuery) => {
    const result = readArchiveSessionPage(db, principal, query);
    assert.ok(!("error" in result));
    return result;
  };
  const all = read({ q: `agent/${id}` });
  assert.deepEqual(all.sessions.map((item) => item.id), ["transcript-only", "metadata-only"]);
  assert.deepEqual(all.matchSources, { "transcript-only": ["transcript"], "metadata-only": ["title"] });
  assert.match(all.snippets["transcript-only"]!, /⟪s_0123456789ab⟫/);
  assert.equal(all.exactIdMatch?.session.id, id);
  assert.equal(all.exactIdMatch?.metadata.project, "Release");
  assert.equal(all.exactIdMatch?.matchesFilters, false);
  assert.deepEqual(all.exactIdMatch?.excludedBy, ["archive"]);
  const excluded = read({ q: id, type: "review", lifecycle: "completed", project: "Other", agent: "Other", location: "Other" });
  assert.deepEqual(excluded.exactIdMatch?.excludedBy, ["archive", "lifecycle", "type", "project", "location", "agent"]);
  const transcripts = read({ q: id, scope: "transcripts" });
  assert.deepEqual(transcripts.sessions.map((item) => item.id), ["transcript-only"]);
  assert.equal(transcripts.exactIdMatch, null);

  // A candidate or snippet FTS query fails with the index removed, even if it would return zero hits.
  db.raw().exec("DROP TABLE session_events_fts");
  assert.throws(() => read({ q: id, scope: "transcripts" }), /no such table: session_events_fts/);
  const meta = read({ q: id, scope: "metadata", archive: "all" });
  assert.deepEqual(new Set(meta.sessions.map((item) => item.id)), new Set([id, "metadata-only"]));
  assert.deepEqual(meta.matchSources, { [id]: ["id"], "metadata-only": ["title"] });
  assert.deepEqual(meta.snippets, {});
  assert.equal(meta.exactIdMatch, null);
  for (const query of [{ q: id, scope: "id" }, { q: `id:${id}` }, { q: "23456789", scope: "id" }] as const) {
    const result = read({ ...query, archive: "all" });
    assert.deepEqual(result.sessions.map((item) => item.id), [id]);
    assert.deepEqual(result.matchSources, { [id]: ["id"] });
    assert.deepEqual(result.snippets, {});
  }
  assert.equal(read({ q: `id:${id}`, archive: "all" }).exactIdMatch?.matchesFilters, true);
});

test("archive exact-ID responses do not distinguish missing IDs from out-of-scope sessions", () => {
  const db = withRunner();
  const owner = localOwner();
  const viewer = { ...owner, userId: "fixture-reader", role: "viewer" as const, localBootstrap: false };
  const foreign = { ...owner, organizationId: "org_other", localBootstrap: false };
  const team = db.createIdentityTeam({ organizationId: owner.organizationId, name: "Private Team",
    teamId: "private-team", memberUserIds: [owner.userId], now: 1 });
  const thread = db.assistantThreads.reserve(owner, "codex", null, 1);
  const project = db.createProject({ name: "Restricted Project" });
  const orgId = "s_0123456789a1", teamId = "s_0123456789a2", threadId = "s_0123456789a3";
  db.createSession(newSession({ id: orgId, projectId: project.id }));
  db.createSession(newSession({ id: teamId, scope: { organizationId: owner.organizationId,
    owner: { kind: "team", teamId: team.teamId } } }));
  db.createSession(newSession({ id: threadId, role: "assistant", assistantThreadId: thread }));
  db.createSession(newSession({ id: "visible-mentions" }));
  const missingId = "s_0123456789af";
  db.appendEvent("visible-mentions", { kind: "agent_message", text: `Mentions ${teamId} and ${threadId}.` }, 3_001);
  const read = (principal: HumanPrincipal, q: string, projectIds?: string[]) => {
    const result = readArchiveSessionPage(db, principal, { q, archive: "all" }, projectIds);
    assert.ok(!("error" in result));
    return result;
  };
  for (const id of [orgId, teamId, threadId]) assert.equal(read(owner, id).exactIdMatch?.session.id, id);
  for (const [principal, id, projectIds] of [
    [foreign, orgId, undefined], [viewer, teamId, undefined],
    [{ ...owner, userId: viewer.userId }, threadId, undefined], [owner, orgId, []],
  ] as const) {
    const projects = projectIds ? [...projectIds] : undefined;
    for (const prefix of ["", "id:"]) {
      const absent = read(principal, prefix + missingId, projects);
      assert.equal(absent.exactIdMatch, null);
      assert.deepEqual(absent.sessions, []);
      assert.deepEqual(read(principal, prefix + id, projects), absent);
    }
  }
});

test("archive type filters and metadata search use authorized SQLite rows before paging", () => {
  const db = withRunner();
  const owner = localOwner();
  const otherOwner = { ...owner, userId: "another-owner" };
  const thread = db.assistantThreads.reserve(owner, "codex", null, 1);
  const create = (id: string, time: number, input: Partial<NewSessionInput> = {}) => {
    db.createSession(newSession({ id, title: "Stored Conversation", ...input }));
    db.setSessionArchived(id, true, time);
  };
  for (let i = 0; i < 52; i++) {
    create(`campaign-${i}`, 1_100 + i, { role: "orchestrator" });
    // Newer normal rows would fill the first page before a post-SQL filter could see any campaigns.
    create(`worker-${i}`, 2_100 + i, { role: "normal", config: { permissionMode: "orchestrator" } });
  }
  create("legacy", 1_000);
  db.raw().prepare("UPDATE sessions SET session_role=NULL, permission_mode='orchestrator' WHERE id='legacy'").run();
  create("inspection", 3_001);
  db.raw().prepare(`INSERT INTO review_sessions(review_session_id,requester_session_id,runner_id,repository,pr_number,
    head_sha,reviewer,state,created_at,updated_at) VALUES('inspection','worker-0','runner-1','fixture/repo',1,?,
    'claude-code','completed',1,2)`).run("a".repeat(40));
  create("thread-session", 3_002, { role: "assistant", assistantThreadId: thread });

  const read = (principal: HumanPrincipal, query: Parameters<typeof db.archiveSessionCandidatePageForPrincipal>[1]) => {
    const result = db.archiveSessionCandidatePageForPrincipal(principal, query);
    assert.ok(!("error" in result));
    for (const row of result.sessions) assert.equal(row.type, archiveSessionType(db.getSession(row.id)!));
    return result;
  };
  const query = { type: "orchestrator" } as const;
  const first = read(owner, query);
  assert.equal(first.sessions.length, 51);
  assert.equal(first.totalCount, 53);
  assert.deepEqual(first.facets.types, { orchestrator: 53, review: 1, normal: 52, assistant: 1 });
  const page = archiveSessionPage({ sessions: first.sessions, query });
  assert.ok(!("error" in page) && page.nextCursor);
  const second = read(owner, { ...query, cursor: page.nextCursor });
  assert.deepEqual(second.sessions.map((row) => row.id), ["campaign-1", "campaign-0", "legacy"]);
  assert.equal(second.totalCount, 53);
  assert.deepEqual(second.facets.types, first.facets.types);
  assert.deepEqual(db.archiveSessionCandidatePageForPrincipal(owner, { type: "normal", cursor: page.nextCursor }),
    { error: "cursor does not match filters" });
  assert.equal(read(owner, { type: "normal" }).totalCount, 52);
  assert.deepEqual(read(owner, { type: "review" }).sessions.map((row) => row.id), ["inspection"]);
  assert.deepEqual(read(owner, { type: "assistant" }).sessions.map((row) => row.id), ["thread-session"]);
  assert.deepEqual(read(owner, { q: "Review" }).sessions.map((row) => row.id), ["inspection"]);
  assert.equal(read(owner, { q: "orchestrator" }).totalCount, 53);
  const privateResult = read(otherOwner, { type: "assistant", q: "Assistant" });
  assert.equal(privateResult.totalCount, 0);
  assert.deepEqual(privateResult.facets.types, {});
});

test("archive type counts honor all other filters and preserve accessible Assistant visibility", () => {
  const db = withRunner();
  const owner = localOwner();
  const project = db.createProject({ name: "Release Project" });
  const thread = db.assistantThreads.reserve(owner, "codex", null, 1);
  const create = (id: string, archived: boolean, overrides: Partial<NewSessionInput> = {}) => {
    db.createSession(newSession({ id, title: "Release checklist", workspaceId: null, projectId: project.id, ...overrides }));
    if (archived) db.setSessionArchived(id, true, 2_000);
    db.updateSessionStatus(id, "completed", 3_000);
  };
  create("normal-archived", true);
  create("normal-active", false);
  create("campaign-archived", true, { role: "orchestrator" });
  create("thread-active", false, { role: "assistant", assistantThreadId: thread });
  create("other-project", true, { projectId: null });
  create("other-location", true, { workspaceId: "ws-1" });
  create("other-agent", true, { agentId: null });
  create("other-status", true);
  db.updateSessionStatus("other-status", "failed", 4_000);
  create("transcript-only", true, { title: "Planning meeting" });
  db.appendEvent("transcript-only", { kind: "agent_message", text: "Release checklist" }, 5_000);

  type Query = Parameters<typeof db.archiveSessionCandidatePageForPrincipal>[1];
  const read = (query: Query, principal = owner, projectIds?: string[]) => {
    const result = db.archiveSessionCandidatePageForPrincipal(principal, query, projectIds);
    assert.ok(!("error" in result));
    return result;
  };
  const filters = { project: project.name, location: "No Location", agent: "ACP Agent", lifecycle: "completed", q: "checklist" } as const;
  for (const [query, expected] of [
    [{ ...filters, archive: "archived", scope: "metadata" }, { normal: 1, orchestrator: 1, assistant: 0 }],
    [{ ...filters, archive: "unarchived" }, { normal: 1, assistant: 1 }],
    [{ ...filters, archive: "all" }, { normal: 3, orchestrator: 1, assistant: 1 }],
    [{ ...filters, archive: "archived", scope: "transcripts" }, { normal: 1, assistant: 0 }],
    [{ ...filters, archive: "all", scope: "id" }, { assistant: 0 }],
    [{ archive: "archived", q: "no matching rows" }, { assistant: 0 }],
  ] satisfies Array<[Query, ArchiveSessionFacets["types"]]>) {
    const all = read(query);
    assert.deepEqual(all.facets.types, expected, JSON.stringify(query));
    assert.equal(all.totalCount, Object.values(expected).reduce((sum, count) => sum + count, 0));
    for (const type of ["normal", "orchestrator", "review", "assistant"] as const) {
      const selected = read({ ...query, type });
      assert.equal(selected.totalCount, all.facets.types[type] ?? 0);
      assert.deepEqual(selected.facets.types, all.facets.types);
    }
  }
  assert.deepEqual(read({}, { ...owner, userId: "different-owner" }).facets.types, { normal: 6, orchestrator: 1 });
  assert.deepEqual(read({ archive: "all" }, owner, [project.id]).facets.types, { normal: 6, orchestrator: 1, assistant: 1 });
  assert.deepEqual(read({ archive: "all" }, owner, []).facets.types, {});
});

test("each archive sort paginates in SQLite with an ID tie-break and a matching cursor", () => {
  const db = withRunner();
  const variants = [
    { id: "by-created", created: 30, updated: 20, archived: 20 },
    { id: "by-updated", created: 20, updated: 50, archived: 20 },
    { id: "by-archived", created: 10, updated: 35, archived: 40 },
    { id: "by-fallback", created: 5, updated: 30, archived: null },
  ];
  for (const id of [...variants.map((item) => item.id), ...Array.from({ length: 50 }, (_, i) => `tie-${String(i).padStart(2, "0")}`)]) {
    db.createSession(newSession({ id }));
    const value = variants.find((item) => item.id === id);
    db.raw().prepare("UPDATE sessions SET archived=1, created_at=?, updated_at=?, archived_at=? WHERE id=?")
      .run(value?.created ?? 1, value?.updated ?? 1, value ? value.archived : 1, id);
  }
  for (const [sort, expected] of [
    ["archived_at", ["by-archived", "by-fallback", "by-created", "by-updated"]],
    ["created_at", ["by-created", "by-updated", "by-archived", "by-fallback"]],
    ["updated_at", ["by-updated", "by-archived", "by-fallback", "by-created"]],
  ] as const) {
    const query = { sort };
    const first = db.archiveSessionCandidatePageForPrincipal(localOwner(), query);
    if ("error" in first) throw new Error(first.error);
    assert.equal(first.totalCount, 54);
    assert.deepEqual(first.sessions.slice(0, 4).map((row) => row.id), expected);
    const page = archiveSessionPage({ sessions: first.sessions, query });
    assert.ok(!("error" in page) && page.nextCursor);
    const second = db.archiveSessionCandidatePageForPrincipal(localOwner(), { sort, cursor: page.nextCursor });
    if ("error" in second) throw new Error(second.error);
    assert.equal(second.totalCount, 54);
    assert.deepEqual(second.sessions.map((row) => row.id), ["tie-46", "tie-47", "tie-48", "tie-49"]);
    const wrongSort = sort === "created_at" ? "archived_at" : "created_at";
    assert.deepEqual(db.archiveSessionCandidatePageForPrincipal(localOwner(), { sort: wrongSort, cursor: page.nextCursor }),
      { error: "cursor does not match sort" });
  }
});

test("archive page SQL uses the canonical Codex App Server facet and filter", () => {
  const db = withRunner();
  db.createSession(newSession({
    id: "codex-app-session",
    agentId: "acp-agent",
    driver: "codex-app-server",
  }));
  db.setSessionArchived("codex-app-session", true, 2_000);

  const candidates = db.archiveSessionCandidatePageForPrincipal(localOwner(), {});
  assert.ok(!("error" in candidates));
  if ("error" in candidates) throw new Error(candidates.error);
  assert.deepEqual(candidates.facets.agents, ["Codex App Server"]);
  assert.doesNotMatch(candidates.facets.agents.join("\n"), /Codex(?: —)? Interactive/);

  const filtered = db.archiveSessionCandidatePageForPrincipal(localOwner(), {
    agent: "Codex App Server",
  });
  assert.ok(!("error" in filtered));
  if ("error" in filtered) throw new Error(filtered.error);
  assert.deepEqual(filtered.sessions.map((session) => session.id), ["codex-app-session"]);
});

test("archive page SQL preserves Stop Failed recovery state", () => {
  const db = withRunner();
  db.createSession(newSession({ id: "stop-failed" }));
  const intent = db.addSessionStopIntent("stop-failed", "runner-1", 1_100, true);
  assert.equal(db.failSessionStopIntent(
    "stop-failed",
    intent.operation.operationId,
    intent.deliveryAttemptId,
    "retry_exhausted",
    "Automatic retries were exhausted.",
    1_200,
  ), true);
  const candidates = db.archiveSessionCandidatePageForPrincipal(localOwner(), {});
  assert.ok(!("error" in candidates));
  if ("error" in candidates) throw new Error(candidates.error);
  assert.equal(candidates.sessions[0]?.archiveStatus, "stop_failed");
});

/* ------------------------ Usage pricing (v103 ledger) ------------------------ */

const rateDocument = {
  "gpt-5.5-codex": { input_cost_per_token: 0.000002, output_cost_per_token: 0.00001 },
  "claude-fable-5-1": {
    input_cost_per_token: 0.000005, output_cost_per_token: 0.000025,
    cache_read_input_token_cost: 0.0000005, cache_creation_input_token_cost: 0.00000625,
  },
};

test("codex usage is priced per bucket from the rate table with cached input split out of the inclusive count", () => {
  const db = withRunner();
  db.setUsageRateTable(parseRateTable(rateDocument));
  db.createSession(newSession({ driver: "codex-app-server", config: { model: "gpt-5.5-codex" } }));
  db.appendEvent("sess-1", {
    kind: "token_usage", inputTokens: 1000, cachedInputTokens: 600, outputTokens: 100, reasoningOutputTokens: 40,
  }, 3_600_100, { accrueUsage: true });
  db.appendEvent("sess-1", {
    kind: "token_usage", inputTokens: 100, outputTokens: 10, reasoningOutputTokens: 500,
  }, 3_600_200, { accrueUsage: true });

  const usage = db.queryUsageAggregation(localOwner(), { since: 0, through: 10_000_000, granularity: "hour" });
  // Cache reads fall back to a tenth of the input rate when the table omits them.
  const expectedCost = 400 * 0.000002 + 600 * 0.0000002 + 100 * 0.00001 + 100 * 0.000002 + 10 * 0.00001;
  assert.deepEqual(usage.totals, {
    inputTokens: 1100, outputTokens: 110, costUsd: Math.round(expectedCost * 1_000_000) / 1_000_000,
    uncachedInputTokens: 500, cachedInputTokens: 600, cacheCreationTokens: 0,
    reasoningTokens: 50, cacheSavingsUsd: Math.round(600 * (0.000002 - 0.0000002) * 1_000_000) / 1_000_000,
    costSource: "modelPriced", unpricedRecords: 0, processedTokens: 1210,
  }, "reasoning is clamped to output, input stays the provider-reported inclusive count, and processed tokens do not double-count Codex cache");
  assert.ok(db.getSession("sess-1")!.costUsd > 0, "the priced figure reaches the session total the budget gate reads");
  assert.deepEqual(usage.byModel.map((row) => [row.key, row.costSource]), [["gpt-5.5-codex", "modelPriced"]]);
  assert.equal(usage.byDriver[0]!.key, "codex-app-server");
});

test("a provider-reported cost is recorded unchanged while cache buckets still derive savings", () => {
  const db = withRunner();
  db.setUsageRateTable(parseRateTable(rateDocument));
  db.createSession(newSession({ driver: "claude-code", config: { model: "claude-fable-5-1" } }));
  db.appendEvent("sess-1", {
    kind: "token_usage", inputTokens: 100, cachedInputTokens: 10_000, cacheCreationInputTokens: 2_000,
    outputTokens: 50, costUsd: 0.5,
  }, 3_600_100, { accrueUsage: true });

  const usage = db.queryUsageAggregation(localOwner(), { since: 0, through: 10_000_000, granularity: "hour" });
  assert.equal(usage.totals.costUsd, 0.5);
  assert.equal(usage.totals.costSource, "providerReported");
  assert.equal(usage.totals.uncachedInputTokens, 100, "Anthropic input is already the uncached portion");
  assert.equal(usage.totals.cachedInputTokens, 10_000);
  assert.equal(usage.totals.cacheCreationTokens, 2_000);
  assert.equal(usage.totals.cacheSavingsUsd, 0.045);
  assert.equal(db.getSession("sess-1")!.costUsd, 0.5);
});

test("session views carry only caught-up usage cost provenance", () => {
  const db = withRunner();
  db.createSession(newSession({ driver: "claude-code", config: { model: "claude-fable-5-1" } }));
  db.appendEvent("sess-1", {
    kind: "token_usage", inputTokens: 100, outputTokens: 10, costUsd: 0,
  }, 3_600_100, { accrueUsage: true });

  assert.equal(db.getSession("sess-1")!.costSource, "providerReported",
    "an explicit free provider record reaches the first session projection");

  db.raw().prepare("UPDATE sessions SET input_tokens=1000 WHERE id='sess-1'").run();
  assert.equal(db.getSession("sess-1")!.costSource, undefined,
    "provenance is withheld while newer runner counters are not in the ledger");

  db.createSession(newSession({ id: "unpriced", driver: "claude-code", config: { model: "unknown-model" } }));
  db.appendEvent("unpriced", {
    kind: "token_usage", inputTokens: 25, outputTokens: 5,
  }, 3_600_200, { accrueUsage: true });
  assert.equal(db.getSession("unpriced")!.costSource, "unpriced");
});

test("an unpriceable model counts its tokens, reports unpriced, and mixed provenance resolves to the weakest", () => {
  const db = withRunner();
  db.createSession(newSession({ driver: "codex-app-server", config: { model: "gpt-5.5-codex" } }));
  db.appendEvent("sess-1", { kind: "token_usage", inputTokens: 50, outputTokens: 5 }, 3_600_100, { accrueUsage: true });
  let usage = db.queryUsageAggregation(localOwner(), { since: 0, through: 10_000_000, granularity: "hour" });
  assert.deepEqual(usage.totals, {
    inputTokens: 50, outputTokens: 5, costUsd: 0, uncachedInputTokens: 50, cachedInputTokens: 0, cacheCreationTokens: 0,
    reasoningTokens: 0, cacheSavingsUsd: 0, costSource: "unpriced", unpricedRecords: 1, processedTokens: 55,
  }, "without a rate table the tokens are counted and the cost is honestly zero");
  assert.equal(db.getSession("sess-1")!.costUsd, 0);

  db.setUsageRateTable(parseRateTable(rateDocument));
  db.appendEvent("sess-1", { kind: "token_usage", inputTokens: 50, outputTokens: 5 }, 3_600_200, { accrueUsage: true });
  usage = db.queryUsageAggregation(localOwner(), { since: 0, through: 10_000_000, granularity: "hour" });
  assert.equal(usage.totals.inputTokens, 100);
  assert.equal(usage.totals.costUsd, 0.00015);
  assert.equal(usage.totals.costSource, "unpriced", "one unpriced record marks the figure a lower bound");
  assert.equal(usage.totals.unpricedRecords, 1);

  db.createSession(newSession({ id: "sess-2", driver: "claude-code", config: { model: "opus" } }));
  db.appendEvent("sess-2", { kind: "token_usage", inputTokens: 10, outputTokens: 1 }, 3_600_300, { accrueUsage: true });
  usage = db.queryUsageAggregation(localOwner(), { since: 0, through: 10_000_000, granularity: "hour" });
  assert.deepEqual(
    usage.byModel.map((row) => [row.key, row.costSource, row.unpricedRecords]),
    [["gpt-5.5-codex", "unpriced", 1], ["opus", "unpriced", 1]],
    "a bare family alias is never priced by guesswork",
  );
});

test("a snapshot token residual without a cost residual is priced from the session model", () => {
  const db = withRunner();
  db.setUsageRateTable(parseRateTable(rateDocument));
  db.createSessionFromSnapshot(snapshot({
    id: "codex-snapshot", driver: "codex-app-server", config: { model: "gpt-5.5-codex" }, tokensIn: 1000, tokensOut: 100, costUsd: 0,
  }), "runner-1", 2_000);
  const usage = db.queryUsageAggregation(localOwner(), { since: 0, through: 10_000_000, granularity: "hour" });
  assert.equal(usage.totals.costUsd, 0.003);
  assert.equal(usage.totals.costSource, "modelPriced");
  assert.equal(usage.totals.uncachedInputTokens, 1000, "a flat snapshot carries no cache breakdown");
  assert.equal(db.getSession("codex-snapshot")!.costUsd, 0.003);

  // A later runner snapshot that still reports zero cost must not reset the priced total.
  db.updateSessionFromSnapshot("codex-snapshot", snapshot({
    id: "codex-snapshot", driver: "codex-app-server", config: { model: "gpt-5.5-codex" }, tokensIn: 1000, tokensOut: 100, costUsd: 0, seq: 1,
  }), 3_000);
  assert.equal(db.getSession("codex-snapshot")!.costUsd, 0.003);
  assert.equal(db.queryUsageAggregation(localOwner(), { since: 0, through: 10_000_000, granularity: "hour" }).totals.costUsd, 0.003);
});

test("the provider-resolved model id keys buckets and pricing ahead of the configured alias", () => {
  const db = withRunner();
  db.setUsageRateTable(parseRateTable(rateDocument));
  db.createSession(newSession({ driver: "claude-code", config: { model: "fable" } }));
  db.raw().prepare("UPDATE sessions SET resolved_model='claude-fable-5-1' WHERE id='sess-1'").run();
  db.appendEvent("sess-1", { kind: "token_usage", inputTokens: 1000, outputTokens: 0 }, 3_600_100, { accrueUsage: true });
  const usage = db.queryUsageAggregation(localOwner(), { since: 0, through: 10_000_000, granularity: "hour" });
  assert.deepEqual(usage.byModel.map((row) => [row.key, row.costUsd, row.costSource]), [["claude-fable-5-1", 0.005, "modelPriced"]]);
});

test("ledger rows written before the v103 columns keep aggregating with zero for the new measures", () => {
  const temp = mkdtempSync(join(tmpdir(), "wollipog-usage-legacy-"));
  const location = join(temp, "control-plane.db");
  // Maintenance runs against the wall clock on reopen, so the rows must sit inside live retention:
  // one recent hour that stays hourly and one 40-day-old hour that rolls into a daily bucket.
  const now = Date.now();
  const recentHour = Math.floor((now - 2 * 3_600_000) / 3_600_000) * 3_600_000;
  const oldHour = recentHour - 40 * 86_400_000;
  const window = { since: oldHour - 86_400_000, through: now + 3_600_000, granularity: "day" as const };
  try {
    let db = ControlPlaneDb.open(location);
    db.registerRunner(meta(), 500);
    db.createSession(newSession({ driver: "claude-code", config: { model: "claude-fable-5-1" } }));
    db.appendEvent("sess-1", { kind: "token_usage", inputTokens: 10, outputTokens: 2, costUsd: 0.1 }, oldHour + 100, { accrueUsage: true });
    db.appendEvent("sess-1", { kind: "token_usage", inputTokens: 10, outputTokens: 2, costUsd: 0.1 }, recentHour + 100, { accrueUsage: true });
    db.maintainUsageAggregation(now);
    assert.equal(db.raw().prepare("SELECT COUNT(*) AS n FROM usage_daily").get()!.n, 1, "the old hour rolled into a day");
    assert.equal(db.raw().prepare("SELECT COUNT(*) AS n FROM usage_hourly").get()!.n, 1);
    db.close();

    const raw = new DatabaseSync(location);
    for (const table of ["usage_session_state", "usage_hourly", "usage_daily"]) {
      for (const column of [
        "uncached_input_tokens", "cached_input_tokens", "cache_creation_tokens", "reasoning_tokens",
        "cache_savings_microusd", "provider_reported_records", "model_priced_records", "unpriced_records",
      ]) {
        raw.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`);
      }
    }
    raw.close();

    db = ControlPlaneDb.open(location);
    db.setUsageRateTable(parseRateTable(rateDocument));
    let usage = db.queryUsageAggregation(localOwner(), window);
    assert.deepEqual(usage.totals, {
      inputTokens: 20, outputTokens: 4, costUsd: 0.2, uncachedInputTokens: 0, cachedInputTokens: 0, cacheCreationTokens: 0,
      reasoningTokens: 0, cacheSavingsUsd: 0, costSource: "unpriced", unpricedRecords: 0, processedTokens: 24,
    }, "pre-v103 buckets carry no provenance, so they neither claim nor count as unpriced records");

    db.appendEvent("sess-1", { kind: "token_usage", inputTokens: 10, outputTokens: 2, costUsd: 0.1 }, now, { accrueUsage: true });
    usage = db.queryUsageAggregation(localOwner(), window);
    assert.equal(usage.totals.inputTokens, 30);
    assert.equal(usage.totals.costUsd, 0.3);
    assert.equal(usage.totals.uncachedInputTokens, 10);
    assert.equal(usage.totals.costSource, "providerReported", "legacy rows carry no provenance, so the new record decides it");
    assert.equal(db.getSession("sess-1")!.costUsd, 0.3);
    db.close();
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test("snapshot residual pricing carries sub-micro cost and defers to a fractional provider increase", () => {
  const db = withRunner();
  // 0.15 micro-USD per input token: a single-token residual rounds to nothing without a carry.
  db.setUsageRateTable(parseRateTable({ "cheap-model": { input_cost_per_token: 0.00000015, output_cost_per_token: 0 } }));
  const base = snapshot({ id: "cheap", driver: "codex-app-server", config: { model: "cheap-model" }, tokensIn: 0, tokensOut: 0, costUsd: 0 });
  db.createSessionFromSnapshot(base, "runner-1", 1_000);
  for (let tokens = 1; tokens <= 7; tokens += 1) {
    db.updateSessionFromSnapshot("cheap", { ...base, tokensIn: tokens, seq: tokens }, 1_000 + tokens);
  }
  const usage = db.queryUsageAggregation(localOwner(), { since: 0, through: 10_000, granularity: "hour" });
  assert.equal(usage.totals.costUsd, 0.000001, "buckets hold whole micro-USD: seven 0.15 residuals crossed one boundary");
  assert.equal(usage.totals.costSource, "modelPriced");
  assert.ok(Math.abs(db.getSession("cheap")!.costUsd - 0.00000105) < 1e-12, "the session total keeps the sub-micro remainder");

  // A provider that reports a sub-micro cost increase is authoritative; its tokens are not re-estimated.
  db.setUsageRateTable(parseRateTable(rateDocument));
  const claude = snapshot({ id: "fraction", driver: "claude-code", config: { model: "claude-fable-5-1" }, tokensIn: 0, tokensOut: 0, costUsd: 0 });
  db.createSessionFromSnapshot(claude, "runner-1", 2_000);
  db.updateSessionFromSnapshot("fraction", { ...claude, tokensIn: 1000, costUsd: 0.0000002, seq: 1 }, 2_001);
  const fraction = db.queryUsageAggregation(localOwner(), { since: 0, through: 10_000, granularity: "hour" });
  assert.equal(fraction.byModel.find((row) => row.key === "claude-fable-5-1")!.costSource, "providerReported");
  assert.ok(Math.abs(db.getSession("fraction")!.costUsd - 0.0000002) < 1e-15, "the estimate ($0.005) must not replace the reported fraction");
});

// #3111: the same rate-priced records, ingested event-first or covered by a runner snapshot first.
const ratePricedRateDocument = {
  "claude-test-model": {
    input_cost_per_token: 0.000003, output_cost_per_token: 0.000015,
    cache_read_input_token_cost: 0.0000003, cache_creation_input_token_cost: 0.00000375,
    input_cost_per_token_above_200k_tokens: 0.000006, output_cost_per_token_above_200k_tokens: 0.0000225,
    cache_read_input_token_cost_above_200k_tokens: 0.0000006, cache_creation_input_token_cost_above_200k_tokens: 0.0000075,
  },
  "claude-small-model": {
    input_cost_per_token: 0.000001, output_cost_per_token: 0.000005,
    cache_read_input_token_cost: 0.0000001, cache_creation_input_token_cost: 0.00000125,
  },
  "gpt-test-codex": { input_cost_per_token: 0.000002, output_cost_per_token: 0.00001, cache_read_input_token_cost: 0.0000002 },
};
type UsagePayload = Extract<SessionEventPayload, { kind: "token_usage" }>;
const claudeRepublished = (model: string, inputTokens: number, outputTokens: number, cachedInputTokens: number,
  cacheCreationInputTokens: number): UsagePayload => ({
  kind: "token_usage", model, inputTokens, outputTokens, cachedInputTokens, cacheCreationInputTokens,
  pricingContext: { requestInputTokens: inputTokens + cachedInputTokens + cacheCreationInputTokens }, liveUsage: "republished",
});

/** Ingest `records` into a fresh session, either as events or behind a covering snapshot whose
 * totals the runner accrued from the same records. `entries: false` models a pre-v219 runner. */
function ingestRatePriced(
  order: "event" | "snapshot",
  driver: AgentDriverKind,
  model: string,
  records: UsagePayload[],
  options: { entries?: boolean; ratePricedStatus?: number } = {},
) {
  const db = withRunner();
  db.setUsageRateTable(parseRateTable(ratePricedRateDocument));
  const id = `rate-priced-${order}`;
  const base = snapshot({ id, driver, config: { model }, historyEpoch: 1, seq: 0 });
  db.createSessionFromSnapshot(base, "runner-1", 1_000);
  if (options.ratePricedStatus !== undefined) {
    db.raw().prepare("UPDATE usage_session_state SET rate_priced_status=? WHERE session_id=?").run(options.ratePricedStatus, id);
  }
  let ratePricedUsage: readonly RatePricedUsageTotal[] = [];
  for (const record of records) ratePricedUsage = accrueRatePricedUsage(ratePricedUsage, record)!;
  const covering = {
    ...base, seq: records.length,
    tokensIn: records.reduce((sum, record) => sum + (record.inputTokens ?? 0), 0),
    tokensOut: records.reduce((sum, record) => sum + (record.outputTokens ?? 0), 0),
    costUsd: records.reduce((sum, record) => sum + (record.costUsd ?? 0), 0),
    ...(records.some((record) => record.costIsEstimate) ? { costIsEstimate: true as const } : {}),
    ...(options.entries === false ? {} : { ratePricedUsage: [...ratePricedUsage] }),
  };
  const page = () => db.appendHydratedPage(id, { afterSeq: 0, historyEpoch: 1, eventEpoch: 0 },
    records.map((payload, index) => ({ seq: index + 1, ts: 2_000 + index, payload })));
  if (order === "event") {
    assert.equal(page().applied, true);
    db.updateSessionFromSnapshot(id, covering, 3_000);
  } else {
    db.updateSessionFromSnapshot(id, covering, 3_000);
    assert.equal(page().applied, true, "covered records replay into the timeline without accruing again");
  }
  return { db, id, usage: db.sessionUsageByModel(id), costUsd: db.getSession(id)!.costUsd };
}

test("a snapshot covering unseen rate-priced records books the cost and cache buckets of event-first ingestion", () => {
  const claude = [
    claudeRepublished("claude-test-model", 10, 5, 1_000, 200),
    claudeRepublished("claude-small-model", 20, 8, 3_000, 0),
    claudeRepublished("claude-test-model", 7, 3, 500, 50),
  ];
  const codex: UsagePayload[] = [
    { kind: "token_usage", model: "gpt-test-codex", inputTokens: 1_000, cachedInputTokens: 600, outputTokens: 100,
      reasoningOutputTokens: 40, pricingContext: { requestInputTokens: 1_000, serviceTier: "default" } },
    // A later update that only adds a previously absent cache count is normalized on its own.
    { kind: "token_usage", model: "gpt-test-codex", inputTokens: 2_000, outputTokens: 10,
      pricingContext: { requestInputTokens: 2_000, serviceTier: "default" } },
    { kind: "token_usage", model: "gpt-test-codex", inputTokens: 0, cachedInputTokens: 600,
      pricingContext: { requestInputTokens: 2_000, serviceTier: "default" } },
    // App Server child threads omit an ambiguous request size; Codex exec omits the context entirely.
    { kind: "token_usage", model: "gpt-test-codex", inputTokens: 500, cachedInputTokens: 400, outputTokens: 50,
      parentToolUseId: "child", independentUsage: true, pricingContext: { requestInputTokens: undefined, serviceTier: "default" } },
    { kind: "token_usage", model: "gpt-test-codex", inputTokens: 300, cachedInputTokens: 100, outputTokens: 20 },
  ];
  for (const [driver, model, records] of [
    ["claude-code", "claude-test-model", claude],
    ["codex-app-server", "gpt-test-codex", codex],
  ] as const) {
    const eventFirst = ingestRatePriced("event", driver, model, [...records]);
    const snapshotFirst = ingestRatePriced("snapshot", driver, model, [...records]);
    assert.ok(eventFirst.usage.totals.cachedInputTokens > 0 && eventFirst.usage.totals.costUsd > 0);
    assert.equal(eventFirst.usage.totals.costSource, "modelPriced");
    assert.deepEqual(snapshotFirst.usage.totals, eventFirst.usage.totals, `${driver} session ledger`);
    assert.deepEqual(snapshotFirst.usage.byModel, eventFirst.usage.byModel, `${driver} per-model ledger`);
    assert.equal(snapshotFirst.costUsd, eventFirst.costUsd, `${driver} session cost`);

    // A pre-v219 runner's flat totals still price the catch-up as uncached input, as before.
    const legacy = ingestRatePriced("snapshot", driver, model, [...records], { entries: false });
    assert.equal(legacy.usage.totals.cachedInputTokens, 0);
    assert.notEqual(legacy.costUsd, eventFirst.costUsd);
  }
  // CR-4.1's record: 10 input, 5 output, 1,000 cache-read and 200 cache-write tokens.
  const record = [claudeRepublished("claude-test-model", 10, 5, 1_000, 200)];
  const exact = 10 * 0.000003 + 5 * 0.000015 + 1_000 * 0.0000003 + 200 * 0.00000375;
  assert.ok(Math.abs(ingestRatePriced("snapshot", "claude-code", "claude-test-model", record).costUsd - exact) < 1e-12);
  assert.ok(ingestRatePriced("snapshot", "claude-code", "claude-test-model", record, { entries: false }).costUsd < exact / 5,
    "flat totals under-count a cache-heavy Claude record");
  // Codex input includes cache reads, so flat totals over-count a cache-heavy Codex record instead.
  const codexRecord = [codex[0]!];
  assert.ok(ingestRatePriced("snapshot", "codex-app-server", "gpt-test-codex", codexRecord, { entries: false }).costUsd >
    ingestRatePriced("event", "codex-app-server", "gpt-test-codex", codexRecord).costUsd);
});

test("a snapshot residual whose request-size tier cannot be reconstructed is booked unpriced", () => {
  // Both records share a pricing key, but one request crossed the 200k long-context threshold.
  const records = [
    claudeRepublished("claude-test-model", 10, 5, 1_000, 200),
    claudeRepublished("claude-test-model", 10, 5, 240_000, 0),
  ];
  const eventFirst = ingestRatePriced("event", "claude-code", "claude-test-model", records);
  const snapshotFirst = ingestRatePriced("snapshot", "claude-code", "claude-test-model", records);
  assert.equal(eventFirst.usage.totals.costSource, "modelPriced");
  assert.equal(snapshotFirst.usage.totals.costSource, "unpriced");
  assert.equal(snapshotFirst.usage.totals.unpricedRecords, 1);
  assert.equal(snapshotFirst.costUsd, 0, "never priced at the lower standard rate");
  assert.equal(snapshotFirst.usage.totals.cachedInputTokens, eventFirst.usage.totals.cachedInputTokens);
  assert.equal(snapshotFirst.usage.totals.cacheCreationTokens, eventFirst.usage.totals.cacheCreationTokens);

  // A range wholly above the threshold reconstructs the long-context tier exactly.
  const longContext = [claudeRepublished("claude-test-model", 10, 5, 240_000, 0), claudeRepublished("claude-test-model", 4, 2, 300_000, 0)];
  assert.deepEqual(ingestRatePriced("snapshot", "claude-code", "claude-test-model", longContext).usage.totals,
    ingestRatePriced("event", "claude-code", "claude-test-model", longContext).usage.totals);
});

test("records with a provider-reported cost keep flat snapshot catch-up beside exact rate-priced residuals", () => {
  const records: UsagePayload[] = [
    { kind: "token_usage", model: "claude-test-model", inputTokens: 40, outputTokens: 20, cachedInputTokens: 900,
      costUsd: 0.25, costIsEstimate: true },
    claudeRepublished("claude-test-model", 10, 5, 1_000, 200),
  ];
  const eventFirst = ingestRatePriced("event", "claude-code", "claude-test-model", records);
  const snapshotFirst = ingestRatePriced("snapshot", "claude-code", "claude-test-model", records);
  assert.ok(Math.abs(snapshotFirst.costUsd - eventFirst.costUsd) < 1e-12);
  assert.deepEqual(
    [snapshotFirst.usage.totals.inputTokens, snapshotFirst.usage.totals.outputTokens],
    [eventFirst.usage.totals.inputTokens, eventFirst.usage.totals.outputTokens],
  );
  // The provider-costed record's tokens arrive flat, as before; only its cache reads are unknown.
  assert.equal(snapshotFirst.usage.totals.cachedInputTokens, 1_000);
  assert.equal(snapshotFirst.usage.totals.cacheCreationTokens, 200);
});

test("a ledger that predates per-key counting keeps flat snapshot catch-up and never double counts", () => {
  const first = claudeRepublished("claude-test-model", 10, 5, 1_000, 200);
  const flat = ingestRatePriced("snapshot", "claude-code", "claude-test-model", [first], { entries: false });
  const incomplete = ingestRatePriced("snapshot", "claude-code", "claude-test-model", [first], { ratePricedStatus: 1 });
  assert.deepEqual(incomplete.usage.totals, flat.usage.totals, "incomplete counts price exactly as a pre-v219 snapshot");
  const { db, id } = incomplete;
  const second = claudeRepublished("claude-test-model", 7, 3, 500, 50);
  const entries = accrueRatePricedUsage(accrueRatePricedUsage([], first)!, second)!;
  const base = snapshot({ id, driver: "claude-code", config: { model: "claude-test-model" }, historyEpoch: 1, seq: 2 });
  db.updateSessionFromSnapshot(id, { ...base, tokensIn: 17, tokensOut: 8, ratePricedUsage: [...entries] }, 4_000);
  db.updateSessionFromSnapshot(id, { ...base, tokensIn: 17, tokensOut: 8, ratePricedUsage: [...entries] }, 5_000);
  const totals = db.sessionUsageByModel(id).totals;
  assert.deepEqual([totals.inputTokens, totals.outputTokens, totals.cachedInputTokens], [17, 8, 0]);
  assert.equal(db.raw().prepare("SELECT rate_priced_status AS s FROM usage_session_state WHERE session_id=?").get(id)!.s, 1);
});

test("malformed snapshot entries fall back to flat totals", () => {
  const record = claudeRepublished("claude-test-model", 10, 5, 1_000, 200);
  const db = withRunner();
  db.setUsageRateTable(parseRateTable(ratePricedRateDocument));
  db.createSessionFromSnapshot(snapshot({ id: "bad", driver: "claude-code", config: { model: "claude-test-model" }, historyEpoch: 1,
    seq: 1, tokensIn: 10, tokensOut: 5,
    ratePricedUsage: [{ ...accrueRatePricedUsage([], record)![0]!, cachedInputTokens: -1 }] }), "runner-1", 1_000);
  const usage = db.sessionUsageByModel("bad").totals;
  assert.deepEqual([usage.inputTokens, usage.cachedInputTokens], [10, 0]);
  // The flat fallback booked that record, so the next valid entries are a baseline, not a residual.
  db.updateSessionFromSnapshot("bad", snapshot({ id: "bad", driver: "claude-code", config: { model: "claude-test-model" },
    historyEpoch: 1, seq: 1, tokensIn: 10, tokensOut: 5, ratePricedUsage: [...accrueRatePricedUsage([], record)!] }), 2_000);
  assert.deepEqual(db.sessionUsageByModel("bad").totals, usage);
});

test("service tiers price identically in both orders, including padded and empty tiers", () => {
  for (const serviceTier of [" standard ", "", "priority", "standard"]) {
    const records: UsagePayload[] = [{ ...claudeRepublished("claude-small-model", 10, 5, 1_000, 200),
      pricingContext: { requestInputTokens: 1_210, serviceTier } }];
    const eventFirst = ingestRatePriced("event", "claude-code", "claude-small-model", records);
    const snapshotFirst = ingestRatePriced("snapshot", "claude-code", "claude-small-model", records);
    assert.deepEqual(snapshotFirst.usage.totals, eventFirst.usage.totals, JSON.stringify(serviceTier));
    assert.equal(snapshotFirst.costUsd, eventFirst.costUsd, JSON.stringify(serviceTier));
  }
});

test("a runner rotating pricing keys cannot grow the per-key ledger without bound", () => {
  const db = withRunner();
  db.setUsageRateTable(parseRateTable(ratePricedRateDocument));
  const base = snapshot({ id: "rotating", driver: "codex-app-server", config: { model: "gpt-test-codex" }, historyEpoch: 1 });
  db.createSessionFromSnapshot(base, "runner-1", 1_000);
  let tokensIn = 0;
  for (let batch = 0; batch < 3; batch++) {
    const entries = Array.from({ length: 32 }, (_, index) => ({ model: `rotating-${batch}-${index}`, inputTokens: 1, netInputTokens: 1,
      outputTokens: 0, cachedInputTokens: 0, cacheCreationInputTokens: 0, reasoningOutputTokens: 0 }));
    tokensIn += 32;
    db.updateSessionFromSnapshot("rotating", { ...base, seq: batch + 1, tokensIn, ratePricedUsage: entries }, 2_000 + batch);
  }
  const rows = (db.raw().prepare("SELECT COUNT(*) AS n FROM usage_session_rate_priced WHERE session_id='rotating'").get() as { n: number }).n;
  assert.equal(rows, 64);
  assert.equal(db.raw().prepare("SELECT rate_priced_status AS s FROM usage_session_state WHERE session_id='rotating'").get()!.s, 1);
  assert.equal(db.sessionUsageByModel("rotating").totals.inputTokens, 96, "the abandoned batch still books its flat residual");
});

test("a v219 runner's registration snapshot books nothing before its buffered events and negotiated snapshot", () => {
  const record = claudeRepublished("claude-test-model", 10, 5, 1_000, 200);
  const entries = [...accrueRatePricedUsage([], record)!];
  const book = (protocolVersion: number | null) => {
    const db = ControlPlaneDb.open(":memory:");
    db.registerRunner(meta(), 500, protocolVersion);
    db.setUsageRateTable(parseRateTable(ratePricedRateDocument));
    const base = snapshot({ id: "buffered", driver: "claude-code", config: { model: "claude-test-model" }, historyEpoch: 1 });
    db.createSessionFromSnapshot(base, "runner-1", 1_000);
    // Registration: pre-negotiation, so seq 0 and no history epoch, but cumulative totals.
    db.updateSessionsFromSnapshots([{ ...base, seq: 0, historyEpoch: undefined, tokensIn: 10, tokensOut: 5, ratePricedUsage: entries }], 2_000);
    // The runner then flushes its buffered event and publishes its negotiated snapshot.
    db.appendHydratedPage("buffered", { afterSeq: 0, historyEpoch: 1, eventEpoch: 0 }, [{ seq: 1, ts: 3_000, payload: record }]);
    db.updateSessionFromSnapshot("buffered", { ...base, seq: 1, tokensIn: 10, tokensOut: 5, ratePricedUsage: entries }, 4_000);
    return db.sessionUsageByModel("buffered").totals;
  };
  const eventFirst = ingestRatePriced("event", "claude-code", "claude-test-model", [record]).usage.totals;
  assert.deepEqual(book(PROTOCOL_VERSION), eventFirst);
  assert.equal(book(218).inputTokens, 20, "an older runner's registration keeps today's flat catch-up");
});

test("cost the runner already acknowledged is not charged again for its rate-priced residual", () => {
  const record = claudeRepublished("claude-test-model", 10, 5, 1_000, 200);
  const eventFirst = ingestRatePriced("event", "claude-code", "claude-test-model", [record]);
  const acknowledged = eventFirst.costUsd;
  // A restored or new control plane: the runner's cost is the acknowledged price of that record.
  const db = withRunner();
  db.setUsageRateTable(parseRateTable(ratePricedRateDocument));
  db.createSessionFromSnapshot(snapshot({ id: "restored", driver: "claude-code", config: { model: "claude-test-model" },
    historyEpoch: 1, seq: 1, tokensIn: 10, tokensOut: 5, costUsd: acknowledged, acknowledgedCostUsd: acknowledged,
    ratePricedUsage: [...accrueRatePricedUsage([], record)!] }), "runner-1", 1_000);
  const restored = db.sessionUsageByModel("restored").totals;
  assert.equal(db.getSession("restored")!.costUsd, acknowledged);
  assert.deepEqual([restored.cachedInputTokens, restored.cacheCreationTokens], [1_000, 200]);

  // Beside missing provider-costed tokens the split is unknowable: never twice, and flagged.
  const mixed = withRunner();
  mixed.setUsageRateTable(parseRateTable(ratePricedRateDocument));
  mixed.createSessionFromSnapshot(snapshot({ id: "mixed", driver: "claude-code", config: { model: "claude-test-model" },
    historyEpoch: 1, seq: 2, tokensIn: 50, tokensOut: 25, costUsd: acknowledged + 0.25, acknowledgedCostUsd: acknowledged,
    costIsEstimate: true, ratePricedUsage: [...accrueRatePricedUsage([], record)!] }), "runner-1", 1_000);
  assert.ok(Math.abs(mixed.getSession("mixed")!.costUsd - (acknowledged + 0.25)) < 1e-12);
  assert.equal(mixed.sessionUsageByModel("mixed").totals.costSource, "unpriced");

  // The residual keeps its cost under the model that produced it, even when the session moved on.
  const moved = withRunner();
  moved.setUsageRateTable(parseRateTable(ratePricedRateDocument));
  moved.createSessionFromSnapshot(snapshot({ id: "moved", driver: "claude-code", config: { model: "claude-small-model" },
    historyEpoch: 1, seq: 1, tokensIn: 10, tokensOut: 5, costUsd: acknowledged, acknowledgedCostUsd: acknowledged,
    ratePricedUsage: [...accrueRatePricedUsage([], record)!] }), "runner-1", 1_000);
  assert.deepEqual(moved.sessionUsageByModel("moved").byModel, eventFirst.usage.byModel);

  // Sub-micro acknowledged cost is absorbed exactly, not once per remainder.
  const cheap = [{ kind: "token_usage" as const, model: "cheap-model", inputTokens: 1 }];
  const cheapTable = parseRateTable({ "cheap-model": { input_cost_per_token: 0.00000015, output_cost_per_token: 0 } });
  const fraction = withRunner();
  fraction.setUsageRateTable(cheapTable);
  fraction.createSessionFromSnapshot(snapshot({ id: "fraction", driver: "codex-app-server", config: { model: "cheap-model" },
    historyEpoch: 1, seq: 1, tokensIn: 1, costUsd: 0.00000015, acknowledgedCostUsd: 0.00000015,
    ratePricedUsage: [...accrueRatePricedUsage([], cheap[0]!)!] }), "runner-1", 1_000);
  assert.ok(Math.abs(fraction.getSession("fraction")!.costUsd - 0.00000015) < 1e-15);
});

test("flat catch-up without entries leaves the per-key counts incomplete", () => {
  const record = claudeRepublished("claude-test-model", 10, 5, 1_000, 200);
  const db = withRunner();
  db.setUsageRateTable(parseRateTable(ratePricedRateDocument));
  const base = snapshot({ id: "downgraded", driver: "claude-code", config: { model: "claude-test-model" }, historyEpoch: 1 });
  db.createSessionFromSnapshot(base, "runner-1", 1_000);
  db.updateSessionFromSnapshot("downgraded", { ...base, seq: 1, tokensIn: 10, tokensOut: 5 }, 2_000);
  const flat = db.sessionUsageByModel("downgraded").totals;
  db.updateSessionFromSnapshot("downgraded", { ...base, seq: 1, tokensIn: 10, tokensOut: 5,
    ratePricedUsage: [...accrueRatePricedUsage([], record)!] }, 3_000);
  assert.deepEqual(db.sessionUsageByModel("downgraded").totals, flat);
  assert.equal(db.raw().prepare("SELECT rate_priced_status AS s FROM usage_session_state WHERE session_id='downgraded'").get()!.s, 1);
});

test("existing usage ledgers are marked incomplete on upgrade", () => {
  const temp = mkdtempSync(join(tmpdir(), "wollipog-rate-priced-"));
  const location = join(temp, "control-plane.db");
  try {
    let db = ControlPlaneDb.open(location);
    db.registerRunner(meta(), 500);
    db.createSession(newSession({ driver: "claude-code", config: { model: "claude-test-model" } }));
    db.appendEvent("sess-1", { kind: "token_usage", inputTokens: 10, outputTokens: 2 }, 1_000, { accrueUsage: true });
    assert.equal(db.raw().prepare("SELECT rate_priced_status AS s FROM usage_session_state").get()!.s, 0);
    db.close();
    const raw = new DatabaseSync(location);
    raw.exec("ALTER TABLE usage_session_state DROP COLUMN rate_priced_status");
    raw.close();
    db = ControlPlaneDb.open(location);
    assert.equal(db.raw().prepare("SELECT rate_priced_status AS s FROM usage_session_state").get()!.s, 1);
    db.close();
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test("usage aggregation splits each time bucket per driver for stacked series", () => {
  const db = withRunner();
  db.createSession(newSession({ id: "claude", driver: "claude-code", config: { model: "claude-fable-5-1" } }));
  db.createSession(newSession({ id: "codex", driver: "codex-app-server", config: { model: "gpt-5.5-codex" } }));
  db.appendEvent("claude", { kind: "token_usage", inputTokens: 10, outputTokens: 1, costUsd: 0.1 }, 3_600_100, { accrueUsage: true });
  db.appendEvent("codex", { kind: "token_usage", inputTokens: 20, outputTokens: 2 }, 3_600_200, { accrueUsage: true });
  db.appendEvent("codex", { kind: "token_usage", inputTokens: 5, outputTokens: 1 }, 7_200_100, { accrueUsage: true });
  const usage = db.queryUsageAggregation(localOwner(), { since: 0, through: 10_000_000, granularity: "hour" });
  assert.deepEqual(
    usage.seriesByDriver.map((row) => [row.bucketTs, row.driver, row.inputTokens]),
    [[7_200_000, "codex-app-server", 5], [3_600_000, "claude-code", 10], [3_600_000, "codex-app-server", 20]],
    "newest bucket first, drivers alphabetical within a bucket",
  );
  assert.equal(usage.seriesByDriver[1]!.costUsd, 0.1);
  assert.equal(usage.seriesByDriver[2]!.costSource, "unpriced");
  assert.deepEqual(usage.series.map((row) => [row.bucketTs, row.inputTokens]), [[7_200_000, 5], [3_600_000, 30]]);
  // Processed tokens are derived per row with the driver's semantics, so they add up exactly across
  // every grouping level instead of being re-derived from mixed aggregates.
  assert.deepEqual(usage.seriesByDriver.map((row) => row.processedTokens), [6, 11, 22]);
  assert.deepEqual(usage.series.map((row) => row.processedTokens), [6, 33]);
  assert.equal(usage.totals.processedTokens, 39);
  assert.equal(usage.byDriver.reduce((sum, row) => sum + row.processedTokens, 0), 39);
});

test("the per-session per-model ledger attributes each record to the model that produced it", () => {
  const db = withRunner();
  db.setUsageRateTable(parseRateTable(rateDocument));
  db.createSession(newSession({ driver: "claude-code", config: { model: "claude-fable-5-1" } }));
  db.appendEvent("sess-1", { kind: "token_usage", inputTokens: 100, cachedInputTokens: 1000, outputTokens: 10, costUsd: 0.5, model: "claude-fable-5-1" }, 3_600_100, { accrueUsage: true });
  // A v104 runner names the model on the record; a mid-session switch lands on the new one even
  // though the session row still says claude-fable-5-1.
  db.appendEvent("sess-1", { kind: "token_usage", inputTokens: 50, outputTokens: 5, model: "gpt-5.5-codex" }, 3_600_200, { accrueUsage: true });
  // A pre-v104 record names no model and falls back to the session's resolved model.
  db.appendEvent("sess-1", { kind: "token_usage", inputTokens: 20, outputTokens: 2, costUsd: 0.1 }, 3_600_300, { accrueUsage: true });

  const usage = db.sessionUsageByModel("sess-1");
  assert.deepEqual(usage.byModel.map((row) => [row.model, row.inputTokens, row.costUsd, row.costSource, row.processedTokens]), [
    ["claude-fable-5-1", 120, 0.6, "providerReported", 1132],
    ["gpt-5.5-codex", 50, 0.00015, "modelPriced", 55],
  ]);
  assert.equal(usage.totals.inputTokens, 170);
  assert.equal(usage.totals.costUsd, 0.60015);
  assert.equal(usage.totals.processedTokens, 1187);
  assert.equal(db.getSession("sess-1")!.costUsd, 0.60015, "the session total and the per-model ledger move together");

  const aggregate = db.queryUsageAggregation(localOwner(), { since: 0, through: 10_000_000, granularity: "hour" });
  assert.deepEqual(aggregate.byModel.map((row) => [row.key, row.inputTokens]), [["claude-fable-5-1", 120], ["gpt-5.5-codex", 50]], "the fleet buckets key on the same attribution");
  assert.deepEqual(db.sessionUsageByModel("missing"), { totals: { ...usage.totals, inputTokens: 0, outputTokens: 0, costUsd: 0, uncachedInputTokens: 0, cachedInputTokens: 0, cacheCreationTokens: 0, reasoningTokens: 0, cacheSavingsUsd: 0, costSource: "unpriced", unpricedRecords: 0, processedTokens: 0 }, byModel: [] });
});

test("per-user cost windows and the daily budget read the owner-scoped buckets in UTC days", () => {
  const db = withRunner();
  const now = Date.UTC(2026, 8, 3, 15);
  db.createSession(newSession({ driver: "claude-code", config: { model: "claude-fable-5-1" } }));
  db.raw().prepare("UPDATE session_ownership SET owner_kind='user', owner_id='usr_local_owner' WHERE session_id='sess-1'").run();
  db.appendEvent("sess-1", { kind: "token_usage", inputTokens: 1, costUsd: 1.5 }, now - 3_600_000, { accrueUsage: true });
  db.appendEvent("sess-1", { kind: "token_usage", inputTokens: 1, costUsd: 4 }, now - 3 * 86_400_000, { accrueUsage: true });
  db.appendEvent("sess-1", { kind: "token_usage", inputTokens: 1, costUsd: 8 }, now - 20 * 86_400_000, { accrueUsage: true });
  db.appendEvent("sess-1", { kind: "token_usage", inputTokens: 1, costUsd: 16 }, now - 40 * 86_400_000, { accrueUsage: true });

  assert.deepEqual(db.getUsageDailyBudget("org_personal"), { perUserUsd: null, updatedAt: null });
  const windows = db.userCostWindows("org_personal", "usr_local_owner", now);
  assert.equal(windows.todayUsd, 1.5);
  assert.equal(windows.last7DaysUsd, 5.5);
  assert.equal(windows.last30DaysUsd, 13.5, "the 40-day-old cost is outside every window");
  assert.equal(windows.dailyBudgetUsd, null);

  db.setUsageDailyBudget("org_personal", 20, now);
  assert.equal(db.userCostWindows("org_personal", "usr_local_owner", now).dailyBudgetUsd, 20);
  assert.deepEqual(db.listUserCostWindows("org_personal", now).map((row) => [row.userId, row.todayUsd]), [["usr_local_owner", 1.5]]);
  assert.deepEqual(db.sessionOwnerUser("sess-1"), { organizationId: "org_personal", userId: "usr_local_owner" });
  assert.equal(db.userCostWindows("org_personal", "usr_local_owner", now).todayEstimateUsd, undefined, "no turn is running");

  // A running turn's open estimate is what the daily-budget gate adds to today's settled spend
  // (#3196), so the windows carry it beside the settled figure while a budget is set.
  db.raw().prepare("UPDATE sessions SET status='running', live_cost_usd=2.25, live_settling=0, live_observed_at=? WHERE id='sess-1'").run(now - 60_000);
  assert.equal(db.userCostWindows("org_personal", "usr_local_owner", now).todayEstimateUsd, 2.25);
  assert.deepEqual(db.listUserCostWindows("org_personal", now).map((row) => [row.todayUsd, row.todayEstimateUsd]), [[1.5, 2.25]],
    "the settled figure stays settled; the estimate is its own field");
  db.setUsageDailyBudget("org_personal", null, now);
  assert.equal(db.listUserCostWindows("org_personal", now)[0]!.todayEstimateUsd, undefined, "without a budget there is nothing to gate");
  db.setUsageDailyBudget("org_personal", 20, now);

  // Someone with no settled usage at all, whose first turn is running: the gate already counts its
  // estimate, so the table lists them, ahead of a person whose settled spend today is lower.
  db.createSession(newSession({ id: "sess-2", driver: "claude-code", config: { model: "claude-fable-5-1" } }));
  db.raw().prepare("UPDATE session_ownership SET owner_kind='user', owner_id='usr_first_turn' WHERE session_id='sess-2'").run();
  db.raw().prepare("UPDATE sessions SET status='running', live_cost_usd=21, live_settling=0, live_observed_at=? WHERE id='sess-2'").run(now - 60_000);
  assert.deepEqual(db.listUserCostWindows("org_personal", now).map((row) => [row.userId, row.todayUsd, row.todayEstimateUsd ?? 0, row.last30DaysUsd]), [
    ["usr_first_turn", 0, 21, 0],
    ["usr_local_owner", 1.5, 2.25, 13.5],
  ]);
  // A turn the day before is not today's spend, and a settling window is already in the ledger.
  db.raw().prepare("UPDATE sessions SET live_observed_at=? WHERE id='sess-2'").run(now - 86_400_000);
  assert.deepEqual(db.listUserCostWindows("org_personal", now).map((row) => row.userId), ["usr_local_owner"]);
  db.raw().prepare("UPDATE sessions SET live_observed_at=?, live_settling=1 WHERE id='sess-2'").run(now - 60_000);
  assert.deepEqual(db.listUserCostWindows("org_personal", now).map((row) => row.userId), ["usr_local_owner"]);
  db.setUsageDailyBudget("org_personal", null, now);
  db.raw().prepare("UPDATE sessions SET live_settling=0 WHERE id='sess-2'").run();
  assert.deepEqual(db.listUserCostWindows("org_personal", now).map((row) => row.userId), ["usr_local_owner"],
    "without a budget the table lists settled usage only");
  db.setUsageDailyBudget("org_personal", 20, now);
  db.raw().prepare("UPDATE sessions SET status='idle', live_cost_usd=0, live_observed_at=NULL WHERE id IN ('sess-1','sess-2')").run();

  // Shorten hourly retention so the 3-day and 20-day samples roll into daily buckets, then the
  // windows must read them from usage_daily rather than lose them.
  db.setUsageRetentionPolicy("org_personal", { hourlyDays: 1, dailyDays: 30 }, now);
  db.maintainUsageAggregation(now);
  assert.equal(db.raw().prepare("SELECT COUNT(*) AS n FROM usage_daily").get()!.n, 2, "two samples rolled into days");
  assert.equal(db.userCostWindows("org_personal", "usr_local_owner", now).last7DaysUsd, 5.5, "a rolled-up day inside the window still counts");
  assert.equal(db.userCostWindows("org_personal", "usr_local_owner", now).last30DaysUsd, 13.5);
  assert.deepEqual(db.listUserCostWindows("org_personal", now).map((row) => [row.todayUsd, row.last7DaysUsd, row.last30DaysUsd]), [[1.5, 5.5, 13.5]]);
  db.setUsageDailyBudget("org_personal", null, now + 1);
  assert.equal(db.getUsageDailyBudget("org_personal").perUserUsd, null);
});

test("a budgeted session whose usage cannot be priced reads as unpriced until a record is priced", () => {
  const db = withRunner();
  db.createSession(newSession({ driver: "codex-app-server", config: { model: "gpt-5.5-codex" } }));
  assert.equal(db.sessionUsageUnpriced("sess-1"), false, "no usage yet is not unpriced");
  db.appendEvent("sess-1", { kind: "token_usage", inputTokens: 50, outputTokens: 5 }, 3_600_100, { accrueUsage: true });
  assert.equal(db.sessionUsageUnpriced("sess-1"), true);
  db.setUsageRateTable(parseRateTable(rateDocument));
  db.appendEvent("sess-1", { kind: "token_usage", inputTokens: 50, outputTokens: 5 }, 3_600_200, { accrueUsage: true });
  assert.equal(db.sessionUsageUnpriced("sess-1"), false, "one priced record makes the cost a real lower bound");

  db.updateSessionCostCheckpoints("sess-1", [1, 2.5], 3_600_300);
  assert.deepEqual(db.getSession("sess-1")!.costCheckpointsUsd, [1, 2.5]);
  db.approveSessionCostCheckpoint("sess-1", 1, 3_600_400);
  db.approveSessionCostCheckpoint("sess-1", 0.5, 3_600_500);
  assert.equal(db.getSession("sess-1")!.costCheckpointApprovedUsd, 1, "approval never moves backwards");
  db.updateSessionCostCheckpoints("sess-1", null, 3_600_600);
  assert.equal(db.getSession("sess-1")!.costCheckpointsUsd, null);
  assert.equal(db.getSession("sess-1")!.costCheckpointApprovedUsd, null, "clearing the checkpoints forgets the approval");
  db.acknowledgeSessionCostUnpriced("sess-1", 3_600_700);
  assert.equal(db.getSession("sess-1")!.costUnpricedAcknowledged, true);
});

test("session role is persisted explicitly and backfilled for existing Orchestrators without broadening them", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-session-role-migration-"));
  const path = join(root, "control-plane.db");
  try {
    const initial = ControlPlaneDb.open(path);
    initial.registerRunner(meta(), 500);
    initial.createSession({ ...newSession(), id: "legacy", config: { permissionMode: "orchestrator" } });
    initial.createSession({ ...newSession(), id: "plain", config: { permissionMode: "acceptEdits" } });
    initial.close();

    const legacy = new DatabaseSync(path);
    // Drop schema objects referencing session_role before simulating a pre-column database.
    legacy.exec("DROP INDEX IF EXISTS idx_sessions_live_orchestrator_campaigns;");
    legacy.exec("DROP TRIGGER IF EXISTS historical_policy_placement;");
    legacy.exec("ALTER TABLE sessions DROP COLUMN session_role");
    legacy.close();

    const upgraded = ControlPlaneDb.open(path);
    assert.equal(upgraded.getSession("legacy")?.role, "orchestrator");
    assert.equal(upgraded.getSession("legacy")?.permissionMode, "orchestrator",
      "migration keeps the coupled preset, so provider policy and isolation are unchanged");
    assert.equal(upgraded.getSession("plain")?.role, "normal");
    assert.deepEqual(
      upgraded.raw().prepare("SELECT id, session_role FROM sessions ORDER BY id").all().map((row) => ({ ...row })),
      [{ id: "legacy", session_role: "orchestrator" }, { id: "plain", session_role: null }],
      "only Orchestrators are backfilled; other rows resolve through the legacy value on read",
    );
    upgraded.createSession({ ...newSession(), id: "independent", role: "orchestrator", config: { permissionMode: "acceptEdits" } });
    const independent = upgraded.getSession("independent");
    assert.equal(independent?.role, "orchestrator");
    assert.equal(independent?.permissionMode, "acceptEdits", "the role does not overwrite the provider permission mode");
    assert.equal(upgraded.getSession("plain")?.role, "normal");
    upgraded.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("existing campaigns migrate to the Integration Isolation their current launch already has", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-integration-isolation-migration-"));
  const path = join(root, "cp.db");
  let db: ControlPlaneDb | undefined;
  try {
    db = ControlPlaneDb.open(path);
    db.registerRunner(meta(), 500);
    // A coupled-preset campaign and an additive one, created the way each shape records itself.
    db.createSession(newSession({ id: "preset", config: { permissionMode: "orchestrator" } }));
    db.createSession(newSession({ id: "additive", config: { permissionMode: "default" } }));
    // The case that makes the derivation ORDER matter: a NON-strict coupled preset. Its stored
    // `strictProjectIsolation` is false, but the preset still replaces the whole provider surface,
    // so it launches without integrations. Reading strictness first would report it as `false`.
    db.createSession(newSession({ id: "preset-non-strict", config: { permissionMode: "orchestrator" } }));
    const policy = (strictProjectIsolation: boolean): OrchestratorCampaignPolicy =>
      resolveOrchestratorCampaignPolicy(
        { ...structuredClone(DEFAULT_ORCHESTRATOR_DEFAULTS),
          execution: { strictProjectIsolation, integrationIsolation: false } },
        "user_default",
      );
    for (const [id, strict] of [
      ["preset", true], ["additive", false], ["preset-non-strict", false],
    ] as const) {
      db.raw().prepare("UPDATE sessions SET orchestrator_policy=? WHERE id=?")
        .run(JSON.stringify(policy(strict)), id);
    }
    const userId = db.localIdentityContext().userId;
    db.setOrchestratorDefaults(userId, {
      ...structuredClone(DEFAULT_ORCHESTRATOR_DEFAULTS),
      execution: { strictProjectIsolation: false, integrationIsolation: true },
    }, 900);
    db.close();
    db = undefined;

    // Reopen as a pre-v164 database: strip the settings column and the stored policy field.
    const legacy = new DatabaseSync(path);
    legacy.exec("ALTER TABLE orchestrator_settings DROP COLUMN integration_isolation");
    for (const id of ["preset", "additive", "preset-non-strict"]) {
      const row = legacy.prepare("SELECT orchestrator_policy FROM sessions WHERE id=?")
        .get(id) as { orchestrator_policy: string };
      const stored = JSON.parse(row.orchestrator_policy);
      delete stored.execution.integrationIsolation;
      delete stored.sources.execution.integrationIsolation;
      legacy.prepare("UPDATE sessions SET orchestrator_policy=? WHERE id=?")
        .run(JSON.stringify(stored), id);
    }
    legacy.close();

    assert.doesNotThrow(() => { db = ControlPlaneDb.open(path); },
      "a pre-v164 database must still open");
    // A coupled-preset launch replaces the whole provider surface, so it already runs without
    // integrations; an additive one keeps them. Both keep the launch they had.
    const preset = db!.sessionOrchestratorPolicy("preset")!;
    assert.equal(preset.execution.integrationIsolation, true);
    assert.equal(preset.sources.execution.integrationIsolation, "legacy_session");
    assert.equal(preset.execution.strictProjectIsolation, true,
      "the boundary policy is untouched by the migration");
    const nonStrictPreset = db!.sessionOrchestratorPolicy("preset-non-strict")!;
    assert.equal(nonStrictPreset.execution.integrationIsolation, true,
      "the preset permission mode is read BEFORE strictness: a non-strict preset still removed integrations");
    assert.equal(nonStrictPreset.execution.strictProjectIsolation, false,
      "and its project boundary is untouched by the migration");
    const additive = db!.sessionOrchestratorPolicy("additive")!;
    assert.equal(additive.execution.integrationIsolation, false);
    assert.equal(additive.sources.execution.integrationIsolation, "legacy_session");
    assert.equal(additive.execution.strictProjectIsolation, false);
    // The user-default column is restored at the conservative system default, not at the value the
    // pre-migration row happened to hold.
    assert.equal(db!.getOrchestratorDefaults(userId)?.defaults.execution.integrationIsolation, false);
  } finally {
    db?.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("the campaign event table admits child_blocked without reusing a sequence a cursor has passed (#1650)", () => {
  const dir = mkdtempSync(join(tmpdir(), "wollipog-campaign-events-"));
  const path = join(dir, "control-plane.db");
  try {
    ControlPlaneDb.open(path).close();
    // The table as it was before `child_blocked`, with a pruned tail: its AUTOINCREMENT high-water
    // mark (3) is above every surviving row.
    const legacy = new DatabaseSync(path);
    // The fixture names a campaign without creating one; only the event table is under test.
    legacy.exec("PRAGMA foreign_keys=OFF");
    legacy.exec(`
      DROP TABLE orchestrator_campaign_events;
      CREATE TABLE orchestrator_campaign_events (
        seq                 INTEGER PRIMARY KEY AUTOINCREMENT,
        event_id            TEXT NOT NULL UNIQUE,
        campaign_session_id TEXT NOT NULL,
        kind                TEXT NOT NULL CHECK (kind IN
                             ('request_actionable','request_resolved','child_ready','human_blockers_cleared')),
        subject_session_id  TEXT,
        occurrence_id       TEXT,
        subject_status      TEXT,
        created_at          INTEGER NOT NULL,
        FOREIGN KEY (campaign_session_id) REFERENCES sessions(id) ON DELETE CASCADE,
        FOREIGN KEY (subject_session_id) REFERENCES sessions(id) ON DELETE CASCADE
      );
      CREATE INDEX idx_orchestrator_campaign_events_pending ON orchestrator_campaign_events(campaign_session_id, seq);
    `);
    const insert = (database: DatabaseSync, eventId: string, kind: string) => database.prepare(
      "INSERT INTO orchestrator_campaign_events (event_id,campaign_session_id,kind,created_at) VALUES (?,?,?,1)",
    ).run(eventId, "s_campaign", kind);
    insert(legacy, "child-ready:a", "child_ready");
    insert(legacy, "request-actionable:b", "request_actionable");
    insert(legacy, "child-ready:c", "child_ready");
    legacy.exec("DELETE FROM orchestrator_campaign_events WHERE seq=3");
    assert.throws(() => insert(legacy, "child-blocked:early", "child_blocked"), /CHECK constraint/u);
    legacy.close();

    ControlPlaneDb.open(path).close();
    const migrated = new DatabaseSync(path);
    migrated.exec("PRAGMA foreign_keys=OFF");
    assert.deepEqual(migrated.prepare("SELECT seq, event_id FROM orchestrator_campaign_events ORDER BY seq").all()
      .map((row) => ({ ...row })), [
      { seq: 1, event_id: "child-ready:a" },
      { seq: 2, event_id: "request-actionable:b" },
    ], "every surviving event keeps the sequence number a cursor may already name");
    insert(migrated, "child-blocked:x", "child_blocked");
    assert.deepEqual({ ...migrated.prepare(
      "SELECT seq FROM orchestrator_campaign_events WHERE event_id='child-blocked:x'",
    ).get() }, { seq: 4 }, "a new event never reuses a number the pruned tail consumed");
    migrated.close();
    // A second open finds the new constraint and leaves the table alone.
    ControlPlaneDb.open(path).close();
    const reopened = new DatabaseSync(path);
    assert.equal((reopened.prepare("SELECT COUNT(*) AS count FROM orchestrator_campaign_events").get() as { count: number }).count, 3);
    reopened.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("follow-up recommendations survive their origin child's deletion after the table rebuild (#2417)", () => {
  const dir = mkdtempSync(join(tmpdir(), "wollipog-campaign-follow-ups-"));
  const path = join(dir, "control-plane.db");
  try {
    const setup = ControlPlaneDb.open(path);
    setup.registerRunner({ runnerId: "runner", hostname: "fixture", os: "linux", version: "fixture",
      agents: [], workspaces: [{ id: "workspace", name: "Fixture", path: "/fixture" }] }, 500);
    for (const id of ["campaign", "child"]) {
      setup.createSession({ id, runnerId: "runner", workspaceId: "workspace", agentId: "fixture", title: id,
        useWorktree: false, driver: "acp", config: {}, now: 900, ...(id === "child" ? { parentSessionId: "campaign" } : {}) });
    }
    setup.close();
    // The table as it was before the work ledger: the origin cascaded on delete.
    const legacy = new DatabaseSync(path);
    legacy.exec("PRAGMA foreign_keys=OFF");
    legacy.exec(`
      DROP TABLE orchestrator_campaign_follow_ups;
      CREATE TABLE orchestrator_campaign_follow_ups (
        id                  TEXT PRIMARY KEY,
        campaign_session_id TEXT NOT NULL,
        origin_session_id   TEXT NOT NULL,
        repository          TEXT NOT NULL,
        title               TEXT NOT NULL,
        recommendation_key  TEXT,
        normalized_key      TEXT NOT NULL,
        duplicate_of        TEXT,
        created_at          INTEGER NOT NULL,
        FOREIGN KEY (campaign_session_id) REFERENCES sessions(id) ON DELETE CASCADE,
        FOREIGN KEY (origin_session_id) REFERENCES sessions(id) ON DELETE CASCADE,
        FOREIGN KEY (duplicate_of) REFERENCES orchestrator_campaign_follow_ups(id) ON DELETE CASCADE
      );
      INSERT INTO orchestrator_campaign_follow_ups VALUES
        ('followup_a', 'campaign', 'child', 'o/r', 'A', 'key-a', 'o/r a', NULL, 1),
        ('followup_b', 'campaign', 'child', 'o/r', 'a', NULL, 'o/r a', 'followup_a', 2);
    `);
    legacy.close();

    const migrated = ControlPlaneDb.open(path);
    const rows = () => migrated.raw().prepare(
      "SELECT id, origin_session_id, duplicate_of, recommendation_key FROM orchestrator_campaign_follow_ups ORDER BY id",
    ).all().map((row) => ({ ...row }));
    assert.deepEqual(rows(), [
      { id: "followup_a", origin_session_id: "child", duplicate_of: null, recommendation_key: "key-a" },
      { id: "followup_b", origin_session_id: "child", duplicate_of: "followup_a", recommendation_key: null },
    ], "every row, id, and duplicate link is preserved");
    assert.deepEqual(migrated.raw().prepare("PRAGMA foreign_key_check").all(), []);
    migrated.deleteSession("child");
    assert.deepEqual(rows().map((row) => row.origin_session_id), [null, null],
      "deleting the origin child keeps its recommendations");
    migrated.close();
    // A second open finds the new definition and leaves the table alone.
    const reopened = ControlPlaneDb.open(path);
    assert.equal(reopened.raw().prepare("SELECT COUNT(*) AS count FROM orchestrator_campaign_follow_ups").get()?.count, 2);
    reopened.deleteSession("campaign");
    assert.equal(reopened.raw().prepare("SELECT COUNT(*) AS count FROM orchestrator_campaign_follow_ups").get()?.count, 0,
      "deleting the campaign still removes its recommendations");
    reopened.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("independent Codex child requests contribute to session billing exactly once", () => {
  const db = withRunner();
  db.setUsageRateTable(parseRateTable(rateDocument));
  db.createSession(newSession({ driver: "codex-app-server", config: { model: "gpt-5.5-codex" } }));
  const payload = { kind: "token_usage" as const, inputTokens: 1000, cachedInputTokens: 600, outputTokens: 100,
    model: "gpt-5.5-codex", parentToolUseId: "child", independentUsage: true as const };
  db.appendEvent("sess-1", payload, 3600100, { accrueUsage: true, runnerSeq: 1 });
  assert.throws(() => db.appendEvent("sess-1", payload, 3600200, { accrueUsage: true, runnerSeq: 1 }), /UNIQUE/);
  db.appendEvent("sess-1", { ...payload, independentUsage: undefined }, 3600300, { accrueUsage: true, runnerSeq: 2 });
  const totals = db.queryUsageAggregation(localOwner(), { since: 0, through: 10000000, granularity: "hour" }).totals;
  assert.equal(totals.inputTokens, 1000);
  assert.equal(totals.cachedInputTokens, 600);
  assert.equal(totals.costUsd, 0.00192);
  assert.equal(db.getSession("sess-1")!.costUsd, 0.00192);
});

test("live Claude requests show in the session while running and are accounted only by the record closing them", () => {
  const db = withRunner();
  db.setUsageRateTable(parseRateTable(rateDocument));
  db.createSession(newSession({ driver: "claude-code", config: { model: "claude-fable-5-1" } }));
  const near = (actual: number, expected: number, message?: string) => assert.ok(Math.abs(actual - expected) < 1e-9, `${message ?? ""} ${actual} != ${expected}`);
  const live = { kind: "token_usage" as const, model: "claude-fable-5-1", inputTokens: 1000, outputTokens: 100,
    pricingContext: { requestInputTokens: 1000, serviceTier: "standard" }, liveUsage: "provisional" as const };
  const settled = { kind: "token_usage" as const, model: "claude-fable-5-1", inputTokens: 1000, outputTokens: 100,
    costUsd: 0.01, costIsEstimate: true as const, liveUsage: "settled" as const };
  const ledger = () => db.queryUsageAggregation(localOwner(), { since: 0, through: 10000000, granularity: "hour" }).totals;
  const shown = () => {
    const session = db.getSession("sess-1")!;
    return session.costUsd + (session.liveUsage?.costUsd ?? 0);
  };
  let seq = 0;
  const append = (payload: SessionEventPayload) => db.appendEvent("sess-1", payload, 3600100 + seq, { accrueUsage: true, runnerSeq: ++seq });

  // 1000 input at $5/M plus 100 output at $25/M, visible before the turn's result but never accrued.
  append(live);
  assert.deepEqual(db.getSession("sess-1")!.liveUsage, { tokensIn: 1000, tokensOut: 100, costUsd: 0.0075 });
  assert.deepEqual([db.getSession("sess-1")!.costUsd, db.getSession("sess-1")!.tokensIn, db.sessionCostUsd("sess-1"), ledger().inputTokens], [0, 0, 0, 0]);
  assert.deepEqual(db.listSessionSummaries().find((session) => session.id === "sess-1")?.liveUsage, db.getSession("sess-1")!.liveUsage);
  append(settled);
  near(shown(), 0.01, "the provider total replaces the live estimate");
  assert.equal(db.getSession("sess-1")!.liveUsage, undefined);
  assert.equal(ledger().inputTokens, 1000);

  // A killed process's requests are republished as ordinary records the rate table prices.
  append(live);
  append(live);
  append({ ...live, liveUsage: "republished" });
  near(shown(), 0.01 + 0.0075 + 0.0075, "one accounted, one still shown");
  append({ ...live, liveUsage: "settled" });
  near(shown(), 0.025);
  assert.equal(db.getSession("sess-1")!.tokensIn, 3000);
  // A content-free close records nothing itself.
  append(live);
  append({ kind: "token_usage", liveUsage: "settled" });
  near(shown(), 0.025);
  assert.equal(ledger().inputTokens, 3000);
  assert.equal(ledger().unpricedRecords, 0);

  // Reconnect: a snapshot covering an unseen close is authoritative, and the stale estimate goes.
  append(live);
  db.updateSessionFromSnapshot("sess-1", snapshot({ id: "sess-1", driver: "claude-code", tokensIn: 4000, tokensOut: 400,
    costUsd: 0.035, costIsEstimate: true, seq: seq + 1 }), 3700000);
  near(shown(), 0.035, "neither lost nor counted twice");
  db.appendEvent("sess-1", settled, 3700100, { accrueUsage: true, runnerSeq: seq + 1 });
  near(shown(), 0.035, "the covered close is not replayed");
  // Reconnect: live requests the control plane never saw add nothing to the runner's totals.
  seq += 1;
  db.updateSessionFromSnapshot("sess-1", snapshot({ id: "sess-1", driver: "claude-code", tokensIn: 4000, tokensOut: 400,
    costUsd: 0.035, costIsEstimate: true, seq: seq + 2 }), 3700200);
  seq += 2;
  append(settled);
  near(shown(), 0.045);
  assert.equal(ledger().inputTokens, 5000);

  // A replaced history skips its replayed close; its estimate goes with it.
  append(live);
  db.appendEvent("sess-1", settled, 3700300, { accrueUsage: true, runnerSeq: seq + 1, historyEpoch: 7 });
  assert.equal(db.getSession("sess-1")!.liveUsage, undefined);
});

test("zeroed provider accounting is unpriced and historical Claude estimates remain disclosed", () => {
  const db = withRunner();
  db.createSession(newSession({ driver: "claude-code", config: { model: "claude-fable-5-1" } }));
  db.appendEvent("sess-1", { kind: "token_usage", accountingIncomplete: true }, 3600100, { accrueUsage: true });
  let usage = db.queryUsageAggregation(localOwner(), { since: 0, through: 10000000, granularity: "hour" });
  assert.equal(usage.totals.unpricedRecords, 1);
  assert.equal(usage.totals.costUsd, 0);
  assert.equal(db.getSession("sess-1")!.costSource, "unpriced");
  db.appendEvent("sess-1", { kind: "token_usage", inputTokens: 10, costUsd: 1 }, 3600200, { accrueUsage: true });
  db.appendEvent("sess-1", { kind: "token_usage", inputTokens: 10, costUsd: 0.1, costIsEstimate: true }, 3600300, { accrueUsage: true });
  usage = db.queryUsageAggregation(localOwner(), { since: 0, through: 10000000, granularity: "hour" });
  assert.equal(usage.legacyClaudeCostRecords, 1);
  assert.equal(usage.totals.costUsd, 1.1);
});

test("Claude turns that billed a running total are shown as uncertain in every cost view (#4069)", () => {
  const root = mkdtempSync(join(tmpdir(), "claude-running-totals-"));
  const file = join(root, "control-plane.sqlite");
  const checkpoint = (totalCostUsd: number, cacheReadInputTokens: number, accountingScope: "process" | "conversation" = "process") => ({
    sessionId: "conversation", totalCostUsd, accountingScope,
    models: { "claude-opus-5": { inputTokens: 100, outputTokens: 50, cacheReadInputTokens, cacheCreationInputTokens: 10, costUSD: totalCostUsd } } });
  const turn = (costUsd: number, closing: ReturnType<typeof checkpoint>) => ({ kind: "token_usage" as const, model: "claude-opus-5",
    inputTokens: 1, costUsd, costIsEstimate: true as const, claudeUsageCheckpoint: closing });
  const range = { since: 0, through: 10_000_000, granularity: "hour" as const };
  let db = ControlPlaneDb.open(file);
  try {
    db.registerRunner(meta(), 500);
    db.createSession(newSession({ driver: "claude-code", config: { model: "claude-opus-5" } }));
    db.appendEvent("sess-1", turn(15, checkpoint(15, 7_000)), 3_600_100, { accrueUsage: true });
    // A long turn's display-only records never hide its baseline.
    for (let request = 0; request < 600; request++) {
      db.appendEvent("sess-1", { kind: "token_usage", model: "claude-opus-5", inputTokens: 1, liveUsage: "provisional" }, 3_600_150, { accrueUsage: true });
    }
    db.appendEvent("sess-1", turn(20, checkpoint(20, 7_400)), 3_600_200, { accrueUsage: true }); // the whole total again
    db.appendEvent("sess-1", turn(5, checkpoint(25, 7_500)), 3_600_300, { accrueUsage: true }); // a correct delta
    db.appendEvent("sess-1", turn(30, checkpoint(30, 7_600)), 3_600_400, { accrueUsage: true }); // the whole total again
    const expected = { records: 2, costUsd: 50 };
    assert.deepEqual(db.sessionUsageByModel("sess-1").runningTotalRecords, expected, "the session's cost view");
    assert.equal(db.queryUsageAggregation(localOwner(), range).runningTotalClaudeRecords, 2, "the Usage view");
    assert.equal(db.queryUsageAggregation(localOwner(), { ...range, driver: "codex" }).runningTotalClaudeRecords, undefined,
      "with the same filters as its buckets");
    assert.equal(db.queryUsageAggregation(localOwner(), range).totals.costUsd, 70, "the amount itself is unchanged");

    // History recorded before the flag existed is found once, at startup.
    db.raw().exec("DELETE FROM usage_claude_running_totals; DELETE FROM control_plane_metadata WHERE key='claude_running_totals_v1_backfilled'");
    assert.equal(db.sessionUsageByModel("sess-1").runningTotalRecords, undefined);
    db.close();
    db = ControlPlaneDb.open(file);
    assert.deepEqual(db.sessionUsageByModel("sess-1").runningTotalRecords, expected);
    db.close();
    db = ControlPlaneDb.open(file);
    assert.deepEqual(db.sessionUsageByModel("sess-1").runningTotalRecords, expected, "the backfill runs once");

    // A reconnect's snapshot accrues the cost first; history hydrated afterwards is still flagged.
    db.createSession(newSession({ id: "snapshot-first", driver: "claude-code", config: { model: "claude-opus-5" } }));
    db.updateSessionFromSnapshot("snapshot-first", snapshot({ id: "snapshot-first", driver: "claude-code", tokensIn: 2,
      costUsd: 35, costIsEstimate: true, seq: 2 }), 3_600_500);
    db.appendEvent("snapshot-first", turn(15, checkpoint(15, 7_000)), 3_600_600, { accrueUsage: true, runnerSeq: 1 });
    db.appendEvent("snapshot-first", turn(20, checkpoint(20, 7_400)), 3_600_700, { accrueUsage: true, runnerSeq: 2 });
    assert.deepEqual(db.sessionUsageByModel("snapshot-first").runningTotalRecords, { records: 1, costUsd: 20 });
  } finally {
    db.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("new Claude snapshot catch-up preserves estimate provenance without a legacy warning", () => {
  const db = withRunner();
  db.createSessionFromSnapshot(snapshot({ id: "sdk-snapshot", driver: "claude-code", historyEpoch: 1,
    seq: 1, tokensIn: 10, costUsd: 0.01, costIsEstimate: true }), "runner-1", 2000);
  const usage = db.queryUsageAggregation(localOwner(), { since: 0, through: 10000, granularity: "hour" });
  assert.equal(usage.totals.costUsd, 0.01);
  assert.equal(usage.totals.costSource, "modelPriced");
  assert.equal(usage.legacyClaudeCostRecords, 0);
});

test("pre-acceptance retry exhaustion is durable, individually resolvable, and distinct from missing results", () => {
  const root = mkdtempSync(join(tmpdir(), "background-retry-exhaustion-"));
  const file = join(root, "control-plane.sqlite");
  let db = ControlPlaneDb.open(file);
  const job = (id: string): ManagedBackgroundJobSnapshot => ({
    id, parentTurnId: "parent", runnerId: "runner-1", workspaceId: null, launchType: "agent",
    registeredAt: 1, terminalStatus: "completed", terminalObservedAt: 2, continuationRequired: true,
    continuationId: `continuation-${id}`, continuationQueuedAt: 3, continuationSubmittedAt: 4,
    continuationRetryExhaustedAt: 5,
  });
  try {
    db.registerRunner(meta(), 500);
    db.createSessionFromSnapshot(snapshot({ id: "exhausted", driver: "claude_code", backgroundJobs: [job("a"), job("b")] }), "runner-1", 10);
    let deliveries = db.getSession("exhausted")!.backgroundDeliveries!;
    assert.equal(deliveries.length, 2);
    assert.ok(deliveries.every((delivery) => delivery.watchdogState === "capacity_retry_exhausted"));
    assert.ok(deliveries.every((delivery) => delivery.acceptedAt === undefined && delivery.missingResultAt === undefined));
    const summaries = db.listSessionSummaries(undefined, true).find((session) => session.id === "exhausted")!;
    assert.deepEqual(summaries.backgroundDeliveries?.map((delivery) => [delivery.continuationId, delivery.watchdogState]),
      deliveries.map((delivery) => [delivery.continuationId, delivery.watchdogState]));
    assert.equal(db.acknowledgeBackgroundMissingResult("exhausted", "continuation-a", 20), false);
    assert.equal(db.acknowledgeBackgroundRetryExhaustion("exhausted", "continuation-a", 20), true);
    assert.equal(db.acknowledgeBackgroundRetryExhaustion("exhausted", "continuation-a", 21), false);
    assert.equal(db.backgroundRetryExhaustionResolution("exhausted", "continuation-a"), "resolved");
    assert.equal(db.backgroundRetryExhaustionResolution("exhausted", "continuation-b"), "exhausted");
    db.close();
    db = ControlPlaneDb.open(file);
    // An older or abbreviated inventory must not erase durable exhaustion or its resolution.
    db.updateSessionFromSnapshot("exhausted", snapshot({ id: "exhausted", driver: "claude_code",
      backgroundJobs: [job("a"), { ...job("b"), continuationRetryExhaustedAt: undefined }] }), 30);
    deliveries = db.getSession("exhausted")!.backgroundDeliveries!;
    const a = deliveries.find((delivery) => delivery.continuationId === "continuation-a")!;
    assert.equal(a.retryExhaustedAt, 5);
    assert.equal(a.retryExhaustionAcknowledgedAt, 20);
    assert.equal(a.watchdogState, undefined);
    assert.equal(a.acceptedAt, undefined, "acknowledgement cannot manufacture acceptance");
    assert.equal(deliveries.find((delivery) => delivery.continuationId === "continuation-b")?.watchdogState, "capacity_retry_exhausted");
    db.updateSessionFromSnapshot("exhausted", snapshot({ id: "exhausted", driver: "claude_code",
      backgroundJobs: [job("a"), { ...job("b"), continuationAcceptedAt: 40 }] }), 50);
    const accepted = db.getSession("exhausted")!.backgroundDeliveries!.find((delivery) => delivery.continuationId === "continuation-b")!;
    assert.equal(accepted.acceptedAt, 40);
    assert.equal(accepted.retryExhaustedAt, 5, "retain the audit fact after later acceptance");
    assert.equal(accepted.watchdogState, undefined, "accepted work is no longer pre-acceptance exhaustion");
    assert.equal(db.backgroundRetryExhaustionResolution("exhausted", "continuation-b"), "resolved");
    db.updateSessionFromSnapshot("exhausted", snapshot({ id: "exhausted", driver: "claude_code",
      backgroundJobs: [job("a"), { ...job("b"), continuationAcceptedAt: 40, assistantResultPersistedAt: 60 }] }), 70);
    assert.notEqual(db.getSession("exhausted")!.backgroundDeliveries!.find((delivery) => delivery.continuationId === "continuation-b")!.watchdogState, "capacity_retry_exhausted");
  } finally { db.close(); rmSync(root, { recursive: true, force: true }); }
});

test("pre-acceptance exhaustion cannot be fabricated from incomplete job lifecycle evidence", () => {
  const db = withRunner();
  const base: ManagedBackgroundJobSnapshot = {
    id: "job", parentTurnId: "parent", runnerId: "runner-1", workspaceId: null, launchType: "agent",
    registeredAt: 1, continuationRequired: true, continuationId: "continuation", continuationRetryExhaustedAt: 5,
  };
  try {
    db.createSessionFromSnapshot(snapshot({ id: "no-exhaustion", backgroundJobs: [base] }), "runner-1", 10);
    assert.equal(db.getSession("no-exhaustion")!.backgroundDeliveries![0]!.retryExhaustedAt, undefined);
    assert.equal(db.backgroundRetryExhaustionResolution("no-exhaustion", "continuation"), "not_terminal");
    assert.equal(db.acknowledgeBackgroundRetryExhaustion("no-exhaustion", "continuation", 20), false);
    assert.equal(db.backgroundRetryExhaustionResolution("no-exhaustion", "other-continuation"), undefined);
    db.updateSessionFromSnapshot("no-exhaustion", snapshot({ id: "no-exhaustion", backgroundJobs: [{
      ...base, terminalStatus: "completed", terminalObservedAt: 2, continuationQueuedAt: 3,
      continuationSubmittedAt: 4, continuationAcceptedAt: 5,
    }] }), 30);
    assert.equal(db.getSession("no-exhaustion")!.backgroundDeliveries![0]!.retryExhaustedAt, undefined,
      "an already accepted snapshot cannot introduce a pre-acceptance marker");
  } finally { db.close(); }
});

test("provider activity is a live projection, cleared on disconnect, restart, legacy snapshots and stop (#5291)", () => {
  const db = withRunner();
  const snap = snapshot({ driver: "codex-app-server", backgroundWorkState: "provider_running", backgroundWorkTracking: "untracked" });
  const summary = () => db.listSessionSummaries().find(session => session.id === snap.id)!;
  try {
    db.createSessionFromSnapshot(snap, "runner-1", 2000);
    assert.equal(summary().backgroundWorkState, "provider_running");
    assert.equal(db.getSession(snap.id)?.backgroundWorkState, "provider_running");
    db.markOffline("runner-1", 3000);
    assert.equal(summary().backgroundWorkState, undefined);
    db.updateSessionFromSnapshot(snap.id, snap, 4000);
    db.settleStartupState(5000);
    assert.equal(summary().backgroundWorkState, undefined);
    db.updateSessionFromSnapshot(snap.id, snap, 6000);
    db.updateSessionFromSnapshot(snap.id, { ...snap, backgroundWorkState: undefined }, 7000);
    assert.equal(summary().backgroundWorkState, undefined);
    db.updateSessionFromSnapshot(snap.id, snap, 8000);
    db.updateSessionStatus(snap.id, "stopped", 9000, { cause: "requested" });
    assert.equal(summary().backgroundWorkState, undefined);
    assert.equal(summary().backgroundWorkTracking, "untracked");
    db.updateSessionFromSnapshot(snap.id, { ...snap, status: "stopped" }, 10_000);
    assert.equal(summary().backgroundWorkState, undefined, "late terminal snapshot cannot restore activity");
    db.createSessionFromSnapshot({ ...snap, id: "finished", status: "completed" }, "runner-1", 11_000);
    assert.equal(db.getSession("finished")?.backgroundWorkState, undefined);
    db.createSessionFromSnapshot({ ...snap, id: "other-driver", driver: "claude-code" }, "runner-1", 12_000);
    assert.equal(db.getSession("other-driver")?.backgroundWorkState, undefined);
  } finally { db.close(); }
});

test("stream coverage is certified only once the runner history cache is complete (#5222)", () => {
  const db = withRunner();
  try {
    db.createSession(newSession());
    assert.equal(db.sessionStreamCoverage("sess-1"), undefined, "an unknown runner history vouches for nothing");
    db.reconcileRunnerHistory("sess-1", 7, 2);
    assert.equal(db.sessionStreamCoverage("sess-1"), undefined, "a cache below the runner tail vouches for nothing");
    const applied = db.appendHydratedPage("sess-1", { afterSeq: 0, historyEpoch: 7, eventEpoch: 0 }, [
      { seq: 1, ts: 1, payload: { kind: "user_message", text: "first" } },
      { seq: 2, ts: 2, payload: { kind: "agent_message", text: "second" } },
    ]);
    assert.equal(applied.applied, true);
    assert.deepEqual(db.sessionStreamCoverage("sess-1"), { eventEpoch: 0, throughSeq: 2 });
    assert.equal(db.sessionStreamCoverage("missing"), undefined);
  } finally { db.close(); }
});
