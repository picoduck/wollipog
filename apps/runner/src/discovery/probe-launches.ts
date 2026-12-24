import { endRecordedPosixProcesses, identifyLaunchedPosixProcess, type PosixProcessIdentity } from "../posix-process-tree.js";
import { reapWslGroup, type WslReapInfo } from "../spawn.js";
import { endWindowsLaunches, type LaunchedProcess } from "../windows-launched-process.js";

/** What the probe worker says about one probe's launch, in this order. */
export type ProbeLaunchReport =
  /** Its root process exists. */
  | ({ kind: "launched"; id: number } & LaunchedProcess)
  /** Everything it is known to consist of now, including what left its parent or dropped the marker. */
  | { kind: "tracked"; id: number; processes: PosixProcessIdentity[] }
  /** Nothing of it is left, or nothing was launched. This can come seconds after the answer. */
  | { kind: "over"; id: number };

/** A group that never recorded itself stays unproven, so records can add up in a long run. Ending each
 * takes at least one process. */
const ENDED_AT_ONCE = 32;

interface LaunchRecord {
  /** In the environment of everything it launches on Linux and macOS. */
  marker: string;
  /** Where an interactive WSL probe records its process group. */
  wsl?: WslReapInfo;
  wslGroupGone: boolean;
  root?: LaunchedProcess;
  tracked: PosixProcessIdentity[];
}

/** Everything one worker may have launched, so that the main thread can end it if the worker is lost.
 *
 * A record is made before its launch. It goes away only when the worker says that the launch is over,
 * or when this thread has proven it itself. An answer, a failed cleanup or an unknown state never
 * removes one. Nothing is ended by its PID alone: only by marker, by WSL group, or by PID together
 * with a creation time. */
export class ProbeLaunches {
  private readonly records = new Map<number, LaunchRecord>();

  get size(): number { return this.records.size; }

  expect(id: number, marker: string, wsl?: WslReapInfo): void {
    this.records.set(id, { marker, ...(wsl ? { wsl } : {}), wslGroupGone: false, tracked: [] });
  }

  /** Reports about a record that is gone are late, and change nothing. */
  receive(report: ProbeLaunchReport): void {
    const record = this.records.get(report.id);
    if (!record) return;
    if (report.kind === "over") this.records.delete(report.id);
    else if (report.kind === "tracked") record.tracked = report.processes;
    else record.root = { pid: report.pid, from: report.from, to: report.to };
  }

  launched(id: number): boolean { return this.records.get(id)?.root !== undefined; }

  /** Try once to end what is left, or only what was reported as launched. True: none of that is left.
   *
   * `launching` is the probe whose launch the worker is, or died, in the middle of. Its process may
   * exist although nobody saw it. Any other record without a root was never launched. */
  async end({ launching, launchedOnly = false }: { launching?: number; launchedOnly?: boolean } = {}): Promise<boolean> {
    const due = [...this.records].filter(([, { root }]) => root || !launchedOnly);
    // One script for all of them, because each start of PowerShell takes a second or more.
    const unproven = process.platform === "win32" ? endWindowsLaunches(due.flatMap(([, { root }]) => root ?? [])) : undefined;
    const endLaunch = async ([id, record]: [number, LaunchRecord]) => {
      const { root, wsl } = record;
      const unseen = !root && launching === id;
      const [processesGone] = await Promise.all([
        unproven ? unproven.then((pids) => !root || !pids.has(root.pid)) : endPosixLaunch(record),
        wsl && !record.wslGroupGone && (root || unseen)
          ? reapWslGroup(wsl).then((gone) => { record.wslGroupGone = gone; }) : undefined,
      ]);
      const groupGone = !wsl || record.wslGroupGone;
      // Only its WSL group can show that something nobody saw is gone.
      if (processesGone && (root ? groupGone : !unseen || record.wslGroupGone)) this.records.delete(id);
    };
    for (let at = 0; at < due.length; at += ENDED_AT_ONCE) await Promise.all(due.slice(at, at + ENDED_AT_ONCE).map(endLaunch));
    return due.every(([id]) => !this.records.has(id));
  }
}

async function endPosixLaunch(record: LaunchRecord): Promise<boolean> {
  const { root } = record;
  let identified = true;
  // The worker's own tracking names a root exactly, but starts just after the launch, and only for
  // provider code. A root can hide its marker, so it is looked for by creation time too.
  if (root && !record.tracked.some(({ pid }) => pid === root.pid)) {
    const found = await identifyLaunchedPosixProcess(root);
    if (found === undefined) identified = false;
    else if (found !== "gone") record.tracked = [...record.tracked, found];
  }
  const ended = await endRecordedPosixProcesses(record.marker, record.tracked, (left) => { record.tracked = left; });
  return ended && identified;
}
