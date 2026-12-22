import type { DictationCleanupResult, DictationTranscription } from "@wollipog/protocol";
import { ApiError } from "./api.js";
import { encodeWav, type DictationChunk } from "./dictation-audio.js";

/** What is written where part of the recording could not be transcribed. */
export const DICTATION_GAP = "[…]";
const RETRY_DELAYS_MS = [500, 1_500];
const MAX_UPLOADS = 4;
/** The server gives the provider 10 s for a chunk and 15 s for cleanup; these add the way there and back. */
const CHUNK_DEADLINE_MS = 13_000;
const CLEANUP_DEADLINE_MS = 18_000;
const UPLOAD_BYTES_PER_SECOND = 64 * 1024;

export interface DictationClient {
  dictationTranscribe(wav: Uint8Array<ArrayBuffer>, signal: AbortSignal): Promise<DictationTranscription>;
  dictationCleanUp(transcript: string, signal: AbortSignal): Promise<DictationCleanupResult>;
}

export type DictationOutcome =
  /** `notice` is a sentence about what did not work, when the text is not all it should be. */
  | { kind: "text"; text: string; notice: string | null }
  /** Only silence was recorded. */
  | { kind: "empty" }
  /** Nothing could be transcribed. The recording is kept, so `finish` can be called again. */
  | { kind: "failed"; reason: string };

interface Piece {
  wav: Uint8Array<ArrayBuffer> | null;
  text: string | null;
  failure: string | null;
  done: Promise<void>;
}

/** One recording on its way to text: chunks are sent while the person still talks. */
export class DictationJob {
  private readonly pieces: Piece[] = [];
  private readonly aborted = new AbortController();
  private active = 0;
  private readonly waiting: (() => void)[] = [];

  constructor(
    private readonly client: DictationClient,
    private readonly onHeard: (text: string) => void,
    private readonly sleep: (ms: number) => Promise<void> = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  ) {}

  add(chunk: DictationChunk): void {
    if (chunk.silent || this.aborted.signal.aborted) return;
    const piece: Piece = { wav: encodeWav(chunk.pcm), text: null, failure: null, done: Promise.resolve() };
    this.pieces.push(piece);
    piece.done = this.transcribe(piece);
  }

  /** Waits for every chunk, then cleans up. After a failure, call it again to retry what failed. */
  async finish(): Promise<DictationOutcome> {
    for (const piece of this.pieces) {
      if (piece.failure === null) continue;
      piece.failure = null;
      piece.done = this.transcribe(piece);
    }
    await Promise.all(this.pieces.map((piece) => piece.done));
    if (this.pieces.length === 0) return { kind: "empty" };
    const failed = this.pieces.filter((piece) => piece.failure !== null);
    if (this.pieces.every((piece) => !piece.text)) {
      const reason = failed[0]?.failure ?? "The transcription model heard no words.";
      // Another model may hear what this one did not, so every piece is sent again.
      for (const piece of this.pieces) piece.failure ??= reason;
      return { kind: "failed", reason };
    }
    const transcript = this.transcript();
    const gap = failed.length > 0
      ? `Part of the recording couldn't be transcribed, so ${DICTATION_GAP} marks what is missing. ${failed[0]!.failure}`
      : null;
    try {
      const { text } = await this.attempt(CLEANUP_DEADLINE_MS, (signal) => this.client.dictationCleanUp(transcript, signal));
      // Cleaned text that lost a mark would hide what is missing.
      if (text.trim() && marks(text) >= marks(transcript)) return { kind: "text", text: text.trim(), notice: gap };
      return { kind: "text", text: transcript, notice: gap ?? RAW_NOTICE };
    } catch (error) {
      const { reason } = dictationFailure(error);
      return { kind: "text", text: transcript, notice: gap ?? `${RAW_NOTICE} ${reason}` };
    }
  }

  get discarded(): boolean {
    return this.aborted.signal.aborted;
  }

  /** Drops the recording and everything still in flight. */
  discard(): void {
    this.aborted.abort();
    for (const piece of this.pieces) piece.wav = null;
  }

  /** The chunks so far in order, with one mark for each run of missing ones. */
  private transcript(): string {
    const parts: string[] = [];
    for (const { text, failure } of this.pieces) {
      if (failure !== null) {
        if (parts.at(-1) !== DICTATION_GAP) parts.push(DICTATION_GAP);
      } else if (text) parts.push(text);
    }
    return parts.join(" ");
  }

  private async transcribe(piece: Piece): Promise<void> {
    if (this.active >= MAX_UPLOADS) await new Promise<void>((resolve) => this.waiting.push(resolve));
    this.active++;
    try {
      for (let attempt = 0; ; attempt++) {
        try {
          const wav = piece.wav!;
          const deadline = CHUNK_DEADLINE_MS + Math.ceil(wav.byteLength / UPLOAD_BYTES_PER_SECOND) * 1_000;
          piece.text = (await this.attempt(deadline, (signal) => this.client.dictationTranscribe(wav, signal))).text.trim();
          if (piece.text) piece.wav = null;
          this.onHeard(this.transcript());
          return;
        } catch (error) {
          const { reason, retryable } = dictationFailure(error);
          const delay = RETRY_DELAYS_MS[attempt];
          if (!retryable || delay === undefined || this.aborted.signal.aborted) {
            piece.failure = reason;
            return;
          }
          await this.sleep(delay);
        }
      }
    } finally {
      this.active--;
      this.waiting.shift()?.();
    }
  }

  /** Runs one request, ended by its deadline or by `discard`. */
  private async attempt<T>(deadlineMs: number, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (this.aborted.signal.aborted) throw new DictationTimeout();
    const controller = new AbortController();
    const abort = () => controller.abort();
    this.aborted.signal.addEventListener("abort", abort);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        reject(new DictationTimeout());
        controller.abort();
      }, deadlineMs);
    });
    try {
      return await Promise.race([run(controller.signal), deadline]);
    } finally {
      clearTimeout(timer);
      this.aborted.signal.removeEventListener("abort", abort);
    }
  }
}

const marks = (text: string) => text.split(DICTATION_GAP).length - 1;

const RAW_NOTICE = "Cleanup didn't work, so your words were added as they were transcribed.";

class DictationTimeout extends Error {}

/** One sentence for the person, and whether the same request may work if sent again. */
export function dictationFailure(error: unknown): { reason: string; retryable: boolean } {
  if (error instanceof DictationTimeout) return { reason: "The server took too long to answer.", retryable: true };
  if (!(error instanceof ApiError)) return { reason: "Wollipog couldn't be reached. Check your connection.", retryable: true };
  if (error.code?.startsWith("dictation_")) return { reason: error.message, retryable: error.details?.retryable === true };
  // An answer from something in between, such as a proxy, or from a server without dictation.
  if (error.status === 404) return { reason: "This Wollipog server doesn't support voice dictation. Update it, then try again.", retryable: false };
  return { reason: "Wollipog couldn't process the recording.", retryable: error.status === 429 || error.status >= 500 };
}
