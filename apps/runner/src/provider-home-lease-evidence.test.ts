import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  currentLeaseProcessEvidence, currentProviderHomeRunnerMarker, isLeaseProcessEvidence, linuxLeaseProcessProbe,
  PROVIDER_HOME_RUNNER_MARKER_ENV, proveLeaseAbandoned, proveLeaseAbandonedAsync, providerHomeRunnerMarker, type LeaseProcessProbe,
} from "./provider-home-lease-evidence.js";

const BOOT = "0a1b2c3d-4e5f-4a6b-8c7d-8e9fa0b1c2d3";
const OTHER_BOOT = "1a1b2c3d-4e5f-4a6b-8c7d-8e9fa0b1c2d3";
const MARKER = "0123456789abcdef0123456789abcdef";
const OTHER_MARKER = "fedcba9876543210fedcba9876543210";
const UID = 1000;

function fakeProc(t: { after: (fn: () => void) => void }) {
  const root = mkdtempSync(join(tmpdir(), "wollipog-lease-evidence-proc-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "sys/kernel/random"), { recursive: true });
  writeFileSync(join(root, "sys/kernel/random/boot_id"), `${BOOT}\n`);
  const add = (pid: number, options: { uid?: [number, number]; env?: string[]; start?: string; command?: string; environ?: "directory"; stat?: "directory"; state?: string; ppid?: number; flags?: number }) => {
    const dir = join(root, String(pid));
    mkdirSync(dir);
    const [real, effective] = options.uid ?? [UID, UID];
    writeFileSync(join(dir, "status"), `Name:\tx\nUid:\t${real}\t${effective}\t${effective}\t${effective}\n`);
    const fields = [options.state ?? "S", String(options.ppid ?? 1), "0", "0", "0", "0", String(options.flags ?? 0), ...Array.from({ length: 12 }, () => "0"), options.start ?? "4242", "0"];
    if (options.stat === "directory") mkdirSync(join(dir, "stat"));
    else writeFileSync(join(dir, "stat"), `${pid} (${options.command ?? "node"}) ${fields.join(" ")}\n`);
    if (options.environ === "directory") mkdirSync(join(dir, "environ"));
    else writeFileSync(join(dir, "environ"), Buffer.from((options.env ?? []).map((entry) => `${entry}\0`).join("")));
  };
  return { root, add };
}

test("the Linux probe reads the boot, start times with spaced command names, and marked processes", { skip: process.platform !== "linux" }, (t) => {
  const proc = fakeProc(t);
  proc.add(101, { start: "777", command: "node (runner) x" });
  proc.add(201, { env: ["PATH=/bin", `${PROVIDER_HOME_RUNNER_MARKER_ENV}=${MARKER}`] });
  proc.add(202, { env: [`${PROVIDER_HOME_RUNNER_MARKER_ENV}=${OTHER_MARKER}`] });
  proc.add(203, { env: [`${PROVIDER_HOME_RUNNER_MARKER_ENV}=${MARKER}`], uid: [0, 0] });
  proc.add(204, { uid: [UID, 0] });
  proc.add(205, { environ: "directory" });
  proc.add(206, { environ: "directory", state: "Z" });
  proc.add(207, { environ: "directory", ppid: 208 });
  proc.add(208, { environ: "directory", ppid: 300 });
  proc.add(209, { environ: "directory", ppid: 999 });
  proc.add(300, { env: [`${PROVIDER_HOME_RUNNER_MARKER_ENV}=${MARKER}`] });
  const probe = linuxLeaseProcessProbe(proc.root, UID, 300)!;
  assert.equal(probe.bootId(), BOOT);
  assert.equal(probe.startTime(101), "777");
  assert.equal(probe.startTime(999), null, "a missing process has no start time");
  assert.deepEqual(probe.scan(MARKER, "100"), {
    marked: [201],
    // A set-id process (204) keeps our real uid but hides its environment, and a non-dumpable one
    // (205) hides it too: hidden is never unmarked. Skipped: another user's process (203), a zombie
    // (206), descendants of the scanning runner (207, 208), and the scanner itself (300). A process
    // whose ancestry cannot be read (209) stays uninspectable.
    uninspectable: [204, 205, 209],
  });
  assert.deepEqual(probe.scan(MARKER, "5000"), { marked: [201], uninspectable: [] },
    "processes that started before the recorded runner cannot descend from it");
});

test("a process whose stat and environment both fail to read stays uninspectable unless it exited", { skip: process.platform !== "linux" }, (t) => {
  const proc = fakeProc(t);
  // An I/O or permission failure (here EISDIR) is not proof of exit: only ENOENT/ESRCH is.
  proc.add(210, { environ: "directory", stat: "directory" });
  const probe = linuxLeaseProcessProbe(proc.root, UID, 300)!;
  assert.deepEqual(probe.scan(MARKER, "1"), { marked: [], uninspectable: [210] });
  rmSync(join(proc.root, "210"), { recursive: true });
  assert.deepEqual(probe.scan(MARKER, "1"), { marked: [], uninspectable: [] }, "an exited process is no survivor");
});

test("legacy admin diagnostics exclude zombies and older unreadable processes but inspect their live descendants", { skip: process.platform !== "linux" }, (t) => {
  const proc = fakeProc(t);
  proc.add(401, { start: "99", environ: "directory", command: "older login" });
  proc.add(402, { start: "101", state: "Z", env: [`${PROVIDER_HOME_RUNNER_MARKER_ENV}=${MARKER}`] });
  proc.add(403, { start: "102", ppid: 402, env: [`${PROVIDER_HOME_RUNNER_MARKER_ENV}=${MARKER}`], command: "survivor" });
  proc.add(404, { start: "103", environ: "directory", command: "sshd" });
  const result = linuxLeaseProcessProbe(proc.root, UID, 300)!.scan(MARKER, "100", true, true);
  assert.deepEqual(result.marked, [403]);
  assert.deepEqual(result.uninspectable, [404]);
  assert.deepEqual(result.blockers, [
    { pid: 403, startTime: "102", command: "survivor", reason: "marked" },
    { pid: 404, startTime: "103", command: "sshd", reason: "uninspectable" },
  ]);
});

test("fallback diagnostics identify the observed process without its command or environment", { skip: process.platform !== "linux" }, (t) => {
  const proc = fakeProc(t);
  proc.add(210, { environ: "directory", start: "999", command: "private command" });
  const probe = linuxLeaseProcessProbe(proc.root, UID, 300)!;
  const result = proveLeaseAbandoned({ bootId: BOOT, startTime: "100", marker: MARKER }, 101, probe);
  assert.deepEqual(result, { proven: false, reason: "uninspectable", blockingProcess: {
    pid: 210, startTime: "999", kind: "uninspectable", cgroupMembership: "unavailable",
  } });
  assert.doesNotMatch(JSON.stringify(result), /private command|environ|marker|\/tmp/);
  rmSync(join(proc.root, "210"), { recursive: true });
  proc.add(210, { start: "1000", env: [`${PROVIDER_HOME_RUNNER_MARKER_ENV}=${MARKER}`, "SECRET=private"] });
  assert.deepEqual(proveLeaseAbandoned({ bootId: BOOT, startTime: "100", marker: MARKER }, 101, probe), {
    proven: false, reason: "marked_process", blockingProcess: { pid: 210, startTime: "1000", kind: "provider_descendant", cgroupMembership: "unavailable" },
  }, "a reused PID is reported with its observed start time");
});

test("boundary diagnostics report relative membership and omit a reused PID's membership", { skip: process.platform !== "linux" }, (t) => {
  const proc = fakeProc(t);
  const boundary = { kind: "linux-cgroup-v2" as const, bootId: BOOT, mountRoot: "/", cgroupPath: "private/unit/provider", inode: "123" };
  proc.add(210, { start: "999", command: "private command" });
  writeFileSync(join(proc.root, "210/cgroup"), "0::/private/unit/provider/leaf\n");
  const probe = linuxLeaseProcessProbe(proc.root, UID, 300)!;
  assert.deepEqual(probe.boundaryMember!(boundary), { pid: 210, startTime: "999", kind: "boundary_member", cgroupMembership: "recorded_boundary" });
  assert.equal(probe.membership!(210, "999", boundary), "recorded_boundary");
  assert.equal(probe.membership!(210, "1000", boundary), "unavailable", "a different start time is never the observed process");
  writeFileSync(join(proc.root, "210/cgroup"), "0::/private/unrelated\n");
  assert.equal(probe.membership!(210, "999", boundary), "outside_recorded_boundary");
  assert.equal(probe.boundaryMember!(boundary), undefined);
});

test("a PID reused during fallback inspection never reports the previous identity's start time", { skip: process.platform !== "linux" }, (t) => {
  const proc = fakeProc(t);
  proc.add(210, { start: "999", env: [`${PROVIDER_HOME_RUNNER_MARKER_ENV}=${MARKER}`] });
  let replaced = false;
  const probe = linuxLeaseProcessProbe(proc.root, UID, 300, { afterInspection: pid => {
    if (pid !== 210 || replaced) return;
    replaced = true;
    rmSync(join(proc.root, "210"), { recursive: true });
    proc.add(210, { start: "1000" });
  } })!;
  const result = proveLeaseAbandoned({ bootId: BOOT, startTime: "100", marker: MARKER }, 101, probe);
  assert.deepEqual(result, { proven: false, reason: "marked_process", blockingProcess: {
    pid: 210, kind: "provider_descendant", cgroupMembership: "unavailable",
  } }, "the observed marker still refuses ownership, but its raced start time is omitted");
});

test("fallback diagnostics recheck only the reported blocker, preferring marked work to uninspectable processes", { skip: process.platform !== "linux" }, (t) => {
  const proc = fakeProc(t);
  proc.add(210, { start: "999", environ: "directory" });
  proc.add(211, { start: "1000", env: [`${PROVIDER_HOME_RUNNER_MARKER_ENV}=${MARKER}`] });
  proc.add(212, { start: "1001" });
  proc.add(213, { start: "1002", env: [`${PROVIDER_HOME_RUNNER_MARKER_ENV}=${MARKER}`] });
  const rechecked: number[] = [];
  const probe = linuxLeaseProcessProbe(proc.root, UID, 300, { afterInspection: pid => { rechecked.push(pid); } })!;
  assert.deepEqual(probe.scan(MARKER, "100", true), {
    marked: [211, 213], uninspectable: [210], blockingProcess: {
      pid: 211, startTime: "1000", kind: "provider_descendant", cgroupMembership: "unavailable",
    },
  });
  assert.deepEqual(rechecked, [211], "only the reported process incurs the extra diagnostic identity read");
});

test("a marked process forked after the listing by a listed process that then exits is still found", { skip: process.platform !== "linux" }, (t) => {
  const proc = fakeProc(t);
  proc.add(220, { env: [`${PROVIDER_HOME_RUNNER_MARKER_ENV}=${MARKER}`] });
  const probe = linuxLeaseProcessProbe(proc.root, UID, 300, {
    afterListing: (round) => {
      if (round !== 0) return;
      // The listed parent forks a marked child and exits before it is read.
      rmSync(join(proc.root, "220"), { recursive: true });
      proc.add(221, { env: [`${PROVIDER_HOME_RUNNER_MARKER_ENV}=${MARKER}`], ppid: 1 });
    },
  })!;
  assert.deepEqual(probe.scan(MARKER, "1"), { marked: [221], uninspectable: [] });
  // Two generations in a row: each listed process forks and exits before its identity is read, so
  // no listing ever reads a vanished parent; the vanished entries keep the table unsettled.
  rmSync(join(proc.root, "221"), { recursive: true });
  proc.add(230, { env: [`${PROVIDER_HOME_RUNNER_MARKER_ENV}=${MARKER}`] });
  const chained = linuxLeaseProcessProbe(proc.root, UID, 300, {
    afterListing: (round) => {
      if (round > 1) return;
      rmSync(join(proc.root, String(230 + round)), { recursive: true });
      proc.add(231 + round, { env: [`${PROVIDER_HOME_RUNNER_MARKER_ENV}=${MARKER}`] });
    },
  })!;
  assert.deepEqual(chained.scan(MARKER, "1"), { marked: [232], uninspectable: [] });
  rmSync(join(proc.root, "232"), { recursive: true });
  let next = 400;
  const churning = linuxLeaseProcessProbe(proc.root, UID, 300, { afterListing: () => { proc.add(next++, {}); } })!;
  assert.deepEqual(churning.scan(MARKER, "1"), { marked: [], uninspectable: [-1] }, "a process table that never settles proves nothing");
  proc.add(240, { env: [`${PROVIDER_HOME_RUNNER_MARKER_ENV}=${MARKER}`] });
  assert.deepEqual(churning.scan(MARKER, "1"), { marked: [240], uninspectable: [-1] },
    "a marked process seen while the table churns is still reported");
});

test("the real procfs probe finds a live marked process and stops finding it once it exits", { skip: process.platform !== "linux" }, async (t) => {
  const marker = randomBytes(16).toString("hex");
  const child = spawn("sleep", ["30"], { env: { ...process.env, [PROVIDER_HOME_RUNNER_MARKER_ENV]: marker }, stdio: "ignore" });
  t.after(() => { child.kill("SIGKILL"); });
  await once(child, "spawn");
  const probe = linuxLeaseProcessProbe()!;
  assert.match(probe.bootId(), /^[0-9a-f-]{36}$/u);
  assert.match(probe.startTime(process.pid) ?? "", /^[1-9][0-9]*$/u);
  assert.ok(probe.scan(marker, "1").marked.includes(child.pid!), "the marked child is found");
  assert.equal(proveLeaseAbandoned({ bootId: probe.bootId(), startTime: "1", marker }, 2_147_483_646, probe).proven, false);
  child.kill("SIGKILL");
  await once(child, "exit");
  assert.ok(!probe.scan(marker, "1").marked.includes(child.pid!), "an exited process no longer carries the marker");
});

test("this runner's evidence needs a probe, a valid marker, and its own start time", () => {
  const probe: LeaseProcessProbe = { bootId: () => BOOT, startTime: (pid) => pid === 101 ? "777" : null, scan: () => ({ marked: [], uninspectable: [] }) };
  assert.deepEqual(currentLeaseProcessEvidence(probe, 101, MARKER), { bootId: BOOT, startTime: "777", marker: MARKER });
  assert.equal(currentLeaseProcessEvidence(undefined, 101, MARKER), undefined, "no probe, no evidence (other platforms)");
  assert.equal(currentLeaseProcessEvidence(probe, 101, undefined), undefined, "no marker, no evidence");
  assert.equal(currentLeaseProcessEvidence(probe, 101, "not-a-marker"), undefined);
  assert.equal(currentLeaseProcessEvidence(probe, 102, MARKER), undefined, "an unknown process records nothing");
  assert.equal(currentLeaseProcessEvidence({ ...probe, bootId: () => { throw new Error("no boot id"); } }, 101, MARKER), undefined);
  assert.ok(isLeaseProcessEvidence({ bootId: BOOT, startTime: "777", marker: MARKER }));
  for (const bad of [null, [], { bootId: BOOT, startTime: "777" }, { bootId: "x", startTime: "777", marker: MARKER },
    { bootId: BOOT, startTime: "0", marker: MARKER }, { bootId: BOOT, startTime: "777", marker: MARKER, extra: 1 }]) {
    assert.equal(isLeaseProcessEvidence(bad), false, JSON.stringify(bad));
  }
});

test("abandonment is proved by a reboot or a clean same-boot scan, never by a dead PID alone", () => {
  const evidence = { bootId: BOOT, startTime: "777", marker: MARKER };
  const probe = (overrides: Partial<LeaseProcessProbe> = {}): LeaseProcessProbe => ({
    bootId: () => BOOT, startTime: () => null, scan: () => ({ marked: [], uninspectable: [] }), ...overrides,
  });
  assert.deepEqual(proveLeaseAbandoned(evidence, 101, probe({ bootId: () => OTHER_BOOT, startTime: () => "777" })),
    { proven: true, proof: "reboot" }, "a new boot ends every process of the old one");
  assert.deepEqual(proveLeaseAbandoned(evidence, 101, probe()), { proven: true, proof: "process_scan" });
  assert.deepEqual(proveLeaseAbandoned(evidence, 101, probe({ startTime: () => "777" })), { proven: false, reason: "runner_alive" });
  assert.deepEqual(proveLeaseAbandoned(evidence, 101, probe({ startTime: () => "778" })), { proven: true, proof: "process_scan" },
    "a reused PID with another start time is not the recorded runner");
  assert.deepEqual(proveLeaseAbandoned(evidence, 101, probe({ scan: () => ({ marked: [5], uninspectable: [] }) })),
    { proven: false, reason: "marked_process" }, "a surviving descendant blocks the handoff");
  assert.deepEqual(proveLeaseAbandoned(evidence, 101, probe({ scan: () => ({ marked: [], uninspectable: [6] }) })),
    { proven: false, reason: "uninspectable" });
  assert.deepEqual(proveLeaseAbandoned(evidence, 101, probe({ scan: () => { throw new Error("EACCES"); } })),
    { proven: false, reason: "uninspectable" });
  assert.deepEqual(proveLeaseAbandoned(evidence, 101, undefined), { proven: false, reason: "uninspectable" });
  let checks = 0;
  assert.deepEqual(proveLeaseAbandoned(evidence, 101, probe({ startTime: () => (++checks === 2 ? "777" : null) })),
    { proven: false, reason: "runner_alive" }, "the recorded runner is checked again after the scan");
});

test("the runner marker is created once and replaces an inherited value in the environment", () => {
  const before = process.env[PROVIDER_HOME_RUNNER_MARKER_ENV];
  const first = currentProviderHomeRunnerMarker();
  try {
    if (!first) process.env[PROVIDER_HOME_RUNNER_MARKER_ENV] = OTHER_MARKER;
    const marker = providerHomeRunnerMarker();
    assert.match(marker, /^[0-9a-f]{32}$/u);
    assert.equal(providerHomeRunnerMarker(), marker);
    assert.equal(currentProviderHomeRunnerMarker(), marker);
    assert.equal(process.env[PROVIDER_HOME_RUNNER_MARKER_ENV], marker, "launches inherit this runner's marker, not a predecessor's");
    if (!first) assert.notEqual(marker, OTHER_MARKER);
  } finally {
    if (!first) {
      if (before === undefined) delete process.env[PROVIDER_HOME_RUNNER_MARKER_ENV];
      else process.env[PROVIDER_HOME_RUNNER_MARKER_ENV] = before;
    }
  }
});

test("versioned cgroup evidence proves replacement and PID reuse without scanning unrelated processes", () => {
  const containment = { kind: "linux-cgroup-v2" as const, bootId: BOOT, mountRoot: "/", cgroupPath: "runner/providers", inode: "1234" };
  const evidence = { version: 2 as const, bootId: BOOT, startTime: "777", marker: MARKER, containment };
  assert.equal(isLeaseProcessEvidence(evidence), true);
  assert.equal(Object.keys(evidence).length === 3, false, "old readers' exact three-key validator refuses this format");
  const probe: LeaseProcessProbe = { bootId: () => BOOT, startTime: () => "999", containment: (recorded) => {
    assert.deepEqual(recorded, containment); return "empty";
  }, scan: () => { throw new Error("unrelated SSH environment is unreadable and must not be scanned"); } };
  assert.deepEqual(proveLeaseAbandoned(evidence, 101, probe), { proven: true, proof: "linux_cgroup" });
  assert.deepEqual(proveLeaseAbandoned(evidence, 101, { ...probe, containment: () => "populated" }), { proven: false, reason: "boundary_populated" });
  assert.deepEqual(proveLeaseAbandoned(evidence, 101, { ...probe, containment: undefined }), { proven: false, reason: "boundary_unverifiable" });
  assert.deepEqual(proveLeaseAbandoned(evidence, 101, { ...probe, containment: () => "unverifiable" }), { proven: false, reason: "boundary_unverifiable" });
  assert.deepEqual(proveLeaseAbandoned(evidence, 101, { ...probe, containment: () => "unit_removed" }), { proven: true, proof: "linux_cgroup_unit_removed" });
  assert.deepEqual(proveLeaseAbandoned(evidence, 101, { ...probe, startTime: () => "777" }), { proven: false, reason: "runner_alive" });
  assert.deepEqual(proveLeaseAbandoned(evidence, 101, { ...probe, bootId: () => OTHER_BOOT, containment: () => { throw new Error("old boundary irrelevant after reboot"); } }),
    { proven: true, proof: "reboot" });
  let checks = 0;
  assert.deepEqual(proveLeaseAbandoned(evidence, 101, { ...probe, startTime: () => ++checks === 2 ? "777" : null }), { proven: false, reason: "runner_alive" });
  for (const bad of [ { ...evidence, version: 3 }, { ...evidence, containment: { ...containment, inode: "0" } },
    { ...evidence, containment: { ...containment, cgroupPath: "../escape" } },
    { ...evidence, containment: { ...containment, cgroupPath: "/another/path" } },
    { ...evidence, containment: { ...containment, bootId: OTHER_BOOT } }, { ...evidence, containment: undefined } ]) {
    assert.equal(isLeaseProcessEvidence(bad), false, JSON.stringify(bad));
  }
});

test("scanAsync and proveLeaseAbandonedAsync match sync semantics, skip kernel threads, and keep the event loop responsive", { skip: process.platform !== "linux" }, async (t) => {
  const proc = fakeProc(t);
  proc.add(101, { start: "777", command: "node (runner) x" });
  proc.add(200, { flags: 0x00200000, environ: "directory", command: "kworker/0:0" });
  proc.add(201, { env: ["PATH=/bin", `${PROVIDER_HOME_RUNNER_MARKER_ENV}=${MARKER}`] });
  proc.add(202, { env: [`${PROVIDER_HOME_RUNNER_MARKER_ENV}=${OTHER_MARKER}`] });
  proc.add(203, { env: [`${PROVIDER_HOME_RUNNER_MARKER_ENV}=${MARKER}`], uid: [0, 0] });
  proc.add(204, { uid: [UID, 0] });
  proc.add(205, { environ: "directory" });
  proc.add(206, { environ: "directory", state: "Z" });
  proc.add(207, { environ: "directory", ppid: 208 });
  proc.add(208, { environ: "directory", ppid: 300 });
  proc.add(209, { environ: "directory", ppid: 999 });
  proc.add(300, { env: [`${PROVIDER_HOME_RUNNER_MARKER_ENV}=${MARKER}`] });
  const probe = linuxLeaseProcessProbe(proc.root, UID, 300)!;

  assert.deepEqual(await probe.scanAsync!(MARKER, "100"), probe.scan(MARKER, "100"),
    "async scan matches sync scan including skipping PF_KTHREAD kernel threads");
  assert.deepEqual(await probe.scanAsync!(MARKER, "5000"), probe.scan(MARKER, "5000"));
  assert.deepEqual(await probe.scanAsync!(MARKER, "100", true, true), probe.scan(MARKER, "100", true, true));

  const evidence = { bootId: BOOT, startTime: "100", marker: MARKER };
  assert.deepEqual(await proveLeaseAbandonedAsync(evidence, 101, probe), proveLeaseAbandoned(evidence, 101, probe));

  // Verify race detection in scanAsync (listed parent forks a marked child and exits before read).
  const raceProc = fakeProc(t);
  raceProc.add(220, { env: [`${PROVIDER_HOME_RUNNER_MARKER_ENV}=${MARKER}`] });
  const raceProbe = linuxLeaseProcessProbe(raceProc.root, UID, 300, {
    afterListing: (round) => {
      if (round !== 0) return;
      rmSync(join(raceProc.root, "220"), { recursive: true });
      raceProc.add(221, { env: [`${PROVIDER_HOME_RUNNER_MARKER_ENV}=${MARKER}`], ppid: 1 });
    },
  })!;
  assert.deepEqual(await raceProbe.scanAsync!(MARKER, "1"), { marked: [221], uninspectable: [] });

  // Verify boundaryMemberAsync matches boundaryMember.
  const boundary = { kind: "linux-cgroup-v2" as const, bootId: BOOT, mountRoot: "/", cgroupPath: "private/unit/provider", inode: "123" };
  writeFileSync(join(proc.root, "201/cgroup"), "0::/private/unit/provider/leaf\n");
  assert.deepEqual(await probe.boundaryMemberAsync!(boundary), probe.boundaryMember!(boundary));
});

test("wholeTreeOnly and diagnostics:false skip process scans and boundary-member lookups", async () => {
  const containment = { kind: "linux-cgroup-v2" as const, bootId: BOOT, mountRoot: "/", cgroupPath: "runner/providers", inode: "1234" };
  const legacyEvidence = { bootId: BOOT, startTime: "777", marker: MARKER };
  const cgroupEvidence = { version: 2 as const, bootId: BOOT, startTime: "777", marker: MARKER, containment };
  let scanCalls = 0;
  let boundaryMemberCalls = 0;
  const probe: LeaseProcessProbe = {
    bootId: () => BOOT,
    startTime: () => null,
    containment: () => "populated",
    scan: () => { scanCalls++; return { marked: [], uninspectable: [] }; },
    scanAsync: async () => { scanCalls++; return { marked: [], uninspectable: [] }; },
    boundaryMember: () => { boundaryMemberCalls++; return undefined; },
    boundaryMemberAsync: async () => { boundaryMemberCalls++; return undefined; },
  };

  assert.deepEqual(
    proveLeaseAbandoned(legacyEvidence, 101, probe, { wholeTreeOnly: true, diagnostics: false }),
    { proven: false, reason: "boundary_unverifiable" },
  );
  assert.deepEqual(
    await proveLeaseAbandonedAsync(legacyEvidence, 101, probe, { wholeTreeOnly: true, diagnostics: false }),
    { proven: false, reason: "boundary_unverifiable" },
  );
  assert.deepEqual(
    proveLeaseAbandoned(cgroupEvidence, 101, probe, { wholeTreeOnly: true, diagnostics: false }),
    { proven: false, reason: "boundary_populated" },
  );
  assert.deepEqual(
    await proveLeaseAbandonedAsync(cgroupEvidence, 101, probe, { wholeTreeOnly: true, diagnostics: false }),
    { proven: false, reason: "boundary_populated" },
  );
  assert.equal(scanCalls, 0, "wholeTreeOnly never invokes /proc marker scans");
  assert.equal(boundaryMemberCalls, 0, "diagnostics:false never scans /proc for boundary members");
});
