import { stat } from "node:fs";
import { performance } from "node:perf_hooks";
import { Worker } from "node:worker_threads";
import { FILE_BACKED_PAGE_CACHE_PRAGMA } from "./sqlite-page-cache.js";

/**
 * Checkpoints the control plane's write-ahead log from a worker thread (#2761).
 *
 * SQLite's automatic checkpoint runs inside whichever commit crosses its threshold, so on the
 * control plane's one connection it copied the log into the database file and flushed both on the
 * event loop, in the middle of event ingest. The worker runs `wal_checkpoint(PASSIVE)` on its own
 * connection instead. PASSIVE never takes the write lock and never waits for one, so readers and
 * writers on the main connection are never blocked by it; frames it cannot copy yet are left for
 * the next pass. The main connection keeps an automatic checkpoint as a backstop, at a threshold
 * high enough that it fires only when the worker is not keeping up, so the log stays bounded when
 * the worker falls behind, stops checkpointing or dies. Only a checkpoint hung inside the kernel
 * holds the checkpoint lock against it, so the worker counts its completed passes in shared memory
 * and the main thread reports a worker that stays alive without completing one (#2834). See
 * docs/control-plane-database-durability.md.
 */

/** Pages the log may hold before the main connection checkpoints it itself (64 MiB at 4 KiB). */
export const WAL_CHECKPOINT_BACKSTOP_PAGES = 16_384;
/** SQLite's default automatic checkpoint threshold, restored when the worker stops. */
export const DEFAULT_WAL_AUTOCHECKPOINT_PAGES = 1_000;
export const WAL_CHECKPOINT_INTERVAL_MS = 250;
/** Maximum delay between idle wakes once the WAL is cleanly checkpointed and unchanged. */
export const WAL_CHECKPOINT_MAX_IDLE_INTERVAL_MS = 5_000;
const RESTART_DELAYS_MS = [1_000, 5_000, 30_000];
/** A worker that stayed up this long is healthy again: its next restart waits the first delay. */
const HEALTHY_AFTER_MS = 60_000;
/** How long a clean stop waits for the worker's last checkpoint and close. */
const STOP_TIMEOUT_MS = 2_000;
/** How long a running worker may go without completing a pass before it is reported stalled. */
export const WAL_CHECKPOINT_STALL_MS = 30_000;

export type WalCheckpointerEvent =
  | { type: "online" }
  | { type: "disabled"; reason: string }
  | { type: "checkpoint"; busy: number; log: number; checkpointed: number }
  | { type: "failed"; message: string }
  | { type: "exited"; code: number; restartInMs: number | null }
  /** No pass has completed for `sinceLastPassMs` while the worker runs: reported once per stall.
   * `walBytes` is the log's size from the latest reading taken during the stall, if any. */
  | { type: "stalled"; sinceLastPassMs: number; walBytes: number | null }
  /** A pass completed again after a reported stall. */
  | { type: "recovered"; stalledMs: number };

export interface WalCheckpointerOptions {
  intervalMs?: number;
  maxIdleIntervalMs?: number;
  backstopPages?: number;
  restartDelaysMs?: readonly number[];
  healthyAfterMs?: number;
  stallAfterMs?: number;
  /** The SQLite library version; defaults to the one Node bundles. */
  sqliteVersion?: string;
  /** Observes the worker; it must not throw. */
  onEvent?: (event: WalCheckpointerEvent) => void;
  /** Test-only: while its first element is 1, the worker blocks before each pass, as one hung
   * inside the kernel would. */
  holdPasses?: Int32Array;
}

