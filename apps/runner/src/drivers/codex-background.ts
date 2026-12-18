import type { JsonRpcPeer } from "../jsonrpc.js";

/** A turn, status change or collaboration schedules a read. Only the current
 * peer's answer proves liveness. No command, id or process details leave here. */
export class CodexBackgroundActivity {
  private timer?: NodeJS.Timeout;
  private reading = false;
  private dirty = false;
  private closed = false;
  private running = false;
  private readonly children = new Set<string>();
  private candidates = new Set<string>();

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
    if (threadId !== this.root || !this.foreground()) this.candidates.add(threadId);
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
      } else if (this.running || (!this.foreground() && this.candidates.size > 0)) {
        this.timer = setTimeout(() => this.refresh(), 5_000);
        this.timer.unref();
      }
    });
  }

  private async sample(): Promise<void> {
    const deadline = Date.now() + 3_000;
    const hasTerminal = async (threadId: string) => {
      const result = await this.peer.requestWithDeadline<{ data?: { processId?: unknown }[] }>(
        "thread/backgroundTerminals/list", { threadId, limit: 1 }, deadline,
      ).catch(() => undefined);
      const id = Array.isArray(result?.data) && result.data[0]?.processId;
      return typeof id === "string" && id.trim() !== "";
    };
    const threads = [...this.candidates];
    // Bound concurrent work and the total time spent on one observation, including on
    // older providers. thread/read excludes the transcript and does not subscribe.
    const active = new Set<string>();
    const check = async () => {
      while (threads.length && !this.closed && !this.dirty && Date.now() < deadline) {
        const threadId = threads.pop()!;
        const result = await this.peer.requestWithDeadline<{ thread?: { id?: string; status?: { type?: string } } }>(
          "thread/read", { threadId, includeTurns: false }, deadline,
        ).catch(() => undefined);
        if (result?.thread?.id === threadId && result.thread.status?.type === "active") {
          active.add(threadId);
        } else if (threadId !== this.root && !this.closed && !this.dirty && Date.now() < deadline &&
                   await hasTerminal(threadId)) {
          // A child can finish its turn while a terminal it launched keeps running.
          active.add(threadId);
        }
      }
    };
    const [terminal] = await Promise.all([hasTerminal(this.root), check(), check()]);
    if (this.closed || this.dirty) return;
    // During a prompt, hints accumulate for settlement. A read already in flight
    // cannot consume them, and the busy root is not itself background work.
    if (this.foreground()) active.delete(this.root);
    // pop() takes the last id first. Give children the deadline prevented us
    // from sampling priority next time, without reporting them as active.
    else this.candidates = new Set([...active, ...threads]);
    this.publish(terminal || active.size > 0);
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
  }
}
