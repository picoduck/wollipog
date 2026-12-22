/**
 * Turns microphone samples into short WAV recordings for voice dictation. Pure and framework-free.
 *
 * Speech is cut into chunks of about 12 seconds while the person is still talking, so most of it is
 * already transcribed when they stop. Long pauses are shortened and silent chunks dropped, because
 * some transcription models invent words ("Thank you.") when they hear nothing.
 */

export const DICTATION_SAMPLE_RATE = 16_000;
const FRAME = 320; // 20 ms
const FRAMES_PER_SECOND = DICTATION_SAMPLE_RATE / FRAME;
const CHUNK_SECONDS = 12;
/** The quiet that ends a chunk once it is long enough, and that is kept around speech. */
const PAUSE_FRAMES = 0.3 * FRAMES_PER_SECOND;
const LONG_PAUSE_FRAMES = FRAMES_PER_SECOND;

export interface DictationChunk {
  /** Mono samples at `DICTATION_SAMPLE_RATE`, long pauses already shortened. */
  pcm: Float32Array;
  silent: boolean;
}

function concat(parts: readonly Float32Array[]): Float32Array {
  const out = new Float32Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function loudness(frame: Float32Array): number {
  let sum = 0;
  for (const sample of frame) sum += sample * sample;
  return Math.sqrt(sum / frame.length);
}

/** Below this a frame is a pause: above the room's own noise, within bounds. */
function quietThreshold(rms: readonly number[], min: number, max: number): number {
  const floor = [...rms].sort((a, b) => a - b)[Math.floor(rms.length * 0.2)] ?? 0;
  return Math.min(max, Math.max(min, floor * 2.5));
}

/** Resamples a stream, for a browser that will not open the microphone at 16 kHz. */
export class DictationResampler {
  private position = 0;
  private last = 0;
  private readonly step: number;

  constructor(fromRate: number) { this.step = fromRate / DICTATION_SAMPLE_RATE; }

  push(samples: Float32Array): Float32Array {
    const out: number[] = [];
    while (this.position < samples.length) {
      const index = Math.floor(this.position);
      const fraction = this.position - index;
      const before = index === 0 ? this.last : samples[index - 1]!;
      out.push(before * (1 - fraction) + samples[index]! * fraction);
      this.position += this.step;
    }
    this.position -= samples.length;
    this.last = samples.at(-1) ?? this.last;
    return Float32Array.from(out);
  }
}

/** Shortens every pause over a second to 0.3 s on each side, and quiet at either end to 0.3 s. */
export function trimPauses(frames: readonly Float32Array[], rms: readonly number[]): Float32Array[] {
  const threshold = quietThreshold(rms, 0.004, 0.01);
  const out: Float32Array[] = [];
  for (let start = 0; start < frames.length;) {
    let end = start;
    while (end < frames.length && rms[end]! < threshold) end++;
    if (end === start) {
      out.push(frames[start++]!);
      continue;
    }
    const atStart = start === 0;
    const atEnd = end === frames.length;
    if (end - start > (atStart || atEnd ? PAUSE_FRAMES : LONG_PAUSE_FRAMES)) {
      if (!atStart) out.push(...frames.slice(start, start + PAUSE_FRAMES));
      if (!atEnd) out.push(...frames.slice(end - PAUSE_FRAMES, end));
    } else out.push(...frames.slice(start, end));
    start = end;
  }
  return out;
}

/**
 * Cuts the microphone's samples into chunks. From 12 seconds on, the first 0.3 s of quiet ends a
 * chunk, in the middle of that quiet; someone who never pauses is cut at 18 seconds, at the quietest
 * moment of the last three.
 */
export class DictationChunker {
  private frames: Float32Array[] = [];
  private rms: number[] = [];
  private partial = new Float32Array(0);

  constructor(private readonly onChunk: (chunk: DictationChunk) => void) {}

  push(samples: Float32Array): void {
    const data = this.partial.length ? concat([this.partial, samples]) : samples;
    let offset = 0;
    for (; offset + FRAME <= data.length; offset += FRAME) this.addFrame(data.slice(offset, offset + FRAME));
    this.partial = data.slice(offset);
  }

  /** Emits whatever is left. */
  finish(): void {
    if (this.partial.length) {
      this.frames.push(this.partial);
      this.rms.push(loudness(this.partial));
      this.partial = new Float32Array(0);
    }
    this.emit(this.frames.length);
  }

  private addFrame(frame: Float32Array): void {
    this.frames.push(frame);
    this.rms.push(loudness(frame));
    const target = CHUNK_SECONDS * FRAMES_PER_SECOND;
    if (this.frames.length < target) return;
    const threshold = quietThreshold(this.rms, 0.006, 0.05);
    if (this.rms.slice(-PAUSE_FRAMES).every((level) => level < threshold)) {
      this.emit(this.frames.length - Math.floor(PAUSE_FRAMES / 2));
    } else if (this.frames.length >= target * 1.5) this.emit(this.quietestRecentFrame());
  }

  private quietestRecentFrame(): number {
    const span = 5; // 100 ms
    let best = this.frames.length;
    let bestLevel = Infinity;
    for (let end = this.frames.length - 3 * FRAMES_PER_SECOND; end <= this.frames.length - span; end++) {
      const level = this.rms.slice(end - span, end).reduce((total, value) => total + value, 0);
      if (level >= bestLevel) continue;
      bestLevel = level;
      best = end - 2;
    }
    return best;
  }

  private emit(cut: number): void {
    const frames = this.frames.splice(0, cut);
    const rms = this.rms.splice(0, cut);
    if (frames.length === 0) return;
    // Cautious: only a chunk with under 160 ms above about -40 dBFS counts as silent.
    const silent = rms.filter((level) => level > 0.01).length < 8;
    this.onChunk({ pcm: concat(silent ? frames : trimPauses(frames, rms)), silent });
  }
}

/** 16-bit mono WAV. */
export function encodeWav(samples: Float32Array): Uint8Array<ArrayBuffer> {
  const bytes = new Uint8Array(44 + samples.length * 2);
  const view = new DataView(bytes.buffer);
  const text = (offset: number, value: string) => {
    for (let index = 0; index < value.length; index++) view.setUint8(offset + index, value.charCodeAt(index));
  };
  text(0, "RIFF");
  view.setUint32(4, 36 + samples.length * 2, true);
  text(8, "WAVEfmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, DICTATION_SAMPLE_RATE, true);
  view.setUint32(28, DICTATION_SAMPLE_RATE * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  text(36, "data");
  view.setUint32(40, samples.length * 2, true);
  samples.forEach((sample, index) => {
    const clamped = Math.max(-1, Math.min(1, sample));
    view.setInt16(44 + index * 2, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true);
  });
  return bytes;
}
