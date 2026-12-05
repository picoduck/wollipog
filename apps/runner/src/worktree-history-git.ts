import type { AgentContext } from "@wollipog/protocol";
import { runContextCommand, type ContextCommandOptions } from "./context-command.js";

/** Read the original commit graph for worktree safety decisions. Git for Windows maps /dev/null
 * to its null device. In WSL, set the value inside the distro so Windows WSLENV flags cannot
 * filter it out or translate the Linux path. */
export function runWorktreeHistoryGit(
  context: AgentContext,
  args: string[],
  options: ContextCommandOptions,
  run = runContextCommand,
) {
  const gitArgs = ["--no-replace-objects", "-c", "core.commitGraph=false", ...args];
  if (context.kind === "wsl") {
    return run(context, "/usr/bin/env", ["GIT_GRAFT_FILE=/dev/null", "git", ...gitArgs], options);
  }
  return run(context, "git", gitArgs, { ...options, env: { ...options.env, GIT_GRAFT_FILE: "/dev/null" } });
}