/** Runs in the worker. Plain CommonJS so it also loads from the bundled single-file sidecar. */
const WORKER_SOURCE = /* js */ `
const { statSync } = require("node:fs");
const { parentPort, workerData } = require("node:worker_threads");
const { DatabaseSync } = require("node:sqlite");
const done = new Int32Array(workerData.done);
const passes = new Int32Array(workerData.passes);
const writeSeq = new Int32Array(workerData.writeSeq);
const idle = new Int32Array(workerData.idle);
const hold = workerData.hold ? new Int32Array(workerData.hold) : null;
const walPath = workerData.location + "-wal";
const db = new DatabaseSync(workerData.location);
db.exec("${FILE_BACKED_PAGE_CACHE_PRAGMA}");
// A checkpoint that copies frames flushes the log first and the database after. Set explicitly: it
// is what makes such a pass end the exposure of commits relaxed to synchronous=NORMAL.
db.exec("PRAGMA synchronous = FULL");
const checkpoint = db.prepare("PRAGMA wal_checkpoint(PASSIVE)");
const walKey = () => {
  try {
    const s = statSync(walPath, { bigint: true });
    return s.size === 0n ? "empty" : s.ino + ":" + s.size + ":" + s.mtimeNs + ":" + s.ctimeNs;
  } catch {
    return "missing";
  }
};
let lastWriteSeq = -1;
let lastWalKey = null;
let lastClean = false;
let settled = false;
let currentDelay = workerData.intervalMs;
let stopped = false;
let timer = null;
const pass = (force) => {
  if (hold) Atomics.wait(hold, 0, 1);
  const seq = Atomics.load(writeSeq, 0);
  const key = walKey();
  if (!force && settled && seq === lastWriteSeq && key === lastWalKey) {
    // No WAL writes since the confirmed clean checkpoint: advance the heartbeat and back off.
    Atomics.add(passes, 0, 1);
    currentDelay = Math.min(workerData.maxIdleIntervalMs, Math.max(1, currentDelay) * 2);
    return seq;
  }
  const row = checkpoint.get();
  Atomics.add(passes, 1, 1);
  const clean = row.busy === 0 && row.checkpointed === row.log;
  const unchangedSinceClean = lastClean && seq === lastWriteSeq && key === lastWalKey;
  // Require one confirming clean pass with unchanged writeSeq and WAL stat before skipping future
  // passes, closing coarse-mtime-tick races for external writers.
  settled = clean && unchangedSinceClean;
  lastClean = clean;
  lastWriteSeq = seq;
  lastWalKey = key;
  // The heartbeat: the main thread reads it without a message round trip.
  Atomics.add(passes, 0, 1);
  if (row.log > 0 && (force || !unchangedSinceClean || !clean)) {
    parentPort.postMessage({ type: "checkpoint", busy: row.busy, log: row.log, checkpointed: row.checkpointed });
  }
  currentDelay = settled ? Math.min(workerData.maxIdleIntervalMs, Math.max(1, currentDelay) * 2) : workerData.intervalMs;
  return seq;
};
const schedule = (seenSeq) => {
  if (stopped) return;
  if (timer) clearTimeout(timer);
  if (currentDelay > workerData.intervalMs) {
    Atomics.store(idle, 0, 1);
    // Store-load fence against notifyWrite(): if a write arrived before entering idle backoff,
    // stay at intervalMs instead of sleeping for the backed-off delay.
    if (Atomics.load(writeSeq, 0) !== seenSeq) {
      Atomics.store(idle, 0, 0);
      currentDelay = workerData.intervalMs;
    }
  } else {
    Atomics.store(idle, 0, 0);
  }
  timer = setTimeout(() => {
    timer = null;
    const nextSeq = pass(false);
    schedule(nextSeq);
  }, currentDelay);
};
// Online only once a pass has succeeded, so a worker that cannot checkpoint keeps backing off.
const initialSeq = pass(false);
schedule(initialSeq);
parentPort.on("message", (message) => {
  if (message === "wake") {
    if (stopped) return;
    currentDelay = workerData.intervalMs;
    Atomics.store(idle, 0, 0);
    schedule(Atomics.load(writeSeq, 0));
    return;
  }
  if (message !== "stop") return;
  stopped = true;
  if (timer) clearTimeout(timer);
  timer = null;
  try { pass(true); } finally {
    db.close();
    Atomics.store(done, 0, 1);
    Atomics.notify(done, 0);
    parentPort.close();
  }
});
parentPort.postMessage({ type: "online" });
`;

