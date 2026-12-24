import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import type { LinuxCgroupBoundary, LinuxCgroupIdentity, ProviderProcessProofStandard } from "./linux-cgroup.js";
import type { LaunchedProcess } from "./windows-launched-process.js";

/** A PID plus its kernel-reported start stamp. The stamp prevents a late cleanup pass from
 * signalling an unrelated process that reused one of the provider tree's PIDs. */
export interface PosixProcessIdentity {
  pid: number;
  ppid: number;
  startedAt: string;
  state?: string;
  /** Linux-only metadata from `/proc/<pid>/stat` (`PF_KTHREAD`) used to skip kernel threads during environ scans. */
  kernelThread?: boolean;
}

export type PosixProcessTable = Map<number, PosixProcessIdentity>;
export type PosixProcessChildrenIndex = Map<number, PosixProcessIdentity[]>;

const PROCESS_TABLE_ARGS = ["-axo", "pid=,ppid=,state=,lstart="];
const LINUX_PF_KTHREAD = 0x00200000n;
const LINUX_START_TICKS = /^[1-9][0-9]{0,19}$/u;
const PROC_STAT_CONCURRENCY = 64;
const PROC_ENVIRON_CONCURRENCY = 32;

export const MONITOR_ACTIVE_INTERVAL_MS = 1_000;
export const MONITOR_MAX_IDLE_INTERVAL_MS = 5_000;

function isProcessGoneError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ESRCH";
}

function isPermissionError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "EACCES" || code === "EPERM";
}

export function parsePosixProcessTable(stdout: string): PosixProcessTable {
  const table: PosixProcessTable = new Map();
  for (const line of stdout.split(/\r?\n/u)) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.+?)\s*$/u.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    const ppid = Number(match[2]);
    if (!Number.isSafeInteger(pid) || pid <= 1 || !Number.isSafeInteger(ppid) || ppid < 0) continue;
    table.set(pid, { pid, ppid, state: match[3]!, startedAt: match[4]! });
  }
  return table;
}

/** Parse Linux `/proc/<pid>/stat`, tolerating spaces and parentheses in the command name. */
export function parseLinuxProcStat(pid: number, raw: string): PosixProcessIdentity | undefined {
  if (!Number.isSafeInteger(pid) || pid <= 1) return undefined;
  const closeParen = raw.lastIndexOf(")");
  if (closeParen === -1 || raw[closeParen + 1] !== " ") return undefined;
  const fields = raw.slice(closeParen + 2).split(" ");
  const state = fields[0];
  const ppid = Number(fields[1]);
  const startedAt = fields[19];
  if (!state || !Number.isSafeInteger(ppid) || ppid < 0 || !startedAt || !/^\d+$/u.test(startedAt)) return undefined;
  const kernelThread = Boolean(fields[6] && /^\d+$/u.test(fields[6]) && (BigInt(fields[6]) & LINUX_PF_KTHREAD) !== 0n);
  return { pid, ppid, state, startedAt, ...(kernelThread ? { kernelThread: true } : {}) };
}

/** Side-table of PIDs whose `/proc/<pid>/stat` returned EACCES/EPERM during a Linux scan (e.g.
 * `hidepid=1`). Unrelated inaccessible PIDs do not block cleanup of readable boundaries, while
 * any boundary whose own unreaped root or tracked PID appears here fails closed. */
const tableInaccessiblePids = new WeakMap<PosixProcessTable, Set<number>>();

/** Side-table of parent PIDs observed gone (`ENOENT`/`ESRCH`) during post-scan revalidation.
 * Their pass-1 rows stay in the table for ancestry discovery only and must never be treated as
 * live or authorize signals. */
const tableDepartedParentPids = new WeakMap<PosixProcessTable, Set<number>>();

interface ReplacedParentRecord {
  original: PosixProcessIdentity;
  replacementStartedAt: string;
}

/** Side-table of parent PIDs whose start stamp changed during post-scan revalidation. Pass-1
 * child rows referencing a replaced parent PID must not be attached to the replacement, while
 * already-owned original parents may still adopt pass-1 children whose start ticks fall in
 * `[original.startedAt, replacementStartedAt)`. */
const tableReplacedParents = new WeakMap<PosixProcessTable, Map<number, ReplacedParentRecord>>();

/** Side-table of child PIDs whose start tick tied a mid-scan replaced parent's start tick and
 * whose PPID was re-verified after the replacement was observed. */
const tableVerifiedReplacementChildren = new WeakMap<PosixProcessTable, Set<number>>();

function recordTableInaccessiblePid(table: PosixProcessTable, pid: number): void {
  let set = tableInaccessiblePids.get(table);
  if (!set) {
    set = new Set<number>();
    tableInaccessiblePids.set(table, set);
  }
  set.add(pid);
}

function recordTableVerifiedReplacementChild(table: PosixProcessTable, pid: number): void {
  let set = tableVerifiedReplacementChildren.get(table);
  if (!set) {
    set = new Set<number>();
    tableVerifiedReplacementChildren.set(table, set);
  }
  set.add(pid);
}

function recordTableDepartedParentPid(table: PosixProcessTable, pid: number): void {
  let set = tableDepartedParentPids.get(table);
  if (!set) {
    set = new Set<number>();
    tableDepartedParentPids.set(table, set);
  }
  set.add(pid);
}

function recordTableReplacedParent(
  table: PosixProcessTable,
  pid: number,
  original: PosixProcessIdentity,
  replacementStartedAt: string,
): void {
  let map = tableReplacedParents.get(table);
  if (!map) {
    map = new Map<number, ReplacedParentRecord>();
    tableReplacedParents.set(table, map);
  }
  map.set(pid, { original, replacementStartedAt });
}

/** Test-only helper to inspect PIDs marked inaccessible on a Linux process table snapshot. */
export function inaccessiblePidsForTable(table: PosixProcessTable): ReadonlySet<number> | undefined {
  return tableInaccessiblePids.get(table);
}

type LinuxStatReadResult =
  | { kind: "ok"; identity: PosixProcessIdentity }
  | { kind: "gone" }
  | { kind: "inaccessible" };

export interface LinuxProcIoForTest {
  readdir?(path: string): Promise<string[]>;
  readStat?(pid: number): Promise<string>;
}

async function readLinuxProcessStatInternal(
  pid: number,
  procRoot: string,
  io?: LinuxProcIoForTest,
): Promise<LinuxStatReadResult> {
  if (!Number.isSafeInteger(pid) || pid <= 1) return { kind: "gone" };
  try {
    const raw = io?.readStat ? await io.readStat(pid) : await readFile(`${procRoot}/${pid}/stat`, "utf8");
    const identity = parseLinuxProcStat(pid, raw);
    return identity ? { kind: "ok", identity } : { kind: "gone" };
  } catch (error) {
    if (isProcessGoneError(error)) return { kind: "gone" };
    if (isPermissionError(error)) return { kind: "inaccessible" };
    throw error;
  }
}

export async function readLinuxProcessIdentity(
  pid: number,
  procRoot = "/proc",
): Promise<PosixProcessIdentity | undefined> {
  const result = await readLinuxProcessStatInternal(pid, procRoot);
  return result.kind === "ok" ? result.identity : undefined;
}

