import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { startControlPlaneProcess } from "@wollipog/test-support/control-plane-process";
import { executeManagerTool } from "../../runner/src/session-management-mcp.js";
import { hashToken } from "./auth.js";
import {
  DEFAULT_ORCHESTRATOR_DEFAULTS, WOLLIPOG_AGENT_ACTOR_SESSION_HEADER, type HistoricalEvidencePreview,
  PROTOCOL_VERSION, RUNNER_CAPABILITY_MIN_PROTOCOL, type AgentDefinition, type HistoricalEvidenceRequest,
  type WorkflowDecisionResourceSnapshot,
} from "@wollipog/protocol";
import { ControlPlaneDb } from "./db.js";
import { resolveOrchestratorCampaignPolicy } from "./orchestrator-settings.js";
import { decideHistoricalAccess, historicalAccessInbox, historicalAccessPreview, requestHistoricalAccess } from "./historical-evidence-access.js";
import { planHistoricalEvidence, readHistoricalEvidence } from "./historical-evidence.js";
import { hostingEvidenceAuthorityDisclosures } from "./hosting-evidence-disclosures.js";
import type { AgentPrincipal } from "./identity.js";
import { SESSION_ARTIFACT_RETENTION_MS } from "./artifacts.js";

const issue = { target: { kind: "issue", repository: "example/project", number: 5199 } } as const;
const pr = { target: { kind: "pull_request", repository: "example/project", number: 5200 } } as const;
const source = { target: { kind: "session", sessionId: "archived" } } as const;
const sha = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");

