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

export interface LaunchRegistrationWait<Connection, Prepared> {
  /** The connection that is open and registered right now, or null while none is. */
  registeredConnection(): Connection | null;
  /** Protocol-dependent preparation, run only while a registered connection exists. */
  prepare(): Promise<Prepared>;
  /** Throws once the launch is cancelled or superseded. */
  assertCurrent(): void;
  /** Called once, the first time the launch has to wait. */
  onWaiting(): void;
  /** Ends early, without throwing, when the launch is cancelled. */
  signal?: AbortSignal;
  timeoutMs?: number;
  pollMs?: number;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

const abortableSleep = (ms: number, signal?: AbortSignal) =>
  delay(ms, undefined, signal ? { signal } : undefined).catch(() => undefined);

/**
 * Run `prepare` against one registered connection. When that connection is replaced while
 * `prepare` runs, its result describes a peer that is gone, so prepare again against the
 * replacement once it registers. The caller must read the peer's protocol synchronously after
 * this resolves: a socket replacement arrives as an I/O event, never between microtasks.
 */
export async function prepareOnRegisteredConnection<Connection, Prepared>(
  wait: LaunchRegistrationWait<Connection, Prepared>,
): Promise<Prepared> {
  const now = wait.now ?? (() => performance.now());
  const sleep = wait.sleep ?? abortableSleep;
  const deadline = now() + (wait.timeoutMs ?? LAUNCH_REGISTRATION_WAIT_MS);
  let announced = false;
  for (;;) {
    const connection = wait.registeredConnection();
    if (connection !== null) {
      const prepared = await wait.prepare();
      wait.assertCurrent();
      if (wait.registeredConnection() === connection) return prepared;
    }
    if (now() >= deadline) throw new Error(LAUNCH_REGISTRATION_TIMEOUT_MESSAGE);
    if (!announced) {
      announced = true;
      wait.onWaiting();
    }
    await sleep(wait.pollMs ?? LAUNCH_REGISTRATION_POLL_MS, wait.signal);
    wait.assertCurrent();
  }
}
