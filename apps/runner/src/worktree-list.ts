import { lstatSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";

/** Git creates `locked: initializing` before opening commondir. Only that incomplete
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
        ? /^fatal: failed to read (.+[/\\]worktrees[/\\][^/\\\r\n]+[/\\]commondir): Success\r?\n?$/u.exec(stderr) : null;
      if (!match || attempt >= 20) throw original;
      const path = resolve(cwd, match[1]!);
      try {
        const info = lstatSync(path);
        if (!info.isFile()) throw original;
        // The write can finish between Git's failure and this inspection. A now-complete
        // standard commondir proves that the empty read has already healed.
        const completed = info.size > 0 && readFileSync(path, "utf8") === "../..\n";
        if (!completed && (info.size !== 0 ||
            readFileSync(resolve(dirname(path), "locked"), "utf8") !== "initializing\n")) throw original;
      } catch { throw original; }
      await setTimeout(25);
    }
  }
}
