import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createRequire } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  startControlPlaneProcess,
  stopControlPlaneProcess,
  waitForControlPlaneListeningPort,
} from "@wollipog/test-support/control-plane-process";
import {
  NATIVE_TUI_REMOVED_REASON,
  PROTOCOL_VERSION,
  PROVIDER_LOGIN_START_FAILURE,
  PROVIDER_LOGIN_START_UNCERTAIN,
  RUNNER_CAPABILITY_MIN_PROTOCOL,
  WOLLIPOG_AGENT_ACTOR_SESSION_HEADER,
  type ResourceScope,
  type RunnerMetadata,
  type SessionView,
} from "@wollipog/protocol";
import { hashToken } from "./auth.js";

/** An installed reader's unpaged fallback: the shared runner sentence, with the versions beside it. */
interface UpgradeRefusal {
  error: string;
  code: string;
  requiredProtocolVersion: number;
  requiredRunnerProtocolVersion: number;
  runnerProtocolVersion: number | null;
}
const PAGED_READER_REFUSAL = "This machine needs a newer runner for paged session event reads. Update and restart the runner. " +
  "To read now, request an explicit limit and eventEpoch.";
import { ATTACHED_DB_BUSY_TIMEOUT_MS, ControlPlaneDb } from "./db.js";
import { defaultLocalDeviceTokenPath, loadOrCreateLocalDeviceToken } from "./local-device-credential.js";
import { MAX_UI_CLIENT_MESSAGE_BYTES } from "./ui-channel.js";

const REPO_ROOT = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const CONTROL_PLANE_TOKEN = "ui-route-integration-token";

test("missing-limit event reads page 50,000 cached events with exact continuation and validation", { timeout: 45_000 }, async (t) => {
  const temp = mkdtempSync(join(tmpdir(), "wollipog-default-events-"));
  const databasePath = join(temp, "control-plane.db");
  const ownerToken = loadOrCreateLocalDeviceToken(defaultLocalDeviceTokenPath(databasePath));
  const seed = ControlPlaneDb.open(databasePath);
  seed.registerRunner({
    runnerId: "offline-default-events", hostname: "fixture", os: "linux", version: "fixture",
    workspaces: [{ id: "fixture", name: "Fixture", path: temp }], agents: [],
  }, Date.now(), 220); // Merged #3149 advertises v220 while retaining the unsafe fallback.
  seed.createSession({
    id: "default-events", runnerId: "offline-default-events", workspaceId: "fixture",
    agentId: "fixture", title: "Fixture", useWorktree: false, driver: "claude-code", config: {}, now: 1,
  });
  seed.registerRunner({
    runnerId: "v221-default-events", hostname: "fixture-v221", os: "linux", version: "fixture",
    workspaces: [{ id: "fixture", name: "Fixture", path: temp }], agents: [],
  }, Date.now(), 221); // Merged #3170 adds retry exhaustion while retaining the unsafe reader.
  seed.createSession({
    id: "v221-event-reader", runnerId: "v221-default-events", workspaceId: "fixture",
    agentId: "fixture", title: "V221 Reader", useWorktree: false, driver: "claude-code", config: {}, now: 1,
  });
  seed.registerRunner({
    runnerId: "current-default-events", hostname: "fixture-current", os: "linux", version: "fixture",
    workspaces: [{ id: "fixture", name: "Fixture", path: temp }], agents: [],
  }, Date.now(), RUNNER_CAPABILITY_MIN_PROTOCOL.boundedSessionEventReads);
  seed.createSession({
    id: "current-event-reader", runnerId: "current-default-events", workspaceId: "fixture",
    agentId: "fixture", title: "Current Reader", useWorktree: false, driver: "claude-code", config: {}, now: 1,
  });
  const oldReaderToken = "fixture-old-event-reader";
  const v221ReaderToken = "fixture-v221-event-reader";
  const currentReaderToken = "fixture-current-event-reader";
  assert.equal(seed.setAgentControlCredential("default-events", "offline-default-events", hashToken(oldReaderToken), Date.now()), true);
  assert.equal(seed.setAgentControlCredential("v221-event-reader", "v221-default-events", hashToken(v221ReaderToken), Date.now()), true);
  assert.equal(seed.setAgentControlCredential("current-event-reader", "current-default-events", hashToken(currentReaderToken), Date.now()), true);
  const raw = seed.raw();
  const insert = raw.prepare("INSERT INTO session_events(session_id,seq,ts,kind,payload) VALUES(?,?,?,?,?)");
  raw.exec("BEGIN");
  for (let seq = 1; seq <= 50_000; seq++) {
    insert.run("default-events", seq, seq, "agent_message", JSON.stringify({ kind: "agent_message", text: `event ${seq}` }));
  }
  raw.exec("COMMIT");
  seed.close();
  let output = "";
  const child = spawn(process.execPath, ["--import", "tsx", "apps/control-plane/src/index.ts"], {
    cwd: REPO_ROOT,
    env: { ...process.env, CONTROL_PLANE_HOST: "127.0.0.1", CONTROL_PLANE_PORT: "0",
      CONTROL_PLANE_DB: databasePath, CONTROL_PLANE_TOKEN, CONTROL_PLANE_USAGE_PRICING_URL: "off" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout?.on("data", chunk => { output += chunk; });
  child.stderr?.on("data", chunk => { output += chunk; });
  t.after(async () => { await stopControlPlaneProcess(child); rmSync(temp, { recursive: true, force: true }); });
  const port = await waitForControlPlaneListeningPort(child, { getLogs: () => output });
  const base = `http://127.0.0.1:${port}`;
  // Startup settles orphaned sessions. Restore only these disposable credential actors as live,
  // so the production auth path, rather than a forged header, determines the reader's runner.
  const actors = ControlPlaneDb.attach(databasePath);
  actors.updateSessionStatus("default-events", "running", Date.now());
  actors.updateSessionStatus("v221-event-reader", "running", Date.now());
  actors.updateSessionStatus("current-event-reader", "running", Date.now());
  actors.close();
  const read = (query = "") => fetchWithBearer(`${base}/api/sessions/default-events/events${query}`, ownerToken);
  const agentRead = (actor: string, token: string, target: string, query: string) =>
    fetchWithBearer(`${base}/api/sessions/${target}/events${query}`, token, {
      headers: { [WOLLIPOG_AGENT_ACTOR_SESSION_HEADER]: actor, "x-wollipog-protocol-version": String(PROTOCOL_VERSION) },
    });
  const legacyFallback = await agentRead("default-events", oldReaderToken, "default-events", "?after=0");
  assert.equal(legacyFallback.status, 426, "an old installed reader's exact unpaged fallback cannot return a misleading prefix");
  const upgrade = await legacyFallback.json() as UpgradeRefusal;
  assert.equal(upgrade.code, "session_event_reader_upgrade_required");
  assert.equal(upgrade.requiredProtocolVersion, RUNNER_CAPABILITY_MIN_PROTOCOL.boundedSessionEventReads);
  assert.equal(upgrade.error, PAGED_READER_REFUSAL);
  assert.equal(upgrade.requiredRunnerProtocolVersion, RUNNER_CAPABILITY_MIN_PROTOCOL.boundedSessionEventReads);
  const v221Fallback = await agentRead("v221-event-reader", v221ReaderToken, "default-events", "?after=0");
  assert.equal(v221Fallback.status, 426, "merged protocol-221 readers still cannot treat the default page as newest history");
  const v221Upgrade = await v221Fallback.json() as UpgradeRefusal;
  assert.equal(v221Upgrade.code, "session_event_reader_upgrade_required");
  assert.equal(v221Upgrade.requiredProtocolVersion, RUNNER_CAPABILITY_MIN_PROTOCOL.boundedSessionEventReads);
  assert.equal(v221Upgrade.error, PAGED_READER_REFUSAL);
  assert.equal(v221Upgrade.runnerProtocolVersion, 221);
  assert.equal((await agentRead("default-events", oldReaderToken, "current-event-reader", "?after=0")).status, 426,
    "the guard uses the credential actor's old runner even when the target is on a new runner");
  assert.equal((await agentRead("current-event-reader", currentReaderToken, "default-events", "?after=0")).status, 200,
    "a current reader can inspect a legacy runner's cached history");
  for (const query of ["", "?after=0&eventEpoch=0", "?direction=backward&limit=30&eventEpoch=0", "?after=0&limit=30&eventEpoch=0"]) {
    assert.equal((await agentRead("default-events", oldReaderToken, "default-events", query)).status, 200,
      `ordinary/default and explicit paged agent reads remain valid: ${query}`);
    assert.equal((await agentRead("v221-event-reader", v221ReaderToken, "default-events", query)).status, 200,
      `ordinary/default and explicit paged protocol-221 reads remain valid: ${query}`);
  }
  assert.equal((await agentRead("current-event-reader", oldReaderToken, "default-events", "?after=0")).status, 401,
    "a token cannot claim a different actor to bypass the compatibility guard");
  assert.equal((await fetch(`${base}/api/sessions/default-events/events?after=0`, {
    headers: { [WOLLIPOG_AGENT_ACTOR_SESSION_HEADER]: "default-events" },
  })).status, 401);
  assert.equal((await agentRead("default-events", ownerToken, "default-events", "?after=0")).status, 200,
    "a human principal's raw HTTP request stays paged even with an untrusted actor header");
  type Page = { events: Array<{ seq: number }>; nextAfter: number; eventEpoch: number; tailSeq: number; hasMoreCached: boolean; cacheComplete: boolean };
  let page = await (await read()).json() as Page;
  assert.equal(page.events.length, 200, "omission returns the established 200-event page, not the entire log");
  assert.equal(page.nextAfter, 200);
  assert.equal(page.eventEpoch, 0);
  assert.equal(page.hasMoreCached, true);
  assert.ok(page.tailSeq > page.nextAfter, "a page says where the stored events end");
  let seen = 0;
  let pages = 0;
  for (;;) {
    pages++;
    assert.ok(pages <= 250);
    assert.ok(page.events.length <= 200);
    for (const event of page.events) assert.equal(event.seq, ++seen, "all rows are returned once, oldest first");
    if (!page.hasMoreCached) break;
    page = await (await read(`?after=${page.nextAfter}&eventEpoch=${page.eventEpoch}`)).json() as Page;
  }
  assert.equal(seen, 50_000);
  assert.equal(pages, 250);
  const empty = await (await read("?after=50000&eventEpoch=0")).json() as Page;
  assert.deepEqual(empty.events, []);
  assert.equal(empty.nextAfter, 50_000);
  assert.equal(empty.hasMoreCached, false);
  const tail = await (await read("?direction=backward")).json() as Page & { nextBefore: number };
  assert.equal(tail.events.length, 200);
  assert.equal(tail.events.at(-1)?.seq, 50_000);
  assert.equal(tail.nextBefore, 49_801);
  for (const query of ["?after=-1", "?after=nope", "?eventEpoch=-1", "?eventEpoch=nope", "?limit=0", "?limit=201", "?direction=backward&after=0"]) {
    assert.equal((await read(query)).status, 400, query);
  }
  assert.equal((await read("?eventEpoch=1")).status, 409);
  assert.equal((await fetchWithBearer(`${base}/api/sessions/missing/events`, ownerToken)).status, 404);
});

type JsonObject = Record<string, unknown>;
interface StrictSocket {
  readyState: number;
  send(data: string | Uint8Array): void;
  close(): void;
  once(event: "open", listener: () => void): void;
  once(event: "error", listener: (error: Error) => void): void;
  once(event: "close", listener: (code: number, reason: Buffer) => void): void;
}

// Use the same `ws` implementation @fastify/websocket depends on for exact close-frame codes.
const testRequire = createRequire(import.meta.url);
const websocketPluginRequire = createRequire(testRequire.resolve("@fastify/websocket"));
const StrictWebSocket = websocketPluginRequire("ws").WebSocket as new (
  url: string,
  options?: { headers?: Record<string, string> },
) => StrictSocket;

class JsonInbox {
  private readonly queued: JsonObject[] = [];
  private readonly waiters = new Set<{
    predicate: (message: JsonObject) => boolean;
    resolve: (message: JsonObject) => void;
  }>();

  constructor(private readonly socket: WebSocket) {
    socket.addEventListener("message", (event) => {
      if (typeof event.data !== "string") return;
      let message: unknown;
      try {
        message = JSON.parse(event.data);
      } catch {
        return;
      }
      if (!message || typeof message !== "object" || Array.isArray(message)) return;
      const object = message as JsonObject;
      for (const waiter of this.waiters) {
        if (!waiter.predicate(object)) continue;
        this.waiters.delete(waiter);
        waiter.resolve(object);
        return;
      }
      this.queued.push(object);
    });
  }

  take(predicate: (message: JsonObject) => boolean, timeoutMs = 5_000): Promise<JsonObject> {
    const existing = this.queued.findIndex(predicate);
    if (existing !== -1) return Promise.resolve(this.queued.splice(existing, 1)[0]!);
    return new Promise((resolvePromise, reject) => {
      const waiter = {
        predicate,
        resolve: (message: JsonObject) => {
          clearTimeout(timer);
          resolvePromise(message);
        },
      };
      const timer = setTimeout(() => {
        this.waiters.delete(waiter);
        reject(new Error("timed out waiting for websocket message"));
      }, timeoutMs);
      this.waiters.add(waiter);
    });
  }

  has(predicate: (message: JsonObject) => boolean): boolean {
    return this.queued.some(predicate);
  }
}

async function openSocketWithInbox(url: string): Promise<{ socket: WebSocket; inbox: JsonInbox }> {
  const socket = new WebSocket(url);
  // Attach before awaiting `open`: the /ui route sends its snapshot immediately and a fast local
  // server can deliver it before code resumed from the open event installs another listener.
  const inbox = new JsonInbox(socket);
  await new Promise<void>((resolvePromise, reject) => {
    const onOpen = () => {
      socket.removeEventListener("error", onError);
      resolvePromise();
    };
    const onError = () => {
      socket.removeEventListener("open", onOpen);
      reject(new Error(`websocket failed to open: ${url}`));
    };
    socket.addEventListener("open", onOpen, { once: true });
    socket.addEventListener("error", onError, { once: true });
  });
  return { socket, inbox };
}

async function openStrictSocket(url: string): Promise<StrictSocket> {
  const socket = new StrictWebSocket(url);
  await new Promise<void>((resolvePromise, reject) => {
    socket.once("open", resolvePromise);
    socket.once("error", reject);
  });
  return socket;
}

function fetchWithBearer(url: string, token: string, init: RequestInit = {}): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("authorization", `Bearer ${token}`);
  return fetch(url, { ...init, headers });
}

async function waitForValue<T>(
  read: () => T | Promise<T>,
  predicate: (value: T) => boolean,
  description: string,
  timeoutMs = 5_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let value = await read();
  while (!predicate(value)) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${description}`);
    await delay(10);
    value = await read();
  }
  return value;
}

function authenticatedUiUrl(wsBase: string, token: string): string {
  return `${wsBase}/ui?protocolVersion=${PROTOCOL_VERSION}&token=${encodeURIComponent(token)}`;
}

async function closeAfter(socket: StrictSocket, sendInvalid: () => void): Promise<{ code: number; reason: string }> {
  const closed = new Promise<{ code: number; reason: string }>((resolvePromise, reject) => {
    const timer = setTimeout(() => reject(new Error("timed out waiting for websocket close")), 5_000);
    socket.once("close", (code, reason) => {
      clearTimeout(timer);
      resolvePromise({ code, reason: reason.toString("utf8") });
    });
  });
  sendInvalid();
  return closed;
}

async function rejectedSocket(
  url: string,
  options?: { headers?: Record<string, string> },
): Promise<{ code: number; reason: string }> {
  const socket = new StrictWebSocket(url, options);
  return new Promise((resolvePromise, reject) => {
    const timer = setTimeout(() => reject(new Error("timed out waiting for websocket rejection")), 5_000);
    socket.once("error", () => {
      /* The authoritative policy close below carries the reason. */
    });
    socket.once("close", (code, reason) => {
      clearTimeout(timer);
      resolvePromise({ code, reason: reason.toString("utf8") });
    });
  });
}

function sessionSnapshot(id: string) {
  return {
    id,
    workspaceId: "workspace-1",
    agentId: "agent-1",
    title: id,
    status: "idle",
    driver: "claude-code",
    useWorktree: false,
    worktreePath: null,
    config: {},
    preview: null,
    pendingApproval: null,
    tokensIn: 0,
    tokensOut: 0,
    costUsd: 0,
    seq: 0,
    historyEpoch: 0,
    createdAt: 1,
    updatedAt: 1,
  };
}

test("only the requester can stop and archive its terminal review sessions", { timeout: 45_000 }, async (t) => {
  const temp = mkdtempSync(join(tmpdir(), "wollipog-review-cleanup-"));
  const databasePath = join(temp, "control-plane.db");
  const seed = ControlPlaneDb.open(databasePath);
  const headSha = "a".repeat(40);
  const findings = [{ severity: "high", blocking: true, file: "src/a.ts", line: 3, title: "Wrong result",
    scenario: "Calling the fixture", evidence: "The test fails", verify: "Run the fixture test" }];
  const output = JSON.stringify({ schema_version: 2, reviewed_head: headSha, vote: "DOWNVOTE", summary: "One blocker",
    findings, examined_changed_files: ["src/a.ts"], not_examined_changed_files: [], context_files_examined: [],
    commands_run: [], verification_requests: [] });
  try {
    seed.registerRunner({ runnerId: "r", hostname: "fixture", os: "linux", version: "fixture", agents: [], workspaces: [] },
      Date.now(), PROTOCOL_VERSION);
    for (const id of ["requester", "unrelated", "review-to-stop", "review-to-archive", "active-review"]) {
      seed.createSession({ id, runnerId: "r", workspaceId: null, agentId: null, title: id, useWorktree: false,
        driver: "codex-app-server", config: {}, now: Date.now() });
      if (id === "requester" || id === "unrelated") {
        assert.equal(seed.setAgentControlCredential(id, "r", hashToken(`token-${id}`), Date.now()), true);
        continue;
      }
      seed.reviewSessions.record({ reviewSessionId: id, requesterSessionId: "requester", runnerId: "r",
        pullRequest: { repository: "example/repo", number: 42 }, headSha, reviewer: "claude-code" }, Date.now());
      seed.linkReviewSession(id);
      if (id === "active-review") continue;
      assert.ok(seed.reviewSessions.accept("r", { type: "review_session_update", sessionId: id, state: "completed", output,
        round: { epoch: 1, round: 1, attempt: 1, mode: "full", baseSha: "b".repeat(40), scopeFiles: ["src/a.ts"] },
        verdict: { valid: true, consumed: true, effectiveVote: "DOWNVOTE", failureClass: null, validationErrors: [] },
      }, Date.now()));
      seed.updateSessionStatus(id, "stopped", Date.now());
    }
  } finally { seed.close(); }

  let logs = "";
  const child = spawn(process.execPath, ["--import", "tsx", "apps/control-plane/src/index.ts"], {
    cwd: REPO_ROOT,
    env: { ...process.env, CONTROL_PLANE_HOST: "127.0.0.1", CONTROL_PLANE_PORT: "0",
      CONTROL_PLANE_DB: databasePath, CONTROL_PLANE_TOKEN, CONTROL_PLANE_USAGE_PRICING_URL: "off" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout?.on("data", (chunk) => { logs += chunk; });
  child.stderr?.on("data", (chunk) => { logs += chunk; });
  t.after(async () => { await stopControlPlaneProcess(child); rmSync(temp, { recursive: true, force: true }); });
  const port = await waitForControlPlaneListeningPort(child, { getLogs: () => logs });
  const base = `http://127.0.0.1:${port}`;
  const live = ControlPlaneDb.attach(databasePath);
  try {
    for (const id of ["requester", "unrelated", "review-to-stop", "active-review"]) {
      live.updateSessionStatus(id, "running", Date.now());
    }
  } finally { live.close(); }

  const call = (actor: string, path: string, method = "GET", body?: object) => fetchWithBearer(
    `${base}/api/sessions${path}`, `token-${actor}`, {
      method, headers: { [WOLLIPOG_AGENT_ACTOR_SESSION_HEADER]: actor,
        ...(body ? { "content-type": "application/json" } : {}) },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  const reviewPath = "/requester/review-sessions";
  const readReview = () => call("requester", `${reviewPath}/review-to-archive`);
  const readBefore = await readReview();
  assert.equal(readBefore.status, 200);
  const before = await readBefore.json();
  assert.equal(before.terminal, true);
  assert.equal(before.continuation, "pending");
  assert.equal(before.verdict.valid, true);
  assert.deepEqual(before.findings, findings);
  for (const actor of ["requester", "unrelated"]) {
    const read = await call(actor, "/review-to-archive");
    assert.equal(read.status, 200, "both credentials can read the review Session");
    const { commandPermissions } = (await read.json()).session;
    assert.equal(commandPermissions.stop.allowed, actor === "requester");
    assert.equal(commandPermissions.archive.allowed, actor === "requester");
    assert.equal(commandPermissions.restart.allowed, false);
    assert.equal(commandPermissions.unarchive.allowed, false);
  }
  assert.equal((await call("unrelated", "/review-to-stop/stop", "POST")).status, 404);
  assert.equal((await call("unrelated", "/review-to-archive/archive", "POST", { archived: true })).status, 404);
  assert.equal((await call("requester", "/active-review/stop", "POST")).status, 404);
  assert.equal((await call("requester", "/active-review/archive", "POST", { archived: true })).status, 404);
  assert.equal((await call("requester", "/review-to-stop/restart", "POST")).status, 404);

  const stopped = await call("requester", "/review-to-stop/stop", "POST");
  assert.equal(stopped.status, 200, "the original requester can stop a terminal review's still-running Session");
  assert.equal((await stopped.json()).status, "stopped");
  const archived = await call("requester", "/review-to-archive/archive", "POST", { archived: true });
  assert.equal(archived.status, 200);
  assert.equal((await archived.json()).archived, true);
  assert.equal((await call("requester", "/review-to-archive/archive", "POST", { archived: false })).status, 404);
  const after = await readReview();
  assert.equal(after.status, 200);
  assert.deepEqual(await after.json(), before, "archival does not change the verdict, findings or pending continuation");
  const reviews = await call("requester", reviewPath);
  assert.equal(reviews.status, 200);
  assert.deepEqual((await reviews.json()).reviews.find((review: { reviewSessionId: string }) =>
    review.reviewSessionId === "review-to-archive"), before);
});

function runnerRegistration(runnerId: string, token: string) {
  return {
    type: "register",
    token,
    protocolVersion: PROTOCOL_VERSION,
    runner: {
      runnerId,
      hostname: "legacy-credential-host",
      os: "linux",
      version: "integration",
      workspaces: [],
      agents: [],
    },
    sessionSnapshots: [],
  };
}

test("Run Now requires session visibility and machine management", { timeout: 30_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-run-now-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const database = join(root, "control-plane.db");
  const owner = loadOrCreateLocalDeviceToken(defaultLocalDeviceTokenPath(database));
  const member = "run-now-member-token";
  const runnerId = "runner-capacity";
  const token = `wollipogr_${"r".repeat(43)}`;
  const seed = ControlPlaneDb.open(database);
  const { organizationId, userId } = seed.localIdentityContext();
  try {
    seed.createIdentityMember({ userId: "usr_member", displayName: "Operator", organizationId, role: "operator", now: 1 });
    seed.createDevice({ id: "dev_member", name: "Operator", tokenHash: hashToken(member), userId: "usr_member", organizationId, now: 2 });
    seed.issueRunnerCredential({
      credentialId: "rcred_11111111111111111111111111111111", runnerId, organizationId,
      ownerKind: "organization", ownerId: organizationId, label: "Run Now", tokenHash: hashToken(token),
      createdByUserId: userId, now: Date.now(), expiresAt: Date.now() + 60_000,
    });
  } finally { seed.close(); }
  const cp = await startControlPlaneProcess({
    cwd: REPO_ROOT, env: { ...process.env, CONTROL_PLANE_DB: database, CONTROL_PLANE_TOKEN },
  });
  t.after(() => cp.stop());
  const { socket, inbox } = await openSocketWithInbox(`${cp.wsOrigin}/runner`);
  t.after(() => socket.close());
  socket.send(JSON.stringify({ ...runnerRegistration(runnerId, token), providerProfileIds: [] }));
  await inbox.take(message => message.type === "registered");
  const live = ControlPlaneDb.attach(database);
  try {
    for (const id of ["shared", "private"]) {
      live.createSession({ id, runnerId, workspaceId: null, agentId: null, title: id, useWorktree: false,
        driver: "claude-code", config: {}, now: Date.now(),
        scope: { organizationId, owner: id === "shared" ? { kind: "organization", organizationId } : { kind: "user", userId } } });
      live.updateSessionStatus(id, "queued", Date.now());
      live.setSessionCapacityWait(id, { kind: "runner_capacity", description: "Full", usedUnits: 1,
        limitUnits: 1, requiredUnits: 1, waitId: "current" });
    }
  } finally { live.close(); }
  const run = (id: string, actor: string) => fetchWithBearer(`${cp.origin}/api/sessions/${id}/run-now`, actor, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ waitId: "current" }),
  });
  assert.equal((await run("private", member)).status, 404);
  assert.equal((await run("shared", member)).status, 403);
  const response = run("shared", owner);
  const request = await inbox.take(message => message.type === "run_session_now");
  assert.equal(request.sessionId, "shared");
  assert.equal(request.waitId, "current");
  socket.send(JSON.stringify({ ...request, type: "run_session_now_result", admitted: true }));
  assert.equal((await response).status, 200);
});

