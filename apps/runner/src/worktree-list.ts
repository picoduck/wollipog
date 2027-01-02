import { closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readSync, realpathSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { setTimeout } from "node:timers/promises";

/** Apply only to listings: keep porcelain paths intact while stabilizing Git's diagnostics. */
export const WORKTREE_LIST_ENV = { LC_ALL: "C", LANGUAGE: "C" };
export const WORKTREE_REGISTRATION_RETRIES = 20;
export const WORKTREE_REGISTRATION_DELAY_MS = 25;

/** Inspect the opened object, not a path that can change between checking and reading.
 * Nonblocking open rejects FIFOs/devices without waiting; nofollow rejects symlinks where
 * supported. Both fstat and a capped read are needed because a regular file can grow. */
export function readWorktreeMetadata(path: string): string {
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

/** Diagnostics only nominate a path; registration and destination checks prove recovery.
 * Enumerate actual names so spaces, quotes, non-ASCII and translated words adjacent to
 * the path never need parsing. Add may print a translated preparation line first. */
export function unfinishedWorktreeRegistration(cwd: string, error: unknown, common: string): string | null {
  const stderr = (error as { stderr?: unknown })?.stderr;
  if (typeof stderr !== "string") return null;
  const lines = stderr.trimEnd().split(/\r?\n/u);
  if (lines.length > 2) return null;
  const diagnostic = lines.at(-1)!;
  try {
    const canonical = realpathSync(common);
    for (const entry of readdirSync(join(common, "worktrees"), { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const path = join(common, "worktrees", entry.name, "commondir");
      const canonicalPath = join(canonical, "worktrees", entry.name, "commondir");
      // Git may retain a symlink spelling in its common dir or print a relative path
      // from a cwd whose spelling differs from the physical directory.
      const candidates = [path, relative(cwd, path), canonicalPath, relative(cwd, canonicalPath)];
      // Git for Windows renders forward slashes; on POSIX a backslash can be part
      // of the filename, so only native Windows adds these spellings.
      const mentioned = candidates.flatMap(reported => sep === "\\" ? [reported, reported.replaceAll("\\", "/")] : [reported]).some(reported => {
        const at = diagnostic.indexOf(reported);
        // Only the errno separator is outside Git's translated message. The prefix
        // may even translate punctuation; suffixes may attach directly to the path.
        return at > 0
          && /^[^\r\n]*: [^\r\n]*$/u.test(diagnostic.slice(at + reported.length));
      });
      if (!mentioned) continue;
      const value = readWorktreeMetadata(path);
      if (value === "../..\n") return path;
      if (value !== "") continue;
      readWorktreeMetadata(join(dirname(path), "locked"));
      return path;
    }
  } catch { return null; }
  return null;
}

/** Git creates a lock file before opening commondir, then removes it after registration.
 * Retry incomplete commondir reads and a lock disappearing between Git's stat and read.
 * No lock is held across checkout, and no extra Git runs on success.
 * A crashed registration can retain the marker too, so retries are bounded and preserve the
 * first Git error. Native filesystem inspection also works across runner processes. */
export async function readWorktreeList<T>(cwd: string, run: () => Promise<T>): Promise<T> {
  let original: unknown;
  for (let attempt = 0; ; attempt++) {
    try { return await run(); }
    catch (error) {
      original ??= error;
      const stderr = (error as { stderr?: unknown })?.stderr;
      const diagnostic = typeof stderr === "string"
        ? /^fatal: failed to read (?:'([^\r\n]+)'|([^\r\n]+?(?:commondir|locked)))(?:: ([^\r\n]*))?\r?\n?$/u.exec(stderr) : null;
      const reportedPath = diagnostic?.[1] ?? diagnostic?.[2];
      const metadata = reportedPath && /[/\\]worktrees[/\\][^/\\\r\n]+[/\\](commondir|locked)$/u.exec(reportedPath);
      if (!metadata || !reportedPath || attempt >= WORKTREE_REGISTRATION_RETRIES) throw original;
      const path = resolve(cwd, reportedPath);
      try {
        if (metadata[1] === "locked") {
          // Require both Git's ENOENT diagnostic and an absent marker in a completed
          // registration. Permission errors and nonregular objects are not this race.
          if (diagnostic?.[3] !== "No such file or directory") throw original;
          try { lstatSync(path); throw original; }
          catch (inspection) {
            if ((inspection as NodeJS.ErrnoException).code !== "ENOENT") throw original;
          }
          if (readWorktreeMetadata(resolve(dirname(path), "commondir")) !== "../..\n") throw original;
        } else {
          const common = readWorktreeMetadata(path);
          // The write can finish between Git's failure and this inspection. A now-complete
          // standard commondir proves that the empty read has already healed.
          if (common !== "../..\n") {
            if (common !== "") throw original;
            // The registering Git process can use another locale. The regular lock file's
            // presence, not its translated text, identifies the incomplete registration.
            readWorktreeMetadata(resolve(dirname(path), "locked"));
          }
        }
      } catch { throw original; }
      await setTimeout(WORKTREE_REGISTRATION_DELAY_MS);
    }
  }
}
