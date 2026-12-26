import { randomUUID } from "node:crypto";
import { agentAvailableForImplicitLaunch, type AgentDefinition } from "@wollipog/protocol";
import { codexCheckFailed } from "./discovery/codex-app-server.js";
import { ProviderHomeLeaseError, type LeaseWorkerError } from "./provider-home-lease-worker-protocol.js";
import { providerHomeInUse } from "./provider-readiness.js";

/** One retry after each delay. Then the ordinary five-minute pass goes on, with a new series. */
export const DISCOVERY_RECOVERY_DELAYS_MS = [2_000, 5_000, 15_000] as const;

/** Retry discovery after a Claude Code or Codex check that got no answer. It never launches a session. */
export class DiscoveryRecovery {
  private timer: ReturnType<typeof setTimeout> | undefined;
  private attempt = 0;
  private passId = "";
  private entryPoint = "inventory";
  private failed = new Map<string, string>();

  constructor(private readonly rediscover: () => void, private readonly log: (line: string) => void,
    private readonly paused: () => boolean = () => false) {}

  begin(recovery = false): void {
    this.dispose();
    if (!recovery) this.attempt = 0;
    this.passId = randomUUID();
    this.entryPoint = recovery ? "automatic_recovery" : "inventory";
  }

  /** `lost`: a lookup got no answer that no row shows, such as the first one for WSL distributions. */
  complete(agents: readonly AgentDefinition[], lost = false): void {
    let retry = lost;
    let kept = false;
    const failed = new Map<string, string>();
    for (const agent of agents) {
      if ((agent.driver !== "claude-code" && agent.driver !== "codex-app-server") ||
          agent.installation?.selection === "other" || agent.harnessSelectionBlocked) continue;
      const revalidation = agent.codexAppServer?.revalidation;
      if (!revalidation && agentAvailableForImplicitLaunch(agent)) {
        if (this.failed.has(agent.id)) this.record(agent, "recovered");
        continue;
      }
      kept ||= revalidation !== undefined;
      const codex = revalidation ?? agent.codexAppServer;
      const failure = codex?.failure ?? agent.claudeCode?.failure;
      const auth = agent.providerAccountReadiness?.defaultAuthStatus ?? agent.authStatus;
      const reason = failure?.code ?? (auth === "unauthenticated" ? "unauthenticated" : "launch_not_ready");
      // Codex also calls a host setting retryable that a person has to change first.
      const retryable = agent.driver === "codex-app-server" ? codexCheckFailed(codex) : failure?.retryable === true;
      failed.set(agent.id, reason);
      retry ||= retryable;
      // Keep each retry observable, but suppress unchanged definitive states between inventories.
      if (retryable || this.failed.get(agent.id) !== reason) {
        this.record(agent, reason, { retryable, ...(revalidation ? { kept: true } : {}),
          nextRetryInMs: retryable ? this.nextDelay(revalidation !== undefined) : null,
          retriesRemaining: Math.max(0, DISCOVERY_RECOVERY_DELAYS_MS.length - this.attempt) });
      }
    }
    this.failed = failed;
    const delay = this.nextDelay(kept);
    if (!retry || delay === null) return;
    this.attempt++;
    this.arm(delay);
  }

  /** A kept result always gets its next check, even if other agents used up this series: only passes
   * without an answer end it, and `CodexVerifications` counts those. */
  private nextDelay(kept: boolean): number | null {
    return DISCOVERY_RECOVERY_DELAYS_MS[this.attempt] ?? (kept ? DISCOVERY_RECOVERY_DELAYS_MS.at(-1)! : null);
  }

  private arm(delay: number): void {
    this.timer = setTimeout(() => {
      if (this.paused()) { this.arm(delay); return; }
      this.timer = undefined;
      this.rediscover();
    }, delay);
    this.timer.unref?.();
  }

  private record({ id: agentId, driver }: AgentDefinition, reason: string, extra: Record<string, unknown> = {}): void {
    this.log(JSON.stringify({ event: "provider_discovery_observation", passId: this.passId,
      entryPoint: this.entryPoint, observedAt: Date.now(), agentId, harness: driver, reason,
      recoveryAttempt: this.attempt, ...extra }));
  }