test("an older runner's Agent TUI still being prepared at an upgrade is cancelled (#5594)", { timeout: 30_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-pending-tui-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const database = join(root, "control-plane.db");
  const runnerId = "runner-pending-tui";
  const token = `wollipogr_${"t".repeat(43)}`;
  const seed = ControlPlaneDb.open(database);
  const { organizationId, userId } = seed.localIdentityContext();
  try {
    seed.issueRunnerCredential({
      credentialId: "rcred_22222222222222222222222222222222", runnerId, organizationId,
      ownerKind: "organization", ownerId: organizationId, label: "Pending TUI", tokenHash: hashToken(token),
      createdByUserId: userId, now: Date.now(), expiresAt: Date.now() + 60_000,
    });
    seed.createSession({ id: "pending-tui-session", runnerId, workspaceId: null, agentId: null, title: "Pending TUI",
      useWorktree: false, driver: "claude-code", config: {}, now: Date.now(),
      scope: { organizationId, owner: { kind: "organization", organizationId } } });
    // The rows the previous control plane saved before it was replaced, the ordinary shell first.
    for (const [shellId, kind] of [["plain-shell", "shell"], ["pending-tui", "agent_tui"]] as const) {
      assert.ok(seed.applyShellSnapshot(runnerId, { type: "shell_snapshot", shellId, sessionId: "pending-tui-session",
        kind, name: "Terminal", createdAt: 1, pty: true, status: "running", exitCode: null, outputStartSeq: 1,
        outputEndSeq: 0, outputTruncated: false, chunks: [] }, Date.now()));
    }
  } finally { seed.close(); }
  const cp = await startControlPlaneProcess({
    cwd: REPO_ROOT, env: { ...process.env, CONTROL_PLANE_DB: database, CONTROL_PLANE_TOKEN },
  });
  t.after(() => cp.stop());
  // The close can be lost with the connection, so a runner that reconnects still preparing the TUI is
  // asked again.
  for (const attempt of ["first connection", "reconnection"]) {
    const { socket, inbox } = await openSocketWithInbox(`${cp.wsOrigin}/runner`);
    t.after(() => socket.close());
    socket.send(JSON.stringify({ ...runnerRegistration(runnerId, token), providerProfileIds: [] }));
    await inbox.take(message => message.type === "registered");
    // Neither is in the inventory: the shell ended while disconnected, and the TUI has not started yet.
    socket.send(JSON.stringify({ type: "shell_inventory_complete", shellIds: [] }));
    const closed = await inbox.take(message => message.type === "shell_close");
    assert.equal(closed.shellId, "pending-tui", `only the TUI is cancelled on the ${attempt}`);
    const gone = new Promise<void>((resolve) => socket.addEventListener("close", () => resolve(), { once: true }));
    socket.close();
    await gone;
  }
});

test("Add Account completes its profile grant after the start reply is lost", { timeout: 45_000 }, async (t) => {
  const temp = mkdtempSync(join(tmpdir(), "wollipog-add-account-"));
  const databasePath = join(temp, "control-plane.db");
  const ownerToken = loadOrCreateLocalDeviceToken(defaultLocalDeviceTokenPath(databasePath));
  const runnerId = "runner-add-account";
  const token = `wollipogr_${"a".repeat(43)}`;
  const registration = { ...runnerRegistration(runnerId, token), providerProfileIds: [] };
  const seed = ControlPlaneDb.open(databasePath);
  const identity = seed.localIdentityContext();
  seed.issueRunnerCredential({
    credentialId: "rcred_11111111111111111111111111111111",
    runnerId, organizationId: identity.organizationId,
    ownerKind: "organization", ownerId: identity.organizationId,
    label: "Add Account Fixture", tokenHash: hashToken(token), createdByUserId: identity.userId,
    now: Date.now(), expiresAt: Date.now() + 60_000,
  });
  seed.close();
  const child = spawn(process.execPath, ["--import", "tsx", "apps/control-plane/src/index.ts"], {
    cwd: REPO_ROOT,
    env: { ...process.env, CONTROL_PLANE_HOST: "127.0.0.1", CONTROL_PLANE_PORT: "0",
      CONTROL_PLANE_DB: databasePath, CONTROL_PLANE_TOKEN, CONTROL_PLANE_USAGE_PRICING_URL: "off" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  const capture = (chunk: unknown) => { output = (output + String(chunk)).slice(-32_768); };
  child.stdout?.on("data", capture);
  child.stderr?.on("data", capture);
  t.after(async () => { await stopControlPlaneProcess(child); rmSync(temp, { recursive: true, force: true }); });
  const port = await waitForControlPlaneListeningPort(child, { getLogs: () => output });
  const httpBase = `http://127.0.0.1:${port}`;
  const { socket, inbox } = await openSocketWithInbox(`ws://127.0.0.1:${port}/runner`);
  t.after(() => socket.close());
  socket.send(JSON.stringify(registration));
  await inbox.take((message) => message.type === "registered");

  const startLogin = () => fetchWithBearer(`${httpBase}/api/runners/${runnerId}/provider-logins`, ownerToken, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ provider: "claude", label: "Work" }),
  });
  const db = ControlPlaneDb.attach(databasePath);
  t.after(() => db.close());
  const start = startLogin();
  const command = await inbox.take((message) => message.type === "start_provider_login");
  const grantId = String(command.profileGrantId);
  assert.equal(command.accountId, undefined, "Add Account sends no repair target");
  const accountId = String(command.newAccountId);
  assert.match(accountId, /^login-[0-9a-f]{8}$/u);
  const enrolledGrant = db.getProviderProfileGrant(grantId);
  assert.equal(enrolledGrant?.providerAccountId, accountId, "the grant is bound before RPC delivery");
  assert.equal(enrolledGrant?.status, "pending");
  // The fixture runner receives the command and loses its start reply. Its later inventory still arrives.
  const response = await start;
  assert.equal(response.status, 504, await response.clone().text());
  assert.deepEqual(await response.json(), { error: "runner did not respond in time" });
  const profileId = "6f1c2d3e-4a5b-4c6d-8e7f-001122334455";
  socket.send(JSON.stringify({ type: "agents_updated", runnerId, agents: [],
    providerAccounts: [{ id: accountId, label: "Work", provider: "claude", authStatus: "authenticated",
      profile: { id: profileId, access: "pending" } }] }));
  await waitForValue(() => output, (log) => log.includes(`runner ${runnerId} agents: []`), "account report reconciliation");
  const grant = db.getProviderProfileGrant(grantId);
  assert.deepEqual(
    { status: grant?.status, accountId: grant?.providerAccountId, profileId: grant?.profileId },
    { status: "active", accountId, profileId },
  );

  const refused = startLogin();
  const refusedCommand = await inbox.take((message) => message.type === "start_provider_login");
  const refusedGrantId = String(refusedCommand.profileGrantId);
  assert.equal(db.getProviderProfileGrant(refusedGrantId)?.providerAccountId, refusedCommand.newAccountId);
  socket.send(JSON.stringify({ type: "provider_login_result", requestId: refusedCommand.requestId,
    action: "start", ok: false, error: "The new account's id is unavailable on this Machine." }));
  assert.equal((await refused).status, 409);
  assert.equal(db.getProviderProfileGrant(refusedGrantId)?.status, "revoked", "an explicit id refusal spends the grant");
});

