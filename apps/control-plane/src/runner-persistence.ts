import { AsyncLocalStorage } from "node:async_hooks";
import type { DatabaseSync } from "node:sqlite";

export function isSqliteBusy(error: unknown): boolean {
  return typeof error === "object" && error !== null &&
    (error as { errcode?: number }).errcode === 5;
}

type Contention = { active: boolean; retries: number; waitMs: number; report: (retries: number, exhausted: boolean) => void };
const context = new AsyncLocalStorage<Contention>();
export const RUNNER_PERSISTENCE_MAX_RETRIES = 3;
export const RUNNER_PERSISTENCE_RETRY_WINDOW_MS = 1_000;

/** Retry only the failed SQLite operation, never a frame's already-published side effects.
 * SQLite's existing 250ms busy handler paces attempts. A frame/run shares one budget even
 * across cooperative yields. No extra sleeps or larger connection timeout are introduced. */
export function withRunnerPersistenceRetry<T>(work: () => Promise<T>, report: Contention["report"]): Promise<T> {
  const state: Contention = { active: true, retries: 0, waitMs: 0, report };
  return context.run(state, async () => {
    try { return await work(); }
    finally { state.active = false; }
  });
}

function retry<T>(work: () => T): T {
  const state = context.getStore();
  if (!state?.active) return work();
  let retried = false;
  for (;;) {
    const started = performance.now();
    try {
      const result = work();
      if (retried) state.waitMs += performance.now() - started;
      return result;
    }
    catch (error) {
      if (!isSqliteBusy(error)) throw error;
      state.waitMs += performance.now() - started;
      const exhausted = state.retries >= RUNNER_PERSISTENCE_MAX_RETRIES ||
        state.waitMs >= RUNNER_PERSISTENCE_RETRY_WINDOW_MS;
      state.report(state.retries, exhausted);
      if (exhausted) throw error;
      state.retries++;
      retried = true;
    }
  }
}

/** Native SQLite methods require their original receiver. Only single prepared operations and
 * transaction boundaries are replayable; arbitrary multi-statement exec scripts are not. */
export function runnerRetryConnection(database: DatabaseSync): DatabaseSync {
  const nativePrepare = database.prepare;
  const nativeExec = database.exec;
  const rawPrepare = typeof nativePrepare === "function" ? nativePrepare.bind(database) : undefined;
  const rawExec = typeof nativeExec === "function" ? nativeExec.bind(database) : undefined;
  const prepare = rawPrepare ? (sql: string) => {
    const statement = rawPrepare(sql);
    const wrapMethod = (name: "run" | "get" | "all") => {
      const fn = statement[name] as (...args: unknown[]) => unknown;
      return (...args: unknown[]) => {
        if (!context.getStore()?.active) return Reflect.apply(fn, statement, args);
        return retry(() => Reflect.apply(fn, statement, args));
      };
    };
    const wrappedRun = wrapMethod("run");
    const wrappedGet = wrapMethod("get");
    const wrappedAll = wrapMethod("all");
    return new Proxy(statement, {
      get(stmt, member) {
        if (member === "run") return wrappedRun;
        if (member === "get") return wrappedGet;
        if (member === "all") return wrappedAll;
        const value = Reflect.get(stmt, member, stmt);
        return typeof value === "function" ? value.bind(stmt) : value;
      },
    });
  } : undefined;
  const exec = rawExec ? (sql: string) => {
    // A deferred read transaction cannot wait out a write-lock upgrade: SQLite skips its
    // busy handler (and a committed competing writer can invalidate the read snapshot).
    // Runner frames intend to persist state. Acquire write intent before any reads, so
    // contention happens at a replayable boundary, before transaction side effects.
    if (context.getStore()?.active && /^\s*BEGIN(?: DEFERRED)?(?: TRANSACTION)?\s*;?\s*$/i.test(sql)) {
      return retry(() => rawExec("BEGIN IMMEDIATE"));
    }
    const savepoint = context.getStore()?.active && /^\s*SAVEPOINT\s+([a-z_][a-z0-9_]*)\s*;?\s*$/i.exec(sql);
    if (savepoint) {
      rawExec(sql);
      try {
        // A root SAVEPOINT also starts deferred. Acquire main-database write intent
        // before its caller can read, without changing RELEASE/ROLLBACK semantics or
        // introducing a hidden enclosing transaction. Zero matched rows means no row
        // changes or trigger execution. Nested savepoints retain the existing write lock.
        retry(() => database.prepare("UPDATE runners SET runner_id=runner_id WHERE 0").run());
      } catch (error) {
        // Callers open their savepoint before entering their own try/catch. If admission
        // fails here, restore the caller's transaction state ourselves.
        rawExec(`ROLLBACK TO ${savepoint[1]}; RELEASE ${savepoint[1]}`);
        throw error;
      }
      return;
    }
    if (/^\s*(?:BEGIN(?: IMMEDIATE)?|COMMIT)\s*;?\s*$/i.test(sql)) {
      return retry(() => rawExec(sql));
    }
    return rawExec(sql);
  } : undefined;
  return new Proxy(database, {
    get(target, key) {
      if (key === "prepare" && prepare && target.prepare === nativePrepare) return prepare;
      if (key === "exec" && exec && target.exec === nativeExec) return exec;
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