  dispose(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }
}

/** The waits before a refused HOME admission is asked again. A pass that such a check started and that
 * still ends refused moves on to the next wait, so a HOME that comes and goes costs one pass a minute. */
export const HOME_RECHECK_DELAYS_MS = [15_000, 30_000, 60_000] as const;

/** Ends the reason of a refusal that is asked again. The web app recognizes it (composer-action-errors.ts). */
export const HOME_RETURNS = "This agent becomes available again by itself once that work finishes.";

type HomeProbeOptions = { useLaunchHome?: boolean; repeated?: boolean };
type PrepareHomeProbe = (agent: AgentDefinition, env: Record<string, string>, options: HomeProbeOptions) =>
  Promise<{ settle(proofs: Promise<boolean>[]): Promise<void> }>;
interface HomeRefusal { agent: AgentDefinition; env: Record<string, string>; options: HomeProbeOptions; code: LeaseWorkerError }

/** The HOME admissions that discovery was refused. While other work holds a HOME, only its admission is
 * asked again, one at a time and through the same lease registry. Any answer but the same refusal starts
 * a discovery pass. The answer itself makes nothing available: the pass is admitted, or refused, anew. */
class HomeRefusals {
  private refused = new Map<string, HomeRefusal>();
  /** The refusals of the running pass. */
  private pass: Map<string, HomeRefusal> | undefined;
  /** Every HOME found in use since a pass last ended with none in use. */
  private readonly seen = new Set<string>();
  private wait = 0;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private checking = false;
  private checks = 0;
  private longestCheckMs = 0;

  constructor(private readonly prepare: PrepareHomeProbe, private readonly rediscover: () => void,
    private readonly log: (line: string) => void, private readonly paused: () => boolean) {}

  begin(): void {
    clearTimeout(this.timer);
    this.pass = new Map();
  }

  async admit<T>(agent: AgentDefinition, env: Record<string, string>, options: HomeProbeOptions, run: () => Promise<T>): Promise<T> {
    const pass = this.pass;
    try { return await run(); } catch (error) {
      if (!pass || !(error instanceof ProviderHomeLeaseError)) throw error;
      pass.set(JSON.stringify([agent.id, agent.command, agent.args, env, options]), { agent, env, options, code: error.code });
      if (!providerHomeInUse(error.code)) throw error;
      throw new ProviderHomeLeaseError(error.code, `${error.message} ${HOME_RETURNS}`);
    }
  }

  /** `published`: a failed pass changed no row, so the refusals that the rows show stay as they were. */
  end(published: boolean, startedByCheck: boolean): void {
    const refused = published ? this.pass! : new Map(this.refused);
    this.pass = undefined;
    for (const [key, refusal] of refused) {
      const before = this.refused.get(key)?.code;
      if (before !== refusal.code) this.record(before ? "changed" : "started", refusal);
    }
    for (const [key, refusal] of this.refused) if (!refused.has(key)) this.record("ended", refusal);
    this.refused = refused;
    const inUse = [...refused].filter(([, { code }]) => providerHomeInUse(code)).map(([key]) => key);
    if (!inUse.length) { this.seen.clear(); this.wait = 0; return; }
    if (inUse.some((key) => !this.seen.has(key))) this.wait = 0;
    else if (startedByCheck) this.wait = Math.min(this.wait + 1, HOME_RECHECK_DELAYS_MS.length - 1);
    for (const key of inUse) this.seen.add(key);
    this.arm();
  }

  stop(): void {
    clearTimeout(this.timer);
    this.refused = new Map();
  }

  private arm(): void {
    this.timer = setTimeout(() => {
      if (this.checking) this.arm();
      else void this.check();
    }, HOME_RECHECK_DELAYS_MS[this.wait]);
    this.timer.unref?.();
  }