test("real /ui route advertises and acknowledges targeted bounded subscriptions", { timeout: 45_000 }, async (t) => {
  const temp = mkdtempSync(join(tmpdir(), "wollipog-ui-route-"));
  const databasePath = join(temp, "control-plane.db");
  const ownerToken = loadOrCreateLocalDeviceToken(defaultLocalDeviceTokenPath(databasePath));
  const operatorToken = "ui-route-project-operator-token";
  const seed = ControlPlaneDb.open(databasePath);
  const identity = seed.localIdentityContext();
  seed.createIdentityMember({
    userId: "usr_ui_route_operator",
    displayName: "UI Route Operator",
    organizationId: identity.organizationId,
    role: "operator",
    now: 1,
  });
  seed.createIdentityMember({
    userId: "usr_ui_route_alice",
    displayName: "UI Route Alice",
    organizationId: identity.organizationId,
    role: "operator",
    now: 1,
  });
  seed.createIdentityMember({
    userId: "usr_ui_route_bob",
    displayName: "UI Route Bob",
    organizationId: identity.organizationId,
    role: "operator",
    now: 1,
  });
  const scopeTeam = seed.createIdentityTeam({
    teamId: "team_ui_route_scope",
    organizationId: identity.organizationId,
    name: "UI Route Scope Team",
    memberUserIds: ["usr_ui_route_operator", "usr_ui_route_alice"],
    now: 1,
  });
  const alicePrivateProject = seed.createProject({
    name: "Alice Private Project",
    scope: {
      organizationId: identity.organizationId,
      owner: { kind: "user", userId: "usr_ui_route_alice" },
    },
    now: 1,
  });
  const secondAlicePrivateProject = seed.createProject({
    name: "Second Alice Private Project",
    scope: {
      organizationId: identity.organizationId,
      owner: { kind: "user", userId: "usr_ui_route_alice" },
    },
    now: 1,
  });
  const bobPrivateProject = seed.createProject({
    name: "Bob Private Project",
    scope: {
      organizationId: identity.organizationId,
      owner: { kind: "user", userId: "usr_ui_route_bob" },
    },
    now: 1,
  });
  const parentAgentToken = "ui-route-parent-agent-token";
  const runnerUiToken = `wollipogr_${"u".repeat(43)}`;
  seed.registerRunner({
    runnerId: "runner-ui-route",
    hostname: "integration-host",
    os: "linux",
    version: "integration",
    workspaces: [{ id: "workspace-1", name: "Workspace", path: "/workspace" }],
    agents: [{
      id: "agent-1",
      name: "Agent",
      command: "agent",
      args: [],
      env: {},
      driver: "claude-code",
      available: true,
      context: { kind: "native" },
    }],
  }, Date.now(), PROTOCOL_VERSION);
  seed.issueRunnerCredential({
    credentialId: "rcred_22222222222222222222222222222222",
    runnerId: "runner-ui-route",
    organizationId: identity.organizationId,
    ownerKind: "organization",
    ownerId: identity.organizationId,
    label: "UI route runner fixture",
    tokenHash: hashToken(runnerUiToken),
    createdByUserId: identity.userId,
    now: Date.now(),
    expiresAt: Date.now() + 60_000,
  });
  assert.deepEqual(seed.setMachineRunnerCapacity("runner-ui-route", 20, 0, Date.now()), {
    ok: true,
    configuration: { configuredUnits: 20, revision: 1 },
  });
  const inferredParentLocation = seed.findProjectLocation("runner-ui-route", "workspace-1");
  assert.ok(inferredParentLocation);
  const parentProject = seed.getProject(inferredParentLocation.projectId);
  assert.ok(parentProject);
  const parentLocation = inferredParentLocation;
  seed.createSession({
    id: "session-agent-parent",
    runnerId: "runner-ui-route",
    workspaceId: "workspace-1",
    projectId: parentProject.id,
    projectLocationId: parentLocation.id,
    agentId: "agent-1",
    title: "Agent Parent",
    useWorktree: false,
    driver: "claude-code",
    config: {},
    scope: {
      organizationId: identity.organizationId,
      owner: { kind: "organization", organizationId: identity.organizationId },
    },
    now: Date.now(),
  });
  seed.updateSessionStatus("session-agent-parent", "running", Date.now());
  assert.equal(seed.setAgentControlCredential(
    "session-agent-parent",
    "runner-ui-route",
    hashToken(parentAgentToken),
    Date.now(),
  ), true);
  seed.upsertGovernancePolicy({
    policyId: "allow-agent-child-route-fixture",
    name: "Allow Agent Child Route Fixture",
    effect: "allow",
    priority: 100,
    enabled: true,
    scope: { toolName: "wollipog.create_session" },
  }, Date.now());
  seed.createDevice({
    id: "dev_ui_route_operator",
    name: "UI Route Operator Device",
    tokenHash: hashToken(operatorToken),
    userId: "usr_ui_route_operator",
    organizationId: identity.organizationId,
    now: 2,
  });
  const legacyRunnerToken = `mamr_${"a".repeat(43)}`;
  const legacyCredentialNow = Date.now();
  seed.issueRunnerCredential({
    credentialId: "rcred_11111111111111111111111111111111",
    runnerId: "runner-legacy-warning",
    organizationId: identity.organizationId,
    ownerKind: "organization",
    ownerId: identity.organizationId,
    label: "Legacy warning fixture",
    tokenHash: hashToken(legacyRunnerToken),
    createdByUserId: identity.userId,
    now: legacyCredentialNow,
    expiresAt: legacyCredentialNow + 60_000,
  });
  seed.close();
  let output = "";
  const child = spawn(
    process.execPath,
    ["--import", "tsx", "apps/control-plane/src/index.ts"],
    {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        CONTROL_PLANE_HOST: "127.0.0.1",
        CONTROL_PLANE_PORT: "0",
        CONTROL_PLANE_DB: databasePath,
        CONTROL_PLANE_TOKEN,
      },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    },
  );
  const capture = (chunk: unknown) => {
    output = (output + String(chunk)).slice(-32_768);
  };
  child.stdout?.on("data", capture);
  child.stderr?.on("data", capture);
  const sockets = new Set<WebSocket>();
  const strictSockets = new Set<StrictSocket>();
  t.after(async () => {
    for (const socket of sockets) {
      if (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING) socket.close();
    }
    for (const socket of strictSockets) {
      if (socket.readyState < 2) socket.close();
    }
    await stopControlPlaneProcess(child);
    rmSync(temp, { recursive: true, force: true });
  });

  const port = await waitForControlPlaneListeningPort(child, { getLogs: () => output });
  const httpBase = `http://127.0.0.1:${port}`;
  const wsBase = `ws://127.0.0.1:${port}`;

  const invalidLegacy = await openSocketWithInbox(`${wsBase}/runner`);
  sockets.add(invalidLegacy.socket);
  invalidLegacy.socket.send(JSON.stringify(runnerRegistration(
    "runner-legacy-rejected",
    `mamr_${"b".repeat(43)}`,
  )));
  await invalidLegacy.inbox.take((message) => message.type === "register_rejected");

  const firstLegacy = await openSocketWithInbox(`${wsBase}/runner`);
  sockets.add(firstLegacy.socket);
  firstLegacy.socket.send(JSON.stringify(runnerRegistration("runner-legacy-warning", legacyRunnerToken)));
  await firstLegacy.inbox.take((message) => message.type === "registered");
  const onlineLegacyRunnerLineCount = () => output
    .split(/\r?\n/u)
    .filter((line) => line.includes("runner online: runner-legacy-warning")).length;
  await waitForValue(
    onlineLegacyRunnerLineCount,
    (count) => count >= 1,
    "the log sentinel after the first legacy runner registration",
  );

  const repeatedLegacy = await openSocketWithInbox(`${wsBase}/runner`);
  sockets.add(repeatedLegacy.socket);
  repeatedLegacy.socket.send(JSON.stringify(runnerRegistration("runner-legacy-warning", legacyRunnerToken)));
  await repeatedLegacy.inbox.take((message) => message.type === "registered");
  await waitForValue(
    onlineLegacyRunnerLineCount,
    (count) => count >= 2,
    "the log sentinel after the repeated legacy runner registration",
  );
  const legacyWarningLines = output
    .split(/\r?\n/u)
    .filter((line) => line.includes("a runner authenticated with a legacy credential"));
  assert.equal(
    legacyWarningLines.length,
    1,
    "only successful authentication warns, at most once per runner process",
  );
  assert.equal(legacyWarningLines[0]!.includes("runner-legacy-warning"), false);
  assert.equal(legacyWarningLines[0]!.includes("mamr_"), false);
  assert.equal(legacyWarningLines[0]!.includes("wollipogr_"), false);
  assert.equal(legacyWarningLines[0]!.includes(legacyRunnerToken), false);

  const credentialResponse = await fetch(`${httpBase}/api/runner-credentials`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${ownerToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ runnerId: "runner-credential-route-fixture", label: "UI route integration" }),
  });
  assert.equal(credentialResponse.status, 201, await credentialResponse.clone().text());
  const credential = await credentialResponse.json() as { token: string };
  assert.match(credential.token, /^wollipogr_[A-Za-z0-9_-]{43}$/u);

  const { socket: runner, inbox: runnerInbox } = await openSocketWithInbox(`${wsBase}/runner`);
  sockets.add(runner);
  runner.send(JSON.stringify({
    type: "register",
    token: runnerUiToken,
    protocolVersion: RUNNER_CAPABILITY_MIN_PROTOCOL.providerLoginNewAccountId - 1,
    runner: {
      runnerId: "runner-ui-route",
      hostname: "integration-host",
      os: "linux",
      version: "integration",
      workspaces: [{ id: "workspace-1", name: "Workspace", path: "/workspace" }],
      agents: [{
        id: "agent-1",
        name: "Agent",
        command: "agent",
        args: [],
        env: {},
        driver: "claude-code",
        available: true,
        context: { kind: "native" },
      }],
    },
    sessionSnapshots: [
      sessionSnapshot("session-target"),
      sessionSnapshot("session-other"),
      { ...sessionSnapshot("session-history"), status: "stopped", seq: 3, historyEpoch: 9 },
      { ...sessionSnapshot("session-agent-parent"), status: "running" },
    ],
    providerProfileIds: [],
  }));
  const registeredRunner = await runnerInbox.take((message) => message.type === "registered");
  assert.deepEqual(registeredRunner.runnerCapacity, { configuredUnits: 20, revision: 1 },
    "reconnect receives the durable control-plane capacity before orphaned work recovers");

  const ordinaryCapacityChange = await fetch(`${httpBase}/api/runners/runner-ui-route/capacity`, {
    method: "PUT",
    headers: {
      authorization: `Bearer ${operatorToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ configuredUnits: 24, expectedRevision: 1 }),
  });
  assert.equal(ordinaryCapacityChange.status, 403, "an ordinary organization member cannot change capacity");
  const ownerCapacityChange = await fetchWithBearer(
    `${httpBase}/api/runners/runner-ui-route/capacity`,
    ownerToken,
    {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ configuredUnits: 24, expectedRevision: 1 }),
    },
  );
  assert.equal(ownerCapacityChange.status, 200, await ownerCapacityChange.clone().text());
  assert.deepEqual(await ownerCapacityChange.json(), {
    capacity: { configuredUnits: 24, revision: 2 },
  });
  const liveCapacityChange = await runnerInbox.take((message) => message.type === "configure_runner_capacity");
  assert.deepEqual(liveCapacityChange, {
    type: "configure_runner_capacity",
    configuredUnits: 24,
    revision: 2,
  }, "an online runner receives the authoritative revision without restarting");
  runner.send(JSON.stringify({
    type: "runner_capacity_status",
    status: {
      configuredUnits: 24,
      revision: 2,
      authority: "control_plane",
      usedUnits: 12,
      availableUnits: 12,
      queuedSessions: 2,
      dimensions: {
        activeTurns: { used: 2, limit: 24, available: 22 },
        residentProcessUnits: { used: 12, limit: 24, available: 12 },
        retainedSessions: { used: 3, limit: null, available: null },
        parkedSessions: 3,
        idleProcessPolicy: "retain",
      },
      blockers: [{
        kind: "agent_quota",
        description: "agent-1 is using 4 of 4 provider slots",
        usedUnits: 4,
        limitUnits: 4,
        requiredUnits: 1,
        waitingSessions: 2,
        agentId: "agent-1",
      }],
    },
  }));
  const capacityView = await waitForValue(
    async () => (await (await fetchWithBearer(`${httpBase}/api/runners`, ownerToken)).json() as {
      runners: Array<{ runnerId: string; capacity?: { usedUnits?: number; blockers?: Array<{ kind: string }> } }>;
    }).runners.find((candidate) => candidate.runnerId === "runner-ui-route")?.capacity,
    (capacity) => capacity?.usedUnits === 12,
    "the runner capacity report in the authenticated Machine view",
  );
  assert.equal(capacityView?.blockers?.[0]?.kind, "agent_quota");

  const ordinaryProviderLogin = await fetch(`${httpBase}/api/runners/runner-ui-route/provider-logins`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${operatorToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ provider: "claude", label: "Work" }),
  });
  assert.equal(ordinaryProviderLogin.status, 403, "an ordinary member cannot mutate Machine credentials");
  const diagnostic = { code: "managed_profile_directory", component: "profiles_root", reason: "group_or_other_write" };
  const uncertainDiagnostic = { code: "managed_profile_directory", component: "os_home",
    reason: "may_have_changed", failureReason: "identity_changed" };
  const startFailures = [
    { peer: { error: "secret /private", directoryDiagnostic: { ...diagnostic, path: "/private", cause: "secret" } },
      expected: { error: PROVIDER_LOGIN_START_FAILURE, directoryDiagnostic: diagnostic } },
    { peer: { error: "secret /private", directoryDiagnostic: { ...uncertainDiagnostic, source: "secret" } },
      expected: { error: PROVIDER_LOGIN_START_UNCERTAIN, directoryDiagnostic: uncertainDiagnostic } },
    { peer: { error: "secret /private", directoryDiagnostic: { ...uncertainDiagnostic, failureReason: "may_have_changed" } },
      expected: { error: PROVIDER_LOGIN_START_FAILURE } },
    { peer: { error: "ENOENT /private secret" }, expected: { error: PROVIDER_LOGIN_START_FAILURE } },
    { peer: {}, expected: { error: PROVIDER_LOGIN_START_FAILURE } },
    { peer: { error: "Account label must contain 1 to 100 characters." },
      expected: { error: "Account label must contain 1 to 100 characters." } },
    { peer: { error: "Codex plugin inheritance could not identify a supported launcher form. Use a supported Codex launcher form; see docs/codex-plugin-launchers.md." },
      expected: { error: "Codex plugin inheritance could not identify a supported launcher form. Use a supported Codex launcher form; see docs/codex-plugin-launchers.md." } },
    { peer: { error: "Codex plugin inheritance could not read /private secret" },
      expected: { error: PROVIDER_LOGIN_START_FAILURE } },
  ];
  for (const [index, fixture] of startFailures.entries()) {
    const label = `Diagnostic Fixture ${index}`;
    const pendingResponse = fetchWithBearer(`${httpBase}/api/runners/runner-ui-route/provider-logins`, ownerToken, {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ provider: "claude", label }),
    });
    const command = await runnerInbox.take((message) => message.type === "start_provider_login");
    assert.equal(command.label, label, "the earlier unauthorized request dispatched no runner command");
    runner.send(JSON.stringify({ type: "provider_login_result", requestId: command.requestId,
      action: "start", ok: false, ...fixture.peer }));
    const response = await pendingResponse;
    assert.equal(response.status, 409);
    assert.deepEqual(await response.json(), fixture.expected);
  }
  assert.equal(runnerInbox.has((message) => message.type === "start_provider_login"), false);
  const unknownAccountLogin = await fetchWithBearer(
    `${httpBase}/api/runners/runner-ui-route/provider-logins`,
    ownerToken,
    { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ accountId: "account-not-advertised" }) },
  );
  assert.equal(unknownAccountLogin.status, 409,
    "an account absent from the Machine snapshot cannot bypass a saved installation choice");
  const providerLoginResponse = fetchWithBearer(
    `${httpBase}/api/runners/runner-ui-route/provider-logins`,
    ownerToken,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider: "claude", label: "Work" }),
    },
  );
  const providerLoginCommand = await runnerInbox.take((message) => message.type === "start_provider_login");
  const publications = new DatabaseSync(databasePath, { timeout: ATTACHED_DB_BUSY_TIMEOUT_MS });
  t.after(() => publications.close());
  const publicationIntent = publications.prepare("SELECT record FROM provider_profile_publication_intents WHERE intent_key=?")
    .get(`request:${providerLoginCommand.requestId}`) as { record: string } | undefined;
  assert.ok(publicationIntent, "actual HTTP Add Account committed enrollment before its stub runner received the RPC");
  const loginTicket = JSON.parse(publicationIntent.record) as { grantId: string; ticket: string; profileId: string | null; kind: string };
  assert.equal(loginTicket.grantId, providerLoginCommand.profileGrantId);
  assert.equal(loginTicket.kind, "login");
  assert.equal(loginTicket.profileId, null, "a dispatch does not invent the future HOME identity");
  assert.match(loginTicket.ticket, /^[a-f0-9]{64}$/u);
  assert.equal(providerLoginCommand.provider, "claude");
  assert.equal(providerLoginCommand.label, "Work");
  assert.equal(providerLoginCommand.newAccountId, undefined, "a legacy runner receives no proposed id");
  const grantAccountId = () => (publications.prepare("SELECT provider_account_id FROM provider_profile_grants WHERE grant_id=?")
    .get(loginTicket.grantId) as { provider_account_id: string }).provider_account_id;
  assert.equal(grantAccountId(), `login:${loginTicket.grantId}`);
  assert.match(String(providerLoginCommand.profileGrantId), /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,
    "a v225 runner creates the new account as a managed profile granted to this control plane (#3239)");
  const providerLogin = {
    operationId: "login_12345678-1234-4123-8123-123456789abc",
    accountId: "work",
    label: "Work",
    provider: "claude",
    status: "awaiting_code",
    verificationUrl: "https://claude.ai/oauth/authorize",
    expectsCode: true,
    startedAt: Date.now(),
  };
  runner.send(JSON.stringify({
    type: "provider_login_result",
    requestId: providerLoginCommand.requestId,
    action: "start",
    ok: true,
    login: providerLogin,
  }));
  const startedProviderLogin = await providerLoginResponse;
  assert.equal(startedProviderLogin.status, 201, await startedProviderLogin.clone().text());
  assert.equal(grantAccountId(), providerLogin.accountId, "the reply binds the legacy placeholder");

  const submitCodeResponse = fetchWithBearer(
    `${httpBase}/api/runners/runner-ui-route/provider-logins/${providerLogin.operationId}/code`,
    ownerToken,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: "transient-response" }),
    },
  );
  const codeCommand = await runnerInbox.take((message) => message.type === "submit_provider_login_code");
  assert.equal(codeCommand.code, "transient-response");
  const evidenceRows = publications.prepare("SELECT record FROM provider_profile_publication_events ORDER BY seq LIMIT 65")
    .all() as unknown as Array<{ record: string }>;
  assert.doesNotMatch(JSON.stringify(evidenceRows), /transient-response|Blocked Fixture|Still Blocked/,
    "the publication ledger does not store auth codes or account labels");
  runner.send(JSON.stringify({
    type: "provider_login_result",
    requestId: codeCommand.requestId,
    action: "submit_code",
    ok: true,
    login: { ...providerLogin, status: "waiting_for_provider", expectsCode: false },
  }));
  assert.equal((await submitCodeResponse).status, 200);

  const cancelLoginResponse = fetchWithBearer(
    `${httpBase}/api/runners/runner-ui-route/provider-logins/${providerLogin.operationId}`,
    ownerToken,
    { method: "DELETE" },
  );
  const cancelCommand = await runnerInbox.take((message) => message.type === "cancel_provider_login");
  runner.send(JSON.stringify({
    type: "provider_login_result",
    requestId: cancelCommand.requestId,
    action: "cancel",
    ok: true,
    login: { ...providerLogin, status: "cancelled", expectsCode: false, verificationUrl: undefined },
  }));
  assert.equal((await cancelLoginResponse).status, 200);
  assert.equal((publications.prepare("SELECT record FROM provider_profile_publication_intents WHERE intent_key=?")
    .get(`request:${providerLoginCommand.requestId}`) as { record: string }).record, publicationIntent.record,
  "cancellation preserves the exact durable intent");

  runner.send(JSON.stringify({ type: "provider_logins_updated", runnerId: "runner-ui-route", logins: [providerLogin] }));
  const projectedProviderLogins = await waitForValue(
    async () => (await (await fetchWithBearer(`${httpBase}/api/runners`, ownerToken)).json() as {
      runners: Array<{ runnerId: string; providerLogins?: unknown[] }>;
    }).runners.find((candidate) => candidate.runnerId === "runner-ui-route")?.providerLogins,
    (logins) => logins?.length === 1,
    "the provider sign-in projection in the authenticated Machine view",
  );
  assert.equal(projectedProviderLogins?.length, 1);
  const dismissUrl = `${httpBase}/api/runners/runner-ui-route/provider-logins/${providerLogin.operationId}/dismiss`;
  assert.equal((await fetchWithBearer(dismissUrl, operatorToken, { method: "PUT" })).status, 403);
  assert.equal((await fetchWithBearer(dismissUrl, ownerToken, { method: "PUT" })).status, 409,
    "an active sign-in cannot be acknowledged as a failed notice");
  const failedLogin = { ...providerLogin, status: "failed", expectsCode: false, verificationUrl: undefined };
  runner.send(JSON.stringify({ type: "provider_logins_updated", runnerId: "runner-ui-route", logins: [failedLogin] }));
  await waitForValue(
    async () => (await (await fetchWithBearer(`${httpBase}/api/runners`, ownerToken)).json() as {
      runners: Array<{ runnerId: string; providerLogins?: Array<{ status: string }> }>;
    }).runners.find(candidate => candidate.runnerId === "runner-ui-route")?.providerLogins?.[0]?.status,
    status => status === "failed", "failed provider sign-in notice",
  );
  assert.equal((await fetchWithBearer(dismissUrl, ownerToken, { method: "PUT" })).status, 200);
  assert.equal((await fetchWithBearer(dismissUrl, ownerToken, { method: "PUT" })).status, 200,
    "acknowledgment is idempotent");
  const loginProjection = async () => (await (await fetchWithBearer(`${httpBase}/api/runners`, ownerToken)).json() as {
    runners: Array<{ runnerId: string; providerLogins?: Array<{ operationId: string }> }>;
  }).runners.find(candidate => candidate.runnerId === "runner-ui-route")?.providerLogins;
  assert.deepEqual(await loginProjection(), [], "reload reads a durable acknowledgment");
  const { socket: dismissalUi, inbox: dismissalInbox } = await openSocketWithInbox(authenticatedUiUrl(wsBase, ownerToken));
  try {
    const dismissalSnapshot = await dismissalInbox.take(message => message.type === "snapshot");
    assert.deepEqual((dismissalSnapshot.runners as Array<{ runnerId: string; providerLogins?: unknown[] }>)
      .find(candidate => candidate.runnerId === "runner-ui-route")?.providerLogins, [],
      "a fresh WebSocket connection projects the persisted acknowledgment");
    runner.send(JSON.stringify({ type: "provider_logins_updated", runnerId: "runner-ui-route", logins: [failedLogin] }));
    const dismissalDelta = await dismissalInbox.take(message => message.type === "runner_upsert" &&
      (message.runner as { runnerId: string }).runnerId === "runner-ui-route");
    assert.deepEqual((dismissalDelta.runner as { providerLogins: unknown[] }).providerLogins, [],
      "runner updates cannot resurrect the dismissed attempt");
  } finally {
    dismissalUi.close();
  }
  const subsequentLogin = { ...failedLogin, operationId: "login_subsequent-failure" };
  runner.send(JSON.stringify({ type: "provider_logins_updated", runnerId: "runner-ui-route",
    logins: [failedLogin, subsequentLogin] }));
  await waitForValue(loginProjection,
    logins => logins?.length === 1 && logins[0]?.operationId === subsequentLogin.operationId,
    "a subsequent failure is visible while the dismissed attempt stays hidden");
  runner.send(JSON.stringify({ type: "provider_logins_updated", runnerId: "runner-ui-route",
    logins: [{ ...failedLogin, sessionId: "session-recovery" }] }));
  await waitForValue(loginProjection, logins => logins?.length === 1, "session recovery is preserved");
  assert.equal((await fetchWithBearer(dismissUrl, ownerToken, { method: "PUT" })).status, 409,
    "session authentication recovery is outside machine-notice dismissal");

  const ordinaryProviderLogins = (await (await fetchWithBearer(
    `${httpBase}/api/runners`, operatorToken,
  )).json() as { runners: Array<{ runnerId: string; providerLogins?: unknown[] }> })
    .runners.find((candidate) => candidate.runnerId === "runner-ui-route")?.providerLogins;
  assert.equal(ordinaryProviderLogins, undefined, "one-time provider sign-in material is visible only to Machine managers");

  runner.send(JSON.stringify({
    type: "agents_updated",
    runnerId: "runner-ui-route",
    agents: [{
      id: "agent-1",
      name: "Agent",
      command: "agent",
      args: [],
      env: {},
      driver: "claude-code",
      available: true,
      context: { kind: "native" },
    }],
    providerAccounts: [
      { id: "work", label: "Work", provider: "claude", authStatus: "authenticated" },
      // Another control plane's profile on the same Machine (#3240).
      { id: "theirs", label: "Theirs", provider: "claude", authStatus: "authenticated",
        profile: { id: "7f1c2d3e-4a5b-4c6d-8e7f-001122334455", access: "not_granted" } },
    ],
  }));
  await waitForValue(
    async () => (await (await fetchWithBearer(`${httpBase}/api/runners`, ownerToken)).json() as {
      runners: Array<{ runnerId: string; providerAccounts?: Array<{ id: string }> }>;
    }).runners.find((candidate) => candidate.runnerId === "runner-ui-route")?.providerAccounts,
    (accounts) => accounts?.some((account) => account.id === "work") === true &&
      accounts.some((account) => account.id === "theirs"),
    "the advertised provider accounts in the Machine view",
  );
  const defaultUrl = `${httpBase}/api/runners/runner-ui-route/provider-account-defaults/claude`;
  const defaultBody = { accountId: "work", expectedRevision: 0 };
  const ordinaryDefaultChange = await fetchWithBearer(defaultUrl, operatorToken, {
    method: "PUT", body: JSON.stringify(defaultBody), headers: { "content-type": "application/json" },
  });
  assert.equal(ordinaryDefaultChange.status, 403, "only a Machine manager can change the default account");
  const wrongProviderDefault = await fetchWithBearer(
    `${httpBase}/api/runners/runner-ui-route/provider-account-defaults/codex`, ownerToken,
    { method: "PUT", body: JSON.stringify(defaultBody), headers: { "content-type": "application/json" } },
  );
  assert.equal(wrongProviderDefault.status, 409, "a default cannot point at another provider's account");
  const savedDefault = await fetchWithBearer(defaultUrl, ownerToken, {
    method: "PUT", body: JSON.stringify(defaultBody), headers: { "content-type": "application/json" },
  });
  assert.equal(savedDefault.status, 200);
  assert.deepEqual(await savedDefault.json(), {
    providerAccountDefault: { provider: "claude", accountId: "work", revision: 1 },
  });
  const staleDefaultChange = await fetchWithBearer(defaultUrl, ownerToken, {
    method: "PUT", body: JSON.stringify(defaultBody), headers: { "content-type": "application/json" },
  });
  assert.equal(staleDefaultChange.status, 409);
  const notGrantedDefault = await fetchWithBearer(defaultUrl, ownerToken, {
    method: "PUT", body: JSON.stringify({ accountId: "theirs", expectedRevision: 1 }), headers: { "content-type": "application/json" },
  });
  assert.equal(notGrantedDefault.status, 409, "a profile only other control planes may use is not a default here (#3240)");
  assert.equal((await notGrantedDefault.json() as { code?: string }).code, "PROVIDER_PROFILE_NOT_GRANTED");
  const projectedDefaults = await waitForValue(
    async () => (await (await fetchWithBearer(`${httpBase}/api/runners`, ownerToken)).json() as {
      runners: Array<{ runnerId: string; providerAccountDefaults?: Array<{ provider: string; accountId: string }> }>;
    }).runners.find((candidate) => candidate.runnerId === "runner-ui-route")?.providerAccountDefaults,
    (choices) => choices?.some((choice) => choice.provider === "claude" && choice.accountId === "work") === true,
    "the saved provider account default in the Machine view",
  );
  assert.equal(projectedDefaults?.length, 1);
  // Versioned policy (#4353): a Machine manager writes it, its writes detect conflicts, and an older
  // client's route can no longer replace it.
  const policyUrl = `${httpBase}/api/runners/runner-ui-route/provider-account-policies/claude`;
  const putPolicy = (token: string, body: unknown, url = policyUrl) => fetchWithBearer(url, token, {
    method: "PUT", body: JSON.stringify(body), headers: { "content-type": "application/json" },
  });
  const priorityBody = { mode: "priority", priorityAccountIds: ["work"], expectedRevision: 1 };
  assert.equal((await putPolicy(operatorToken, priorityBody)).status, 403, "only a Machine manager can change the policy");
  assert.equal((await putPolicy(ownerToken, { ...priorityBody, mode: "unrecognized_mode" })).status, 400, "no mode beyond the ones this release enforces");
  assert.equal((await putPolicy(ownerToken, { ...priorityBody, priorityAccountIds: ["nope"] })).status, 409, "a new entry must exist on the Machine");
  const notGrantedOrder = await putPolicy(ownerToken, { ...priorityBody, priorityAccountIds: ["work", "theirs"] });
  assert.equal(notGrantedOrder.status, 409);
  assert.equal((await notGrantedOrder.json() as { code?: string }).code, "PROVIDER_PROFILE_NOT_GRANTED");
  assert.equal((await putPolicy(ownerToken, { ...priorityBody, expectedRevision: 0 })).status, 409, "a stale revision is refused");
  const savedPolicy = await putPolicy(ownerToken, priorityBody);
  assert.equal(savedPolicy.status, 200);
  assert.deepEqual(await savedPolicy.json(), { providerAccountPolicy: {
    provider: "claude", accountId: null, revision: 2, mode: "priority", schemaVersion: 1, fixedAccountId: "work", priorityAccountIds: ["work"],
  } });
  const olderClientWrite = await fetchWithBearer(defaultUrl, ownerToken, {
    method: "PUT", body: JSON.stringify({ accountId: "work", expectedRevision: 2 }), headers: { "content-type": "application/json" },
  });
  assert.equal(olderClientWrite.status, 409, "an older client can't silently overwrite Priority Order");
  const olderClientRefusal = await olderClientWrite.json() as { code?: string; error?: string; current?: unknown };
  assert.equal(olderClientRefusal.code, "PROVIDER_ACCOUNT_POLICY_NOT_FIXED");
  assert.equal(olderClientRefusal.current, undefined, "it isn't told to retry as if it lost a race");
  const preview = await fetchWithBearer(`${httpBase}/api/runners/runner-ui-route/provider-account-selection?provider=claude`, ownerToken);
  assert.equal(preview.status, 200);
  assert.equal((await preview.json() as { mode?: string }).mode, "priority");
  assert.equal((await fetchWithBearer(`${httpBase}/api/runners/runner-ui-route/provider-account-selection`, ownerToken)).status, 400);
  assert.equal((await fetchWithBearer(`${httpBase}/api/runners/runner-ui-route/provider-account-selection?provider=claude&workspaceId=no-such-workspace`, ownerToken)).status, 404,
    "a preview reads only a workspace its caller could launch in");
  assert.equal((await fetchWithBearer(`${httpBase}/api/runners/runner-ui-route/provider-account-selection?provider=claude&projectId=no-such-project`, ownerToken)).status, 404,
    "and only a project its caller could launch in");
  assert.equal((await fetchWithBearer(`${httpBase}/api/runners/runner-ui-route/provider-account-selection?provider=claude&noProject=1`, ownerToken)).status, 200);
  const restoredFixed = await putPolicy(ownerToken, { mode: "fixed", expectedRevision: 2 });
  assert.equal(restoredFixed.status, 200);
  assert.equal((await restoredFixed.json() as { providerAccountPolicy: { accountId?: string } }).providerAccountPolicy.accountId, "work",
    "returning to Default Account restores the saved default");
  // Provider profiles (#3239): registration carries the complete grant list for the profiles the
  // runner reports, and adoption runs behind the central auth gate and the mutation audit.
  assert.deepEqual(registeredRunner.providerProfileGrants, [], "a v225 runner is told its scope holds no grants yet");
  const adoptProfileUrl = `${httpBase}/api/runners/runner-ui-route/provider-accounts/work/adopt-profile`;
  const adoptProfileInit = {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ acknowledgeProfileAdoption: true }),
  };
  const memberAdoption = await fetch(adoptProfileUrl, {
    ...adoptProfileInit, headers: { ...adoptProfileInit.headers, authorization: `Bearer ${operatorToken}` },
  });
  assert.equal(memberAdoption.status, 403, "an ordinary member cannot grant a provider profile");
  const adoptionResponse = fetchWithBearer(adoptProfileUrl, ownerToken, adoptProfileInit);
  const adoption = await runnerInbox.take((message) => message.type === "adopt_provider_profile");
  assert.equal(adoption.accountId, "work");
  runner.send(JSON.stringify({
    type: "adopt_provider_profile_result", requestId: adoption.requestId, ok: true, profileId: "6f1c2d3e-4a5b-4c6d-8e7f-001122334455",
  }));
  const adoptionReply = await adoptionResponse;
  assert.equal(adoptionReply.status, 200);
  assert.deepEqual(await adoptionReply.json(), {
    status: "active", profileId: "6f1c2d3e-4a5b-4c6d-8e7f-001122334455", grantId: adoption.grantId,
  });
  const profileAudit = (await (await fetchWithBearer(`${httpBase}/api/identity/mutation-audit?limit=100`, ownerToken)).json() as {
    audit: Array<{ method: string; route: string; statusCode: number }>;
  }).audit;
  assert.equal(profileAudit.some((entry) => entry.method === "POST" &&
    entry.route === "/api/runners/:id/provider-accounts/:accountId/adopt-profile" && entry.statusCode === 200), true,
    "profile adoption is attributed in the mutation audit");
  const ordinaryAccountRemoval = await fetch(`${httpBase}/api/runners/runner-ui-route/provider-accounts/work`, {
    method: "DELETE",
    headers: { authorization: `Bearer ${operatorToken}` },
  });
  assert.equal(ordinaryAccountRemoval.status, 403, "an ordinary member cannot remove Machine credentials");
  const unknownAccountRemoval = await fetchWithBearer(
    `${httpBase}/api/runners/runner-ui-route/provider-accounts/not-advertised`,
    ownerToken,
    { method: "DELETE" },
  );
  assert.equal(unknownAccountRemoval.status, 404);
  const refusedRemovalResponse = fetchWithBearer(
    `${httpBase}/api/runners/runner-ui-route/provider-accounts/work`,
    ownerToken,
    { method: "DELETE" },
  );
  // The adopted grant is revoked, and the runner told to stop using it, before removal is sent; the
  // removal is only sent once that reply arrives, so a refused removal still revokes.
  const removalRevocation = await runnerInbox.take((message) => message.type === "revoke_provider_profile_grant");
  assert.deepEqual([removalRevocation.profileId, removalRevocation.grantId], ["6f1c2d3e-4a5b-4c6d-8e7f-001122334455", adoption.grantId]);
  runner.send(JSON.stringify({
    type: "revoke_provider_profile_grant_result", requestId: removalRevocation.requestId, ok: true, markerUpdated: true,
  }));
  const refusedRemoval = await runnerInbox.take((message) => message.type === "remove_provider_account");
  runner.send(JSON.stringify({
    type: "remove_provider_account_result",
    requestId: refusedRemoval.requestId,
    ok: false,
    error: "A sign-in is running for this account. Cancel it before removing the account.",
  }));
  const refusedRemovalReply = await refusedRemovalResponse;
  assert.equal(refusedRemovalReply.status, 409);
  assert.match((await refusedRemovalReply.json() as { error: string }).error, /sign-in is running/u);
  const accountRemovalResponse = fetchWithBearer(
    `${httpBase}/api/runners/runner-ui-route/provider-accounts/work`,
    ownerToken,
    { method: "DELETE" },
  );
  const accountRemoval = await runnerInbox.take((message) => message.type === "remove_provider_account");
  assert.equal(accountRemoval.accountId, "work");
  assert.equal(accountRemoval.runnerId, "runner-ui-route");
  runner.send(JSON.stringify({
    type: "remove_provider_account_result",
    requestId: accountRemoval.requestId,
    ok: true,
    credentialsRetained: true,
  }));
  const accountRemovalReply = await accountRemovalResponse;
  assert.equal(accountRemovalReply.status, 200);
  assert.deepEqual(await accountRemovalReply.json(), { removed: true, credentialsRetained: true });
  runner.send(JSON.stringify({
    type: "agent_control_credential",
    sessionId: "session-agent-parent",
    tokenHash: hashToken(parentAgentToken),
  }));
  const parentCredentialBound = await runnerInbox.take((message) =>
    message.type === "agent_control_credential_registered" && message.sessionId === "session-agent-parent");
  assert.equal(parentCredentialBound.accepted, true);

  // Exercise the production auth and POST /api/sessions route together. In particular, an
  // agent-authenticated omission must reach SessionsService unchanged so it can inherit from the
  // credential's exact parent instead of being normalized to No Project by human ownership logic.
  const agentChildResponse = await fetch(`${httpBase}/api/sessions`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${parentAgentToken}`,
      [WOLLIPOG_AGENT_ACTOR_SESSION_HEADER]: "session-agent-parent",
      "content-type": "application/json",
    },
    body: JSON.stringify({
      runnerId: "runner-ui-route",
      workspaceId: "workspace-1",
      agentId: "agent-1",
      useWorktree: false,
    }),
  });
  const agentChild = await agentChildResponse.json() as {
    id: string;
    parentSessionId: string | null;
    projectId: string | null;
    projectLocationId: string | null;
    error?: string;
  };
  assert.equal(agentChildResponse.status, 201, agentChild.error);
  assert.equal(agentChild.parentSessionId, "session-agent-parent");
  assert.equal(agentChild.projectId, parentProject.id);
  assert.equal(agentChild.projectLocationId, parentLocation.id);
  await runnerInbox.take((message) =>
    message.type === "start_session" &&
    (message.spec as { sessionId?: unknown } | undefined)?.sessionId === agentChild.id);

  const memberSearch = await fetch(`${httpBase}/api/search?q=session`, {
    headers: { authorization: `Bearer ${operatorToken}` },
  });
  assert.equal(memberSearch.status, 200, "an authorized scoped member can search accessible transcripts");

  const scopedReveal = fetch(`${httpBase}/api/runners/runner-ui-route/host-action`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${operatorToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ kind: "reveal", path: "/workspace" }),
  });
  const revealRequest = await runnerInbox.take((message) => message.type === "host_action");
  runner.send(JSON.stringify({
    type: "host_action_result",
    requestId: revealRequest.requestId,
    ok: true,
  }));
  assert.equal((await scopedReveal).status, 200, "an authorized scoped member can reveal an exact workspace root");
  const invalidScopedReveal = await fetch(`${httpBase}/api/runners/runner-ui-route/host-action`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${operatorToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ kind: "reveal", path: "/not-a-workspace" }),
  });
  assert.equal(invalidScopedReveal.status, 400, "member scope does not bypass the exact workspace-root gate");

  const ownerFetch = (path: string, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    headers.set("x-wollipog-ui-protocol", String(PROTOCOL_VERSION));
    return fetchWithBearer(`${httpBase}${path}`, ownerToken, { ...init, headers });
  };

  for (const body of [
    { action: "commit", message: "must stay isolated" },
    { action: "diff", scope: "uncommitted" },
    { action: "github_review_sync" },
    { action: "forge_review_sync" },
    { action: "request_diff", requestUrl: "https://github.com/owner/repo/pull/1" },
  ]) {
    const response = await ownerFetch("/api/sessions/session-target/git", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    assert.equal(response.status, 409);
    assert.match(
      (await response.json() as { error: string }).error,
      /requires a linked worktree session/,
    );
  }
  assert.equal(
    runnerInbox.has((message) => message.type === "git_action" && message.sessionId === "session-target"),
    false,
    "primary-checkout mutation and diff requests are rejected before runner dispatch",
  );

  for (const action of ["status", "summary"] as const) {
    const pending = ownerFetch("/api/sessions/session-target/git", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action }),
    });
    const request = await runnerInbox.take((message) =>
      message.type === "git_action" &&
      message.sessionId === "session-target" &&
      (message.action as { kind?: string } | undefined)?.kind === action);
    assert.equal("worktreePath" in request, false, "primary reads omit caller-selected paths on the wire");
    runner.send(JSON.stringify({
      type: "git_result",
      requestId: request.requestId,
      ok: true,
      data: action === "summary"
        ? {
            summary: {
              branch: "main",
              ahead: 0,
              behind: 0,
              hasChanges: false,
              addedLines: 0,
              deletedLines: 0,
              remoteUrl: null,
              pr: null,
              checks: null,
            },
          }
        : { status: { branch: "main", ahead: 0, behind: 0, files: [] } },
    }));
    assert.equal((await pending).status, 200);
  }

  const invalidSurface = await ownerFetch("/api/sessions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      runnerId: "runner-ui-route",
      workspaceId: "workspace-1",
      projectId: null,
      projectLocationId: null,
      agentId: "agent-1",
      useWorktree: false,
      launchSurface: "future_surface",
    }),
  });
  assert.equal(invalidSurface.status, 400);
  assert.match((await invalidSurface.json() as { error: string }).error, /launchSurface/);

  // #5594: a client that predates the removal is told why, and nothing is created in its place.
  const createBody = (launchSurface?: string) => JSON.stringify({
    runnerId: "runner-ui-route",
    workspaceId: "workspace-1",
    projectId: null,
    projectLocationId: null,
    agentId: "agent-1",
    useWorktree: false,
    ...(launchSurface ? { launchSurface } : {}),
  });
  const create = (launchSurface?: string) => ownerFetch("/api/sessions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: createBody(launchSurface),
  });
  const retiredSurface = await create("native_tui");
  assert.equal(retiredSurface.status, 409);
  assert.deepEqual(await retiredSurface.json(), { error: NATIVE_TUI_REMOVED_REASON });

  const created = await create("direct");
  assert.equal(created.status, 201);
  const createdSessionId = (await created.json() as { id: string }).id;
  const startRequest = await runnerInbox.take((message) => message.type === "start_session");
  assert.equal((startRequest.spec as { sessionId: string }).sessionId, createdSessionId,
    "the refused launch never reached the runner");

  const openShell = (body: Record<string, unknown>) => ownerFetch(`/api/sessions/${createdSessionId}/shells`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const retiredShell = await openShell({ kind: "agent_tui" });
  assert.equal(retiredShell.status, 409);
  assert.deepEqual(await retiredShell.json(), { error: NATIVE_TUI_REMOVED_REASON });
  const plainOpen = openShell({});
  const plainRequest = await runnerInbox.take((message) =>
    message.type === "shell_open" && message.sessionId === createdSessionId);
  assert.equal(plainRequest.kind, "shell", "the refused open never reached the runner, as a shell or otherwise");
  runner.send(JSON.stringify({ type: "shell_open_result", requestId: plainRequest.requestId, ok: true, pty: true }));
  assert.equal((await plainOpen).status, 200);

  // A runner that predates the removal reconnects with a live TUI. It is closed; its session and the
  // session's ordinary shell are not.
  const replay = (shellId: string, kind: "shell" | "agent_tui", status: "running" | "exited") => runner.send(JSON.stringify({
    type: "shell_snapshot", shellId, sessionId: createdSessionId, kind, name: "Terminal", createdAt: 1, pty: true,
    status, exitCode: status === "exited" ? 0 : null, outputStartSeq: 1, outputEndSeq: 0, outputTruncated: false, chunks: [],
  }));
  replay("older-runner-exited-tui", "agent_tui", "exited");
  replay(plainRequest.shellId as string, "shell", "running");
  replay("older-runner-tui", "agent_tui", "running");
  runner.send(JSON.stringify({ type: "shell_inventory_complete",
    shellIds: ["older-runner-exited-tui", plainRequest.shellId, "older-runner-tui"] }));
  const closed = await runnerInbox.take((message) => message.type === "shell_close");
  assert.equal(closed.shellId, "older-runner-tui", "only the live TUI is closed");
  runner.send(JSON.stringify({ type: "shell_exit", sessionId: createdSessionId, shellId: "older-runner-tui", code: null }));
  const shellList = await ownerFetch(`/api/sessions/${createdSessionId}/shells`);
  assert.equal(shellList.status, 200, "a session with retained TUI rows still lists its shells");
  assert.equal((await shellList.json() as { shells: Array<{ shellId: string; status: string }> }).shells
    .find((shell) => shell.shellId === plainRequest.shellId)?.status, "running");
  assert.equal((await ownerFetch(`/api/sessions/${createdSessionId}`)).status, 200);

  const malformedGuardrail = await ownerFetch(`/api/sessions/${createdSessionId}/config`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ costBudgetUsd: "5" }),
  });
  assert.equal(malformedGuardrail.status, 400);
  assert.match((await malformedGuardrail.json() as { error: string }).error, /finite number/);
  assert.equal((await (await ownerFetch(`/api/sessions/${createdSessionId}`)).json() as {
    session: { costBudgetUsd: number | null; maxToolCalls: number | null };
  }).session.costBudgetUsd, null);
  assert.equal((await (await ownerFetch(`/api/sessions/${createdSessionId}`)).json() as {
    session: { maxToolCalls: number | null };
  }).session.maxToolCalls, null, "a malformed guardrail changes nothing");

  assert.deepEqual(await rejectedSocket(`${wsBase}/ui`), {
    code: 1008,
    reason: "unauthorized — open the startup pairing URL or pair this device",
  });
  const forwardedStartupCredential = await rejectedSocket(authenticatedUiUrl(wsBase, ownerToken), {
    headers: { "x-forwarded-for": "203.0.113.42" },
  });
  assert.equal(forwardedStartupCredential.code, 1008);
  assert.match(
    forwardedStartupCredential.reason,
    /unauthorized/u,
    "the local startup credential is rejected when proxy headers make the request non-local",
  );
  const { socket: ui, inbox: uiInbox } = await openSocketWithInbox(authenticatedUiUrl(wsBase, ownerToken));
  sockets.add(ui);
  const snapshot = await uiInbox.take((message) => message.type === "snapshot");
  if (snapshot.sessionsComplete === false) {
    const sessions = snapshot.sessions as JsonObject[];
    for (;;) {
      const page = await uiInbox.take((message) => message.type === "session_snapshot_page");
      sessions.push(...page.sessions as JsonObject[]);
      if (page.complete) break;
    }
  }
  assert.doesNotMatch(
    output,
    /ServerResponse has an already assigned socket|websocket upgrade failed/u,
    "runner and UI routes share one HTTP upgrade handler",
  );
  assert.deepEqual(snapshot.capabilities, {
    sessionSubscriptionsV2: true,
    boundedDelivery: true,
    paginatedSessionHistory: true,
    currentTurnOpening: true,
    subscriptionCoverage: true,
    projects: true,
    createProjectLocations: true,
    idempotentProjectCreation: true,
    accessScopeManagement: true,
    stopFailureRecovery: true,
    stopBeforeArchive: true,
    unarchiveAndRestart: true,
    sessionReminders: true,
    assistantDecisionHistory: true,
    assistantCiRerunDecisions: true,
    assistantReleaseDecisions: true,
    assistantThreadHarnessChange: true,
    indefiniteSessionReminders: true,
    worktreeSetupConfig: true,
    renameProjectLocations: true,
    evidenceLinkValidation: true,
    orchestratorRole: true,
    sessionRoleConversion: true,
  });
  const initialProjects = snapshot.projects as Array<{
    id: string;
    name: string;
    locations: Array<{ id: string; name: string; runnerId: string; workspaceId: string }>;
  }>;
  assert.deepEqual(initialProjects.map((project) => project.name), [
    "Alice Private Project",
    "Bob Private Project",
    "Second Alice Private Project",
    "Workspace",
  ]);
  assert.deepEqual(
    (snapshot.sessions as Array<{ id: string }>).map((session) => session.id).sort(),
    [
      agentChild.id,
      createdSessionId,
      "session-agent-parent",
      "session-history",
      "session-other",
      "session-target",
    ].sort(),
  );
  const { socket: operatorUi, inbox: operatorUiInbox } = await openSocketWithInbox(
    authenticatedUiUrl(wsBase, operatorToken),
  );
  sockets.add(operatorUi);
  const operatorSnapshot = await operatorUiInbox.take((message) => message.type === "snapshot");
  assert.equal(operatorSnapshot.type, "snapshot", "a paired device can authenticate the real /ui WebSocket route");
  assert.equal((operatorSnapshot.capabilities as JsonObject)?.assistantDecisionHistory, undefined,
    "only the owner receives the Assistant decision history capability");

  // A dashboard can clear only the exact blocked snapshots it saw, with no provider command.
  const blockedJobs = ["turn-blocked", "unknown"].flatMap((parentTurnId) => [{
    id: `finished-${parentTurnId}`, parentTurnId, runnerId: "runner-ui-route", workspaceId: "workspace-1",
    context: { kind: "native" as const }, launchType: "agent" as const, registeredAt: 1_000,
    terminalStatus: "completed" as const, terminalObservedAt: 2_000, continuationRequired: true,
  }, {
    id: `monitor-${parentTurnId}`, parentTurnId, runnerId: "runner-ui-route", workspaceId: "workspace-1",
    context: { kind: "native" as const }, launchType: "monitor" as const, registeredAt: 1_000,
  }]);
  const reportBlockedJobs = () => runner.send(JSON.stringify({ type: "session_runtime_updated", snapshot: {
    ...sessionSnapshot("session-target"), status: "idle", backgroundWorkTracking: "managed",
    backgroundWorkState: "running", backgroundJobs: blockedJobs,
  } }));
  reportBlockedJobs();
  for (const inbox of [uiInbox, operatorUiInbox]) {
    await inbox.take((message) => message.type === "session_upsert" &&
      (message.session as SessionView | undefined)?.backgroundDeliveries?.filter((delivery) =>
        delivery.unfinishedSiblingJobs === 1 && !delivery.watchdogState).length === 2);
  }
  // Age the first control-plane receipts, then replay the same runner report (#3138).
  assert.equal(publications.prepare(`UPDATE managed_background_jobs SET terminal_received_at=2000
    WHERE session_id='session-target' AND terminal_observed_at IS NOT NULL`).run().changes, 2);
  reportBlockedJobs();
  for (const inbox of [uiInbox, operatorUiInbox]) {
    await inbox.take((message) => message.type === "session_upsert" &&
      (message.session as SessionView | undefined)?.backgroundDeliveries?.filter((delivery) =>
        delivery.watchdogState === "continuation_blocked").length === 2);
  }
  const blockedSession = (await (await ownerFetch("/api/sessions/session-target")).json() as { session: SessionView }).session;
  const blockedTargets = blockedSession.backgroundDeliveries!.filter((delivery) => delivery.blockedResultRevision)
    .map((delivery) => ({ parentTurnId: delivery.parentTurnId, revision: delivery.blockedResultRevision! }));
  const blockedPath = "/api/sessions/session-target/background-deliveries/acknowledge-blocked-results";
  const blockedRequest = { method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ targets: blockedTargets }) };
  assert.equal((await fetch(`${httpBase}${blockedPath}`, blockedRequest)).status, 401);
  assert.equal((await ownerFetch(blockedPath, { ...blockedRequest, body: JSON.stringify({ targets: [{}] }) })).status, 400);
  assert.equal((await ownerFetch(blockedPath, { ...blockedRequest,
    body: JSON.stringify({ targets: blockedTargets.map((target) => ({ ...target, revision: "stale" })) }) })).status, 200);
  assert.equal(((await (await ownerFetch("/api/sessions/session-target")).json()) as { session: SessionView }).session
    .backgroundDeliveries!.filter((delivery) => delivery.watchdogState === "continuation_blocked").length, 2);
  const blockedAckResponse = await ownerFetch(blockedPath, blockedRequest);
  assert.equal(blockedAckResponse.status, 200, await blockedAckResponse.clone().text());
  const blockedAckSession = await blockedAckResponse.json() as SessionView;
  assert.equal(blockedAckSession.backgroundDeliveries!.filter((delivery) => delivery.blockedResultAcknowledgedAt).length, 2);
  assert.ok(blockedAckSession.backgroundDeliveries!.every((delivery) => delivery.watchdogState == null));
  assert.deepEqual(blockedAckSession.backgroundJobs, blockedSession.backgroundJobs);
  assert.equal((await ownerFetch(blockedPath, blockedRequest)).status, 200, "repeat acknowledgement is harmless");
  for (const inbox of [uiInbox, operatorUiInbox]) {
    await inbox.take((message) => message.type === "session_upsert" &&
      (message.session as SessionView | undefined)?.backgroundDeliveries?.filter((delivery) =>
        delivery.blockedResultAcknowledgedAt != null).length === 2);
  }

  const terminalMissingJobs = Array.from({ length: 33 }, (_, index) => ({
    id: `route-missing-job-${String(index).padStart(3, "0")}`,
    parentTurnId: `route-missing-turn-${String(index).padStart(3, "0")}`,
    runnerId: "runner-ui-route",
    workspaceId: "workspace-1",
    context: { kind: "native" as const },
    launchType: "agent" as const,
    registeredAt: 1_000 + index,
    terminalStatus: "completed" as const,
    terminalObservedAt: 2_000 + index,
    continuationRequired: true,
    continuationId: `bgcont-route-${String(index).padStart(3, "0")}`,
    continuationQueuedAt: 3_000 + index,
    continuationSubmittedAt: 4_000 + index,
    continuationAcceptedAt: 5_000 + index,
    continuationMissingResultAt: 6_000 + index,
  }));
  runner.send(JSON.stringify({
    type: "session_runtime_updated",
    snapshot: {
      ...sessionSnapshot("session-target"),
      backgroundWorkTracking: "managed",
      backgroundJobs: [
        ...terminalMissingJobs,
        {
          ...terminalMissingJobs[0],
          id: "route-inflight-job",
          parentTurnId: "route-inflight-turn",
          continuationId: "bgcont-route-inflight",
          continuationMissingResultAt: undefined,
        },
      ],
    },
  }));
  for (const inbox of [uiInbox, operatorUiInbox]) {
    await inbox.take((message) => message.type === "session_upsert" &&
      (message.session as { id?: string; backgroundDeliveries?: unknown[] } | undefined)?.id === "session-target" &&
      (message.session as { backgroundDeliveries?: unknown[] } | undefined)?.backgroundDeliveries?.length === 32);
  }

  const boundedAcknowledgement = await ownerFetch(
    "/api/sessions/session-target/background-deliveries/bgcont-route-000/acknowledge-missing-result",
    { method: "POST" },
  );
  assert.equal(boundedAcknowledgement.status, 200, await boundedAcknowledgement.clone().text());
  const boundedAcknowledgementSession = await boundedAcknowledgement.json() as {
    backgroundDeliveries?: Array<{ continuationId?: string }>;
  };
  assert.equal(boundedAcknowledgementSession.backgroundDeliveries?.length, 32);
  assert.equal(
    boundedAcknowledgementSession.backgroundDeliveries?.some((delivery) =>
      delivery.continuationId === "bgcont-route-000"),
    false,
    "a successful acknowledgement remains successful after it leaves the bounded projection",
  );
  for (const inbox of [uiInbox, operatorUiInbox]) {
    await inbox.take((message) => message.type === "session_upsert" &&
      (message.session as { id?: string } | undefined)?.id === "session-target");
  }
  assert.equal((await ownerFetch(
    "/api/sessions/session-target/background-deliveries/bgcont-route-000/acknowledge-missing-result",
    { method: "POST" },
  )).status, 200, "repeat acknowledgement is idempotent even outside the bounded projection");
  assert.equal((await ownerFetch(
    "/api/sessions/session-target/background-deliveries/bgcont-route-inflight/acknowledge-missing-result",
    { method: "POST" },
  )).status, 409, "a plausibly in-flight continuation cannot be acknowledged");
  assert.equal((await ownerFetch(
    "/api/sessions/session-target/background-deliveries/bgcont-route-absent/acknowledge-missing-result",
    { method: "POST" },
  )).status, 404, "an unknown continuation remains indistinguishable from inaccessible history");

  const exhaustionJob = {
    ...terminalMissingJobs[0]!, id: "route-exhaustion-job", parentTurnId: "route-exhaustion-turn",
    continuationId: "bgcont-route-exhaustion", continuationAcceptedAt: undefined,
    continuationMissingResultAt: undefined, continuationRetryExhaustedAt: 7_000,
  };
  runner.send(JSON.stringify({ type: "session_runtime_updated", snapshot: {
    ...sessionSnapshot("session-target"), backgroundWorkTracking: "managed",
    backgroundJobs: [exhaustionJob],
  } }));
  for (const inbox of [uiInbox, operatorUiInbox]) {
    await inbox.take((message) => message.type === "session_upsert" &&
      (message.session as { id?: string; backgroundDeliveries?: Array<{ continuationId?: string; watchdogState?: string }> } | undefined)
        ?.backgroundDeliveries?.some((delivery) => delivery.continuationId === "bgcont-route-exhaustion" &&
          delivery.watchdogState === "capacity_retry_exhausted") === true);
  }
  assert.equal((await ownerFetch(
    "/api/sessions/session-target/background-deliveries/bgcont-route-exhaustion/acknowledge-missing-result",
    { method: "POST" },
  )).status, 409, "exhaustion does not grant accepted missing-result authority");
  const legacyExhaustionView = await fetchWithBearer(`${httpBase}/api/sessions/session-target`, ownerToken, {
    headers: { "x-wollipog-ui-protocol": "218" },
  });
  assert.equal(legacyExhaustionView.status, 200);
  const legacyExhaustionBody = await legacyExhaustionView.text();
  assert.doesNotMatch(legacyExhaustionBody, /capacity_retry_exhausted|retryExhaustedAt/,
    "legacy HTTP clients never receive an unknown watchdog or its new fields");
  for (const path of ["/api/sessions", "/api/sessions?archived=true"]) {
    for (const version of [undefined, "218", "219", "220", String(PROTOCOL_VERSION)]) {
      const response = await fetchWithBearer(`${httpBase}${path}`, ownerToken, {
        headers: version === undefined ? {} : { "x-wollipog-ui-protocol": version },
      });
      assert.equal(response.status, 200);
      const body = await response.text();
      if (version === String(PROTOCOL_VERSION)) assert.match(body, /capacity_retry_exhausted/);
      else assert.doesNotMatch(body, /capacity_retry_exhausted|retryExhaustedAt|retryExhaustionAcknowledgedAt/,
        `${path} must project legacy ${version ?? "unnegotiated"} clients even when its JSON is cached`);
    }
  }
  const exhaustionAcknowledgement = await ownerFetch(
    "/api/sessions/session-target/background-deliveries/bgcont-route-exhaustion/acknowledge-retry-exhaustion",
    { method: "POST" },
  );
  assert.equal(exhaustionAcknowledgement.status, 200, await exhaustionAcknowledgement.clone().text());
  const exhaustionSession = await exhaustionAcknowledgement.json() as {
    backgroundDeliveries?: Array<{ continuationId?: string; acceptedAt?: number; missingResultAt?: number;
      retryExhaustedAt?: number; retryExhaustionAcknowledgedAt?: number; watchdogState?: string }>;
  };
  const acknowledgedExhaustion = exhaustionSession.backgroundDeliveries?.find((delivery) =>
    delivery.continuationId === "bgcont-route-exhaustion");
  assert.ok(acknowledgedExhaustion?.retryExhaustionAcknowledgedAt);
  assert.equal(acknowledgedExhaustion.retryExhaustedAt, 7_000);
  assert.equal(acknowledgedExhaustion.acceptedAt, undefined);
  assert.equal(acknowledgedExhaustion.missingResultAt, undefined);
  assert.equal(acknowledgedExhaustion.watchdogState, undefined);
  assert.equal((await ownerFetch(
    "/api/sessions/session-target/background-deliveries/bgcont-route-exhaustion/acknowledge-retry-exhaustion",
    { method: "POST" },
  )).status, 200, "repeat exhaustion acknowledgement is idempotent");
  assert.equal((await ownerFetch(
    "/api/sessions/session-target/background-deliveries/bgcont-route-absent/acknowledge-retry-exhaustion",
    { method: "POST" },
  )).status, 404);

  for (const inbox of [uiInbox, operatorUiInbox]) {
    await inbox.take((message) => message.type === "session_upsert" &&
      (message.session as { id?: string } | undefined)?.id === "session-target");
  }

  const plainStopResponse = await ownerFetch("/api/sessions/session-other/stop", { method: "POST" });
  assert.equal(plainStopResponse.status, 200);
  const plainStopPayload = await plainStopResponse.json() as {
    archived: boolean;
    archiveStatus?: string;
    stopOperation: {
      operationId: string;
      status: string;
      attemptCount: number;
      capacityReleased: boolean;
    };
  };
  assert.equal(plainStopPayload.archived, false);
  assert.equal(plainStopPayload.archiveStatus, undefined);
  assert.equal(plainStopPayload.stopOperation.status, "stop_pending");
  assert.equal(plainStopPayload.stopOperation.capacityReleased, false);
  const plainStopCommand = await runnerInbox.take((message) =>
    message.type === "stop_session" && message.sessionId === "session-other");
  assert.equal(
    plainStopCommand.type === "stop_session" ? plainStopCommand.operationId : undefined,
    plainStopPayload.stopOperation.operationId,
  );
  assert.ok(plainStopCommand.type === "stop_session" && plainStopCommand.deliveryAttemptId);
  for (const inbox of [uiInbox, operatorUiInbox]) {
    await inbox.take((message) => message.type === "session_upsert" &&
      (message.session as { id?: string; stopOperation?: { status?: string } } | undefined)?.id === "session-other" &&
      (message.session as { stopOperation?: { status?: string } } | undefined)
        ?.stopOperation?.status === "stop_pending");
  }

  runner.send(JSON.stringify({
    type: "stop_session_result",
    sessionId: "session-other",
    operationId: plainStopPayload.stopOperation.operationId,
    deliveryAttemptId: plainStopCommand.type === "stop_session"
      ? plainStopCommand.deliveryAttemptId
      : undefined,
    accepted: false,
    error: "/private/provider/path and runtime output",
  }));
  for (const inbox of [uiInbox, operatorUiInbox]) {
    const failedUpsert = await inbox.take((message) => message.type === "session_upsert" &&
      (message.session as { id?: string; stopOperation?: { status?: string } } | undefined)?.id === "session-other" &&
      (message.session as { stopOperation?: { status?: string } } | undefined)
        ?.stopOperation?.status === "stop_failed");
    const failedSession = failedUpsert.session as {
      archived: boolean;
      archiveStatus?: string;
      stopOperation: { capacityReleased: boolean; failure?: { message?: string } };
    };
    assert.equal(failedSession.archived, false);
    assert.equal(failedSession.archiveStatus, undefined);
    assert.equal(failedSession.stopOperation.capacityReleased, false);
    assert.doesNotMatch(failedSession.stopOperation.failure?.message ?? "", /private|provider\/path/u);
  }

  assert.equal(
    (await fetch(`${httpBase}/api/sessions/session-other/retry-stop`, { method: "POST" })).status,
    401,
    "an unauthenticated caller cannot recover a failed Stop",
  );
  const authorizedRetryResponse = await fetchWithBearer(
    `${httpBase}/api/sessions/session-other/retry-stop`,
    operatorToken,
    { method: "POST" },
  );
  assert.equal(authorizedRetryResponse.status, 202);
  const authorizedRetry = await authorizedRetryResponse.json() as {
    stopOperation: { operationId: string; status: string; attemptCount: number };
  };
  assert.equal(authorizedRetry.stopOperation.operationId, plainStopPayload.stopOperation.operationId);
  assert.equal(authorizedRetry.stopOperation.status, "stop_pending");
  assert.equal(authorizedRetry.stopOperation.attemptCount, 1);
  const authorizedRetryCommand = await runnerInbox.take((message) =>
    message.type === "stop_session" && message.sessionId === "session-other");
  assert.equal(
    authorizedRetryCommand.type === "stop_session" ? authorizedRetryCommand.operationId : undefined,
    plainStopPayload.stopOperation.operationId,
  );
  assert.ok(authorizedRetryCommand.type === "stop_session" && authorizedRetryCommand.deliveryAttemptId);
  assert.notEqual(authorizedRetryCommand.deliveryAttemptId, plainStopCommand.deliveryAttemptId);
  const duplicateRetryResponse = await ownerFetch(
    "/api/sessions/session-other/retry-stop",
    { method: "POST" },
  );
  assert.equal(duplicateRetryResponse.status, 202);
  const duplicateRetry = await duplicateRetryResponse.json() as {
    stopOperation: { operationId: string; attemptCount: number };
  };
  assert.equal(duplicateRetry.stopOperation.operationId, authorizedRetry.stopOperation.operationId);
  assert.equal(duplicateRetry.stopOperation.attemptCount, authorizedRetry.stopOperation.attemptCount);
  const duplicateRetryCommand = await runnerInbox.take((message) =>
    message.type === "stop_session" && message.sessionId === "session-other");
  assert.equal(
    duplicateRetryCommand.type === "stop_session" ? duplicateRetryCommand.operationId : undefined,
    plainStopPayload.stopOperation.operationId,
  );
  assert.equal(
    duplicateRetryCommand.type === "stop_session" ? duplicateRetryCommand.deliveryAttemptId : undefined,
    authorizedRetryCommand.deliveryAttemptId,
  );
  for (const inbox of [uiInbox, operatorUiInbox]) {
    await inbox.take((message) => message.type === "session_upsert" &&
      (message.session as { id?: string; stopOperation?: { status?: string } } | undefined)?.id === "session-other" &&
      (message.session as { stopOperation?: { status?: string } } | undefined)
        ?.stopOperation?.status === "stop_pending");
  }

  runner.send(JSON.stringify({
    type: "session_status",
    sessionId: "session-other",
    status: "stopped",
  }));
  for (const inbox of [uiInbox, operatorUiInbox]) {
    const settledUpsert = await inbox.take((message) => message.type === "session_upsert" &&
      (message.session as { id?: string; stopOperation?: unknown } | undefined)?.id === "session-other" &&
      (message.session as { stopOperation?: unknown } | undefined)?.stopOperation === undefined);
    assert.equal((settledUpsert.session as { archived?: boolean }).archived, false);
  }

  const renameResponse = await ownerFetch("/api/sessions/session-target/title", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ title: "  Renamed\n target  " }),
  });
  assert.equal(renameResponse.status, 200);
  const renamed = await renameResponse.json() as { title: string; titleSource: string };
  assert.deepEqual([renamed.title, renamed.titleSource], ["Renamed target", "user"]);
  const renameUpsert = await uiInbox.take((message) =>
    message.type === "session_upsert" && (message.session as { id?: string })?.id === "session-target",
  );
  assert.equal((renameUpsert.session as { title?: string }).title, "Renamed target");

  const invalidRename = await ownerFetch("/api/sessions/session-target/title", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ title: "   " }),
  });
  assert.equal(invalidRename.status, 400);
  const afterInvalid = await (await ownerFetch("/api/sessions/session-target")).json() as {
    session: { title: string; titleSource: string };
  };
  assert.deepEqual([afterInvalid.session.title, afterInvalid.session.titleSource], ["Renamed target", "user"]);

  const coldPage = await (await ownerFetch(
    "/api/sessions/session-history/events",
  )).json() as { events: unknown[]; cacheComplete: boolean };
  assert.deepEqual(coldPage.events, [], "the default page returns the cache before runner I/O completes");
  assert.equal(coldPage.cacheComplete, false);
  const explicitColdPage = await (await ownerFetch(
    "/api/sessions/session-history/events?after=0&limit=2&eventEpoch=0",
  )).json() as { events: unknown[]; cacheComplete: boolean };
  assert.deepEqual(explicitColdPage.events, [], "explicit pages also return before runner I/O completes");
  assert.equal(explicitColdPage.cacheComplete, false);
  const historyRequest1 = await runnerInbox.take((message) => message.type === "session_history_page");
  assert.equal(historyRequest1.afterSeq, 0);
  runner.send(JSON.stringify({
    type: "session_history_page_result",
    requestId: historyRequest1.requestId,
    sessionId: "session-history",
    ok: true,
    events: [
      { seq: 1, ts: 21, payload: { kind: "user_message", text: "one" } },
      { seq: 2, ts: 22, payload: { kind: "agent_message", text: "two" } },
    ],
    page: { logEpoch: 9, throughSeq: 3, nextAfterSeq: 2, hasMore: true },
  }));
  const historyRequest2 = await runnerInbox.take((message) =>
    message.type === "session_history_page" && message.afterSeq === 2,
  );
  assert.equal(historyRequest2.logEpoch, 9);
  assert.equal(historyRequest2.throughSeq, 3);
  runner.send(JSON.stringify({
    type: "session_history_page_result",
    requestId: historyRequest2.requestId,
    sessionId: "session-history",
    ok: true,
    events: [{ seq: 3, ts: 23, payload: { kind: "agent_message", text: "three" } }],
    page: { logEpoch: 9, throughSeq: 3, nextAfterSeq: 3, hasMore: false },
  }));
  type HydratedHistoryPage = {
    events: Array<{ seq: number }>;
    nextAfter: number;
    hasMoreCached: boolean;
    cacheComplete: boolean;
  };
  const hydratedPage = await waitForValue(
    async () => await (await ownerFetch(
      "/api/sessions/session-history/events?after=0&limit=2&eventEpoch=0",
    )).json() as HydratedHistoryPage,
    (page) => page.cacheComplete,
    "session history ingest to complete",
  );
  assert.deepEqual(hydratedPage.events.map((event) => event.seq), [1, 2]);
  assert.equal(hydratedPage.nextAfter, 2);
  assert.equal(hydratedPage.hasMoreCached, true);
  assert.equal(hydratedPage.cacheComplete, true);

  ui.send(JSON.stringify({
    type: "session_subscriptions",
    revision: 7,
    sessionIds: ["session-target"],
  }));
  assert.deepEqual(
    await uiInbox.take((message) => message.type === "session_subscriptions_applied"),
    {
      type: "session_subscriptions_applied",
      revision: 7,
      sessionIds: ["session-target"],
      // Nothing is stored yet, so every event after seq 0 reaches this socket live (#5222).
      coverage: [{ sessionId: "session-target", eventEpoch: 0, throughSeq: 0 }],
    },
  );

  runner.send(JSON.stringify({
    type: "session_event",
    sessionId: "session-other",
    seq: 1,
    ts: 10,
    payload: { kind: "agent_message", text: "must not be delivered" },
  }));
  runner.send(JSON.stringify({
    type: "session_event",
    sessionId: "session-target",
    seq: 1,
    ts: 11,
    payload: { kind: "agent_message", text: "targeted delivery" },
  }));
  const targeted = await uiInbox.take((message) =>
    message.type === "session_event" &&
    (message.event as { sessionId?: string } | undefined)?.sessionId === "session-target",
  );
  assert.equal(((targeted.event as { payload: { text: string } }).payload).text, "targeted delivery");
  assert.equal(uiInbox.has((message) =>
    message.type === "session_event" &&
    (message.event as { sessionId?: string } | undefined)?.sessionId === "session-other"), false);

  const largeRunnerMessage = "r".repeat(MAX_UI_CLIENT_MESSAGE_BYTES + 4_096);
  runner.send(JSON.stringify({
    type: "session_event",
    sessionId: "session-target",
    seq: 2,
    ts: 12,
    payload: { kind: "agent_message", text: largeRunnerMessage },
  }));
  const largeTargeted = await uiInbox.take((message) =>
    message.type === "session_event" &&
    (message.event as { sessionId?: string; seq?: number } | undefined)?.sessionId === "session-target" &&
    (message.event as { seq?: number } | undefined)?.seq === 2,
  );
  assert.equal(
    ((largeTargeted.event as { payload: { text: string } }).payload).text,
    largeRunnerMessage,
    "the UI inbound maxPayload limit must not reject larger runner events",
  );

  const firstPageResponse = await ownerFetch(
    "/api/sessions/session-target/events?after=0&limit=1&eventEpoch=0",
  );
  assert.equal(firstPageResponse.status, 200);
  const firstPage = await firstPageResponse.json() as {
    events: Array<{ seq: number }>;
    eventEpoch: number;
    nextAfter: number;
    hasMoreCached: boolean;
    cacheComplete: boolean;
  };
  assert.deepEqual(firstPage, {
    events: [{
      id: (firstPage.events[0] as { id?: number }).id,
      sessionId: "session-target",
      seq: 1,
      ts: 11,
      payload: { kind: "agent_message", text: "targeted delivery" },
    }],
    eventEpoch: 0,
    nextAfter: 1,
    tailSeq: 2,
    hasMoreCached: true,
    cacheComplete: true,
  });
  const secondPage = await (await ownerFetch(
    `/api/sessions/session-target/events?after=${firstPage.nextAfter}&limit=1&eventEpoch=0`,
  )).json() as { events: Array<{ seq: number }>; nextAfter: number; hasMoreCached: boolean; cacheComplete: boolean };
  assert.deepEqual(secondPage.events.map((event) => event.seq), [2]);
  assert.equal(secondPage.nextAfter, 2);
  assert.equal(secondPage.hasMoreCached, false);
  assert.equal(secondPage.cacheComplete, true);
  assert.equal((await ownerFetch(
    "/api/sessions/session-target/events?after=0&limit=1&eventEpoch=99",
  )).status, 409);
  assert.equal((await ownerFetch(
    "/api/sessions/session-target/events?after=0&limit=201&eventEpoch=0",
  )).status, 400);
  const noRetainedAttachments = await (await ownerFetch(
    "/api/sessions/session-target/retained-attachment-events?after=0&limit=1&eventEpoch=0",
  )).json() as { events: unknown[]; eventEpoch: number; nextAfter: number; hasMore: boolean };
  assert.deepEqual(noRetainedAttachments, { events: [], eventEpoch: 0, nextAfter: 0, hasMore: false });
  assert.equal((await ownerFetch(
    "/api/sessions/session-target/retained-attachment-events?after=0&limit=1&eventEpoch=99",
  )).status, 409);
  assert.equal((await ownerFetch(
    "/api/sessions/session-target/retained-attachment-events?after=0&limit=201&eventEpoch=0",
  )).status, 400);

  // The bounded opening window reads backwards: the newest rows first, then older pages below an
  // explicit cursor. Opening a session must never start at the oldest cached event.
  const windowPage = await (await ownerFetch(
    "/api/sessions/session-target/events?direction=backward&limit=1&eventEpoch=0",
  )).json() as {
    events: Array<{ seq: number }>;
    eventEpoch: number;
    nextBefore: number;
    hasMoreOlder: boolean;
    cacheComplete: boolean;
  };
  assert.deepEqual(windowPage.events.map((event) => event.seq), [2]);
  assert.equal(windowPage.eventEpoch, 0);
  assert.equal(windowPage.nextBefore, 2);
  assert.equal(windowPage.hasMoreOlder, true);
  assert.equal(windowPage.cacheComplete, true);
  const olderPage = await (await ownerFetch(
    `/api/sessions/session-target/events?direction=backward&before=${windowPage.nextBefore}&limit=1&eventEpoch=0`,
  )).json() as { events: Array<{ seq: number }>; nextBefore: number; hasMoreOlder: boolean };
  assert.deepEqual(olderPage.events.map((event) => event.seq), [1]);
  assert.equal(olderPage.nextBefore, 1);
  assert.equal(olderPage.hasMoreOlder, false);
  // A page whose window covers the whole log reports no older rows rather than a cursor to nowhere.
  const wholeLog = await (await ownerFetch(
    "/api/sessions/session-target/events?direction=backward&limit=200&eventEpoch=0",
  )).json() as { events: Array<{ seq: number }>; hasMoreOlder: boolean };
  assert.deepEqual(wholeLog.events.map((event) => event.seq), [1, 2]);
  assert.equal(wholeLog.hasMoreOlder, false);
  // Cursor directions are mutually exclusive, and an unknown direction fails closed rather than
  // silently answering with a forward page from the start of the log.
  assert.equal((await ownerFetch(
    "/api/sessions/session-target/events?direction=backward&after=0&limit=1&eventEpoch=0",
  )).status, 400);
  assert.equal((await ownerFetch(
    "/api/sessions/session-target/events?before=1&limit=1&eventEpoch=0",
  )).status, 400);
  assert.equal((await ownerFetch(
    "/api/sessions/session-target/events?direction=forward&limit=1&eventEpoch=0",
  )).status, 400);
  assert.equal((await ownerFetch(
    "/api/sessions/session-target/events?direction=backward&before=-1&limit=1&eventEpoch=0",
  )).status, 400);
  assert.equal((await ownerFetch(
    "/api/sessions/session-target/events?direction=backward&limit=1&eventEpoch=99",
  )).status, 409);
  // Turn alignment is opt-in and belongs to backward reads. This session's cache holds no user
  // message, so the page keeps its count boundary and says it is unaligned rather than guessing.
  const alignedPage = await (await ownerFetch(
    "/api/sessions/session-target/events?direction=backward&align=turn&limit=1&eventEpoch=0",
  )).json() as { events: Array<{ seq: number }>; hasMoreOlder: boolean; turnAligned: boolean };
  assert.deepEqual(alignedPage.events.map((event) => event.seq), [2]);
  assert.equal(alignedPage.turnAligned, false);
  assert.equal(alignedPage.hasMoreOlder, true);
  assert.equal((await ownerFetch(
    "/api/sessions/session-target/events?direction=backward&align=sentence&limit=1&eventEpoch=0",
  )).status, 400);
  assert.equal((await ownerFetch(
    "/api/sessions/session-target/events?align=turn&after=0&limit=1&eventEpoch=0",
  )).status, 400);

  const openingResponse = await ownerFetch("/api/sessions/session-target/events?opening=current-turn&limit=1&eventEpoch=0");
  assert.equal(openingResponse.status, 200);
  const openingPage = await openingResponse.json() as {
    events: Array<{ seq: number }>; turnStartSeq: number; tailSeq: number; hasMoreLater: boolean; turnAligned: boolean;
  };
  assert.deepEqual(openingPage.events.map(event => event.seq), [1]);
  assert.equal(openingPage.turnStartSeq, 1);
  assert.equal(openingPage.tailSeq, 2);
  assert.equal(openingPage.hasMoreLater, true);
  assert.equal(openingPage.turnAligned, false);
  for (const suffix of ["&after=0", "&before=2", "&direction=backward", "&align=turn"]) {
    assert.equal((await ownerFetch(`/api/sessions/session-target/events?opening=current-turn&limit=1&eventEpoch=0${suffix}`)).status, 400);
  }
  assert.equal((await ownerFetch("/api/sessions/session-target/events?opening=current-turn&limit=1&eventEpoch=99")).status, 409);
  assert.equal((await fetch(`${httpBase}/api/sessions/session-target/events?opening=current-turn&limit=1&eventEpoch=0`)).status, 401);

  const createProjectResponse = await ownerFetch("/api/projects", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "Durable Project" }),
  });
  assert.equal(createProjectResponse.status, 201);
  const createdProject = (await createProjectResponse.json() as {
    project: { id: string; name: string; canManage?: boolean };
  }).project;
  assert.equal(createdProject.canManage, true);
  await uiInbox.take((message) => message.type === "project_upsert" && message.project.id === createdProject.id);

  // New Project's retry identity (#3468): a repeat returns the first request's project, another
  // human's identical id is theirs alone, and the id can't be reused for another name.
  const createWithRequest = (token: string | null, body: Record<string, unknown>) => token
    ? fetch(`${httpBase}/api/projects`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    })
    : ownerFetch("/api/projects", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  const projectIdOf = async (response: Response) =>
    (await response.json() as { project: { id: string } }).project.id;
  const requestedFirst = await createWithRequest(null, { name: "Retried Project", requestId: "req-retried" });
  assert.equal(requestedFirst.status, 201);
  const retriedProjectId = await projectIdOf(requestedFirst);
  const requestedRepeat = await createWithRequest(null, { name: " Retried Project ", requestId: "req-retried" });
  assert.equal(requestedRepeat.status, 200);
  assert.equal(await projectIdOf(requestedRepeat), retriedProjectId);
  const reusedRequest = await createWithRequest(null, { name: "Another Name", requestId: "req-retried" });
  assert.equal(reusedRequest.status, 409);
  assert.equal((await reusedRequest.json() as { code?: string }).code, "PROJECT_REQUEST_ID_REUSED");
  const operatorSameRequest = await createWithRequest(operatorToken, { name: "Retried Project", requestId: "req-retried" });
  assert.equal(operatorSameRequest.status, 201);
  const operatorRetriedProjectId = await projectIdOf(operatorSameRequest);
  assert.notEqual(operatorRetriedProjectId, retriedProjectId,
    "another human's request id never returns this human's project");
  assert.equal((await createWithRequest(null, { name: "Bad Id", requestId: "has spaces" })).status, 400);
  const ownerProjects = (await (await ownerFetch("/api/projects")).json() as { projects: Array<{ id: string; name: string }> }).projects;
  assert.deepEqual(ownerProjects
    .filter((project) => project.name === "Retried Project" && project.id !== operatorRetriedProjectId)
    .map((project) => project.id), [retriedProjectId], "the owner's retries made one project");
  // A replay never hands over a project its requester can no longer see: here an admin narrows
  // the operator's new team project to themselves, and the operator's retry is refused.
  const teamRequest = { name: "Narrowed Later", requestId: "req-narrowed", owner: { kind: "team", teamId: scopeTeam.teamId } };
  const narrowedFirst = await createWithRequest(operatorToken, teamRequest);
  assert.equal(narrowedFirst.status, 201);
  const narrowedProjectId = await projectIdOf(narrowedFirst);
  const narrowPreview = (await (await ownerFetch(
    `/api/projects/${narrowedProjectId}/access-scope?ownerKind=user&ownerId=${identity.userId}`,
  )).json() as { preview: { confirmationToken?: string } }).preview;
  const narrowed = await ownerFetch(`/api/projects/${narrowedProjectId}/access-scope`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ owner: { kind: "user", userId: identity.userId }, confirmationToken: narrowPreview.confirmationToken }),
  });
  assert.equal(narrowed.status, 200);
  const narrowedReplay = await createWithRequest(operatorToken, teamRequest);
  assert.equal(narrowedReplay.status, 409);
  const narrowedBody = await narrowedReplay.json() as { code?: string; project?: unknown };
  assert.equal(narrowedBody.code, "PROJECT_REQUEST_UNAVAILABLE");
  assert.equal(narrowedBody.project, undefined, "the narrowed project is not in the refusal");

  const deniedOperatorOrganizationProject = await fetch(`${httpBase}/api/projects`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${operatorToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      name: "Unauthorized Shared Project",
      owner: { kind: "organization", organizationId: identity.organizationId },
    }),
  });
  assert.equal(deniedOperatorOrganizationProject.status, 403,
    "ordinary members cannot create organization-visible Projects");
  const deniedCrossUserProject = await fetch(`${httpBase}/api/projects`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${operatorToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      name: "Cross-User Project",
      owner: { kind: "user", userId: identity.userId },
    }),
  });
  assert.equal(deniedCrossUserProject.status, 403, "private scope cannot be assigned across users");
  const operatorPrivateProjectResponse = await fetch(`${httpBase}/api/projects`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${operatorToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      name: "Operator Private Project",
      owner: { kind: "user", userId: "usr_ui_route_operator" },
    }),
  });
  assert.equal(operatorPrivateProjectResponse.status, 201);
  const operatorPrivateProject = (await operatorPrivateProjectResponse.json() as {
    project: { id: string; audience?: string; scope?: ResourceScope };
  }).project;
  assert.equal(operatorPrivateProject.audience, "user");
  assert.deepEqual(operatorPrivateProject.scope?.owner, { kind: "user", userId: "usr_ui_route_operator" });
  const deniedOperatorScopeChange = await fetch(
    `${httpBase}/api/projects/${operatorPrivateProject.id}/access-scope?ownerKind=organization&ownerId=${identity.organizationId}`,
    { headers: { authorization: `Bearer ${operatorToken}` } },
  );
  assert.equal(deniedOperatorScopeChange.status, 403,
    "ordinary members cannot broaden a private Project to organization access");

  const teamProjectResponse = await ownerFetch("/api/projects", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      name: "Operator Team Project",
      owner: { kind: "team", teamId: scopeTeam.teamId },
    }),
  });
  assert.equal(teamProjectResponse.status, 201);
  const teamProject = (await teamProjectResponse.json() as { project: { id: string } }).project;
  const operatorNarrowPreviewResponse = await fetch(
    `${httpBase}/api/projects/${teamProject.id}/access-scope?ownerKind=user&ownerId=usr_ui_route_operator`,
    { headers: { authorization: `Bearer ${operatorToken}` } },
  );
  assert.equal(operatorNarrowPreviewResponse.status, 200);
  const operatorNarrowPreview = (await operatorNarrowPreviewResponse.json() as {
    preview: { confirmationToken?: string };
  }).preview;
  const operatorNarrowResponse = await fetch(`${httpBase}/api/projects/${teamProject.id}/access-scope`, {
    method: "PUT",
    headers: {
      authorization: `Bearer ${operatorToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      owner: { kind: "user", userId: "usr_ui_route_operator" },
      confirmationToken: operatorNarrowPreview.confirmationToken,
    }),
  });
  assert.equal(operatorNarrowResponse.status, 200, "a team member may safely narrow a managed Project to themselves");
  assert.deepEqual((await operatorNarrowResponse.json() as { project: { scope?: ResourceScope } }).project.scope?.owner,
    { kind: "user", userId: "usr_ui_route_operator" });

  const managedScopeProjectResponse = await ownerFetch("/api/projects", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      name: "Managed Scope Project",
      owner: { kind: "organization", organizationId: identity.organizationId },
    }),
  });
  assert.equal(managedScopeProjectResponse.status, 201);
  const managedScopeProject = (await managedScopeProjectResponse.json() as {
    project: { id: string; scope?: ResourceScope };
  }).project;
  const scopePreviewResponse = await ownerFetch(
    `/api/projects/${managedScopeProject.id}/access-scope?ownerKind=user&ownerId=${identity.userId}`,
  );
  assert.equal(scopePreviewResponse.status, 200);
  const scopePreview = (await scopePreviewResponse.json() as {
    preview: { confirmationToken?: string; compatible: boolean };
  }).preview;
  assert.equal(scopePreview.compatible, true);
  assert.match(scopePreview.confirmationToken ?? "", /^[a-f0-9]{64}$/u);
  const appliedScopeResponse = await ownerFetch(`/api/projects/${managedScopeProject.id}/access-scope`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      owner: { kind: "user", userId: identity.userId },
      confirmationToken: scopePreview.confirmationToken,
    }),
  });
  assert.equal(appliedScopeResponse.status, 200);
  const appliedScopeProject = (await appliedScopeResponse.json() as {
    project: { scope?: ResourceScope };
  }).project;
  assert.deepEqual(appliedScopeProject.scope?.owner, { kind: "user", userId: identity.userId });
  const scopeAudit = (await (await ownerFetch("/api/identity/mutation-audit?limit=100")).json() as {
    audit: Array<{ auditId: string; method: string; route: string; targetId?: string; statusCode: number }>;
  }).audit;
  assert.equal(scopeAudit.some((entry) =>
    entry.method === "PUT" && entry.route === "/api/projects/:id/access-scope" &&
    entry.targetId === managedScopeProject.id && entry.statusCode === 200), true,
    "successful access-scope changes are attributed in the mutation audit");
  const exactScopeAudit = (await (await ownerFetch("/api/identity/access-scope-audit?limit=100")).json() as {
    audit: Array<{
      mutationAuditId?: string;
      actorId: string;
      resource: string;
      resourceId: string;
      currentScope: ResourceScope;
      targetScope: ResourceScope;
      affectedProjectIds: string[];
      activeSessionIds: string[];
      sessionIds: string[];
      narrowedSessionIds: string[];
    }>;
  }).audit;
  const ownerScopeAudit = exactScopeAudit.find((entry) => entry.resourceId === managedScopeProject.id)!;
  assert.equal(ownerScopeAudit.actorId, identity.userId);
  assert.equal(ownerScopeAudit.resource, "project");
  assert.deepEqual(ownerScopeAudit.currentScope.owner,
    { kind: "organization", organizationId: identity.organizationId });
  assert.deepEqual(ownerScopeAudit.targetScope.owner, { kind: "user", userId: identity.userId });
  assert.deepEqual(ownerScopeAudit.affectedProjectIds, [managedScopeProject.id]);
  assert.deepEqual(ownerScopeAudit.activeSessionIds, []);
  assert.deepEqual(ownerScopeAudit.sessionIds, []);
  assert.deepEqual(ownerScopeAudit.narrowedSessionIds, []);
  assert.equal(scopeAudit.some((entry) => entry.auditId === ownerScopeAudit.mutationAuditId), true,
    "the exact scope evidence links to the generic mutation attribution row");

  const rejectedRawWorkspaceScope = await ownerFetch(
    "/api/identity/ownership/workspace/workspace-ui-route",
    {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        runnerId: "runner-ui-route",
        owner: { kind: "user", userId: "usr_ui_route_alice" },
      }),
    },
  );
  assert.equal(rejectedRawWorkspaceScope.status, 400,
    "the legacy raw ownership API cannot mutate Location access");

  const rejectedImplicitCrossUserLocation = await ownerFetch(
    `/api/projects/${alicePrivateProject.id}/locations/new`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        runnerId: "runner-ui-route",
        name: "Implicit Alice Location",
        path: "/repos/implicit-alice-location",
      }),
    },
  );
  assert.equal(rejectedImplicitCrossUserLocation.status, 403,
    "an omitted owner cannot bypass cross-user private assignment validation");

  const memberTeamLocationRequest = ownerFetch(
    `/api/projects/${alicePrivateProject.id}/locations/new`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        runnerId: "runner-ui-route",
        name: "Alice Team Location",
        path: "/repos/alice-team-location",
        owner: { kind: "team", teamId: scopeTeam.teamId },
      }),
    },
  );
  const memberTeamBrowse = await runnerInbox.take((message) =>
    message.type === "list_directory" && message.path === "/repos/alice-team-location");
  runner.send(JSON.stringify({
    type: "list_directory_result",
    requestId: memberTeamBrowse.requestId,
    ok: true,
    path: "/repos/alice-team-location",
    parent: "/repos",
    entries: [],
  }));
  const memberTeamLocationResponse = await memberTeamLocationRequest;
  assert.equal(memberTeamLocationResponse.status, 201,
    "Alice's private Project may create a team Location when Alice is a member");
  const memberTeamLocation = (await memberTeamLocationResponse.json() as {
    project: { locations: Array<{ id: string; runnerId: string; workspaceId: string; path: string }> };
  }).project.locations.find((location) => location.path === "/repos/alice-team-location")!;
  assert.ok(memberTeamLocation);

  const memberTeamLinkResponse = await ownerFetch(`/api/projects/${secondAlicePrivateProject.id}/locations`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      runnerId: memberTeamLocation.runnerId,
      workspaceId: memberTeamLocation.workspaceId,
    }),
  });
  assert.equal(memberTeamLinkResponse.status, 200,
    "the same membership-aware rule permits linking an existing team Location");
  const privateProjectPreviewResponse = await fetch(
    `${httpBase}/api/runners/${memberTeamLocation.runnerId}/workspaces/${memberTeamLocation.workspaceId}` +
      `/access-scope?ownerKind=team&ownerId=${scopeTeam.teamId}`,
    { headers: { authorization: `Bearer ${operatorToken}` } },
  );
  assert.equal(privateProjectPreviewResponse.status, 200);
  const privateProjectPreview = (await privateProjectPreviewResponse.json() as {
    preview: { affectedProjects: Array<{ projectId: string; name: string }> };
  }).preview;
  assert.deepEqual(privateProjectPreview.affectedProjects, [],
    "a Location manager cannot discover another member's private attached Projects through preflight");
  const nonmemberTeamLinkResponse = await ownerFetch(`/api/projects/${bobPrivateProject.id}/locations`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      runnerId: memberTeamLocation.runnerId,
      workspaceId: memberTeamLocation.workspaceId,
    }),
  });
  assert.equal(nonmemberTeamLinkResponse.status, 400,
    "a nonmember's private Project cannot link the team Location");
  assert.match((await nonmemberTeamLinkResponse.json() as { error: string }).error,
    /must not expose a private workspace/);

  const deniedOperatorLocation = await fetch(`${httpBase}/api/projects/${createdProject.id}/locations/new`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${operatorToken}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({
      runnerId: "runner-ui-route",
      name: "Operator Host Path",
      path: "/repos/operator-host-path",
    }),
  });
  assert.equal(deniedOperatorLocation.status, 403);

  const createLocationRequest = ownerFetch(`/api/projects/${createdProject.id}/locations/new`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      runnerId: "runner-ui-route",
      name: "Browsed Location",
      path: "/repos/browsed-location",
    }),
  });
  const browseRequest = await runnerInbox.take((message) =>
    message.type === "list_directory" && message.path === "/repos/browsed-location");
  assert.equal(
    runnerInbox.has((message) =>
      message.type === "list_directory" && message.path === "/repos/operator-host-path"),
    false,
    "a non-admin Project member must not reach the runner with an arbitrary host path",
  );
  assert.deepEqual(
    { context: browseRequest.context, path: browseRequest.path },
    { context: { kind: "native" }, path: "/repos/browsed-location" },
  );
  runner.send(JSON.stringify({
    type: "list_directory_result",
    requestId: browseRequest.requestId,
    ok: true,
    path: "/repos/browsed-location",
    parent: "/repos",
    entries: [],
  }));
  const createLocationResponse = await createLocationRequest;
  assert.equal(createLocationResponse.status, 201);
  const projectWithBrowsedLocation = (await createLocationResponse.json() as {
    project: {
      id: string;
      locations: Array<{ name: string; path: string; source: string; isDefault: boolean }>;
    };
  }).project;
  assert.deepEqual(
    projectWithBrowsedLocation.locations.map(({ name, path, source, isDefault }) => ({
      name, path, source, isDefault,
    })),
    [{ name: "Browsed Location", path: "/repos/browsed-location", source: "managed", isDefault: true }],
  );
  await uiInbox.take((message) => message.type === "project_upsert" && message.project.id === createdProject.id &&
    message.project.locations.some((location) => location.path === "/repos/browsed-location"));

  // A repeat of that request, as after a lost reply, is refused with a code Add Location reads (#3468).
  const repeatedLocationRequest = ownerFetch(`/api/projects/${createdProject.id}/locations/new`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ runnerId: "runner-ui-route", name: "Browsed Location", path: "/repos/browsed-location" }),
  });
  const repeatedBrowseRequest = await runnerInbox.take((message) =>
    message.type === "list_directory" && message.path === "/repos/browsed-location");
  runner.send(JSON.stringify({
    type: "list_directory_result",
    requestId: repeatedBrowseRequest.requestId,
    ok: true,
    path: "/repos/browsed-location",
    parent: "/repos",
    entries: [],
  }));
  const repeatedLocationResponse = await repeatedLocationRequest;
  assert.equal(repeatedLocationResponse.status, 409);
  assert.equal((await repeatedLocationResponse.json() as { code?: string }).code, "LOCATION_ALREADY_REGISTERED");

  const missingLocationRequest = ownerFetch(`/api/projects/${createdProject.id}/locations/new`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      runnerId: "runner-ui-route",
      name: "Missing Location",
      path: "/repos/missing-location",
    }),
  });
  const missingBrowseRequest = await runnerInbox.take((message) =>
    message.type === "list_directory" && message.path === "/repos/missing-location");
  runner.send(JSON.stringify({
    type: "list_directory_result",
    requestId: missingBrowseRequest.requestId,
    ok: false,
    error: "ENOENT: no such file or directory",
  }));
  const missingLocationResponse = await missingLocationRequest;
  assert.equal(missingLocationResponse.status, 404);
  assert.match(
    (await missingLocationResponse.json() as { error: string }).error,
    /browse for the folder again/i,
  );

  const invalidPatch = await ownerFetch(`/api/projects/${createdProject.id}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "Must Not Persist", hidden: "invalid" }),
  });
  assert.equal(invalidPatch.status, 400);
  const unchangedProject = await (await ownerFetch(`/api/projects/${createdProject.id}`)).json() as {
    project: { name: string };
  };
  assert.equal(unchangedProject.project.name, "Durable Project");

  const initialWorkspaceProject = initialProjects.find((project) => project.name === "Workspace")!;
  const sharedLocation = initialWorkspaceProject.locations[0]!;
  const addLocationResponse = await ownerFetch(`/api/projects/${createdProject.id}/locations`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ runnerId: sharedLocation.runnerId, workspaceId: sharedLocation.workspaceId }),
  });
  assert.equal(addLocationResponse.status, 200);
  const sharedProject = (await addLocationResponse.json() as {
    project: { locations: Array<{ id: string; runnerId: string; workspaceId: string }> };
  }).project;
  const addedLink = sharedProject.locations.find((location) =>
    location.runnerId === sharedLocation.runnerId && location.workspaceId === sharedLocation.workspaceId);
  assert.ok(addedLink);
  assert.notEqual(addedLink.id, sharedLocation.id, "each Project has an independent Location membership");
  const sourceAfterSharing = await (await ownerFetch(`/api/projects/${initialWorkspaceProject.id}`)).json() as {
    project: { locations: Array<{ id: string }> };
  };
  assert.equal(sourceAfterSharing.project.locations.some((location) => location.id === sharedLocation.id), true);

  // A shared workspace's Location is renamed in one Project only, and connected clients hear of it (#4151).
  const renameSharedLink = await ownerFetch(`/api/projects/${createdProject.id}/locations/${addedLink.id}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name: "Durable Checkout" }),
  });
  assert.equal(renameSharedLink.status, 200);
  await uiInbox.take((message) => message.type === "project_upsert" && message.project.id === createdProject.id &&
    message.project.locations.some((location) => location.id === addedLink.id && location.name === "Durable Checkout"));
  const sourceAfterRename = await (await ownerFetch(`/api/projects/${initialWorkspaceProject.id}`)).json() as {
    project: { locations: Array<{ id: string; name: string }> };
  };
  assert.equal(
    sourceAfterRename.project.locations.find((location) => location.id === sharedLocation.id)?.name,
    sharedLocation.name,
    "the same workspace keeps its label in the other Project",
  );

  const noProjectResponse = await ownerFetch("/api/sessions/session-target/project", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId: null }),
  });
  assert.equal(noProjectResponse.status, 200);
  assert.equal(((await noProjectResponse.json()) as { projectId: string | null }).projectId, null);
  const restoreProjectResponse = await ownerFetch("/api/sessions/session-target/project", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ projectId: createdProject.id }),
  });
  assert.equal(restoreProjectResponse.status, 200);
  assert.equal(((await restoreProjectResponse.json()) as { projectId: string | null }).projectId, createdProject.id);

  const preArchiveResponse = await ownerFetch("/api/sessions/session-history/archive", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ archived: true }),
  });
  assert.equal(preArchiveResponse.status, 200);
  const preArchivedUpdatedAt = ((await preArchiveResponse.json()) as { updatedAt: number }).updatedAt;
  await uiInbox.take((message) => message.type === "session_upsert" &&
    (message.session as { id?: string; archived?: boolean } | undefined)?.id === "session-history" &&
    (message.session as { archived?: boolean } | undefined)?.archived === true);
  await delay(5);

  const archiveResponse = await ownerFetch(`/api/projects/${createdProject.id}/archive-sessions`, {
    method: "POST",
  });
  assert.equal(archiveResponse.status, 200);
  const archivePayload = (await archiveResponse.json() as {
    project: { id: string; unarchivedSessionCount: number; totalSessionCount: number };
    archivedSessionIds: string[];
    pendingSessionIds: string[];
  });
  const archivedProject = archivePayload.project;
  assert.deepEqual(
    [archivedProject.id, archivedProject.unarchivedSessionCount, archivedProject.totalSessionCount],
    [createdProject.id, 1, 1],
    "a Project session remains visible while its Stop is pending",
  );
  assert.deepEqual(
    archivePayload.archivedSessionIds,
    [],
    "active sessions are not reported as archived before Stop evidence",
  );
  assert.deepEqual(archivePayload.pendingSessionIds, ["session-target"]);
  const stopRequest = await runnerInbox.take((message) =>
    message.type === "stop_session" && message.sessionId === "session-target");
  assert.ok(stopRequest.type === "stop_session" && stopRequest.operationId && stopRequest.deliveryAttemptId);
  await uiInbox.take((message) => message.type === "session_upsert" &&
    (message.session as { id?: string; archived?: boolean; archiveStatus?: string } | undefined)?.id === "session-target" &&
    (message.session as { archived?: boolean } | undefined)?.archived === false &&
    (message.session as { archiveStatus?: string } | undefined)?.archiveStatus === "stop_pending");
  runner.send(JSON.stringify({
    type: "stop_session_result",
    sessionId: "session-target",
    operationId: stopRequest.operationId,
    deliveryAttemptId: stopRequest.deliveryAttemptId,
    accepted: false,
    error: "private runner detail",
  }));
  await uiInbox.take((message) => message.type === "session_upsert" &&
    (message.session as { id?: string; archiveStatus?: string } | undefined)?.id === "session-target" &&
    (message.session as { archiveStatus?: string } | undefined)?.archiveStatus === "stop_failed");
  const retryStopResponse = await ownerFetch("/api/sessions/session-target/retry-stop", { method: "POST" });
  assert.equal(retryStopResponse.status, 202);
  const retryPayload = await retryStopResponse.json() as {
    archived: boolean;
    archiveStatus: string;
    archiveOperation: { operationId: string; capacityReleased: boolean };
  };
  assert.equal(retryPayload.archived, false);
  assert.equal(retryPayload.archiveStatus, "stop_pending");
  assert.equal(retryPayload.archiveOperation.operationId, stopRequest.operationId);
  assert.equal(retryPayload.archiveOperation.capacityReleased, false);
  const retryCommand = await runnerInbox.take((message) =>
    message.type === "stop_session" && message.sessionId === "session-target");
  assert.equal(retryCommand.type === "stop_session" ? retryCommand.operationId : undefined, stopRequest.operationId);
  assert.equal(
    uiInbox.has((message) => message.type === "session_upsert" &&
      (message.session as { id?: string; archived?: boolean } | undefined)?.id === "session-history" &&
      (message.session as { archived?: boolean } | undefined)?.archived === true),
    false,
    "already-archived sessions are not rebroadcast by bulk archive",
  );
  const unchangedArchived = await (await ownerFetch("/api/sessions/session-history")).json() as {
    session: { archived: boolean; updatedAt: number };
  };
  assert.equal(unchangedArchived.session.archived, true);
  assert.equal(
    unchangedArchived.session.updatedAt,
    preArchivedUpdatedAt,
    "bulk archive preserves already-archived session timestamps",
  );

  const deleteProjectResponse = await ownerFetch(`/api/projects/${createdProject.id}`, { method: "DELETE" });
  assert.equal(deleteProjectResponse.status, 200);
  await uiInbox.take((message) => message.type === "project_removed" && message.projectId === createdProject.id);

  const preV76 = await openSocketWithInbox(`${wsBase}/runner`);
  sockets.add(preV76.socket);
  preV76.socket.send(JSON.stringify({
    ...runnerRegistration("runner-legacy-warning", legacyRunnerToken),
    protocolVersion: 75,
    sessionSnapshots: [{
      ...sessionSnapshot("session-pre-v76"),
      workspaceId: null,
      workspacePath: "/legacy",
      agentId: null,
    }],
  }));
  await preV76.inbox.take((message) => message.type === "registered");
  const unsupportedPrimary = await ownerFetch("/api/sessions/session-pre-v76/git", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ action: "status" }),
  });
  assert.equal(unsupportedPrimary.status, 409);
  assert.deepEqual(await unsupportedPrimary.json(), {
    error: "This machine needs a newer runner for primary-checkout Git visibility. Update and restart the runner.",
    requiredRunnerProtocolVersion: 76,
    runnerProtocolVersion: 75,
  });

  const malformed = await openStrictSocket(authenticatedUiUrl(wsBase, ownerToken));
  strictSockets.add(malformed);
  assert.deepEqual(await closeAfter(malformed, () => malformed.send("not-json")), {
    code: 1007,
    reason: "invalid UI subscription message",
  });

  const binary = await openStrictSocket(authenticatedUiUrl(wsBase, ownerToken));
  strictSockets.add(binary);
  assert.deepEqual(await closeAfter(binary, () => binary.send(new Uint8Array([0xde, 0xad, 0xbe, 0xef]))), {
    code: 1003,
    reason: "UI subscription messages must be text",
  });

  const oversized = await openStrictSocket(authenticatedUiUrl(wsBase, ownerToken));
  strictSockets.add(oversized);
  const oversizedClose = await closeAfter(
    oversized,
    () => oversized.send("x".repeat(MAX_UI_CLIENT_MESSAGE_BYTES + 1)),
  );
  assert.equal(oversizedClose.code, 1009, "the UI route must close oversized frames with the payload-limit code");

  // Unarchive and Restart is one server-owned operation behind the ordinary lifecycle and archive
  // authorization: anonymous and session-credential callers are refused before anything changes,
  // and two concurrent human clients launch exactly one replacement process.
  const restorePath = "/api/sessions/session-history/unarchive-and-restart";
  assert.equal((await fetch(`${httpBase}${restorePath}`, { method: "POST" })).status, 401);
  const agentRestore = await fetch(`${httpBase}${restorePath}`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${parentAgentToken}`,
      [WOLLIPOG_AGENT_ACTOR_SESSION_HEADER]: "session-agent-parent",
    },
  });
  assert.equal(agentRestore.status, 401,
    "the route is absent from every agent-credential allowlist, so a session credential never authenticates for it");
  assert.equal(runnerInbox.has((message) =>
    message.type === "start_session" &&
      (message.spec as { sessionId?: string } | undefined)?.sessionId === "session-history"), false);
  assert.equal((await (await ownerFetch("/api/sessions/session-history")).json() as {
    session: { archived: boolean };
  }).session.archived, true);
  const concurrentRestores = await Promise.all([
    ownerFetch(restorePath, { method: "POST" }),
    ownerFetch(restorePath, { method: "POST" }),
  ]);
  const restoreStatuses = concurrentRestores.map((response) => response.status).sort();
  assert.deepEqual(restoreStatuses, [200, 409], "exactly one client owns the restore");
  const accepted = concurrentRestores.find((response) => response.status === 200)!;
  const restored = await accepted.json() as { archived: boolean; status: string };
  assert.equal(restored.archived, false);
  assert.equal(restored.status, "starting");
  const refused = concurrentRestores.find((response) => response.status === 409)!;
  assert.deepEqual(await refused.json() as { error: string; archived: boolean }, {
    error: "session is not archived; use Restart instead",
    archived: false,
  }, "the loser is told the session is already restored, not that it stayed archived");
  await runnerInbox.take((message) => message.type === "start_session" &&
    (message.spec as { sessionId?: string } | undefined)?.sessionId === "session-history");
  assert.equal(runnerInbox.has((message) => message.type === "start_session" &&
    (message.spec as { sessionId?: string } | undefined)?.sessionId === "session-history"), false,
  "the second client observes the accepted launch instead of sending another");
  // A refusal reports the archive state it left behind, so a client never has to infer it from the
  // status code. An ordinary active session was never archived and is refused, not reported as
  // restarted by a request that sent nothing.
  const refusedRestore = await ownerFetch("/api/sessions/session-pre-v76/unarchive-and-restart", { method: "POST" });
  assert.equal(refusedRestore.status, 409);
  assert.deepEqual(await refusedRestore.json() as { error: string; archived: boolean }, {
    error: "session is not archived; use Restart instead",
    archived: false,
  });
  assert.equal(runnerInbox.has((message) => message.type === "start_session" &&
    (message.spec as { sessionId?: string } | undefined)?.sessionId === "session-pre-v76"), false);
  // A session that no longer exists has no archive state to report. An `archived: false` receipt
  // here would tell the client the session was already restored.
  const missingRestore = await ownerFetch("/api/sessions/session-deleted-before-restore/unarchive-and-restart", {
    method: "POST",
  });
  assert.equal(missingRestore.status, 404);
  assert.deepEqual(Object.keys(await missingRestore.json() as Record<string, unknown>), ["error"]);

  // Permanent fault injection follows all existing grant-producing scenarios.
  let refusedStarts = 0;
  const rejectUnexpectedLogin = (event: MessageEvent) => {
    const command = JSON.parse(String(event.data)) as { type: string; requestId: string };
    if (command.type !== "start_provider_login") return;
    refusedStarts++;
    // Make a regression fail promptly instead of waiting for an unanswered runner RPC timeout.
    runner.send(JSON.stringify({ type: "provider_login_result", requestId: command.requestId,
      action: "start", ok: false, error: "Unexpected fixture sign-in command" }));
  };
  runner.addEventListener("message", rejectUnexpectedLogin);
  const placeholderCount = (status: "pending" | "revoked") => (publications.prepare(`SELECT count(*) AS n
    FROM provider_profile_grants WHERE origin='created' AND status=? AND provider_account_id LIKE 'login:%'`)
    .get(status) as { n: number }).n;
  const pendingPlaceholders = placeholderCount("pending"), revokedPlaceholders = placeholderCount("revoked");
  publications.exec(`CREATE TRIGGER publication_login_fault BEFORE INSERT ON provider_profile_publication_events
    WHEN json_extract(NEW.record,'$.kind')='login' BEGIN SELECT RAISE(ABORT,'fixture publication unavailable'); END`);
  const deniedLogin = await fetchWithBearer(`${httpBase}/api/runners/runner-ui-route/provider-logins`, ownerToken, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ provider: "claude", label: "Blocked Fixture" }),
  });
  assert.equal(deniedLogin.status, 503, await deniedLogin.clone().text());
  assert.equal((await deniedLogin.json() as { code: string }).code, "PROVIDER_PUBLICATION_UNAVAILABLE");
  assert.equal(refusedStarts, 0, "dispatch-write failure must not silently fall through to ungranted Add Account");
  assert.equal(placeholderCount("pending"), pendingPlaceholders, "failed enrollment must not publish a new unbindable pending grant");
  assert.equal(placeholderCount("revoked"), revokedPlaceholders + 1, "the fresh grant is spent under the same writer lock");
  assert.equal((publications.prepare("SELECT degraded FROM provider_profile_publication_source").get() as { degraded: number }).degraded, 1);
  publications.exec("DROP TRIGGER publication_login_fault");
  const degradedLogin = await fetchWithBearer(`${httpBase}/api/runners/runner-ui-route/provider-logins`, ownerToken, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ provider: "claude", label: "Still Blocked" }),
  });
  assert.equal(degradedLogin.status, 503, "committed degradation continues to refuse after the write fault disappears");
  assert.equal(placeholderCount("pending"), pendingPlaceholders);
  assert.equal(placeholderCount("revoked"), revokedPlaceholders + 1, "already-degraded refusal creates no additional grant");
  assert.equal(refusedStarts, 0);
  runner.removeEventListener("message", rejectUnexpectedLogin);


  await t.test("a runner from before Pods removal can still register and hydrate a session", async () => {
    // v384 runners still advertise support for capability 52 through their protocol version.
    const { socket: credentialRunner, inbox: credentialRunnerInbox } = await openSocketWithInbox(`${wsBase}/runner`);
    sockets.add(credentialRunner);
    credentialRunner.send(JSON.stringify({
      type: "register",
      token: credential.token,
      protocolVersion: 384,
      runner: {
        runnerId: "runner-credential-route-fixture",
        hostname: "credential-route-host",
        os: "linux",
        version: "integration",
        workspaces: [{ id: "workspace-1", name: "Workspace", path: "/workspace" }],
        agents: [],
      },
      sessionSnapshots: [sessionSnapshot("session-older-runner")],
    }));
    await credentialRunnerInbox.take((message) => message.type === "registered");
    const resp = await fetch(`${httpBase}/api/sessions/session-older-runner`, {
      headers: { authorization: `Bearer ${ownerToken}` },
    });
    assert.equal(resp.status, 200, await resp.clone().text());
    const { session } = await resp.json() as { session: { id: string; runnerId: string } };
    assert.equal(session.id, "session-older-runner");
    assert.equal(session.runnerId, "runner-credential-route-fixture");
  });
  assert.equal((await ownerFetch("/api/pods")).status, 404);
  assert.equal((await ownerFetch("/api/pods/pod-1")).status, 404);
});