interface MainConnection {
  exec(sql: string): void;
}

export class WalCheckpointer {
  private worker: Worker | null = null;
  private done: Int32Array | null = null;
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  private failures = 0;
  private onlineAt: number | null = null;
  private stopped = false;
  /** The running worker's completed passes ([0] heartbeat, [1] WAL checkpoints), and write/idle state. */
  private passes: Int32Array | null = null;
  private writeSeq: Int32Array | null = null;
  private idle: Int32Array | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private seenPasses = 0;
  private seenPassAt = 0;
  private checksWithoutPass = 0;
  private stalled = false;
  private sizingWal = false;
  private walBytes: number | null = null;
  /** Counts completed passes seen and workers started, so a size reading that returns late is
   * kept only for the stretch without a pass that requested it. */
  private generation = 0;
  private readonly intervalMs: number;
  private readonly maxIdleIntervalMs: number;
  private readonly backstopPages: number;
  private readonly restartDelaysMs: readonly number[];
  private readonly healthyAfterMs: number;
  private readonly stallAfterMs: number;
  private readonly holdPasses: Int32Array | undefined;
  private readonly sqliteVersion: string | undefined;
  private readonly onEvent: (event: WalCheckpointerEvent) => void;

  constructor(
    private readonly connection: MainConnection,
    private readonly location: string,
    options: WalCheckpointerOptions = {},
  ) {
    this.intervalMs = options.intervalMs ?? WAL_CHECKPOINT_INTERVAL_MS;
    this.backstopPages = options.backstopPages ?? WAL_CHECKPOINT_BACKSTOP_PAGES;
    this.restartDelaysMs = options.restartDelaysMs ?? RESTART_DELAYS_MS;
    this.healthyAfterMs = options.healthyAfterMs ?? HEALTHY_AFTER_MS;
    this.stallAfterMs = options.stallAfterMs ?? WAL_CHECKPOINT_STALL_MS;
    const requestedIdleMax = options.maxIdleIntervalMs ?? WAL_CHECKPOINT_MAX_IDLE_INTERVAL_MS;
    const stallSafeIdleMax = this.stallAfterMs > 0
      ? Math.min(requestedIdleMax, Math.floor(this.stallAfterMs / 4))
      : requestedIdleMax;
    this.maxIdleIntervalMs = Math.max(this.intervalMs, stallSafeIdleMax);
    this.holdPasses = options.holdPasses;
    this.sqliteVersion = "sqliteVersion" in options ? options.sqliteVersion : process.versions.sqlite;
    this.onEvent = options.onEvent ?? (() => {});
  }

  /** Start the worker and raise the main connection's automatic checkpoint to the backstop. */
  start(): void {
    if (this.stopped || this.worker) return;
    if (!sqliteHasWalResetFix(this.sqliteVersion)) {
      // A second connection checkpointing beside the writer is exactly what SQLite's WAL-reset bug
      // needs to corrupt the database (https://sqlite.org/wal.html#the_wal_reset_bug). Without the
      // fix, keep the main connection's own automatic checkpoint, as before.
      this.stopped = true;
      this.report({ type: "disabled", reason: `SQLite ${this.sqliteVersion ?? "(unknown)"} lacks the WAL-reset fix` });
      return;
    }
    this.connection.exec(`PRAGMA wal_autocheckpoint = ${this.backstopPages}`);
    this.spawn();
  }

  /** Whether a worker thread is running now. */
  running(): boolean {
    return this.worker !== null;
  }

