// Preloaded only by the real-server responsiveness test; never imported by production.
import { Server, ServerResponse, type IncomingMessage } from "node:http";
import { createRequire } from "node:module";
import { monitorEventLoopDelay, performance } from "node:perf_hooks";
import { isMainThread, Worker } from "node:worker_threads";
import { ControlPlaneDb } from "../db.js";
import { SessionsService } from "../sessions.js";

// Other server workers inherit --import preloads. Only the server main thread owns a
// probe: a WAL-worker sampler would mix healthy worker ticks into stalled-server evidence.
if (isMainThread) await installProbe();

async function installProbe(): Promise<void> {
  // The worker writes directly to fd 2: console/parentPort delivery would itself wait
  // for the blocked main thread. Only numeric evidence crosses this shared buffer.
  const names = ["loopTickAt", "loopDelayMs", "loopActiveMs", "loopIdleMs", "stage", "stageStartedAt",
    "httpProbe", "httpReceivedAt", "httpDispatchedAt", "pingProbe", "pingReceivedAt", "pongDispatchedAt", "outerStage", "sqliteOperation"];
  const shared = new SharedArrayBuffer(names.length * BigInt64Array.BYTES_PER_ELEMENT);
  const slots = new BigInt64Array(shared);
  const put = (index: number, value: number) => Atomics.store(slots, index, BigInt(Math.round(value)));
  const loopDelay = monitorEventLoopDelay({ resolution: 20 });
  loopDelay.enable();
  let previous = performance.eventLoopUtilization();
  setInterval(() => {
    const current = performance.eventLoopUtilization();
    const delta = performance.eventLoopUtilization(current, previous);
    previous = current;
    put(0, Date.now()); put(1, loopDelay.max / 1e6);
    put(2, delta.active); put(3, delta.idle);
    loopDelay.reset();
  }, 100).unref();
  put(0, Date.now());
  const worker = new Worker(`
    const { workerData } = require('node:worker_threads');
    const { writeSync, readFileSync } = require('node:fs');
    const slots = new BigInt64Array(workerData.shared);
    let previousCpu = process.cpuUsage(), previousAt = Date.now();
    setInterval(() => {
      const at = Date.now(), cpu = process.cpuUsage();
      const item = { event: 'reconciliation_server_probe', at, intervalMs: at - previousAt,
        cpuUserUs: cpu.user - previousCpu.user, cpuSystemUs: cpu.system - previousCpu.system };
      workerData.names.forEach((name, i) => { item[name] = Number(Atomics.load(slots, i)); });
      item.loopTickAgeMs = at - item.loopTickAt;
      // Linux main-thread scheduler accounting separates time waiting to run from CPU time.
      // Other platforms retain the portable CPU/loop evidence without pretending it proves I/O.
      try {
        const scheduler = readFileSync('/proc/self/task/' + process.pid + '/schedstat', 'utf8').trim().split(/\\s+/).map(Number);
        if (scheduler.length === 3 && scheduler.every(Number.isFinite)) {
          item.mainRuntimeNs = scheduler[0]; item.mainRunqueueWaitNs = scheduler[1];
        }
      } catch { /* Not available on every platform. */ }
      writeSync(2, JSON.stringify(item) + '\\n');
      previousCpu = cpu; previousAt = at;
    }, 250);
  `, { eval: true, execArgv: [], workerData: { shared, names } });
  await new Promise<void>((resolve, reject) => { worker.once("online", resolve); worker.once("error", reject); });
  worker.unref();

  // Stages: 1 = campaign attention capture, 2 = inventory SQLite transaction,
  // 3 = other SQLite work. Restore the enclosing stage when calls nest.
  function instrument(target: object, key: string, stage: number, operation = 0): void {
    const original = Reflect.get(target, key) as (...args: unknown[]) => unknown;
    Reflect.set(target, key, function(this: unknown, ...args: unknown[]) {
      const outer = Atomics.load(slots, 4), started = Atomics.load(slots, 5);
      const previousOuter = Atomics.load(slots, 12);
      const previousOperation = Atomics.load(slots, 13);
      Atomics.store(slots, 12, outer);
      put(4, stage); put(5, Date.now());
      if (operation) put(13, operation);
      try { return Reflect.apply(original, this, args); }
      finally {
        Atomics.store(slots, 4, outer); Atomics.store(slots, 5, started);
        Atomics.store(slots, 12, previousOuter); Atomics.store(slots, 13, previousOperation);
      }
    });
  }
  instrument(SessionsService.prototype, "runnerAttentionBeforeViews", 1);
  instrument(ControlPlaneDb.prototype, "updateSessionsFromSnapshots", 2);
  // Never log SQL or bindings, which may contain credentials or user-authored data.
  const { DatabaseSync, StatementSync } = await import("node:sqlite");
  // Numeric allowlist only: 1 exec, 2 prepare, 3 run, 4 get, 5 all, 6 iterate.
  for (const [key, operation] of [["exec", 1], ["prepare", 2]] as const) instrument(DatabaseSync.prototype, key, 3, operation);
  for (const [key, operation] of [["run", 3], ["get", 4], ["all", 5], ["iterate", 6]] as const) instrument(StatementSync.prototype, key, 3, operation);

  const emit = Server.prototype.emit;
  Server.prototype.emit = function(event: string | symbol, ...args: unknown[]) {
    if (event === "request") {
      const request = args[0] as IncomingMessage;
      const match = /^\/healthz\?reconciliationProbe=(\d+)$/.exec(request.url ?? "");
      if (match) {
        put(6, Number(match[1])); put(7, Date.now()); put(8, 0);
        const response = args[1] as ServerResponse;
        const end = response.end;
        response.end = function(this: ServerResponse, ...endArgs: Parameters<typeof end>) {
          put(8, Date.now());
          return Reflect.apply(end, this, endArgs);
        } as typeof end;
      }
    }
    return Reflect.apply(emit, this, [event, ...args]);
  };
  const req = createRequire(import.meta.url);
  const { Receiver, WebSocket } = createRequire(req.resolve("@fastify/websocket"))("ws");
  const receiverEmit = Receiver.prototype.emit;
  Receiver.prototype.emit = function(event: string, ...args: unknown[]) {
    if (event === "ping" && Buffer.isBuffer(args[0]) && args[0].length === 4) {
      put(9, args[0].readUInt32BE()); put(10, Date.now()); put(11, 0);
    }
    return Reflect.apply(receiverEmit, this, [event, ...args]);
  };
  const pong = WebSocket.prototype.pong;
  WebSocket.prototype.pong = function(...args: unknown[]) {
    if (Buffer.isBuffer(args[0]) && args[0].length === 4) put(11, Date.now());
    return Reflect.apply(pong, this, args);
  };
}
