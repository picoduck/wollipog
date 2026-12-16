import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { discoverAgentModels } from "./discovery/models.js";
import { shutdownDiscoveryProbes } from "./discovery/probes.js";
import { waitForPendingKills } from "./spawn.js";
import { startFakeControlPlane, withTimeout } from "./fixtures/fake-control-plane.js";
import { transportRunnerEnvironment } from "./fixtures/transport-runner-environment.js";

const REPO_ROOT = resolve(fileURLToPath(new URL("../../..", import.meta.url)));

// Exercise the actual transport-test spawn sites. A slow installed Pi probe used to acquire the
// developer's native HOME and then lose its runner to SIGKILL, leaving every native harness blocked.
for (const file of ["heartbeat-liveness.integration.test.ts", "malformed-frame-survival.integration.test.ts"]) {
  test(`${file} leaves the invoking user's HOME untouched`, { skip: process.platform === "win32", timeout: 60_000 }, async () => {
    const temp = mkdtempSync(join(tmpdir(), "wollipog-test-home-regression-"));
    const home = join(temp, "invoking-home");
    const bin = join(temp, "bin");
    mkdirSync(home);
    mkdirSync(bin);
    symlinkSync(process.execPath, join(bin, "node"));
    // No real provider or credential is used. Leave the version probe running long enough to
    // overlap the transport test's abrupt runner teardown, exactly as a local installation can.
    const calls = join(temp, "probe-calls.jsonl");
    const ready = join(temp, "probe-ready");
    mkdirSync(ready);
    writeFileSync(join(bin, "pi"), `#!${process.execPath}
const fs = require("node:fs");
setTimeout(() => { fs.appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ home: process.env.HOME,
  codexHome: process.env.CODEX_HOME, claudeHome: process.env.CLAUDE_CONFIG_DIR,
  hasCredential: Boolean(process.env.OPENAI_API_KEY || process.env.ANTHROPIC_API_KEY) }) + "\\n"); fs.writeFileSync(require("node:path").join(${JSON.stringify(ready)},
  require("node:crypto").createHash("sha256").update(process.env.RUNNER_DATA_DIR).digest("hex")), "ready"); }, 1500);
const parent = process.ppid;
setInterval(() => { if (process.ppid !== parent) process.exit(0); }, 20).unref();
setTimeout(() => console.log("0.71.0"), 10000);
`, { mode: 0o700 });
    let child: ReturnType<typeof spawn> | undefined;
    try {
      const output: string[] = [];
      child = spawn(process.execPath, ["--import", "tsx", "--test", `apps/runner/src/${file}`], {
        cwd: REPO_ROOT,
        env: {
          PATH: [bin, "/usr/bin", "/bin"].join(delimiter),
          HOME: home,
          USERPROFILE: home,
          WOLLIPOG_TEST_DISCOVERY_PROBE_READY: ready,
          WOLLIPOG_TEST_PROVIDER_BIN: bin,
          CODEX_HOME: join(home, "codex"),
          CLAUDE_CONFIG_DIR: join(home, "claude"),
          OPENAI_API_KEY: "synthetic-credential-must-not-be-inherited",
          ANTHROPIC_API_KEY: "synthetic-credential-must-not-be-inherited",
        },
        stdio: ["ignore", "pipe", "pipe"],
        detached: true,
        timeout: 50_000,
        killSignal: "SIGKILL",
      });
      child.stdout!.on("data", (chunk) => output.push(String(chunk)));
      child.stderr!.on("data", (chunk) => output.push(String(chunk)));
      const code = await new Promise<number | null>((done, reject) => {
        child!.once("error", reject);
        child!.once("close", done);
      });
      assert.equal(code, 0, output.join(""));
      assert.ok(existsSync(calls), "the real runner must reach the synthetic installed Pi probe");
      const observedHomes = new Set<string>();
      for (const line of readFileSync(calls, "utf8").trim().split("\n")) {
        const call = JSON.parse(line) as { home: string; codexHome?: string; claudeHome?: string; hasCredential: boolean };
        observedHomes.add(call.home);
        assert.notEqual(call.home, home, "the provider must receive the test runner's private HOME");
        assert.equal(call.codexHome, join(call.home, "codex"), "Codex state stays inside the private discovery HOME");
        assert.equal(call.claudeHome, join(call.home, "claude"), "Claude state stays inside the private discovery HOME");
        assert.equal(call.hasCredential, false, "provider credentials must not reach a transport test runner");
      }
      assert.equal(observedHomes.size, file.startsWith("heartbeat") ? 2 : 1, "every real runner spawn must reach the synthetic probe");
      for (const path of [home, join(home, "codex"), join(home, "claude")]) {
        assert.equal(existsSync(join(path, ".agent-manager", "provider-home-leases-v1")), false,
          `${file} wrote a provider lease into the invoking user's HOME`);
      }
    } finally {
      // The nested test worker's timeout can bypass its own t.after hooks. Own the POSIX group
      // so a failed regression cannot strand synthetic runners or probes after deleting HOME.
      if (child?.pid) {
        try { process.kill(-child.pid, "SIGKILL"); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
      }
      rmSync(temp, { recursive: true, force: true });
    }
  });
}

function installFakeCodex(temp: string) {
  const bin = join(temp, "bin");
  const marker = join(temp, "probe");
  const invoked = join(temp, "invoked");
  mkdirSync(bin);
  writeFileSync(join(bin, "codex"), `#!${process.execPath}
const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(invoked)}, process.argv.slice(2).join(" ") + "\\n");
if (process.argv[2] === "--version") console.log("0.155.1");
else if (process.argv[2] === "app-server" && process.argv.length === 3) {
  process.on("SIGTERM", () => {});
  // Bound this fake even if the test runner itself dies.
  setTimeout(() => process.exit(1), 30000);
  process.stdin.once("data", chunk => {
    if (String(chunk).includes("wollipog-discovery")) {
      const path = ${JSON.stringify(marker)};
      fs.writeFileSync(path + ".tmp", String(process.pid));
      fs.renameSync(path + ".tmp", path);
    }
  });
} else console.log("Usage: codex app-server stdio:// generate-json-schema");
`, { mode: 0o700 });
  return { bin, marker, invoked };
}

// Exercise the discovery drain on its own: the daemon's final POSIX sweep could otherwise
// mask an unregistered model probe, and cannot cover launches after that sweep.
test("discovery shutdown drains a stalled model probe and prevents a late launch",
  { skip: process.platform === "win32", timeout: 20_000 }, async (t) => {
    const temp = mkdtempSync(join(tmpdir(), "wollipog-test-drain-"));
    t.after(() => rmSync(temp, { recursive: true, force: true }));
    const { bin, marker, invoked } = installFakeCodex(temp);
    const discover = () => discoverAgentModels({
      id: "codex", name: "Codex", command: join(bin, "codex"), args: [], env: { HOME: temp },
      driver: "codex-app-server", available: true,
    }, { refresh: true });
    const pending = discover();
    try {
      const deadline = performance.now() + 5_000;
      while (!existsSync(marker)) {
        assert.ok(performance.now() < deadline, "model initialization never arrived");
        await delay(25);
      }
    } finally {
      shutdownDiscoveryProbes();
    }
    assert.equal(await waitForPendingKills(6_000), true);
    await pending;
    const pid = Number(readFileSync(marker, "utf8"));
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    await discover();
    assert.equal(readFileSync(invoked, "utf8"), "app-server\n");
  });

for (const probe of [false, true]) {
  test(probe ? "SIGTERM reaps a Codex model probe ignoring TERM and EOF" : "transport runners ignore installed providers by default",
    { skip: process.platform === "win32", timeout: 45_000 }, async () => {
      const temp = mkdtempSync(join(tmpdir(), "wollipog-test-discovery-"));
      const { bin, marker, invoked } = installFakeCodex(temp);
      const cp = await startFakeControlPlane();
      const env = transportRunnerEnvironment(temp, { ...process.env, PATH: [bin, "/usr/bin", "/bin"].join(delimiter) });
      if (probe) {
        env.WOLLIPOG_TEST_PROVIDER_BIN = bin;
        // Only signed-in installations are eligible for model discovery.
        mkdirSync(join(env.HOME!, ".codex"));
        writeFileSync(join(env.HOME!, ".codex", "auth.json"), "{}");
      }
      const runner = spawn(process.execPath, ["--import", "tsx", "apps/runner/src/cli.ts"], {
        cwd: REPO_ROOT,
        env: { ...env, RUNNER_ID: "test-discovery", RUNNER_TOKEN: "test-discovery-token",
          CONTROL_PLANE_URL: `ws://127.0.0.1:${cp.port}/runner` },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let output = "";
      const capture = (data: Buffer) => { output = (output + String(data)).slice(-65536); };
      runner.stdout.on("data", capture);
      runner.stderr.on("data", capture);
      const exited = once(runner, "exit");
      try {
        const deadline = performance.now() + 25_000;
        while (probe ? !existsSync(marker) : !output.includes("provider_discovery_completed")) {
          assert.ok(runner.exitCode === null && runner.signalCode === null && performance.now() < deadline, output);
          await delay(25);
        }
        runner.kill("SIGTERM");
        const [code] = await withTimeout(exited, 10_000, () => output);
        assert.equal(code, 0, output);
        if (probe) {
          const pid = Number(readFileSync(marker, "utf8"));
          assert.throws(() => process.kill(pid, 0), { code: "ESRCH" }, "the model probe must be gone when the runner exits");
        } else {
          assert.equal(existsSync(invoked), false, "the inherited Codex must never run");
        }
      } finally {
        if (runner.exitCode === null && runner.signalCode === null) runner.kill("SIGKILL");
        await exited;
        await cp.close();
        rmSync(temp, { recursive: true, force: true });
      }
    });
}
