import assert from "node:assert/strict";
import { spawnSync } from "@wollipog/test-support/bounded-child-process";
import { spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { buildBwrapArgs, protectedWorktreeGitConfig, bwrapPathMayBeWritable, bwrapPathWritable, bwrapTemporaryEnvironment, buildCloudArgs, buildContainerArgs, buildWslAgentControlRelayArgs, buildWslArgs, killTree, killTreeAndWait, killWindowsTreeAndWait, spawnAgent, terminateDescendantBoundariesAfterPendingKills, trackPendingKill, waitForPendingKills, windowsTreeKillFailures, winQuoteArg, wslProviderPidfile, type AgentProcess, type WindowsTreeKillDeps } from "./spawn.js";
import { resolveExecutionIsolation } from "./execution-isolation.js";
import { WSL_BWRAP_LAUNCHER_PATH } from "./wsl-bwrap-launcher.js";
import { captureLiveProcess, runFixtureCleanup, terminateOriginalProcess, waitForOriginalProcessToStop, type PosixProcessIdentity } from "../test-support/posix-process.js";
import { encodeWindowsJobSpec, materializeWindowsJobLauncher, WINDOWS_JOB_CACHE_HELPERS, WINDOWS_JOB_LAUNCHER, windowsJobCacheRoot } from "./windows-job.js";
import { extendOwnedProcessTree, listPosixProcesses, ownsPosixRootProcessGroup, parsePosixProcessTable, PosixMarkerScanner, posixMonitorStateForTest, terminatePosixProcessBoundaries, terminatePosixProcessesByMarker, WORKTREE_DESCENDANT_MARKER_ENV } from "./posix-process-tree.js";

const windowsJobTestCacheRoot = mkdtempSync(path.join(os.tmpdir(), "wollipog-windows-job-suite-"));
const windowsJobLauncherPath = materializeWindowsJobLauncher(windowsJobTestCacheRoot);
after(() => {
  rmSync(windowsJobTestCacheRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

const windowsJobIsolation = {
  backend: "windows-job" as const,
  command: "powershell.exe",
  args: [
    "-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
    "-File", windowsJobLauncherPath,
  ],
  network: "inherit" as const,
};

// The stderr strings below are copied from hosted windows-latest failures of the successor fixture.
const TASKKILL_ROOT_GONE = "ERROR: The process with PID 1396 (child process of PID 512) could not be terminated.\r\nReason: There is no running instance of the task.\r\n";
const TASKKILL_MEMBER_UNSUPPORTED = "ERROR: The process with PID 8744 (child process of PID 896) could not be terminated.\r\nReason: The operation attempted is not supported.\r\n";

test("taskkill failure output yields its members only when every line is understood", () => {
  assert.deepEqual(windowsTreeKillFailures(TASKKILL_ROOT_GONE), [1396]);
  assert.deepEqual(windowsTreeKillFailures(TASKKILL_MEMBER_UNSUPPORTED), [8744]);
  assert.deepEqual(windowsTreeKillFailures(TASKKILL_ROOT_GONE + TASKKILL_MEMBER_UNSUPPORTED), [1396, 8744]);
  assert.equal(windowsTreeKillFailures(""), undefined, "no named member proves nothing");
  assert.equal(windowsTreeKillFailures("Reason: Access is denied.\r\n"), undefined, "a reason without a member proves nothing");
  assert.equal(windowsTreeKillFailures(`${TASKKILL_ROOT_GONE}ERROR: Invalid syntax.\r\n`), undefined);
  assert.equal(windowsTreeKillFailures("FEHLER: Der Prozess mit PID 1396 konnte nicht beendet werden.\r\n"), undefined, "localized text stays a failure");
});

function windowsTreeKillFixture(result: { code: number; stderr: string } | null, running: Set<number>, settleMs = 150) {
  const child = new EventEmitter() as unknown as AgentProcess;
  (child as { pid?: number }).pid = 1396;
  const taskkilled: number[] = [];
  const deps: WindowsTreeKillDeps = {
    taskkill(pid, done) {
      taskkilled.push(pid);
      setImmediate(() => done(
        result ? Object.assign(new Error(`Command failed: taskkill /pid ${pid} /T /F\n${result.stderr}`), { code: result.code }) : null,
        result?.stderr ?? "",
      ));
    },
    isRunning: (pid) => running.has(pid),
    settleMs,
  };
  return { child, deps, taskkilled };
}

/** Settles to the kill's result, or "pending" if it has not resolved after `ms`. */
async function killResultWithin(kill: Promise<boolean>, ms: number): Promise<boolean | "pending"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([kill, new Promise<"pending">((resolve) => { timer = setTimeout(() => resolve("pending"), ms); })]);
  } finally { clearTimeout(timer); }
}

test("Windows tree kill still waits for close after a clean taskkill and treats 128 as gone", async () => {
  const clean = windowsTreeKillFixture(null, new Set());
  const cleanKill = killWindowsTreeAndWait(clean.child, clean.deps);
  assert.equal(await killResultWithin(cleanKill, 50), "pending", "a clean taskkill is not proof until the root closes");
  clean.child.emit("close", 1, null);
  assert.equal(await cleanKill, true);
  assert.deepEqual(clean.taskkilled, [1396]);

  const gone = windowsTreeKillFixture({ code: 128, stderr: 'ERROR: The process "1396" not found.\r\n' }, new Set());
  assert.equal(await killWindowsTreeAndWait(gone.child, gone.deps), true);
});

test("Windows tree kill proves a root taskkill found already gone once it closes", async () => {
  const { child, deps } = windowsTreeKillFixture({ code: 1, stderr: TASKKILL_ROOT_GONE }, new Set());
  const kill = killWindowsTreeAndWait(child, deps);
  assert.equal(await killResultWithin(kill, 50), "pending", "a nonzero taskkill does not end the wait");
  child.emit("close", 1, null);
  assert.equal(await kill, true);
});

test("Windows tree kill waits for a named member to finish exiting", async () => {
  const running = new Set([8744]);
  const { child, deps } = windowsTreeKillFixture({ code: 1, stderr: TASKKILL_MEMBER_UNSUPPORTED }, running, 2_000);
  const kill = killWindowsTreeAndWait(child, deps);
  child.emit("close", 1, null);
  assert.equal(await killResultWithin(kill, 80), "pending", "a closed root does not prove a named member gone");
  running.delete(8744);
  assert.equal(await kill, true);
});

test("Windows tree kill fails when a named member outlives the settling window", async () => {
  const { child, deps } = windowsTreeKillFixture({ code: 1, stderr: TASKKILL_MEMBER_UNSUPPORTED }, new Set([8744]));
  const kill = killWindowsTreeAndWait(child, deps);
  child.emit("close", 1, null);
  assert.equal(await kill, false);
});

test("Windows tree kill fails, without hanging, when the root never closes", async () => {
  const { child, deps } = windowsTreeKillFixture({ code: 1, stderr: TASKKILL_MEMBER_UNSUPPORTED }, new Set());
  assert.equal(await killWindowsTreeAndWait(child, deps), false);
});

test("Windows tree kill fails at once on taskkill output it does not understand", async () => {
  const { child, deps } = windowsTreeKillFixture({ code: 1, stderr: "ERROR: Access denied.\r\n" }, new Set());
  assert.equal(await killResultWithin(killWindowsTreeAndWait(child, deps), 50), false);
});

// taskkill lists the tree and only then terminates each member, so a member that exits in between
// makes it exit nonzero about a process that is no longer running. Sweep the moment the tree exits
// across taskkill's own runtime, since that window can't be aimed at directly. Without the settling
// wait this failed on hosted windows-latest at 10ms, with "The operation attempted is not supported".
test("Windows tree kill proves a tree that exits while taskkill is working", {
  skip: process.platform !== "win32",
  timeout: 180_000,
}, async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "wollipog-windows-tree-kill-"));
  const root = path.join(dir, "root.cjs");
  writeFileSync(root, `
    const { spawn } = require("node:child_process");
    const worker = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    worker.once("spawn", () => {
      console.log("READY");
      setTimeout(() => { worker.kill(); process.exit(7); }, Number(process.argv[2]));
    });
  `);
  const unproven: number[] = [];
  try {
    for (let exitAfterMs = 0; exitAfterMs < 80; exitAfterMs += 2) {
      const child = spawnAgent({ command: process.execPath, args: [root, String(exitAfterMs)], cwd: dir, windowsShell: false });
      child.stdin.end();
      child.stdout.setEncoding("utf8");
      await new Promise<void>((resolve, reject) => {
        child.once("error", reject);
        child.stdout.on("data", (text: string) => { if (text.includes("READY")) resolve(); });
      });
      if (!await killTreeAndWait(child)) unproven.push(exitAfterMs);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
  assert.deepEqual(unproven, [], "every terminated tree is proven gone");
});

test("Windows Job launcher is materialized, caches its bridge, and clears both specs", () => {
  assert.equal(materializeWindowsJobLauncher(windowsJobTestCacheRoot), windowsJobLauncherPath);
  assert.equal(readFileSync(windowsJobLauncherPath, "utf8"), WINDOWS_JOB_LAUNCHER);
  assert.match(WINDOWS_JOB_LAUNCHER, /if \(Test-Path Env:WOLLIPOG_WINDOWS_JOB_SPEC\) \{ \$Spec = \$env:WOLLIPOG_WINDOWS_JOB_SPEC \}/);
  assert.match(WINDOWS_JOB_LAUNCHER, /else \{ \$Spec = \$env:MAM_WINDOWS_JOB_SPEC \}/);
  assert.doesNotMatch(
    WINDOWS_JOB_LAUNCHER,
    /IsNullOrWhiteSpace\(\$Spec\)\) \{ \$Spec = \$env:MAM_WINDOWS_JOB_SPEC/,
    "an explicitly empty current value must fail closed instead of selecting legacy",
  );
  assert.match(WINDOWS_JOB_LAUNCHER, /\$env:WOLLIPOG_WINDOWS_JOB_SPEC = \$null/);
  assert.match(WINDOWS_JOB_LAUNCHER, /\$env:MAM_WINDOWS_JOB_SPEC = \$null/);
  assert.match(WINDOWS_JOB_LAUNCHER, /WollipogWindowsJob/);
  assert.match(WINDOWS_JOB_LAUNCHER, /OpenProcess/);
  assert.match(WINDOWS_JOB_LAUNCHER, /WaitForMultipleObjects/);
  assert.match(WINDOWS_JOB_LAUNCHER, /Test-Path -LiteralPath \$BridgePath -PathType Leaf/);
  assert.match(WINDOWS_JOB_LAUNCHER, /Add-Type -Path \$BridgePath/);
  assert.match(WINDOWS_JOB_LAUNCHER, /WollipogWindowsJobBridge-' \+ \(Split-Path \$PSScriptRoot -Leaf\)/);
  assert.doesNotMatch(WINDOWS_JOB_LAUNCHER, /WollipogWindowsJobBridge-' \+ \[string\] \$decoded\.ownerPid/);
  assert.match(WINDOWS_JOB_LAUNCHER, /catch \[IO\.IOException\]/);
  assert.match(WINDOWS_JOB_LAUNCHER, /Complete-WollipogJobBridgeCache \$CompilePath \$BridgePath/);
  assert.match(WINDOWS_JOB_LAUNCHER, /bridge-unavailable/);
  assert.match(WINDOWS_JOB_LAUNCHER, /job-assignment/);
  assert.doesNotMatch(WINDOWS_JOB_LAUNCHER, /MamWindowsJob/);
});

test("Windows Job launcher uses per-user storage and repairs a missing or corrupt script", () => {
  assert.equal(
    windowsJobCacheRoot("win32", { LOCALAPPDATA: "C:\\Users\\runner\\AppData\\Local" }),
    "C:\\Users\\runner\\AppData\\Local\\Wollipog\\cache\\windows-job",
  );
  assert.throws(() => windowsJobCacheRoot("win32", {}), /absolute LOCALAPPDATA/u);
  assert.throws(
    () => windowsJobCacheRoot("linux", {}),
    /explicit cache root outside native Windows/u,
  );

  const cacheRoot = mkdtempSync(path.join(os.tmpdir(), "wollipog-windows-job-test-"));
  try {
    const scriptPath = materializeWindowsJobLauncher(cacheRoot);
    rmSync(scriptPath);
    assert.equal(materializeWindowsJobLauncher(cacheRoot), scriptPath);
    assert.equal(readFileSync(scriptPath, "utf8"), WINDOWS_JOB_LAUNCHER);

    writeFileSync(scriptPath, "corrupt", "utf8");
    assert.equal(materializeWindowsJobLauncher(cacheRoot), scriptPath);
    assert.equal(readFileSync(scriptPath, "utf8"), WINDOWS_JOB_LAUNCHER);
  } finally {
    rmSync(cacheRoot, { recursive: true, force: true });
  }
});

test("Windows Job bridge cache removes losing and failed compilation artifacts", {
  skip: process.platform !== "win32",
}, () => {
  const script = String.raw`
${WINDOWS_JOB_CACHE_HELPERS}
$ErrorActionPreference = 'Stop'
$Root = Join-Path ([IO.Path]::GetTempPath()) ('wollipog-bridge-cache-' + [Guid]::NewGuid().ToString('N'))
try {
  [IO.Directory]::CreateDirectory($Root) | Out-Null
  $BridgePath = Join-Path $Root 'WollipogWindowsJob.dll'
  $CompilePath = Join-Path $Root 'WollipogWindowsJob-loser.dll'
  $SentinelPath = Join-Path $Root 'unrelated.txt'
  [IO.File]::WriteAllText($BridgePath, 'winner')
  [IO.File]::WriteAllText($CompilePath, 'loser')
  [IO.File]::WriteAllText($SentinelPath, 'keep')

  Complete-WollipogJobBridgeCache $CompilePath $BridgePath
  if (Test-Path -LiteralPath $CompilePath) { throw 'losing temporary bridge was retained' }
  if ([IO.File]::ReadAllText($BridgePath) -ne 'winner') { throw 'winning bridge was changed' }
  if ([IO.File]::ReadAllText($SentinelPath) -ne 'keep') { throw 'unrelated cache file was changed' }

  $FailedCompilePath = Join-Path $Root 'WollipogWindowsJob-failed.dll'
  $MissingBridgePath = Join-Path (Join-Path $Root 'missing') 'WollipogWindowsJob.dll'
  [IO.File]::WriteAllText($FailedCompilePath, 'failed')
  $FailedClosed = $false
  try { Complete-WollipogJobBridgeCache $FailedCompilePath $MissingBridgePath }
  catch { $FailedClosed = $true }
  if (-not $FailedClosed) { throw 'missing bridge destination did not fail closed' }
  if (Test-Path -LiteralPath $FailedCompilePath) { throw 'failed temporary bridge was retained' }
  if ([IO.File]::ReadAllText($SentinelPath) -ne 'keep') { throw 'failure cleanup changed an unrelated file' }
} finally {
  Remove-Item -LiteralPath $Root -Recurse -Force -ErrorAction SilentlyContinue
}
`;
  const result = spawnSync("powershell.exe", [
    "-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
    "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64"),
  ], { encoding: "utf8" });
  assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
});

test("Windows Job launcher treats an explicitly empty Wollipog spec as authoritative", {
  skip: process.platform !== "win32",
}, () => {
  const result = spawnSync("powershell.exe", [
    "-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", windowsJobLauncherPath,
  ], {
    encoding: "utf8",
    env: {
      ...process.env,
      WOLLIPOG_WINDOWS_JOB_SPEC: "",
      MAM_WINDOWS_JOB_SPEC: "legacy-would-not-report-missing",
    },
  });
  assert.notEqual(result.status, 0);
  assert.match(`${result.stdout}${result.stderr}`, /missing Wollipog Windows Job launch specification/);
});

test("Windows Job launcher classifies malformed specs without echoing them", {
  skip: process.platform !== "win32",
}, () => {
  const secretShapedInput = "not-base64-private-launch-data";
  const result = spawnSync("powershell.exe", [
    "-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", windowsJobLauncherPath,
  ], {
    encoding: "utf8",
    env: { ...process.env, WOLLIPOG_WINDOWS_JOB_SPEC: secretShapedInput },
  });
  const output = `${result.stdout}${result.stderr}`;
  assert.notEqual(result.status, 0);
  assert.match(output, /Windows Job isolation failed \(invalid-spec\)/);
  assert.doesNotMatch(output, new RegExp(secretShapedInput));
});

test("Windows Job launcher reuses its compiled bridge across provider starts", {
  skip: process.platform !== "win32",
  timeout: 30_000,
}, (t) => {
  const bridgePath = path.join(path.dirname(windowsJobLauncherPath), "WollipogWindowsJob.dll");
  const launch = () => {
    const started = performance.now();
    const result = spawnSync("powershell.exe", [
      "-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass",
      "-File", windowsJobLauncherPath,
    ], {
      encoding: "utf8",
      env: {
        ...process.env,
        WOLLIPOG_WINDOWS_JOB_SPEC: encodeWindowsJobSpec(
          process.execPath,
          ["-e", "process.exit(0)"],
          os.tmpdir(),
          process.pid,
        ),
      },
    });
    assert.equal(result.status, 0, `${result.stdout}${result.stderr}`);
    return performance.now() - started;
  };

  const firstMs = launch();
  const firstMtime = statSync(bridgePath).mtimeMs;
  const secondMs = launch();
  assert.equal(statSync(bridgePath).mtimeMs, firstMtime, "the second launch loads rather than recompiles the bridge");
  t.diagnostic(`Windows Job launcher startup: first=${firstMs.toFixed(1)}ms cached=${secondMs.toFixed(1)}ms`);
});

test("Docker and Podman argv emit exact dual labels for rollback and mount only the worktree", () => {
  for (const runtime of ["docker", "podman"] as const) {
    const args = buildContainerArgs(
      { command: "C:\\host\\codex.cmd", args: ["--host-config", "--json"], cwd: "C:\\worktrees\\session-1", containerAgentLaunch: true },
      {
        backend: "container", runtime, command: runtime, args: [],
        image: `example/agent@sha256:${"b".repeat(64)}`, network: "deny", templateId: "tools",
        runnerKey: "runnerkey", containerName: "wollipog-session",
        hostAgentCommand: "C:\\host\\codex.cmd", hostAgentArgs: ["--host-config"],
        agentCommand: "codex", agentArgs: ["app-server"],
        verifyRuntimeIdentity: () => {},
      },
    );
    assert.deepEqual(args, [
      "run", "--rm", "--interactive", "--init", "--name", "wollipog-session",
      "--label", "com.wollipog.runner=runnerkey",
      "--label", "com.wollipog.template=tools",
      "--label", "com.misko-agent-manager.runner=runnerkey",
      "--label", "com.misko-agent-manager.template=tools", "--sig-proxy=true",
      ...(runtime === "podman" ? ["--http-proxy=false"] : []),
      "--network", "none", "--read-only",
      "--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--pids-limit", "512",
      "--tmpfs", "/tmp:rw,nosuid,nodev",
      "--mount", "type=bind,src=C:\\worktrees\\session-1,dst=/workspace", "--workdir", "/workspace",
      `example/agent@sha256:${"b".repeat(64)}`, "codex", "app-server", "--json",
    ]);
  }
  assert.throws(() => buildContainerArgs({ command: "agent", args: [], cwd: "C:\\bad,path" }, {
    backend: "container", runtime: "docker", command: "docker", args: [], image: `x@sha256:${"c".repeat(64)}`,
    network: "bridge", templateId: "x", runnerKey: "runnerkey", containerName: "wollipog-x",
    hostAgentCommand: "agent", hostAgentArgs: [], agentCommand: "agent", agentArgs: [],
    verifyRuntimeIdentity: () => {},
  }), /mount character/);
  assert.deepEqual(buildContainerArgs(
    {
      command: "C:\\host-tools\\git.exe",
      args: ["status"],
      cwd: "C:\\worktrees\\session-1",
      containerEnvironmentKeys: ["PROJECT_ROOT", "HTTP_PROXY"],
    },
    {
      backend: "container", runtime: "docker", command: "docker", args: [], image: `x@sha256:${"c".repeat(64)}`,
      network: "bridge", templateId: "x", runnerKey: "runnerkey", containerName: "wollipog-x",
      hostAgentCommand: "agent", hostAgentArgs: [], agentCommand: "agent", agentArgs: ["host-only"],
      verifyRuntimeIdentity: () => {},
    },
  ).slice(-7), ["--env", "PROJECT_ROOT", "--env", "HTTP_PROXY",
    `x@sha256:${"c".repeat(64)}`, "git", "status"]);
  assert.throws(() => buildContainerArgs(
    { command: "agent", args: ["--unexpected"], cwd: "C:\\worktrees\\session-1", containerAgentLaunch: true },
    {
      backend: "container", runtime: "docker", command: "docker", args: [], image: `x@sha256:${"c".repeat(64)}`,
      network: "bridge", templateId: "x", runnerKey: "runnerkey", containerName: "wollipog-x",
      hostAgentCommand: "agent", hostAgentArgs: ["--configured"], agentCommand: "agent", agentArgs: [],
      verifyRuntimeIdentity: () => {},
    },
  ), /arguments do not match/);
});

test("container launches exclude provider values while forwarding trust-gated setup environment by name", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "wollipog-container-env-"));
  const script = path.join(root, "runtime-probe.js");
  await fs.writeFile(script, "process.stdout.write(JSON.stringify({explicit:process.env.WOLLIPOG_CONTAINER_EXPLICIT??null,project:process.env.PROJECT_ROOT??null,current:process.env.WOLLIPOG_PLAIN??null,legacy:process.env.MAM_PLAIN??null,args:process.argv.slice(2)}));", "utf8");
  const oldCurrent = process.env.WOLLIPOG_PLAIN;
  const oldLegacy = process.env.MAM_PLAIN;
  process.env.WOLLIPOG_PLAIN = "current-daemon-value";
  process.env.MAM_PLAIN = "legacy-daemon-value";
  try {
    const child = spawnAgent({
      command: "agent", args: [], cwd: root,
      env: { WOLLIPOG_CONTAINER_EXPLICIT: "configured-secret", PROJECT_ROOT: "trusted-root" },
      containerAgentLaunch: true,
      containerEnvironmentKeys: ["PROJECT_ROOT"],
      isolation: {
        backend: "container", runtime: "docker", command: process.execPath, args: [script],
        image: `x@sha256:${"d".repeat(64)}`, network: "deny", templateId: "x",
        runnerKey: "runnerkey", containerName: "wollipog-x", hostAgentCommand: "agent",
        hostAgentArgs: [], agentCommand: "agent", agentArgs: [], verifyRuntimeIdentity: () => {},
      },
    });
    assert.equal(child.posixBoundary, undefined, "the native runtime client keeps its remote lifecycle boundary");
    child.stdin.end();
    let out = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (text: string) => (out += text));
    await new Promise<void>((resolve, reject) => {
      child.on("error", reject);
      child.on("close", () => resolve());
    });
    assert.equal(child.closeObserved, true);
    const observed = JSON.parse(out) as { explicit: string | null; project: string | null; current: string | null; legacy: string | null; args: string[] };
    assert.deepEqual({ explicit: observed.explicit, project: observed.project, current: observed.current, legacy: observed.legacy },
      { explicit: null, project: "trusted-root", current: null, legacy: null });
    assert.deepEqual(observed.args.slice(-4), ["--env", "PROJECT_ROOT", `x@sha256:${"d".repeat(64)}`, "agent"]);
  } finally {
    if (oldCurrent === undefined) delete process.env.WOLLIPOG_PLAIN;
    else process.env.WOLLIPOG_PLAIN = oldCurrent;
    if (oldLegacy === undefined) delete process.env.MAM_PLAIN;
    else process.env.MAM_PLAIN = oldLegacy;
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("cloud argv uses the accepted handoff and keeps provider and helper commands distinct", () => {
  const isolation = {
    backend: "cloud" as const,
    command: "cloud-proxy",
    args: ["--profile", "team"],
    env: {},
    targetId: "metered-tools",
    handoffId: "handoff-1",
    sessionId: "session-1",
    hostAgentCommand: "C:\\host\\codex.cmd",
    hostAgentArgs: ["--host-only"],
    agentCommand: "codex",
    agentArgs: ["app-server"],
  };
  assert.deepEqual(buildCloudArgs({
    command: "C:\\host\\codex.cmd", args: ["--host-only", "--json"], cloudAgentLaunch: true,
  }, isolation), [
    "--profile", "team", "connect", "--protocol", "1", "--target", "metered-tools",
    "--handoff", "handoff-1", "--session", "session-1", "--", "codex", "app-server", "--json",
  ]);
  assert.deepEqual(buildCloudArgs({ command: "C:\\tools\\git.exe", args: ["status"] }, isolation).slice(-3), ["--", "git", "status"]);
  assert.deepEqual(buildCloudArgs({
    command: "C:\\tools\\git.exe", args: ["status"], cloudEnvironmentKeys: ["PROJECT_ROOT"],
  }, isolation).slice(-5), ["--env", "PROJECT_ROOT", "--", "git", "status"]);
  assert.throws(() => buildCloudArgs({
    command: "C:\\host\\codex.cmd", args: ["--wrong"], cloudAgentLaunch: true,
  }, isolation), /arguments do not match/);
});

test("cloud launches expose adapter references and trust-gated setup environment, not provider values", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "wollipog-cloud-env-"));
  const script = path.join(root, "proxy-probe.js");
  await fs.writeFile(script, "process.stdout.write(JSON.stringify({adapter:process.env.CLOUD_ADAPTER_TOKEN??null,provider:process.env.OPENAI_API_KEY??null,project:process.env.PROJECT_ROOT??null,current:process.env.WOLLIPOG_PLAIN??null,legacy:process.env.MAM_PLAIN??null,args:process.argv.slice(2)}));", "utf8");
  const oldCurrent = process.env.WOLLIPOG_PLAIN;
  const oldLegacy = process.env.MAM_PLAIN;
  process.env.WOLLIPOG_PLAIN = "current-daemon-value";
  process.env.MAM_PLAIN = "legacy-daemon-value";
  try {
    const child = spawnAgent({
      command: "codex", args: ["--host-only"], cwd: root,
      env: { OPENAI_API_KEY: "provider-secret", PROJECT_ROOT: "trusted-root" }, cloudAgentLaunch: true,
      cloudEnvironmentKeys: ["PROJECT_ROOT"],
      isolation: {
        backend: "cloud", command: process.execPath, args: [script], env: { CLOUD_ADAPTER_TOKEN: "adapter-secret" },
        targetId: "metered-tools", handoffId: "handoff-1", sessionId: "session-1",
        hostAgentCommand: "codex", hostAgentArgs: ["--host-only"], agentCommand: "codex", agentArgs: ["app-server"],
      },
    });
    child.stdin.end();
    let out = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (text: string) => (out += text));
    await new Promise<void>((resolve, reject) => {
      child.on("error", reject);
      child.on("close", () => resolve());
    });
    const observed = JSON.parse(out) as { adapter: string | null; provider: string | null; project: string | null; current: string | null; legacy: string | null; args: string[] };
    assert.equal(observed.adapter, "adapter-secret");
    assert.equal(observed.provider, null);
    assert.equal(observed.project, "trusted-root");
    assert.equal(observed.current, null);
    assert.equal(observed.legacy, null);
    assert.deepEqual(observed.args.slice(-5), ["--env", "PROJECT_ROOT", "--", "codex", "app-server"]);
  } finally {
    if (oldCurrent === undefined) delete process.env.WOLLIPOG_PLAIN;
    else process.env.WOLLIPOG_PLAIN = oldCurrent;
    if (oldLegacy === undefined) delete process.env.MAM_PLAIN;
    else process.env.MAM_PLAIN = oldLegacy;
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("winQuoteArg leaves simple args untouched", () => {
  assert.equal(winQuoteArg("exec"), "exec");
  assert.equal(winQuoteArg("--json"), "--json");
  assert.equal(winQuoteArg("gpt-5-codex"), "gpt-5-codex");
  assert.equal(winQuoteArg("@scope/pkg"), "@scope/pkg");
});

test("winQuoteArg quotes args containing spaces", () => {
  assert.equal(winQuoteArg("C:\\Program Files\\x"), '"C:\\Program Files\\x"');
});

test("winQuoteArg quotes cmd metacharacters", () => {
  assert.equal(winQuoteArg("a&b"), '"a&b"');
  assert.equal(winQuoteArg("a|b"), '"a|b"');
  assert.equal(winQuoteArg("a>b"), '"a>b"');
  assert.equal(winQuoteArg("a,b"), '"a,b"');
  assert.equal(winQuoteArg("a;b"), '"a;b"');
  assert.equal(winQuoteArg("a=b"), '"a=b"');
});

test("winQuoteArg doubles embedded quotes", () => {
  assert.equal(winQuoteArg('say "hi"'), '"say ""hi"""');
  assert.equal(winQuoteArg('before\\"after'), `"before${"\\".repeat(2)}""after"`);
});

test("winQuoteArg doubles trailing backslashes before a closing quote", () => {
  assert.equal(winQuoteArg("C:\\space path\\"), '"C:\\space path\\\\"');
  assert.equal(winQuoteArg("equals=tail\\"), '"equals=tail\\\\"');
});

test("winQuoteArg encodes the empty string as a literal empty arg", () => {
  assert.equal(winQuoteArg(""), '""');
});

test("winQuoteArg throws on CR/LF (must go via stdin, not argv)", () => {
  assert.throws(() => winQuoteArg("line1\nline2"), /CR\/LF/);
  assert.throws(() => winQuoteArg("a\rb"), /CR\/LF/);
});

test("winQuoteArg rejects active cmd percent expansion", () => {
  assert.throws(() => winQuoteArg("%USERPROFILE%"), /would expand/);
});

test("buildBwrapArgs makes the host read-only, worktree/tmp writable, and network optionally absent", () => {
  const base = { command: "/usr/bin/agent", args: ["--flag", "value with spaces"], cwd: "/work/tree" };
  const denied = buildBwrapArgs(base, {
    backend: "bwrap", command: "/usr/bin/bwrap", args: [], network: "deny",
  });
  assert.deepEqual(denied, [
    "--die-with-parent", "--new-session", "--unshare-pid", "--unshare-ipc", "--unshare-uts", "--unshare-net",
    "--ro-bind", "/", "/", "--dev", "/dev", "--dir", "/dev/shm", "--proc", "/proc", "--tmpfs", "/tmp",
    "--bind", "/work/tree", "/work/tree", "--chdir", "/work/tree", "--",
    "/usr/bin/agent", "--flag", "value with spaces",
  ]);
  const inherited = buildBwrapArgs(base, {
    backend: "bwrap", command: "/usr/bin/bwrap", args: ["--prefix"], network: "inherit",
  });
  assert.equal(inherited.includes("--unshare-net"), false);
  assert.equal(inherited[0], "--prefix");

  const state = buildBwrapArgs(base, {
    backend: "bwrap", command: "/usr/bin/bwrap", args: [], network: "inherit",
    writableBinds: [{ source: "/state/codex", target: "/home/me/.codex/sessions" }],
  });
  const stateIndex = state.indexOf("/state/codex");
  const cwdIndex = state.indexOf("/work/tree");
  assert.ok(stateIndex > 0 && stateIndex < cwdIndex, "state exception is mounted before the exact cwd overlay");
  assert.deepEqual(state.slice(stateIndex - 1, stateIndex + 2), ["--bind", "/state/codex", "/home/me/.codex/sessions"]);
});

test("buildBwrapArgs mounts runner-owned entries read-only after every writable bind", () => {
  const args = buildBwrapArgs({ command: "/usr/bin/agent", args: [], cwd: "/work/tree" }, {
    backend: "bwrap", command: "/usr/bin/bwrap", args: [], network: "inherit",
    writableBinds: [{ source: "/state/codex", target: "/home/me/.codex/sessions" }],
    readOnlyBinds: ["/work/tree/.git", "/work/sibling/.git"],
  });
  // bwrap applies mounts in argv order, so the narrow read-only entry has to be rendered after the
  // writable cwd that contains it. Rendered first, the cwd bind would simply cover it again.
  const cwdBind = args.indexOf("--bind", args.indexOf("--tmpfs"));
  const linkBind = args.indexOf("/work/tree/.git");
  assert.ok(cwdBind > 0 && linkBind > cwdBind, `read-only entry must follow the cwd bind: ${args.join(" ")}`);
  assert.deepEqual(args.slice(linkBind - 1, linkBind + 5), [
    "--ro-bind", "/work/tree/.git", "/work/tree/.git",
    "--ro-bind", "/work/sibling/.git", "/work/sibling/.git",
  ]);
  assert.deepEqual(args.slice(args.indexOf("--chdir")), ["--chdir", "/work/tree", "--", "/usr/bin/agent"]);
});

test("buildBwrapArgs pins a managed worktree root below a read-only parent", () => {
  const args = buildBwrapArgs({ command: "/bin/sh", args: [], cwd: "/work/trees/s1" }, {
    backend: "bwrap", command: "/usr/bin/bwrap", args: [], network: "inherit",
    writableBinds: [
      { source: "/work/trees", target: "/work/trees" },
      { source: "/work/trees/s1.requested", target: "/work/trees/s1.requested" },
    ],
    protectedWorktree: {
      parent: "/work/trees", path: "/work/trees/s1", gitWritableRoots: ["/repo/.git/objects"],
    },
    readOnlyBinds: ["/work/trees/s1/.git", "/repo/.git/worktrees/s1/gitdir"],
  });
  const parent = args.findIndex((value, index) => value === "--ro-bind" && args[index + 1] === "/work/trees");
  const child = args.findIndex((value, index) => value === "--bind" && index > parent && args[index + 1] === "/work/trees/s1");
  const requested = args.findIndex((value, index) => value === "--bind" && index > parent && args[index + 1] === "/work/trees/s1.requested");
  const git = args.findIndex((value, index) => value === "--bind" && args[index + 1] === "/repo/.git/objects");
  const registration = args.findIndex((value, index) => value === "--ro-bind" && args[index + 1] === "/repo/.git/worktrees/s1/gitdir");
  assert.ok(parent > args.indexOf("--tmpfs") && requested > parent && child > requested && git > child && registration > git);
});

test("turning rerere off adds nothing to a protected worktree's mounts", () => {
  const worktree = { parent: "/work/trees", path: "/work/trees/s1", gitWritableRoots: ["/repo/.git/objects"] };
  const args = buildBwrapArgs({ command: "/bin/sh", args: [], cwd: worktree.path },
    { backend: "bwrap", command: "/usr/bin/bwrap", args: [], network: "inherit", protectedWorktree: worktree });
  assert.equal(args.some((value) => /rr-cache|packed-refs|GIT_CONFIG/u.test(value)), false, "nothing of rerere's is bound or set");
  assert.equal(args.filter((value) => /^--(?:ro-)?bind$/u.test(value)).length, 4, "the root, the parent, the worktree and the one Git root");
});

test("rerere is turned off after any Git configuration the launch already carries", () => {
  assert.equal(protectedWorktreeGitConfig(undefined), "'rerere.enabled=false'");
  assert.equal(protectedWorktreeGitConfig("  "), "'rerere.enabled=false'");
  assert.equal(protectedWorktreeGitConfig("'core.hooksPath=/dev/null' 'core.fsmonitor=false'"),
    "'core.hooksPath=/dev/null' 'core.fsmonitor=false' 'rerere.enabled=false'");
  assert.equal(protectedWorktreeGitConfig("'rerere.enabled=true' \n"), "'rerere.enabled=true' 'rerere.enabled=false'", "the last entry wins");
});

test("a protected worktree's provider starts with rerere off and every inherited Git setting kept", {
  skip: process.platform === "win32" ? "a native bwrap launch is POSIX only" : false,
}, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "wollipog-protected-git-env-"));
  const probe = path.join(root, "probe.js");
  // Stands in for bubblewrap: it ignores its arguments and reports the environment it was given.
  await fs.writeFile(probe, "process.stdout.write(JSON.stringify({ git: process.env.GIT_CONFIG_PARAMETERS ?? null }));\n");
  const previous = process.env.GIT_CONFIG_PARAMETERS;
  const launch = async (isolation: Parameters<typeof buildBwrapArgs>[1], env: Record<string, string>) => {
    const child = spawnAgent({ command: "/bin/sh", args: [], cwd: path.join(root, "s1"), env, isolation, trackDescendants: false });
    child.stdin.end();
    let out = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (text: string) => (out += text));
    await new Promise<void>((resolve, reject) => { child.on("error", reject); child.on("close", () => resolve()); });
    return (JSON.parse(out) as { git: string | null }).git;
  };
  try {
    await fs.mkdir(path.join(root, "s1"));
    const base = { backend: "bwrap" as const, command: process.execPath, args: [probe], network: "inherit" as const };
    const protectedWorktree = { parent: root, path: path.join(root, "s1"), gitWritableRoots: [] };
    process.env.GIT_CONFIG_PARAMETERS = "'core.fsmonitor=false'";
    assert.equal(await launch({ ...base, protectedWorktree }, {}), "'core.fsmonitor=false' 'rerere.enabled=false'", "inherited");
    assert.equal(await launch({ ...base, protectedWorktree }, { GIT_CONFIG_PARAMETERS: "'core.hooksPath=/dev/null'" }),
      "'core.hooksPath=/dev/null' 'rerere.enabled=false'", "configured for the agent");
    assert.equal(await launch(base, {}), "'core.fsmonitor=false'", "a launch outside a protected worktree is unchanged");
    delete process.env.GIT_CONFIG_PARAMETERS;
    assert.equal(await launch({ ...base, protectedWorktree }, {}), "'rerere.enabled=false'", "nothing inherited");
  } finally {
    if (previous === undefined) delete process.env.GIT_CONFIG_PARAMETERS;
    else process.env.GIT_CONFIG_PARAMETERS = previous;
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("buildBwrapArgs rejects a different cwd under a protected worktree launch", () => {
  assert.throws(() => buildBwrapArgs({ command: "/bin/sh", args: [], cwd: "/repo/.git/hooks" }, {
    backend: "bwrap", command: "/usr/bin/bwrap", args: [], network: "inherit",
    protectedWorktree: { parent: "/work/trees", path: "/work/trees/s1", gitWritableRoots: [] },
  }), /cannot bind a different working directory writable/);
});

test("buildBwrapArgs allows an ACP terminal below the protected root without a separate cwd bind", () => {
  const cwd = "/work/trees/s1/packages/web";
  const args = buildBwrapArgs({ command: "/bin/sh", args: [], cwd }, {
    backend: "bwrap", command: "/usr/bin/bwrap", args: [], network: "inherit",
    protectedWorktree: { parent: "/work/trees", path: "/work/trees/s1", gitWritableRoots: [] },
  });
  assert.deepEqual(args.slice(args.indexOf("--chdir"), args.indexOf("--")), ["--chdir", cwd]);
  assert.equal(args.some((value, index) => value === "--bind" && args[index + 1] === cwd), false);
  assert.equal(args.some((value, index) => value === "--bind" && args[index + 1] === "/work/trees/s1"), true);
});

test("buildBwrapArgs hides the hook state directory last and re-exposes only the named entries", () => {
  const args = buildBwrapArgs({ command: "/usr/bin/agent", args: [], cwd: "/data/worktrees/s1" }, {
    backend: "bwrap", command: "/usr/bin/bwrap", args: [], network: "deny",
    writableBinds: [{ source: "/data/provider-state/claude/k/projects", target: "/home/me/.claude/projects" }],
    readOnlyBinds: ["/data/worktrees/s1/.git"],
    guardStateMask: {
      directory: "/data/hooks/k",
      readable: ["/data/hooks/k/s1.settings.json", "/data/hooks/k/s1.guard"],
      socket: "/data/hooks/k/s1.guard/sock",
    },
  });
  // #1336: bwrap mounts in argv order, so the mask comes after every other bind — no later mount
  // may re-expose what it hides — and is remounted read-only once its exposures are in place.
  const mask = args.indexOf("/data/hooks/k");
  assert.ok(mask > args.lastIndexOf("/data/worktrees/s1/.git"), `the mask must follow every bind: ${args.join(" ")}`);
  assert.deepEqual(args.slice(mask - 1, args.indexOf("--chdir")), [
    "--tmpfs", "/data/hooks/k",
    "--ro-bind", "/data/hooks/k/s1.settings.json", "/data/hooks/k/s1.settings.json",
    "--ro-bind", "/data/hooks/k/s1.guard", "/data/hooks/k/s1.guard",
    "--remount-ro", "/data/hooks/k",
  ]);
  const unmasked = buildBwrapArgs({ command: "/usr/bin/agent", args: [], cwd: "/work" }, {
    backend: "bwrap", command: "/usr/bin/bwrap", args: [], network: "inherit",
  });
  assert.equal(unmasked.includes("--remount-ro"), false, "no mask requested, no mask rendered");
});

/** A Codex App Server bwrap boundary as the runner resolves it, with a host-shaped runtime. */
async function codexBwrapIsolation() {
  const isolation = await resolveExecutionIsolation({ mode: "bwrap", network: "inherit" }, { kind: "native" }, {
    platform: "linux", uid: () => 1000, nativeHome: () => "/home/me",
    resolveNative: async () => ({ path: "/usr/bin/bwrap", via: "path", launch: { command: "/usr/bin/bwrap", args: [] } }),
    mkdirNative: async () => {},
  }, {
    driver: "codex-app-server", dataDir: "/var/lib/wollipog", env: {}, sessionId: "s-codex", cwd: "/work/tree",
    readOnlyPaths: [], guardStateMask: { directory: "/var/lib/wollipog/hooks/k", readable: [] },
  });
  assert.ok(isolation?.backend === "bwrap");
  return isolation;
}

test("bwrapPathWritable follows bwrap's last-mount-wins order over the generated Codex arguments", async () => {
  const args = buildBwrapArgs({ command: "/usr/bin/codex", args: ["app-server"], cwd: "/work/tree" }, {
    ...await codexBwrapIsolation(),
    readOnlyBinds: ["/work/tree/.git"],
  });
  for (const [path, writable] of [
    ["/tmp", true],
    ["/tmp/", true],
    ["/work/tree", true],
    ["/work/tree/node_modules/.cache", true],
    ["/home/me/.codex/sessions", true],
    // #4150: the runner's own TMPDIR lives in its data directory, which only the root bind covers.
    ["/var/lib/wollipog/runner/helper-staging", false],
    ["/home/me/.codex", false],
    ["/work/tree/.git", false],
    ["/var/lib/wollipog/hooks/k", false],
    // The private /tmp starts empty, so a host directory below it does not exist inside.
    ["/tmp/runner-scratch", false],
    ["/dev/shm", false],
    ["/proc/self", false],
    ["relative/tmp", false],
  ] as const) {
    assert.equal(bwrapPathWritable(args, path), writable, path);
  }
  assert.equal(bwrapPathWritable(["--ro-bind", "/", "/", "--overlay-src", "/a", "--tmpfs", "/tmp"], "/tmp"), false,
    "an option outside the model is never read as proof of a writable path");
  assert.equal(bwrapPathWritable(["--bind", "/", "/", "--", "/bin/sh", "--tmpfs", "/data"], "/data/x"), true,
    "the command after -- is not a bwrap option");
});

test("bwrapPathMayBeWritable counts what the provider could create and treats the unknown as writable", () => {
  const args = ["--ro-bind", "/", "/", "--dev", "/dev", "--dir", "/dev/shm", "--proc", "/proc", "--tmpfs", "/tmp",
    "--bind", "/work", "/work", "--ro-bind", "/work/.git", "/work/.git",
    "--tmpfs", "/hooks", "--remount-ro", "/hooks",
    "--tmpfs", "/state", "--bind", "/src", "/state/sub", "--remount-ro", "/state"];
  for (const [path, mayWrite] of [
    ["/usr/lib", false],
    ["/tmp/retired/.git", true], // below a fresh tmpfs: absent, but the provider can create it
    ["/dev/shm/retired/.git", true], // bwrap's --dev is a writable private filesystem
    ["/proc/sys", true],
    ["/work/file", true],
    ["/work/.git", false],
    ["/hooks/state", false],
    ["/state/file", false],
    ["/state/sub/file", true], // --remount-ro leaves a mount below its target writable
    ["relative", true],
  ] as const) {
    assert.equal(bwrapPathMayBeWritable(args, path), mayWrite, path);
  }
  assert.equal(bwrapPathMayBeWritable(["--ro-bind", "/", "/", "--overlay-src", "/a"], "/usr"), true,
    "an option outside the model is never read as proof of a read-only path");
  assert.equal(bwrapPathMayBeWritable(["--ro-bind", "/", "/", "--", "/bin/sh", "--bind", "/x", "/x"], "/x"), false,
    "the command after -- is not a bwrap option");
});

test("bwrapTemporaryEnvironment preserves writable paths and supplies private Bun defaults", async () => {
  const args = buildBwrapArgs({ command: "/usr/bin/codex", args: ["app-server"], cwd: "/work/tree" }, await codexBwrapIsolation());
  const bun = { BUN_TMPDIR: "/tmp", BUN_INSTALL_CACHE_DIR: "/tmp/bun-cache" };
  const overrides = bwrapTemporaryEnvironment({
    TMPDIR: "/var/lib/wollipog/runner/helper-staging", TMP: "/work/tree/.scratch", HOME: "/home/me",
  }, args);
  assert.deepEqual(overrides, { ...bun, TMPDIR: "/tmp" });
  assert.deepEqual(bwrapTemporaryEnvironment({ BUN_TMPDIR: "/var/tmp", BUN_INSTALL_CACHE_DIR: "/home/me/.bun" }, args), bun);
  assert.deepEqual(bwrapTemporaryEnvironment({ BUN_TMPDIR: "/work/tree", BUN_INSTALL_CACHE_DIR: "/work/tree/cache" }, args), {});
  // The regression the issue asks for: $TMPDIR, as the provider will see it, is writable.
  assert.equal(bwrapPathWritable(args, overrides.TMPDIR!), true);
  assert.deepEqual(bwrapTemporaryEnvironment({ TMPDIR: "/work/tree" }, args), bun,
    "an Orchestrator's writable scratch cwd stays its TMPDIR");
  assert.deepEqual(bwrapTemporaryEnvironment({}, args), bun, "an unset TMPDIR already resolves to /tmp");
  assert.deepEqual(bwrapTemporaryEnvironment({ TMPDIR: "", TEMP: "/var/tmp" }, args), { ...bun, TMPDIR: "/tmp", TEMP: "/tmp" });
});

test("spawnAgent hands a bwrap provider a writable TMPDIR instead of the runner's read-only one", {
  skip: process.platform !== "linux" && "bwrap launches are Linux-only",
}, async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "wollipog-bwrap-tmpdir-")));
  // A stand-in for bwrap that reports the environment it was launched with and ignores its argv.
  const report = path.join(root, "report-env.js");
  await fs.writeFile(report, "process.stdout.write(JSON.stringify({ TMPDIR: process.env.TMPDIR, TMP: process.env.TMP }));");
  try {
    const child = spawnAgent({
      command: "/usr/bin/codex", args: ["app-server"], cwd: root, windowsShell: false,
      env: { TMPDIR: "/var/lib/wollipog/runner/helper-staging", TMP: root },
      isolation: { backend: "bwrap", command: process.execPath, args: [report], network: "inherit" },
    });
    child.stdin.end();
    let out = "";
    let err = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (text: string) => (out += text));
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (text: string) => (err += text));
    const code = await new Promise<number | null>((resolve, reject) => {
      child.on("error", reject);
      child.on("close", resolve);
    });
    assert.equal(code, 0, err);
    assert.deepEqual(JSON.parse(out), { TMPDIR: "/tmp", TMP: root });
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("spawnAgent scrubs inherited env keys but explicit env still wins", async () => {
  process.env.WOLLIPOG_TEST_SCRUB_A = "leaked-from-daemon";
  process.env.WOLLIPOG_TEST_SCRUB_B = "leaked-from-daemon";
  // A script FILE (not `-e`) so the probe survives Windows shell:true cmd.exe quoting.
  const script = path.join(await fs.mkdtemp(path.join(os.tmpdir(), "wollipog-spawn-test-")), "probe.js");
  await fs.writeFile(
    script,
    "process.stdout.write(JSON.stringify({a: process.env.WOLLIPOG_TEST_SCRUB_A ?? null, b: process.env.WOLLIPOG_TEST_SCRUB_B ?? null}));",
    "utf8",
  );
  try {
    const child = spawnAgent({
      command: process.execPath,
      args: [script],
      cwd: process.cwd(),
      env: { WOLLIPOG_TEST_SCRUB_B: "explicit-config" },
      scrubInheritedEnv: ["WOLLIPOG_TEST_SCRUB_A", "WOLLIPOG_TEST_SCRUB_B"],
    });
    child.stdin.end();
    let out = "";
    let err = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (t: string) => (out += t));
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (t: string) => (err += t));
    await new Promise<void>((resolve, reject) => {
      child.on("error", reject);
      child.on("close", () => resolve());
    });
    assert.deepEqual(JSON.parse(out), { a: null, b: "explicit-config" }, `stderr: ${err}`);
  } finally {
    delete process.env.WOLLIPOG_TEST_SCRUB_A;
    delete process.env.WOLLIPOG_TEST_SCRUB_B;
    await fs.rm(path.dirname(script), { recursive: true, force: true });
  }
});

