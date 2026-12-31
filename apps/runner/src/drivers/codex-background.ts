import type { JsonRpcPeer, RpcError } from "../jsonrpc.js";

/** A turn, status change or collaboration schedules a read. Only the current
 * peer's answer proves liveness. No command, id or process details leave here. */
export class CodexBackgroundActivity {
  private timer?: NodeJS.Timeout;
  private reading = false;
  private dirty = false;
  private closed = false;
  private running = false;
  private readonly waiting = new Set<(running: boolean) => void>();
  private readonly children = new Set<string>();
  private readonly candidates = new Map<string, "thread" | "terminal">();
  /** A reading has finished, and the threads it could not tell about. Later readings include them; they start none. */
  private seen = false;
  private readonly unsure = new Set<string>();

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
    this.timer = undefined;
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
      if (this.running || this.idle()) for (const answer of this.waiting) answer(this.running);
      if (this.running || (!this.foreground() && this.candidates.size > 0)) {
        this.timer = setTimeout(() => this.refresh(), 5_000);
        this.timer.unref();
      }
    });
  }

  /** Whether background work is running, once a reading tells. One that ran out of time or failed for some
   * thread doesn't, so this may wait for a later one: at most one is started here. Never idle once closed, or
   * once `signal` aborts, which ends this wait alone. */
  settled(signal?: AbortSignal): Promise<boolean> {
    if (this.closed || signal?.aborted) return Promise.resolve(true);
    if (!this.reading && (this.running || this.idle())) return Promise.resolve(this.running);
    if (!this.reading && !this.timer && !this.foreground()) this.refresh();
    return new Promise((resolve) => {
      const answer = (running: boolean) => {
        this.waiting.delete(answer);
        signal?.removeEventListener("abort", withdraw);
        resolve(running);
      };
      const withdraw = () => answer(true);
      this.waiting.add(answer);
      signal?.addEventListener("abort", withdraw, { once: true });
    });
  }

  /** Every thread is known to do nothing, not merely that no work was found. */
  private idle(): boolean {
    return !this.running && !this.foreground() && this.seen && !this.candidates.size && !this.unsure.size;
  }

  private async sample(): Promise<void> {
    const deadline = Date.now() + 3_000;
    const hasTerminal = async (threadId: string): Promise<boolean | "timeout" | "failed"> => {
      if (Date.now() >= deadline) return "timeout";
      try {
        const result = await this.peer.requestWithDeadline<{ data?: { processId?: unknown }[] }>(
          "thread/backgroundTerminals/list", { threadId, limit: 1 }, deadline,
        );
        if (!Array.isArray(result?.data)) return "failed";
        if (!result.data.length) return false;
        const id = result.data[0]?.processId;
        return typeof id === "string" && id.trim() !== "" ? true : "failed";
      } catch (error) {
        return (error as RpcError)?.requestTimeout === true ? "timeout" : "failed";
      }
    };
    const threads: Array<[string, "thread" | "terminal"]> = [...this.candidates];
    for (const id of this.unsure) if (!this.candidates.has(id)) threads.unshift([id, "thread"]);
    /** Whether the steps taken for a thread told what it does. One still to be taken keeps it in `candidates`. */
    const told = new Map<string, boolean>();
    const toldBefore = (threadId: string) => told.get(threadId) ?? !this.unsure.has(threadId);
    const rootRetried = this.candidates.get(this.root) === "terminal";
    // Bound concurrent work and the total time spent on one observation, including on
    // older providers. thread/read excludes the transcript and does not subscribe.
    const active = new Set<string>();
    const deferred: string[] = [];
    const check = async () => {
      while (threads.length && !this.closed && !this.dirty && Date.now() < deadline) {
        const [threadId, stage] = threads.pop()!;
        let loaded = true;
        if (stage === "thread") {
          const result = await this.peer.requestWithDeadline<{ thread?: { id?: string; status?: { type?: string } } }>(
            "thread/read", { threadId, includeTurns: false }, deadline,
          ).catch(() => undefined);
          const status = result?.thread?.id === threadId ? result.thread.status?.type : undefined;
          if (status === "active") {
            active.add(threadId);
            told.set(threadId, true);
            continue;
          }
          // A thread that is not loaded runs nothing, and Codex then refuses to list its terminals.
          loaded = status !== "notLoaded";
          told.set(threadId, status === "idle" || status === "systemError" || !loaded);
        }
        // A child can finish its turn while a terminal it launched keeps running.
        if (threadId === this.root || this.closed || this.dirty) continue;
        const terminal = await hasTerminal(threadId);
        if (terminal === true) active.add(threadId);
        else if (terminal === "timeout" && stage === "thread" && loaded && this.candidates.has(threadId)) deferred.push(threadId);
        else if (terminal !== false && loaded) told.set(threadId, false);
        told.set(threadId, terminal === true || toldBefore(threadId));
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
      const asked = new Set(this.candidates.keys());
      this.candidates.clear();
      for (const id of active) this.candidates.set(id, "thread");
      for (const [id, stage] of threads) if (asked.has(id)) this.candidates.set(id, stage);
      for (const id of deferred) this.candidates.set(id, "terminal");
      if (terminal === "timeout" && !rootRetried && !this.candidates.has(this.root)) this.candidates.set(this.root, "terminal");
      else if (typeof terminal === "string") told.set(this.root, false);
      told.set(this.root, toldBefore(this.root));
      for (const [id, known] of told) if (known) this.unsure.delete(id); else this.unsure.add(id);
      this.seen = true;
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
    for (const answer of this.waiting) answer(true);
  }
}