test("legacy workspace rename cannot bypass durable Project management authority", { timeout: 30_000 }, async (t) => {
  const temp = mkdtempSync(join(tmpdir(), "wollipog-project-rename-auth-"));
  const databasePath = join(temp, "control-plane.db");
  const ownerToken = loadOrCreateLocalDeviceToken(defaultLocalDeviceTokenPath(databasePath));
  const operatorToken = "operator-project-rename-token";
  const runner: RunnerMetadata = {
    runnerId: "runner-project-auth",
    hostname: "project-auth-host",
    os: "linux",
    version: "integration",
    workspaces: [{ id: "workspace-project-auth", name: "Organization Workspace", path: "/workspace" }],
    agents: [],
  };
  const seed = ControlPlaneDb.open(databasePath);
  const identity = seed.localIdentityContext();
  seed.createIdentityMember({
    userId: "usr_project_operator",
    displayName: "Project Operator",
    organizationId: identity.organizationId,
    role: "operator",
    now: 1,
  });
  seed.createDevice({
    id: "dev_project_operator",
    name: "Project Operator Device",
    tokenHash: hashToken(operatorToken),
    userId: "usr_project_operator",
    organizationId: identity.organizationId,
    now: 2,
  });
  seed.registerRunner(runner, 3);
  const project = seed.listProjects(true)[0]!;
  assert.equal(project.name, "Organization Workspace");
  const location = project.locations[0]!;
  const personalScope = {
    organizationId: identity.organizationId,
    owner: { kind: "user" as const, userId: "usr_project_operator" },
  };
  seed.createSession({
    id: "organization-project-session",
    runnerId: runner.runnerId,
    workspaceId: location.workspaceId,
    projectId: project.id,
    projectLocationId: location.id,
    agentId: null,
    title: "Organization Session",
    useWorktree: false,
    driver: "acp",
    config: {},
    scope: seed.projectScope(project.id)!,
    now: 4,
  });
  seed.createSession({
    id: "personal-project-session",
    runnerId: runner.runnerId,
    workspaceId: location.workspaceId,
    projectId: project.id,
    projectLocationId: location.id,
    agentId: null,
    title: "Personal Session",
    useWorktree: false,
    driver: "acp",
    config: {},
    scope: personalScope,
    now: 5,
  });
  const inaccessible = seed.createProject({
    name: "Owner Personal Project",
    scope: {
      organizationId: identity.organizationId,
      owner: { kind: "user", userId: identity.userId },
    },
    now: 6,
  });
  const operatorProject = seed.createProject({
    name: "Operator Personal Project",
    scope: personalScope,
    now: 7,
  });
  seed.createSessionFromSnapshot({
    id: "late-workspace-inaccessible-adopted-session",
    workspaceId: null,
    agentId: null,
    title: "Imported Late Private Workspace Session",
    status: "idle",
    driver: "codex",
    useWorktree: false,
    worktreePath: null,
    workspacePath: "/owner/private/import",
    config: {},
    preview: null,
    pendingApproval: null,
    tokensIn: 0,
    tokensOut: 0,
    costUsd: 0,
    adopted: true,
    seq: 0,
    createdAt: 8,
    updatedAt: 8,
  }, runner.runnerId, 8, personalScope, { projectId: null, projectLocationId: null });
  const ownerWorkspace = seed.registerMachineWorkspace(runner.runnerId, {
    name: "Owner Private Workspace",
    path: "/owner/private/import",
  }, {
    organizationId: identity.organizationId,
    owner: { kind: "user", userId: identity.userId },
  }, 8);
  seed.createSessionFromSnapshot({
    id: "workspace-inaccessible-adopted-session",
    workspaceId: ownerWorkspace.id,
    agentId: null,
    title: "Imported Private Workspace Session",
    status: "idle",
    driver: "codex",
    useWorktree: false,
    worktreePath: null,
    workspacePath: "/owner/private/import",
    config: {},
    preview: null,
    pendingApproval: null,
    tokensIn: 0,
    tokensOut: 0,
    costUsd: 0,
    adopted: true,
    seq: 0,
    createdAt: 9,
    updatedAt: 9,
  }, runner.runnerId, 9, personalScope, { projectId: null, projectLocationId: null });
  seed.createSessionFromSnapshot({
    id: "parent-workspace-inaccessible-adopted-session",
    workspaceId: location.workspaceId,
    agentId: null,
    title: "Imported Parent Workspace Session",
    status: "idle",
    driver: "codex",
    useWorktree: false,
    worktreePath: null,
    workspacePath: "/workspace/private/import",
    config: {},
    preview: null,
    pendingApproval: null,
    tokensIn: 0,
    tokensOut: 0,
    costUsd: 0,
    adopted: true,
    seq: 0,
    createdAt: 10,
    updatedAt: 10,
  }, runner.runnerId, 10, personalScope, { projectId: null, projectLocationId: null });
  seed.registerMachineWorkspace(runner.runnerId, {
    name: "Owner Exact Private Workspace",
    path: "/workspace/private/import",
  }, {
    organizationId: identity.organizationId,
    owner: { kind: "user", userId: identity.userId },
  }, 11);
  seed.close();

  let output = "";
  const child = spawn(
    process.execPath,
    ["--import", "tsx", "apps/control-plane/src/index.ts"],
    {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        CONTROL_PLANE_HOST: "127.0.0.1",
        CONTROL_PLANE_PORT: "0",
        CONTROL_PLANE_DB: databasePath,
        CONTROL_PLANE_TOKEN,
      },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    },
  );
  const capture = (chunk: unknown) => {
    output = (output + String(chunk)).slice(-32_768);
  };
  child.stdout?.on("data", capture);
  child.stderr?.on("data", capture);
  t.after(async () => {
    await stopControlPlaneProcess(child);
    rmSync(temp, { recursive: true, force: true });
  });

  const port = await waitForControlPlaneListeningPort(child, { getLogs: () => output });
  const httpBase = `http://127.0.0.1:${port}`;
  const ownerFetch = (path: string, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    headers.set("x-wollipog-ui-protocol", String(PROTOCOL_VERSION));
    return fetchWithBearer(`${httpBase}${path}`, ownerToken, { ...init, headers });
  };
  const operatorHeaders = {
    authorization: `Bearer ${operatorToken}`,
    "content-type": "application/json",
  };

  const visibleProject = await (await fetch(`${httpBase}/api/projects/${project.id}`, {
    headers: { authorization: `Bearer ${operatorToken}` },
  })).json() as { project: { name: string; canManage?: boolean } };
  assert.equal(visibleProject.project.canManage, false);

  const deniedLocationLink = await fetch(`${httpBase}/api/sessions/personal-project-session/project`, {
    method: "POST",
    headers: operatorHeaders,
    body: JSON.stringify({ projectId: project.id, linkLocation: true }),
  });
  assert.equal(deniedLocationLink.status, 403,
    "personal session ownership cannot mutate a Project Location without Project-management permission");

  const deniedWorkspaceLink = await fetch(
    `${httpBase}/api/sessions/workspace-inaccessible-adopted-session/project`,
    {
      method: "POST",
      headers: operatorHeaders,
      body: JSON.stringify({ projectId: operatorProject.id, linkLocation: true }),
    },
  );
  assert.equal(deniedWorkspaceLink.status, 404,
    "Project management cannot link an execution Workspace the principal cannot access");

  const deniedLateWorkspaceLink = await fetch(
    `${httpBase}/api/sessions/late-workspace-inaccessible-adopted-session/project`,
    {
      method: "POST",
      headers: operatorHeaders,
      body: JSON.stringify({ projectId: operatorProject.id, linkLocation: true }),
    },
  );
  assert.equal(deniedLateWorkspaceLink.status, 404,
    "Project management cannot reuse an exact inaccessible Workspace discovered after adoption");

  const deniedExactOverParentLink = await fetch(
    `${httpBase}/api/sessions/parent-workspace-inaccessible-adopted-session/project`,
    {
      method: "POST",
      headers: operatorHeaders,
      body: JSON.stringify({ projectId: operatorProject.id, linkLocation: true }),
    },
  );
  assert.equal(deniedExactOverParentLink.status, 404,
    "authorization must check the exact Workspace the link transaction will select, not its accessible parent");

  const deniedDetach = await fetch(`${httpBase}/api/sessions/organization-project-session/project`, {
    method: "POST",
    headers: operatorHeaders,
    body: JSON.stringify({ projectId: null }),
  });
  assert.equal(deniedDetach.status, 403,
    "read access to an organization session does not grant authority to remove it from its Project");

  const hiddenTarget = await fetch(`${httpBase}/api/sessions/organization-project-session/project`, {
    method: "POST",
    headers: operatorHeaders,
    body: JSON.stringify({ projectId: inaccessible.id }),
  });
  assert.equal(hiddenTarget.status, 404, "inaccessible target Projects remain indistinguishable");

  const personalDetach = await fetch(`${httpBase}/api/sessions/personal-project-session/project`, {
    method: "POST",
    headers: operatorHeaders,
    body: JSON.stringify({ projectId: null }),
  });
  assert.equal(personalDetach.status, 200);
  const detachedPersonalSession = await personalDetach.json() as {
    projectId: string | null;
    audience?: string;
  };
  assert.equal(detachedPersonalSession.projectId, null);
  assert.equal(detachedPersonalSession.audience, "user");

  const personalReattach = await fetch(`${httpBase}/api/sessions/personal-project-session/project`, {
    method: "POST",
    headers: operatorHeaders,
    body: JSON.stringify({ projectId: project.id }),
  });
  assert.equal(personalReattach.status, 200);
  const reattachedPersonalSession = await personalReattach.json() as {
    projectId: string | null;
    audience?: string;
  };
  assert.equal(reattachedPersonalSession.projectId, project.id);
  assert.equal(reattachedPersonalSession.audience, "user",
    "filing a personal session in an organization Project does not silently widen its audience");

  const denied = await fetch(
    `${httpBase}/api/runners/${runner.runnerId}/workspaces/${runner.workspaces[0]!.id}/rename`,
    {
      method: "POST",
      headers: operatorHeaders,
      body: JSON.stringify({ name: "Unauthorized Rename" }),
    },
  );
  assert.equal(denied.status, 404);
  assert.equal(
    ((await (await fetch(`${httpBase}/api/projects/${project.id}`, {
      headers: { authorization: `Bearer ${operatorToken}` },
    })).json()) as { project: { name: string } }).project.name,
    "Organization Workspace",
  );

  // Renaming a Location (#4151) needs Project management, and only reaches this Project's own
  // Locations. The runner never connects here, so every rename below is made while it is offline.
  const locationPath = (projectId: string, locationId: string) => `/api/projects/${projectId}/locations/${locationId}`;
  const renameBody = (name: string) => ({ method: "PATCH", body: JSON.stringify({ name }) });
  const deniedLocationRename = await fetch(`${httpBase}${locationPath(project.id, location.id)}`, {
    ...renameBody("Unauthorized Location"),
    headers: operatorHeaders,
  });
  assert.equal(deniedLocationRename.status, 404, "viewing a Project does not grant renaming its Locations");
  const crossProjectRename = await fetch(`${httpBase}${locationPath(operatorProject.id, location.id)}`, {
    ...renameBody("Borrowed Location"),
    headers: operatorHeaders,
  });
  assert.equal(crossProjectRename.status, 404, "a managed Project cannot name another Project's Location");
  const ownerCrossProjectRename = await ownerFetch(locationPath(inaccessible.id, location.id), {
    ...renameBody("Borrowed Location"),
    headers: { "content-type": "application/json" },
  });
  assert.equal(ownerCrossProjectRename.status, 404);
  const blankLocationRename = await ownerFetch(locationPath(project.id, location.id), {
    ...renameBody(" \t "),
    headers: { "content-type": "application/json" },
  });
  assert.equal(blankLocationRename.status, 400);
  assert.match((await blankLocationRename.json() as { error: string }).error, /Enter a location name/);
  const ownerLocationRename = await ownerFetch(locationPath(project.id, location.id), {
    ...renameBody("  Main Checkout  "),
    headers: { "content-type": "application/json" },
  });
  assert.equal(ownerLocationRename.status, 200);
  const renamedProject = (await ownerLocationRename.json() as {
    project: { name: string; locations: Array<{ id: string; name: string; nameSource?: string; path: string; isDefault: boolean }> };
  }).project;
  assert.equal(renamedProject.name, "Organization Workspace", "the Project keeps its name");
  assert.deepEqual(
    renamedProject.locations.map(({ id, name, nameSource, path, isDefault }) => ({ id, name, nameSource, path, isDefault })),
    [{ id: location.id, name: "Main Checkout", nameSource: "user", path: "/workspace", isDefault: true }],
  );

  const ownerRename = await ownerFetch(
    `/api/runners/${runner.runnerId}/workspaces/${runner.workspaces[0]!.id}/rename`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Owner Rename" }),
    },
  );
  assert.equal(ownerRename.status, 200);
  assert.equal(
    ((await (await ownerFetch(`/api/projects/${project.id}`)).json()) as { project: { name: string } }).project.name,
    "Owner Rename",
  );
});

