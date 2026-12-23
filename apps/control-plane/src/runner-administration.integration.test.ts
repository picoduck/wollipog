import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_ORCHESTRATOR_DEFAULTS,
  HUMAN_ONLY_PARENT_CONTROL_POLICY,
  WOLLIPOG_AGENT_ACTOR_SESSION_HEADER,
  type WorkflowDecisionView,
} from "@wollipog/protocol";
import { startControlPlaneProcess, stopControlPlaneProcess } from "@wollipog/test-support/control-plane-process";
import { transportRunnerEnvironment } from "../../runner/src/fixtures/transport-runner-environment.js";
import { hashToken } from "./auth.js";
import { ControlPlaneDb } from "./db.js";
import { resolveOrchestratorCampaignPolicy } from "./orchestrator-settings.js";

const cwd = fileURLToPath(new URL("../../..", import.meta.url));
const runnerId = "inspection-runner";
const repository = "team/repo";
const runnerToken = "wollipogr_" + "a".repeat(43);

function publicKey(fill: number) {
  return Buffer.concat([Buffer.from("0000000b7373682d6564323535313900000020", "hex"), Buffer.alloc(32, fill)]).toString("base64");
}

// Real HTTP, WebSocket, command dispatch and reply routing. All identities, sessions and
// approval actions are synthetic. The runner preload substitutes only the SSH subprocess.
for (const seedBeforeRegistration of [false, true]) test(
  "owner revocation during a delegated inspection survives the real runner reply (#5374)" +
    (seedBeforeRegistration ? " — sessions present during registration" : " — sessions created after registration"),
  { skip: process.platform !== "linux", timeout: 60_000 }, async t => {
    const dir = mkdtempSync("/tmp/wollipog-inspection-");
    const database = join(dir, "control-plane.db");
    const socket = join(dir, "agent");
    const agent = createServer(connection => connection.destroy());
    let runner: ChildProcess | undefined;
    let control: Awaited<ReturnType<typeof startControlPlaneProcess>> | undefined;
    let live: ControlPlaneDb | undefined;
    t.after(async () => {
      if (runner) await stopControlPlaneProcess(runner);
      await control?.stop();
      live?.close();
      agent.close();
      rmSync(dir, { recursive: true, force: true });
    });
    const seed = ControlPlaneDb.open(database);
    const { organizationId, userId: ownerId } = seed.localIdentityContext();
    const now = Date.now();
    try {
      seed.createDevice({ id: "fixture", name: "Fixture", tokenHash: hashToken("device"), userId: ownerId, organizationId, now });
      seed.issueRunnerCredential({ credentialId: "rcred_inspection", runnerId, organizationId, ownerKind: "organization",
        ownerId: organizationId, label: "Fixture", tokenHash: hashToken(runnerToken), createdByUserId: ownerId, now,
        expiresAt: now + 300_000 });
    } finally { seed.close(); }

    const identityKey = publicKey(1);
    const target = { runnerId, host: "127.0.0.1", account: "worker", port: 1, hostKey: publicKey(2), identityKey,
      service: "monitor", access: "inspect" };
    control = await startControlPlaneProcess({ cwd, env: {
      ...transportRunnerEnvironment(join(dir, "cp")), CONTROL_PLANE_DB: database,
      WOLLIPOG_OWNER_OPERATIONS: JSON.stringify([{ kind: "runner_ssh", ownerId, repository, target }]),
    } });
    const cp = control;
    live = ControlPlaneDb.attach(database);
    const db = live;
    agent.listen(socket);
    await once(agent, "listening");
    const launches = join(dir, "launches");
    const release = join(dir, "release");
    const config = join(dir, "runner.json");
    const workspace = join(dir, "workspace");
    mkdirSync(workspace);
    writeFileSync(config, JSON.stringify({ runnerId, token: runnerToken, controlPlaneUrl: cp.wsOrigin + "/runner",
      workspaces: [{ id: "repo", name: "Repo", path: workspace }], agents: [] }));
    function startRunner() {
      runner = spawn(process.execPath, ["--import", "tsx", "--import", "./apps/runner/src/fixtures/inspection-ssh.mjs",
        "apps/runner/src/cli.ts", "--config", config], {
        cwd, stdio: "ignore", env: {
          ...transportRunnerEnvironment(join(dir, "runner")), INSPECTION_LAUNCHES: launches, INSPECTION_RELEASE: release,
          WOLLIPOG_ADMINISTRATION: JSON.stringify({ ownerId, repository, identityKey, socket }),
        },
      });
    }

    async function until(ready: () => boolean, description: string) {
      const deadline = Date.now() + 12_000;
      while (!ready()) {
        assert.equal(runner?.exitCode, null, "runner exited during " + description);
        assert.ok(Date.now() < deadline, "timed out during " + description);
        await delay(25);
      }
    }
    async function registerRunner() {
      startRunner();
      // "online" is persisted before the empty runner inventory stops absent sessions.
      // Wait for the end of registration, including preference replay and recovery, before
      // establishing synthetic running state (#5433).
      await until(() => cp.logs().includes("runner online: " + runnerId), "registration completion");
      assert.equal(db.getRunner(runnerId)?.status, "online");
    }
    if (!seedBeforeRegistration) await registerRunner();
    const policy = resolveOrchestratorCampaignPolicy(DEFAULT_ORCHESTRATOR_DEFAULTS, "system_default");
    policy.issueScope = { repository, issueNumbers: [1], revision: 1, authorizedByUserId: ownerId, authorizedAt: now };
    policy.issueNumbers = [1];
    for (const id of ["root", "child", "sibling"]) {
      db.createSession({ id, runnerId, workspaceId: "repo", agentId: null, title: id, useWorktree: false,
        driver: "claude-code", config: {}, now, scope: { organizationId, owner: { kind: "user", userId: ownerId } },
        ...(id === "root" ? { role: "orchestrator", orchestratorPolicy: policy,
          parentControlPolicy: { decisions: { ...HUMAN_ONLY_PARENT_CONTROL_POLICY } } } : { parentSessionId: "root" }) });
      db.updateSessionStatus(id, "running", now);
      assert.ok(db.setAgentControlCredential(id, runnerId, hashToken("token-" + id), now));
    }

    async function post(id: string, route: string, body: object, human = false, expected = 200) {
      const response = await fetch(cp.origin + "/api/sessions/" + id + "/" + route, {
        method: "POST", signal: AbortSignal.timeout(20_000), body: JSON.stringify(body),
        headers: { "content-type": "application/json", ...(human ? { authorization: "Bearer device" } :
          { authorization: "Bearer token-" + id, [WOLLIPOG_AGENT_ACTOR_SESSION_HEADER]: id }) },
      });
      const text = await response.text();
      assert.equal(response.status, expected, route + ": " + text.slice(0, 300));
      return JSON.parse(text);
    }
    const controlProposal = { expectedRevision: 1, proposal: {
      mode: "full_control", objective: "Verify #1", operations: ["implementation_question"], delegatablePolicyIds: [],
    } };
    if (seedBeforeRegistration) {
      // Force the formerly intermittent ordering: these sessions are absent from the real
      // runner's inventory. Reconciliation must stop them and control must refuse the root.
      await registerRunner();
      for (const id of ["root", "child", "sibling"]) assert.equal(db.getSession(id)?.status, "stopped");
      const refused = await post("root", "orchestrator-campaign/control", controlProposal, true, 409);
      assert.equal(refused.error, "only a live root campaign can change control");
      // No provider runs in this fixture. Establish synthetic running state only after
      // registration has settled, as in the normal post-registration setup above.
      for (const id of ["root", "child", "sibling"]) db.updateSessionStatus(id, "running", Date.now());
    }
    await post("root", "orchestrator-campaign/control", controlProposal, true);
    const decision: WorkflowDecisionView = await post("root", "owner-decisions",
      { slot: 1, nonce: 1, plan: { mode: "inspect", uses: 2 }, delegate: "child" }, false, 201);
    assert.equal(decision.status, "pending");
    const route = "workflow-decisions/" + decision.occurrenceId;
    const execute = (id: string, expected = 200, resourceDigest = decision.resourceDigest) =>
      post(id, route + "/execute", { resourceDigest }, false, expected);
    await execute("child", 409);
    // Seed the decision without scheduling a provider turn. No provider runs in this fixture.
    assert.ok(db.resolveWorkflowDecision(decision.occurrenceId, "human", "approved", Date.now(), "confirm"));
    await execute("sibling", 404);
    await execute("child", 409, "0".repeat(64));
    assert.equal(existsSync(launches), false);
    assert.equal(db.activeAdministration("root")[0]?.occurrenceId, decision.occurrenceId);

    // Hold the response until revocation commits. One use would otherwise remain.
    async function revokeDuringInspection() {
      await until(() => existsSync(launches), "SSH fixture");
      try {
        const revoked = await post("root", route + "/revoke-administration", {}, true);
        assert.equal(revoked.status, "revoked");
        assert.equal(revoked.ownerOperationResult.outcome, "uncertain");
      } finally {
        writeFileSync(release, "");
      }
    }
    const [completed] = await Promise.all([execute("child"), revokeDuringInspection()]);
    assert.equal(completed.status, "revoked");
    assert.equal(completed.ownerOperationResult?.outcome, "succeeded");
    assert.deepEqual(completed.ownerOperationResult?.report, { exitStatus: 0, stdout: ["os=ubuntu"], stderr: [] });
    assert.equal(completed.ownerOperationResult?.inspections?.length, 1);
    assert.deepEqual(db.activeAdministration("root"), []);
    await execute("root", 409);
    await execute("child", 409);
    assert.equal(db.workflowDecisionByOccurrence(decision.occurrenceId)?.status, "revoked");
    const commands = readFileSync(launches, "utf8").trim().split("\n");
    assert.equal(commands.length, 1);
    assert.match(JSON.parse(commands[0]!), /systemctl is-active monitor\.service/);
  });
