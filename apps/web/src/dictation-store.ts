import { DictationChunker } from "./dictation-audio.js";
import { startDictationCapture, type DictationCapture, type StartDictationCapture } from "./dictation-capture.js";
import { DictationJob, type DictationClient } from "./dictation-job.js";

export const DICTATION_LIMIT_MS = 10 * 60 * 1000;
/** How long finished text waits for a draft that is still loading before it is offered instead. */
const WAIT_LIMIT_MS = 10_000;

/**
 * What a draft did with dictated text. `wait`: it is still loading and will call `targetReady`.
 * `gone`: it no longer takes this text, so the person decides where it goes.
 */
export type DictationInsert = "inserted" | "wait" | "gone";

export interface DictationTarget {
  insert(text: string): DictationInsert;
  /** A session's message, which Insert into Message may choose. */
  message?: boolean;
}

/**
 * Writes to a draft's stored copy when nothing on screen owns it; false when the draft is gone.
 * Calls `claim` right before writing, and writes only if it answers true. A draft back on screen
 * takes the text itself, and one that was replaced takes none. A claim ends the dictation, so its
 * words can no longer be discarded while they are being written.
 */
export type StoreDictation = (text: string, claim: () => boolean) => Promise<boolean>;

export type DictationPhase = "idle" | "starting" | "recording" | "processing";

export interface DictationState {
  readonly phase: DictationPhase;
  /** When the microphone opened, while recording. */
  readonly startedAt: number | null;
  /** The transcript so far, before cleanup. */
  readonly heard: string;
}

export type DictationNotice =
  /** Text whose draft is gone. */
  | { kind: "ready"; text: string }
  /** Nothing could be transcribed. `retry` rejects with the new reason if it fails again. */
  | { kind: "failed"; reason: string; retry: () => Promise<void> }
  | { kind: "warning" | "info"; message: string }
  | { kind: "microphone"; error: unknown };

const IDLE: DictationState = { phase: "idle", startedAt: null, heard: "" };

interface Recording {
  key: string;
  state: DictationState;
  job: DictationJob;
  chunker: DictationChunker;
  /** Calls off a microphone that is still opening. */
  opening: AbortController;
  capture: DictationCapture | null;
  limit: ReturnType<typeof setTimeout> | undefined;
  store: StoreDictation;
  /** Which of the key's drafts it was started in: text never goes into the one that replaced it. */
  generation: number;
  /** Finished text waiting for its draft to load. */
  held: { text: string; timer: ReturnType<typeof setTimeout> } | null;
}

/**
 * Every dictation in the page, outside any component: leaving a session, or the composer hiding,
 * ends the recording but never the speech already spoken. Each draft that can be dictated into has
 * a key; finished text goes to the draft it was started in, or to a notice, and never to another.
 */
export class DictationStore {
  private readonly recordings = new Set<Recording>();
  private readonly targets = new Map<string, DictationTarget>();
  /** How many times each key's draft has been replaced. */
  private readonly generations = new Map<string, number>();
  /** The last write to each key's stored copy: the next one starts from what it left. */
  private readonly writes = new Map<string, Promise<boolean>>();
  private readonly listeners = new Set<() => void>();
  private noticeListener: ((notice: DictationNotice) => void) | null = null;
  private readonly unseen: DictationNotice[] = [];

  constructor(private readonly startCapture: StartDictationCapture = startDictationCapture) {}

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  state(key: string): DictationState {
    return this.current(key)?.state ?? IDLE;
  }

  /** One listener shows the notices; any raised before it is there wait for it. */
  onNotice(listener: (notice: DictationNotice) => void): () => void {
    this.noticeListener = listener;
    for (const notice of this.unseen.splice(0)) listener(notice);
    return () => { if (this.noticeListener === listener) this.noticeListener = null; };
  }

