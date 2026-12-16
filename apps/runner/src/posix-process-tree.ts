import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import type { LinuxCgroupBoundary, LinuxCgroupIdentity, ProviderProcessProofStandard } from "./linux-cgroup.js";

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

export async function readLinuxProcessIdentity(pid: number, procRoot = "/proc"): Promise<PosixProcessIdentity | undefined> {
  if (!Number.isSafeInteger(pid) || pid <= 1) return undefined;
  try {
    return parseLinuxProcStat(pid, await readFile(`${procRoot}/${pid}/stat`, "utf8"));
  } catch (error) {
    if (isProcessGoneError(error)) return undefined;
    throw error;
  }
}

export async function listLinuxProcesses(procRoot = "/proc"): Promise<PosixProcessTable> {
  const names = await readdir(procRoot);
  const pids: number[] = [];
  for (const name of names) {
    if (!/^[1-9][0-9]*$/u.test(name)) continue;
    const pid = Number(name);
    if (Number.isSafeInteger(pid) && pid > 1) pids.push(pid);
  }
  const table: PosixProcessTable = new Map();
  // Bound concurrency so /proc inspection cannot exhaust the runner's file descriptors.
  // Only ENOENT/ESRCH proves a listed process exited; propagate EMFILE/EIO/EISDIR so callers fail closed.
  for (let offset = 0; offset < pids.length; offset += PROC_STAT_CONCURRENCY) {
    await Promise.all(pids.slice(offset, offset + PROC_STAT_CONCURRENCY).map(async (pid) => {
      const identity = await readLinuxProcessIdentity(pid, procRoot);
      if (identity) table.set(pid, identity);
    }));
  }
  return table;
}

let cachedProcChildrenSupported: boolean | undefined;
function linuxProcChildrenSupported(): boolean {
  if (process.platform !== "linux") return false;
  if (cachedProcChildrenSupported === undefined) {
    cachedProcChildrenSupported = existsSync(`/proc/self/task/${process.pid}/children`);
  }
  return cachedProcChildrenSupported;
}

/** Read only the Linux process subtrees rooted at `seedPids` using `/proc/<pid>/task/<tid>/children`.
 * Runs in O(|subtree|) instead of scanning the entire host `/proc` table during steady-state monitoring. */
