import { lstatSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { parse } from "shell-quote";
import type { ApprovalContext } from "@wollipog/protocol";
import { antigravityToolOperation, antigravityToolRecord } from "./antigravity-tool-operation.js";
import { isReadOnlyPipelineFilter } from "./orchestrator-provider-permissions.js";

export const ANTIGRAVITY_WORKTREE_AUTO_NOTICE =
  "Google Antigravity’s terminal sandbox could not start inside this managed worktree. " +
  "Wollipog’s Auto Mode approves routine file operations, local Git commands, and certain read-only pipelines inside this worktree. " +
  "Other requests, including remote Git operations, command chains, and redirections, still need approval.";

// Only whole literal words and plain pipes. Inside double quotes, permit only backslashes
// that the shell preserves, so stripping the surrounding quotes yields the expected argv.
const TOKEN = /([ \t]*)(\||[A-Za-z0-9_./:=+%@,^-]+|'[^'\x00-\x1f]*'|"(?:[^"\\`$!\x00-\x1f]|\\[^"\\`$\x00-\x1f])*")/gyu;
const RESTRICTED_WORD = /[\\`$!]/u;
const REVISION = /^[A-Za-z0-9_][A-Za-z0-9_./^@-]*$/u;
const SEARCH_GLOB = /^!?[A-Za-z0-9_./*?\[\],{}+-]+$/u;

function withinWorktree(root: string, cwd: string, value: unknown, target: "existing" | "new" | "directory" = "existing"): boolean {
  if (typeof value !== "string" || !value || value.length > 4096 || /[:*?\[\]\\\x00-\x1f]/u.test(value) ||
      value.split("/").includes("..")) return false;
  const path = resolve(cwd, value);
  const rel = relative(root, path);
  if (isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`) || rel.split(sep).includes(".git")) return false;
  try {
    // For new files, resolve the nearest existing ancestor. lstat distinguishes a missing
    // component from a dangling symlink, which cannot prove confinement.
    for (let current = path; ; current = dirname(current)) {
      const entry = lstatSync(current, { throwIfNoEntry: false });
      if (entry) return !entry.isSymbolicLink() && ((current === path && target !== "directory") || entry.isDirectory()) &&
        realpathSync.native(current) === current;
      if (target !== "new" || current === root) return false;
    }
  } catch {
    return false;
  }
}

type OperandRule = (args: string[], flags?: string[]) => boolean;
interface CommandScope {
  paths: OperandRule;
  gitPaths: OperandRule;
  directory: (path: string) => boolean;
}
type CommandRule = (args: string[], scope: CommandScope) => boolean;

function flagsOnly(args: string[], ...flags: string[]): boolean {
  return args.every((arg) => flags.includes(arg));
}

function revisions(args: string[], ...flags: string[]): boolean {
  return args.every((arg) => flags.includes(arg) ||
    (REVISION.test(arg) && !arg.includes("..") && !arg.split("/").includes(".git")));
}

const READ_ONLY_COMMANDS = new Map<string, CommandRule>([
  ["pwd", (args) => args.length === 0],
  ["ls", (args, { paths }) => paths(args, ["-a", "-l", "-al", "-la", "-lh", "-lah"])],
  ["cat", (args, { paths }) => args.length > 0 && paths(args)],
  ["rg", (args, { paths }) => ripgrep(args, paths)],
  ["grep", (args, { paths }) => search(args, paths, ["-n", "-i", "-F", "-l", "-r"])],
  ["find", (args, { directory }) => find(args, directory)],
]);

/** Ordinary Git hooks and filters may run. Git and its children stay in the existing runner
 * boundary with the same mounts and network policy. Keep Git operations standalone, and match
 * exact option spellings so config overrides, external tools, and remote operations stay interactive. */
