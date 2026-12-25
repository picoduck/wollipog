import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { LinuxCgroupBoundary } from "./linux-cgroup.js";
import {
  allocateSnapshotSeqForTest,
  buildProcessChildrenIndex,
  computeMonitorDelayMs,
  DESCENDANT_MARKER_ENV,
  extendOwnedProcessTree,
  inaccessiblePidsForTable,
  listEnvironmentMarkedProcessIds,
  listLinuxProcesses,
  MONITOR_ACTIVE_INTERVAL_MS,
  MONITOR_MAX_IDLE_INTERVAL_MS,
  nextMonitorIntervalMs,
  ownsPosixRootProcessGroup,
  parseEnvironmentMarkedProcessIds,
  parseLinuxProcStat,
  PosixMarkerScanner,
  PosixProcessBoundary,
  posixMonitorStateForTest,
  terminatePosixProcessBoundaries,
  WORKTREE_DESCENDANT_MARKER_ENV,
  type PosixMarkedProcessIds,
  type PosixProcessBoundaryTestRuntime,
  type PosixProcessIdentity,
  type PosixProcessTable,
} from "./posix-process-tree.js";

const root: PosixProcessIdentity = { pid: 100, ppid: 1, state: "S", startedAt: "root-start" };

function processTable(...processes: PosixProcessIdentity[]): PosixProcessTable {
  return new Map(processes.map((process) => [process.pid, process]));
}

test("macOS and BSD marker parsing ignores marker-shaped process arguments", () => {
  const markers = parseEnvironmentMarkedProcessIds(
    `${root.pid} provider --label WOLLIPOG_DESCENDANT_BOUNDARY=decoy WOLLIPOG_DESCENDANT_BOUNDARY=owner-a`,
    processTable(root),
    DESCENDANT_MARKER_ENV,
  );

  assert.equal(markers.has("decoy"), false);
  assert.deepEqual(markers.get("owner-a"), new Set([root.pid]));
});

test("marker scan work scales with generations rather than boundary count", async () => {
  let listCalls = 0;
  let markerCalls = 0;
  const ownerB = { pid: 101, ppid: 1, state: "S", startedAt: "owner-b-start" };
  const otherRunner = { pid: 102, ppid: 1, state: "S", startedAt: "other-runner-start" };
  const table = processTable(root, ownerB, otherRunner);
  const markers: PosixMarkedProcessIds = new Map([
    ["owner-a", new Set([root.pid])],
    ["owner-b", new Set([ownerB.pid])],
    ["other-runner", new Set([otherRunner.pid])],
  ]);
  const scanner = new PosixMarkerScanner(
    async () => { listCalls++; return table; },
    async () => { markerCalls++; return markers; },
  );

  const boundaryMarkers = [...markers.keys()];
  const firstGeneration = boundaryMarkers.map((marker) => scanner.snapshot().then((snapshot) => (
    snapshot.markedProcessIds.get(marker)
  )));
  assert.deepEqual(await Promise.all(firstGeneration), [
    new Set([root.pid]),
    new Set([ownerB.pid]),
    new Set([otherRunner.pid]),
  ], "each exact marker remains distinguishable in the shared snapshot");
  assert.equal(listCalls, 1, "one process-table enumeration serves every boundary in a generation");
  assert.equal(markerCalls, 1, "one marker scan serves every boundary in a generation");

  await Promise.all(boundaryMarkers.map(() => scanner.snapshot()));
  assert.equal(listCalls, 2, "a later freshness barrier starts a new enumeration");
  assert.equal(markerCalls, 2, "scan count follows generations even as boundary count grows");
});

test("marker snapshots fail closed when a process exits during scanning", {
  skip: process.platform !== "linux" ? "requires Linux procfs environment reads" : false,
}, async () => {
  const exited = {
    pid: Number.MAX_SAFE_INTEGER,
    ppid: root.pid,
    state: "S",
    startedAt: "exited-start",
  };
  const table = processTable(exited);
  const scanner = new PosixMarkerScanner(async () => table);

  const snapshot = await scanner.snapshot();

  assert.strictEqual(snapshot.table, table);
  assert.equal(snapshot.markedProcessIds.size, 0, "a vanished process contributes no marker ownership");
});

test("a marker snapshot requested after enumeration starts does not adopt the older generation", async () => {
  let listCalls = 0;
  let releaseFirst!: () => void;
  const firstBlocked = new Promise<void>((resolve) => { releaseFirst = resolve; });
  const scanner = new PosixMarkerScanner(async () => {
    if (++listCalls === 1) await firstBlocked;
    return processTable(root);
  }, async () => new Map());

  const first = scanner.snapshot();
  await Promise.resolve();
  const afterStart = scanner.snapshot();
  assert.notStrictEqual(afterStart, first);
  releaseFirst();
  await Promise.all([first, afterStart]);
  assert.equal(listCalls, 2);
});

type ProcessStep = PosixProcessTable | Error;

function scriptedRuntime(
  steps: ProcessStep[],
  options: { rejectNextSleep?: boolean } = {},
): PosixProcessBoundaryTestRuntime & { signals: Array<[number, NodeJS.Signals]> } {
  let now = 0;
  let rejectNextSleep = options.rejectNextSleep === true;
  const signals: Array<[number, NodeJS.Signals]> = [];
  return {
    signals,
    async listProcesses() {
      const step = steps.shift();
      assert.ok(step, "scripted process enumeration was exhausted");
      if (step instanceof Error) throw step;
      return step;
    },
    signal(pid, signal) { signals.push([pid, signal]); },
    async sleep(milliseconds) {
      if (rejectNextSleep) {
        rejectNextSleep = false;
        throw new Error("injected timer failure");
      }
      now += Math.max(milliseconds, 2_500);
    },
    now: () => now,
  };
}

test("marker-backed boundaries isolate exact session and runner markers", async () => {
  const owner = {};
  const ownerB = { pid: 101, ppid: 1, state: "S", startedAt: "owner-b-start" };
  const otherRunner = { pid: 102, ppid: 1, state: "S", startedAt: "other-runner-start" };
  const runtime = scriptedRuntime([
    processTable(root, ownerB, otherRunner),
    processTable(root),
    processTable(),
    processTable(),
  ]);
  runtime.listMarkers = async () => new Map([
    ["owner-a", new Set([root.pid])],
    ["owner-b", new Set([ownerB.pid])],
    ["other-runner", new Set([otherRunner.pid])],
  ]);
  const boundary = new PosixProcessBoundary(root.pid, owner, "owner-a", runtime);

  assert.equal(await boundary.terminate(), true);
  assert.ok(runtime.signals.some(([pid]) => pid === root.pid), "the exact owner marker is signaled");
  assert.equal(runtime.signals.some(([pid]) => pid === ownerB.pid), false, "another session remains isolated");
  assert.equal(runtime.signals.some(([pid]) => pid === otherRunner.pid), false, "another runner remains isolated");
  assert.equal(terminatePosixProcessBoundaries(owner).length, 0);
});