test("directory changes refresh dashboards in place; only a member's own access change closes theirs (#2606)", { timeout: 30_000 }, async (t) => {
  const temp = mkdtempSync(join(tmpdir(), "wollipog-member-directory-"));
  const databasePath = join(temp, "control-plane.db");
  const ownerToken = loadOrCreateLocalDeviceToken(defaultLocalDeviceTokenPath(databasePath));
  const seed = ControlPlaneDb.open(databasePath);
  const identity = seed.localIdentityContext();
  const members = [
    { userId: "usr_directory_ada", name: "Ada", deviceToken: "directory-ada-device-token" },
    { userId: "usr_directory_lin", name: "Lin", deviceToken: "directory-lin-device-token" },
  ];
  for (const [index, member] of members.entries()) {
    seed.createIdentityMember({
      userId: member.userId, displayName: member.name, organizationId: identity.organizationId, role: "operator", now: 1,
    });
    seed.createDevice({
      id: `dev_directory_${index}`, name: `${member.name} Device`, tokenHash: hashToken(member.deviceToken),
      userId: member.userId, organizationId: identity.organizationId, now: 2,
    });
  }
  seed.close();

  let output = "";
  const child = spawn(
    process.execPath,
    ["--import", "tsx", "apps/control-plane/src/index.ts"],
    {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        CONTROL_PLANE_HOST: "127.0.0.1",
        CONTROL_PLANE_PORT: "0",
        CONTROL_PLANE_DB: databasePath,
        CONTROL_PLANE_TOKEN,
      },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    },
  );
  const capture = (chunk: unknown) => {
    output = (output + String(chunk)).slice(-32_768);
  };
  child.stdout?.on("data", capture);
  child.stderr?.on("data", capture);
  t.after(async () => {
    await stopControlPlaneProcess(child);
    rmSync(temp, { recursive: true, force: true });
  });

  const port = await waitForControlPlaneListeningPort(child, { getLogs: () => output });
  const httpBase = `http://127.0.0.1:${port}`;
  const json = { "content-type": "application/json" };
  const tokens = [ownerToken, members[0]!.deviceToken, members[1]!.deviceToken];
  const dashboards = await Promise.all(tokens.map(async (token) => {
    const socket = await openStrictSocket(authenticatedUiUrl(`ws://127.0.0.1:${port}`, token));
    const dashboard = { socket, refreshes: 0, closed: null as { code: number; reason: string } | null };
    socket.on("message", (raw) => {
      if ((JSON.parse(raw.toString()) as { type?: string }).type === "identity_directory_changed") dashboard.refreshes++;
    });
    socket.once("close", (code, reason) => { dashboard.closed = { code, reason: reason.toString("utf8") }; });
    return dashboard;
  }));
  t.after(() => dashboards.forEach(({ socket }) => socket.close()));
  const [owner, ada, lin] = dashboards as [typeof dashboards[0], typeof dashboards[0], typeof dashboards[0]];
  const refreshedTo = (expected: number[], description: string) => waitForValue(
    () => dashboards.map(({ refreshes }) => refreshes),
    (counts) => counts.every((count, index) => count === expected[index]),
    description,
  );

  // A new member makes every session shared, so a transcript must stop calling their answers "you"
  // (#2527); nobody's access changed, so every dashboard refreshes in place.
  const created = await fetchWithBearer(`${httpBase}/api/identity/users`, ownerToken, {
    method: "POST", headers: json, body: JSON.stringify({ displayName: "Grace Hopper", role: "operator" }),
  });
  assert.equal(created.status, 201);
  await refreshedTo([1, 1, 1], "every dashboard to refresh after a member is added");
  const directory = await (await fetchWithBearer(`${httpBase}/api/identity`, members[0]!.deviceToken)).json() as {
    memberships: Array<{ userName: string }>;
  };
  assert.ok(directory.memberships.some((membership) => membership.userName === "Grace Hopper"));

  // A rename, even of a connected member, changes nobody's access.
  const renamed = await fetchWithBearer(`${httpBase}/api/identity/users/${members[0]!.userId}`, ownerToken, {
    method: "PATCH", headers: json, body: JSON.stringify({ displayName: "Ada Lovelace" }),
  });
  assert.equal(renamed.status, 200);
  await refreshedTo([2, 2, 2], "every dashboard to refresh after a rename");
  // Resending the same role and status is still only a rename.
  const unchanged = await fetchWithBearer(`${httpBase}/api/identity/users/${members[0]!.userId}`, ownerToken, {
    method: "PATCH", headers: json, body: JSON.stringify({ displayName: "Ada L.", role: "operator", status: "active" }),
  });
  assert.equal(unchanged.status, 200);
  await refreshedTo([3, 3, 3], "every dashboard to refresh after an unchanged-access edit");
  await delay(250);
  assert.deepEqual(dashboards.map(({ closed }) => closed), [null, null, null],
    "adding or renaming a member closes no dashboard");

  // A role change revokes that member's cached privileges with the authorization close; everyone
  // else only refreshes.
  const demoted = await fetchWithBearer(`${httpBase}/api/identity/users/${members[0]!.userId}`, ownerToken, {
    method: "PATCH", headers: json, body: JSON.stringify({ role: "viewer" }),
  });
  assert.equal(demoted.status, 200);
  await waitForValue(() => ada.closed, (closed) => closed !== null, "the demoted member's dashboard to close");
  assert.deepEqual(ada.closed, { code: 1008, reason: "authorization changed" });
  await waitForValue(() => [owner.refreshes, lin.refreshes], ([a, b]) => a === 4 && b === 4,
    "the other dashboards to refresh after a role change");

  // Suspension does the same for the suspended member, on every device.
  const suspended = await fetchWithBearer(`${httpBase}/api/identity/users/${members[1]!.userId}`, ownerToken, {
    method: "PATCH", headers: json, body: JSON.stringify({ status: "suspended" }),
  });
  assert.equal(suspended.status, 200);
  await waitForValue(() => lin.closed, (closed) => closed !== null, "the suspended member's dashboard to close");
  assert.deepEqual(lin.closed, { code: 1008, reason: "authorization changed" });
  await waitForValue(() => owner.refreshes, (count) => count === 5, "the owner's dashboard to refresh after a suspension");
  await delay(250);
  assert.equal(owner.closed, null, "another member's role or status change never closes this dashboard");
  assert.equal(ada.refreshes, 3, "a closed dashboard receives nothing more");

  // The demoted member reconnects as a viewer, and the suspended member cannot reconnect.
  const reconnected = await openStrictSocket(authenticatedUiUrl(`ws://127.0.0.1:${port}`, members[0]!.deviceToken));
  reconnected.close();
  const viewerMutation = await fetchWithBearer(`${httpBase}/api/identity/users`, members[0]!.deviceToken, {
    method: "POST", headers: json, body: JSON.stringify({ displayName: "Nope", role: "viewer" }),
  });
  assert.equal(viewerMutation.status, 403);
  const refused = await rejectedSocket(authenticatedUiUrl(`ws://127.0.0.1:${port}`, members[1]!.deviceToken));
  assert.equal(refused.code, 1008);
});

