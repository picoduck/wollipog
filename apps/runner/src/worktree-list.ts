import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";

/** Apply only to listings: keep porcelain paths intact while stabilizing Git's diagnostics. */
export const WORKTREE_LIST_ENV = { LC_ALL: "C", LANGUAGE: "C" };

/** Inspect the opened object, not a path that can change between checking and reading.
 * Nonblocking open rejects FIFOs/devices without waiting; nofollow rejects symlinks where
 * supported. Both fstat and a capped read are needed because a regular file can grow. */
function readMetadata(path: string): string {
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0));
  try {
    const info = fstatSync(fd);
    const limit = 1024;
    if (!info.isFile() || info.size > limit) throw new Error("unusual worktree metadata");
    const bytes = Buffer.alloc(limit + 1);
    const count = readSync(fd, bytes, 0, bytes.length, 0);
    if (count > limit) throw new Error("oversized worktree metadata");
    return bytes.toString("utf8", 0, count);
  } finally { closeSync(fd); }
}

/** Git creates a lock file before opening commondir. Only that incomplete
 * registration is retryable. No lock is held across checkout, and no extra Git runs on success.
 * A crashed registration can retain the marker too, so retries are bounded and preserve the
 * first Git error. Native filesystem inspection also works across runner processes. */
export async function readWorktreeList<T>(cwd: string, run: () => Promise<T>): Promise<T> {
  let original: unknown;
  for (let attempt = 0; ; attempt++) {
    try { return await run(); }
    catch (error) {
      original ??= error;
      const stderr = (error as { stderr?: unknown })?.stderr;
      const match = typeof stderr === "string"
        ? /^fatal: failed to read (.+[/\\]worktrees[/\\][^/\\\r\n]+[/\\]commondir)(?:: [^\r\n]*)?\r?\n?$/u.exec(stderr) : null;
      if (!match || attempt >= 20) throw original;
      const path = resolve(cwd, match[1]!);
      try {
        const common = readMetadata(path);
        // The write can finish between Git's failure and this inspection. A now-complete
        // standard commondir proves that the empty read has already healed.
        if (common !== "../..\n") {
          if (common !== "") throw original;
          // The registering Git process can use another locale. The regular lock file's
          // presence, not its translated text, identifies the incomplete registration.
          readMetadata(resolve(dirname(path), "locked"));
        }
      } catch { throw original; }
      await setTimeout(25);
    }
  }
}
