import { spawn, spawnSync, type ChildProcess, type ChildProcessWithoutNullStreams, type SpawnOptionsWithoutStdio } from "node:child_process";
import { randomUUID } from "node:crypto";
import { accessSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, rmdirSync, statfsSync, writeFileSync } from "node:fs";
import { posix } from "node:path";
import type { Readable } from "node:stream";
import { getSystemErrorName } from "node:util";
import { adoptLinuxCgroupHelper, linuxCgroupHelper, linuxCgroupHelperPin, type LinuxCgroupHelperPin } from "./linux-cgroup-helper.js";
import { AsyncLocalStorage } from "node:async_hooks";

export type ProviderProcessProofStandard = "linux-cgroup-v2" | "marker-parent-links";

/** Recordable identity, independent of the creating runner's PID and resilient to reboot and
 * path reuse. cgroupPath is relative to the cgroup2 mount whose hierarchy root is mountRoot.
 * Persistence and abandoned-lease authority belong to the lease journal, not this module. */
export interface LinuxCgroupIdentity {
  kind: "linux-cgroup-v2";
  bootId: string;
  mountRoot: string;
  cgroupPath: string;
  inode: string;
}

export interface ProviderContainmentStatus {
  proofStandard: ProviderProcessProofStandard;
  reason: "not-probed" | "available" | "unsupported-platform" | "cgroup-not-delegated" | "cgroup-unavailable" | "boundary-creation-failed";
}

let status: ProviderContainmentStatus = { proofStandard: "marker-parent-links", reason: "not-probed" };
export function providerContainmentStatus(): Readonly<ProviderContainmentStatus> { return { ...status }; }

function report(next: ProviderContainmentStatus): void {
  if (next.proofStandard === status.proofStandard && next.reason === status.reason) return;
  status = next;
  console.error(`[runner] provider_process_containment proofStandard=${next.proofStandard} reason=${next.reason}`);
}

function unescapeMount(value: string): string {
  return value.replace(/\\([0-7]{3})/gu, (_match, octal: string) => String.fromCharCode(parseInt(octal, 8)));
}

/** Resolve the current cgroup through the actual mount table, including a namespaced mount root.
 * Never walk up to a sibling delegation or move the runner to enable containment. */
export function currentCgroupDirectory(mountinfo: string, membership: string): { directory: string; mountRoot: string; mountPoint: string } | undefined {
  const cgroup = /^0::(\/.*)$/mu.exec(membership)?.[1];
  if (!cgroup || cgroup.includes("\0") || cgroup.split("/").includes("..")) return undefined;
  for (const line of mountinfo.split("\n")) {
    const [left, right] = line.split(" - ");
    if (right?.split(" ")[0] !== "cgroup2") continue;
    const fields = left!.split(" ");
    const mountRoot = unescapeMount(fields[3] ?? "");
    const mountPoint = unescapeMount(fields[4] ?? "");
    if (!posix.isAbsolute(mountPoint) || !posix.isAbsolute(mountRoot)) continue;
    const relative = posix.relative(mountRoot, cgroup);
    if (relative === ".." || relative.startsWith("../") || posix.isAbsolute(relative)) continue;
    return { directory: posix.join(mountPoint, relative), mountRoot, mountPoint };
  }
  return undefined;
}

/** Internal deterministic I/O seam. Production operations remain anchored to an open cgroup fd. */
export interface LinuxCgroupBoundaryIo {
  populated(): boolean;
  term(): Promise<void>;
  kill(): void;
  remove(): void;
  close(): void;
  sleep(milliseconds: number): Promise<void>;
  now(): number;
}

export class LinuxCgroupBoundary {
  private admitted: Promise<boolean>;
  private admit!: (value: boolean) => void;
  private removed = false;
  private released: Array<() => boolean | void> = [];
  private root?: ChildProcess;
  private rootClosed = false;