test("saving your own name ends the default name and reconnects no dashboard (#3001)", { timeout: 30_000 }, async (t) => {
  const temp = mkdtempSync(join(tmpdir(), "wollipog-own-name-"));
  const databasePath = join(temp, "control-plane.db");
  const ownerToken = loadOrCreateLocalDeviceToken(defaultLocalDeviceTokenPath(databasePath));
  const secondOwnerToken = "own-name-second-owner-token";
  const seed = ControlPlaneDb.open(databasePath);
  const identity = seed.localIdentityContext();
  seed.createIdentityMember({
    userId: "usr_own_name_grace", displayName: "Grace", organizationId: identity.organizationId, role: "owner", now: 1,
  });
  seed.createDevice({
    id: "dev_own_name_grace", name: "Grace Device", tokenHash: hashToken(secondOwnerToken),
    userId: "usr_own_name_grace", organizationId: identity.organizationId, now: 2,
  });
  seed.close();

  let output = "";
  const child = spawn(
    process.execPath,
    ["--import", "tsx", "apps/control-plane/src/index.ts"],
    {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        CONTROL_PLANE_HOST: "127.0.0.1",
        CONTROL_PLANE_PORT: "0",
        CONTROL_PLANE_DB: databasePath,
        CONTROL_PLANE_TOKEN,
      },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    },
  );
  const capture = (chunk: unknown) => {
    output = (output + String(chunk)).slice(-32_768);
  };
  child.stdout?.on("data", capture);
  child.stderr?.on("data", capture);
  t.after(async () => {
    await stopControlPlaneProcess(child);
    rmSync(temp, { recursive: true, force: true });
  });

  const port = await waitForControlPlaneListeningPort(child, { getLogs: () => output });
  const httpBase = `http://127.0.0.1:${port}`;
  const json = { "content-type": "application/json" };
  type Context = { userId: string; userName: string; defaultName?: true };
  const contextOf = async (token: string) =>
    ((await (await fetchWithBearer(`${httpBase}/api/identity`, token)).json()) as { context: Context }).context;

  const before = await contextOf(ownerToken);
  assert.equal(before.userName, "Owner");
  assert.equal(before.defaultName, true);
  assert.equal("defaultName" in await contextOf(secondOwnerToken), false, "only the bootstrap owner is asked");

  // Another owner changing the bootstrap owner's access, with the name unchanged, does not save it.
  const roleOnly = await fetchWithBearer(`${httpBase}/api/identity/users/${before.userId}`, secondOwnerToken, {
    method: "PATCH", headers: json, body: JSON.stringify({ displayName: "Owner", role: "owner" }),
  });
  assert.equal(roleOnly.status, 200);
  assert.equal((await contextOf(ownerToken)).defaultName, true);

  const socket = await openStrictSocket(authenticatedUiUrl(`ws://127.0.0.1:${port}`, ownerToken));
  const dashboard = { refreshes: 0, closed: null as number | null };
  socket.on("message", (raw) => {
    if ((JSON.parse(raw.toString()) as { type?: string }).type === "identity_directory_changed") dashboard.refreshes++;
  });
  socket.once("close", (code) => { dashboard.closed = code; });
  t.after(() => socket.close());

  // Saving your own name, even the same "Owner", sends only the name and ends the default.
  const saved = await fetchWithBearer(`${httpBase}/api/identity/users/${before.userId}`, ownerToken, {
    method: "PATCH", headers: json, body: JSON.stringify({ displayName: "Owner" }),
  });
  assert.equal(saved.status, 200);
  const membership = ((await saved.json()) as { membership: { userName: string; role: string; userStatus: string } }).membership;
  assert.deepEqual([membership.userName, membership.role, membership.userStatus], ["Owner", "owner", "active"]);
  await waitForValue(() => dashboard.refreshes, (count) => count === 1, "the dashboard to refresh in place");
  const after = await contextOf(ownerToken);
  assert.equal(after.userName, "Owner");
  assert.equal("defaultName" in after, false);

  const renamed = await fetchWithBearer(`${httpBase}/api/identity/users/${before.userId}`, ownerToken, {
    method: "PATCH", headers: json, body: JSON.stringify({ displayName: "Misko" }),
  });
  assert.equal(renamed.status, 200);
  await waitForValue(() => dashboard.refreshes, (count) => count === 2, "the dashboard to refresh after the rename");
  await delay(250);
  assert.equal(dashboard.closed, null, "renaming yourself closes no dashboard");
  assert.equal((await contextOf(ownerToken)).userName, "Misko");
});

