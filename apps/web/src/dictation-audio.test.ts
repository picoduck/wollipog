import assert from "node:assert/strict";
import { test } from "node:test";
import { DICTATION_SAMPLE_RATE as RATE, DictationChunker, DictationResampler, encodeWav, type DictationChunk } from "./dictation-audio.js";

const tone = (seconds: number, level = 0.3) =>
  Float32Array.from({ length: Math.round(seconds * RATE) }, (_, index) => level * Math.sin(index / 5));
const quiet = (seconds: number) => tone(seconds, 0.0005);

/** Feeds the parts in the odd-sized blocks a browser delivers. */
function chunksOf(...parts: Float32Array[]): DictationChunk[] {
  const chunks: DictationChunk[] = [];
  const chunker = new DictationChunker((chunk) => chunks.push(chunk));
  for (const part of parts) for (let at = 0; at < part.length; at += 1_000) chunker.push(part.slice(at, at + 1_000));
  chunker.finish();
  return chunks;
}
const seconds = (chunk: DictationChunk) => chunk.pcm.length / RATE;
const near = (actual: number, expected: number, within = 0.1) =>
  assert.ok(Math.abs(actual - expected) <= within, `${actual} is not within ${within} of ${expected}`);

test("a chunk ends at the first pause after 12 seconds", () => {
  const chunks = chunksOf(tone(13), quiet(0.5), tone(4));
  assert.equal(chunks.length, 2);
  near(seconds(chunks[0]!), 13.15);
  near(seconds(chunks[1]!), 4.35);
  assert.ok(chunks.every((chunk) => !chunk.silent));
});

test("someone who never pauses is still cut, near 18 seconds, and nothing is lost", () => {
  const chunks = chunksOf(tone(16), tone(0.1, 0.05), tone(10));
  assert.equal(chunks.length, 2);
  near(seconds(chunks[0]!), 16.05);
  near(chunks.reduce((total, chunk) => total + seconds(chunk), 0), 26.1, 0.02);
});

test("long pauses are shortened and short ones kept", () => {
  const [chunk] = chunksOf(quiet(1), tone(2), quiet(0.8), tone(2), quiet(2), tone(2), quiet(1));
  // Speech, plus 0.3 s at each end, the short pause whole, and 0.6 s of the long one.
  near(seconds(chunk!), 0.3 + 2 + 0.8 + 2 + 0.6 + 2 + 0.3);
});

test("a chunk with no speech is marked silent", () => {
  assert.deepEqual(chunksOf(quiet(3)).map(({ silent }) => silent), [true]);
  assert.deepEqual(chunksOf(quiet(1), tone(0.3), quiet(1)).map(({ silent }) => silent), [false]);
  assert.deepEqual(chunksOf(), []);
});

test("resampling keeps the length and the pitch across blocks", () => {
  const resampler = new DictationResampler(48_000);
  const input = Float32Array.from({ length: 48_000 }, (_, index) => Math.sin(2 * Math.PI * 200 * index / 48_000));
  const out: number[] = [];
  for (let at = 0; at < input.length; at += 128) out.push(...resampler.push(input.slice(at, at + 128)));
  near(out.length, RATE, 1);
  const crossings = out.filter((value, index) => index > 0 && out[index - 1]! < 0 && value >= 0).length;
  near(crossings, 200, 1);
});

test("a WAV file holds 16-bit mono samples, clipped", () => {
  const wav = encodeWav(Float32Array.from([0, 1, -1, 2]));
  const view = new DataView(wav.buffer);
  assert.equal(new TextDecoder().decode(wav.slice(0, 4)) + new TextDecoder().decode(wav.slice(8, 16)), "RIFFWAVEfmt ");
  assert.equal(view.getUint32(4, true), wav.length - 8);
  assert.equal(view.getUint32(24, true), RATE);
  assert.deepEqual([0, 1, 2, 3].map((index) => view.getInt16(44 + index * 2, true)), [0, 32767, -32768, 32767]);
});