  constructor(readonly identity: Readonly<LinuxCgroupIdentity>, private readonly io: LinuxCgroupBoundaryIo) {
    this.admitted = new Promise((resolve) => { this.admit = resolve; });
  }

  /** Private ownership journals follow the whole boundary, never just the root's exit. */
  onReleased(callback: () => boolean | void): void {
    if (this.removed) callback();
    else this.released.push(callback);
  }

  private notifyReleased(): boolean {
    this.released = this.released.filter(callback => {
      try { return callback() === false; } catch { return true; }
    });
    return this.released.length === 0;
  }

  /** The helper's private pipe is closed before exec. Empty-before-join is never an empty-tree
   * proof, even if the caller disposes synchronously immediately after spawn returns. */
  bind(child: ChildProcess): void {
    this.root = child;
    child.once("close", () => {
      this.rootClosed = true;
      void this.releaseIfEmpty();
    });
    const pipe = child.stdio[4] as Readable | null;
    const settle = (accepted: boolean) => this.admit(accepted);
    if (!pipe) { settle(false); return; }
    let received = false;
    pipe.on("data", (chunk: Buffer) => {
      if (!received) { received = true; settle(chunk.equals(Buffer.from("1"))); }
    });
    pipe.once("end", () => { if (!received) settle(false); });
    pipe.once("error", () => settle(false));
    child.once("error", () => {
      if (!child.pid) { settle(false); this.cancelSpawn(); }
    });
  }

  private async waitForAdmission(): Promise<boolean> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      // Timing out one waiter must not erase a successful acknowledgement already queued in
      // the poll phase behind a stalled event loop. A later waiter can consume that same ack.
      return await Promise.race([this.admitted, new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(false), 5_000);
        timer.unref?.();
      })]);
    } finally { if (timer) clearTimeout(timer); }
  }

  private finish(): boolean {
    // populated=0 is recursive, unlike cgroup.procs, and cannot miss a child cgroup. Exiting
    // tasks have passed user-code execution but may not yet show Z in procfs: cgroup_exit()
    // precedes exit_notify(). See docs/linux-cgroup-exit-proof.md. A failed rmdir (e.g. retained
    // empty child cgroups) keeps the identity available but not the fd.
    // A durable journal unlink precedes kernel removal. A failed callback keeps the
    // empty boundary available so startup never loses the identity needed for proof.
    if (!this.notifyReleased()) return false;
    try { this.io.remove(); } catch { /* empty boundary retained for later recovery */ }
    this.removed = true;
    this.io.close();
    return true;
  }

  async releaseIfEmpty(): Promise<boolean> {
    if (this.removed) return true;
    const admitted = await this.waitForAdmission();
    if (!admitted && !this.rootClosed) return false;
    if (this.removed) return true;
    try { return this.io.populated() ? false : this.finish(); } catch { return false; }
  }

  async terminate(): Promise<boolean> {
    if (this.removed) return true;
    if (!await this.waitForAdmission()) {
      // The leaf is ours even when acknowledgement is uncertain. Kill the unreaped launcher
      // first, then any admitted descendants; uncertainty must never disable kernel cleanup.
      try { if (this.root && typeof this.root.kill === "function") this.root.kill("SIGKILL"); } catch { /* already gone */ }
      try { if (!this.removed) this.io.kill(); } catch { /* retain an unproved result */ }
      return false;
    }
    if (this.removed) return true;
    try {
      // TERM uses cgroup-local pidfds; final cgroup.kill is recursive and serialized against
      // forks/migration. No environment or unrelated process table participates in the proof.
      if (!this.io.populated()) return this.finish();
      try { await this.io.term(); } catch { /* kernel KILL still provides survivor cleanup */ }
      const gracefulDeadline = this.io.now() + 2_000;
      while (this.io.now() < gracefulDeadline) {
        if (this.removed) return true;
        if (!this.io.populated()) return this.finish();
        await this.io.sleep(20);
      }
      this.io.kill();
      const deadline = this.io.now() + 4_000;
      while (this.io.now() < deadline) {
        if (this.removed) return true;
        if (!this.io.populated()) return this.finish();
        await this.io.sleep(20);
      }
    } catch { if (this.removed) return true; /* missing/replaced/unreadable identity is never evidence of emptiness */ }
    console.error("[runner] provider cgroup cleanup unproved; retaining provider-home lease");
    return false;
  }

  /** Spawn failed synchronously, before a process or admission pipe existed. */
  cancelSpawn(): void {
    if (this.removed) return;
    this.admit(false);
    if (!this.notifyReleased()) return;
    this.removed = true;
    try { this.io.remove(); } catch { /* preserve unexpected evidence */ }
    this.io.close();
  }
}