test("renaming a team is audited and reconnects no UI client, unlike a membership change (#3000)", { timeout: 30_000 }, async (t) => {
  const temp = mkdtempSync(join(tmpdir(), "wollipog-team-rename-"));
  const databasePath = join(temp, "control-plane.db");
  const ownerToken = loadOrCreateLocalDeviceToken(defaultLocalDeviceTokenPath(databasePath));
  const operatorToken = "team-rename-operator-token";
  const seed = ControlPlaneDb.open(databasePath);
  const identity = seed.localIdentityContext();
  seed.createIdentityMember({
    userId: "usr_team_operator", displayName: "Team Operator", organizationId: identity.organizationId, role: "operator", now: 1,
  });
  seed.createDevice({
    id: "dev_team_operator", name: "Team Operator Device", tokenHash: hashToken(operatorToken),
    userId: "usr_team_operator", organizationId: identity.organizationId, now: 2,
  });
  seed.close();

  let output = "";
  const child = spawn(
    process.execPath,
    ["--import", "tsx", "apps/control-plane/src/index.ts"],
    {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        CONTROL_PLANE_HOST: "127.0.0.1",
        CONTROL_PLANE_PORT: "0",
        CONTROL_PLANE_DB: databasePath,
        CONTROL_PLANE_TOKEN,
      },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    },
  );
  const capture = (chunk: unknown) => {
    output = (output + String(chunk)).slice(-32_768);
  };
  child.stdout?.on("data", capture);
  child.stderr?.on("data", capture);
  t.after(async () => {
    await stopControlPlaneProcess(child);
    rmSync(temp, { recursive: true, force: true });
  });

  const port = await waitForControlPlaneListeningPort(child, { getLogs: () => output });
  const httpBase = `http://127.0.0.1:${port}`;
  const json = { "content-type": "application/json" };
  const created = await fetchWithBearer(`${httpBase}/api/identity/teams`, ownerToken, {
    method: "POST", headers: json, body: JSON.stringify({ name: "Support", memberUserIds: [] }),
  });
  assert.equal(created.status, 201);
  const { team } = await created.json() as { team: { teamId: string } };

  // An admin's dashboard and a scoped member's: membership changes close the scoped one (and an
  // organization directory change would close both); a rename closes neither.
  const sockets = await Promise.all([ownerToken, operatorToken].map((token) =>
    openStrictSocket(authenticatedUiUrl(`ws://127.0.0.1:${port}`, token))));
  const closedEarly: number[] = [];
  sockets.forEach((socket, index) => socket.once("close", () => { closedEarly.push(index); }));
  const renamed = await fetchWithBearer(`${httpBase}/api/identity/teams/${team.teamId}`, ownerToken, {
    method: "PATCH", headers: json, body: JSON.stringify({ name: "Help Desk" }),
  });
  assert.equal(renamed.status, 200);
  assert.equal((await renamed.json() as { team: { name: string } }).team.name, "Help Desk");
  await delay(250);
  assert.deepEqual(closedEarly, [], "a rename changes nobody's access, so it closes no dashboard");
  sockets.forEach((socket) => socket.removeAllListeners("close"));

  // The member's socket is closed by a membership change, so the quiet rename was not a dead socket.
  const closed = await closeAfter(sockets[1]!, () => {
    void fetchWithBearer(`${httpBase}/api/identity/teams/${team.teamId}/members`, ownerToken, {
      method: "PUT", headers: json, body: JSON.stringify({ memberUserIds: [] }),
    });
  });
  assert.ok(closed.code > 0);
  sockets[0]!.close();

  // Creating a team under a taken name is refused with the same stable code as a rename.
  const duplicate = await fetchWithBearer(`${httpBase}/api/identity/teams`, ownerToken, {
    method: "POST", headers: json, body: JSON.stringify({ name: " Help Desk ", memberUserIds: [] }),
  });
  assert.equal(duplicate.status, 409);
  assert.equal((await duplicate.json() as { code?: string }).code, "team_name_taken");

  const { audit } = await (await fetchWithBearer(`${httpBase}/api/identity/mutation-audit`, ownerToken)).json() as {
    audit: Array<{ method: string; route: string; targetId?: string; statusCode: number }>;
  };
  assert.ok(audit.some((entry) => entry.method === "PATCH" && entry.route === "/api/identity/teams/:teamId" &&
    entry.targetId === team.teamId && entry.statusCode === 200), "the rename is in the identity mutation audit");
});