export async function listLinuxSubtreeProcesses(
  seedPids: Iterable<number>,
  procRoot = "/proc",
): Promise<PosixProcessTable> {
  const table: PosixProcessTable = new Map();
  const visited = new Set<number>();
  let frontier: number[] = [];
  for (const pid of seedPids) {
    if (Number.isSafeInteger(pid) && pid > 1 && !visited.has(pid)) {
      visited.add(pid);
      frontier.push(pid);
    }
  }
  while (frontier.length > 0) {
    const nextFrontier: number[] = [];
    for (let offset = 0; offset < frontier.length; offset += PROC_STAT_CONCURRENCY) {
      const batch = frontier.slice(offset, offset + PROC_STAT_CONCURRENCY);
      await Promise.all(batch.map(async (pid) => {
        const identity = await readLinuxProcessIdentity(pid, procRoot);
        if (!identity) return;
        table.set(pid, identity);
        let tids: string[];
        try {
          tids = await readdir(`${procRoot}/${pid}/task`);
        } catch (error) {
          if (isProcessGoneError(error)) return;
          throw error;
        }
        for (let tOffset = 0; tOffset < tids.length; tOffset += PROC_ENVIRON_CONCURRENCY) {
          const tidBatch = tids.slice(tOffset, tOffset + PROC_ENVIRON_CONCURRENCY);
          await Promise.all(tidBatch.map(async (tid) => {
            if (!/^[1-9][0-9]*$/u.test(tid)) return;
            try {
              const raw = (await readFile(`${procRoot}/${pid}/task/${tid}/children`, "utf8")).trim();
              if (!raw) return;
              for (const token of raw.split(/\s+/u)) {
                const childPid = Number(token);
                if (Number.isSafeInteger(childPid) && childPid > 1 && !visited.has(childPid)) {
                  visited.add(childPid);
                  nextFrontier.push(childPid);
                }
              }
            } catch (error) {
              if (!isProcessGoneError(error)) throw error;
            }
          }));
        }
      }));
    }
    frontier = nextFrontier;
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
    for (const proc of table.values()) {
      // Kernel threads have no userspace environment, and Linux zombies release mm before EXIT_ZOMBIE.
      if (proc.kernelThread) continue;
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
  const root = owned.get(rootPid);
  return root !== undefined && sameProcess(root, table.get(rootPid));
}

/** Build a parent-PID adjacency index once per process table so multi-boundary extension runs in O(N). */
export function buildProcessChildrenIndex(table: PosixProcessTable): PosixProcessChildrenIndex {
  const index: PosixProcessChildrenIndex = new Map();
  for (const process of table.values()) {
    let children = index.get(process.ppid);
    if (!children) {
      children = [];
      index.set(process.ppid, children);
    }
    children.push(process);
  }
  return index;
}

/** Add every descendant of any already-owned live process. Starting from the whole owned set lets
 * the monitor keep following an escaped session even after its original provider parent exits. */
export function extendOwnedProcessTree(
  owned: Map<number, PosixProcessIdentity>,
  table: PosixProcessTable,
  childrenByPpid?: PosixProcessChildrenIndex,
): number {
  if (owned.size === 0) return 0;
  const queue: PosixProcessIdentity[] = [];
  for (const process of owned.values()) {
    if (sameProcess(process, table.get(process.pid))) queue.push(process);
  }
  if (queue.length === 0) return 0;
  const index = childrenByPpid ?? buildProcessChildrenIndex(table);
  let added = 0;
  for (let cursor = 0; cursor < queue.length; cursor++) {
    const parent = queue[cursor]!;
    const children = index.get(parent.pid);
    if (!children) continue;
    for (const child of children) {
      if (owned.has(child.pid)) continue;
      owned.set(child.pid, child);
      added++;
      queue.push(child);
    }
  }
  return added;
}

function liveOwned(
  owned: Map<number, PosixProcessIdentity>,
  table: PosixProcessTable,
): PosixProcessIdentity[] {
  return [...owned.values()].filter((process) => {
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

const boundaries = new Set<PosixProcessBoundary>();
let refreshTimer: ReturnType<typeof setTimeout> | undefined;
let monitorIntervalMs = MONITOR_ACTIVE_INTERVAL_MS;
let monitorTickInFlight = false;
let refreshInFlight: Promise<PosixProcessTable> | undefined;

function refreshTable(): Promise<PosixProcessTable> {
  if (!refreshInFlight) {
    refreshInFlight = listPosixProcesses().finally(() => { refreshInFlight = undefined; });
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

function collectMonitorSeedPids(liveUncontained: readonly PosixProcessBoundary[]): Set<number> {
  const seeds = new Set<number>();
  for (const boundary of liveUncontained) boundary.addMonitorSeedPids(seeds);
  return seeds;
}

async function refreshAllWithChangeTracking(preferLinuxSubtree = false): Promise<{ table: PosixProcessTable; changed: boolean; usedLinuxSubtree: boolean }> {
  const liveUncontained: PosixProcessBoundary[] = [];
  for (const boundary of boundaries) {
    if (!boundary.containmentIdentity && !boundary.isTestControlled()) liveUncontained.push(boundary);
  }
  let table: PosixProcessTable;
  let usedLinuxSubtree = false;
  if (liveUncontained.length === 0) {
    table = new Map<number, PosixProcessIdentity>();
  } else if (preferLinuxSubtree && linuxProcChildrenSupported()) {
    const seeds = collectMonitorSeedPids(liveUncontained);
    // When every live uncontained boundary has concrete seed PIDs (owned PIDs or an unreaped root),
    // traverse only their subtrees via /proc/<pid>/task/<tid>/children in O(|subtree|).
    table = seeds.size > 0 ? await listLinuxSubtreeProcesses(seeds) : new Map<number, PosixProcessIdentity>();
    usedLinuxSubtree = seeds.size > 0;
  } else {
    table = await refreshTable();
  }
  let changed = false;
  if (liveUncontained.length > 0 && table.size > 0) {
    const childrenByPpid = buildProcessChildrenIndex(table);
    for (const boundary of liveUncontained) {
      if (boundary.extend(table, childrenByPpid)) changed = true;
    }
  }
  const beforeSize = boundaries.size;
  for (const boundary of [...boundaries]) {
    if (!boundary.isTestControlled()) boundary.releaseFromMonitor(table);
  }
  if (boundaries.size !== beforeSize) changed = true;
  return { table, changed, usedLinuxSubtree };
}

async function refreshAll(): Promise<PosixProcessTable> {
  return (await refreshAllWithChangeTracking(false)).table;
}

async function runMonitorTick(): Promise<void> {
  monitorTickInFlight = true;
  try {
    const need = monitorRequirements();
    if (!need.uncontained && !need.closedContained) {
      monitorIntervalMs = MONITOR_ACTIVE_INTERVAL_MS;
      return;
    }
    let changed = false;
    let usedLinuxSubtree = false;
    try {
      const outcome = await refreshAllWithChangeTracking(true);
      changed = outcome.changed;
      usedLinuxSubtree = outcome.usedLinuxSubtree;
    } catch {
      /* keep monitoring on transient enumeration failures */
    }
    // On Linux with CONFIG_PROC_CHILDREN, subtree monitoring is O(|owned|) with zero ps spawns and
    // zero full /proc scans, so keep the 1s cadence to preserve parent-link capture of detached
    // clean-environment helpers. Back off on non-Linux ps polling and idle closed-cgroup polling.
    monitorIntervalMs = usedLinuxSubtree
      ? MONITOR_ACTIVE_INTERVAL_MS
      : nextMonitorIntervalMs(monitorIntervalMs, changed);
  } finally {
    monitorTickInFlight = false;
    syncMonitor(false);
  }
}

function syncMonitor(resetBackoff = false): void {
  const need = monitorRequirements();
  if (!need.uncontained && !need.closedContained) {
    if (refreshTimer) {
      clearTimeout(refreshTimer);
      refreshTimer = undefined;
    }
    monitorIntervalMs = MONITOR_ACTIVE_INTERVAL_MS;
    return;
  }
  if (resetBackoff) {
    const shouldReschedule = refreshTimer !== undefined && monitorIntervalMs > MONITOR_ACTIVE_INTERVAL_MS;
    monitorIntervalMs = MONITOR_ACTIVE_INTERVAL_MS;
    if (shouldReschedule) {
      clearTimeout(refreshTimer);
      refreshTimer = undefined;
    }
  }
  if (refreshTimer || monitorTickInFlight) return;
  // One shared timer covers active uncontained boundaries (O(|subtree|) at 1s on Linux, adaptive
  // 1s -> 5s backoff on non-Linux ps hosts) and closed cgroups awaiting retained work to finish.
  refreshTimer = setTimeout(() => {
    refreshTimer = undefined;
    void runMonitorTick();
  }, monitorIntervalMs);
  refreshTimer.unref?.();
}

/** Read-only monitor state for deterministic verification tests. */
export function posixMonitorStateForTest(): { scheduled: boolean; intervalMs: number } {
  return { scheduled: refreshTimer !== undefined || monitorTickInFlight, intervalMs: monitorIntervalMs };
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
  private releaseCheck?: Promise<boolean>;
  private released = false;
  private rootClosed = false;
  private rootExited = false;
  private terminating?: Promise<boolean>;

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

  addMonitorSeedPids(seeds: Set<number>): void {
    for (const pid of this.owned.keys()) if (pid > 1) seeds.add(pid);
    if (this.rootPid > 1 && !this.rootExited) seeds.add(this.rootPid);
  }

  private async seedRootProcess(): Promise<void> {
    if (this.rootExited || this.rootPid <= 1 || this.owned.has(this.rootPid)) return;
    const root = await readSinglePosixProcess(this.rootPid);
    if (root && !this.rootExited && !this.owned.has(this.rootPid)) this.owned.set(this.rootPid, root);
  }

  private async refreshFresh(): Promise<PosixProcessTable> {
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
      for (const pid of markedProcessIds.get(this.marker) ?? []) {
        const process = table.get(pid);
        if (process) this.owned.set(pid, process);
      }
    } else {
      table = this.testRuntime ? await this.testRuntime.listProcesses() : await listPosixProcesses();
    }
    // While Node still owns a live child handle, the spawn PID is authoritative even when a
    // set-id wrapper makes /proc/<pid>/environ unreadable. Once exit is observed, only the exact
    // inherited marker may add identities.
    const root = table.get(this.rootPid);
    if (root && !this.rootExited && !this.owned.has(this.rootPid)) this.owned.set(this.rootPid, root);
    this.extend(table);
    return table;
  }

  private async refreshTracked(): Promise<PosixProcessTable> {
    if (!this.testRuntime) return refreshAll();
    const table = await this.testRuntime.listProcesses();
    this.extend(table);
    return table;
  }

  private signal(process: PosixProcessIdentity, table: PosixProcessTable, signal: NodeJS.Signals): boolean {
    return signalIdentity(process, table, signal, this.testRuntime?.signal);
  }

  private sleep(milliseconds: number): Promise<void> {
    return this.testRuntime?.sleep?.(milliseconds) ?? new Promise((resolve) => setTimeout(resolve, milliseconds));
  }

  private now(): number {
    return this.testRuntime?.now?.() ?? Date.now();
  }

  extend(table: PosixProcessTable, childrenByPpid?: PosixProcessChildrenIndex): boolean {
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
    // A dead identity cannot acquire new children. Prune it after extending the live tree so
    // long-running sessions do not retain every short-lived tool process forever.
    for (const [pid, process] of this.owned) {
      const current = table.get(pid);
      if (pid !== this.rootPid && (!sameProcess(process, current) || current?.state?.startsWith("Z"))) {
        this.owned.delete(pid);
        changed = true;
      }
    }
    return changed;
  }

  /** Node's waitpid-backed exit event permanently ends safe numeric-PGID fallback authority. */
  markRootExited(): void {
    this.rootExited = true;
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
      // gets a fresh post-close process table.
      const table = await this.refreshFresh();
      if (liveOwned(this.owned, table).length > 0) {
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

  releaseFromMonitor(table: PosixProcessTable): void {
    // A shared monitor read can predate the post-close marker scan even if it finishes afterward.
    // Its empty tracked set is only a reason to check again, never proof that marked work is gone.
    if (!this.rootClosed || this.releaseCheck || this.terminating || this.released || liveOwned(this.owned, table).length > 0) return;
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
      // Do not make an ownership-critical stop decision from a possibly stale shared monitor read.
      table = await this.refreshFresh();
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
      // last successful table instead of abandoning escaped descendants in state T forever.
      if (table) {
        for (const process of frozen.values()) this.signal(process, table, "SIGCONT");
        this.signalRootGroup(table, "SIGCONT");
      }
      await this.fallbackRootGroupAfterEnumerationFailure();
      return false;
    }

    // The successful try path always assigns table before any later use.
    if (!table) {
      this.signalUnreapedRoot("SIGCONT");
      return false;
    }

    for (const process of liveOwned(this.owned, table)) this.signal(process, table, "SIGTERM");
    this.signalRootGroup(table, "SIGTERM");
    for (const process of liveOwned(this.owned, table)) this.signal(process, table, "SIGCONT");
    this.signalRootGroup(table, "SIGCONT");
    // The identity-checked resumes above cover the root whenever the snapshot names it; resume it by
    // its unreaped PID too, so the early stop never depends on what a process-table read returned.
    this.signalUnreapedRoot("SIGCONT");

    const gracefulDeadline = this.now() + 2_000;
    let gracefulPollMs = 40;
    while (this.now() < gracefulDeadline) {
      await this.sleep(Math.min(gracefulPollMs, Math.max(1, gracefulDeadline - this.now())));
      gracefulPollMs = Math.min(160, gracefulPollMs * 2);
      try {
        table = await this.refreshTracked();
      } catch (error) {
        console.error(`[runner] could not verify provider descendant cleanup for pid ${this.rootPid}: ${(error as Error).message}`);
        return false;
      }
      if (!liveOwned(this.owned, table).length) {
        // A TERM handler can fork an immediately reparented setsid helper after SIGCONT. Parent
        // links cannot recover it once the handler exits, so success requires one exact-marker scan.
        try {
          table = await this.refreshFresh();
        } catch (error) {
          console.error(`[runner] could not verify marked provider descendants for pid ${this.rootPid}: ${(error as Error).message}`);
          return false;
        }
        const rediscovered = liveOwned(this.owned, table);
        if (!rediscovered.length) return true;
        for (const process of rediscovered) this.signal(process, table, "SIGTERM");
        gracefulPollMs = 40;
      }
    }

    for (const process of liveOwned(this.owned, table)) this.signal(process, table, "SIGKILL");
    this.signalRootGroup(table, "SIGKILL");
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
      if (!live.length) {
        try {
          table = await this.refreshFresh();
        } catch (error) {
          console.error(`[runner] could not verify forced marked-provider cleanup for pid ${this.rootPid}: ${(error as Error).message}`);
          return false;
        }
        const rediscovered = liveOwned(this.owned, table);
        if (!rediscovered.length) return true;
        for (const process of rediscovered) this.signal(process, table, "SIGKILL");
        killPollMs = 40;
      }
    }

    const survivors = liveOwned(this.owned, table).map((process) => process.pid);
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
  const boundary = new PosixProcessBoundary(0, undefined, marker, undefined, worktreeMarkerScanner);
  return boundary.terminate();
}
