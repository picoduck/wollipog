import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { setTimeout } from "node:timers/promises";
import { readWorktreeMetadata, unfinishedWorktreeRegistration, WORKTREE_REGISTRATION_DELAY_MS,
  WORKTREE_REGISTRATION_RETRIES } from "./worktree-list.js";

interface WorktreeAddOptions {
  cwd: string;
  path: string;
  branch?: string;
  target: string;
  args: string[];
  run: (args: string[]) => Promise<string>;
  git: (cwd: string, args: string[]) => Promise<string>;
  /** Persist relinquished branch ownership before trying to use an existing ref. */
  preserveBranch?: () => void;
}

/** Retry only an add that failed while reading a different registration, before it
 * registered its own destination. Never remove a path, registration, or branch here.
 * -B is never repeated: an external writer can change the ref after our inspection.
 * Healthy additions execute exactly their original command. */
export async function addWorktree(options: WorktreeAddOptions): Promise<{
  branchPreexisted: boolean; recoveredCommit?: string; recoveryError?: unknown;
}> {
  let args = options.args;
  let original: unknown;
  let preserved = false;
  let expected: string | undefined;
  for (let attempt = 0; ; attempt++) {
    try {
      await options.run(args);
      if (original !== undefined) {
        const head = (await options.git(options.path, ["rev-parse", "--verify", "HEAD^{commit}"])).trim();
        if (head !== expected) throw original;
        if (options.branch && (await options.git(options.path, ["symbolic-ref", "HEAD"])).trim() !== `refs/heads/${options.branch}`) {
          throw original;
        }
      }
      return { branchPreexisted: preserved, ...(expected ? { recoveredCommit: expected, recoveryError: original } : {}) };
    } catch (error) {
      original ??= error;
      try {
        if (attempt >= WORKTREE_REGISTRATION_RETRIES) throw original;
        // No deletion or pruning: any destination, even an empty directory or symlink,
        // means this is not the pre-registration failure we know how to repeat.
        try { lstatSync(options.path); throw original; }
        catch (inspection) { if ((inspection as NodeJS.ErrnoException).code !== "ENOENT") throw original; }
        const reportedCommon = resolve(options.cwd,
          (await options.git(options.cwd, ["rev-parse", "--git-common-dir"])).trim());
        const common = realpathSync(reportedCommon);
        const peer = unfinishedWorktreeRegistration(options.cwd, error, reportedCommon);
        if (!peer) throw original;
        const registrations = join(common, "worktrees");
        if (realpathSync(dirname(dirname(peer))) !== registrations) throw original;
        for (const entry of readdirSync(registrations, { withFileTypes: true })) {
          if (!entry.isDirectory()) throw original;
          const gitdir = readWorktreeMetadata(join(registrations, entry.name, "gitdir")).trim();
          if (!gitdir || resolve(gitdir) === resolve(options.path, ".git")) throw original;
        }
        expected ??= (await options.git(options.cwd,
          ["rev-parse", "--verify", "--end-of-options", `${options.target}^{commit}`])).trim();
        if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/u.test(expected)) throw original;
        if (options.branch) {
          const ref = `refs/heads/${options.branch}`;
          const refs = (await options.git(options.cwd,
            ["for-each-ref", "--format=%(refname) %(objectname)", ref])).trim().split("\n");
          const tip = refs.find((line) => line.startsWith(`${ref} `))?.slice(ref.length + 1);
          const flag = args.findIndex((arg) => arg === "-b" || arg === "-B");
          if (tip === expected) {
            // Equal value is not provenance. Rollback must retain this branch, even if
            // it was another writer who made it. No ref deletion/reset is ever needed.
            if (flag >= 0) {
              options.preserveBranch?.();
              preserved = true;
              const commandAt = args.indexOf("worktree");
              // Keep attached registration: the pre-proof crash recovery recognizes
              // its reserved branch, whereas detached registration is unprovable there.
              // Git can DWIM a concurrently deleted branch from a remote here. This
              // accepted limit preserves its ref and rejects a different resulting HEAD.
              args = [...args.slice(0, commandAt), "worktree", "add",
                ...(args.includes("--no-checkout") ? ["--no-checkout"] : []), options.path, options.branch];
            }
          } else if (tip === undefined && flag >= 0) {
            args = args.map((arg, index) => index === flag ? "-b" : arg);
          } else throw original;
        }
      } catch { throw original; }
      await setTimeout(WORKTREE_REGISTRATION_DELAY_MS);
    }
  }
}
