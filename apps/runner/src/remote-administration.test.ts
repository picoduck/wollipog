import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:net";
import test from "node:test";
import type { AdministrationRequest } from "@wollipog/protocol";
import { runAdministration } from "./remote-administration.js";

test("only an exact runner grant with a real socket reaches SSH launch", { skip: process.platform !== "linux" }, async t => {
  const dir = mkdtempSync("/tmp/administration-test-");
  const socket = dir + "/agent";
  const server = createServer();
  t.after(() => {
    server.close();
    rmSync(dir, { recursive: true, force: true });
  });
  server.listen(socket);
  await once(server, "listening");
  const key = (fill: number) => Buffer.concat([Buffer.from("0000000b7373682d6564323535313900000020", "hex"),
    Buffer.alloc(32, fill)]).toString("base64");
  const grant = { ownerId: "owner", repository: "team/repo", identityKey: key(1), socket };
  const message: AdministrationRequest = {
    type: "owner_administration", requestId: "request", sessionId: "root", ownerId: grant.ownerId,
    repository: grant.repository, expiresAt: Date.now() + 60_000, plan: { mode: "inspect", uses: 1 },
    target: { host: "target", account: "worker", port: 22, hostKey: key(2), identityKey: key(1),
      runnerId: "r", service: "monitor", access: "inspect" },
  };
  const launch = t.mock.method(childProcess, "spawn", () => { throw new Error("simulated launch failure"); });
  const refused = { type: "owner_administration_result", requestId: "request", sessionId: "root", notStarted: true };
  for (const change of [{ ownerId: "other" }, { repository: "other/project" }, { identityKey: key(3) },
    { socket: dir }, { socket: dir + "/missing" }]) {
    assert.deepEqual(await runAdministration(message, "r", JSON.stringify({ ...grant, ...change })), refused);
  }
  assert.deepEqual(await runAdministration(message, "r", undefined), refused);
  assert.deepEqual(await runAdministration(message, "other", JSON.stringify(grant)), refused);
  assert.deepEqual(await runAdministration({ ...message, expiresAt: Date.now() }, "r", JSON.stringify(grant)), refused);
  assert.equal(launch.mock.callCount(), 0);
  const ambiguous = await runAdministration(message, "r", JSON.stringify(grant));
  assert.equal(launch.mock.callCount(), 1);
  assert.equal(ambiguous.notStarted, undefined);
  assert.equal(ambiguous.report, undefined);
});
