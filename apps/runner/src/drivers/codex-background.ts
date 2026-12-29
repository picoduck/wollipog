import type { JsonRpcPeer, RpcError } from "../jsonrpc.js";

/** A turn, status change or collaboration schedules a read. Only the current
 * peer's answer proves liveness. No command, id or process details leave here. */
export class CodexBackgroundActivity {
  private timer?: NodeJS.Timeout;
  private reading = false;
  private dirty = false;
  private closed = false;
  private running = false;
  private readonly waiting: Array<(running: boolean) => void> = [];
  private readonly children = new Set<string>();
  private readonly candidates = new Map<string, "thread" | "terminal">();

  constructor(
    private readonly peer: Pick<JsonRpcPeer, "requestWithDeadline">,
    private readonly root: string,
    private readonly report: (running: boolean) => void,
    private readonly foreground: () => boolean,
  ) {}

  /** Only a completed, owned spawn/reattachment can authorize reads of a descendant.
   * Unknown or excess receivers stay untracked. */
  bind(sender: string, receiver: string): void {
    if (!this.owns(sender) || receiver === this.root ||
        (this.children.size >= 64 && !this.children.has(receiver))) return;
    this.children.add(receiver);
    this.hint(receiver);
  }

  private owns(id: string): boolean {
    return id === this.root || this.children.has(id);
  }

  hint(threadId: string): void {
    if (!this.owns(threadId) || this.closed) return;
    if (threadId !== this.root || !this.foreground()) this.candidates.set(threadId, "thread");
    if (!this.foreground()) this.refresh();
  }

  /** At prompt settlement check for terminals even when no child was observed.
   * Coalesce bursts and discard a sample overtaken by a new lifecycle event. */
  refresh(): void {
    if (this.closed) return;
    clearTimeout(this.timer);
    if (this.reading) {
      this.dirty = true;
      return;
    }
    this.reading = true;
    void this.sample().finally(() => {
      this.reading = false;
      if (this.closed) return;
      if (this.dirty) {
        this.dirty = false;
        this.refresh();
        return;
      }
      if (!this.unresolved()) for (const resolve of this.waiting.splice(0)) resolve(this.running);
      if (this.remains()) {
        this.timer = setTimeout(() => this.refresh(), 5_000);
        this.timer.unref();
      }
    });
  }

  /** Whether background work is running, once that is known: after the reading under way, and after the next
   * ones when it ran out of time for some thread: `report` says nothing when that thread turns out idle. */
  settled(): Promise<boolean> {
    if (this.closed) return Promise.resolve(false);
    if (!this.reading && !this.unresolved()) return Promise.resolve(this.running);
    return new Promise((resolve) => { this.waiting.push(resolve); });
  }

  /** No work was found, but some thread's reading is still to be finished. */
  private unresolved(): boolean {
    return !this.running && !this.foreground() && this.candidates.size > 0;
  }

  private remains(): boolean {
    return this.running || this.unresolved();
  }

  private async sample(): Promise<void> {
    const deadline = Date.now() + 3_000;
    const hasTerminal = async (threadId: string): Promise<boolean | "timeout"> => {
      if (Date.now() >= deadline) return "timeout";
      try {
        const result = await this.peer.requestWithDeadline<{ data?: { processId?: unknown }[] }>(
          "thread/backgroundTerminals/list", { threadId, limit: 1 }, deadline,
        );
        const id = Array.isArray(result?.data) && result.data[0]?.processId;
        return typeof id === "string" && id.trim() !== "";
      } catch (error) {
        return (error as RpcError)?.requestTimeout === true ? "timeout" : false;
      }
    };
    const threads = [...this.candidates];
    const rootRetried = this.candidates.get(this.root) === "terminal";
    // Bound concurrent work and the total time spent on one observation, including on
    // older providers. thread/read excludes the transcript and does not subscribe.
    const active = new Set<string>();
    const deferred: string[] = [];
    const check = async () => {
      while (threads.length && !this.closed && !this.dirty && Date.now() < deadline) {
        const [threadId, stage] = threads.pop()!;
        if (stage === "thread") {
          const result = await this.peer.requestWithDeadline<{ thread?: { id?: string; status?: { type?: string } } }>(
            "thread/read", { threadId, includeTurns: false }, deadline,
          ).catch(() => undefined);
          if (result?.thread?.id === threadId && result.thread.status?.type === "active") {
            active.add(threadId);
            continue;
          }
        }
        // A child can finish its turn while a terminal it launched keeps running.
        if (threadId === this.root || this.closed || this.dirty) continue;
        const terminal = await hasTerminal(threadId);
        if (terminal === true) active.add(threadId);
        else if (terminal === "timeout" && stage === "thread") deferred.push(threadId);
      }
    };
    const [terminal] = await Promise.all([hasTerminal(this.root), check(), check()]);
    if (this.closed || this.dirty) return;
    // During a prompt, hints accumulate for settlement. A read already in flight
    // cannot consume them, and the busy root is not itself background work.
    if (this.foreground()) active.delete(this.root);
    else {
      // pop() takes the last entry first. Resume an incomplete terminal check
      // once, ahead of other work, without repeating the slow thread read.
      this.candidates.clear();
      for (const id of active) this.candidates.set(id, "thread");
      for (const [id, stage] of threads) this.candidates.set(id, stage);
      for (const id of deferred) this.candidates.set(id, "terminal");
      if (terminal === "timeout" && !rootRetried && !this.candidates.has(this.root)) this.candidates.set(this.root, "terminal");
    }
    this.publish(terminal === true || active.size > 0);
  }

  private publish(value: boolean): void {
    if (this.running === value) return;
    this.running = value;
    this.report(value);
  }

  close(): void {
    this.closed = true;
    clearTimeout(this.timer);
    this.publish(false);
    for (const resolve of this.waiting.splice(0)) resolve(false);
  }
}
