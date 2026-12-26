import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, lstatSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getAsset, isSea } from "node:sea";
import { fileURLToPath, pathToFileURL } from "node:url";

/** Everything that identifies one staged helper. Plain data, so a worker thread can hold the same
 * copy to the same standard instead of staging (and leaking) another. */
export interface LinuxCgroupHelperPin {
  path: string;
  directory: { path: string; dev: number; ino: number };
  file: { dev: number; ino: number; size: number; digest: string };
}

let staged: { path: string; pin: LinuxCgroupHelperPin; verify(): void } | undefined;

/** The helper this thread already staged, without staging one. */
export function linuxCgroupHelperPin(): LinuxCgroupHelperPin | undefined { return staged?.pin; }

/** Use the helper the main thread staged. A changed or substituted copy still fails closed. */
export function adoptLinuxCgroupHelper(pin: LinuxCgroupHelperPin): void {
  if (staged?.path === pin.path) return;
  staged = { path: pin.path, pin, verify: () => verifyHelperPin(pin) };
}

function verifyHelperPin(pin: LinuxCgroupHelperPin): void {
  const parent = lstatSync(pin.directory.path);
  const now = lstatSync(pin.path);
  const uid = process.getuid?.();
  if (!parent.isDirectory() || parent.isSymbolicLink() || (parent.mode & 0o777) !== 0o700 ||
      parent.dev !== pin.directory.dev || parent.ino !== pin.directory.ino ||
      !now.isFile() || now.isSymbolicLink() || now.nlink !== 1 || (now.mode & 0o777) !== 0o700 ||
      now.dev !== pin.file.dev || now.ino !== pin.file.ino || now.size !== pin.file.size ||
      (uid !== undefined && (now.uid !== uid || parent.uid !== uid)) ||
      createHash("sha256").update(readFileSync(pin.path)).digest("hex") !== pin.file.digest) {
    throw new Error("cgroup launch worker changed after staging");
  }
}

/** Fixed join-before-exec worker. A shipped runner uses the exact build-time static binary. */
export function linuxCgroupHelper(dataDirectory?: string): string {
  if (staged) {
    try { staged.verify(); return staged.path; }
    catch (error) {
      // A temporary-file cleaner may remove a perfectly valid copy. Restage the fixed asset in
      // a new private directory; a changed or substituted existing copy still fails closed.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      staged = undefined;
    }
  }
  staged = stageLinuxCgroupHelper([...new Set([tmpdir(), ...(dataDirectory ? [dataDirectory] : [])])]);
  return staged.path;
}

/** The test callback may reject a working root, but cannot accept an unexecutable helper. */
export function stageLinuxCgroupHelper(roots: string[], acceptRootForTest: (path: string) => boolean = () => true): {
  path: string; pin: LinuxCgroupHelperPin; verify(): void;
} {
  let cause: unknown;
  for (const root of roots) {
    let directory: string | undefined;
    try {
      directory = mkdtempSync(join(root, "wollipog-cgroup-launch-"));
      const helper = stageInDirectory(directory);
      if (!acceptRootForTest(helper.path)) throw new Error("cgroup helper root rejected");
      const retained = directory;
      process.once("exit", () => rmSync(retained, { recursive: true, force: true }));
      return helper;
    } catch (error) {
      cause = error;
      if (directory) rmSync(directory, { recursive: true, force: true });
    }
  }
  throw new Error("cgroup launch worker cannot execute in temporary or runner data directory", { cause });
}

function stageInDirectory(directory: string): { path: string; pin: LinuxCgroupHelperPin; verify(): void } {
  const path = join(directory, "launch");
  try {
    chmodSync(directory, 0o700);
    if (isSea()) {
      writeFileSync(path, new Uint8Array(getAsset("wollipog/linux-cgroup-launch")), { flag: "wx", mode: 0o700 });
    } else {
      const source = fileURLToPath(new URL("../native/linux-cgroup-launch.c", import.meta.url ?? pathToFileURL(__filename).href));
      const built = spawnSync("/usr/bin/cc", ["-Os", "-std=c11", "-Wall", "-Wextra", "-Werror", "-static", source, "-o", path],
        { timeout: 30_000, maxBuffer: 64 * 1024, env: { PATH: "/usr/bin:/bin" } });
      if (built.error || built.status !== 0) throw new Error("cgroup launch worker could not be compiled");
      chmodSync(path, 0o700);
    }
    const parent = lstatSync(directory);
    const initial = lstatSync(path);
    const pin: LinuxCgroupHelperPin = { path,
      directory: { path: directory, dev: parent.dev, ino: parent.ino },
      file: { dev: initial.dev, ino: initial.ino, size: initial.size,
        digest: createHash("sha256").update(readFileSync(path)).digest("hex") } };
    const verify = () => verifyHelperPin(pin);
    verify();
    const probe = spawnSync(path, [], { env: {}, timeout: 5_000, maxBuffer: 1024 });
    if (probe.error || probe.status !== 125) throw new Error("cgroup launch worker cannot execute");
    return { path, pin, verify };
  } catch (error) {
    rmSync(directory, { recursive: true, force: true });
    throw error;
  }
}