  /** Signal that the main connection committed a WAL write, waking an idle-backed-off worker. */
  notifyWrite(): void {
    if (!this.writeSeq || !this.idle || !this.worker) return;
    Atomics.add(this.writeSeq, 0, 1);
    if (Atomics.compareExchange(this.idle, 0, 1, 2) === 1) {
      try {
        this.worker.postMessage("wake");
      } catch {
        // The worker already exited; the next worker checks the WAL on startup.
      }
    }
  }

  /** End the worker after one last checkpoint pass and restore SQLite's automatic checkpoint. Waits
   * up to two seconds so the main connection, closed next, is the last one and checkpoints at close. */
  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = null;
    this.stopHeartbeat();
    const worker = this.worker;
    const done = this.done;
    this.worker = null;
    this.writeSeq = null;
    this.idle = null;
    if (worker && done) {
      try {
        worker.postMessage("stop");
        Atomics.wait(done, 0, 0, STOP_TIMEOUT_MS);
      } catch {
        // The worker already exited; nothing of it remains to wait for.
      }
      if (Atomics.load(done, 0) !== 1) void worker.terminate().catch(() => {});
    }
    try {
      this.connection.exec(`PRAGMA wal_autocheckpoint = ${DEFAULT_WAL_AUTOCHECKPOINT_PAGES}`);
    } catch {
      // The connection is closing; the threshold no longer matters.
    }
  }

  private spawn(): void {
    const done = new Int32Array(new SharedArrayBuffer(4));
    const passes = new Int32Array(new SharedArrayBuffer(8));
    const writeSeq = new Int32Array(new SharedArrayBuffer(4));
    const idle = new Int32Array(new SharedArrayBuffer(4));
    let worker: Worker;
    try {
      worker = new Worker(WORKER_SOURCE, {
        eval: true,
        workerData: {
          location: this.location,
          intervalMs: this.intervalMs,
          maxIdleIntervalMs: this.maxIdleIntervalMs,
          done: done.buffer,
          passes: passes.buffer,
          writeSeq: writeSeq.buffer,
          idle: idle.buffer,
          hold: this.holdPasses?.buffer,
        },
      });
    } catch (error) {
      this.report({ type: "failed", message: error instanceof Error ? error.message : String(error) });
      this.scheduleRestart(1);
      return;
    }
    worker.unref();
    this.worker = worker;
    this.done = done;
    this.writeSeq = writeSeq;
    this.idle = idle;
    this.startHeartbeat(passes);
    worker.on("message", (message: WalCheckpointerEvent) => {
      if (message.type === "online") this.onlineAt = Date.now();
      this.report(message);
    });
    worker.on("error", (error) => {
      this.report({ type: "failed", message: error instanceof Error ? error.message : String(error) });
    });
    worker.on("exit", (code) => {
      if (this.worker !== worker) return;
      this.worker = null;
      this.done = null;
      this.writeSeq = null;
      this.idle = null;
      this.stopHeartbeat();
      if (this.onlineAt !== null && Date.now() - this.onlineAt >= this.healthyAfterMs) this.failures = 0;
      this.onlineAt = null;
      this.scheduleRestart(code);
    });
  }

  /** The backstop keeps the log bounded meanwhile; the main connection never depends on the worker. */
  private scheduleRestart(code: number): void {
    if (this.stopped) return;
    const delay = this.restartDelaysMs[Math.min(this.failures, this.restartDelaysMs.length - 1)] ?? 30_000;
    this.failures++;
    this.report({ type: "exited", code, restartInMs: delay });
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      this.spawn();
    }, delay);
    this.restartTimer.unref?.();
  }

  /** Watch a new worker's heartbeat. The clock starts at spawn, so a first pass that hangs counts. */
  private startHeartbeat(passes: Int32Array): void {
    this.passes = passes;
    this.progressed(0, performance.now());
    this.heartbeatTimer = setInterval(() => this.checkHeartbeat(), Math.max(1, Math.floor(this.stallAfterMs / 6)));
    this.heartbeatTimer.unref?.();
  }

  /** A worker that exited or was stopped is no longer stalled: the restart policy owns it now. */
  private stopHeartbeat(): void {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
    this.passes = null;
    this.stalled = false;
  }

  /** One shared-memory read per check: it never waits, and it never throws into the event loop. */
  private checkHeartbeat(): void {
    try {
      if (!this.passes) return;
      const now = performance.now();
      const passes = Atomics.load(this.passes, 0);
      if (passes !== this.seenPasses) {
        if (this.stalled) this.report({ type: "recovered", stalledMs: Math.round(now - this.seenPassAt) });
        this.progressed(passes, now);
        return;
      }
      this.checksWithoutPass++;
      this.sampleWalSize();
      // Two checks without a pass, not only elapsed time: a clock that ran on while the process was
      // suspended must not report a stall that no check observed.
      if (this.stalled || this.checksWithoutPass < 2 || now - this.seenPassAt < this.stallAfterMs) return;
      this.stalled = true;
      this.report({ type: "stalled", sinceLastPassMs: Math.round(now - this.seenPassAt), walBytes: this.walBytes });
    } catch {
      // Observation must never affect checkpointing.
    }
  }

  /** A pass completed, or a worker started: what follows is a new stretch, with its own stall. */
  private progressed(passes: number, now: number): void {
    this.seenPasses = passes;
    this.seenPassAt = now;
    this.checksWithoutPass = 0;
    this.stalled = false;
    this.walBytes = null;
    this.generation++;
  }

  /** Read the log's size off the event loop while no pass completes, so a stall can report it
   * without a blocking call on the storage that may be hanging. One reading at a time. */
  private sampleWalSize(): void {
    if (this.sizingWal) return;
    this.sizingWal = true;
    const generation = this.generation;
    stat(`${this.location}-wal`, (error, stats) => {
      this.sizingWal = false;
      if (generation === this.generation) this.walBytes = error ? null : stats.size;
    });
  }

  private report(event: WalCheckpointerEvent): void {
    try {
      this.onEvent(event);
    } catch {
      // Observation must never affect checkpointing.
    }
  }
}

