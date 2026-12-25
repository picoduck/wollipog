import { randomUUID } from "node:crypto";
import { agentAvailableForImplicitLaunch, type AgentDefinition, type CodexAppServerFailure } from "@wollipog/protocol";
import { codexCheckFailed } from "./discovery/codex-app-server.js";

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
      const failure = revalidation?.failure ?? agent.codexAppServer?.failure ?? agent.claudeCode?.failure;
      const auth = agent.providerAccountReadiness?.defaultAuthStatus ?? agent.authStatus;
      const reason = failure?.code ?? (auth === "unauthenticated" ? "unauthenticated" : "launch_not_ready");
      // Codex also calls a host setting retryable that a person has to change first.
      const retryable = agent.driver === "codex-app-server" ? codexCheckFailed({ failure: failure as CodexAppServerFailure | undefined })
        : failure?.retryable === true;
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

  constructor(
    private readonly discover: (refreshModels: boolean, refreshUsage: boolean, onLost: () => void) => Promise<readonly AgentDefinition[]>,
    log: (line: string) => void,
    private readonly failed: (error: unknown) => void,
    /** A harness update runs its own pass; a retry in the middle would replace the snapshot it checks. */
    updating?: () => boolean,
  ) {
    this.recovery = new DiscoveryRecovery(() => void this.execute(false, false, true), log, updating);
  }

  /** Activation needs its own pass. A coalesced run returns before publication. */
  get idle(): boolean { return !this.running && !this.stopped; }

  run(refreshModels = false, refreshUsage = true): Promise<void> {
    return this.execute(refreshModels, refreshUsage, false);
  }

  private async execute(refreshModels: boolean, refreshUsage: boolean, recovery: boolean): Promise<void> {
    if (this.stopped) return;
    if (this.running) {
      this.pending = true;
      this.refreshModels ||= refreshModels;
      this.refreshUsage ||= refreshUsage;
      return;
    }
    this.running = true;
    this.recovery.begin(recovery);
    try {
      let lost = false;
      const agents = await this.discover(refreshModels, refreshUsage, () => { lost = true; });
      if (!this.stopped) this.recovery.complete(agents, lost);
    } catch (error) {
      this.failed(error);
    } finally {
      this.running = false;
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
  }
}