  private async check(): Promise<void> {
    const { refused } = this;
    this.checking = true;
    try {
      for (const refusal of refused.values()) {
        if (!providerHomeInUse(refusal.code)) continue;
        if (this.paused()) break;
        const startedAt = performance.now();
        const same = await this.stillRefused(refusal);
        // A pass that began meanwhile asks for itself, and a stopped runner asks nothing more.
        if (this.pass || this.refused !== refused) return;
        if (!same) {
          if (this.paused()) break;
          this.rediscover();
          return;
        }
        this.checks++;
        this.longestCheckMs = Math.max(this.longestCheckMs, Math.round(performance.now() - startedAt));
      }
      this.arm();
    } finally { this.checking = false; }
  }

  private async stillRefused({ agent, env, options, code }: HomeRefusal): Promise<boolean> {
    try {
      await (await this.prepare(agent, env, { ...options, repeated: true })).settle([]);
      return false;
    } catch (error) { return error instanceof ProviderHomeLeaseError && error.code === code; }
  }

  /** A check that changes nothing logs nothing. The next line counts them and names the slowest. */
  private record(state: "started" | "changed" | "ended", { agent, code }: HomeRefusal): void {
    this.log(JSON.stringify({ event: "provider_home_refusal", state, agentId: agent.id, harness: agent.driver ?? "acp", code,
      refusedChecks: this.checks, longestCheckMs: this.longestCheckMs }));
    this.checks = this.longestCheckMs = 0;
  }
}

/** The production discovery lifecycle: serialize passes, coalesce refreshes, and stop retries
 * even if an in-flight inventory completes after shutdown. Every callback returns final,
 * published metadata; only then may recovery observe it. */
export class DiscoveryCoordinator {
  private running = false;
  private pending = false;
  private refreshModels = false;
  private refreshUsage = false;
  private stopped = false;
  private readonly recovery: DiscoveryRecovery;
  private readonly homes: HomeRefusals;

  constructor(
    private readonly discover: (refreshModels: boolean, refreshUsage: boolean, onLost: () => void) => Promise<readonly AgentDefinition[]>,
    log: (line: string) => void,
    private readonly failed: (error: unknown) => void,
    /** A harness update runs its own pass; a retry in the middle would replace the snapshot it checks. */
    updating: () => boolean = () => false,
    prepareHomeProbe: PrepareHomeProbe = () => Promise.reject(new Error("provider-HOME admission unavailable")),
  ) {
    this.recovery = new DiscoveryRecovery(() => void this.execute(false, false, "recovery"), log, updating);
    this.homes = new HomeRefusals(prepareHomeProbe, () => void this.execute(false, false, "home_check"), log, updating);
  }

  /** Runs one step of a pass that takes the lease of the HOME `agent` would use with `env` and `options`, and
   * remembers a refusal, so that the row comes back once other work no longer holds that HOME. */
  admit<T>(agent: AgentDefinition, env: Record<string, string>, options: { useLaunchHome?: boolean }, run: () => Promise<T>): Promise<T> {
    return this.homes.admit(agent, env, options, run);
  }

  /** Activation needs its own pass. A coalesced run returns before publication. */
  get idle(): boolean { return !this.running && !this.stopped; }

  run(refreshModels = false, refreshUsage = true): Promise<void> {
    return this.execute(refreshModels, refreshUsage, "request");
  }

  private async execute(refreshModels: boolean, refreshUsage: boolean, cause: "request" | "recovery" | "home_check"): Promise<void> {
    if (this.stopped) return;
    if (this.running) {
      this.pending = true;
      this.refreshModels ||= refreshModels;
      this.refreshUsage ||= refreshUsage;
      return;
    }
    this.running = true;
    this.recovery.begin(cause !== "request");
    this.homes.begin();
    let published = false;
    try {
      let lost = false;
      const agents = await this.discover(refreshModels, refreshUsage, () => { lost = true; });
      published = true;
      if (!this.stopped) this.recovery.complete(agents, lost);
    } catch (error) {
      this.failed(error);
    } finally {
      this.running = false;
      if (!this.stopped) this.homes.end(published, cause === "home_check");
      if (this.pending && !this.stopped) {
        this.pending = false;
        const models = this.refreshModels, usage = this.refreshUsage;
        this.refreshModels = false;
        this.refreshUsage = false;
        void this.run(models, usage);
      }
    }
  }

  stop(): void {
    this.stopped = true;
    this.pending = false;
    this.recovery.dispose();
    this.homes.stop();
  }
}