export interface LinuxCgroupLaunch {
  helper: string;
  directoryFd: number;
  boundary: LinuxCgroupBoundary;
}

interface CgroupLocation { directory: string; mountRoot: string; mountPoint: string }

/** Never inherit user@.service's delegation across a non-delegated child scope/service.
 * Evidence must identify the nearest containing unit, even when the runner is in a subgroup. */
export function cgroupDelegationDirectory(mount: CgroupLocation): string | undefined {
  const hierarchy = posix.join(mount.mountRoot, posix.relative(mount.mountPoint, mount.directory));
  const parts = hierarchy.split("/").filter(Boolean);
  let unit = -1;
  for (let index = 0; index < parts.length; index++) if (/\.(?:service|scope)$/u.test(parts[index]!)) unit = index;
  if (unit < 0) return mount.directory; // Non-systemd delegation still needs an explicit marker.
  const relative = posix.relative(mount.mountRoot, "/" + parts.slice(0, unit + 1).join("/"));
  if (relative === ".." || relative.startsWith("../")) return undefined;
  return posix.join(mount.mountPoint, relative);
}

/** systemctl show is a bounded machine-readable query. Reject duplicate properties and require
 * the manager's exact hierarchy path, so a same-named or ancestor unit cannot attest this one. */
export function systemdUserDelegationReply(output: string, hierarchy: string): boolean {
  const properties = new Map<string, string>();
  for (const line of output.trim().split("\n")) {
    const separator = line.indexOf("=");
    if (separator < 1) return false;
    const key = line.slice(0, separator);
    if (properties.has(key)) return false;
    properties.set(key, line.slice(separator + 1));
  }
  return properties.get("LoadState") === "loaded" && properties.get("Delegate") === "yes" &&
    properties.get("ControlGroup") === hierarchy;
}

function hasDelegation(mount: CgroupLocation, helper: string): boolean {
  const directory = cgroupDelegationDirectory(mount);
  if (!directory) return false;
  const fd = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    if (spawnSync(helper, ["--delegation-probe"], { env: {}, timeout: 2_000,
      stdio: ["ignore", "ignore", "ignore", fd] }).status === 0) return true;
    // systemd's user manager (including v255) does not set user.delegate on its units.
    // Ask that manager about this exact unit instead; write access alone is never evidence.
    const hierarchy = posix.join(mount.mountRoot, posix.relative(mount.mountPoint, directory));
    const unit = posix.basename(hierarchy);
    if (!/^[a-zA-Z0-9:_.@\\-]+\.(?:service|scope)$/u.test(unit)) return false;
    const result = spawnSync("/usr/bin/systemctl", ["--user", "show", "--property=LoadState",
      "--property=Delegate", "--property=ControlGroup", "--", unit], {
      env: { XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR ?? `/run/user/${process.getuid!()}` },
      timeout: 2_000, maxBuffer: 8_192, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"],
    });
    return result.status === 0 && systemdUserDelegationReply(result.stdout, hierarchy);
  } finally { closeSync(fd); }
}

let helperDataDirectory: string | undefined;

