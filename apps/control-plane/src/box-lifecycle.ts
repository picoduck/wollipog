import { TERMINAL_STATUSES, type SessionStatus, type SessionView } from "@wollipog/protocol";
import type { HumanPrincipal } from "./identity.js";

const TERMINAL_SESSION_STATUSES = new Set<SessionStatus>(TERMINAL_STATUSES);

/** A parked idle session need not block a harness update. The runner owns
 * the final process check. Queued or hidden work may not have reached it yet. */
export function hasHarnessWork(sessions: readonly Pick<SessionView, "runnerId" | "status" | "pendingApproval">[], runnerId: string) {
  return sessions.some(session => session.runnerId === runnerId && (session.pendingApproval ||
    (session.status !== "idle" && !TERMINAL_SESSION_STATUSES.has(session.status))));
}

export interface BoxLifecycleSession {
  id: string;
  title: string;
  status: SessionStatus;
}

export function parseBoxLifecycleForce(body: unknown): { ok: true; force: boolean } | { ok: false; error: string } {
  if (body === null || body === undefined) return { ok: true, force: false };
  if (typeof body !== "object" || Array.isArray(body)) return { ok: false, error: "request body must be an object" };
  const value = body as { force?: unknown };
  if (value.force !== undefined && typeof value.force !== "boolean") {
    return { ok: false, error: "force must be a boolean" };
  }
  return { ok: true, force: value.force === true };
}

export function parseLegacyDataAdoption(body: unknown):
  | { ok: true; force: boolean }
  | { ok: false; error: string } {
  if (typeof body !== "object" || body === null || Array.isArray(body)) {
    return { ok: false, error: "request body must be an object" };
  }
  const value = body as { force?: unknown; acknowledgeAllLegacyRunnersStopped?: unknown };
  if (value.acknowledgeAllLegacyRunnersStopped !== true) {
    return {
      ok: false,
      error: "acknowledgeAllLegacyRunnersStopped must be true after all legacy runners on the SSH account are stopped",
    };
  }
  if (value.force !== undefined && typeof value.force !== "boolean") {
    return { ok: false, error: "force must be a boolean" };
  }
  return { ok: true, force: value.force === true };
}

export function canAuthorizeLegacyDataAdoption(
  principal: Pick<HumanPrincipal, "role"> | null,
): principal is Pick<HumanPrincipal, "role"> & { role: "owner" | "admin" } {
  return principal?.role === "owner" || principal?.role === "admin";
}

export function boxLifecycleConflict(
  sessions: readonly BoxLifecycleSession[],
  action: "reconnect" | "update" | "adopt" | "restart",
  visibleSessions: readonly BoxLifecycleSession[] = sessions,
) {
  const noun = sessions.length === 1 ? "session" : "sessions";
  return {
    error: `box has ${sessions.length} active ${noun}; ${action} would interrupt runner-owned work. Let it settle or retry with force=true`,
    code: "BOX_HAS_ACTIVE_SESSIONS",
    activeSessions: visibleSessions.slice(0, 20),
    activeSessionCount: sessions.length,
  } as const;
}

export function decideBoxLifecycle(
  sessions: readonly BoxLifecycleSession[],
  force: boolean,
  action: "reconnect" | "update" | "adopt" | "restart",
  visibleSessions: readonly BoxLifecycleSession[] = sessions,
): { ok: true } | { ok: false; conflict: ReturnType<typeof boxLifecycleConflict> } {
  return force || sessions.length === 0
    ? { ok: true }
    : { ok: false, conflict: boxLifecycleConflict(sessions, action, visibleSessions) };
}

/** Apply the lifecycle gate to every runner session while limiting response details to the
 * requesting principal's session scope. Hidden sessions still block and contribute to the count. */
export function decideScopedBoxLifecycle(
  sessions: readonly Pick<SessionView, "id" | "runnerId" | "title" | "status">[],
  runnerId: string,
  force: boolean,
  action: "reconnect" | "update" | "adopt" | "restart",
  canAccessSession: (sessionId: string) => boolean,
) {
  return decideScopedBoxLifecycleForRunners(sessions, [runnerId], force, action, canAccessSession);
}

export function decideScopedBoxLifecycleForRunners(
  sessions: readonly Pick<SessionView, "id" | "runnerId" | "title" | "status">[],
  runnerIds: readonly string[],
  force: boolean,
  action: "reconnect" | "update" | "adopt" | "restart",
  canAccessSession: (sessionId: string) => boolean,
) {
  const selected = new Set(runnerIds);
  const activeSessions = sessions
    .filter((session) => selected.has(session.runnerId) && !TERMINAL_SESSION_STATUSES.has(session.status))
    .map(({ id, title, status }) => ({ id, title, status }));
  const visibleSessions = activeSessions.filter((session) => canAccessSession(session.id));
  return decideBoxLifecycle(activeSessions, force, action, visibleSessions);
}
