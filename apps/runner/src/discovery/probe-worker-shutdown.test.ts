import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { waitForPendingKills } from "../spawn.js";
import { shutdownDiscoveryProbes } from "./probes.js";
import { run } from "./resolve.js";

// Shutdown is permanent for a process, so this file holds one test.
test("shutdown cancels a running probe, ends its tree within the pending-kill drain, and refuses new ones",
  { skip: process.platform === "win32" && "POSIX process trees only", timeout: 30_000 }, async (t) => {
    const directory = mkdtempSync(join(tmpdir(), "wollipog-probe-shutdown-"));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const pids = join(directory, "pids.json");
    let proof: Promise<boolean> | undefined;
    const pending = run(process.execPath, ["-e", `
      const { spawn } = require("node:child_process");
      const { writeFileSync, renameSync } = require("node:fs");
      process.on("SIGTERM", () => {});
      const helper = spawn(process.execPath, ["-e", "process.on('SIGTERM',()=>{});setTimeout(()=>{},60000)"], { detached: true, stdio: "ignore" });
      writeFileSync(process.env.PIDS + ".tmp", JSON.stringify([process.pid, helper.pid]));
      renameSync(process.env.PIDS + ".tmp", process.env.PIDS);
      setTimeout(() => {}, 60000);`], {
      timeoutMs: 60_000, trackDescendants: true, env: { PIDS: pids }, onProcess: (value) => { proof = value; } });
    for (const deadline = performance.now() + 15_000; !existsSync(pids); await delay(20)) {
      assert.ok(performance.now() < deadline, "the probe never started");
    }

    shutdownDiscoveryProbes();
    assert.equal(await waitForPendingKills(15_000), true, "the daemon can prove the drain finished");
    for (const pid of JSON.parse(readFileSync(pids, "utf8")) as number[]) {
      assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
    }
    const result = await pending;
    assert.equal(result.errorCode, "ECANCELED");
    assert.equal(result.timedOut, undefined, "cancellation is not a timeout");
    assert.equal(result.probe?.outcome, "cancelled");
    assert.equal(await proof, true);

    const launched = join(directory, "launched");
    const late = await run(process.execPath, ["-e", `require("node:fs").writeFileSync(${JSON.stringify(launched)}, "")`], {
      timeoutMs: 5_000, trackDescendants: true });
    assert.equal(late.errorCode, "ECANCELED");
    assert.equal(existsSync(launched), false);
  });
