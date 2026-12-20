import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { prepareIntelSea } from "./inject-sea.mjs";

// Match the unsigned Intel Node 24.24.0 load-command sizes and 128-byte gap.
function image(gap = 128) {
  const end = 32 + 152 + 32 + 16 + 16 + 24;
  const bytes = Buffer.alloc(end + gap + 16);
  bytes.writeUInt32LE(0xfeedfacf);
  bytes.writeUInt32LE(0x01000007, 4);
  bytes.writeUInt32LE(5, 16);
  bytes.writeUInt32LE(end - 32, 20);
  function command(at, kind, size) {
    bytes.writeUInt32LE(kind, at);
    bytes.writeUInt32LE(size, at + 4);
  }
  command(32, 0x19, 152);
  bytes.writeUInt32LE(1, 32 + 64);
  bytes.writeUInt32LE(end + gap, 32 + 72 + 48);
  command(184, 0x32, 32);
  bytes.writeUInt32LE(1, 192);
  bytes.writeUInt32LE(0x0d0500, 196);
  bytes.writeUInt32LE(0x0f0000, 200);
  bytes.writeUInt32LE(1, 204);
  bytes.writeUInt32LE(3, 208);
  command(216, 0x2a, 16);
  command(232, 0x29, 16);
  bytes.writeUInt32LE(0x5e12308, 240);
  command(248, 0x1b, 24);
  bytes.fill(0xab, 256, 272);
  bytes.fill(0xcc, end + gap);
  return bytes;
}

function fixture(t, bytes) {
  const dir = mkdtempSync(join(tmpdir(), "intel-sea-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "node");
  writeFileSync(file, bytes);
  return file;
}

test("make room for the SEA and signature without moving Intel Node code or changing deployment metadata", (t) => {
  const original = image();
  const file = fixture(t, original);
  prepareIntelSea(file);
  const result = readFileSync(file);
  assert.equal(result.readUInt32LE(16), 3);
  assert.equal(result.readUInt32LE(20), 200);
  assert.deepEqual(result.subarray(32, 188), original.subarray(32, 188));
  assert.equal(result.readUInt32LE(188), 24);
  assert.deepEqual(result.subarray(192, 204), original.subarray(192, 204));
  assert.equal(result.readUInt32LE(204), 0);
  assert.deepEqual(result.subarray(208, 232), original.subarray(248, 272));
  assert.deepEqual(result.subarray(232, 400), Buffer.alloc(168));
  assert.deepEqual(result.subarray(400), original.subarray(400));
});

test("an Intel image with room for both commands remains byte-identical", (t) => {
  const original = image(168);
  const file = fixture(t, original);
  prepareIntelSea(file);
  assert.deepEqual(readFileSync(file), original);
});

test("fail before writing on insufficient space, nonempty metadata, signed or malformed inputs", (t) => {
  for (const bytes of [image(120), image().subarray(0, 200),
    ...[[224, 1], [244, 8], [248, 0x1d], [188, 0], [204, 2], [4, 0x0100000c]].map(([at, value]) => {
      const input = image();
      input.writeUInt32LE(value, at);
      return input;
    })]) {
    const file = fixture(t, bytes);
    assert.throws(() => prepareIntelSea(file), /Mach-O/);
    assert.deepEqual(readFileSync(file), bytes);
  }
});