test("spawnAgent always scrubs runner-only credential and hook policy environment", async () => {
  const keys = [
    "RUNNER_TOKEN",
    "RUNNER_TOKEN_FILE",
    "WOLLIPOG_CLAUDE_HOOKS",
    "MAM_CLAUDE_HOOKS",
    "WOLLIPOG_POLICY_HOOK_CP_URL",
    "MAM_POLICY_HOOK_CP_URL",
    "WOLLIPOG_POLICY_HOOK_SESSION_ID",
    "MAM_POLICY_HOOK_SESSION_ID",
    "WOLLIPOG_POLICY_HOOK_SETTINGS_FILE",
    "MAM_POLICY_HOOK_SETTINGS_FILE",
    "WOLLIPOG_POLICY_HOOK_CIRCUIT_FILE",
    "MAM_POLICY_HOOK_CIRCUIT_FILE",
    "WOLLIPOG_POLICY_HOOK_READY_FILE",
    "MAM_POLICY_HOOK_READY_FILE",
    "WOLLIPOG_POLICY_HOOK_ASK_CAPABLE",
    "MAM_POLICY_HOOK_ASK_CAPABLE",
    "WOLLIPOG_WINDOWS_JOB_SPEC",
    "MAM_WINDOWS_JOB_SPEC",
    "MANAGER_TOKEN_FILE",
  ];
  for (const key of keys) process.env[key] = "runner-only";
  const script = path.join(await fs.mkdtemp(path.join(os.tmpdir(), "wollipog-spawn-runner-only-")), "probe.js");
  await fs.writeFile(
    script,
    `process.stdout.write(JSON.stringify(${JSON.stringify(keys)}.map((key) => process.env[key] ?? null)));`,
    "utf8",
  );
  try {
    const child = spawnAgent({
      command: process.execPath,
      args: [script],
      cwd: process.cwd(),
      env: Object.fromEntries(keys.map((key) => [key, "configured-runner-only"])),
    });
    child.stdin.end();
    let out = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (text: string) => (out += text));
    await new Promise<void>((resolve, reject) => {
      child.on("error", reject);
      child.on("close", () => resolve());
    });
    assert.deepEqual(JSON.parse(out), keys.map(() => null));
  } finally {
    for (const key of keys) delete process.env[key];
    await fs.rm(path.dirname(script), { recursive: true, force: true });
  }
});