  /**
   * Starts recording for a draft. Does nothing while that draft already has a dictation. With
   * `refusal`, the microphone stays closed until that says null; a sentence is shown instead.
   */
  start(key: string, client: DictationClient, store: StoreDictation, refusal?: Promise<string | null>): void {
    if (this.current(key)) return;
    // One microphone: starting here finishes a recording left running anywhere else.
    for (const other of this.recordings) if (other.state.phase !== "processing") this.finish(other);
    const recording: Recording = {
      key, store, state: { phase: "starting", startedAt: null, heard: "" }, capture: null, limit: undefined,
      generation: this.generation(key), held: null, opening: new AbortController(),
      job: new DictationJob(client, (heard) => this.update(recording, { heard })),
      chunker: new DictationChunker((chunk) => recording.job.add(chunk)),
    };
    this.recordings.add(recording);
    this.changed();
    void this.open(recording, refusal);
  }

  /**
   * Ends the recording, then adds its text when it is ready. `spoken`: the person held the mic long
   * enough to have said something, so a microphone that was not ready yet is worth a word.
   */
  stop(key: string, { spoken = false }: { spoken?: boolean } = {}): void {
    const recording = this.current(key);
    if (!recording) return;
    if (spoken && recording.state.phase === "starting") {
      this.notify({ kind: "info", message: "The microphone wasn't ready yet, so nothing was recorded. Speak once it says Listening…" });
    }
    this.finish(recording);
  }

  /** Ends the dictation and drops its words. */
  discard(key: string): void {
    const recording = this.current(key);
    if (!recording) return;
    recording.job.discard();
    recording.opening.abort();
    void recording.capture?.stop();
    this.remove(recording);
  }

  /** Offers a draft on screen for dictated text. */
  registerTarget(key: string, target: DictationTarget): () => void {
    this.targets.set(key, target);
    this.targetReady(key);
    return () => {
      if (this.targets.get(key) !== target) return;
      this.targets.delete(key);
      // Text that waited for this draft to load goes to its stored copy instead.
      this.targetReady(key);
    };
  }

  /** The draft may have finished loading: gives it the text that waited. */
  targetReady(key: string): void {
    for (const recording of [...this.recordings]) {
      if (recording.key === key && recording.held) void this.deliver(recording, recording.held.text);
    }
  }

  /** The draft was replaced by another: dictation started in it ends, and its text is offered instead. */
  retireTarget(key: string): void {
    this.stop(key);
    this.generations.set(key, this.generation(key) + 1);
    this.targetReady(key);
    this.changed();
  }

  /** Puts text into the message on screen, for the person who asked for it. */
  insertIntoMessage(text: string): boolean {
    return [...this.targets.values()].reverse().some((target) => target.message === true && target.insert(text) === "inserted");
  }

  private generation(key: string): number {
    return this.generations.get(key) ?? 0;
  }

  private current(key: string): Recording | undefined {
    const generation = this.generation(key);
    for (const recording of this.recordings) if (recording.key === key && recording.generation === generation) return recording;
    return undefined;
  }

  private async open(recording: Recording, refusal?: Promise<string | null>): Promise<void> {
    if (refusal) {
      const reason = await refusal;
      if (!this.recordings.has(recording)) return;
      if (reason !== null) {
        this.remove(recording);
        this.notify({ kind: "warning", message: reason });
        return;
      }
    }
    let capture: DictationCapture;
    try {
      capture = await this.startCapture(
        (samples) => { if (this.recordings.has(recording)) recording.chunker.push(samples); },
        () => this.finish(recording),
        recording.opening.signal,
      );
    } catch (error) {
      if (!this.recordings.has(recording)) return;
      this.remove(recording);
      this.notify({ kind: "microphone", error });
      return;
    }
    // Stopped or discarded while the browser was still asking for the microphone.
    if (recording.state.phase !== "starting" || !this.recordings.has(recording)) {
      await capture.stop();
      return;
    }
    recording.capture = capture;
    recording.limit = setTimeout(() => {
      this.finish(recording);
      this.notify({ kind: "info", message: "Dictation stopped at its 10-minute limit. Your words will be added to your draft." });
    }, DICTATION_LIMIT_MS);
    this.update(recording, { phase: "recording", startedAt: Date.now() });
  }

