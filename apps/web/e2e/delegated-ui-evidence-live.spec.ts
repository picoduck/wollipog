import { sanitizeStartupOutput, waitForLiveStackHealth } from "../src/e2e/live-stack-health.js";
import { expect, test } from "@playwright/test";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { startControlPlaneProcess, type StartedControlPlaneProcess } from "@wollipog/test-support/control-plane-process";
import { PROTOCOL_VERSION, RUNNER_CAPABILITY_MIN_PROTOCOL, type WorkflowDecisionView } from "@wollipog/protocol";
import { ControlPlaneDb } from "../../control-plane/src/db.js";
import { viewPath } from "../src/navigation.js";
import {
  defaultLocalDeviceTokenPath, loadOrCreateLocalDeviceToken,
} from "../../control-plane/src/local-device-credential.js";
import { seedDelegatedUiEvidence } from "./fixtures/delegated-ui-evidence-seed.js";

const REPO_ROOT = resolve(fileURLToPath(new URL("../../..", import.meta.url)));

test("a browser sees delegated image review complete through live scoped routes and receipts", async ({ page }) => {
  test.setTimeout(120_000);
  let temp: string | null = null;
  let output = "";
  const startupSecrets: string[] = [];
  const evidenceBase64 = readFileSync(fileURLToPath(new URL("../public/icons/icon-192.png", import.meta.url)))
    .toString("base64");
  const evidenceMarker = evidenceBase64.slice(1_000, 1_200);
  let logTail = "";
  let mediaLogged = false;
  let controlPlane: StartedControlPlaneProcess | null = null;
  try {
    temp = mkdtempSync(join(tmpdir(), "wollipog-delegated-ui-evidence-"));
    const databasePath = join(temp, "control-plane.db");
    const workspacePath = join(temp, "workspace");
    const webDist = join(temp, "web-dist");
    mkdirSync(workspacePath);
    const ownerToken = loadOrCreateLocalDeviceToken(defaultLocalDeviceTokenPath(databasePath));
    const seeded = seedDelegatedUiEvidence(databasePath, workspacePath);
    startupSecrets.push(ownerToken, seeded.parentToken);
    // Serve the exact source build in the browser, not a bundle left by another test run.
    const built = spawnSync("pnpm", ["--dir", "apps/web", "exec", "vite", "build", "--outDir", webDist], {
      cwd: REPO_ROOT, encoding: "utf8", timeout: 60_000, shell: process.platform === "win32",
    });
    if (built.status !== 0 || !existsSync(join(webDist, "index.html"))) {
      throw new Error(`web build failed: ${built.error?.message ?? ""} ${(built.stderr ?? "").slice(-2000)} ${(built.stdout ?? "").slice(-2000)}`);
    }
    const env = { ...process.env };
    for (const key of Object.keys(env)) if (/^(RUNNER_|CONTROL_PLANE_|WOLLIPOG_)/u.test(key)) delete env[key];
    const captureLog = (chunk: unknown) => {
      const text = String(chunk);
      const scanned = logTail + text;
      if (scanned.includes(evidenceMarker)) mediaLogged = true;
      logTail = scanned.slice(1 - evidenceMarker.length);
      output = (output + text).slice(-8_192);
    };
    try {
      controlPlane = await startControlPlaneProcess({
        cwd: REPO_ROOT,
        env: { ...env, CONTROL_PLANE_DB: databasePath, CONTROL_PLANE_USAGE_PRICING_URL: "off",
          WOLLIPOG_WEB_DIST: webDist },
        logLimit: 8_192,
        verifyHealth: false,
        onStdout: captureLog,
        onStderr: captureLog,
      });
    } catch (error) {
      throw new Error(sanitizeStartupOutput(error instanceof Error ? error.message : String(error), startupSecrets, REPO_ROOT));
    }
    const base = controlPlane.origin;
    await waitForLiveStackHealth(base, controlPlane.child, () => ({ controlPlane: output, runner: "" }), {
      phase: "initial startup", secrets: startupSecrets, repoRoot: REPO_ROOT,
    });
    // Startup marks sessions with no connected runner stopped. Restore their fixture status after
    // recovery, so an exact live agent credential can exercise the real authorization routes.
    const childToken = "delegated-ui-evidence-child-token";
    startupSecrets.push(childToken);
    const clip = readFileSync(new URL("../../control-plane/test-fixtures/video-preparation-paced.webm", import.meta.url));
    const video = { evidenceId: "clip", artifactId: "video-source", mediaType: "video/webm",
      sha256: createHash("sha256").update(clip).digest("hex") };
    const db = ControlPlaneDb.attach(databasePath);
    try {
      db.updateSessionStatus(seeded.parentId, "running", Date.now());
      db.updateSessionStatus(seeded.childId, "running", Date.now());
      expect(db.setAgentControlCredential(seeded.childId, seeded.runner.runnerId,
        createHash("sha256").update(childToken).digest("hex"), Date.now())).toBe(true);
      db.createArtifactBytes({ artifactId: video.artifactId, sessionId: seeded.childId, kind: "video", name: "clip.webm",
        mimeType: video.mediaType, encoding: "base64", sha256: video.sha256, sizeBytes: clip.length,
        createdBy: { kind: "agent", id: seeded.childId }, metadata: { purpose: "session_attachment" }, createdAt: Date.now() }, clip);
    } finally { db.close(); }

    await page.goto(`${base}/#pair=${ownerToken}`);
    await expect(page.getByText("Evidence Child", { exact: true }).first()).toBeVisible({ timeout: 30_000 });
    // The parent's Requests panel lists the child's decision under what the Orchestrator is
    // handling (#2206); the bar counts only what waits for the person.
    await page.goto(`${base}${viewPath({ name: "session", id: seeded.parentId })}`);
    const toggle = page.getByRole("button", { name: "Side Panel" }).first();
    await expect(toggle).toBeVisible({ timeout: 30_000 });
    if (await toggle.getAttribute("aria-pressed") !== "true") await toggle.click();
    await page.locator('.session-tools [data-tool="requests"]').click();
    const handling = page.locator(".request-panel-group", { hasText: "Orchestrator Is Handling" });
    await expect(handling.locator(".request-panel-row")).toHaveCount(1, { timeout: 30_000 });
    await expect(handling.locator(".request-panel-row")).toContainText("Evidence Child");
    const route = `${base}/api/sessions/${seeded.parentId}/descendant-requests`;
    const agentHeaders = { authorization: `Bearer ${seeded.parentToken}`,
      "x-wollipog-agent-session": seeded.parentId, "content-type": "application/json" };
    const resolveDecision = () => fetch(`${route}/resolve`, {
      method: "POST", headers: agentHeaders,
      body: JSON.stringify({ sessionId: seeded.childId, occurrenceId: seeded.occurrenceId,
        resolution: { action: "resolve_workflow_decision", outcome: "approve", evidenceReviewed: ["capture"] } }),
    });
    expect((await resolveDecision()).status, "identifiers alone cannot authorize approval").toBe(409);
    const crossSession = await fetch(`${route}/review-ui-evidence`, {
      method: "POST", headers: agentHeaders,
      body: JSON.stringify({ sessionId: seeded.parentId, occurrenceId: seeded.occurrenceId, evidenceId: "capture" }),
    });
    expect(crossSession.status, "the receipt route binds the child and occurrence").toBe(404);
    const reviewItem = (occurrenceId: string, evidenceId: string) => fetch(`${route}/review-ui-evidence`, {
      method: "POST", headers: agentHeaders, body: JSON.stringify({ sessionId: seeded.childId, occurrenceId, evidenceId }),
    });
    const review = await reviewItem(seeded.occurrenceId, seeded.evidence.evidenceId);
    expect(review.status).toBe(200);
    const delivered = await review.json() as { data: string; receipt: { receiptId: string; sha256: string } };
    expect(createHash("sha256").update(Buffer.from(delivered.data, "base64")).digest("hex"))
      .toBe(seeded.evidence.sha256);
    expect(delivered.receipt.sha256).toBe(seeded.evidence.sha256);
    expect((await resolveDecision()).status, "unacknowledged delivery cannot authorize approval").toBe(409);
    const acknowledge = (sha256: string, receiptId = delivered.receipt.receiptId) => fetch(`${route}/review-ui-evidence/acknowledge`, {
      method: "POST", headers: agentHeaders,
      body: JSON.stringify({ receiptId, sha256 }),
    });
    expect((await acknowledge("0".repeat(64))).status).toBe(409);
    expect((await acknowledge(seeded.evidence.sha256)).status).toBe(200);
    expect((await resolveDecision()).status).toBe(200);
    // The panel's poll drops the resolved decision and says so.
    await expect(page.locator(".request-panel .state-title")).toHaveText("Nothing Waiting", { timeout: 30_000 });
    const staleReview = await reviewItem(seeded.occurrenceId, seeded.evidence.evidenceId);
    expect(staleReview.status).toBe(409);
    expect((await acknowledge(seeded.evidence.sha256)).status, "spent receipts cannot be acknowledged again").toBe(409);
    expect((await resolveDecision()).status, "resolved decisions cannot be approved again").toBe(409);

    const decisionResponse = await fetch(
      `${base}/api/sessions/${seeded.childId}/workflow-decisions/${seeded.occurrenceId}`,
      { headers: { authorization: `Bearer ${ownerToken}` } },
    );
    expect(decisionResponse.status).toBe(200);
    expect((await decisionResponse.json()).status).toBe("approved");
    const audit = await fetch(`${base}/api/sessions/${seeded.childId}/governance-audit`,
      { headers: { authorization: `Bearer ${ownerToken}` } });
    expect(audit.status).toBe(200);
    const auditText = await audit.text();
    expect(auditText).toContain(seeded.evidence.sha256);
    expect(auditText).toContain(delivered.receipt.receiptId);
    expect(auditText).not.toContain(delivered.data);
    expect(auditText).not.toContain(seeded.parentToken);

    // Continue through the child HTTP interface. An unrelated fallback must leave this
    // campaign able to consume the approval and handle the next delegated request.
    const decisions = `${base}/api/sessions/${seeded.childId}/workflow-decisions`;
    const childHeaders = { authorization: `Bearer ${childToken}`,
      "x-wollipog-agent-session": seeded.childId, "content-type": "application/json" };
    const requestEvidence = async (requestId: string, item = seeded.evidence) => {
      const response = await fetch(decisions, { method: "POST", headers: childHeaders,
        body: JSON.stringify({ requestId, resourceKey: requestId,
          resourceSnapshot: { category: "ui_evidence_approval", evidence: [item] } }) });
      expect(response.status, requestId).toBe(201);
      return await response.json() as WorkflowDecisionView;
    };
    const fallback = await requestEvidence("unsupported-video", video);
    expect(fallback.authority).toBe("human");
    expect(fallback.humanFallback?.code).toBe("media_video_unsupported");
    expect((await reviewItem(fallback.occurrenceId, video.evidenceId)).status).toBe(403);
    const consume = await fetch(`${decisions}/${seeded.occurrenceId}/consume`, { method: "POST", headers: childHeaders,
      body: JSON.stringify({ resourceSnapshot: { category: "ui_evidence_approval", evidence: [seeded.evidence] } }) });
    expect(consume.status).toBe(200);
    const rejected = await requestEvidence("rejection");
    const reviewImage = async (decision: WorkflowDecisionView) => {
      const response = await reviewItem(decision.occurrenceId, seeded.evidence.evidenceId);
      expect(response.status).toBe(200);
      const { receipt } = await response.json() as { receipt: { receiptId: string; sha256: string } };
      expect(receipt.sha256).toBe(seeded.evidence.sha256);
      return receipt;
    };
    const reviewed = await reviewImage(rejected);
    expect((await acknowledge(reviewed.sha256, reviewed.receiptId)).status).toBe(200);
    const deny = await fetch(`${route}/resolve`, { method: "POST", headers: agentHeaders,
      body: JSON.stringify({ sessionId: seeded.childId, occurrenceId: rejected.occurrenceId,
        resolution: { action: "resolve_workflow_decision", outcome: "deny", rationale: "Please show the full interaction." } }) });
    expect(deny.status).toBe(200);
    const readDecision = async (occurrenceId: string) => {
      const response = await fetch(`${decisions}/${occurrenceId}`, { headers: childHeaders });
      expect(response.status).toBe(200);
      return await response.json() as WorkflowDecisionView;
    };
    expect((await readDecision(seeded.occurrenceId)).status).toBe("consumed");
    expect((await readDecision(rejected.occurrenceId)).status).toBe("denied");

    // The control plane stays current while the synthetic runner loses its image attestation.
    const register = (version: number) => {
      const fixture = ControlPlaneDb.attach(databasePath);
      try { fixture.registerRunner(seeded.runner, Date.now(), version); } finally { fixture.close(); }
    };
    register(RUNNER_CAPABILITY_MIN_PROTOCOL.orchestratorImageToolResults - 1);
    const legacy = await requestEvidence("mixed-peer");
    expect(legacy.authority).toBe("human");
    expect(legacy.humanFallback?.code).toBe("runner_unsupported");
    register(PROTOCOL_VERSION);
    expect((await readDecision(legacy.occurrenceId)).authority).toBe("human");

    const pending = await requestEvidence("revoke");
    const receipt = await reviewImage(pending);
    const revoke = await fetch(`${base}/api/sessions/${seeded.parentId}/parent-control-policy`, {
      method: "POST", headers: { authorization: `Bearer ${ownerToken}`, "content-type": "application/json" },
      body: JSON.stringify({ expectedRevision: pending.policyRevision, decisions: { ...seeded.decisions, ui_evidence_approval: "human" } }),
    });
    expect(revoke.status).toBe(200);
    expect((await readDecision(pending.occurrenceId)).status).toBe("revoked");
    expect((await acknowledge(receipt.sha256, receipt.receiptId)).status).toBe(409);
    expect(mediaLogged, "control-plane logs must not contain the delivered image").toBe(false);
  } catch (error) {
    const safeOutput = sanitizeStartupOutput(output, startupSecrets, REPO_ROOT).slice(-8_192).replace(/[A-Za-z0-9+/]{120,}={0,2}/gu, "[redacted media]");
    throw new Error(`${error instanceof Error ? error.stack : String(error)}\n${safeOutput}`);
  } finally {
    if (controlPlane) await controlPlane.stop(5_000);
    if (temp) rmSync(temp, { recursive: true, force: true });
  }
});