test("spawnAgent env scrub is case-insensitive on Windows", { skip: process.platform !== "win32" }, async () => {
  process.env.Wollipog_Test_Scrub_Case = "leaked-mixed-case";
  const script = path.join(await fs.mkdtemp(path.join(os.tmpdir(), "wollipog-spawn-case-")), "probe.js");
  await fs.writeFile(
    script,
    "process.stdout.write(JSON.stringify({v: process.env.Wollipog_Test_Scrub_Case ?? process.env.WOLLIPOG_TEST_SCRUB_CASE ?? null}));",
    "utf8",
  );
  try {
    const child = spawnAgent({
      command: process.execPath,
      args: [script],
      cwd: process.cwd(),
      scrubInheritedEnv: ["WOLLIPOG_TEST_SCRUB_CASE"], // different case than the exported var
    });
    child.stdin.end();
    let out = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (t: string) => (out += t));
    await new Promise<void>((resolve, reject) => {
      child.on("error", reject);
      child.on("close", () => resolve());
    });
    assert.deepEqual(JSON.parse(out), { v: null });
  } finally {
    delete process.env.Wollipog_Test_Scrub_Case;
    await fs.rm(path.dirname(script), { recursive: true, force: true });
  }
});

test("macOS Seatbelt permits worktree writes and denies writes outside its profile", { skip: process.platform !== "darwin" }, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "wollipog-seatbelt-"));
  const worktree = path.join(root, "worktree");
  const dataDir = path.join(root, "data");
  const script = path.join(root, "probe.js");
  const allowed = path.join(worktree, "allowed.txt");
  const denied = path.join(os.homedir(), `.wollipog-seatbelt-denied-${process.pid}`);
  await fs.mkdir(worktree);
  await fs.mkdir(dataDir);
  await fs.rm(denied, { force: true });
  await fs.writeFile(script, `
    const fs = require("node:fs");
    fs.writeFileSync(${JSON.stringify(allowed)}, "allowed");
    try { fs.writeFileSync(${JSON.stringify(denied)}, "denied"); process.stdout.write("ESCAPED"); }
    catch { process.stdout.write("DENIED"); }
  `, "utf8");
  try {
    const isolation = await resolveExecutionIsolation(
      { mode: "seatbelt", network: "inherit" },
      { kind: "native" },
      {},
      { driver: "acp", dataDir, env: {}, sessionId: "seatbelt-live", cwd: worktree },
    );
    const child = spawnAgent({
      command: process.execPath, args: [script], cwd: worktree, windowsShell: false, isolation,
    });
    child.stdin.end();
    let out = "";
    let err = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (text: string) => (out += text));
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (text: string) => (err += text));
    const code = await new Promise<number | null>((resolve, reject) => {
      child.on("error", reject);
      child.on("close", resolve);
    });
    assert.equal(code, 0, err);
    assert.equal(out, "DENIED");
    assert.equal(await fs.readFile(allowed, "utf8"), "allowed");
    await assert.rejects(() => fs.stat(denied), /ENOENT/);
  } finally {
    await fs.rm(denied, { force: true });
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("macOS Seatbelt network denial blocks even loopback sockets", { skip: process.platform !== "darwin" }, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "wollipog-seatbelt-net-"));
  const worktree = path.join(root, "worktree");
  const dataDir = path.join(root, "data");
  const script = path.join(root, "probe.js");
  await fs.mkdir(worktree);
  await fs.mkdir(dataDir);
  const server = net.createServer(() => {});
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  await fs.writeFile(script, `
    const socket = require("node:net").connect(${address.port}, "127.0.0.1");
    socket.on("connect", () => { process.stdout.write("ESCAPED"); socket.destroy(); });
    socket.on("error", () => process.stdout.write("DENIED"));
    setTimeout(() => { if (!socket.destroyed) { process.stdout.write("DENIED"); socket.destroy(); } }, 1000);
  `, "utf8");
  try {
    const isolation = await resolveExecutionIsolation(
      { mode: "seatbelt", network: "deny" },
      { kind: "native" },
      {},
      { driver: "acp", dataDir, env: {}, sessionId: "seatbelt-network", cwd: worktree },
    );
    const child = spawnAgent({
      command: process.execPath, args: [script], cwd: worktree, windowsShell: false, isolation,
    });
    child.stdin.end();
    let out = "";
    let err = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (text: string) => (out += text));
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (text: string) => (err += text));
    const code = await new Promise<number | null>((resolve, reject) => {
      child.on("error", reject);
      child.on("close", resolve);
    });
    assert.equal(code, 0, err);
    assert.equal(out, "DENIED");
  } finally {
    server.close();
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("Windows Job launcher preserves pipes, argv, and child exit status", { skip: process.platform !== "win32" }, async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "wollipog-job-stdio-"));
  const script = path.join(dir, "probe.js");
  await fs.writeFile(script, "process.stdout.write(JSON.stringify(process.argv.slice(2))); process.exit(7);", "utf8");
  try {
    const child = spawnAgent({
      command: process.execPath,
      args: [script, "two words", 'quote\"value', "trailing\\"],
      cwd: dir,
      isolation: windowsJobIsolation,
    });
    child.stdin.end();
    let out = "";
    let err = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (text: string) => (out += text));
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (text: string) => (err += text));
    const code = await new Promise<number | null>((resolve, reject) => {
      child.on("error", reject);
      child.on("close", resolve);
    });
    assert.equal(code, 7, err);
    assert.deepEqual(JSON.parse(out), ["two words", 'quote\"value', "trailing\\"]);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("Windows Job launcher preserves cmd-shim argument boundaries", { skip: process.platform !== "win32" }, async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "wollipog job shim "));
  const script = path.join(dir, "probe.js");
  const shim = path.join(dir, "agent shim.cmd");
  await fs.writeFile(script, "process.stdout.write(JSON.stringify(process.argv.slice(2)));", "utf8");
  await fs.writeFile(shim, `@echo off\r\n"${process.execPath}" "%~dp0probe.js" %*\r\n`, "utf8");
  const priorComSpec = process.env.ComSpec;
  delete process.env.ComSpec;
  try {
    const child = spawnAgent({
      command: shim,
      args: [
        "two words", "amp&value", 'say "yes"', "paren(value)", "pipe|value",
        "less<value", "more>value", "caret^value", "bang!kept", "comma,value", "semi;value", "equals=value",
        "C:\\path with space\\", "after-space-tail", "equals=tail\\", "after-equals-tail",
        'before\\"after', 'before\\\\"after', 'before\\"', '\\"after', 'before"\\', "after-quote-tail",
      ],
      cwd: dir,
      isolation: windowsJobIsolation,
    });
    child.stdin.end();
    let out = "";
    let err = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (text: string) => (out += text));
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (text: string) => (err += text));
    const code = await new Promise<number | null>((resolve, reject) => {
      child.on("error", reject);
      child.on("close", resolve);
    });
    assert.equal(code, 0, err);
    assert.deepEqual(JSON.parse(out), [
      "two words", "amp&value", 'say "yes"', "paren(value)", "pipe|value",
      "less<value", "more>value", "caret^value", "bang!kept", "comma,value", "semi;value", "equals=value",
      "C:\\path with space\\", "after-space-tail", "equals=tail\\", "after-equals-tail",
      'before\\"after', 'before\\\\"after', 'before\\"', '\\"after', 'before"\\', "after-quote-tail",
    ]);
  } finally {
    if (priorComSpec === undefined) delete process.env.ComSpec;
    else process.env.ComSpec = priorComSpec;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("closing a Windows Job launcher reaps its descendant tree", { skip: process.platform !== "win32" }, async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "wollipog-job-reap-"));
  const marker = path.join(dir, "orphan.txt");
  const childScript = path.join(dir, "child.js");
  const parentScript = path.join(dir, "parent.js");
  await fs.writeFile(childScript, `setTimeout(() => require("node:fs").writeFileSync(${JSON.stringify(marker)}, "orphan"), 1800);`, "utf8");
  await fs.writeFile(parentScript, `require("node:child_process").spawn(process.execPath, [${JSON.stringify(childScript)}], {stdio:"ignore"}); process.stdout.write("READY\\n"); setInterval(()=>{},1000);`, "utf8");
  try {
    const child = spawnAgent({
      command: process.execPath,
      args: [parentScript],
      cwd: dir,
      windowsShell: false,
    });
    child.stdin.end();
    child.stdout.setEncoding("utf8");
    await new Promise<void>((resolve, reject) => {
      child.on("error", reject);
      child.stdout.on("data", (text: string) => { if (text.includes("READY")) resolve(); });
    });
    killTree(child);
    await waitForPendingKills(5_000);
    await new Promise((resolve) => setTimeout(resolve, 2_200));
    await assert.rejects(() => fs.stat(marker), /ENOENT/);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test("POSIX ownership snapshots exclude unrelated and PID-reused processes", () => {
  const table = parsePosixProcessTable([
    " 100 1 Ss Thu Aug 27 00:00:00 2026",
    " 101 100 S Thu Aug 27 00:00:01 2026",
    " 102 101 S Thu Aug 27 00:00:02 2026",
    " 200 1 S Thu Aug 27 00:00:03 2026",
  ].join("\n"));
  const root = table.get(100)!;
  const owned = new Map([[root.pid, root]]);
  assert.equal(extendOwnedProcessTree(owned, table), 2);
  assert.deepEqual([...owned.keys()].sort(), [100, 101, 102]);

  const reused = parsePosixProcessTable([
    " 100 1 Ss Thu Aug 27 00:01:00 2026",
    " 201 100 S Thu Aug 27 00:01:01 2026",
  ].join("\n"));
  assert.equal(extendOwnedProcessTree(owned, reused), 0, "a reused root PID cannot capture a foreign child");
  assert.equal(ownsPosixRootProcessGroup(root.pid, owned, reused), false,
    "a reused root PID cannot authorize a negative-PID group signal");
  assert.equal(owned.has(200), false);
  assert.equal(owned.has(201), false);
});

test("normal provider exit preserves owned background work until session disposal", {
  skip: process.platform === "win32",
  timeout: 15_000,
}, async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "wollipog-retained-provider-"));
  const ready = path.join(dir, "ready.json");
  const escapedScript = path.join(dir, "escaped.cjs");
  const providerScript = path.join(dir, "provider.cjs");
  let escapedPid: number | undefined;
  let escapedIdentity: PosixProcessIdentity | undefined;
  t.after(async () => {
    try {
      await terminateOriginalProcess(escapedIdentity);
      if (escapedIdentity) {
        const survivor = await waitForOriginalProcessToStop(escapedIdentity);
        t.diagnostic(`Retained work cleanup: ${JSON.stringify({ original: escapedIdentity, survivor: survivor ?? null })}`);
        assert.equal(survivor, undefined, "fixture cleanup stops the original retained work");
      }
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
  await fs.writeFile(escapedScript, [
    'const fs = require("node:fs");',
    `fs.writeFileSync(${JSON.stringify(ready)}, JSON.stringify({ pid: process.pid }));`,
    "setInterval(() => {}, 1000);",
  ].join("\n"), "utf8");
  await fs.writeFile(providerScript, [
    'const { spawn } = require("node:child_process");',
    `spawn(process.execPath, [${JSON.stringify(escapedScript)}], { detached: true, stdio: "ignore" }).unref();`,
    "process.exit(0);",
  ].join("\n"), "utf8");

  const owner = {};
  const child = spawnAgent({
    command: process.execPath,
    args: [providerScript],
    cwd: dir,
    windowsShell: false,
    descendantOwner: owner,
  });
  child.stdin.end();
  for (let attempt = 0; attempt < 100 && !escapedPid; attempt++) {
    try { escapedPid = (JSON.parse(await fs.readFile(ready, "utf8")) as { pid: number }).pid; }
    catch { await new Promise((resolve) => setTimeout(resolve, 25)); }
  }
  assert.ok(escapedPid, "background process became ready");
  if (!child.closeObserved) {
    await new Promise<void>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", () => resolve());
    });
  }
  assert.doesNotThrow(() => process.kill(escapedPid!, 0), "normal provider exit preserves background work");
  escapedIdentity = await captureLiveProcess(escapedPid!);
  assert.ok(escapedIdentity, "retained background work is running before disposal");
  t.diagnostic(`Retained work before disposal: ${JSON.stringify(escapedIdentity)}`);

  let finishGracefulStop!: () => void;
  trackPendingKill(new Promise<void>((resolve) => { finishGracefulStop = resolve; }));
  terminateDescendantBoundariesAfterPendingKills();
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.doesNotThrow(
    () => process.kill(escapedPid!, 0),
    "global retained cleanup waits for an in-flight graceful provider stop",
  );
  assert.ok(await waitForOriginalProcessToStop(escapedIdentity, 0),
    "a still-running child fails the post-disposal check");
  finishGracefulStop();
  assert.equal(await waitForPendingKills(8_000), true);
  const survivor = await waitForOriginalProcessToStop(escapedIdentity);
  t.diagnostic(`Retained work after disposal: ${JSON.stringify({ original: escapedIdentity, survivor: survivor ?? null })}`);
  assert.equal(survivor, undefined, "session disposal stops retained work");
});

