import { closeSync, openSync, readSync, writeSync } from "node:fs";
import { inject as postject } from "postject";

export async function inject(file, blob) {
  if (process.platform === "darwin" && process.arch === "x64") prepareIntelSea(file);
  await postject(file, "NODE_SEA_BLOB", blob, {
    sentinelFuse: "NODE_SEA_FUSE_fce680ab2cc467b6e072b8b5df1996b2",
    machoSegmentName: process.platform === "darwin" ? "NODE_SEA" : undefined,
  });
}

// One segment_command_64 and section_64 for NODE_SEA, plus the linkedit_data_command
// codesign will add after injection. Structures and constants from mach-o/loader.h.
const requiredPadding = 72 + 80 + 16;

function check(ok) {
  if (!ok) throw new Error("Unexpected unsigned Intel Node Mach-O header during SEA injection");
}

// Node 24.24.0 has just 128 bytes free after codesign --remove-signature.
// With too little header space postject moves executable sections and leaves
// stale addresses (including __thread_bss). Keep every section in place by
// compacting optional metadata in the unsigned copy before injection.
export function prepareIntelSea(file) {
  const fd = openSync(file, "r+");
  try {
    const bytes = Buffer.alloc(64 * 1024);
    const length = readSync(fd, bytes);
    check(length >= 32 && bytes.readUInt32LE(0) === 0xfeedfacf && bytes.readUInt32LE(4) === 0x01000007);
    const count = bytes.readUInt32LE(16);
    const end = 32 + bytes.readUInt32LE(20);
    check(end <= length);
    const commands = [];
    let firstSection = Infinity;
    let at = 32;
    for (let i = 0; i < count; i++) {
      check(at + 8 <= end);
      const kind = bytes.readUInt32LE(at);
      const size = bytes.readUInt32LE(at + 4);
      check(size >= 8 && size % 8 === 0 && at + size <= end);
      check(kind !== 0x1d); // LC_CODE_SIGNATURE must already have been removed.
      const command = bytes.subarray(at, at + size);
      if (kind === 0x19) { // LC_SEGMENT_64
        check(size >= 72 && size === 72 + command.readUInt32LE(64) * 80);
        for (let s = 72; s < size; s += 80) {
          const offset = command.readUInt32LE(s + 48);
          if (offset) firstSection = Math.min(firstSection, offset);
        }
      }
      commands.push(command);
      at += size;
    }
    check(at === end && firstSection >= end && firstSection <= length);
    if (firstSection - end >= requiredPadding) return;

    const kept = [];
    for (const command of commands) {
      const kind = command.readUInt32LE(0);
      // Empty LC_SOURCE_VERSION and LC_DATA_IN_CODE have no payload to preserve.
      if (kind === 0x2a && command.length === 16 && command.readBigUInt64LE(8) === 0n) continue;
      if (kind === 0x29 && command.length === 16 && command.readUInt32LE(12) === 0) continue;
      if (kind === 0x32) { // LC_BUILD_VERSION: retain platform, minimum OS and SDK, omit tool records.
        check(command.length >= 24 && command.length === 24 + command.readUInt32LE(20) * 8);
        command.writeUInt32LE(24, 4);
        command.writeUInt32LE(0, 20);
        kept.push(command.subarray(0, 24));
      } else {
        kept.push(command);
      }
    }
    const compact = Buffer.concat(kept);
    if (firstSection - 32 - compact.length < requiredPadding) {
      throw new Error("Insufficient Intel Node Mach-O header space for SEA injection and signing");
    }
    bytes.writeUInt32LE(kept.length, 16);
    bytes.writeUInt32LE(compact.length, 20);
    compact.copy(bytes, 32);
    bytes.fill(0, 32 + compact.length, end);
    check(writeSync(fd, bytes, 0, end, 0) === end);
  } finally {
    closeSync(fd);
  }
}
