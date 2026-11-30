import assert from "node:assert/strict";
import { test } from "node:test";
import { spawn } from "node:child_process";
import { connect } from "node:net";
import { fileURLToPath } from "node:url";

const hardening = fileURLToPath(new URL("./runner-process-hardening.ts", import.meta.url));

/** Starts a Node process, signals it the way a same-user agent could, and reports whether the
 * inspector began listening. */
async function inspectorOpensOnSignal(hardened: boolean): Promise<boolean> {
  const port = 20_000 + Math.floor(Math.random() * 20_000);
  const code = hardened
    ? `const { refuseSignalInspector } = await import(${JSON.stringify(hardening)}); refuseSignalInspector(); console.log("ready"); setTimeout(() => {}, 10000);`
    : `console.log("ready"); setTimeout(() => {}, 10000);`;
  const child = spawn(process.execPath, ["--import", "tsx", `--inspect-port=${port}`, "--input-type=module", "-e", code],
    { stdio: ["ignore", "pipe", "pipe"] });
  try {
    await new Promise<void>((resolve, reject) => {
      child.stdout.on("data", (chunk) => { if (String(chunk).includes("ready")) resolve(); });
      child.once("exit", () => reject(new Error("probe exited early")));
    });
    process.kill(child.pid!, "SIGUSR1");
    const deadline = performance.now() + 5_000;
    // Retry slow inspector startup; a closed inspector must be observed for the same full window.
    while (true) {
      const opened = await new Promise<boolean>((resolve) => {
        const socket = connect(port, "127.0.0.1");
        socket.setTimeout(Math.max(1, Math.min(250, deadline - performance.now())));
        socket.once("connect", () => { socket.destroy(); resolve(true); });
        socket.once("error", () => { socket.destroy(); resolve(false); });
        socket.once("timeout", () => { socket.destroy(); resolve(false); });
      });
      if (opened) return true;
      const remaining = deadline - performance.now();
      if (remaining <= 0) return false;
      await new Promise((resolve) => setTimeout(resolve, Math.min(50, remaining)));
    }
  } finally {
    child.kill("SIGKILL");
  }
}

test("SIGUSR1 cannot open the runner's inspector to read credentials from its memory", { timeout: 30_000 }, async () => {
  assert.equal(await inspectorOpensOnSignal(false), true, "the probe detects Node's default behavior");
  assert.equal(await inspectorOpensOnSignal(true), false, "a hardened runner keeps its inspector closed");
});