test("a durable worktree marker reclaims an escaped descendant after its provider exits", {
  skip: process.platform === "win32",
  timeout: 15_000,
}, async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "wollipog-durable-worktree-boundary-"));
  const ready = path.join(dir, "ready.json");
  const escapedScript = path.join(dir, "escaped.cjs");
  const providerScript = path.join(dir, "provider.cjs");
  const marker = randomUUID();
  let escapedPid: number | undefined;
  let escapedIdentity: PosixProcessIdentity | undefined;
  t.after(async () => {
    try {
      await terminateOriginalProcess(escapedIdentity);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
  await fs.writeFile(escapedScript, [
    'const fs = require("node:fs");',
    `fs.writeFileSync(${JSON.stringify(ready)}, JSON.stringify({ pid: process.pid }));`,
    "setInterval(() => {}, 1000);",
  ].join("\n"), "utf8");
  await fs.writeFile(providerScript, [
    'const { spawn } = require("node:child_process");',
    `spawn(process.execPath, [${JSON.stringify(escapedScript)}], { detached: true, stdio: "ignore" }).unref();`,
    "process.exit(0);",
  ].join("\n"), "utf8");

  const child = spawnAgent({
    command: process.execPath,
    args: [providerScript],
    cwd: dir,
    windowsShell: false,
    descendantOwner: {},
    descendantMarker: marker,
  });
  child.stdin.end();
  for (let attempt = 0; attempt < 100 && !escapedPid; attempt++) {
    try { escapedPid = (JSON.parse(await fs.readFile(ready, "utf8")) as { pid: number }).pid; }
    catch { await new Promise((resolve) => setTimeout(resolve, 25)); }
  }
  assert.ok(escapedPid, "background process became ready");
  if (!child.closeObserved) await new Promise<void>((resolve) => child.once("close", () => resolve()));
  assert.doesNotThrow(() => process.kill(escapedPid!, 0), "escaped process survives provider exit");
  escapedIdentity = await captureLiveProcess(escapedPid!);
  assert.ok(escapedIdentity, "escaped process is running before marker recovery");

  assert.equal(await terminatePosixProcessesByMarker(marker), true);
  assert.equal(await waitForOriginalProcessToStop(escapedIdentity), undefined, "startup-style marker recovery stops it");
});

const monitored = () => posixMonitorStateForTest().scheduled;
const monitorStopped = async () => {
  for (let attempt = 0; attempt < 150 && monitored(); attempt++) await delay(100);
  return !monitored();
};

test("a failed marker search is released after its processes are gone", {
  skip: process.platform === "win32",
  timeout: 60_000,
}, async (t) => {
  assert.equal(await monitorStopped(), true, "no earlier test left a boundary behind");

  let failing = false;
  const { snapshot } = PosixMarkerScanner.prototype;
  t.mock.method(PosixMarkerScanner.prototype, "snapshot", function (this: PosixMarkerScanner) {
    return failing ? Promise.reject(new Error("process table is unreadable")) : snapshot.call(this);
  });
  for (const ending of ["a later search", "its own exit"]) {
    const marker = randomUUID();
    const helper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      detached: true,
      env: { ...process.env, [WORKTREE_DESCENDANT_MARKER_ENV]: marker },
      stdio: "ignore",
    });
    t.after(() => helper.kill("SIGKILL"));
    const exited = once(helper, "exit");
    await once(helper, "spawn");

    failing = true;
    assert.equal(await terminatePosixProcessesByMarker(marker), false);
    assert.equal(await terminatePosixProcessesByMarker(marker), false);
    // Each wait is longer than the monitor's interval, so the monitor checks again meanwhile.
    await delay(1_500);
    assert.equal(monitored(), true, "reads that fail do not prove that the processes are gone");
    failing = false;
    await delay(1_500);
    assert.equal(monitored(), true, "a running process keeps the records");

    if (ending === "a later search") assert.equal(await terminatePosixProcessesByMarker(marker), true);
    else helper.kill("SIGKILL");
    await exited;
    assert.equal(await monitorStopped(), true, `the records are released after ${ending}`);
  }
});