/** `adopted` reopens an existing, possibly populated cgroup, which must still be that directory. */
function openCgroup(path: string, mount: CgroupLocation, bootId: string, adopted?: Readonly<LinuxCgroupIdentity>): {
  directoryFd: number; identity: Readonly<LinuxCgroupIdentity>; io: LinuxCgroupBoundaryIo;
} {
  const directoryFd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    const initial = fstatSync(directoryFd, { bigint: true });
    const anchored = `/proc/self/fd/${directoryFd}`;
    const verify = () => {
      const current = lstatSync(path, { bigint: true });
      if (!current.isDirectory() || current.isSymbolicLink() || current.ino !== initial.ino || current.dev !== initial.dev ||
          fstatSync(directoryFd, { bigint: true }).nlink === 0n) throw new Error("cgroup identity changed");
    };
    accessSync(`${anchored}/cgroup.procs`, constants.W_OK);
    accessSync(`${anchored}/cgroup.kill`, constants.W_OK);
    const populated = () => {
      verify();
      const match = /^populated ([01])$/mu.exec(readFileSync(`${anchored}/cgroup.events`, "utf8"));
      if (!match) throw new Error("unverifiable cgroup events");
      return match[1] === "1";
    };
    if (populated() && !adopted) throw new Error("new cgroup populated");
    const identity = Object.freeze({ kind: "linux-cgroup-v2" as const, bootId,
      mountRoot: mount.mountRoot, cgroupPath: posix.relative(mount.mountPoint, path), inode: initial.ino.toString() });
    if (adopted && (identity.inode !== adopted.inode || identity.cgroupPath !== adopted.cgroupPath)) {
      throw new Error("adopted cgroup identity changed");
    }
    const io: LinuxCgroupBoundaryIo = {
      populated,
      term: () => {
        verify();
        const helper = linuxCgroupHelper(helperDataDirectory);
        return new Promise<void>((resolve) => {
          const child = spawn(helper, ["--term", posix.join(identity.mountRoot, identity.cgroupPath)], {
            env: {}, stdio: ["ignore", "ignore", "ignore", directoryFd],
          });
          const timer = setTimeout(() => { child.kill("SIGKILL"); }, 2_000);
          child.once("error", () => { clearTimeout(timer); resolve(); });
          child.once("close", (code) => {
            clearTimeout(timer);
            if (code !== 0) console.error("[runner] provider cgroup TERM incomplete; kernel survivor cleanup remains required");
            resolve();
          });
        });
      },
      kill: () => { verify(); writeFileSync(`${anchored}/cgroup.kill`, "1"); },
      remove: () => { verify(); rmdirSync(path); },
      close: () => closeSync(directoryFd),
      sleep: (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
      now: () => performance.now(),
    };
    return { directoryFd, identity, io };
  } catch (error) { closeSync(directoryFd); throw error; }
}

let instance: { mount: CgroupLocation; bootId: string; identity: Readonly<LinuxCgroupIdentity>; unit?: Readonly<LinuxCgroupIdentity>; io: LinuxCgroupBoundaryIo } | null | undefined;

/** The nearest containing unit that actually supplied delegation, recorded separately from the
 * provider parent. Its retirement can prove that systemd pruned an absent provider parent. */
export function providerContainmentUnitIdentity(): Readonly<LinuxCgroupIdentity> | undefined { return instance?.unit; }

/** The provider parent's identity if containment was already selected, without selecting it. */
export function selectedProviderContainmentIdentity(): Readonly<LinuxCgroupIdentity> | undefined { return instance?.identity; }

/** Detached provider controllers keep their lifetime contract, but their HOME
 * cannot be released at shutdown while any of them still occupies the provider parent. */
export function providerContainmentEmpty(): boolean {
  if (!instance) return true;
  try { return !instance.io.populated(); } catch { return false; }
}

/** One instance parent contains all launch leaves. Call before acquiring a lease to obtain the
 * identity a future journal may record. This issue does not persist it or change lease authority.
 * Availability is chosen once; after choosing cgroups, later launch failures refuse execution
 * instead of silently invalidating the instance's recordable containment claim. */