test("a stale monitor snapshot cannot retire retained work discovered by a post-close marker scan", async (t) => {
  const owner = {};
  const retained = { pid: 101, ppid: 1, state: "S", startedAt: "retained-start" };
  const runtime = scriptedRuntime([
    processTable(retained),
    processTable(retained),
    processTable(retained),
    processTable(retained),
    processTable(),
    processTable(),
  ]);
  runtime.listMarkers = async () => new Map([["owner-a", new Set([retained.pid])]]);
  const boundary = new PosixProcessBoundary(root.pid, owner, "owner-a", runtime);
  t.after(async () => { await Promise.all(terminatePosixProcessBoundaries(owner)); });
  boundary.markRootExited();

  // The shared monitor began enumerating before the detached child existed. Its result
  // arrives only after the fresh post-close scan has discovered that child by marker.
  let finishMonitor!: (table: PosixProcessTable) => void;
  const monitor = new Promise<PosixProcessTable>((resolve) => { finishMonitor = resolve; }).then((table) => {
    boundary.extend(table);
    boundary.releaseFromMonitor(table);
  });
  assert.equal(await boundary.releaseIfEmpty(), false, "the post-close scan retains live work");
  finishMonitor(processTable());
  await monitor;

  const disposal = terminatePosixProcessBoundaries(owner);
  assert.equal(disposal.length, 1, "stale monitor results must preserve the session's disposal boundary");
  assert.deepEqual(await Promise.all(disposal), [true]);
  assert.ok(runtime.signals.some(([pid, signal]) => pid === retained.pid && signal === "SIGTERM"),
    "session disposal signals the retained original identity");
});

async function assertRetryableFailure(
  firstAttempt: ProcessStep[],
  options: {
    rejects?: boolean;
    globalRetry?: boolean;
    inspectFailure?: (runtime: PosixProcessBoundaryTestRuntime & { signals: Array<[number, NodeJS.Signals]> }) => void;
  } = {},
): Promise<void> {
  const owner = {};
  const retrySuccess = [processTable(root), processTable(root), processTable(), processTable()];
  const runtime = scriptedRuntime([...firstAttempt, ...retrySuccess], { rejectNextSleep: options.rejects });
  const boundary = new PosixProcessBoundary(root.pid, owner, undefined, runtime);

  if (options.rejects) await assert.rejects(boundary.terminate(), /injected timer failure/);
  else assert.equal(await boundary.terminate(), false);
  options.inspectFailure?.(runtime);

  const retry = terminatePosixProcessBoundaries(options.globalRetry ? undefined : owner);
  assert.equal(retry.length, 1, "the failed boundary remains registered for retry");
  assert.equal(await retry[0], true);
  assert.equal(terminatePosixProcessBoundaries(owner).length, 0, "success removes the boundary");
}

test("an initial enumeration failure retains the boundary for a successful retry", async (t) => {
  t.mock.method(console, "error", () => {});
  await assertRetryableFailure([new Error("injected initial enumeration failure")], { globalRetry: true });
});

test("a graceful verification failure retains the boundary for a successful retry", async (t) => {
  t.mock.method(console, "error", () => {});
  await assertRetryableFailure([
    processTable(root),
    processTable(root),
    new Error("injected graceful verification failure"),
  ]);
});

test("a forced verification survivor retains the boundary for a successful retry", async (t) => {
  t.mock.method(console, "error", () => {});
  const late = { pid: 101, ppid: root.pid, state: "S", startedAt: "late-start" };
  await assertRetryableFailure([
    processTable(root),
    processTable(root),
    processTable(root),
    processTable(root, late),
  ], {
    inspectFailure: ({ signals }) => assert.ok(
      signals.some(([pid, signal]) => pid === late.pid && signal === "SIGKILL"),
      "a descendant discovered during forced verification is signaled in the same attempt",
    ),
  });
});

test("a forced verification enumeration failure retains the boundary for a successful retry", async (t) => {
  t.mock.method(console, "error", () => {});
  await assertRetryableFailure([
    processTable(root),
    processTable(root),
    processTable(root),
    new Error("injected forced verification failure"),
  ]);
});

test("a rejected termination clears its in-flight guard and remains retryable", async () => {
  await assertRetryableFailure([
    processTable(root),
    processTable(root),
  ], { rejects: true });
});

test("concurrent termination callers share one active attempt", async () => {
  const owner = {};
  let releaseFirst!: () => void;
  const firstBlocked = new Promise<void>((resolve) => { releaseFirst = resolve; });
  const steps = [processTable(root), processTable(root), processTable(), processTable()];
  let calls = 0;
  const runtime = scriptedRuntime(steps);
  const baseList = runtime.listProcesses.bind(runtime);
  runtime.listProcesses = async () => {
    if (++calls === 1) await firstBlocked;
    return baseList();
  };
  const boundary = new PosixProcessBoundary(root.pid, owner, undefined, runtime);

  const first = boundary.terminate();
  const concurrent = boundary.terminate();
  assert.strictEqual(concurrent, first);
  releaseFirst();
  assert.equal(await first, true);
  assert.equal(terminatePosixProcessBoundaries(owner).length, 0);
});

test("the root is stopped before any descendant enumeration runs, and only the root", async () => {
  const owner = {};
  const runtime = scriptedRuntime([processTable(root), processTable(root), processTable(), processTable()]);
  const baseList = runtime.listProcesses.bind(runtime);
  let signalsBeforeFirstEnumeration: Array<[number, NodeJS.Signals]> | undefined;
  runtime.listProcesses = async () => {
    signalsBeforeFirstEnumeration ??= [...runtime.signals];
    return baseList();
  };
  const boundary = new PosixProcessBoundary(root.pid, owner, undefined, runtime);

  assert.equal(await boundary.terminate(), true);
  // Enumeration reads the whole process table and is slow under load. A stop that waits for it lets
  // the process it is stopping run on — and keep writing — long after the caller was told it had
  // been killed. The early stop targets the root PID alone: a group stop could freeze descendants
  // the boundary cannot later prove it owns, and so could never be safely resumed.
  assert.deepEqual(signalsBeforeFirstEnumeration, [[root.pid, "SIGSTOP"]]);
  const stop = runtime.signals.findIndex(([pid, signal]) => pid === root.pid && signal === "SIGSTOP");
  const term = runtime.signals.findIndex(([pid, signal]) => pid === root.pid && signal === "SIGTERM");
  const resume = runtime.signals.findLastIndex(([pid, signal]) => pid === root.pid && signal === "SIGCONT");
  assert.ok(stop < term && term < resume, "the stopped root is resumed after its SIGTERM is queued");
  assert.equal(terminatePosixProcessBoundaries(owner).length, 0);
});

test("an enumeration failure still resumes a root stopped before enumeration", async (t) => {
  t.mock.method(console, "error", () => {});
  const owner = {};
  const runtime = scriptedRuntime([
    new Error("injected initial enumeration failure"),
    processTable(root), processTable(root), processTable(), processTable(),
  ]);
  const boundary = new PosixProcessBoundary(root.pid, owner, undefined, runtime);

  assert.equal(await boundary.terminate(), false);
  // With no snapshot, the dependency-free fallback signals the group by the unreaped root PID. The
  // root stopped earlier cannot act on that SIGTERM until it is continued, and a stopped child
  // cannot be reaped, so the same unreaped PID is still safe to resume.
  assert.deepEqual(runtime.signals.slice(0, 3), [
    [root.pid, "SIGSTOP"],
    [-root.pid, "SIGTERM"],
    [root.pid, "SIGCONT"],
  ]);

  const retry = terminatePosixProcessBoundaries(owner);
  assert.equal(retry.length, 1, "the failed boundary remains registered for retry");
  assert.equal(await retry[0], true);
});