function fixture(t: TestContext, rounds = 1, db = ControlPlaneDb.open(":memory:")) {
  t.after(() => db.close());
  const sql = db.raw();
  const { organizationId, userId } = db.localIdentityContext();
  const scope = { organizationId, owner: { kind: "user" as const, userId } };
  const principal: AgentPrincipal = { kind: "agent", actorId: "audit", credentialSessionId: "audit",
    organizationId, delegatedScope: scope };
  const agent: AgentDefinition = { id: "native", name: "Native", command: "codex", args: [], env: {},
    driver: "codex-app-server", context: { kind: "native" }, available: true,
    capabilities: { models: [{ id: "vision", default: true }], effortLevels: [], slashCommands: [],
      supportsImages: true, supportsApprovals: true, imageToolResults: true } };
  const now = Date.now();
  db.registerRunner({ runnerId: "runner", hostname: "test", os: "linux", version: "test",
    agents: [agent], workspaces: [] }, now, PROTOCOL_VERSION);
  for (const id of ["campaign", "archived", "audit", "other"]) {
    db.createSession({ id, runnerId: "runner", workspaceId: null, title: id, driver: "codex-app-server",
      agentId: agent.id, scope, useWorktree: false, config: { model: "vision" }, now: 1,
      ...(id === "archived" ? { parentSessionId: "campaign" } : {}) });
    db.updateSessionStatus(id, "running", 2);
  }
  sql.exec(`INSERT INTO campaign_work_items(id,campaign_session_id,item_key,issue_repository,issue_number,
      origin,dispatch_state,commitment_changed_at,created_at,updated_at,stage_pull_requests)
    VALUES('item','campaign','work','example/project',5199,'original','planned',1,1,1,'[{"repository":"example/project","number":5200}]');
    INSERT INTO campaign_work_attempts(id,campaign_session_id,work_item_id,ordinal,session_id,started_at)
    VALUES('attempt','campaign','item',1,'archived',2)`);
  const images = [];
  for (let round = 0; round < rounds; round++) {
    const occurrenceId = "approval-" + round;
    const evidence = [];
    for (let index = 0; index < 14; index++) {
      const artifactId = "art-" + round + "-" + index;
      const bytes = Buffer.from([137,80,78,71,13,10,26,10,round,index]);
      const sha256 = sha(bytes);
      const name = (index < 10 ? "repeated-" : "unique-" + round + "-") + index + ".png";
      db.createArtifactBytes({ sessionId: "archived", artifactId, kind: "screenshot", mimeType: "image/png",
        encoding: "base64", sha256, sizeBytes: bytes.length, name, metadata: { purpose: "session_attachment" },
        createdAt: now, createdBy: { kind: "agent", id: "archived" } }, bytes);
      const item = { evidenceId: "view-" + index, artifactId, mediaType: "image/png", sha256 };
      evidence.push({ ...item, uri: "https://example.invalid/private" });
      images.push({ occurrenceId, evidenceId: item.evidenceId, artifactId, sha256 });
    }
    const resourceSnapshot: WorkflowDecisionResourceSnapshot = { category: "ui_evidence_approval", evidence };
    assert.ok(db.createWorkflowDecision({ sessionId: "archived", controllingSessionId: "campaign", requestId: occurrenceId,
      occurrenceId, resourceKey: "same-key", category: resourceSnapshot.category, resourceSnapshot, policyRevision: 1,
      authority: "human", createdAt: 4 + round * 3, resourceDigest: sha(JSON.stringify(resourceSnapshot)) }));
    db.resolveWorkflowDecision(occurrenceId, "human", "approved", 5 + round * 3);
    db.consumeWorkflowDecision(occurrenceId, 6 + round * 3);
  }
  sql.exec("UPDATE campaign_work_attempts SET ended_at=100,end_reason='delivered'");
  for (const id of ["campaign", "archived"]) {
    db.updateSessionStatus(id, "completed", 101);
    db.setSessionArchived(id, true, 102);
  }
  const disclosures = hostingEvidenceAuthorityDisclosures({ organizationExists: org => org === organizationId,
    listRunners: () => db.listRunners() });
  let serial = 0;
  function grant(request: HistoricalEvidenceRequest, once = false) {
    const plan = planHistoricalEvidence(db, disclosures, principal, request);
    assert.ok(plan);
    sql.prepare(`INSERT INTO historical_evidence_grants(id,requester_id,owner_id,request_digest,scope_digest,expires_at,once_only)
      VALUES(?,?,?,?,?,?,?)`).run("grant-" + ++serial, "audit", userId, plan.requestDigest, plan.scopeDigest, now + 60_000, Number(once));
  }
  const read = (request: HistoricalEvidenceRequest, caller = principal, current = true) =>
    readHistoricalEvidence(db, disclosures, caller, request, () => current);
  return { db, sql, grant, read, principal, images, disclosures };
}