test("a failed marker search is released even if a shutdown sweep retried it and failed too", {
  skip: process.platform === "win32",
  timeout: 60_000,
}, async (t) => {
  assert.equal(await monitorStopped(), true, "no earlier test left a boundary behind");
  let scans = 0;
  let failRetry!: (error: Error) => void;
  t.mock.method(PosixMarkerScanner.prototype, "snapshot", async () => {
    scans += 1;
    if (scans === 1) throw new Error("the search cannot read the process table");
    if (scans === 2) return new Promise((_, reject) => { failRetry = reject; });
    return { table: new Map(), markedProcessIds: new Map() };
  });

  const search = terminatePosixProcessesByMarker(randomUUID());
  // The search registered its boundary last.
  const sweep = () => terminatePosixProcessBoundaries().at(-1);
  const first = sweep();
  let retry: Promise<boolean> | undefined;
  // Sweep again as soon as the first attempt has ended, before its caller learns the result.
  const sweepAgain = (tries: number): void => {
    const attempt = sweep();
    if (attempt !== first) retry = attempt;
    else if (tries > 0) queueMicrotask(() => sweepAgain(tries - 1));
  };
  queueMicrotask(() => sweepAgain(1_000));
  assert.equal(await search, false);
  assert.ok(retry, "the sweep retried before the search returned");
  failRetry(new Error("the sweep cannot read the process table"));
  assert.equal(await retry, false);
  assert.equal(await monitorStopped(), true, "the record is released once scans succeed");
});