test("a marker-only boundary never signals the runner's own process group", async (t) => {
  t.mock.method(console, "error", () => {});
  const marked: PosixProcessIdentity = { pid: 101, ppid: 1, state: "S", startedAt: "marked-start" };
  const runtime = scriptedRuntime([
    new Error("injected initial enumeration failure"),
    processTable(marked), processTable(marked), processTable(), processTable(),
  ]);
  runtime.listMarkers = async (table) => new Map([["runner-marker", new Set(table.keys())]]);
  // Reconstructed marker-backed boundaries carry root PID 0, and `kill(0)` / `kill(-0)` resolve to
  // the runner's own process group. The early stop and the enumeration-failure fallback must both
  // refuse it outright rather than signal the runner and everything it hosts.
  const boundary = new PosixProcessBoundary(0, undefined, "runner-marker", runtime);

  assert.equal(await boundary.terminate(), false, "an enumeration failure keeps the boundary retryable");
  assert.equal(await boundary.terminate(), true);
  assert.equal(runtime.signals.some(([pid]) => pid <= 1), false, "nothing is addressed to PID 0, 1, or a group");
  assert.ok(runtime.signals.some(([pid, signal]) => pid === marked.pid && signal === "SIGTERM"));
});

test("a reaped root is never signalled by its recyclable PID", async () => {
  const marked: PosixProcessIdentity = { pid: 101, ppid: 1, state: "S", startedAt: "marked-start" };
  const runtime = scriptedRuntime([processTable(marked), processTable(marked), processTable(), processTable()]);
  runtime.listMarkers = async (table) => new Map([["owner-a", new Set(table.keys())]]);
  const boundary = new PosixProcessBoundary(root.pid, undefined, "owner-a", runtime);
  // Once Node has waited on the root, its PID may already belong to somebody else.
  boundary.markRootExited();

  assert.equal(await boundary.terminate(), true);
  assert.equal(
    runtime.signals.some(([pid]) => pid === root.pid || pid === -root.pid),
    false,
    "neither the reaped root PID nor its group is signalled",
  );
  assert.ok(
    runtime.signals.some(([pid, signal]) => pid === marked.pid && signal === "SIGTERM"),
    "descendants proven by the exact marker are still terminated by identity",
  );
});

test("parseLinuxProcStat handles spaced parenthesized commands, PF_KTHREAD flags, and container PID 2", () => {
  const fields = (state: string, ppid: number, flags: number, start: string) =>
    `${state} ${ppid} 0 0 0 0 ${flags} ${Array.from({ length: 12 }, () => "0").join(" ")} ${start} 4096`;

  const userProc = parseLinuxProcStat(2, `2 (node (agent) main) ${fields("S", 1, 0x00400000, "418096517")}\n`);
  assert.deepEqual(userProc, { pid: 2, ppid: 1, state: "S", startedAt: "418096517" },
    "PID 2 without PF_KTHREAD (e.g. inside a PID namespace) is never misclassified as a kernel thread");

  const kthread = parseLinuxProcStat(42, `42 (kworker/0:1) ${fields("I", 2, 0x04208060, "12")}\n`);
  assert.deepEqual(kthread, { pid: 42, ppid: 2, state: "I", startedAt: "12", kernelThread: true });

  assert.equal(parseLinuxProcStat(1, `1 (init) ${fields("S", 0, 0x00400100, "1")}\n`), undefined);
  assert.equal(parseLinuxProcStat(50, "malformed stat line"), undefined);
});

test("listLinuxProcesses and scoped listEnvironmentMarkedProcessIds skip kernel threads, zombies, and pre-floor processes", async (t) => {
  const procRoot = mkdtempSync(join(tmpdir(), "wollipog-posix-proc-"));
  t.after(() => rmSync(procRoot, { recursive: true, force: true }));
  const add = (pid: number, opts: { state?: string; ppid?: number; flags?: number; start: string; env?: string[]; environUnreadable?: boolean }) => {
    const dir = join(procRoot, String(pid));
    mkdirSync(dir);
    const fields = [opts.state ?? "S", String(opts.ppid ?? 1), "0", "0", "0", "0", String(opts.flags ?? 0x00400000),
      ...Array.from({ length: 12 }, () => "0"), opts.start, "4096"];
    writeFileSync(join(dir, "stat"), `${pid} (proc-${pid}) ${fields.join(" ")}\n`);
    if (opts.environUnreadable) mkdirSync(join(dir, "environ"));
    else writeFileSync(join(dir, "environ"), Buffer.from((opts.env ?? []).map((e) => `${e}\0`).join("")));
  };

  add(1, { start: "1", env: [`${DESCENDANT_MARKER_ENV}=ignored-pid1`] });
  add(10, { start: "50", flags: 0x00200000, env: [`${DESCENDANT_MARKER_ENV}=kthread`] });
  add(20, { start: "600", state: "Z", env: [`${DESCENDANT_MARKER_ENV}=zombie`] });
  add(30, { start: "100", env: [`${DESCENDANT_MARKER_ENV}=pre-runner`, `${WORKTREE_DESCENDANT_MARKER_ENV}=durable-wt`] });
  add(40, { start: "500", env: [`${DESCENDANT_MARKER_ENV}=same-tick`] });
  add(50, { start: "700", env: ["PATH=/bin", `${DESCENDANT_MARKER_ENV}=post-runner`] });
  add(60, { start: "701", environUnreadable: true });
  writeFileSync(join(procRoot, "self-note"), "ignored");

  const table = await listLinuxProcesses(procRoot);
  assert.equal(table.has(1), false, "PID 1 is excluded");
  assert.equal(table.get(10)?.kernelThread, true);
  assert.equal(table.size, 6);

  const sessionMarkers = await listEnvironmentMarkedProcessIds(table, DESCENDANT_MARKER_ENV, {
    procRoot,
    minStartedAtTicks: 500n,
  });
  assert.equal(sessionMarkers.has("kthread"), false, "kernel threads are skipped");
  assert.equal(sessionMarkers.has("zombie"), false, "zombies are skipped");
  assert.equal(sessionMarkers.has("pre-runner"), false, "processes started before the runner floor are skipped");
  assert.deepEqual(sessionMarkers.get("same-tick"), new Set([40]), "processes in the same start tick are kept");
  assert.deepEqual(sessionMarkers.get("post-runner"), new Set([50]), "processes started after the runner are found");

  const worktreeMarkers = await listEnvironmentMarkedProcessIds(table, WORKTREE_DESCENDANT_MARKER_ENV, {
    procRoot,
  });
  assert.deepEqual(worktreeMarkers.get("durable-wt"), new Set([30]),
    "worktree marker scans without a runner-start floor still recover processes from an earlier runner");
});