test("isolated runner to control plane: a summary cannot deliver images or issue a permission", async t => {
  const directory = mkdtempSync(join(tmpdir(), "historical-evidence-"));
  const database = join(directory, "synthetic.db");
  const cp = await startControlPlaneProcess({
    cwd: fileURLToPath(new URL("../../..", import.meta.url)),
    env: { ...process.env, CONTROL_PLANE_DB: database, CONTROL_PLANE_TOKEN: "fixture-only" },
    timeoutMs: 30_000, logLimit: 8192,
  });
  const { db, grant, images } = fixture(t, 1, ControlPlaneDb.attach(database));
  t.after(async () => {
    await cp.stop();
    rmSync(directory, { recursive: true, force: true });
  });
  const token = "synthetic-reader";
  assert.ok(db.setAgentControlCredential("audit", "runner", hashToken(token), Date.now()));
  const call = (args: HistoricalEvidenceRequest) => executeManagerTool("read_historical_ui_evidence", args,
    { cpUrl: `http://127.0.0.1:${cp.port}`, selfSessionId: "audit", fetch, token });
  assert.equal((await call(issue)).isError, true);
  grant(issue);
  const summary = await call(issue);
  assert.equal(summary.content.length, 1);
  assert.equal(JSON.parse(summary.content[0].text).revisions[0].evidence[0].integrity, "verified");
  const selected = { ...issue, image: images[0]! };
  assert.equal((await call(selected)).isError, true);
  grant(selected, true);
  const image = (await call(selected)).content[1];
  assert.ok(image?.type === "image");
  assert.equal(sha(Buffer.from(image.data, "base64")), selected.image.sha256);
  assert.equal((await call(selected)).isError, true);
  const successful = db.raw().prepare(`SELECT * FROM mutation_audit WHERE route LIKE '%/historical-evidence/%'
    AND target_id='audit' AND status_code=200`).all();
  assert.equal(successful.length, 2);
  assert.doesNotMatch(JSON.stringify(successful), /archived|project|5199|art-0|sha256/);

  const url = `http://127.0.0.1:${cp.port}/api/historical-evidence-access`;
  const { userId, organizationId } = db.localIdentityContext();
  db.createDevice({ id: "fixture-owner", name: "Synthetic", tokenHash: hashToken("fixture-device"), userId, organizationId, now: Date.now() });
  const owner = { authorization: "Bearer fixture-device", "content-type": "application/json", "x-wollipog-ui-protocol": String(PROTOCOL_VERSION) };
  const agent = { authorization: `Bearer ${token}`, "content-type": "application/json",
    [WOLLIPOG_AGENT_ACTOR_SESSION_HEADER]: "audit", "x-wollipog-ui-protocol": String(PROTOCOL_VERSION) };
  let waits = 0;
  const ask = () => executeManagerTool("read_historical_ui_evidence", { ...pr, access }, {
    cpUrl: `http://127.0.0.1:${cp.port}`, selfSessionId: "audit", fetch, token,
    sleep: async () => {
      assert.equal(++waits, 1);
      const listing = await fetch(url, { headers: owner });
      assert.equal(listing.status, 200);
      const { entries } = await listing.json() as { entries: { id: string }[] };
      assert.equal(entries.length, 1);
      const detail = url + "/" + entries[0]!.id;
      const preview = await (await fetch(detail, { headers: owner })).json() as HistoricalEvidencePreview;
      assert.equal(preview.scope?.records[0]?.sourceSessionId, "archived");
      const body = JSON.stringify({ choice: "once", decisionDigest: preview.decisionDigest });
      assert.equal((await fetch(detail, { headers: agent })).ok, false);
      assert.equal((await fetch(detail, { method: "POST", headers: agent, body })).ok, false);
      const older = { ...owner, "x-wollipog-ui-protocol": String(RUNNER_CAPABILITY_MIN_PROTOCOL.historicalEvidenceAccess - 1) };
      assert.equal((await fetch(detail, { method: "POST", headers: older, body })).ok, false);
      assert.equal((await fetch(detail, { method: "POST", headers: owner, body })).status, 200);
    },
  });
  const resumed = await ask();
  assert.ok(!resumed.isError, resumed.content[0].text);
  assert.equal(JSON.parse(resumed.content[0].text).kind, "summary");
  assert.equal(waits, 1, "the pending MCP invocation resumed in place");
  assert.equal((await ask()).isError, true);
});

