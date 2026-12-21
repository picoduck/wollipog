/** Filesystem evidence shared by activation and restart recovery. */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, constants, createReadStream, fstatSync, fsyncSync, lstatSync, openSync, readdirSync,
  readFileSync, realpathSync, writeFileSync, type BigIntStats } from "node:fs";
import { basename, dirname, join } from "node:path";
import { linuxNoReplaceRename, type NoReplaceRename } from "../linux-skill-rename.js";
import { resolveMacosSkillSnapshotHelper } from "../macos-skill-snapshots.js";
import { directories, npmPackage, owned } from "./npm-layout.js";

export const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
export const absent = (path: string) => !lstatSync(path, { throwIfNoEntry: false });
const identity = (stat: BigIntStats) => [stat.dev, stat.ino, stat.birthtimeNs, stat.mode].join("/");
export const entryId = (path: string) => identity(lstatSync(path, { bigint: true }));

function withParent<T>(path: string, expected: string, run: (fd: number) => T): T {
  const fd = openSync(dirname(path), constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    if (identity(fstatSync(fd, { bigint: true })) !== expected) throw new Error("Parent changed");
    return run(fd);
  } finally { closeSync(fd); }
}

export function writeReceipt(path: string, text: string) {
  withParent(path, entryId(dirname(path)), parent => {
    writeFileSync(path, text, { flag: "wx", mode: 0o600, flush: true });
    fsyncSync(parent);
  });
}

export function readReceipt(path: string) {
  const stat = owned(path);
  if (stat.size > 16_384 || (stat.mode & 0o077) || realpathSync(path) !== path) throw new Error("Unsafe receipt");
  return readFileSync(path, "utf8");
}

function exclusiveRename(dataDir: string): NoReplaceRename {
  if (process.platform === "linux") return linuxNoReplaceRename(dataDir);
  const helper = resolveMacosSkillSnapshotHelper();
  return (from, source, to, destination) => {
    const result = spawnSync(helper, ["rename-exclusive", source, destination], {
      env: {}, timeout: 10_000, stdio: ["ignore", "ignore", "ignore", from, to],
    });
    if (result.error || result.status !== 0) throw new Error("Exclusive rename failed");
  };
}

/** Pin both parents. Even a racing empty directory or dangling symlink must survive. */
export function mover(dataDir: string, parent: string) {
  const rename = exclusiveRename(dataDir);
  return (source: string, destination: string, id: string, sourceParent = parent) => {
    withParent(source, sourceParent, from => withParent(destination, parent, to => {
      if (entryId(source) !== id) throw new Error("Source changed");
      rename(from, basename(source), to, basename(destination));
      fsyncSync(to);
      if (parent !== sourceParent) fsyncSync(from);
      if (entryId(destination) !== id) throw new Error("Unexpected destination");
    }));
  };
}

// A rename changes the root ctime. Bind all other entries, including timestamps,
// to catch changes during streaming or between the last await and the move.
export function inventory(root: string) {
  const files: string[] = [];
  const entries: string[][] = [];
  let remaining = 1024 ** 3;
  function visit(relative: string, depth: number) {
    if (depth > 24 || entries.length >= 4096) throw new Error("Unexpected package size");
    const path = join(root, relative);
    const stat = lstatSync(path, { bigint: true });
    owned(path, stat.isDirectory());
    entries.push([relative, identity(stat), relative ? String(stat.mtimeNs) : "", relative ? String(stat.ctimeNs) : ""]);
    if (stat.isDirectory()) {
      for (const name of readdirSync(path).sort()) visit(join(relative, name), depth + 1);
    } else {
      remaining -= Number(stat.size);
      if (remaining < 0) throw new Error("Unexpected package size");
      files.push(path);
    }
  }
  visit("", 0);
  return { files, metadata: digest(entries) };
}

export async function fingerprint(home: string, root: string, version: string, platform: string) {
  directories(home, root);
  const id = entryId(root);
  const { files, metadata } = inventory(root);
  if (!npmPackage(home, root, version, platform)) throw new Error("Invalid platform package");
  const contents = [];
  const signal = AbortSignal.timeout(45_000);
  for (const path of files) {
    const sha = createHash("sha256");
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (!fstatSync(fd).isFile()) throw new Error("Expected a regular file");
      for await (const bytes of createReadStream(path, { signal, fd, autoClose: false })) sha.update(bytes);
    } finally { closeSync(fd); }
    contents.push(sha.digest("hex"));
  }
  if (inventory(root).metadata !== metadata) throw new Error("Package changed");
  return { version, id, metadata, integrity: digest(contents) };
}
