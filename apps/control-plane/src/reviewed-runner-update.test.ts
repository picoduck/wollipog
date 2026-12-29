import assert from "node:assert/strict";
import test from "node:test";
import Fastify from "fastify";
import { PERSONAL_ORGANIZATION_ID } from "@wollipog/protocol";
import type { ControlPlaneDb } from "./db.js";
import type { HumanPrincipal } from "./identity.js";
import { registerReviewedRunnerUpdate } from "./reviewed-runner-update.js";

test("SSH review cannot install, and install revalidates the exact artifact, permission and hidden work after lookup", async t => {
  const app = Fastify();
  t.after(() => app.close());
  let hiddenStatus = "stopped";
  let canManage = true;
  let principal = { userId: "owner", organizationId: PERSONAL_ORGANIZATION_ID, role: "owner" } as HumanPrincipal;
  let duringLookup = () => {};
  let starts = 0;
  const runnerId = "runner";
  const box = { runnerId, status: "online", deployedVersion: "d".repeat(16) };
  const candidate = { status: "ready" as const, source: "staged" as const, sha256: "e".repeat(64),
    expectedVersion: "e".repeat(16), triple: "x86_64-unknown-linux-gnu", boxId: "box", startEpoch: 1 };
  const pendingInstallations = new Set<string>();
  registerReviewedRunnerUpdate(app, {
    pendingInstallations,
    db: {
      canManageRunner: () => canManage,
      getBox: () => box,
      boxHasPendingLegacyDataAdoption: () => false,
      getRunner: () => ({ status: "online", version: "1.0", protocolVersion: 150 }),
      listSessions: ({ includeArchived }: { includeArchived: boolean }) =>
        includeArchived ? [{ runnerId, status: hiddenStatus, title: "hidden" }] : [],
    } as unknown as ControlPlaneDb,
    requestHuman: () => principal,
    orchestrator: {
      prepareRunnerUpdate: async () => { duringLookup(); return candidate; },
      startPreparedRunnerUpdate: async reviewed => {
        assert.ok(pendingInstallations.has(runnerId));
        assert.deepEqual(reviewed, candidate);
        starts++;
        return "started";
      },
    },
  });
  const send = (action: string, target?: object) => app.inject({ method: "POST", url: "/api/boxes/box/reviewed-update",
    payload: { action, runnerId, from: "d".repeat(16), version: "1.0", force: true, target } });
  const review = await send("review");
  assert.equal(review.statusCode, 200);
  const { target } = review.json();
  assert.equal(target.sha256, candidate.sha256);
  assert.equal((await send("install")).statusCode, 409);
  for (const change of [{ sha256: candidate.expectedVersion + "f".repeat(48) }, { source: "release-cache" },
    { triple: "other" }, { releaseTag: "other" }]) {
    assert.equal((await send("install", { ...target, ...change })).statusCode, 409);
  }
  duringLookup = () => { canManage = false; };
  assert.equal((await send("install", target)).statusCode, 403);
  canManage = true;
  duringLookup = () => { principal = { ...principal, userId: "someone-else" }; };
  assert.equal((await send("install", target)).statusCode, 403);
  for (const status of ["idle", "running"]) {
    duringLookup = () => { hiddenStatus = status; };
    const conflict = await send("install", target);
    assert.equal(conflict.statusCode, 409);
    assert.doesNotMatch(conflict.body, /hidden/);
    assert.equal((await send("review")).statusCode, 409);
    hiddenStatus = "stopped";
  }
  duringLookup = () => { pendingInstallations.add(runnerId); };
  assert.equal((await send("install", target)).statusCode, 409);
  pendingInstallations.clear();
  duringLookup = () => { box.deployedVersion = "a".repeat(16); };
  assert.equal((await send("install", target)).statusCode, 409);
  assert.equal(starts, 0);
  box.deployedVersion = "d".repeat(16);
  duringLookup = () => {};
  assert.equal((await send("install", target)).json().status, "started");
  assert.equal(starts, 1);
  assert.equal(pendingInstallations.size, 0);
});
