import assert from "node:assert/strict";
import { test } from "node:test";
import { spawn } from "node:child_process";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";

const hardening = fileURLToPath(new URL("./runner-process-hardening.ts", import.meta.url));

/** Starts a Node process, signals it the way a same-user agent could, and reports whether the
 * inspector began listening. */
async function inspectorOpensOnSignal(hardened: boolean, port = 0): Promise<boolean> {
  const code = hardened
    ? `const { refuseSignalInspector } = await import(${JSON.stringify(hardening)}); refuseSignalInspector(); console.log("ready"); setTimeout(() => {}, 30000);`
    : `console.log("ready"); setTimeout(() => {}, 30000);`;
  // Pin publication: NODE_OPTIONS can otherwise suppress the inspector's stderr announcement.
  const child = spawn(process.execPath, ["--import", "tsx", "--inspect-publish-uid=stderr", `--inspect-port=127.0.0.1:${port}`, "--input-type=module", "-e", code],
    { stdio: ["ignore", "pipe", "pipe"], timeout: 25_000, killSignal: "SIGKILL" });
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await new Promise<boolean>((resolve, reject) => {
      let stdout = "";
      let stderr = "";
      let signalled = false;
      timer = setTimeout(() => reject(new Error("probe did not become ready")), 15_000);
      child.once("error", reject);
      child.once("exit", (code, signal) => reject(new Error(`probe exited early (${code ?? signal}): ${stderr}`)));
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (chunk: string) => {
        stderr += chunk;
        // Only the spawned child's announcement proves its inspector opened. A TCP
        // connection can belong to another test or an ephemeral-port listener.
        // Retain chunks so split announcements and briefly opened inspectors count.
        if (/Debugger listening on ws:\/\/127\.0\.0\.1:\d+\/[0-9a-f-]+\r?\n/.test(stderr)) resolve(true);
      });
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        stdout += chunk;
        if (!signalled && stdout.includes("ready\n")) {
          signalled = true;
          clearTimeout(timer);
          // Observe the entire window even when the hardened child stays silent.
          timer = setTimeout(() => resolve(false), 5_000);
          process.kill(child.pid!, "SIGUSR1");
        }
      });
    });
  } finally {
    clearTimeout(timer);
    child.kill("SIGKILL");
    await closed;
  }
}

test("SIGUSR1 cannot open the runner's inspector to read credentials from its memory", { timeout: 30_000 }, async () => {
  assert.equal(await inspectorOpensOnSignal(false), true, "the probe detects Node's default behavior");
  assert.equal(await inspectorOpensOnSignal(true), false, "a hardened runner keeps its inspector closed");
});

test("an unrelated listener on the probe port is not the child's inspector", { timeout: 30_000 }, async () => {
  const unrelated = createServer((socket) => socket.end());
  try {
    await new Promise<void>((resolve, reject) => {
      unrelated.once("error", reject);
      unrelated.listen(0, "127.0.0.1", resolve);
    });
    const address = unrelated.address();
    assert.ok(address && typeof address !== "string");
    assert.equal(await inspectorOpensOnSignal(true, address.port), false,
      "an unrelated TCP listener does not prove the child opened its inspector");
  } finally {
    await new Promise<void>((resolve, reject) => unrelated.close((error) => error ? reject(error) : resolve()));
  }
});
