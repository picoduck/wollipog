import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { preserveIntelThreadLayout } from "./inject-sea.mjs";

// Thin x86_64 Mach-O with one LC_SEGMENT_64. Offsets and sizes mirror the
// __DATA tail of Node 24.24.0 on the Intel release runner.
const base = 0x105c3b000n;
function image(shift, bssShift = shift) {
  const bytes = Buffer.alloc(32 + 72 + 3 * 80);
  bytes.writeUInt32LE(0xfeedfacf);
  bytes.writeUInt32LE(0x01000007, 4);
  bytes.writeUInt32LE(1, 16);
  bytes.writeUInt32LE(bytes.length - 32, 20);
  bytes.writeUInt32LE(0x19, 32);
  bytes.writeUInt32LE(bytes.length - 32, 36);
  bytes.write("__DATA", 40);
  bytes.writeBigUInt64LE(base + shift, 56);
  bytes.writeBigUInt64LE(0x59000n, 64);
  bytes.writeUInt32LE(3, 96);
  function section(index, name, address, size, type) {
    const start = 104 + index * 80;
    bytes.write(name, start);
    bytes.write("__DATA", start + 16);
    bytes.writeBigUInt64LE(address, start + 32);
    bytes.writeBigUInt64LE(size, start + 40);
    bytes.writeUInt32LE(type, start + 64);
  }
  section(0, "__thread_data", base + shift + 0x27ec8n, 4n, 0x11);
  section(1, "__thread_bss", base + bssShift + 0x27ed0n, 432n, 0x12);
  section(2, "__bss", base + shift + 0x28080n, 0x2f538n, 1);
  return bytes;
}

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "intel-sea-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, "node");
  writeFileSync(file, image(0n));
  return file;
}

test("restore only the address when postject leaves __thread_bss behind as __DATA moves", async (t) => {
  const file = fixture(t);
  await preserveIntelThreadLayout(file, () => writeFileSync(file, image(0x4000n, 0n)));
  assert.deepEqual(readFileSync(file), image(0x4000n));
});

test("already correct Intel layouts survive injection unchanged", async (t) => {
  for (const shift of [0n, 0x4000n]) {
    const file = fixture(t);
    await preserveIntelThreadLayout(file, () => writeFileSync(file, image(shift)));
    assert.deepEqual(readFileSync(file), image(shift));
  }
});

test("refuse unexpected relocation or truncated load commands without guessing an address", async (t) => {
  for (const invalid of [image(0x4000n, 8n), image(0n).subarray(0, 120)]) {
    const file = fixture(t);
    await assert.rejects(preserveIntelThreadLayout(file, () => writeFileSync(file, invalid)), /Mach-O/);
    assert.deepEqual(readFileSync(file), invalid);
  }
});
