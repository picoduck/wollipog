/** Bounded tombstones for shell_close frames that arrive before their shell_open has spawned. */
export class PendingShellOpenCancellations {
  private readonly cancelled = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(
    private readonly retentionMs = 60_000,
    private readonly maxEntries = 10_000,
  ) {}

  cancel(shellId: string): void {
    this.consume(shellId);
    const timer = setTimeout(() => this.cancelled.delete(shellId), this.retentionMs);
    timer.unref?.();
    this.cancelled.set(shellId, timer);
    if (this.cancelled.size > this.maxEntries) this.consume(this.cancelled.keys().next().value!);
  }

  has(shellId: string): boolean {
    return this.cancelled.has(shellId);
  }

  consume(shellId: string): boolean {
    const timer = this.cancelled.get(shellId);
    if (!timer) return false;
    clearTimeout(timer);
    this.cancelled.delete(shellId);
    return true;
  }
}