export function providerContainmentIdentity(dataDirectory?: string): Readonly<LinuxCgroupIdentity> | undefined {
  if (dataDirectory) helperDataDirectory = dataDirectory;
  if (instance !== undefined) return instance?.identity;
  instance = null;
  if (process.platform !== "linux") {
    report({ proofStandard: "marker-parent-links", reason: "unsupported-platform" });
    return undefined;
  }
  let directory: string | undefined;
  let opened: ReturnType<typeof openCgroup> | undefined;
  try {
    const mount = currentCgroupDirectory(readFileSync("/proc/self/mountinfo", "utf8"), readFileSync("/proc/self/cgroup", "utf8"));
    if (!mount || statfsSync(mount.directory).type !== 0x63677270) throw new Error("no cgroup2 mount");
    const helper = linuxCgroupHelper(helperDataDirectory);
    if (!hasDelegation(mount, helper)) {
      report({ proofStandard: "marker-parent-links", reason: "cgroup-not-delegated" });
      return undefined;
    }
    const bootId = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    if (!/^[0-9a-f-]{36}$/u.test(bootId)) throw new Error("no boot identity");
    const unitDirectory = cgroupDelegationDirectory(mount);
    let unit: Readonly<LinuxCgroupIdentity> | undefined;
    // An arbitrary explicitly delegated non-systemd subtree is not an own-unit retirement proof.
    if (unitDirectory && /\.(?:service|scope)$/u.test(posix.basename(unitDirectory))) {
      const fd = openSync(unitDirectory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      try {
        const stat = fstatSync(fd, { bigint: true });
        const named = lstatSync(unitDirectory, { bigint: true });
        if (!named.isDirectory() || named.ino !== stat.ino || named.dev !== stat.dev) throw new Error("delegated unit identity changed");
        unit = Object.freeze({ kind: "linux-cgroup-v2" as const, bootId, mountRoot: mount.mountRoot,
          cgroupPath: posix.relative(mount.mountPoint, unitDirectory), inode: stat.ino.toString() });
      } finally { closeSync(fd); }
    }
    directory = posix.join(mount.directory, `wollipog-providers-${randomUUID()}`);
    mkdirSync(directory, { mode: 0o700 });
    opened = openCgroup(directory, mount, bootId);
    instance = { mount: { ...mount, directory }, bootId, identity: opened.identity, unit, io: opened.io };
    const root = instance;
    process.once("exit", () => {
      // A crash leaves populated boundaries in place. Normal exit only removes an empty parent;
      // never kill processes from an exit hook or clear evidence of surviving providers.
      try { if (!root.io.populated()) root.io.remove(); } catch { /* retain evidence */ }
      root.io.close();
    });
    report({ proofStandard: "linux-cgroup-v2", reason: "available" });
    return instance.identity;
  } catch {
    opened?.io.close();
    if (directory) { try { rmdirSync(directory); } catch { /* preserve unexpected evidence */ } }
    report({ proofStandard: "marker-parent-links", reason: "cgroup-unavailable" });
    return undefined;
  }
}

/** Where a worker thread launches, as data. */
export interface ProviderContainmentHandle {
  mount: CgroupLocation;
  bootId: string;
  identity: Readonly<LinuxCgroupIdentity>;
  unit?: Readonly<LinuxCgroupIdentity>;
  helper: LinuxCgroupHelperPin;
}

export interface WorkerProviderContainment {
  /** Ask again for each launch: the staged helper is verified, and replaced if it was cleaned away. */
  handle(): ProviderContainmentHandle;
  /** Remove the group if nothing runs in it. */
  releaseIfEmpty(): boolean;
  /** End everything in the group, for a worker that can no longer end it itself. */
  terminate(): Promise<boolean>;
}

/** Give one worker thread its own group below the provider parent, so that whatever it launched can
 * still be found and ended when the worker itself is gone. Leases record the provider parent, which
 * contains the group. Null means this host has no containment. */
export function createWorkerProviderContainment(): WorkerProviderContainment | null {
  if (!providerContainmentIdentity() || !instance) return null;
  const parent = instance;
  parent.io.populated();
  const directory = posix.join(parent.mount.directory, `worker-${randomUUID()}`);
  mkdirSync(directory, { mode: 0o700 });
  let opened: ReturnType<typeof openCgroup>;
  try { opened = openCgroup(directory, parent.mount, parent.bootId); }
  catch (error) { try { rmdirSync(directory); } catch { /* preserve evidence */ } throw error; }
  let released = false;
  const releaseIfEmpty = (): boolean => {
    if (released) return true;
    try { if (opened.io.populated()) return false; } catch { return false; }
    // Launches normally remove their own leaves. A worker that died left them behind.
    try {
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        try { rmdirSync(posix.join(directory, entry.name)); } catch { /* it has children of its own */ }
      }
      opened.io.remove();
    } catch { /* an empty group is harmless */ }
    opened.io.close();
    released = true;
    process.off("exit", releaseIfEmpty);
    return true;
  };
  // Before the parent's own exit hook, which can only remove a parent without children.
  process.prependOnceListener("exit", releaseIfEmpty);
  return {
    handle: () => {
      linuxCgroupHelper(helperDataDirectory);
      return { mount: { ...parent.mount, directory }, bootId: parent.bootId, identity: opened.identity,
        ...(parent.unit ? { unit: parent.unit } : {}), helper: linuxCgroupHelperPin()! };
    },
    releaseIfEmpty,
    terminate: async () => {
      if (releaseIfEmpty()) return true;
      try { opened.io.kill(); } catch { return false; }
      for (const deadline = opened.io.now() + 4_000; opened.io.now() < deadline; await opened.io.sleep(20)) {
        if (releaseIfEmpty()) return true;
      }
      return false;
    },
  };
}

