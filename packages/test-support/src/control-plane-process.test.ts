import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { test } from "node:test";
import {
  parseControlPlaneListeningPort,
  stopControlPlaneProcess,
  waitForControlPlaneListeningPort,
} from "./control-plane-process.js";

test("parseControlPlaneListeningPort accepts only post-settlement readiness logs with a valid bound port", () => {
  assert.equal(
    parseControlPlaneListeningPort(
      JSON.stringify({ level: 30, host: "127.0.0.1", port: 43123, msg: "control plane listening on http://127.0.0.1:43123" }),
    ),
    43123,
  );
  assert.equal(
    parseControlPlaneListeningPort(
      JSON.stringify({ level: 30, host: "::1", port: 51234, msg: "control plane listening on http://::1:51234" }),
    ),
    51234,
  );
  // Premature Fastify listen log before startup settlement must be ignored.
  assert.equal(
    parseControlPlaneListeningPort(
      JSON.stringify({ level: 30, port: 43123, msg: "Server listening at http://127.0.0.1:43123" }),
    ),
    null,
  );
  // Port 0 or missing structured port must be rejected.
  assert.equal(
    parseControlPlaneListeningPort(
      JSON.stringify({ level: 30, host: "127.0.0.1", port: 0, msg: "control plane listening on http://127.0.0.1:0" }),
    ),
    null,
  );
  assert.equal(
    parseControlPlaneListeningPort(
      JSON.stringify({ level: 30, msg: "control plane listening on http://127.0.0.1:43123" }),
    ),
    null,
  );
  assert.equal(parseControlPlaneListeningPort("non-json startup banner"), null);
  assert.equal(parseControlPlaneListeningPort("{broken json"), null);
});

test("waitForControlPlaneListeningPort reassembles chunked stdout lines and ignores unrelated noise", async (t) => {
  const script = [
    "process.stdout.write('warning noise\\n');",
    "process.stdout.write(JSON.stringify({ level: 30, msg: 'Server listening at http://127.0.0.1:44444' }) + '\\n');",
    "const ready = JSON.stringify({ level: 30, host: '127.0.0.1', port: 45678, msg: 'control plane listening on http://127.0.0.1:45678' }) + '\\n';",
    "process.stdout.write(ready.slice(0, 25));",
    "setTimeout(() => process.stdout.write(ready.slice(25)), 20);",
    "setTimeout(() => {}, 10_000);",
  ].join(" ");
  const child = spawn(process.execPath, ["-e", script], { stdio: ["ignore", "pipe", "pipe"] });
  t.after(() => stopControlPlaneProcess(child));

  const port = await waitForControlPlaneListeningPort(child, { verifyHealth: false, timeoutMs: 5_000 });
  assert.equal(port, 45678);
});

test("waitForControlPlaneListeningPort surfaces early exit diagnostics including stderr", async () => {
  const child = spawn(
    process.execPath,
    ["-e", "process.stderr.write('listen EADDRINUSE: address already in use 127.0.0.1:43959\\n'); process.exit(1);"],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  let logs = "";
  child.stdout?.on("data", (chunk) => { logs += String(chunk); });
  child.stderr?.on("data", (chunk) => { logs += String(chunk); });

  await assert.rejects(
    () => waitForControlPlaneListeningPort(child, { verifyHealth: false, timeoutMs: 5_000, getLogs: () => logs }),
    /control plane exited early \(1\)[\s\S]*EADDRINUSE/u,
  );
});