test("indexed extendOwnedProcessTree follows deep chains and rejects reused parents", () => {
  const table = processTable(
    { pid: 100, ppid: 1, state: "S", startedAt: "100" },
    { pid: 101, ppid: 100, state: "S", startedAt: "101" },
    { pid: 102, ppid: 101, state: "S", startedAt: "102" },
    { pid: 103, ppid: 102, state: "S", startedAt: "103" },
    { pid: 200, ppid: 1, state: "S", startedAt: "200" },
    { pid: 201, ppid: 200, state: "S", startedAt: "201" },
  );
  const index = buildProcessChildrenIndex(table);
  const owned = new Map<number, PosixProcessIdentity>([
    [100, table.get(100)!],
    [200, { pid: 200, ppid: 1, state: "S", startedAt: "stale-start" }],
  ]);

  assert.equal(extendOwnedProcessTree(owned, table, index), 3);
  assert.deepEqual([...owned.keys()].sort((a, b) => a - b), [100, 101, 102, 103, 200]);
});

test("adaptive monitor interval backs off up to 5s while idle and resets to 1s on change", () => {
  let interval = MONITOR_ACTIVE_INTERVAL_MS;
  const sequence: number[] = [];
  for (let i = 0; i < 5; i++) {
    interval = nextMonitorIntervalMs(interval, false);
    sequence.push(interval);
  }
  assert.deepEqual(sequence, [2_000, 4_000, MONITOR_MAX_IDLE_INTERVAL_MS, MONITOR_MAX_IDLE_INTERVAL_MS, MONITOR_MAX_IDLE_INTERVAL_MS]);
  assert.equal(nextMonitorIntervalMs(interval, true), MONITOR_ACTIVE_INTERVAL_MS);
});

test("a stale monitor snapshot cannot prune a markerless child learned during close (CR-3.2)", async (t) => {
  const owner = {};
  const markedParent = { pid: 101, ppid: 1, state: "S", startedAt: "marked-parent-start" };
  const markerlessChild = { pid: 102, ppid: markedParent.pid, state: "S", startedAt: "markerless-child-start" };
  const reparentedChild = { pid: 102, ppid: 1, state: "S", startedAt: "markerless-child-start" };
  const runtime = scriptedRuntime([
    processTable(markedParent, markerlessChild),
    processTable(reparentedChild),
    processTable(reparentedChild),
    processTable(reparentedChild),
    processTable(),
    processTable(),
  ]);
  let closePass = true;
  runtime.listMarkers = async () => (closePass ? new Map([["owner-a", new Set([markedParent.pid])]]) : new Map());
  const boundary = new PosixProcessBoundary(root.pid, owner, "owner-a", runtime);
  t.after(async () => { await Promise.all(terminatePosixProcessBoundaries(owner)); });
  boundary.markRootExited();

  let finishMonitor!: (table: PosixProcessTable) => void;
  const monitor = new Promise<PosixProcessTable>((resolve) => { finishMonitor = resolve; }).then((table) => {
    boundary.extend(table);
    boundary.releaseFromMonitor(table);
  });

  // Close scan discovers markedParent by marker and markerlessChild via PPID.
  assert.equal(await boundary.releaseIfEmpty(), false, "the post-close scan retains the branch");
  closePass = false;

  // Stale monitor scan that started before close arrives empty; it must not prune markerlessChild.
  finishMonitor(processTable());
  await monitor;

  // markedParent exits and markerlessChild is reparented to PID 1 with no marker; disposal still kills it.
  const disposal = terminatePosixProcessBoundaries(owner);
  assert.equal(disposal.length, 1);
  assert.deepEqual(await Promise.all(disposal), [true]);
  assert.ok(
    runtime.signals.some(([pid, signal]) => pid === markerlessChild.pid && signal === "SIGTERM"),
    "owner disposal still signals the reparented markerless child's original identity",
  );
});

test("listLinuxProcesses handles hidepid=1 EACCES per-PID, fails closed on owned inaccessible roots, and rejects EISDIR (CR-1.2, CR-3.1, CR-3.4)", {
  skip: process.platform === "win32" || process.geteuid?.() === 0 ? "requires non-root POSIX permissions" : false,
}, async (t) => {
  t.mock.method(console, "error", () => {});
  const procRoot = mkdtempSync(join(tmpdir(), "wollipog-posix-stat-err-"));
  const unreadableStat = join(procRoot, "43", "stat");
  t.after(() => {
    try { chmodSync(unreadableStat, 0o600); } catch { /* already gone */ }
    rmSync(procRoot, { recursive: true, force: true });
  });
  mkdirSync(join(procRoot, "42", "stat"), { recursive: true });
  await assert.rejects(listLinuxProcesses(procRoot), { code: "EISDIR" });
  rmSync(join(procRoot, "42"), { recursive: true, force: true });

  const fields = ["S", "1", "0", "0", "0", "0", String(0x00400000), ...Array.from({ length: 12 }, () => "0"), "100", "4096"];
  mkdirSync(join(procRoot, "100"));
  writeFileSync(join(procRoot, "100", "stat"), `100 (runner) ${fields.join(" ")}\n`);
  mkdirSync(join(procRoot, "43"));
  writeFileSync(unreadableStat, `43 (inaccessible) ${fields.join(" ")}\n`);
  chmodSync(unreadableStat, 0o000);

  // Unrelated EACCES PID (foreign or same-UID non-dumpable on hidepid=1) does not break enumeration.
  const table = await listLinuxProcesses(procRoot);
  assert.equal(table.has(100), true, "readable processes remain visible");
  assert.equal(table.has(43), false, "inaccessible PID is omitted from readable table");
  assert.equal(inaccessiblePidsForTable(table)?.has(43), true, "inaccessible PID is tracked on the table");

  // An unrelated boundary (root PID 100) cleans up normally despite PID 43 being inaccessible.
  const unrelatedOwner = {};
  const unrelatedRuntime = scriptedRuntime([table, table, processTable(), processTable()]);
  const unrelatedBoundary = new PosixProcessBoundary(100, unrelatedOwner, undefined, unrelatedRuntime);
  assert.equal(await unrelatedBoundary.terminate(), true, "unrelated inaccessible PID does not block cleanup");

  // A boundary whose own unreaped root (PID 43) is inaccessible fails closed and still signals it.
  const ownedOwner = {};
  const inaccessibleTable1 = await listLinuxProcesses(procRoot);
  const inaccessibleTable2 = await listLinuxProcesses(procRoot);
  const inaccessibleTable3 = await listLinuxProcesses(procRoot);
  const inaccessibleTable4 = await listLinuxProcesses(procRoot);
  const ownedRuntime = scriptedRuntime([
    inaccessibleTable1,
    inaccessibleTable2,
    inaccessibleTable3,
    inaccessibleTable4,
  ]);
  const ownedBoundary = new PosixProcessBoundary(43, ownedOwner, undefined, ownedRuntime);
  t.after(async () => {
    ownedBoundary.markRootExited();
    const emptyRuntime = scriptedRuntime([processTable(), processTable(), processTable(), processTable()]);
    ownedRuntime.listProcesses = emptyRuntime.listProcesses;
    await ownedBoundary.terminate();
  });

  assert.equal(await ownedBoundary.terminate(), false, "termination refuses to report success while unreaped root is inaccessible");
  assert.ok(ownedRuntime.signals.some(([pid, sig]) => pid === 43 && sig === "SIGTERM"), "inaccessible unreaped root receives SIGTERM");
  assert.ok(ownedRuntime.signals.some(([pid, sig]) => pid === 43 && sig === "SIGKILL"), "inaccessible unreaped root receives SIGKILL");
});