test("session disposal reaps a grandchild that creates a new POSIX session and its descendant", {
  skip: process.platform === "win32",
  timeout: 15_000,
}, async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "wollipog-escaped-provider-"));
  t.after(async () => { await fs.rm(dir, { recursive: true, force: true }); });
  const ready = path.join(dir, "ready.json");
  const leafScript = path.join(dir, "leaf.cjs");
  const escapedScript = path.join(dir, "escaped.cjs");
  const providerScript = path.join(dir, "provider.cjs");
  await fs.writeFile(leafScript, "setInterval(() => {}, 1000);\n", "utf8");
  await fs.writeFile(escapedScript, [
    'const { spawn } = require("node:child_process");',
    'const fs = require("node:fs");',
    `const leaf = spawn(process.execPath, [${JSON.stringify(leafScript)}], { stdio: "ignore" });`,
    `fs.writeFileSync(${JSON.stringify(ready)}, JSON.stringify({ escaped: process.pid, leaf: leaf.pid }));`,
    "setInterval(() => {}, 1000);",
  ].join("\n"), "utf8");
  await fs.writeFile(providerScript, [
    'const { spawn } = require("node:child_process");',
    `spawn(process.execPath, [${JSON.stringify(escapedScript)}], { detached: true, stdio: "ignore" }).unref();`,
    "setInterval(() => {}, 1000);",
  ].join("\n"), "utf8");

  const child = spawnAgent({ command: process.execPath, args: [providerScript], cwd: dir, windowsShell: false });
  child.stdin.end();
  let pids: { escaped: number; leaf: number } | undefined;
  for (let attempt = 0; attempt < 100 && !pids; attempt++) {
    try { pids = JSON.parse(await fs.readFile(ready, "utf8")) as typeof pids; }
    catch { await new Promise((resolve) => setTimeout(resolve, 25)); }
  }
  assert.ok(pids, "escaped provider fixture became ready");
  const identities = await Promise.all([pids.escaped, pids.leaf].map(captureLiveProcess));
  assert.ok(identities.every(Boolean), "both owned descendants are running before disposal");
  killTree(child);
  assert.equal(await waitForPendingKills(8_000), true);
  for (const identity of identities) {
    assert.equal(await waitForOriginalProcessToStop(identity!), undefined, `owned pid ${identity!.pid} stopped`);
  }
});

