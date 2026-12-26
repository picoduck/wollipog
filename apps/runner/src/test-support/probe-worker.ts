import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { SHARE_ENV, Worker } from "node:worker_threads";
import type { ProbeWorkerData } from "../discovery/probe-worker-client.js";

/** The real probe worker after `code`, which can change what it depends on. */
export function probeWorkerAfter(code: string, { launchGate }: ProbeWorkerData, data: object = {}, options: { stderr?: boolean } = {}): Worker {
  return new Worker(`
    const { workerData, parentPort } = require("node:worker_threads");
    ${code}
    require(${JSON.stringify(createRequire(import.meta.url).resolve("tsx/cjs"))});
    require(${JSON.stringify(fileURLToPath(new URL("../discovery/probe-worker.ts", import.meta.url)))});`,
  { eval: true, execArgv: [], env: SHARE_ENV, workerData: { launchGate, ...data }, ...options });
}

/** A worker that throws once `crash` is called, and goes on throwing. `launched` is the last process it created. */
export function crashableProbeWorker(data: ProbeWorkerData, options?: { stderr?: boolean }): { worker: Worker; crash(): void; launched(): number } {
  const state = new Int32Array(new SharedArrayBuffer(8));
  const worker = probeWorkerAfter(`
    const { ChildProcess } = require("node:child_process");
    const { spawn } = ChildProcess.prototype;
    ChildProcess.prototype.spawn = function (options) {
      const result = spawn.call(this, options);
      Atomics.store(workerData.state, 1, this.pid ?? 0);
      return result;
    };
    setInterval(() => { if (Atomics.load(workerData.state, 0) !== 0) throw new TypeError("private /home/someone"); }, 20);`, data, { state }, options);
  return { worker, crash: () => { Atomics.store(state, 0, 1); }, launched: () => Atomics.load(state, 1) };
}

/** A worker whose first launch, or the one numbered `held`, is held once its process exists. Only that
 * one: on macOS the worker also starts `ps` this way. */
export function heldProbeWorker(data: ProbeWorkerData, code = "", held = 1, options: { stderr?: boolean } = {}): { worker: Worker; release(): void } {
  const state = new Int32Array(new SharedArrayBuffer(4));
  const worker = probeWorkerAfter(`
    let launches = 0;
    const { ChildProcess } = require("node:child_process");
    const { spawn } = ChildProcess.prototype;
    ChildProcess.prototype.spawn = function (options) {
      const result = spawn.call(this, options);
      if (++launches === ${held}) Atomics.wait(workerData.state, 0, 0, 40000);
      return result;
    };
    ${code}`, data, { state }, options);
  return { worker, release: () => { Atomics.store(state, 0, 1); Atomics.notify(state, 0); } };
}
