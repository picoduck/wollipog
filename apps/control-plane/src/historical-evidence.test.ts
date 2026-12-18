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
  PROTOCOL_VERSION, RUNNER_CAPABILITY_MIN_PROTOCOL, type AgentDefinition, type HistoricalEvidenceRequest,
  type WorkflowDecisionResourceSnapshot,
} from "@wollipog/protocol";
import { ControlPlaneDb } from "./db.js";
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
  return { db, sql, grant, read, principal, images };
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
