import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { test } from "node:test";
import { endWindowsLaunches, endWindowsLaunchesScript } from "./windows-launched-process.js";

test("a launched process is ended only if its creation time matches", { skip: process.platform !== "win32", timeout: 60_000 }, async (t) => {
  const from = Date.now();
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  const to = Date.now();
  const exited = once(child, "exit");
  t.after(() => { child.kill(); });
  const pid = child.pid!;
  // As if Windows had given the ID of a process launched a minute earlier or later to this one.
  assert.equal(await endWindowsLaunches([{ pid, from: from - 60_000, to: to - 60_000 }]), false);
  assert.equal(await endWindowsLaunches([{ pid, from: from + 60_000, to: to + 60_000 }]), false);
  assert.equal(child.exitCode ?? child.signalCode, null, "another process with the same ID is left alone");
  assert.equal(await endWindowsLaunches([{ pid, from, to }]), true);
  await exited;
  assert.equal(await endWindowsLaunches([{ pid, from, to }]), true, "one that is already gone needs nothing");
});

test("the handle is opened before the creation time is compared, and nothing is ended by ID", () => {
  const script = endWindowsLaunchesScript([{ pid: 4_242, from: 1_700_000_000_000, to: 1_700_000_000_005 }]);
  assert.match(script, /^End-Launch 4242 1699999999900 1700000000105$/mu);
  const steps = ["$Process.Handle", "$Process.StartTime", "$At -lt $From", "$Process.Kill()"].map((step) => script.indexOf(step));
  assert.ok(steps.every((at, index) => at > (steps[index - 1] ?? 0)), steps.join());
  assert.doesNotMatch(script, /taskkill|Stop-Process/u);
});

test("nothing to end needs no helper process", async () => {
  assert.equal(await endWindowsLaunches([]), true);
});