test("listLinuxProcesses revalidates parents after scanning to prevent mixed-generation PID reuse while retaining exiting parent edges (CR-3.3, CR-4.3, CR-4.4)", async () => {
  const mkStat = (pid: number, ppid: number, start: string) =>
    `${pid} (proc-${pid}) S ${ppid} 0 0 0 0 ${0x00400000} ${Array.from({ length: 12 }, () => "0").join(" ")} ${start} 4096\n`;

  // CR-3.3: old owned parent recycled mid-scan cannot adopt replacement's foreign child.
  let parentReads = 0;
  const recycledOwnedTable = await listLinuxProcesses("/proc", {
    readdir: async () => ["100", "300"],
    readStat: async (pid) => {
      if (pid === 100) {
        parentReads++;
        return mkStat(100, 1, parentReads === 1 ? "1000" : "2000");
      }
      if (pid === 300) return mkStat(300, 100, "2001");
      throw Object.assign(new Error("gone"), { code: "ENOENT" });
    },
  });
  assert.equal(recycledOwnedTable.get(100)?.startedAt, "2000");
  const ownedOld = new Map<number, PosixProcessIdentity>([
    [100, { pid: 100, ppid: 1, state: "S", startedAt: "1000" }],
  ]);
  assert.equal(extendOwnedProcessTree(ownedOld, recycledOwnedTable), 0, "foreign child of recycled parent is never adopted");
  assert.equal(ownedOld.has(300), false);

  // CR-4.3, CR-6.4 & CR-7.4: foreign parent PID 200 recycled into a new descendant of owned root
  // 100 must adopt 200, its post-replacement helper 301, and a verified same-tick helper 302
  // without attaching old foreign child 300 (or an unverified reparented same-tick child 303).
  let foreignReads = 0;
  let reparentedTiedReads = 0;
  const recycledForeignTable = await listLinuxProcesses("/proc", {
    readdir: async () => ["100", "200", "300", "301", "302", "303"],
    readStat: async (pid) => {
      if (pid === 100) return mkStat(100, 1, "900");
      if (pid === 300) return mkStat(300, 200, "1001");
      if (pid === 301) return mkStat(301, 200, "2005");
      if (pid === 302) return mkStat(302, 200, "2000");
      if (pid === 303) return mkStat(303, ++reparentedTiedReads === 1 ? 200 : 1, "2000");
      if (pid === 200) return mkStat(200, ++foreignReads === 1 ? 1 : 100, foreignReads === 1 ? "1000" : "2000");
      throw Object.assign(new Error("gone"), { code: "ENOENT" });
    },
  });
  const ownedRoot = new Map<number, PosixProcessIdentity>([
    [100, { pid: 100, ppid: 1, state: "S", startedAt: "900" }],
  ]);
  extendOwnedProcessTree(ownedRoot, recycledForeignTable);
  assert.equal(ownedRoot.has(200), true, "new provider descendant on recycled PID 200 is adopted");
  assert.equal(ownedRoot.has(300), false, "old foreign child 300 is never transferred to recycled PID 200");
  assert.equal(ownedRoot.has(301), true, "post-replacement helper 301 of recycled PID 200 is adopted");
  assert.equal(ownedRoot.has(302), true, "verified same-tick helper 302 of recycled PID 200 is adopted");
  assert.equal(ownedRoot.has(303), false, "reparented same-tick child 303 from old generation is excluded");
  // Even after PID 200 exits, helpers 301 and 302 stay tracked.
  const afterParentExit = processTable(
    { pid: 100, ppid: 1, state: "S", startedAt: "900" },
    { pid: 301, ppid: 1, state: "S", startedAt: "2005" },
    { pid: 302, ppid: 1, state: "S", startedAt: "2000" },
  );
  extendOwnedProcessTree(ownedRoot, afterParentExit);
  assert.equal(ownedRoot.get(301)?.startedAt, "2005");
  assert.equal(ownedRoot.get(302)?.startedAt, "2000");

  // CR-7.3: intermediate parent becoming EACCES during pass-2 revalidation preserves its pass-1
  // ancestry link to its markerless helper while marking the parent inaccessible/departed.
  let inaccessibleParentReads = 0;
  const inaccessibleParentTable = await listLinuxProcesses("/proc", {
    readdir: async () => ["100", "200", "300"],
    readStat: async (pid) => {
      if (pid === 100) return mkStat(100, 1, "900");
      if (pid === 300) return mkStat(300, 200, "1100");
      if (++inaccessibleParentReads === 1) return mkStat(200, 100, "1000");
      throw Object.assign(new Error("inaccessible"), { code: "EACCES" });
    },
  });
  const reparentedHelper = { pid: 300, ppid: 1, state: "S", startedAt: "1100" };
  const inaccessibleLinkBoundary = new PosixProcessBoundary(100, {}, "fixture-cr73", {
    listProcesses: async () => processTable(reparentedHelper),
    listMarkers: async () => new Map(),
  });
  (inaccessibleLinkBoundary as unknown as { owned: Map<number, PosixProcessIdentity> }).owned.set(100, inaccessibleParentTable.get(100)!);
  inaccessibleLinkBoundary.extend(inaccessibleParentTable, undefined, allocateSnapshotSeqForTest());
  inaccessibleLinkBoundary.markRootExited();
  assert.equal(await inaccessibleLinkBoundary.releaseIfEmpty(), false, "helper beneath pass-2 EACCES parent is retained");

  // CR-4.4 & CR-5.2: tracked parent exiting cleanly (ENOENT) before recheck retains its pass-1
  // link to its detached helper without authorizing signals to the departed parent's PID or PGID.
  let exitingParentReads = 0;
  const exitingParentTable = await listLinuxProcesses("/proc", {
    readdir: async () => ["100", "300"],
    readStat: async (pid) => {
      if (pid === 100) {
        if (++exitingParentReads === 1) return mkStat(100, 1, "900");
        throw Object.assign(new Error("gone"), { code: "ENOENT" });
      }
      if (pid === 300) return mkStat(300, 100, "905");
      throw Object.assign(new Error("gone"), { code: "ENOENT" });
    },
  });
  const ownedExiting = new Map<number, PosixProcessIdentity>([
    [100, { pid: 100, ppid: 1, state: "S", startedAt: "900" }],
  ]);
  assert.equal(extendOwnedProcessTree(ownedExiting, exitingParentTable), 1, "exiting parent's observed link to helper is retained");
  assert.equal(ownedExiting.has(300), true);
  assert.equal(ownsPosixRootProcessGroup(100, ownedExiting, exitingParentTable), false, "departed parent cannot authorize PGID signals");

  const signals: Array<[number, NodeJS.Signals]> = [];
  let reads = 0;
  let now = 0;
  const helper = { pid: 300, ppid: 1, state: "S", startedAt: "905" };
  const departedBoundary = new PosixProcessBoundary(100, {}, "marker", {
    listProcesses: async () => ++reads === 1 ? exitingParentTable : reads <= 3 ? processTable(helper) : processTable(),
    listMarkers: async () => new Map(),
    signal: (pid, signal) => { signals.push([pid, signal]); },
    sleep: async () => { now += 2_500; },
    now: () => now,
  });
  (departedBoundary as unknown as { owned: Map<number, PosixProcessIdentity> }).owned.set(100, { pid: 100, ppid: 1, state: "S", startedAt: "900" });
  departedBoundary.markRootExited();
  assert.equal(await departedBoundary.terminate(), true);
  assert.ok(signals.some(([pid]) => pid === 300), "detached helper is still signalled");
  assert.ok(signals.every(([pid]) => Math.abs(pid) !== 100), "departed parent PID and PGID are never signalled");

  // CR-5.4: owned parent recycled mid-scan retains a surviving child whose start tick predates the
  // replacement while keeping the unrelated replacement and its newer children outside the boundary.
  let recycledWithHelperReads = 0;
  const recycledWithHelperTable = await listLinuxProcesses("/proc", {
    readdir: async () => ["100", "300", "400"],
    readStat: async (pid) => {
      if (pid === 100) return mkStat(100, 1, ++recycledWithHelperReads === 1 ? "1000" : "2000");
      if (pid === 300) return mkStat(300, 100, "1010");
      if (pid === 400) return mkStat(400, 100, "2005");
      throw Object.assign(new Error("gone"), { code: "ENOENT" });
    },
  });
  const ownedRecycled = new Map<number, PosixProcessIdentity>([
    [100, { pid: 100, ppid: 1, state: "S", startedAt: "1000" }],
  ]);
  assert.equal(extendOwnedProcessTree(ownedRecycled, recycledWithHelperTable), 1, "genuine pre-replacement helper is retained");
  assert.equal(ownedRecycled.has(300), true, "helper predating replacement stays tracked");
  assert.equal(ownedRecycled.has(400), false, "foreign child of replacement stays outside boundary");
  assert.equal(ownedRecycled.get(100)?.startedAt, "1000", "unrelated replacement is never adopted");
  assert.equal(ownsPosixRootProcessGroup(100, ownedRecycled, recycledWithHelperTable), false, "recycled PID cannot authorize PGID signals");

  // CR-5.4 (2-hop): unowned intermediate child recycled mid-scan still links root -> intermediate -> helper.
  let intermediateReads = 0;
  const recycledIntermediateTable = await listLinuxProcesses("/proc", {
    readdir: async () => ["100", "200", "300"],
    readStat: async (pid) => {
      if (pid === 100) return mkStat(100, 1, "900");
      if (pid === 200) return mkStat(200, ++intermediateReads === 1 ? 100 : 1, intermediateReads === 1 ? "1000" : "2000");
      if (pid === 300) return mkStat(300, 200, "1010");
      throw Object.assign(new Error("gone"), { code: "ENOENT" });
    },
  });
  const ownedTwoHop = new Map<number, PosixProcessIdentity>([
    [100, { pid: 100, ppid: 1, state: "S", startedAt: "900" }],
  ]);
  assert.equal(extendOwnedProcessTree(ownedTwoHop, recycledIntermediateTable), 1);
  assert.equal(ownedTwoHop.has(300), true, "helper beneath recycled intermediate parent is retained");
  assert.equal(ownedTwoHop.has(200), false, "unrelated replacement on intermediate PID stays outside boundary");
});

