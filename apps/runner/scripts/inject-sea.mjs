import { closeSync, openSync, readSync, writeSync } from "node:fs";
import { inject as postject } from "postject";

export async function inject(file, blob) {
  const embed = () => postject(file, "NODE_SEA_BLOB", blob, {
    sentinelFuse: "NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2",
    machoSegmentName: process.platform === "darwin" ? "NODE_SEA" : undefined,
  });
  if (process.platform === "darwin" && process.arch === "x64") {
    return preserveIntelThreadLayout(file, embed);
  }
  await embed();
}

function check(ok) {
  if (!ok) throw new Error("Unexpected Intel Node Mach-O layout during SEA injection");
}

// Read only the thin Intel Node executable's header and load commands. Refuse
// unfamiliar layouts before signing rather than searching executable data.
function dataSegment(file) {
  const fd = openSync(file, "r");
  const bytes = Buffer.alloc(64 * 1024);
  let length;
  try {
    length = readSync(fd, bytes);
  } finally {
    closeSync(fd);
  }
  check(length >= 32 && bytes.readUInt32LE(0) === 0xfeedfacf && bytes.readUInt32LE(4) === 0x01000007);
  const count = bytes.readUInt32LE(16);
  const end = 32 + bytes.readUInt32LE(20);
  check(end <= length);
  const name = (at) => bytes.toString("latin1", at, at + 16).replace(/\0+$/, "");
  let segment;
  let at = 32;
  for (let i = 0; i < count; i++) {
    check(at + 8 <= end);
    const size = bytes.readUInt32LE(at + 4);
    check(size >= 8 && at + size <= end);
    if (bytes.readUInt32LE(at) === 0x19) { // LC_SEGMENT_64
      check(size >= 72 && size === 72 + bytes.readUInt32LE(at + 64) * 80);
      if (name(at + 8) === "__DATA") {
        check(!segment);
        const address = bytes.readBigUInt64LE(at + 24);
        const limit = address + bytes.readBigUInt64LE(at + 32);
        const sections = [];
        for (let s = at + 72; s < at + size; s += 80) {
          check(name(s + 16) === "__DATA");
          sections.push({ name: name(s), type: bytes[s + 64], field: s + 32,
            address: bytes.readBigUInt64LE(s + 32), size: bytes.readBigUInt64LE(s + 40) });
        }
        segment = { address, limit, sections };
      }
    }
    at += size;
  }
  check(at === end && segment);
  return segment;
}

// postject 1.0.0-alpha.6 can move __DATA to make room for load commands but
// leave S_THREAD_LOCAL_ZEROFILL at its old address (Node 24.24.0). dyld then
// sees a negative TLS span. Preserve the original segment-relative offsets.
export async function preserveIntelThreadLayout(file, embed) {
  const before = dataSegment(file);
  await embed();
  const after = dataSegment(file);
  const delta = after.address - before.address;
  check(after.sections.length === before.sections.length && after.limit === before.limit + delta);
  let patch;
  let end = before.address;
  for (const [i, old] of before.sections.entries()) {
    const current = after.sections[i];
    check(old.address >= end && old.address + old.size <= before.limit);
    end = old.address + old.size;
    check(current.name === old.name && current.type === old.type && current.size === old.size);
    if (current.address === old.address + delta) continue;
    check(!patch && delta > 0n && current.address === old.address &&
      old.name === "__thread_bss" && old.type === 0x12 && before.sections[i - 1]?.type === 0x11);
    patch = current;
  }
  if (!patch) return;
  const value = Buffer.alloc(8);
  value.writeBigUInt64LE(patch.address + delta);
  const fd = openSync(file, "r+");
  try {
    check(writeSync(fd, value, 0, value.length, patch.field) === value.length);
  } finally {
    closeSync(fd);
  }
}