test("archived #5199 pattern: every approval round and screenshot survives repeated names and evidence ids", async t => {
  const { sql, grant, read, images } = fixture(t, 3);
  const decisions = () => sql.prepare("SELECT * FROM workflow_decisions").all();
  const before = decisions();
  assert.equal(await read(issue), null);
  assert.equal(await read({ target: { kind: "session", sessionId: "unknown" } }), null);
  for (const request of [issue, pr, source]) {
    assert.equal(await read(request), null);
    grant(request);
    const summary = await read(request);
    assert.ok(summary?.kind === "summary");
    assert.equal(summary.linkage, "recorded");
    assert.equal(summary.freshInspection, "not_performed");
    assert.equal(summary.revisions.length, 3);
    assert.equal(new Set(summary.revisions.map(r => r.seriesDigest)).size, 1);
    assert.ok(summary.revisions.every(r => r.archived && r.priorApproval && r.decisionStatus === "consumed" &&
      r.evidence.length === 14 && r.evidence.every(e => e.integrity === "verified")));
    assert.deepEqual(summary.revisions.flatMap(r => r.evidence.map(({ artifactId, evidenceId, sha256 }) =>
      ({ occurrenceId: r.occurrenceId, evidenceId, artifactId, sha256 }))), images);
    assert.doesNotMatch(JSON.stringify(summary), /repeated-|private|base64|"data"|same-key/);
  }
  const selected = { ...issue, image: images[21]! };
  assert.equal(await read(selected), null);
  grant(selected, true);
  assert.equal(await read({ ...issue, image: images[7]! }), null);
  const result = await read(selected);
  assert.ok(result?.kind === "image");
  assert.equal(sha(Buffer.from(result.data, "base64")), selected.image.sha256);
  assert.equal(result.freshInspection, "not_performed");
  assert.equal(await read(selected), null);
  assert.deepEqual(decisions(), before);
  assert.deepEqual(sql.prepare("SELECT * FROM ui_evidence_review_receipts").all(), []);
});

test("distinguishes missing records, expired or unavailable bytes, corruption and unsupported media", async t => {
  const { sql, db, grant, read, images } = fixture(t);
  db.deleteArtifact("art-0-0");
  sql.prepare("UPDATE artifacts SET created_at=? WHERE id='art-0-1'").run(Date.now() - SESSION_ARTIFACT_RETENTION_MS);
  sql.exec(`UPDATE artifacts SET blob_key=NULL,data='AAAAAAAAAAAAAA==' WHERE id='art-0-2';
    UPDATE artifacts SET metadata='{"purpose":"video_review_frame"}' WHERE id='art-0-3';
    UPDATE artifacts SET session_id='other' WHERE id='art-0-4';
    UPDATE artifacts SET sha256=lower(hex(zeroblob(32))) WHERE id='art-0-5'`);
  const original = db.readArtifactBytes.bind(db);
  db.readArtifactBytes = id => {
    if (id === "art-0-6") throw new Error("unavailable file details");
    if (id === "art-0-7") return Buffer.alloc(10);
    return original(id);
  };
  grant(issue);
  const summary = await read(issue);
  assert.ok(summary?.kind === "summary");
  assert.deepEqual(summary.revisions[0]!.evidence.slice(0, 8).map(e => e.integrity),
    ["missing_record", "bytes_unavailable", "digest_mismatch", "missing_record", "missing_record", "digest_mismatch", "bytes_unavailable", "digest_mismatch"]);
  assert.equal(summary.revisions[0]!.priorApproval, true);
  for (const image of images.slice(0, 8)) {
    const request = { ...issue, image };
    grant(request);
    assert.equal(await read(request), null);
  }
});

test("legacy screenshots with no attachment purpose are unsupported, without opening or disclosing their bytes", async t => {
  const { sql, db, grant, read, images } = fixture(t);
  sql.exec(`UPDATE artifacts SET metadata=NULL WHERE id='art-0-0';
    UPDATE artifacts SET metadata='{}' WHERE id='art-0-1';
    UPDATE artifacts SET metadata='{"purpose":"prompt_image"}' WHERE id='art-0-2';
    UPDATE artifacts SET metadata=NULL, session_id='other' WHERE id='art-0-3'`);
  const original = db.readArtifactBytes.bind(db);
  const opened = new Set<string>();
  db.readArtifactBytes = id => { opened.add(id); return original(id); };
  grant(issue);
  const summary = await read(issue);
  assert.ok(summary?.kind === "summary");
  const revision = summary.revisions[0]!;
  assert.equal(revision.priorApproval, true);
  assert.deepEqual(revision.evidence.slice(0, 4).map(e => e.integrity),
    ["unsupported", "unsupported", "missing_record", "missing_record"]);
  for (const image of images.slice(0, 4)) {
    const request = { ...issue, image };
    grant(request);
    assert.equal(await read(request), null);
    assert.equal(opened.has(image.artifactId), false);
  }
});