/** Launch from a worker thread inside the group the main thread made for it. A worker never selects
 * containment itself: leases record the main thread's provider parent, so a second parent would hide
 * live descendants from every later proof. The main thread keeps sole ownership of removing both. */
export function adoptProviderContainment(handle: ProviderContainmentHandle | null): void {
  if (handle) adoptLinuxCgroupHelper(handle.helper);
  if (instance !== undefined) return;
  if (!handle) { instance = null; return; }
  const { io } = openCgroup(handle.mount.directory, handle.mount, handle.bootId, handle.identity);
  instance = { mount: handle.mount, bootId: handle.bootId, identity: handle.identity, unit: handle.unit, io };
  status = { proofStandard: "linux-cgroup-v2", reason: "available" };
}

export function prepareLinuxCgroupLaunch(): LinuxCgroupLaunch | undefined {
  providerContainmentIdentity();
  if (!instance) return undefined;
  return prepareLaunchIn(instance.mount);
}

/** A durable writer parent outlives its individual launch leaves. Async context includes probes
 * started after awaits without changing their argv, environment, or detached lifetime contract. */
export interface LinuxCgroupGroup {
  readonly identity: Readonly<LinuxCgroupIdentity>;
  run<T>(work: () => T): T;
  releaseIfEmpty(): boolean;
}
const launchGroup = new AsyncLocalStorage<{ mount: CgroupLocation; verify(): void }>();