const GIT_COMMANDS = new Map<string, CommandRule>([
  ["git status", (args) => flagsOnly(args, "-s", "-b", "-sb", "--short", "--branch", "--porcelain", "--porcelain=v1", "--porcelain=v2")],
  ["git diff", (args, { gitPaths }) => gitPaths(args, ["--cached", "--staged", "--stat", "--name-only", "--name-status", "--no-ext-diff", "--no-textconv", "--check"])],
  ["git log", (args) => revisions(args, "--oneline", "--stat", "--no-decorate") ||
    (/^-[1-9][0-9]{0,3}$/u.test(args[0] ?? "") && revisions(args.slice(1), "--oneline", "--stat"))],
  ["git show", (args, { gitPaths }) => {
    const delimiter = args.indexOf("--");
    return revisions(delimiter < 0 ? args : args.slice(0, delimiter),
      "--oneline", "--stat", "--name-only", "--no-ext-diff", "--no-textconv") &&
      (delimiter < 0 || gitPaths(args.slice(delimiter)));
  }],
  ["git grep", (args, { gitPaths }) => {
    const delimiter = args.indexOf("--");
    const searchArgs = delimiter < 0 ? args : args.slice(0, delimiter);
    const pattern = searchArgs.at(-1);
    return !!pattern && !pattern.startsWith("-") &&
      flagsOnly(searchArgs.slice(0, -1), "-n", "-i", "-F", "-l", "--line-number", "--fixed-strings") &&
      (delimiter < 0 || gitPaths(args.slice(delimiter)));
  }],
  ["git branch", (args) => flagsOnly(args, "--list", "--show-current", "-l")],
  ["git rev-parse", (args) => args.length > 0 && revisions(args, "--show-toplevel", "--abbrev-ref", "--verify", "--short", "--is-inside-work-tree")],
  ["git ls-files", (args, { gitPaths }) => gitPaths(args, ["--cached", "--modified", "--others", "--exclude-standard", "--stage"])],
  ["git add", (args, { gitPaths }) => args.length > 0 && gitPaths(args, ["-A", "--all", "-u", "--update"])],
  ["git commit", (args) => args.length === 2 && (args[0] === "-m" || args[0] === "--message") && !!args[1]],
  ["git restore", (args, { gitPaths }) => gitPaths(args, ["--staged", "--worktree", "-S", "-W"])],
  // Linked worktrees share the stash and branch refs. Stash writes and switching the active
  // branch need approval. Checkout is eligible only for explicit paths in this worktree.
  ["git stash", (args) => args.length === 1 && args[0] === "list"],
  ["git checkout", (args, { gitPaths }) => args[0] === "--" && args.length > 1 && gitPaths(args)],
  ["git reset", (args, { gitPaths }) => args.length === 0 || (
    (args[0] === "--" || (args[0] === "--mixed" && args[1] === "--")) && gitPaths(args, ["--mixed"])
  )],
  ["git rm", (args, { gitPaths }) => gitPaths(args, ["--cached", "-r"])],
  ["git mv", (args, { gitPaths }) => args.length === 2 && !args.includes("--") && gitPaths(args)],
]);

function ripgrep(args: string[], paths: OperandRule): boolean {
  const flags = ["-n", "-i", "-F", "-l", "--line-number", "--fixed-strings", "--files"];
  const options: string[] = [];
  const operands: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--") {
      // A delimiter before the pattern allows patterns beginning with a hyphen. One after
      // the pattern ends option parsing and takes only literal paths.
      if (!operands.length) return search([...options, ...args.slice(i)], paths, flags);
      return search([...options, "--", ...operands, ...args.slice(i + 1)], paths, flags);
    }
    if (flags.includes(arg)) options.push(arg);
    else if (["-A", "-B", "-C", "--after-context", "--before-context", "--context"].includes(arg)) {
      if (!/^[0-9]{1,6}$/u.test(args[++i] ?? "")) return false;
    } else if (arg === "--glob" || arg === "-g") {
      const pattern = args[++i] ?? "";
      const glob = pattern.replace(/^!/u, "");
      if (!SEARCH_GLOB.test(pattern) || isAbsolute(glob) || glob.split("/").includes("..")) return false;
    } else if (arg.startsWith("-")) return false;
    else operands.push(arg);
  }
  return search([...options, ...operands], paths, flags);
}