test("rechecks recipient, source authority, revocation and runner support before disclosure", async t => {
  const { sql, db, grant, read, principal, images } = fixture(t);
  const selected = { ...issue, image: images[0]! };
  grant(issue);
  grant(selected);
  assert.equal(await read(selected, principal, false), null);
  assert.equal(await read(selected, { ...principal, credentialSessionId: "other" }), null);
  const pending = read(issue);
  sql.exec("UPDATE historical_evidence_grants SET revoked_at=1");
  grant(issue, true);
  assert.equal(await pending, null);
  assert.equal((await read(issue))?.kind, "summary", "a replacement grant cannot be consumed by a previous read");
  assert.equal(await read(issue), null);
  assert.equal(await read(selected), null);
  grant(selected);
  sql.exec("UPDATE sessions SET resolved_model='different' WHERE id='audit'");
  assert.equal(await read(selected), null);
  sql.exec("UPDATE sessions SET resolved_model=NULL WHERE id='audit'");
  assert.equal((await read(selected))?.kind, "image");
  sql.prepare("UPDATE runners SET protocol_version=?").run(RUNNER_CAPABILITY_MIN_PROTOCOL.historicalEvidence - 1);
  assert.equal(await read(selected), null);
  sql.prepare("UPDATE runners SET protocol_version=?").run(PROTOCOL_VERSION);
  sql.exec("UPDATE session_ownership SET owner_id='other-user' WHERE session_id='archived'");
  assert.equal(await read(selected), null);
  grant(issue);
  const hidden = await read(issue);
  assert.ok(hidden?.kind === "summary");
  assert.equal(hidden.linkage, "missing_record");
  assert.deepEqual(hidden.revisions, []);
  db.updateSessionStatus("audit", "completed", Date.now());
  assert.equal(await read(issue), null);
});

test("ambiguous references never silently assign evidence to a PR or a different issue", async t => {
  const { sql, grant, read } = fixture(t);
  grant(pr);
  sql.exec(`UPDATE campaign_work_items SET issue_number=100,
    stage_pull_requests='[{"repository":"example/project","number":5300}]'`);
  assert.equal(await read(pr), null);
  for (const request of [issue, pr]) {
    grant(request);
    const result = await read(request);
    assert.ok(result?.kind === "summary");
    assert.equal(result.linkage, "ambiguous");
    assert.deepEqual(result.revisions, []);
  }
  grant(source);
  assert.equal((await read(source))?.kind, "summary");
});

test("a live gate stays private and an otherwise verifiable denied revision is never an approval", async t => {
  const { sql, grant, read, images } = fixture(t, 2);
  grant(source);
  const pending = read(source);
  sql.exec(`UPDATE workflow_decisions SET status='pending',consumed_at=NULL,resolved_at=NULL WHERE occurrence_id='approval-1';
    UPDATE workflow_decisions SET status='denied',consumed_at=NULL WHERE occurrence_id='approval-0'`);
  assert.equal(await pending, null, "a changed plan is withheld");
  grant(source);
  const result = await read(source);
  assert.ok(result?.kind === "summary");
  assert.equal(result.revisions.length, 1);
  const revision = result.revisions[0]!;
  assert.equal(revision.decisionStatus, "denied");
  assert.equal(revision.priorApproval, false);
  assert.equal(revision.evidence[0]!.integrity, "verified");
  assert.equal(await read({ ...source, image: images.at(-1)! }), null);
  sql.exec("UPDATE historical_evidence_grants SET expires_at=1");
  assert.equal(await read(source), null);
});

const access = { requestId: "audit-1", purpose: "Check the archived review for this report." };