test("an older close scan cannot unregister a boundary or overwrite a newer helper identity (CR-4.2, CR-5.1, CR-6.1)", async (t) => {
  const owner = {};
  const parent = { pid: 101, ppid: 1, state: "S", startedAt: "1010" };
  const oldMarked = { pid: 102, ppid: 1, state: "S", startedAt: "old-102" };
  const child = { pid: 102, ppid: parent.pid, state: "S", startedAt: "1020" };
  const reparented = { pid: 102, ppid: 1, state: "S", startedAt: "1020" };
  let enteredMarkers!: () => void;
  const markerEntered = new Promise<void>((resolve) => { enteredMarkers = resolve; });
  let releaseClose!: () => void;
  const closeBlocked = new Promise<void>((resolve) => { releaseClose = resolve; });
  let markerCall = 0;

  const runtime = scriptedRuntime([
    processTable(parent, oldMarked),
    processTable(reparented),
    processTable(reparented),
    processTable(reparented),
    processTable(),
    processTable(),
  ]);
  runtime.listMarkers = async () => {
    if (++markerCall === 1) {
      enteredMarkers();
      await closeBlocked;
      // Stale close scan returns an older marked identity on PID 102 before PID reuse by `child`.
      return new Map([["owner-b", new Set([oldMarked.pid])]]);
    }
    return new Map();
  };
  // Root 100 already exited; only markerless intermediate parent 101 is present in the stale close table.
  const boundary = new PosixProcessBoundary(100, owner, "owner-b", runtime);
  t.after(async () => { await Promise.all(terminatePosixProcessBoundaries(owner)); });
  (boundary as unknown as { owned: Map<number, PosixProcessIdentity> }).owned.set(parent.pid, parent);
  boundary.markRootExited();

  const closePromise = boundary.releaseIfEmpty();
  await markerEntered;
  // Newer monitor scans learn `child`, then observe `parent` exit and prune `parent` while `child` survives.
  boundary.extend(processTable(parent, child), undefined, allocateSnapshotSeqForTest());
  boundary.extend(processTable(reparented), undefined, allocateSnapshotSeqForTest());
  releaseClose();
  assert.equal(await closePromise, false, "superseded close scan must not unregister a boundary with a live child");
  assert.equal(await boundary.releaseIfEmpty(), false, "subsequent empty check preserves newer helper identity");

  const disposal = terminatePosixProcessBoundaries(owner);
  assert.equal(disposal.length, 1, "boundary remains registered for owner disposal");
  assert.deepEqual(await Promise.all(disposal), [true]);
  assert.ok(
    runtime.signals.some(([pid, signal]) => pid === child.pid && signal === "SIGTERM"),
    "owner disposal terminates the surviving reparented child",
  );
});

