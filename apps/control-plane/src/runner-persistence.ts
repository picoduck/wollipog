import { AsyncLocalStorage } from "node:async_hooks";
import type { DatabaseSync } from "node:sqlite";

export function isSqliteBusy(error: unknown): boolean {
  return typeof error === "object" && error !== null &&
    (error as { errcode?: number }).errcode === 5;
}

type Contention = { active: boolean; retrying: boolean; retries: number; waitMs: number; report: (retries: number, exhausted: boolean) => void };
const context = new AsyncLocalStorage<Contention>();
export const RUNNER_PERSISTENCE_MAX_RETRIES = 3;
export const RUNNER_PERSISTENCE_RETRY_WINDOW_MS = 1_000;

/** Retry only the failed SQLite operation, never a frame's already-published side effects.
 * SQLite's existing 250ms busy handler paces attempts. A frame/run shares one budget even
 * across cooperative yields. No extra sleeps or larger connection timeout are introduced. */
export function withRunnerPersistenceRetry<T>(work: () => Promise<T>, report: Contention["report"]): Promise<T> {
  const state: Contention = { active: true, retrying: false, retries: 0, waitMs: 0, report };
  return context.run(state, async () => {
    try { return await work(); }
    finally { state.active = false; }
  });
}

function retry<T>(work: () => T): T {
  const state = context.getStore();
  if (!state?.active || state.retrying) return work();
  state.retrying = true;
  try {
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
  } finally {
    state.retrying = false;
  }
}

const WRITE_STMT_SQL = /^\s*(?:INSERT|UPDATE|DELETE|REPLACE|WITH\b[\s\S]*?\b(?:INSERT|UPDATE|DELETE|REPLACE))\b/i;
const EXEC_WRITE_SQL = /\b(?:INSERT|UPDATE|DELETE|REPLACE|CREATE|DROP|ALTER|VACUUM|PRAGMA\s+incremental_vacuum)\b/i;
const EXEC_ROLLBACK_SQL = /^\s*ROLLBACK\b/i;

/** Native SQLite methods require their original receiver. Only single prepared operations and
 * transaction boundaries are replayable; arbitrary multi-statement exec scripts are not.
 * When `onCommit` is provided, it is invoked once each time a real write commits on this
 * connection (autocommit or committed transaction), never on empty transactions or rollbacks. */
