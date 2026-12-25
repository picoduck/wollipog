import { endRecordedPosixProcesses, type PosixProcessIdentity } from "../posix-process-tree.js";
import { reapWslGroup, type WslReapInfo } from "../spawn.js";
import { endWindowsLaunches, type LaunchedProcess } from "../windows-launched-process.js";

/** What the probe worker says about one probe's launch, in this order. */
export type ProbeLaunchReport =
  /** Its root process exists. On Linux and macOS, `identity` has the start stamp the system gave it. */
  | ({ kind: "launched"; id: number; identity?: PosixProcessIdentity } & LaunchedProcess)
  /** Windows only: its root has exited, so another process can have its PID from now on. */
  | { kind: "exited"; id: number }
  /** Everything it is known to consist of now, including what left its parent or dropped the marker. */
  | { kind: "tracked"; id: number; processes: PosixProcessIdentity[] }
  /** Nothing of it is left, or nothing was launched. This can come seconds after the answer. */
  | { kind: "over"; id: number }
  /** The worker's own cleanup has ended without that proof. */
  | { kind: "unproven"; id: number };

/** A group that never recorded itself stays unproven, so records can add up in a long run. Ending each
 * takes at least one process. */
const ENDED_AT_ONCE = 32;

interface LaunchRecord {
  /** In the environment of everything it launches on Linux and macOS. */
  marker: string;
  /** Where an interactive WSL probe records its process group. */
  wsl?: WslReapInfo;
  /** The one attempt to end that group, whichever thread made it. The group is known only by its number,
   * which can belong to another one later, so there is no second. */
  wslReap?: Promise<boolean>;
  root?: LaunchedProcess & { identity?: PosixProcessIdentity };
  /** Its PID ends nothing any more. That says nothing about the rest of the launch. */
  rootExited?: boolean;
  tracked: PosixProcessIdentity[];
}

/** Everything one worker may have launched, so that the main thread can end it if the worker is lost.
 *
 * A record is made before its launch. It goes away only when the worker says that the launch is over,
 * or when this thread has proven it itself. An answer, a failed cleanup or an unknown state never
 * removes one. Nothing is ended by its PID alone: only by marker, by WSL group, or by PID together
 * with the start stamp that the worker read right after the launch (on Windows, with a creation time
 * within the launch). */
export class ProbeLaunches {
  private readonly records = new Map<number, LaunchRecord>();

  get size(): number { return this.records.size; }

  expect(id: number, marker: string, wsl?: WslReapInfo): void {
    this.records.set(id, { marker, ...(wsl ? { wsl } : {}), tracked: [] });
  }

  /** Reports about a record that is gone are late, and change nothing. */
  receive(report: ProbeLaunchReport): void {
    const record = this.records.get(report.id);
    if (!record) return;
    if (report.kind === "over") this.records.delete(report.id);
    else if (report.kind === "exited") record.rootExited = true;
    else if (report.kind === "unproven") record.wslReap ??= Promise.resolve(false);
    else if (report.kind === "tracked") record.tracked = report.processes;
    else record.root = report;
  }

  /** Try once to end what is left, or only what was reported as launched. True: none of that is left.
   *
   * `launching` is the probe whose launch the worker is, or died, in the middle of. Its process may
   * exist although nobody saw it. Any other record without a root was never launched. */
  async end({ launching, launchedOnly = false }: { launching?: number; launchedOnly?: boolean } = {}): Promise<boolean> {
    const due = [...this.records].filter(([, { root }]) => root || !launchedOnly);
    // One script for all of them, because each start of PowerShell takes a second or more.
    const unproven = process.platform === "win32" ? endWindowsLaunches(due.flatMap(([, { root, rootExited }]) => root && !rootExited ? root : [])) : undefined;
    const endLaunch = async ([id, record]: [number, LaunchRecord]) => {
      const { root, wsl } = record;
      const unseen = !root && launching === id;
      const [processesGone, groupGone] = await Promise.all([
        unproven ? unproven.then((pids) => !root || record.rootExited === true || !pids.has(root.pid)) : endPosixLaunch(record),
        // Only its WSL group can show that something nobody saw is gone.
        wsl && (root || unseen) ? record.wslReap ??= reapWslGroup(wsl) : !unseen,
      ]);
      if (processesGone && groupGone) this.records.delete(id);
    };
    for (let at = 0; at < due.length; at += ENDED_AT_ONCE) await Promise.all(due.slice(at, at + ENDED_AT_ONCE).map(endLaunch));
    return due.every(([id]) => !this.records.has(id));
  }
}

async function endPosixLaunch(record: LaunchRecord): Promise<boolean> {
  const { root } = record;
  // A root can hide its marker, and only provider code is tracked.
  const known = new Map([...(root?.identity ? [root.identity] : []), ...record.tracked].map((found) => [found.pid, found]));
  const ended = await endRecordedPosixProcesses(record.marker, known.values(), (left) => { record.tracked = left; });
  // Without its stamp, a root that hid its marker cannot be told from another process with its PID.
  return ended && (!root || known.has(root.pid));
}