test("a superseded termination marker scan cannot re-add or signal a departed PID (CR-6.2)", async () => {
  const mkStat = (pid: number, ppid: number, start: string) =>
    `${pid} (fixture) S ${ppid} 0 0 0 0 0 ${"0 ".repeat(12)}${start} 4096\n`;
  let parentReads = 0;
  const departedScan = await listLinuxProcesses("/proc", {
    readdir: async () => ["101", "102"],
    readStat: async (pid) => {
      if (pid === 102) return mkStat(102, 101, "1020");
      if (++parentReads === 1) return mkStat(101, 1, "1010");
      throw Object.assign(new Error("gone"), { code: "ENOENT" });
    },
  });
  const staleParent = { pid: 101, ppid: 1, state: "S", startedAt: "1010" };
  const reusedForeign = { pid: 101, ppid: 1, state: "S", startedAt: "2000" };
  const helper = { pid: 102, ppid: 1, state: "S", startedAt: "1020" };

  let enteredMarkers!: () => void;
  const markerEntered = new Promise<void>((resolve) => { enteredMarkers = resolve; });
  let releaseMarkers!: () => void;
  const markersBlocked = new Promise<void>((resolve) => { releaseMarkers = resolve; });
  let markerCall = 0;

  const runtime = scriptedRuntime([
    processTable(staleParent),
    processTable(reusedForeign, helper),
    processTable(reusedForeign, helper),
    processTable(reusedForeign),
    processTable(reusedForeign),
  ]);
  runtime.listMarkers = async () => {
    if (++markerCall === 1) {
      enteredMarkers();
      await markersBlocked;
      return new Map([["owner-c", new Set([staleParent.pid])]]);
    }
    return new Map();
  };

  const boundary = new PosixProcessBoundary(100, {}, "owner-c", runtime);
  (boundary as unknown as { owned: Map<number, PosixProcessIdentity> }).owned.set(staleParent.pid, staleParent);
  boundary.markRootExited();

  const terminatePromise = boundary.terminate();
  await markerEntered;
  // Newer scan observes parent 101 gone during revalidation, discovers helper 102, and prunes 101.
  boundary.extend(departedScan, undefined, allocateSnapshotSeqForTest());
  releaseMarkers();

  assert.equal(await terminatePromise, true);
  assert.ok(runtime.signals.some(([pid]) => pid === helper.pid), "surviving helper is still terminated");
  assert.ok(
    runtime.signals.every(([pid]) => Math.abs(pid) !== staleParent.pid),
    "superseded termination scan never signals a departed/reused parent PID",
  );
});

test("superseded grace scans never SIGKILL a recycled root group and repeated monitor overlap still terminates tracked helpers (CR-7.1, CR-7.2)", async () => {
  // CR-7.1: zombie root reaped and PID recycled during grace-period marker scan must never receive SIGKILL.
  const rootRow = { pid: 100, ppid: 1, startedAt: "1000", state: "S" };
  const zombieRow = { ...rootRow, state: "Z" };
  const replacementRow = { ...rootRow, startedAt: "2000" };
  const rows = [rootRow, rootRow, zombieRow, zombieRow];
  const signals1: Array<[number, NodeJS.Signals]> = [];
  let now1 = 0;
  let markers1 = 0;
  const boundary1 = new PosixProcessBoundary(100, {}, "fixture-cr71", {
    listProcesses: async () => processTable(rows.shift() ?? replacementRow),
    listMarkers: async () => {
      if (++markers1 === 2) {
        boundary1.markRootExited();
        boundary1.extend(processTable(replacementRow), undefined, allocateSnapshotSeqForTest());
        now1 += 2_000;
      }
      return new Map();
    },
    signal: (pid, sig) => { signals1.push([pid, sig]); },
    now: () => now1,
    sleep: async (ms) => { now1 += ms; },
  });
  await boundary1.terminate();
  assert.ok(
    !signals1.some(([pid, sig]) => pid === -100 && sig === "SIGKILL"),
    `recycled root group must never receive SIGKILL: ${JSON.stringify(signals1)}`,
  );

  // CR-7.2: overlapping identical monitor ticks on every marker scan still terminate tracked helpers.
  const helper = { pid: 102, ppid: 1, startedAt: "1020", state: "S" };
  let alive = true;
  let now2 = 0;
  const signals2: Array<[number, NodeJS.Signals]> = [];
  const boundary2 = new PosixProcessBoundary(100, {}, "fixture-cr72", {
    listProcesses: async () => (alive ? processTable(helper) : processTable()),
    listMarkers: async (snapshot) => {
      boundary2.extend(snapshot, undefined, allocateSnapshotSeqForTest());
      return new Map();
    },
    signal: (pid, sig) => {
      signals2.push([pid, sig]);
      if (pid === 102 && (sig === "SIGTERM" || sig === "SIGKILL")) alive = false;
    },
    now: () => now2,
    sleep: async (ms) => { now2 += ms; },
  });
  (boundary2 as unknown as { owned: Map<number, PosixProcessIdentity> }).owned.set(102, helper);
  boundary2.markRootExited();
  const complete = await boundary2.terminate();
  assert.ok(signals2.some(([pid]) => pid === 102), "known helper must be signalled despite monitor overlap");
  assert.equal(complete, true, "termination completes cleanly once helper exits");
});

test("computeMonitorDelayMs preserves start-to-start cadence under slow enumerations (CR-3.5)", () => {
  assert.equal(computeMonitorDelayMs(1_000, 0), 1_000);
  assert.equal(computeMonitorDelayMs(1_000, 600), 400);
  assert.equal(computeMonitorDelayMs(1_000, 1_200), 0);
});

test("uncontained monitoring keeps 1s cadence after idle ticks and captures clean-environment detached helpers (CR-1.1, CR-2.1)", {
  skip: process.platform === "win32" ? "requires POSIX process boundary" : false,
  timeout: 15_000,
}, async (t) => {
  const root = spawn(
    process.execPath,
    [
      "-e",
      `process.stdin.once('data', () => {
        const leaf = require('node:child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], {
          detached: true, stdio: 'ignore', env: {},
        });
        leaf.unref();
        process.stdout.write(String(leaf.pid) + '\\n');
        setTimeout(() => process.exit(0), 2200);
      });`,
    ],
    { detached: true },
  );
  const owner = {};
  const boundary = new PosixProcessBoundary(root.pid!, owner, "idle-monitor-fixture");
  root.once("exit", () => boundary.markRootExited());
  const closed = once(root, "close");
  let leafPid = 0;
  t.after(async () => {
    await Promise.all(terminatePosixProcessBoundaries(owner));
    if (leafPid > 1) { try { process.kill(leafPid, "SIGKILL"); } catch { /* already gone */ } }
    try { root.kill("SIGKILL"); } catch { /* already gone */ }
  });

  // Wait through multiple idle monitor ticks and confirm active uncontained polling keeps 1s cadence.
  await delay(2_500);
  assert.equal(posixMonitorStateForTest().intervalMs, MONITOR_ACTIVE_INTERVAL_MS);

  const output = once(root.stdout, "data");
  root.stdin.write("start\n");
  leafPid = Number(String((await output)[0]).trim());
  assert.ok(leafPid > 1, "detached clean-env helper started");
  await closed;

  assert.doesNotThrow(() => process.kill(leafPid, 0), "detached helper is still alive after parent exit");
  assert.equal(await boundary.releaseIfEmpty(), false, "boundary retains detached helper discovered via monitor");
  assert.deepEqual(await Promise.all(terminatePosixProcessBoundaries(owner)), [true], "owner disposal terminates the helper");
});

test("failed termination of a closed cgroup keeps release polling active until the cgroup empties (CR-1.3)", {
  timeout: 10_000,
}, async (t) => {
  let populated = true;
  let fail = false;
  let released = false;
  const cgroup = new LinuxCgroupBoundary(
    { kind: "linux-cgroup-v2", bootId: "0a1b2c3d-4e5f-4a6b-8c7d-8e9fa0b1c2d3", mountRoot: "/", cgroupPath: "review/leaf-cr13", inode: "42" },
    {
      populated: () => {
        if (fail) throw new Error("transient cgroup read error");
        return populated;
      },
      term: async () => {
        await delay(1_250);
        fail = true;
      },
      kill: () => {},
      remove: () => {},
      close: () => {},
      sleep: delay,
      now: Date.now,
    },
  );
  (cgroup as unknown as { admit: (value: boolean) => void }).admit(true);
  cgroup.onReleased(() => { released = true; });
  const boundary = new PosixProcessBoundary(0, {}, "review-cr13", undefined, undefined, cgroup);
  t.after(async () => {
    fail = false;
    populated = false;
    await boundary.terminate();
  });

  assert.equal(await boundary.releaseIfEmpty(), false);
  assert.equal(await boundary.terminate(), false);
  assert.equal(posixMonitorStateForTest().scheduled, true, "failed termination must re-arm release polling");

  fail = false;
  populated = false;
  const deadline = Date.now() + 3_000;
  while (!released && Date.now() < deadline) await delay(50);
  assert.equal(released, true, "monitor automatically releases the cgroup once it empties");
});