/** Whether this SQLite has the fix for the WAL-reset bug: 3.51.3 and later, or the 3.44.6 and 3.50.7
 * backports (https://sqlite.org/wal.html#the_wal_reset_bug). An unknown version does not. */
export function sqliteHasWalResetFix(version: string | undefined): boolean {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version ?? "");
  if (!match) return false;
  const [major, minor, patch] = match.slice(1).map(Number) as [number, number, number];
  if (major !== 3) return major > 3;
  if (minor === 44) return patch >= 6;
  if (minor === 50) return patch >= 7;
  return minor > 51 || (minor === 51 && patch >= 3);
}

interface CheckpointLogger {
  info(fields: object, message: string): void;
  warn(fields: object, message: string): void;
}

/** How the control plane logs the worker: failures and stalls, a recovery, and a disabled runtime. */
export function logWalCheckpointerEvent(log: CheckpointLogger, event: WalCheckpointerEvent): void {
  if (event.type === "disabled") log.info({ reason: event.reason }, "WAL checkpoint worker disabled");
  else if (event.type === "failed") log.warn({ error: event.message }, "WAL checkpoint worker failed");
  else if (event.type === "exited") {
    log.warn({ code: event.code, restartInMs: event.restartInMs }, "WAL checkpoint worker exited; restarting");
  } else if (event.type === "stalled") {
    log.warn({ sinceLastPassMs: event.sinceLastPassMs, walBytes: event.walBytes },
      "WAL checkpoint worker stalled; no checkpoint pass has completed");
  } else if (event.type === "recovered") {
    log.info({ stalledMs: event.stalledMs }, "WAL checkpoint worker recovered");
  }
}