export async function listLinuxProcesses(
  procRoot = "/proc",
  io?: LinuxProcIoForTest,
): Promise<PosixProcessTable> {
  const names = io?.readdir ? await io.readdir(procRoot) : await readdir(procRoot);
  const pids: number[] = [];
  for (const name of names) {
    if (!/^[1-9][0-9]*$/u.test(name)) continue;
    const pid = Number(name);
    if (Number.isSafeInteger(pid) && pid > 1) pids.push(pid);
  }
  const table: PosixProcessTable = new Map();
  // Bound concurrency so /proc inspection cannot exhaust the runner's file descriptors.
  // ENOENT/ESRCH proves exit; EACCES/EPERM is recorded per-PID so unrelated hidepid=1 entries do
  // not break other boundaries while owned/root inaccessible PIDs fail closed; EMFILE/EIO/EISDIR
  // propagates and fails the scan.
  for (let offset = 0; offset < pids.length; offset += PROC_STAT_CONCURRENCY) {
    await Promise.all(pids.slice(offset, offset + PROC_STAT_CONCURRENCY).map(async (pid) => {
      const result = await readLinuxProcessStatInternal(pid, procRoot, io);
      if (result.kind === "ok") table.set(pid, result.identity);
      else if (result.kind === "inaccessible") recordTableInaccessiblePid(table, pid);
    }));
  }
  // Revalidate any parent PID that has children in this snapshot after all batches finish so a
  // parent that exited and had its PID recycled mid-scan cannot attach a foreign child to its
  // earlier start stamp.
  const parentPids = new Set<number>();
  for (const proc of table.values()) {
    if (proc.ppid > 1 && table.has(proc.ppid)) parentPids.add(proc.ppid);
  }
  if (parentPids.size > 0) {
    const parents = [...parentPids];
    for (let offset = 0; offset < parents.length; offset += PROC_STAT_CONCURRENCY) {
      await Promise.all(parents.slice(offset, offset + PROC_STAT_CONCURRENCY).map(async (ppid) => {
        const original = table.get(ppid);
        if (!original) return;
        const rechecked = await readLinuxProcessStatInternal(ppid, procRoot, io);
        if (rechecked.kind === "inaccessible") {
          // Keep the pass-1 row for ancestry only so a helper beneath a parent that just became
          // non-dumpable is still discovered, while marking the parent both inaccessible (fail
          // closed) and departed (never signal from pass-1 identity).
          recordTableInaccessiblePid(table, ppid);
          recordTableDepartedParentPid(table, ppid);
        } else if (rechecked.kind === "gone") {
          // Keep the pass-1 row for ancestry only so a detached helper whose parent exited between
          // pass 1 and pass 2 still links through it, while live/signal checks treat it as gone.
          recordTableDepartedParentPid(table, ppid);
        } else if (rechecked.kind === "ok" && rechecked.identity.startedAt !== original.startedAt) {
          // PID was recycled mid-scan: publish the replacement identity (so its own parent link
          // remains visible) and record the original identity for bounded pre-replacement ancestry.
          table.set(ppid, rechecked.identity);
          recordTableReplacedParent(table, ppid, original, rechecked.identity.startedAt);
        }
      }));
    }
  }
  // If any parent PID was recycled mid-scan and a pass-1 child tied the replacement's start tick,
  // re-read that child once after observing the replacement: if its PPID still names the recycled
  // PID with the same start tick, it belongs to the replacement (earlier generations' children are
  // reparented before a PID can be reused).
  const replacedParents = tableReplacedParents.get(table);
  if (replacedParents?.size) {
    const tiedChildren: PosixProcessIdentity[] = [];
    for (const proc of table.values()) {
      const replaced = replacedParents.get(proc.ppid);
      if (replaced && proc.startedAt === replaced.replacementStartedAt) {
        tiedChildren.push(proc);
      }
    }
    for (let offset = 0; offset < tiedChildren.length; offset += PROC_STAT_CONCURRENCY) {
      await Promise.all(tiedChildren.slice(offset, offset + PROC_STAT_CONCURRENCY).map(async (child) => {
        const rechecked = await readLinuxProcessStatInternal(child.pid, procRoot, io);
        if (rechecked.kind === "ok" &&
            rechecked.identity.startedAt === child.startedAt &&
            rechecked.identity.ppid === child.ppid) {
          recordTableVerifiedReplacementChild(table, child.pid);
        }
      }));
    }
  }
  return table;
}

