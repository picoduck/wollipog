import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { delimiter, dirname } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { endWindowsLaunches, endWindowsLaunchesScript, windowsPowerShellPath } from "./windows-launched-process.js";

test("a launched process is ended only if its creation time matches", { skip: process.platform !== "win32", timeout: 60_000 }, async (t) => {
  const from = Date.now();
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  const to = Date.now();
  const exited = once(child, "exit");
  t.after(() => { child.kill(); });
  const pid = child.pid!;
  // As if Windows had given the ID of a process launched a minute earlier or later to this one.
  assert.deepEqual([...await endWindowsLaunches([{ pid, from: from - 60_000, to: to - 60_000 }])], [pid]);
  assert.deepEqual([...await endWindowsLaunches([{ pid, from: from + 60_000, to: to + 60_000 }])], [pid]);
  assert.equal(child.exitCode ?? child.signalCode, null, "another process with the same ID is left alone");
  // Nor does it take a search path to find PowerShell.
  const path = process.env.PATH;
  process.env.PATH = path!.split(delimiter).filter((entry) => entry.replace(/\\+$/u, "").toLowerCase() !== dirname(windowsPowerShellPath()).toLowerCase()).join(delimiter);
  t.after(() => { process.env.PATH = path; });
  assert.deepEqual([...await endWindowsLaunches([{ pid, from, to }])], []);
  await exited;
  assert.deepEqual([...await endWindowsLaunches([{ pid, from, to }])], [], "one that is already gone needs nothing");
});

// The clocks behind the two times differ by up to a tick each, which a test cannot bring about. So the
// launch is placed around the creation time that Windows itself reports.
test("a process that seems to be created just after its launch still belongs to it", { skip: process.platform !== "win32", timeout: 60_000 }, async (t) => {
  for (const [offset, ended] of [[50, true], [-50, true], [1_000, false], [-1_000, false]] as const) {
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    t.after(() => { child.kill(); });
    const pid = child.pid!;
    const { stdout } = await promisify(execFile)(windowsPowerShellPath(), ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command",
      `[long][Math]::Floor(((Get-Process -Id ${pid}).StartTime.ToUniversalTime() - [DateTime]::new(1970, 1, 1)).TotalMilliseconds)`]);
    const at = Number(stdout.trim()) - offset;
    assert.ok(at > 0, stdout);
    assert.deepEqual([...await endWindowsLaunches([{ pid, from: at, to: at }])], ended ? [] : [pid], `created ${offset} ms after its launch`);
    if (!ended) assert.equal(child.exitCode ?? child.signalCode, null, "left alone");
  }
});

test("the handle is opened before the creation time is compared, and nothing is ended by ID", () => {
  const script = endWindowsLaunchesScript([{ pid: 4_242, from: 1_700_000_000_000, to: 1_700_000_000_005 }]);
  assert.match(script, /^End-Launch 4242 1699999999900 1700000000105$/mu);
  const steps = ["$Process.Handle", "$Process.StartTime", "$At -lt $From -or $At -gt $To", "$Process.Kill()"].map((step) => script.indexOf(step));
  assert.ok(steps.every((at, index) => at > (steps[index - 1] ?? 0)), steps.join());
  assert.doesNotMatch(script, /taskkill|Stop-Process/u);
});

test("a cleanup that could not run proves nothing", { skip: process.platform === "win32" && "PowerShell exists there" }, async () => {
  const launches = [{ pid: 4_242, from: 1, to: 2 }, { pid: 4_243, from: 1, to: 2 }];
  assert.deepEqual([...await endWindowsLaunches(launches)], [4_242, 4_243]);
});

test("nothing to end needs no helper process", async () => {
  assert.equal((await endWindowsLaunches([])).size, 0);
});