function find(args: string[], directory: (path: string) => boolean): boolean {
  const [path, ...predicates] = args;
  if (!path || path.startsWith("-") || !directory(path) || !predicates.length) return false;
  // Implicit AND and implicit print only. Every predicate consumes exactly one operand.
  for (let i = 0; i < predicates.length; i += 2) {
    const [predicate, value] = [predicates[i], predicates[i + 1]];
    if (!value || !(predicate === "-name" ? !value.includes("/") :
      predicate === "-type" && /^[bcdflps]$/u.test(value))) return false;
  }
  return true;
}

function search(args: string[], paths: OperandRule, flags: string[]): boolean {
  const positional = args.findIndex((arg) => !flags.includes(arg));
  const hasPattern = !args.slice(0, positional < 0 ? args.length : positional).includes("--files");
  if (positional === -1) return !hasPattern;
  const delimiter = args[positional] === "--";
  const rest = args.slice(positional + (delimiter ? 1 : 0));
  if (hasPattern && (!rest[0] || (!delimiter && rest[0].startsWith("-")))) return false;
  const operands = hasPattern ? rest.slice(1) : rest;
  if (operands.some((arg) => RESTRICTED_WORD.test(arg))) return false;
  return paths(delimiter ? ["--", ...operands] : operands);
}

function pathOperands(args: string[], flags: string[], valid: (path: string) => boolean): boolean {
  let delimiter = false;
  let positional = false;
  for (const arg of args) {
    if (!delimiter && arg === "--") {
      delimiter = true;
      continue;
    }
    if (!delimiter && arg.startsWith("-")) {
      if (positional || !flags.includes(arg)) return false;
      continue;
    }
    positional = true;
    if (!valid(arg)) return false;
  }
  return true;
}

function literalPipeline(source: string): [string[], ...string[][]] | undefined {
  const expected: (string | null)[] = [];
  let end = 0;
  for (const [match, space, token] of source.matchAll(TOKEN)) {
    end += match.length;
    if (token === "|") {
      expected.push(null);
    } else {
      if (!token || (!space && expected.length > 0 && expected.at(-1) !== null)) return;
      const quoted = token.startsWith("'") || token.startsWith('"');
      // zsh expands a bare leading equals sign to an executable path.
      if (!quoted && token.startsWith("=")) return;
      expected.push(quoted ? token.slice(1, -1) : token);
    }
  }
  if (end !== source.length) return;

  // shell-quote can consume syntax or transform escapes. Require the exact words and
  // operator positions proven by the restricted grammar before using its result.
  const parsed = parse(source);
  if (parsed.length !== expected.length) return;
  const stages: [string[], ...string[][]] = [[]];
  for (const [index, token] of parsed.entries()) {
    const stage = stages.at(-1)!;
    if (typeof token === "string" && token === expected[index]) {
      stage.push(token);
    } else if (expected[index] === null && typeof token === "object" && "op" in token && token.op === "|" && stage.length) {
      stages.push([]);
    } else {
      return;
    }
  }
  if (stages.at(-1)!.length) return stages;
}

function commandAllowed(root: string, { input: command, cwd }: Extract<ApprovalContext["operation"], { kind: "command" }>): boolean {
  if (typeof cwd !== "string" || !isAbsolute(cwd) || !withinWorktree(root, root, cwd) ||
      typeof command !== "string" || command.length > 8192 || /[\x00-\x08\x0a-\x1f]/u.test(command)) return false;
  const stages = literalPipeline(command.replace(/^[ \t]+|(?<=[^ \t])[ \t]+$/gu, ""));
  if (!stages) return false;
  const [[binary, ...args], ...filters] = stages;
  // awk's narrowly allowed field reference contains a literal dollar sign in single quotes.
  if (!filters.every((stage) =>
    (stage.length === 1 && stage[0] === "sort") ||
    ((stage[0] === "awk" || stage.every((arg) => !RESTRICTED_WORD.test(arg))) && isReadOnlyPipelineFilter(stage)))) return false;
  if (binary !== "rg" && binary !== "grep" && args.some((arg) => RESTRICTED_WORD.test(arg))) return false;
  if (binary === "git" && (filters.length > 0 || resolve(cwd) !== root || !args.length)) return false;
  const rule = binary === "git" ? GIT_COMMANDS.get(`git ${args.shift()}`) : READ_ONLY_COMMANDS.get(binary ?? "");
  return rule?.(args, {
    paths: (operands, flags = []) => pathOperands(operands, flags, (path) => withinWorktree(root, cwd, path)),
    gitPaths: (operands, flags = []) => pathOperands(operands, flags, (path) => withinWorktree(root, root, path, "new")),
    directory: (path) => withinWorktree(root, cwd, path, "directory"),
  }) ?? false;
}