export function listPosixProcesses(): Promise<PosixProcessTable> {
  if (process.platform === "linux") return listLinuxProcesses();
  return new Promise((resolve, reject) => {
    execFile("ps", PROCESS_TABLE_ARGS, { maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => {
      if (error) reject(error);
      else resolve(parsePosixProcessTable(String(stdout)));
    });
  });
}

function readSinglePosixProcess(pid: number): Promise<PosixProcessIdentity | undefined> {
  if (!Number.isSafeInteger(pid) || pid <= 1) return Promise.resolve(undefined);
  if (process.platform === "linux") return readLinuxProcessIdentity(pid);
  return new Promise((resolve) => {
    execFile("ps", ["-p", String(pid), "-o", "pid=,ppid=,state=,lstart="], { maxBuffer: 64 * 1024 }, (error, stdout) => {
      if (error) resolve(undefined);
      else resolve(parsePosixProcessTable(String(stdout)).get(pid));
    });
  });
}

/** Linux reports start times to userland in ticks of 10 ms. */
const LINUX_TICK_MS = 10;
const LINUX_START_TOLERANCE_MS = 100;
/** `ps` reports whole seconds. */
const PS_START_TOLERANCE_MS = 1_500;

/** `ps` elapsed time, `[[dd-]hh:]mm:ss`, in milliseconds. */
export function parsePsElapsed(text: string): number | undefined {
  const match = /^(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+)$/u.exec(text);
  if (!match) return undefined;
  const [days, hours, minutes, seconds] = match.slice(1).map((part) => Number(part ?? 0));
  return (((days! * 24 + hours!) * 60 + minutes!) * 60 + seconds!) * 1_000;
}

/** Find the process a launch on another thread created, so that this thread can end it. It must be a
 * child of this runner and have started during that launch. `gone`: it has ended, because nothing has
 * its PID, or only something that is not this runner's child. Undefined: that cannot be told, and
 * whatever has the PID must be left alone. */
export async function identifyLaunchedPosixProcess({ pid, from, to }: LaunchedProcess): Promise<PosixProcessIdentity | "gone" | undefined> {
  let found: PosixProcessIdentity | undefined;
  let elapsedMs: number | undefined;
  let tolerance = LINUX_START_TOLERANCE_MS;
  if (process.platform === "linux") {
    try {
      found = parseLinuxProcStat(pid, await readFile(`/proc/${pid}/stat`, "utf8"));
      elapsedMs = Number((await readFile("/proc/uptime", "utf8")).split(" ")[0]) * 1_000 - Number(found?.startedAt) * LINUX_TICK_MS;
    } catch (error) { return isProcessGoneError(error) ? "gone" : undefined; }
  } else {
    tolerance = PS_START_TOLERANCE_MS;
    const output = await new Promise<string | undefined>((resolve) => {
      execFile("ps", ["-p", String(pid), "-o", "pid=,ppid=,state=,etime=,lstart="], { maxBuffer: 64 * 1024 }, (error, stdout, stderr) => {
        // An exit status of 1 without any output is how `ps` says that there is no such process.
        const missing = (error as { code?: unknown } | null)?.code === 1 && !String(stdout).trim() && !String(stderr).trim();
        resolve(error && !missing ? undefined : String(stdout).trim());
      });
    });
    if (output === "") return "gone";
    const fields = /^(\d+\s+\d+\s+\S+)\s+(\S+)\s+(.+)$/u.exec(output ?? "");
    if (fields) {
      found = parsePosixProcessTable(`${fields[1]} ${fields[3]}`).get(pid);
      elapsedMs = parsePsElapsed(fields[2]!);
    }
  }
  const startedAt = Date.now() - (elapsedMs ?? NaN);
  if (!found) return undefined;
  if (found.ppid !== process.pid || found.state?.startsWith("Z")) return "gone";
  return startedAt >= from - tolerance && startedAt <= to + tolerance ? found : undefined;
}

let cachedSelfStartTicks: bigint | null | undefined;
function currentLinuxProcessStartTicks(): bigint | undefined {
  if (process.platform !== "linux") return undefined;
  if (cachedSelfStartTicks === undefined) {
    try {
      const identity = parseLinuxProcStat(process.pid, readFileSync("/proc/self/stat", "utf8"));
      cachedSelfStartTicks = identity && LINUX_START_TICKS.test(identity.startedAt) ? BigInt(identity.startedAt) : null;
    } catch {
      cachedSelfStartTicks = null;
    }
  }
  return cachedSelfStartTicks ?? undefined;
}

export const DESCENDANT_MARKER_ENV = "WOLLIPOG_DESCENDANT_BOUNDARY";
export const WORKTREE_DESCENDANT_MARKER_ENV = "WOLLIPOG_WORKTREE_DESCENDANT_BOUNDARY";

export type PosixMarkedProcessIds = Map<string, Set<number>>;

export interface LinuxMarkerScanOptions {
  procRoot?: string;
  uid?: number;
  /** Skip Linux processes whose monotonic boottime start ticks strictly predate this floor. */
  minStartedAtTicks?: bigint;
}

function addMarkedProcess(result: PosixMarkedProcessIds, marker: string, pid: number): void {
  if (!marker) return;
  const matches = result.get(marker) ?? new Set<number>();
  matches.add(pid);
  result.set(marker, matches);
}

export async function listEnvironmentMarkedProcessIds(
  table: PosixProcessTable,
  environmentName: string,
  options: LinuxMarkerScanOptions = {},
): Promise<PosixMarkedProcessIds> {
  const result: PosixMarkedProcessIds = new Map();
  if (process.platform === "linux" || options.procRoot !== undefined) {
    const procRoot = options.procRoot ?? "/proc";
    const myUid = options.uid ?? process.geteuid?.() ?? process.getuid?.();
    const minStart = options.minStartedAtTicks;
    const prefix = Buffer.from(`${environmentName}=`);
    const pids: number[] = [];
    const departedParents = tableDepartedParentPids.get(table);
    for (const proc of table.values()) {
      // Kernel threads have no userspace environment, Linux zombies release mm before EXIT_ZOMBIE,
      // and pass-2 departed parents exist only as pass-1 ancestry evidence.
      if (proc.kernelThread || departedParents?.has(proc.pid)) continue;
      if (proc.state?.startsWith("Z") || proc.state?.startsWith("X")) continue;
      if (minStart !== undefined && LINUX_START_TICKS.test(proc.startedAt) && BigInt(proc.startedAt) < minStart) continue;
      pids.push(proc.pid);
    }
    // Bound concurrency so /proc inspection cannot exhaust the runner's file descriptors.
    for (let offset = 0; offset < pids.length; offset += PROC_ENVIRON_CONCURRENCY) {
      await Promise.all(pids.slice(offset, offset + PROC_ENVIRON_CONCURRENCY).map(async (pid) => {
        try {
          // For non-root callers, /proc/<pid>/environ is 0400 owned by task_dump_owner (euid or root
          // when non-dumpable), so a mismatched directory owner cannot be read anyway. Checking stat
          // avoids repeated EACCES error allocations across unrelated system daemons.
          if (myUid !== undefined && myUid !== 0) {
            const info = await stat(`${procRoot}/${pid}`);
            if (info.uid !== myUid) return;
          }
          const environ = await readFile(`${procRoot}/${pid}/environ`);
          let cursor = 0;
          while (cursor < environ.length) {
            const end = environ.indexOf(0, cursor);
            const limit = end === -1 ? environ.length : end;
            const entry = environ.subarray(cursor, limit);
            if (entry.subarray(0, prefix.length).equals(prefix)) {
              addMarkedProcess(result, entry.subarray(prefix.length).toString("utf8"), pid);
              break;
            }
            if (end === -1) break;
            cursor = end + 1;
          }
        } catch {
          /* exited or belongs to a uid whose environment is unreadable */
        }
      }));
    }
    return result;
  }

  // macOS/BSD have no procfs environ file. `ps eww` appends each visible process environment to
  // command output; inspect it in memory only and never include it in diagnostics.
  const output = await new Promise<string>((resolve, reject) => {
    execFile("ps", ["eww", "-axo", "pid=,command="], { maxBuffer: 64 * 1024 * 1024 }, (error, stdout) => {
      if (error) reject(error);
      else resolve(String(stdout));
    });
  });
  return parseEnvironmentMarkedProcessIds(output, table, environmentName);
}

export function listMarkedProcessIds(table: PosixProcessTable): Promise<PosixMarkedProcessIds> {
  // Session descendant markers are random per-launch values generated by this runner process, so
  // processes started strictly before this runner cannot carry one.
  return listEnvironmentMarkedProcessIds(table, DESCENDANT_MARKER_ENV, {
    minStartedAtTicks: currentLinuxProcessStartTicks(),
  });
}

/** Parse appended ps environment tokens, ignoring earlier argv decoys. */
export function parseEnvironmentMarkedProcessIds(
  output: string,
  table: PosixProcessTable,
  environmentName: string,
): PosixMarkedProcessIds {
  const result: PosixMarkedProcessIds = new Map();
  const prefix = `${environmentName}=`;
  for (const line of output.split(/\r?\n/u)) {
    const match = /^\s*(\d+)\s+(.+)$/u.exec(line);
    if (!match) continue;
    let markerEntry: string | undefined;
    for (const entry of match[2]!.split(/\s+/u)) {
      if (entry.startsWith(prefix)) markerEntry = entry;
    }
    if (!markerEntry) continue;
    const pid = Number(match[1]);
    if (table.has(pid)) addMarkedProcess(result, markerEntry.slice(prefix.length), pid);
  }
  return result;
}

export interface PosixMarkedProcessSnapshot {
  table: PosixProcessTable;
  markedProcessIds: PosixMarkedProcessIds;
}

interface PosixMarkerScanBatch {
  started: boolean;
  promise: Promise<PosixMarkedProcessSnapshot>;
}

/** Coalesce calls made before enumeration starts. A caller arriving after the batch starts gets a
 * new snapshot, preserving post-spawn, post-close, and post-signal freshness barriers. */
export class PosixMarkerScanner {
  private pending?: PosixMarkerScanBatch;

  constructor(
    private readonly listProcesses: () => Promise<PosixProcessTable> = listPosixProcesses,
    private readonly listMarkers: (table: PosixProcessTable) => Promise<PosixMarkedProcessIds> = listMarkedProcessIds,
  ) {}

  snapshot(): Promise<PosixMarkedProcessSnapshot> {
    if (!this.pending || this.pending.started) {
      const batch = { started: false } as PosixMarkerScanBatch;
      batch.promise = Promise.resolve().then(async () => {
        batch.started = true;
        const table = await this.listProcesses();
        return { table, markedProcessIds: await this.listMarkers(table) };
      }).finally(() => {
        if (this.pending === batch) this.pending = undefined;
      });
      this.pending = batch;
    }
    return this.pending.promise;
  }
}

const markerScanner = new PosixMarkerScanner();
const worktreeMarkerScanner = new PosixMarkerScanner(
  listPosixProcesses,
  (table) => listEnvironmentMarkedProcessIds(table, WORKTREE_DESCENDANT_MARKER_ENV),
);

function sameProcess(expected: PosixProcessIdentity, current: PosixProcessIdentity | undefined): boolean {
  return current?.startedAt === expected.startedAt;
}

export function ownsPosixRootProcessGroup(
  rootPid: number,
  owned: Map<number, PosixProcessIdentity>,
  table: PosixProcessTable,
): boolean {
  if (tableDepartedParentPids.get(table)?.has(rootPid)) return false;
  const root = owned.get(rootPid);
  return root !== undefined && sameProcess(root, table.get(rootPid));
}

/** Build a parent-PID adjacency index once per process table so multi-boundary extension runs in O(N). */
export function buildProcessChildrenIndex(table: PosixProcessTable): PosixProcessChildrenIndex {
  const replacedParents = tableReplacedParents.get(table);
  const verifiedChildren = tableVerifiedReplacementChildren.get(table);
  const index: PosixProcessChildrenIndex = new Map();
  for (const process of table.values()) {
    const replaced = replacedParents?.get(process.ppid);
    if (replaced) {
      // Children started strictly after a mid-scan replacement's own start tick belong to it; a
      // same-tick child is admitted only when a post-replacement stat recheck confirmed its PPID.
      const strictlyAfter = LINUX_START_TICKS.test(process.startedAt) &&
        LINUX_START_TICKS.test(replaced.replacementStartedAt) &&
        BigInt(process.startedAt) > BigInt(replaced.replacementStartedAt);
      const verifiedSameTick = process.startedAt === replaced.replacementStartedAt &&
        Boolean(verifiedChildren?.has(process.pid));
      if (!strictlyAfter && !verifiedSameTick) {
        continue;
      }
    }
    let children = index.get(process.ppid);
    if (!children) {
      children = [];
      index.set(process.ppid, children);
    }
    children.push(process);
  }
  return index;
}

function childPredatesLinuxParent(parent: PosixProcessIdentity, child: PosixProcessIdentity): boolean {
  return LINUX_START_TICKS.test(parent.startedAt) &&
    LINUX_START_TICKS.test(child.startedAt) &&
    BigInt(child.startedAt) < BigInt(parent.startedAt);
}

function childWithinReplacedParentWindow(
  original: PosixProcessIdentity,
  replacementStartedAt: string,
  child: PosixProcessIdentity,
): boolean {
  if (!LINUX_START_TICKS.test(original.startedAt) ||
      !LINUX_START_TICKS.test(replacementStartedAt) ||
      !LINUX_START_TICKS.test(child.startedAt)) {
    return false;
  }
  const childStart = BigInt(child.startedAt);
  return childStart >= BigInt(original.startedAt) && childStart < BigInt(replacementStartedAt);
}

/** Add every descendant of any already-owned live process. Starting from the whole owned set lets
 * the monitor keep following an escaped session even after its original provider parent exits. */
export function extendOwnedProcessTree(
  owned: Map<number, PosixProcessIdentity>,
  table: PosixProcessTable,
  childrenByPpid?: PosixProcessChildrenIndex,
): number {
  if (owned.size === 0) return 0;
  const replacedParents = tableReplacedParents.get(table);
  const queue: Array<{ proc: PosixProcessIdentity; replaced?: ReplacedParentRecord }> = [];
  const visitedReplacedPids = new Set<number>();
  for (const process of owned.values()) {
    if (sameProcess(process, table.get(process.pid))) {
      queue.push({ proc: process });
    } else {
      const replaced = replacedParents?.get(process.pid);
      if (replaced && sameProcess(process, replaced.original)) {
        visitedReplacedPids.add(process.pid);
        queue.push({ proc: process, replaced });
      }
    }
  }
  if (queue.length === 0) return 0;
  const index = childrenByPpid ?? buildProcessChildrenIndex(table);
  let childrenOfReplacedParent: Map<number, PosixProcessIdentity[]> | undefined;
  let replacedOriginalsByPpid: Map<number, ReplacedParentRecord[]> | undefined;
  if (replacedParents?.size) {
    childrenOfReplacedParent = new Map();
    for (const proc of table.values()) {
      if (!replacedParents.has(proc.ppid)) continue;
      let list = childrenOfReplacedParent.get(proc.ppid);
      if (!list) {
        list = [];
        childrenOfReplacedParent.set(proc.ppid, list);
      }
      list.push(proc);
    }
    replacedOriginalsByPpid = new Map();
    for (const record of replacedParents.values()) {
      let list = replacedOriginalsByPpid.get(record.original.ppid);
      if (!list) {
        list = [];
        replacedOriginalsByPpid.set(record.original.ppid, list);
      }
      list.push(record);
    }
  }
  let added = 0;
  for (let cursor = 0; cursor < queue.length; cursor++) {
    const { proc: parent, replaced } = queue[cursor]!;
    if (replaced) {
      const children = childrenOfReplacedParent?.get(parent.pid);
      if (children) {
        for (const child of children) {
          if (owned.has(child.pid) || !childWithinReplacedParentWindow(parent, replaced.replacementStartedAt, child)) {
            continue;
          }
          owned.set(child.pid, child);
          added++;
          queue.push({ proc: child });
        }
      }
      const nestedReplaced = replacedOriginalsByPpid?.get(parent.pid);
      if (nestedReplaced) {
        for (const childRecord of nestedReplaced) {
          if (visitedReplacedPids.has(childRecord.original.pid) ||
              !childWithinReplacedParentWindow(parent, replaced.replacementStartedAt, childRecord.original)) {
            continue;
          }
          visitedReplacedPids.add(childRecord.original.pid);
          queue.push({ proc: childRecord.original, replaced: childRecord });
        }
      }
      continue;
    }
    const children = index.get(parent.pid);
    if (children) {
      for (const child of children) {
        if (owned.has(child.pid) || childPredatesLinuxParent(parent, child)) continue;
        owned.set(child.pid, child);
        added++;
        queue.push({ proc: child });
      }
    }
    const replacedChildren = replacedOriginalsByPpid?.get(parent.pid);
    if (replacedChildren) {
      for (const childRecord of replacedChildren) {
        if (visitedReplacedPids.has(childRecord.original.pid) || childPredatesLinuxParent(parent, childRecord.original)) {
          continue;
        }
        visitedReplacedPids.add(childRecord.original.pid);
        queue.push({ proc: childRecord.original, replaced: childRecord });
      }
    }
  }
  return added;
}

function liveOwned(
  owned: Map<number, PosixProcessIdentity>,
  table: PosixProcessTable,
): PosixProcessIdentity[] {
  const departed = tableDepartedParentPids.get(table);
  return [...owned.values()].filter((process) => {
    if (departed?.has(process.pid)) return false;
    const current = table.get(process.pid);
    return sameProcess(process, current) && !current?.state?.startsWith("Z");
  });
}

function signalIdentity(
  process: PosixProcessIdentity,
  table: PosixProcessTable,
  signal: NodeJS.Signals,
  kill: (pid: number, signal: NodeJS.Signals) => void = globalThis.process.kill.bind(globalThis.process),
): boolean {
  if (tableDepartedParentPids.get(table)?.has(process.pid)) return false;
  if (!sameProcess(process, table.get(process.pid))) return false;
  try {
    kill(process.pid, signal);
    return true;
  } catch {
    /* exited between the identity check and signal */
    return false;
  }
}

export function nextMonitorIntervalMs(currentIntervalMs: number, changed: boolean): number {
  return changed ? MONITOR_ACTIVE_INTERVAL_MS : Math.min(MONITOR_MAX_IDLE_INTERVAL_MS, Math.max(MONITOR_ACTIVE_INTERVAL_MS, currentIntervalMs) * 2);
}

/** Compute the remaining delay to maintain start-to-start cadence when enumeration takes time. */
export function computeMonitorDelayMs(intervalMs: number, elapsedMs: number): number {
  return Math.max(0, intervalMs - Math.max(0, elapsedMs));
}

const boundaries = new Set<PosixProcessBoundary>();
let refreshTimer: ReturnType<typeof setTimeout> | undefined;
let monitorIntervalMs = MONITOR_ACTIVE_INTERVAL_MS;
let monitorTickInFlight = false;
let nextSnapshotSeq = 0;
let refreshInFlight: Promise<{ table: PosixProcessTable; seq: number }> | undefined;

function refreshTable(): Promise<{ table: PosixProcessTable; seq: number }> {
  if (!refreshInFlight) {
    const seq = ++nextSnapshotSeq;
    refreshInFlight = listPosixProcesses()
      .then((table) => ({ table, seq }))
      .finally(() => { refreshInFlight = undefined; });
  }
  return refreshInFlight;
}

function monitorRequirements(): { uncontained: boolean; closedContained: boolean } {
  let uncontained = false;
  let closedContained = false;
  for (const boundary of boundaries) {
    if (boundary.isTestControlled()) continue;
    if (!boundary.containmentIdentity) uncontained = true;
    else if (boundary.needsContainmentReleaseMonitor()) closedContained = true;
    if (uncontained && closedContained) break;
  }
  return { uncontained, closedContained };
}

async function refreshAllWithChangeTracking(): Promise<{ table: PosixProcessTable; seq: number; changed: boolean }> {
  const liveUncontained: PosixProcessBoundary[] = [];
  for (const boundary of boundaries) {
    if (!boundary.containmentIdentity && !boundary.isTestControlled()) liveUncontained.push(boundary);
  }
  let table: PosixProcessTable;
  let seq: number;
  if (liveUncontained.length > 0) {
    const snapshot = await refreshTable();
    table = snapshot.table;
    seq = snapshot.seq;
  } else {
    table = new Map<number, PosixProcessIdentity>();
    seq = ++nextSnapshotSeq;
  }
  let changed = false;
  if (liveUncontained.length > 0) {
    const childrenByPpid = buildProcessChildrenIndex(table);
    for (const boundary of liveUncontained) {
      if (boundary.extend(table, childrenByPpid, seq)) changed = true;
    }
  }
  const beforeSize = boundaries.size;
  for (const boundary of [...boundaries]) {
    if (!boundary.isTestControlled()) boundary.releaseFromMonitor(table, seq);
  }
  if (boundaries.size !== beforeSize) changed = true;
  return { table, seq, changed };
}

async function refreshAll(): Promise<PosixProcessTable> {
  return (await refreshAllWithChangeTracking()).table;
}

async function runMonitorTick(): Promise<void> {
  monitorTickInFlight = true;
  const tickStartedAt = Date.now();
  try {
    const need = monitorRequirements();
    if (!need.uncontained && !need.closedContained) {
      monitorIntervalMs = MONITOR_ACTIVE_INTERVAL_MS;
      return;
    }
    let changed = false;
    try {
      changed = (await refreshAllWithChangeTracking()).changed;
    } catch {
      /* keep monitoring on transient enumeration failures */
    }
    // Keep the 1s start-to-start cadence whenever any uncontained boundary is active so parent-link
    // tracking retains its capture window for detached clean-environment helpers (Linux reads /proc
    // directly with zero ps spawns). Back off when only closed populated cgroups await release.
    const nextNeed = monitorRequirements();
    monitorIntervalMs = nextNeed.uncontained
      ? MONITOR_ACTIVE_INTERVAL_MS
      : nextMonitorIntervalMs(monitorIntervalMs, changed);
  } finally {
    const elapsedMs = Math.max(0, Date.now() - tickStartedAt);
    monitorTickInFlight = false;
    syncMonitor(false, computeMonitorDelayMs(monitorIntervalMs, elapsedMs));
  }
}

function syncMonitor(resetBackoff = false, delayOverrideMs?: number): void {
  const need = monitorRequirements();
  if (!need.uncontained && !need.closedContained) {
    if (refreshTimer) {
      clearTimeout(refreshTimer);
      refreshTimer = undefined;
    }
    monitorIntervalMs = MONITOR_ACTIVE_INTERVAL_MS;
    return;
  }
  if (resetBackoff || need.uncontained) {
    const shouldReschedule = refreshTimer !== undefined && monitorIntervalMs > MONITOR_ACTIVE_INTERVAL_MS;
    monitorIntervalMs = MONITOR_ACTIVE_INTERVAL_MS;
    if (shouldReschedule) {
      clearTimeout(refreshTimer);
      refreshTimer = undefined;
    }
  }
  if (refreshTimer || monitorTickInFlight) return;
  const delayMs = delayOverrideMs !== undefined ? Math.min(delayOverrideMs, monitorIntervalMs) : monitorIntervalMs;
  // One shared timer covers active uncontained boundaries (1s start-to-start cadence; direct /proc
  // on Linux with zero ps spawns) and closed cgroups awaiting retained work (1s -> 5s backoff).
  refreshTimer = setTimeout(() => {
    refreshTimer = undefined;
    void runMonitorTick();
  }, delayMs);
  refreshTimer.unref?.();
}

/** Read-only monitor state for deterministic verification tests. */
export function posixMonitorStateForTest(): { scheduled: boolean; intervalMs: number } {
  return { scheduled: refreshTimer !== undefined || monitorTickInFlight, intervalMs: monitorIntervalMs };
}

/** Allocate the next monotonic snapshot sequence number for deterministic test interleavings. */
export function allocateSnapshotSeqForTest(): number {
  return ++nextSnapshotSeq;
}

/** Internal-only deterministic seam for process-boundary tests. Production construction never
 * supplies this object, and no runner configuration or provider input can select it. */
export interface PosixProcessBoundaryTestRuntime {
  listProcesses(): Promise<PosixProcessTable>;
  listMarkers?(table: PosixProcessTable): Promise<PosixMarkedProcessIds>;
  signal?(pid: number, signal: NodeJS.Signals): void;
  sleep?(milliseconds: number): Promise<void>;
  now?(): number;
}

export class PosixProcessBoundary {
  private readonly owned = new Map<number, PosixProcessIdentity>();
  private lastAppliedSnapshotSeq = 0;
  private lastAppliedTable?: PosixProcessTable;
  private releaseCheck?: Promise<boolean>;
  private released = false;
  private rootClosed = false;
  private rootExited = false;
  private rootExitWaiters: Array<() => void> = [];
  private terminating?: Promise<boolean>;
  /** Called with everything tracked whenever that may have changed, so another thread can take over. */
  onTracked?: (processes: PosixProcessIdentity[]) => void;

  constructor(
    readonly rootPid: number,
    readonly owner?: object,
    private readonly marker?: string,
    private readonly testRuntime?: PosixProcessBoundaryTestRuntime,
    private readonly scanner: PosixMarkerScanner = markerScanner,
    private readonly containment?: LinuxCgroupBoundary,
  ) {
    boundaries.add(this);
    if (testRuntime) return;
    if (!containment) {
      syncMonitor(true);
      // Seed the unreaped root PID directly without a full process-table or environ scan; close
      // and terminate still run refreshFresh() with exact marker discovery.
      if (this.rootPid > 1) void this.seedRootProcess().catch(() => {});
    }
  }

  get proofStandard(): ProviderProcessProofStandard {
    return this.containment ? "linux-cgroup-v2" : "marker-parent-links";
  }

  get containmentIdentity(): Readonly<LinuxCgroupIdentity> | undefined {
    return this.containment?.identity;
  }

  isTestControlled(): boolean {
    return this.testRuntime !== undefined;
  }

  needsContainmentReleaseMonitor(): boolean {
    return Boolean(this.containment && this.rootClosed && !this.released && !this.terminating);
  }

  private async seedRootProcess(): Promise<void> {
    if (this.rootExited || this.rootPid <= 1 || this.owned.has(this.rootPid)) return;
    const root = await readSinglePosixProcess(this.rootPid);
    if (root && !this.rootExited && !this.owned.has(this.rootPid)) {
      this.owned.set(this.rootPid, root);
      this.reportTracked();
    }
  }

  /** Take over what another owner of the same marker had tracked. As with everything tracked, a
   * process that no longer has the same start stamp is never signalled. */
  adopt(processes: Iterable<PosixProcessIdentity>): void {
    for (const process of processes) this.owned.set(process.pid, process);
  }

  /** Stop tracking, because the caller stays the owner. */
  disown(): void {
    this.release();
  }

  private reportTracked(): void {
    this.onTracked?.([...this.owned.values()]);
  }

  private hasInaccessibleTrackedPid(table: PosixProcessTable): boolean {
    const inaccessible = tableInaccessiblePids.get(table);
    if (!inaccessible?.size) return false;
    if (this.rootPid > 1 && !this.rootExited && inaccessible.has(this.rootPid)) return true;
    for (const pid of this.owned.keys()) {
      // Once Node reaps rootPid (`rootExited`), its numeric PID can be recycled by an unrelated
      // process; only non-root tracked descendants (or an unreaped root) match here.
      if (pid === this.rootPid) continue;
      if (inaccessible.has(pid)) return true;
    }
    return false;
  }

  private async refreshFresh(): Promise<{ table: PosixProcessTable; seq: number; supersededWithLiveWork: boolean }> {
    const seq = ++nextSnapshotSeq;
    const ownedBeforeScan = new Map(this.owned);
    let table: PosixProcessTable;
    let markedProcessIds: PosixMarkedProcessIds | undefined;
    if (this.marker) {
      if (this.testRuntime) {
        table = await this.testRuntime.listProcesses();
        markedProcessIds = await this.testRuntime.listMarkers?.(table) ?? new Map();
      } else {
        const snapshot = await this.scanner.snapshot();
        table = snapshot.table;
        markedProcessIds = snapshot.markedProcessIds;
      }
    } else {
      table = this.testRuntime ? await this.testRuntime.listProcesses() : await listPosixProcesses();
    }
    // If a newer snapshot was already applied while this scan was in flight, never overwrite newer
    // identities or authorize signals from the stale table. Reconcile any still-live marked PIDs
    // against the latest applied snapshot and return that latest snapshot for callers.
    if (seq < this.lastAppliedSnapshotSeq && this.lastAppliedTable) {
      const latest = this.lastAppliedTable;
      const latestDeparted = tableDepartedParentPids.get(latest);
      let sawMarkedOrLiveInOlderTable = liveOwned(ownedBeforeScan, table).length > 0;
      if (markedProcessIds && this.marker) {
        const markedPids = markedProcessIds.get(this.marker);
        if (markedPids?.size) sawMarkedOrLiveInOlderTable = true;
        for (const pid of markedPids ?? []) {
          const process = table.get(pid);
          if (process && !this.owned.has(pid) && !latestDeparted?.has(pid) && sameProcess(process, latest.get(pid))) {
            this.owned.set(pid, process);
          }
        }
      }
      const latestRoot = latest.get(this.rootPid);
      if (latestRoot && !this.rootExited && !this.owned.has(this.rootPid) && !latestDeparted?.has(this.rootPid)) {
        this.owned.set(this.rootPid, latestRoot);
      }
      extendOwnedProcessTree(this.owned, latest);
      return { table: latest, seq: this.lastAppliedSnapshotSeq, supersededWithLiveWork: sawMarkedOrLiveInOlderTable };
    }
    if (markedProcessIds && this.marker) {
      for (const pid of markedProcessIds.get(this.marker) ?? []) {
        const process = table.get(pid);
        if (process) this.owned.set(pid, process);
      }
    }
    // While Node still owns a live child handle, the spawn PID is authoritative even when a
    // set-id wrapper makes /proc/<pid>/environ unreadable. Once exit is observed, only the exact
    // inherited marker may add identities.
    const root = table.get(this.rootPid);
    if (root && !this.rootExited && !this.owned.has(this.rootPid)) this.owned.set(this.rootPid, root);
    this.extend(table, undefined, seq);
    this.reportTracked();
    return { table, seq, supersededWithLiveWork: false };
  }

  private async refreshTracked(): Promise<PosixProcessTable> {
    if (!this.testRuntime) {
      const result = await refreshAllWithChangeTracking();
      if (result.seq < this.lastAppliedSnapshotSeq && this.lastAppliedTable) {
        return this.lastAppliedTable;
      }
      return result.table;
    }
    const seq = ++nextSnapshotSeq;
    const table = await this.testRuntime.listProcesses();
    if (seq < this.lastAppliedSnapshotSeq && this.lastAppliedTable) {
      return this.lastAppliedTable;
    }
    this.extend(table, undefined, seq);
    return table;
  }

  private signal(process: PosixProcessIdentity, table: PosixProcessTable, signal: NodeJS.Signals): boolean {
    return signalIdentity(process, table, signal, this.testRuntime?.signal);
  }

  private sleep(milliseconds: number): Promise<void> {
    return this.testRuntime?.sleep?.(milliseconds) ?? new Promise((resolve) => setTimeout(resolve, milliseconds));
  }

  /** Wait up to `milliseconds`, waking immediately when Node observes the root process exit
   * (so a short-lived process killed via SIGTERM does not stall for the full initial poll delay). */
  private sleepOrRootExit(milliseconds: number): Promise<void> {
    if (this.testRuntime?.sleep) return this.testRuntime.sleep(milliseconds);
    if (this.rootExited) return Promise.resolve();
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        const index = this.rootExitWaiters.indexOf(finish);
        if (index >= 0) this.rootExitWaiters.splice(index, 1);
        resolve();
      };
      const timer = setTimeout(finish, milliseconds);
      this.rootExitWaiters.push(finish);
    });
  }

  private now(): number {
    return this.testRuntime?.now?.() ?? Date.now();
  }

  extend(table: PosixProcessTable, childrenByPpid?: PosixProcessChildrenIndex, snapshotSeq?: number): boolean {
    let changed = false;
    const root = table.get(this.rootPid);
    // Marker-backed boundaries anchor the root only through refreshFresh() or seedRootProcess(),
    // which either proves the exact token or observes that Node still owns the live child handle.
    // A monitor tick alone must not adopt a recycled PID.
    if (root && !this.marker && !this.owned.has(this.rootPid)) {
      this.owned.set(this.rootPid, root);
      changed = true;
    }
    if (extendOwnedProcessTree(this.owned, table, childrenByPpid) > 0) changed = true;
    // Never prune identities using a snapshot that predates a newer applied scan (either monitor
    // or refreshFresh), and never prune an owned PID whose /proc/<pid>/stat was inaccessible.
    const allowPrune = snapshotSeq !== undefined
      ? snapshotSeq >= this.lastAppliedSnapshotSeq
      : this.lastAppliedSnapshotSeq === 0;
    if (snapshotSeq !== undefined && snapshotSeq >= this.lastAppliedSnapshotSeq) {
      this.lastAppliedSnapshotSeq = snapshotSeq;
      this.lastAppliedTable = table;
    } else if (snapshotSeq === undefined && this.lastAppliedSnapshotSeq === 0) {
      this.lastAppliedTable = table;
    }
    if (allowPrune) {
      const inaccessible = tableInaccessiblePids.get(table);
      const departed = tableDepartedParentPids.get(table);
      // A dead identity cannot acquire new children. Prune it after extending the live tree so
      // long-running sessions do not retain every short-lived tool process forever.
      for (const [pid, process] of this.owned) {
        if (inaccessible?.has(pid)) continue;
        const current = table.get(pid);
        if (pid !== this.rootPid && (departed?.has(pid) || !sameProcess(process, current) || current?.state?.startsWith("Z"))) {
          this.owned.delete(pid);
          changed = true;
        }
      }
    }
    if (changed) this.reportTracked();
    return changed;
  }

  /** Node's waitpid-backed exit event permanently ends safe numeric-PGID fallback authority. */
  markRootExited(): void {
    this.rootExited = true;
    if (this.rootExitWaiters.length > 0) {
      const waiters = this.rootExitWaiters.splice(0);
      for (const wake of waiters) wake();
    }
  }

  /** A normally exited provider may intentionally leave background work alive until session
   * disposal. Release an empty boundary, but retain a non-empty one under its session owner. */
  releaseIfEmpty(): Promise<boolean> {
    if (this.terminating) return this.terminating;
    const firstClose = !this.rootClosed;
    this.rootClosed = true;
    if (!this.releaseCheck) {
      this.releaseCheck = this.releaseIfEmptyOnce(firstClose).finally(() => { this.releaseCheck = undefined; });
    }
    return this.releaseCheck;
  }

  private async releaseIfEmptyOnce(resetBackoff: boolean): Promise<boolean> {
    try {
      if (this.containment) {
        if (!await this.containment.releaseIfEmpty()) {
          if (!this.testRuntime) syncMonitor(resetBackoff);
          return false;
        }
        this.release();
        return true;
      }
      // A shared monitor read may have started before the close event. Ownership release always
      // gets a fresh post-close process table, and a superseded scan with live/marked work must
      // never certify emptiness without another marker pass.
      const { table, supersededWithLiveWork } = await this.refreshFresh();
      if (supersededWithLiveWork || liveOwned(this.owned, table).length > 0 || this.hasInaccessibleTrackedPid(table)) {
        if (!this.testRuntime) syncMonitor(resetBackoff);
        return false;
      }
      this.release();
      return true;
    } catch {
      // Enumeration failure is not proof of emptiness. Keep the boundary for disposal/shutdown.
      if (!this.testRuntime) syncMonitor(resetBackoff);
      return false;
    }
  }

  releaseFromMonitor(table: PosixProcessTable, snapshotSeq?: number): void {
    // A shared monitor read can predate the post-close marker scan even if it finishes afterward.
    // Its empty tracked set is only a reason to check again, never proof that marked work is gone.
    if (snapshotSeq !== undefined && snapshotSeq < this.lastAppliedSnapshotSeq) return;
    if (!this.rootClosed || this.releaseCheck || this.terminating || this.released ||
        liveOwned(this.owned, table).length > 0 || this.hasInaccessibleTrackedPid(table)) return;
    void this.releaseIfEmpty();
  }

  private release(): void {
    if (this.released) return;
    this.released = true;
    boundaries.delete(this);
    syncMonitor(false);
  }

  private signalRootGroup(table: PosixProcessTable, signal: NodeJS.Signals): boolean {
    if (!ownsPosixRootProcessGroup(this.rootPid, this.owned, table)) return false;
    try {
      (this.testRuntime?.signal ?? globalThis.process.kill.bind(globalThis.process))(-this.rootPid, signal);
      return true;
    } catch {
      return false;
    }
  }

  /** The root PID, while it may still be signalled by number without an ownership snapshot.
   *
   * Node has not reaped it yet, so the PID cannot have been recycled. PIDs 0 and 1 never qualify:
   * a marker-only boundary carries root PID 0, and `kill(0)` / `kill(-0)` address the runner's own
   * process group, while `kill(-1)` addresses every process the runner may signal. */
  private unreapedRootPid(): number | undefined {
    return this.rootPid > 1 && !this.rootExited ? this.rootPid : undefined;
  }

  private signalUnreapedRoot(signal: NodeJS.Signals): boolean {
    const pid = this.unreapedRootPid();
    if (pid === undefined) return false;
    try {
      (this.testRuntime?.signal ?? globalThis.process.kill.bind(globalThis.process))(pid, signal);
      return true;
    } catch {
      return false;
    }
  }

  private async fallbackRootGroupAfterEnumerationFailure(): Promise<void> {
    // Preserve main's dependency-free TERM/KILL path only while Node has not observed root exit.
    // After waitpid-backed exit, the numeric PGID may be recycled and is permanently unsafe.
    const pid = this.unreapedRootPid();
    if (pid === undefined) return;
    const kill = this.testRuntime?.signal ?? globalThis.process.kill.bind(globalThis.process);
    try { kill(-pid, "SIGTERM"); } catch { return; }
    // A root stopped before enumeration cannot act on that SIGTERM until it is resumed.
    this.signalUnreapedRoot("SIGCONT");
    await this.sleep(2_000);
    if (this.rootExited) return;
    try { kill(-pid, "SIGKILL"); } catch { /* already gone */ }
  }

  /** Freeze the original group first, then close over escaped process groups by parent identity.
   * Once every owned branch is stopped, the boundary cannot fork while signals are delivered. */
  terminate(): Promise<boolean> {
    if (this.terminating) return this.terminating;
    const work = (async () => {
      if (this.releaseCheck) await this.releaseCheck;
      if (this.released) return true;
      return this.terminateOnce();
    })();
    this.terminating = work.then((complete) => {
      if (complete) boundaries.delete(this);
      else this.terminating = undefined;
      return complete;
    }, (error) => {
      this.terminating = undefined;
      throw error;
    }).finally(() => {
      syncMonitor(false);
    });
    return this.terminating;
  }

  private async terminateOnce(): Promise<boolean> {
    if (this.containment) {
      const complete = await this.containment.terminate();
      // A failed admission may leave the fixed wrapper stuck before entering the cgroup. It has
      // executed no provider code; end only Node's unreaped root, and retain the failed proof.
      if (!complete) this.signalUnreapedRoot("SIGKILL");
      else this.release();
      return complete;
    }
    let table: PosixProcessTable | undefined;
    const frozen = new Map<number, PosixProcessIdentity>();
    // Stop the root itself before anything is enumerated. Descendant discovery reads the whole
    // process table, which on a loaded machine takes long enough — about a second with a marker
    // scan over a thousand processes — for the process being stopped to run to completion and keep
    // writing after the caller was told it was killed.
    //
    // Only the root PID is stopped here, never its group. A stopped child cannot be reaped, so while
    // it stays stopped `rootExited` cannot flip, its PID cannot be reissued, and the ownership
    // snapshot below always names it — every path out of this attempt resumes it by identity or by
    // that same unreaped PID. A zombie root ignores the signal and leaves nothing to resume. Its
    // descendants are frozen at the same point, and through the same identity checks, as before.
    this.signalUnreapedRoot("SIGSTOP");
    try {
      // Do not make an ownership-critical stop decision from a possibly stale shared monitor read;
      // refreshFresh() reconciles any concurrent newer monitor snapshot onto the latest table.
      const fresh = await this.refreshFresh();
      table = fresh.table;
      // When Node has already observed the root's waitpid-backed exit and this post-exit exact
      // marker scan proves zero live owned or inaccessible processes remain, the boundary is
      // already proven empty without extra /proc scans or a graceful-SIGTERM sleep.
      if (this.rootExited &&
          !fresh.supersededWithLiveWork &&
          !liveOwned(this.owned, table).length &&
          !this.hasInaccessibleTrackedPid(table)) {
        this.release();
        return true;
      }
      // A negative PID may have been recycled as an unrelated process group after the provider
      // exited. Signal the group only while its leader still matches the captured start stamp.
      this.signalRootGroup(table, "SIGSTOP");
      // Freeze newly discovered escaped groups and rescan to close forks that raced the first pass.
      for (let pass = 0; pass < 8; pass++) {
        const before = [...this.owned.values()]
          .map((process) => `${process.pid}:${process.startedAt}`)
          .sort()
          .join("\n");
        for (const process of liveOwned(this.owned, table)) {
          if (this.signal(process, table, "SIGSTOP")) frozen.set(process.pid, process);
        }
        table = await this.refreshTracked();
        const after = [...this.owned.values()]
          .map((process) => `${process.pid}:${process.startedAt}`)
          .sort()
          .join("\n");
        if (after === before) break;
      }
    } catch (error) {
      console.error(`[runner] could not enumerate provider descendants for pid ${this.rootPid}: ${(error as Error).message}`);
      // Anything successfully stopped cannot fork while we unwind. Resume the identities from the
      // latest applied table instead of abandoning escaped descendants in state T forever.
      const resumeTable = this.lastAppliedTable ?? table;
      if (resumeTable) {
        for (const process of frozen.values()) this.signal(process, resumeTable, "SIGCONT");
        this.signalRootGroup(resumeTable, "SIGCONT");
      }
      await this.fallbackRootGroupAfterEnumerationFailure();
      return false;
    }

    // The successful try path always assigns table before any later use.
    if (!table) {
      this.signalUnreapedRoot("SIGCONT");
      return false;
    }

    const signalInaccessibleRoot = (currentTable: PosixProcessTable, signal: NodeJS.Signals): void => {
      if (tableInaccessiblePids.get(currentTable)?.has(this.rootPid)) this.signalUnreapedRoot(signal);
    };

    for (const process of liveOwned(this.owned, table)) this.signal(process, table, "SIGTERM");
    this.signalRootGroup(table, "SIGTERM");
    signalInaccessibleRoot(table, "SIGTERM");
    for (const process of liveOwned(this.owned, table)) this.signal(process, table, "SIGCONT");
    this.signalRootGroup(table, "SIGCONT");
    // The identity-checked resumes above cover the root whenever the snapshot names it; resume it by
    // its unreaped PID too, so the early stop never depends on what a process-table read returned.
    this.signalUnreapedRoot("SIGCONT");

    const gracefulDeadline = this.now() + 2_000;
    let gracefulPollMs = 40;
    let wokeOnRootExit = false;
    while (this.now() < gracefulDeadline) {
      const waitMs = Math.min(gracefulPollMs, Math.max(1, gracefulDeadline - this.now()));
      if (!wokeOnRootExit && !this.rootExited) {
        await this.sleepOrRootExit(waitMs);
        if (this.rootExited) wokeOnRootExit = true;
      } else {
        await this.sleep(waitMs);
      }
      gracefulPollMs = Math.min(160, gracefulPollMs * 2);
      try {
        table = await this.refreshTracked();
      } catch (error) {
        console.error(`[runner] could not verify provider descendant cleanup for pid ${this.rootPid}: ${(error as Error).message}`);
        return false;
      }
      if (!liveOwned(this.owned, table).length && !this.hasInaccessibleTrackedPid(table)) {
        // A TERM handler can fork an immediately reparented setsid helper after SIGCONT. Parent
        // links cannot recover it once the handler exits, so success requires one exact-marker scan.
        let fresh: { table: PosixProcessTable; seq: number; supersededWithLiveWork: boolean };
        try {
          fresh = await this.refreshFresh();
          table = fresh.table;
        } catch (error) {
          console.error(`[runner] could not verify marked provider descendants for pid ${this.rootPid}: ${(error as Error).message}`);
          return false;
        }
        const rediscovered = liveOwned(this.owned, table);
        if (!fresh.supersededWithLiveWork && !rediscovered.length && !this.hasInaccessibleTrackedPid(table)) return true;
        for (const process of rediscovered) this.signal(process, table, "SIGTERM");
        signalInaccessibleRoot(table, "SIGTERM");
        gracefulPollMs = 40;
      }
    }

    table = this.lastAppliedTable ?? table;
    for (const process of liveOwned(this.owned, table)) this.signal(process, table, "SIGKILL");
    this.signalRootGroup(table, "SIGKILL");
    signalInaccessibleRoot(table, "SIGKILL");
    const killDeadline = this.now() + 2_000;
    let killPollMs = 40;
    while (this.now() < killDeadline) {
      await this.sleep(Math.min(killPollMs, Math.max(1, killDeadline - this.now())));
      killPollMs = Math.min(160, killPollMs * 2);
      try {
        table = await this.refreshTracked();
      } catch (error) {
        console.error(`[runner] could not verify forced provider descendant cleanup for pid ${this.rootPid}: ${(error as Error).message}`);
        return false;
      }
      const live = liveOwned(this.owned, table);
      // A descendant can appear after the initial forced sweep. Re-signal every current identity
      // instead of merely waiting for a newly tracked process until the verification deadline.
      for (const process of live) this.signal(process, table, "SIGKILL");
      this.signalRootGroup(table, "SIGKILL");
      signalInaccessibleRoot(table, "SIGKILL");
      if (!live.length && !this.hasInaccessibleTrackedPid(table)) {
        let fresh: { table: PosixProcessTable; seq: number; supersededWithLiveWork: boolean };
        try {
          fresh = await this.refreshFresh();
          table = fresh.table;
        } catch (error) {
          console.error(`[runner] could not verify forced marked-provider cleanup for pid ${this.rootPid}: ${(error as Error).message}`);
          return false;
        }
        const rediscovered = liveOwned(this.owned, table);
        if (!fresh.supersededWithLiveWork && !rediscovered.length && !this.hasInaccessibleTrackedPid(table)) return true;
        for (const process of rediscovered) this.signal(process, table, "SIGKILL");
        signalInaccessibleRoot(table, "SIGKILL");
        killPollMs = 40;
      }
    }

    const survivors = [
      ...liveOwned(this.owned, table).map((process) => process.pid),
      ...(this.hasInaccessibleTrackedPid(table)
        ? [...(tableInaccessiblePids.get(table) ?? [])].filter((pid) =>
            (pid === this.rootPid && !this.rootExited) || (pid !== this.rootPid && this.owned.has(pid)))
        : []),
    ];
    console.error(`[runner] provider descendant boundary for pid ${this.rootPid} is not empty (survivors: ${survivors.join(", ")})`);
    return false;
  }
}