export function createLinuxCgroupGroup(): LinuxCgroupGroup | undefined {
  providerContainmentIdentity();
  if (!instance) return undefined;
  const parent = instance;
  const directory = posix.join(parent.mount.directory, `writer-${randomUUID()}`);
  mkdirSync(directory, { mode: 0o700 });
  let opened: ReturnType<typeof openCgroup>;
  try { opened = openCgroup(directory, parent.mount, parent.bootId); }
  catch (error) { try { rmdirSync(directory); } catch { /* preserve evidence */ } throw error; }
  let released = false;
  const verify = () => {
    if (released) throw new Error("writer boundary retired; refusing another launch");
    parent.io.populated();
    opened.io.populated();
  };
  return {
    identity: opened.identity,
    run: (work) => {
      verify();
      return launchGroup.run({ mount: { ...parent.mount, directory }, verify }, work);
    },
    releaseIfEmpty: () => {
      if (released) return true;
      try {
        if (opened.io.populated()) return false;
        // The registry unlinks its record before removing this empty parent, so a crash cannot
        // leave a journal pointing at an unprovable missing leaf in a still-live unit.
        try { opened.io.remove(); } catch { /* empty child directories can remain */ }
        opened.io.close();
        released = true;
        return true;
      } catch { return false; }
    },
  };
}

function prepareLaunchIn(mount: CgroupLocation): LinuxCgroupLaunch {
  if (!instance) throw new Error("provider containment instance unavailable");
  const directory = posix.join(mount.directory, `provider-${randomUUID()}`);
  try {
    // Verify the retained parent identity before creating anything below it.
    instance.io.populated();
    const helper = linuxCgroupHelper(helperDataDirectory);
    mkdirSync(directory, { mode: 0o700 });
    const opened = openCgroup(directory, mount, instance.bootId);
    report({ proofStandard: "linux-cgroup-v2", reason: "available" });
    return { helper, directoryFd: opened.directoryFd,
      boundary: new LinuxCgroupBoundary(opened.identity, opened.io) };
  } catch (cause) {
    try { rmdirSync(directory); } catch { /* preserve unexpected evidence */ }
    report({ proofStandard: "linux-cgroup-v2", reason: "boundary-creation-failed" });
    throw new Error("provider containment unavailable; provider was not executed", { cause });
  }
}

/** Native launch primitive shared by spawnAgent. Passing an fd prevents path replacement between
 * parent preparation and child admission; the provider receives none of the cgroup handles. */
export function spawnWithLinuxCgroup(command: string, args: string[], options: SpawnOptionsWithoutStdio): {
  child: ChildProcessWithoutNullStreams; containment?: LinuxCgroupBoundary;
} {
  const group = launchGroup.getStore();
  group?.verify();
  const launch = group ? prepareLaunchIn(group.mount) : prepareLinuxCgroupLaunch();
  if (!launch) return { child: spawn(command, args, { ...options, stdio: "pipe" }) };
  try {
    // Only selecting the launch belongs to the writer context. ProcessWrap/Pipe resources must
    // be created outside it: their later callbacks can schedule turns for unrelated sessions.
    const child = launchGroup.exit(() => spawn(launch.helper, ["--exec", command, ...args], {
      ...options, shell: false, stdio: ["pipe", "pipe", "pipe", launch.directoryFd, "pipe", "pipe"],
    })) as ChildProcessWithoutNullStreams;
    launch.boundary.bind(child);
    // Node's declaration enumerates only fds 0..4, although spawn accepts additional pipes.
    const errors = (child.stdio as unknown[])[5] as Readable;
    let errorBytes = Buffer.alloc(0);
    let reported = false;
    errors.on("data", (chunk: Buffer) => {
      if (reported) return;
      errorBytes = Buffer.concat([errorBytes, chunk]);
      if (errorBytes.length !== 4) return;
      reported = true;
      const errno = -errorBytes.readUInt32LE();
      const code = getSystemErrorName(errno);
      child.emit("error", Object.assign(new Error(`spawn ${command} ${code}`), {
        errno, code, syscall: `spawn ${command}`, path: command, spawnargs: args,
      }));
    });
    errors.on("error", () => { /* the helper's stderr/exit still reports failure */ });
    return { child, containment: launch.boundary };
  } catch (error) {
    launch.boundary.cancelSpawn();
    throw error;
  }
}