function permissionFixture(t: TestContext) {
  const f = fixture(t);
  const { db, disclosures, principal } = f;
  const human = db.operatingHumanPrincipal(db.localIdentityContext().userId, principal.organizationId)!;
  const ask = (request: HistoricalEvidenceRequest = issue, requestId = access.requestId, purpose = access.purpose) =>
    requestHistoricalAccess(db, disclosures, principal, request, { requestId, purpose });
  const inbox = () => historicalAccessInbox(db, human);
  const preview = (id = inbox()[0]!.id) => historicalAccessPreview(db, disclosures, human, id)!;
  const choose = (choice: string, entry = preview()) =>
    decideHistoricalAccess(db, disclosures, human, entry.id, { decisionDigest: entry.decisionDigest, choice });
  const resume = (request: HistoricalEvidenceRequest = issue, requestId = access.requestId) => {
    const permission = ask(request, requestId);
    return permission?.resume ? readHistoricalEvidence(db, disclosures, principal, request, () => true, permission.resume) : null;
  };
  return { ...f, human, ask, inbox, preview, choose, resume };
}

test("owner only: exact pending read is idempotent and races deliver just once", async t => {
  const { ask, preview, choose, read, resume, inbox, db, human, disclosures } = permissionFixture(t);
  assert.deepEqual(ask(), { pending: true });
  assert.deepEqual(ask(), { pending: true });
  assert.equal(ask(pr), null);
  assert.equal(ask(issue, access.requestId, "different"), null);
  assert.equal(ask(issue, "duplicate"), null);
  assert.equal(inbox().length, 1);
  const entry = preview();
  assert.equal(entry.scope?.records[0]?.sourceSessionId, "archived");
  assert.equal(entry.scope?.model, "vision");
  assert.equal(entry.purpose, access.purpose);
  for (const other of [{ ...human, userId: "other" }, { ...human, role: "viewer" as const }]) {
    assert.deepEqual(historicalAccessInbox(db, other), []);
    assert.equal(historicalAccessPreview(db, disclosures, other, entry.id), null);
    assert.equal(decideHistoricalAccess(db, disclosures, other, entry.id, { choice: "once", decisionDigest: entry.decisionDigest }), false);
  }
  assert.equal(choose("once", { ...entry, decisionDigest: "wrong" }), false);
  assert.equal(choose("once", entry), true);
  assert.equal(choose("session", entry), false);
  assert.equal(await read(issue), null, "a silent read cannot steal the pending read");
  assert.equal(await resume(pr), null);
  const results = await Promise.all([resume(), resume()]);
  assert.equal(results.filter(r => r?.kind === "summary").length, 1);
  assert.equal(await resume(), null, "lost response cannot be replayed");
  assert.deepEqual(inbox(), []);
});

test("denial survives a changed id and purpose, Never Allow vetoes every live grant and request", async t => {
  const { ask, choose, inbox, images, read, sql } = permissionFixture(t);
  ask();
  assert.ok(choose("deny"));
  assert.equal(ask(), null);
  assert.equal(ask(issue, "retry", "new reason"), null);
  assert.deepEqual(inbox(), []);
  ask(pr, "report");
  assert.ok(choose("session"));
  assert.equal((await read(pr))?.kind, "summary");
  assert.equal(await read({ ...pr, image: images[0]! }), null);
  ask(source, "inspect");
  const reading = read(pr);
  assert.ok(choose("never"));
  assert.equal(await reading, null);
  assert.equal(await read(pr), null);
  assert.deepEqual(inbox(), []);
  const before = sql.prepare("SELECT COUNT(*) AS n FROM historical_evidence_requests").get();
  assert.equal(ask({ ...pr, image: images[0]! }, "image"), null);
  assert.deepEqual(sql.prepare("SELECT COUNT(*) AS n FROM historical_evidence_requests").get(), before);
});