test("termination rescans the exact marker for a helper forked by a SIGTERM handler", {
  skip: process.platform === "win32",
  timeout: 25_000,
}, async (t) => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "wollipog-term-handler-escape-"));
  const ready = path.join(dir, "ready.json");
  const providerReady = path.join(dir, "provider-ready");
  const helperReady = path.join(dir, "helper-ready");
  const helperScript = path.join(dir, "helper.cjs");
  const providerScript = path.join(dir, "provider.cjs");
  let helperPid: number | undefined;
  let helperIdentity: PosixProcessIdentity | undefined;
  let child: AgentProcess | undefined;
  t.after(async () => {
    await runFixtureCleanup([
      ["provider tree termination", () => { if (child) killTree(child); }],
      ["provider tree drain", async () => { if (child) await waitForPendingKills(8_000); }],
      ["helper termination", () => terminateOriginalProcess(helperIdentity)],
      ["temporary directory removal", () => fs.rm(dir, { recursive: true, force: true })],
    ], (message) => t.diagnostic(message));
  });
  await fs.writeFile(helperScript, [
    'const fs = require("node:fs");',
    // Pin the formerly flaky ordering: cleanup may win before the helper runs its readiness code.
    // A blocked JS thread still receives the default OS SIGTERM action.
    'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0);',
    `fs.writeFileSync(${JSON.stringify(helperReady)}, "ready");`,
    "setInterval(() => {}, 1000);",
  ].join("\n"), "utf8");
  await fs.writeFile(providerScript, [
    'const { spawn } = require("node:child_process");',
    'const fs = require("node:fs");',
    "let stopping = false;",
    'process.on("SIGTERM", () => {',
    "  if (stopping) return;",
    "  stopping = true;",
    `  const helper = spawn(process.execPath, [${JSON.stringify(helperScript)}], { detached: true, stdio: "ignore" });`,
    '  helper.on("error", (error) => { console.error(error); process.exit(1); });',
    '  helper.on("spawn", () => {',
    `    fs.writeFileSync(${JSON.stringify(ready)}, JSON.stringify({ pid: helper.pid }));`,
    "    helper.unref();",
    "    process.exit(0);",
    "  });",
    "});",
    `fs.writeFileSync(${JSON.stringify(providerReady)}, "ready");`,
    "setInterval(() => {}, 1000);",
  ].join("\n"), "utf8");

  child = spawnAgent({
    command: process.execPath,
    args: [providerScript],
    cwd: dir,
    windowsShell: false,
    descendantOwner: {},
  });
  let providerOutput = "";
  child.stderr.on("data", (chunk: unknown) => { providerOutput = (providerOutput + String(chunk)).slice(-4_096); });
  child.stdin.end();
  const providerDeadline = Date.now() + 5_000;
  while (Date.now() < providerDeadline) {
    try { await fs.access(providerReady); break; }
    catch { await new Promise((resolve) => setTimeout(resolve, 25)); }
  }
  assert.equal(await fs.access(providerReady).then(() => true, () => false), true,
    `provider never installed its SIGTERM handler; pid=${child.pid}; stderr=${providerOutput}`);
  killTree(child);
  const helperDeadline = Date.now() + 5_000;
  while (Date.now() < helperDeadline && !helperPid) {
    try { helperPid = (JSON.parse(await fs.readFile(ready, "utf8")) as { pid: number }).pid; }
    catch { await new Promise((resolve) => setTimeout(resolve, 25)); }
  }
  assert.ok(Number.isSafeInteger(helperPid) && helperPid! > 0,
    `SIGTERM handler did not report a successful detached spawn; provider=${child.pid}; stderr=${providerOutput}`);
  // The marker rescan may stop this helper before the test can capture its identity.
  helperIdentity = await captureLiveProcess(helperPid!);
  assert.equal(await waitForPendingKills(8_000), true);
  if (helperIdentity) {
    assert.equal(await waitForOriginalProcessToStop(helperIdentity), undefined, "final marker rescan stops the helper");
  }
  await assert.rejects(fs.access(helperReady), /ENOENT/, "helper reaped without executing readiness code");
});