/** Return every live boundary for one session owner, or every boundary during runner shutdown. */
export function terminatePosixProcessBoundaries(owner?: object): Promise<boolean>[] {
  return [...boundaries]
    .filter((boundary) => owner === undefined || boundary.owner === owner)
    .map((boundary) => boundary.terminate());
}

/** Non-killing counterpart for one owner: each result is true only when that boundary's tracked
 * processes are all gone (the boundary is then released). Live work is left running. */
export function releaseEmptyPosixProcessBoundaries(owner: object): Promise<boolean>[] {
  return [...boundaries]
    .filter((boundary) => boundary.owner === owner)
    .map((boundary) => boundary.releaseIfEmpty());
}

/** Reconstruct an exact marker-backed boundary after the runner process that created it is gone.
 * The random marker is runner-private durable cleanup identity; numeric PIDs alone are never
 * trusted because they may have been reused while the runner was offline. */
export async function terminatePosixProcessesByMarker(marker: string): Promise<boolean> {
  if (process.platform === "win32") return true;
  return markedBoundary(marker).terminate();
}

function markedBoundary(marker: string): PosixProcessBoundary {
  return new PosixProcessBoundary(0, undefined, marker, undefined, worktreeMarkerScanner);
}

/** One attempt to end everything with this marker, and everything in `tracked`, for an owner that
 * keeps its own record. `track` receives what is left to do, and a failed attempt leaves no
 * boundary behind for this thread to monitor. */
export async function endRecordedPosixProcesses(
  marker: string, tracked: Iterable<PosixProcessIdentity>, track: (processes: PosixProcessIdentity[]) => void,
): Promise<boolean> {
  const boundary = markedBoundary(marker);
  boundary.adopt(tracked);
  boundary.onTracked = track;
  try { return await boundary.terminate(); }
  finally { boundary.disown(); }
}
