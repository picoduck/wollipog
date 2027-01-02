/** Session starts that have not materialized their durable root yet, so machine maintenance can wait
 * for them. */
export class SessionStartFence {
  private readonly pending = new Map<string, Promise<boolean>>();

  get busy(): boolean { return this.pending.size > 0; }

  track(sessionId: string, start: Promise<boolean>): void {
    this.pending.set(sessionId, start);
    // A replacement start for the same session is not settled by the one it replaced.
    const settled = () => {
      if (this.pending.get(sessionId) === start) this.pending.delete(sessionId);
    };
    void start.then(settled, settled);
  }

  cancel(sessionId: string): void { this.pending.delete(sessionId); }
}