test("buildWslArgs always scrubs runner credentials in-distro and never places agent env values in argv", () => {
  const args = buildWslArgs("Ubuntu", "/home/me/repo", "/tmp/x.pgid", {
    command: "claude",
    args: ["-p", "--verbose"],
    cwd: "/home/me/repo",
    env: { CLAUDE_CODE_OAUTH_TOKEN: "tok-123", HTTP_PROXY: "http://p:8080" },
    context: { kind: "wsl", distro: "Ubuntu" },
    scrubInheritedEnv: ["ANTHROPIC_API_KEY"],
  });
  // Riding --exec: env prefix must come after the positional wrapper params (sh, pidfile).
  const i = args.indexOf("/tmp/x.pgid");
  assert.ok(i > 0);
  const inner = args.slice(i + 1);
  const command = inner.indexOf("claude");
  assert.ok(command > 0);
  assert.equal(inner[0], "env");
  const unsetNames = inner.slice(1, command).filter((_, index) => index % 2 === 1);
  assert.ok(unsetNames.includes("RUNNER_TOKEN"));
  assert.ok(unsetNames.includes("RUNNER_TOKEN_FILE"));
  assert.ok(unsetNames.includes("ANTHROPIC_API_KEY"));
  assert.deepEqual(inner.slice(command), ["claude", "-p", "--verbose"]);
  assert.equal(args.join(" ").includes("tok-123"), false);
  assert.equal(args.join(" ").includes("http://p:8080"), false);
});

test("buildWslArgs without driver-specific scrub still unsets runner-only environment", () => {
  const args = buildWslArgs("Ubuntu", "/home/me/repo", "/tmp/x.pgid", {
    command: "codex",
    args: ["exec"],
    cwd: "/home/me/repo",
    context: { kind: "wsl", distro: "Ubuntu" },
  });
  const i = args.indexOf("/tmp/x.pgid");
  const inner = args.slice(i + 1);
  const command = inner.indexOf("codex");
  assert.ok(command > 0);
  const unsetNames = inner.slice(1, command).filter((_, index) => index % 2 === 1);
  assert.ok(unsetNames.includes("RUNNER_TOKEN"));
  assert.ok(unsetNames.includes("RUNNER_TOKEN_FILE"));
  assert.deepEqual(inner.slice(command), ["codex", "exec"]);
});

test("waitForPendingKills drains kill work registered by an earlier pending operation", async () => {
  let releaseFirst!: () => void;
  let secondFinished = false;
  const first = new Promise<void>((resolve) => { releaseFirst = resolve; });
  trackPendingKill(first.then(() => {
    trackPendingKill(new Promise<void>((resolve) => {
      setTimeout(() => {
        secondFinished = true;
        resolve();
      }, 10);
    }));
  }));

  const waiting = waitForPendingKills(1_000);
  releaseFirst();
  assert.equal(await waiting, true);
  assert.equal(secondFinished, true);
});

test("waitForPendingKills reports a deadline with process trees still pending", async () => {
  let release!: () => void;
  trackPendingKill(new Promise<void>((resolve) => { release = resolve; }));
  assert.equal(await waitForPendingKills(5), false);
  release();
  assert.equal(await waitForPendingKills(1_000), true, "later shutdown tests see a drained registry");
});

test("waitForPendingKills consumes an incomplete result instead of poisoning later drains", async () => {
  trackPendingKill(Promise.resolve(false));
  assert.equal(await waitForPendingKills(1_000), false);
  trackPendingKill(Promise.resolve());
  assert.equal(await waitForPendingKills(1_000), true);
});

test("POSIX kill completion waits for close after SIGKILL delivery", {
  skip: process.platform === "win32",
}, async () => {
  const signals: Array<NodeJS.Signals | number | undefined> = [];
  const child = Object.assign(new EventEmitter(), {
    pid: 2_147_483_647,
    kill: (signal?: NodeJS.Signals | number) => { signals.push(signal); return true; },
  }) as unknown as AgentProcess;
  killTree(child);
  child.emit("exit", 0, null);
  assert.equal(await waitForPendingKills(3_000), false,
    "signal delivery and the exit event are not proof that Node closed process resources");
  assert.deepEqual(signals, ["SIGTERM", "SIGKILL"]);
  child.emit("close", 0, null);
  assert.equal(await waitForPendingKills(1_000), true);
});

test("POSIX kill completion settles when close was already observed", {
  skip: process.platform === "win32",
}, async () => {
  const signals: Array<NodeJS.Signals | number | undefined> = [];
  const child = Object.assign(new EventEmitter(), {
    pid: 2_147_483_647,
    closeObserved: true,
    exitCode: 0,
    signalCode: null,
    kill: (signal?: NodeJS.Signals | number) => { signals.push(signal); return true; },
  }) as unknown as AgentProcess;
  killTree(child);
  assert.equal(await waitForPendingKills(1_000), true,
    "a close event observed before cleanup cannot leave a permanent pending kill");
  assert.deepEqual(signals, [], "an already-closed PID is not safe to signal after possible reuse");
});

test("spawnAgent rejects a synthetic WSL bwrap boundary before process construction", () => {
  assert.throws(() => spawnAgent({
    command: "/usr/bin/agent",
    args: ["--prompt", "two words"],
    cwd: "/home/me/alias",
    context: { kind: "wsl", distro: "Ubuntu" },
    isolation: { backend: "bwrap", command: "/usr/bin/bwrap", args: [], network: "deny" },
  }), /cannot hold target-local no-follow path handles/);
});

test("Direct WSL bridge binds broker-provisioned private files and launches only the target-local helper sibling", () => {
  const bridge = {
    protocolVersion: 1 as const, distro: "Ubuntu", nodeRuntime: "/usr/bin/node",
    helperPath: "/usr/local/lib/wollipog/wsl-agent-control-v1.mjs" as const,
    sessionId: "session-a", token: "never-in-argv", tokenFile: "C:\\state\\session-a.token",
    readyFile: "C:\\state\\session-a.ready", cpUrl: "http://127.0.0.1:4317",
    socketPath: "/tmp/wlp-test/control.sock",
    safeLauncherProtocolVersion: 1 as const, bwrapRuntime: "/usr/bin/bwrap",
    socketDirectory: { path: "/var/lib/wollipog-wsl-launcher/session/relay", identity: "1:2:3" },
  };
  const relayArgs = buildWslAgentControlRelayArgs(bridge);
  assert.deepEqual(relayArgs.slice(0, 7), ["-d", "Ubuntu", "--cd", "/", "--exec",
    WSL_BWRAP_LAUNCHER_PATH, "relay"]);
  assert.ok(relayArgs.includes("/var/lib/wollipog-wsl-launcher/session/relay"));
  assert.ok(relayArgs.includes("1:2:3"));
  assert.ok(relayArgs.includes("/usr/bin/node"));
  assert.ok(relayArgs.includes("/usr/local/lib/wollipog/wsl-agent-control-v1.mjs"));
  assert.ok(relayArgs.includes("control.sock"));
  assert.equal(relayArgs.join(" ").includes(bridge.token), false, "relay argv never receives the credential");
});

test("Direct WSL provider invocations use collision-free bounded pidfiles", () => {
  const directory = "/var/lib/wollipog-wsl-launcher/session/relay";
  const first = wslProviderPidfile(directory);
  const second = wslProviderPidfile(directory);
  assert.notEqual(first, second);
  for (const value of [first, second]) {
    assert.match(value, /^\/var\/lib\/wollipog-wsl-launcher\/session\/relay\/provider-[a-f0-9]{32}\.pgid$/u);
  }
});