test("unavailable targets look alike to callers and never become approvable by changing evidence", t => {
  const { ask, preview, choose, sql, inbox, images } = permissionFixture(t);
  sql.exec("UPDATE session_ownership SET owner_id='other-user' WHERE session_id='archived'");
  assert.deepEqual(ask(source), { pending: true });
  const hidden = preview();
  assert.equal(hidden.scope, null);
  assert.deepEqual(ask({ target: { kind: "session", sessionId: "missing" } }, "unknown"), { pending: true });
  assert.deepEqual(ask({ ...issue, image: images[0]! }, "private-image"), { pending: true });
  assert.equal(inbox().length, 3);
  sql.exec("UPDATE session_ownership SET owner_id='usr_local_owner' WHERE session_id='archived'");
  assert.equal(choose("once", hidden), false);
  assert.equal(preview(hidden.id).scope, null);
});

test("stale previews, expiry, changed recipient, downgrade and restart cannot revive authority", async t => {
  const { ask, preview, choose, sql, db, resume, read, inbox } = permissionFixture(t);
  sql.prepare("UPDATE runners SET protocol_version=?").run(RUNNER_CAPABILITY_MIN_PROTOCOL.historicalEvidenceAccess - 1);
  assert.equal(ask(), null);
  sql.prepare("UPDATE runners SET protocol_version=?").run(PROTOCOL_VERSION);
  ask();
  const stale = preview();
  sql.exec("UPDATE workflow_decisions SET status='denied'");
  assert.equal(choose("once", stale), false);
  assert.equal(preview().scope, null);
  assert.ok(choose("deny"));
  ask(pr, "expired");
  const expired = preview();
  sql.exec("UPDATE historical_evidence_requests SET expires_at=1");
  assert.equal(choose("session", expired), false);
  assert.equal(ask(pr, "expired"), null);
  ask(pr, "new");
  assert.ok(choose("session"));
  assert.equal((await resume(pr, "new"))?.kind, "summary");
  sql.prepare("UPDATE runners SET protocol_version=?").run(RUNNER_CAPABILITY_MIN_PROTOCOL.historicalEvidenceAccess - 1);
  assert.equal(await read(pr), null);
  sql.prepare("UPDATE runners SET protocol_version=?").run(PROTOCOL_VERSION);
  sql.exec("UPDATE sessions SET provider_account_id='changed' WHERE id='audit'; UPDATE sessions SET provider_account_id=NULL WHERE id='audit'");
  assert.equal(await read(pr), null);
  ask(pr, "last");
  assert.ok(choose("session"));
  ask(source, "pending");
  db.updateSessionStatus("audit", "stopped", Date.now(), { cause: "requested" });
  db.updateSessionStatus("audit", "running", Date.now() + 10);
  assert.deepEqual(inbox(), []);
  assert.equal(await read(pr), null);
  assert.equal(ask(source, "pending"), null);
});

test("a campaign member can request a selected image, with no implicit sibling access", async t => {
  const { db, sql, images, read, ask, preview, choose, resume, principal } = permissionFixture(t);
  db.createSession({ id: "root", runnerId: "runner", workspaceId: null, title: "Root", driver: "codex-app-server",
    agentId: "native", scope: db.sessionScope("audit")!, useWorktree: false, config: { model: "vision" }, now: 1,
    role: "orchestrator", orchestratorPolicy: resolveOrchestratorCampaignPolicy(DEFAULT_ORCHESTRATOR_DEFAULTS, "system_default") });
  db.updateSessionStatus("root", "running", 2);
  sql.exec("UPDATE sessions SET parent_session_id='root' WHERE id IN ('audit','other')");
  const image = { ...issue, image: images[3]! };
  ask(image);
  const entry = preview();
  assert.equal(entry.scope?.campaignId, "root");
  assert.equal(entry.scope?.records[0]?.evidence.length, 1);
  assert.ok(choose("session"));
  assert.equal((await resume(image))?.kind, "image");
  assert.equal((await read(image))?.kind, "image");
  assert.equal(await read(image, { ...principal, actorId: "other", credentialSessionId: "other" }), null);
  assert.equal(await read({ ...issue, image: images[2]! }), null);
  assert.equal(await read(issue), null);
  assert.ok(choose("revoke"));
  assert.equal(await read(image), null);
  assert.equal(await resume(image), null);
});
