import { setTimeout as delay } from "node:timers/promises";

/* An Orchestrator relaunch accepted just before the control-plane socket drops can reach Agent
 * Control provisioning while the replacement socket is still registering (#5076). The peer's
 * protocol is unknown until `registered` arrives, so a current control plane would look too old
 * for independent provider permissions and the launch would be refused. These bound the wait. */
export const LAUNCH_REGISTRATION_WAIT_MS = 120_000;
export const LAUNCH_REGISTRATION_POLL_MS = 100;
export const LAUNCH_REGISTRATION_WAIT_NOTICE = "Orchestrator launch is waiting for control-plane registration.";
export const LAUNCH_REGISTRATION_TIMEOUT_MESSAGE =
  "The runner is still reconnecting to Wollipog. Try relaunching when the runner is online.";

export interface LaunchRegistrationTiming {
  /** Throws once the launch is cancelled or superseded. */
  assertCurrent(): void;
  /** Runs once when the deadline passes, after the launch is confirmed current, before the
   * timeout error: release what an unknown peer must not keep (#5076). */
  onTimeout?: () => Promise<void> | void;
  /** Ends a poll sleep early, without throwing, when the launch is cancelled. */
  signal?: AbortSignal;
  /** Absolute, in `now()` units. One deadline can bound several waits of the same launch. */
  deadline?: number;
  pollMs?: number;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export interface LaunchRegistrationWait<Connection, Prepared> extends LaunchRegistrationTiming {
  /** The connection that is open and registered right now, or null while none is. */
  registeredConnection(): Connection | null;
  /** The protocol that connection negotiated, read synchronously once it is confirmed. */
  protocolVersion(): number | null;
  /** Protocol-dependent preparation, run only while a registered connection exists. */
  prepare(): Promise<Prepared>;
  /** Called once, the first time the launch has to wait. */
  onWaiting(): void;
}

export interface PreparedForProtocol<Prepared> {
  prepared: Prepared;
  /** The protocol the launch must be provisioned for. */
  protocolVersion: number | null;
}

const abortableSleep = (ms: number, signal?: AbortSignal) =>
  delay(ms, undefined, signal ? { signal } : undefined).catch(() => undefined);

/**
 * The relay cleanup for a launch that ran out of time. The same preparation also serves identity
 * checks for a session whose provider is still running, and that provider owns the relays it was
 * given: release them only when no provider of the session is live. A worktree rebind retires its
 * old provider before preparing the replacement, so its relays are released.
 */
export function releaseRelaysUnlessLive(
  sessionId: string,
  liveSessionIds: () => readonly string[],
  close: (sessionId: string) => Promise<void>,
): () => Promise<void> {
  return async () => {
    if (!liveSessionIds().includes(sessionId)) await close(sessionId);
  };
}

export function launchRegistrationDeadline(now: number = performance.now()): number {
  return now + LAUNCH_REGISTRATION_WAIT_MS;
}

async function expireOrSleep(timing: LaunchRegistrationTiming, deadline: number): Promise<void> {
  const now = timing.now ?? (() => performance.now());
  if (now() >= deadline) {
    timing.assertCurrent();
    await timing.onTimeout?.();
    throw new Error(LAUNCH_REGISTRATION_TIMEOUT_MESSAGE);
  }
  await (timing.sleep ?? abortableSleep)(timing.pollMs ?? LAUNCH_REGISTRATION_POLL_MS, timing.signal);
  timing.assertCurrent();
}

/** Wait until `ready` holds, within the launch's registration deadline. */
export async function waitForLaunchRegistration(
  ready: () => boolean,
  timing: LaunchRegistrationTiming,
): Promise<void> {
  const deadline = timing.deadline ?? launchRegistrationDeadline((timing.now ?? (() => performance.now()))());
  while (!ready()) await expireOrSleep(timing, deadline);
}

/**
 * A launch that does not wait keeps the protocol that was negotiated when its preparation began,
 * as provisioning always has: a socket that drops while `prepare` runs must not turn a current
 * peer into an unknown one. The credential it registers is buffered for the reconnect.
 */
export async function prepareWithNegotiatedProtocol<Prepared>(
  protocolVersion: () => number | null,
  prepare: () => Promise<Prepared>,
): Promise<PreparedForProtocol<Prepared>> {
  const negotiated = protocolVersion();
  return { prepared: await prepare(), protocolVersion: negotiated };
}

/**
 * Run `prepare` against one registered connection. When that connection is replaced while
 * `prepare` runs, its result describes a peer that is gone, so prepare again against the
 * replacement once it registers. The protocol is read in the same synchronous step that confirms
 * the connection, so it always belongs to the peer the preparation was made for.
 */
export async function prepareOnRegisteredConnection<Connection, Prepared>(
  wait: LaunchRegistrationWait<Connection, Prepared>,
): Promise<PreparedForProtocol<Prepared>> {
  const deadline = wait.deadline ?? launchRegistrationDeadline((wait.now ?? (() => performance.now()))());
  let announced = false;
  for (;;) {
    const connection = wait.registeredConnection();
    if (connection !== null) {
      const prepared = await wait.prepare();
      wait.assertCurrent();
      if (wait.registeredConnection() === connection) return { prepared, protocolVersion: wait.protocolVersion() };
    }
    if (!announced) {
      announced = true;
      wait.onWaiting();
    }
    await expireOrSleep(wait, deadline);
  }
}