  private finish(recording: Recording): void {
    if (!this.recordings.has(recording)) return;
    if (recording.state.phase === "starting") {
      // Nothing was recorded, and `open` closes the microphone if it is granted after all.
      recording.opening.abort();
      this.remove(recording);
      return;
    }
    if (recording.state.phase !== "recording") return;
    clearTimeout(recording.limit);
    this.update(recording, { phase: "processing", startedAt: null });
    void (async () => {
      await recording.capture?.stop().catch(() => undefined);
      recording.chunker.finish();
      const reason = await this.process(recording);
      if (reason === null) return;
      this.notify({ kind: "failed", reason, retry: () => this.retry(recording) });
    })();
  }

  private async retry(recording: Recording): Promise<void> {
    if (!this.current(recording.key)) {
      this.recordings.add(recording);
      this.changed();
    }
    const reason = await this.process(recording);
    if (reason !== null) throw new Error(reason);
  }

  /** Turns the recording into text and delivers it; returns why when nothing could be transcribed. */
  private async process(recording: Recording): Promise<string | null> {
    const outcome = await recording.job.finish();
    if (recording.job.discarded) return null;
    if (outcome.kind === "failed") {
      this.remove(recording);
      return outcome.reason;
    }
    if (outcome.kind === "empty") {
      this.remove(recording);
      this.notify({ kind: "info", message: "No speech was heard, so nothing was added." });
      return null;
    }
    if (outcome.notice) this.notify({ kind: "warning", message: outcome.notice });
    await this.deliver(recording, outcome.text);
    return null;
  }

  private async deliver(recording: Recording, text: string): Promise<void> {
    let result: DictationInsert = "gone";
    if (recording.generation === this.generation(recording.key)) {
      const target = this.targets.get(recording.key);
      if (target) {
        result = target.insert(text);
      } else {
        this.release(recording);
        const { key } = recording;
        const open = () => !this.targets.has(key) && recording.generation === this.generation(key) && !recording.job.discarded;
        let claimed = false;
        const claim = () => {
          if (!open()) return false;
          claimed = true;
          this.remove(recording);
          return true;
        };
        const write = (this.writes.get(key) ?? Promise.resolve(true))
          .then(() => open() && recording.store(text, claim)).catch(() => false);
        this.writes.set(key, write);
        const written = await write;
        if (this.writes.get(key) === write) this.writes.delete(key);
        if (recording.job.discarded) return;
        if (written) result = "inserted";
        else if (!claimed && !open()) return this.deliver(recording, text);
      }
    }
    if (result === "wait") {
      // Asked again, and still not ready: the first wait goes on.
      if (recording.held) return;
      recording.held = { text, timer: setTimeout(() => {
        this.remove(recording);
        this.notify({ kind: "ready", text });
      }, WAIT_LIMIT_MS) };
      this.recordings.add(recording);
      return;
    }
    this.remove(recording);
    if (result === "gone") this.notify({ kind: "ready", text });
  }

  private release(recording: Recording): void {
    clearTimeout(recording.held?.timer);
    recording.held = null;
  }

  private remove(recording: Recording): void {
    clearTimeout(recording.limit);
    this.release(recording);
    if (this.recordings.delete(recording)) this.changed();
  }

  private update(recording: Recording, change: Partial<DictationState>): void {
    recording.state = { ...recording.state, ...change };
    if (this.recordings.has(recording)) this.changed();
  }

  private changed(): void {
    for (const listener of [...this.listeners]) listener();
  }

  private notify(notice: DictationNotice): void {
    if (this.noticeListener) this.noticeListener(notice);
    else this.unseen.push(notice);
  }
}

export const dictationStore = new DictationStore();