test("an unchanged populated cgroup does not reset backoff on every poll (CR-1.4)", {
  timeout: 15_000,
}, async (t) => {
  let checks = 0;
  let populated = true;
  const cgroup = new LinuxCgroupBoundary(
    { kind: "linux-cgroup-v2", bootId: "0a1b2c3d-4e5f-4a6b-8c7d-8e9fa0b1c2d3", mountRoot: "/", cgroupPath: "review/leaf-cr14", inode: "43" },
    {
      populated: () => {
        checks++;
        return populated;
      },
      term: async () => {},
      kill: () => { populated = false; },
      remove: () => {},
      close: () => {},
      sleep: delay,
      now: Date.now,
    },
  );
  (cgroup as unknown as { admit: (value: boolean) => void }).admit(true);
  const contained = new PosixProcessBoundary(0, {}, "review-contained-cr14", undefined, undefined, cgroup);
  t.after(async () => {
    populated = false;
    await contained.terminate();
  });

  assert.equal(await contained.releaseIfEmpty(), false);
  await delay(8_250);
  assert.ok(checks <= 4, `expected at most 4 cgroup checks with backoff, got ${checks}`);
});

test("cgroup-contained boundaries leave the monitor idle while live and monitor only retained closed cgroups", async (t) => {
  let populated = true;
  const containment = new LinuxCgroupBoundary(
    { kind: "linux-cgroup-v2", bootId: "0a1b2c3d-4e5f-4a6b-8c7d-8e9fa0b1c2d3", mountRoot: "/", cgroupPath: "user.slice/wollipog-test", inode: "42" },
    {
      populated: () => populated,
      term: async () => {},
      kill: () => { populated = false; },
      remove: () => {},
      close: () => {},
      sleep: async () => {},
      now: () => 0,
    },
  );
  // Admit the fake boundary immediately through its internal pipe contract.
  (containment as unknown as { admit: (value: boolean) => void }).admit(true);

  const owner = {};
  const boundary = new PosixProcessBoundary(999_999, owner, "contained-marker", undefined, undefined, containment);
  t.after(async () => {
    populated = false;
    await boundary.terminate();
  });

  assert.equal(posixMonitorStateForTest().scheduled, false, "live cgroup-contained boundary does not start the monitor timer");

  assert.equal(await boundary.releaseIfEmpty(), false, "a populated cgroup stays retained on root close");
  assert.equal(posixMonitorStateForTest().scheduled, true, "closed populated cgroup schedules lightweight release polling");

  populated = false;
  assert.equal(await boundary.releaseIfEmpty(), true, "empty cgroup releases the boundary");
  assert.equal(posixMonitorStateForTest().scheduled, false, "releasing the last boundary stops the monitor timer");
});

test("terminate() returns immediately after a post-exit fresh scan proves zero live processes remain (#5346)", async () => {
  let listCalls = 0;
  let markerCalls = 0;
  let sleepCalls = 0;
  const signals: Array<{ pid: number; signal: NodeJS.Signals }> = [];

  const boundary = new PosixProcessBoundary(42_001, {}, "exited-probe-marker", {
    listProcesses: async () => {
      listCalls += 1;
      return new Map();
    },
    listMarkers: async () => {
      markerCalls += 1;
      return new Map();
    },
    signal: (pid, signal) => {
      signals.push({ pid, signal });
    },
    sleep: async () => {
      sleepCalls += 1;
    },
    now: () => 1_000,
  });

  boundary.markRootExited();
  assert.equal(await boundary.terminate(), true);
  assert.equal(listCalls, 1, "only the initial post-exit process-table scan runs");
  assert.equal(markerCalls, 1, "only the initial exact-marker scan runs");
  assert.equal(sleepCalls, 0, "no graceful-SIGTERM sleep runs when zero live processes remain");
  assert.deepEqual(signals, [], "no signals are sent after root exit with an empty process table");
});

test("a boundary without a root is released only after two empty marker scans in a row", async () => {
  type Scan = { table: PosixProcessTable; markers: PosixMarkedProcessIds };
  const child = { pid: 101, ppid: 1, state: "S", startedAt: "child-start" };
  const empty: Scan = { table: processTable(), markers: new Map() };
  const found: Scan = { table: processTable(child), markers: new Map([["owner", new Set([child.pid])]]) };
  // The table was read before the marked process handed over to a child, and the markers after.
  const handOff: Scan = { table: processTable(root), markers: new Map() };
  let scans: Array<Scan | Error> = [];
  let current: Scan;
  const boundary = new PosixProcessBoundary(0, undefined, "owner", {
    listProcesses: async () => {
      const next = scans.shift()!;
      if (next instanceof Error) throw next;
      current = next;
      return next.table;
    },
    listMarkers: async () => current.markers,
  });
  const release = async (...next: Array<Scan | Error>) => {
    scans = next;
    const released = await boundary.releaseIfEmpty();
    assert.equal(scans.length, 0, "every scan was needed");
    return released;
  };

  assert.equal(await release(handOff, found), false, "the child still carries the marker");
  assert.equal(await release(empty, new Error("unreadable")), false, "a failed scan is not an empty one");
  assert.equal(await release(empty, found), false, "an empty scan from an earlier check does not count");
  assert.equal(await release(empty, empty), true);
});

test("a boundary without a root is not released while its termination is running", async () => {
  const child = { pid: 101, ppid: 1, state: "S", startedAt: "child-start" };
  const owner = {};
  let clock = 0;
  let alive = true;
  let finishScan!: () => void;
  const firstScan = new Promise<void>((resolve) => { finishScan = resolve; });
  const boundary = new PosixProcessBoundary(0, owner, "owner", {
    listProcesses: async () => {
      await firstScan;
      return alive ? processTable(child) : processTable();
    },
    listMarkers: async () => alive ? new Map([["owner", new Set([child.pid])]]) : new Map(),
    signal: () => {},
    sleep: async (milliseconds) => { clock += milliseconds; },
    now: () => clock,
  });

  const terminated = boundary.terminate();
  boundary.releaseFromMonitor(processTable());
  const attempts = [terminated, boundary.releaseIfEmpty(), ...terminatePosixProcessBoundaries(owner)];
  assert.equal(attempts.length, 3, "the boundary is still registered");
  finishScan();
  assert.deepEqual(await Promise.all(attempts), [false, false, false]);

  alive = false;
  assert.deepEqual(await Promise.all(terminatePosixProcessBoundaries(owner)), [true]);
});