export function runnerRetryConnection(database: DatabaseSync, onCommit?: () => void): DatabaseSync {
  let pendingWrite = false;
  const recordWrite = () => {
    if (!onCommit) return;
    if (database.isTransaction) pendingWrite = true;
    else {
      pendingWrite = false;
      onCommit();
    }
  };
  const finishExec = (sql: string) => {
    if (!onCommit) return;
    if (EXEC_ROLLBACK_SQL.test(sql)) {
      if (!database.isTransaction) pendingWrite = false;
      return;
    }
    if (EXEC_WRITE_SQL.test(sql)) {
      recordWrite();
      return;
    }
    if (!database.isTransaction && pendingWrite) {
      pendingWrite = false;
      onCommit();
    }
  };
  const wrapStatement = (statement: ReturnType<DatabaseSync["prepare"]>, sql: string) => {
    const nativeRun = statement.run;
    const nativeGet = statement.get;
    const nativeAll = statement.all;
    const isWriteSql = Boolean(onCommit && WRITE_STMT_SQL.test(sql));
    const wrapMethod = (fn: (...args: unknown[]) => unknown, kind: "run" | "get" | "all") => (...args: unknown[]) => {
      const result = context.getStore()?.active
        ? retry(() => Reflect.apply(fn, statement, args))
        : Reflect.apply(fn, statement, args);
      if (onCommit) {
        if (kind === "run") {
          if (result && typeof result === "object" && Number((result as { changes?: number | bigint }).changes ?? 0) > 0) {
            recordWrite();
          }
        } else if (isWriteSql) {
          if (kind === "get" ? result !== undefined : Array.isArray(result) && result.length > 0) {
            recordWrite();
          }
        }
      }
      return result;
    };
    const wrappedRun = typeof nativeRun === "function" ? wrapMethod(nativeRun as (...args: unknown[]) => unknown, "run") : undefined;
    const wrappedGet = typeof nativeGet === "function" ? wrapMethod(nativeGet as (...args: unknown[]) => unknown, "get") : undefined;
    const wrappedAll = typeof nativeAll === "function" ? wrapMethod(nativeAll as (...args: unknown[]) => unknown, "all") : undefined;
    return new Proxy(statement, {
      get(stmt, member) {
        if (member === "run" && wrappedRun && stmt.run === nativeRun) return wrappedRun;
        if (member === "get" && wrappedGet && stmt.get === nativeGet) return wrappedGet;
        if (member === "all" && wrappedAll && stmt.all === nativeAll) return wrappedAll;
        const value = Reflect.get(stmt, member, stmt);
        if (typeof value !== "function") return value;
        if (member === "run" || member === "get" || member === "all") {
          return wrapMethod(value as (...args: unknown[]) => unknown, member);
        }
        return value.bind(stmt);
      },
    });
  };
  const makePrepare = (fn: DatabaseSync["prepare"]) => {
    const bound = fn.bind(database);
    return (sql: string) => wrapStatement(bound(sql), sql);
  };
  const makeExec = (fn: DatabaseSync["exec"]) => {
    const bound = fn.bind(database);
    return (sql: string) => {
      // A deferred read transaction cannot wait out a write-lock upgrade: SQLite skips its
      // busy handler (and a committed competing writer can invalidate the read snapshot).
      // Runner frames intend to persist state. Acquire write intent before any reads, so
      // contention happens at a replayable boundary, before transaction side effects.
      if (context.getStore()?.active && /^\s*BEGIN(?: DEFERRED)?(?: TRANSACTION)?\s*;?\s*$/i.test(sql)) {
        return retry(() => bound("BEGIN IMMEDIATE"));
      }
      const savepoint = context.getStore()?.active && /^\s*SAVEPOINT\s+([a-z_][a-z0-9_]*)\s*;?\s*$/i.exec(sql);
      if (savepoint) {
        bound(sql);
        try {
          // A root SAVEPOINT also starts deferred. Acquire main-database write intent
          // before its caller can read, without changing RELEASE/ROLLBACK semantics or
          // introducing a hidden enclosing transaction. Zero matched rows means no row
          // changes or trigger execution. Nested savepoints retain the existing write lock.
          retry(() => database.prepare("UPDATE runners SET runner_id=runner_id WHERE 0").run());
        } catch (error) {
          // Callers open their savepoint before entering their own try/catch. If admission
          // fails here, restore the caller's transaction state ourselves.
          bound(`ROLLBACK TO ${savepoint[1]}; RELEASE ${savepoint[1]}`);
          throw error;
        }
        return;
      }
      const result = /^\s*(?:BEGIN(?: IMMEDIATE)?|COMMIT)\s*;?\s*$/i.test(sql)
        ? retry(() => bound(sql))
        : bound(sql);
      finishExec(sql);
      return result;
    };
  };
  const nativePrepare = database.prepare;
  const nativeExec = database.exec;
  const prepare = typeof nativePrepare === "function" ? makePrepare(nativePrepare) : undefined;
  const exec = typeof nativeExec === "function" ? makeExec(nativeExec) : undefined;
  return new Proxy(database, {
    get(target, key) {
      if (key === "prepare") {
        if (prepare && target.prepare === nativePrepare) return prepare;
        if (typeof target.prepare === "function") return makePrepare(target.prepare);
      }
      if (key === "exec") {
        if (exec && target.exec === nativeExec) return exec;
        if (typeof target.exec === "function") return makeExec(target.exec);
      }
      const value = Reflect.get(target, key, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