/** Use agy's provider-specific tool name and input. The display title cannot grant authority.
 * A command without Cwd runs where its conversation was created: pass `conversationCwd` only when
 * the runner created or verified the conversation there. Otherwise such a command asks.
 * File targets and locations must be absolute, as Full Control attestation requires. agy sends
 * absolute paths, and nothing establishes the base its file tools would resolve a relative one
 * against, so a relative path asks. */
export function antigravityWorktreeAutoAllows(root: string, tool: unknown, conversationCwd?: string,
  assignedSkillRead?: (path: string) => boolean): boolean {
  if (!antigravityToolRecord(tool)) return false;
  const operation = antigravityToolOperation(tool, conversationCwd ? { conversationCwd } : undefined);
  if (operation?.kind === "command") return commandAllowed(root, operation);
  const target = tool.kind === "edit" ? "new" : "existing";
  const contained = (path: string) => isAbsolute(path) && withinWorktree(root, root, path, target);
  if (operation?.kind !== "file") return false;
  if (!contained(operation.path)) {
    const raw = tool.rawInput;
    const key = tool.name === "read_file" ? "Path" : tool.name === "view_file" ? "AbsolutePath" : undefined;
    if (!assignedSkillRead || !key || tool.kind !== "read" || !antigravityToolRecord(raw) ||
        raw[key] !== operation.path || !isAbsolute(operation.path) ||
        typeof tool.toolCallId !== "string" || !tool.toolCallId || tool.toolCallId.length > 256 ||
        (tool.args !== undefined && !isDeepStrictEqual(tool.args, raw))) return false;
    // The shared decoder also understands write fields. Admit only native read selectors here.
    return Object.entries(raw).every(([field, value]) => field === key ||
      (["StartLine", "EndLine", "ByteOffset"].includes(field) && Number.isSafeInteger(value) && Number(value) >= 0) ||
      (["toolSummary", "explanation"].includes(field) && typeof value === "string")) &&
      (tool.locations == null || (Array.isArray(tool.locations) && tool.locations.every(location =>
        antigravityToolRecord(location) && location.path === operation.path))) && assignedSkillRead(operation.path);
  }
  return tool.locations == null || (Array.isArray(tool.locations) &&
    tool.locations.every((location) => antigravityToolRecord(location) && typeof location.path === "string" &&
      contained(location.path) && resolve(location.path) === resolve(operation.path)));
}

/** agy 1.5.24 has a named MCP tool form and a lazy call_mcp_tool wrapper with an explicit
 * ServerName selector. Only use the runner's own per-launch registration for either form. */
export function antigravityWorktreeAgentControlCall(tool: unknown, server: string | undefined): boolean {
  if (!server || !antigravityToolRecord(tool) || typeof tool.name !== "string" ||
      (tool.locations != null && !(Array.isArray(tool.locations) && tool.locations.length === 0))) return false;
  const validTool = (name: unknown) => typeof name === "string" && /^[a-z][a-z0-9_]{0,63}$/u.test(name);
  if (tool.name === "call_mcp_tool") {
    const raw = tool.rawInput;
    return tool.kind === "execute" && antigravityToolRecord(raw) && raw.ServerName === server &&
      validTool(raw.ToolName) && antigravityToolRecord(raw.Arguments) &&
      Object.keys(raw).every((key) => ["ServerName", "ToolName", "Arguments"].includes(key));
  }
  const prefix = `mcp_${server}_`;
  return tool.kind === "other" && tool.name.startsWith(prefix) && validTool(tool.name.slice(prefix.length));
}
