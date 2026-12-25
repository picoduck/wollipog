import { REVIEW_JOBS_RETIRED_REASON } from "@wollipog/protocol";
import { sessionCredentialRefusal } from "./session-credential-error.js";
/** Provider-neutral Wollipog CLI plus the general stdio MCP entrypoint. */

import { closeSync, constants, fstatSync, openSync, readFileSync, readSync } from "node:fs";
import { resolve as resolvePath } from "node:path";
import { createHash } from "node:crypto";
import {
  ISSUE_PUBLICATION_BODY_MAX_CHARS,
  PROTOCOL_VERSION,
  RUNNER_CAPABILITY_MIN_PROTOCOL,
  WOLLIPOG_AGENT_ACTOR_SESSION_HEADER,
  boundedDecisionStringProblem,
  campaignRepositoryLocation,
  canonicalGitLabIssueReference,
  canonicalIssueReference,
  findGitLabClosingReferences,
} from "@wollipog/protocol";
import {
  executeManagerTool,
  serveSessionManagementMcp,
  type McpDeps,
  type McpFetch,
  type ToolResult,
} from "./session-management-mcp.js";
import { UI_EVIDENCE_REVIEWER_PRESET } from "./orchestrator-preset.js";
import { VERSION } from "./version.js";
import {
  COMMAND_APPROVAL_PATH, browserPreflight, connectLoopback, currentNetworkNamespace, formatBrowserPreflight,
  parseBrowserPreflightArgs, type CommandApproval,
} from "./browser-preflight.js";
import { contextGhRunner, type GhRunner } from "./campaign-forge-status.js";
import { contextGlabRunner, type GlabRunner } from "./campaign-gitlab-status.js";
import { inspectMergeRequestClosures } from "./gitlab-merge-closures.js";
import { PULL_REQUEST_WAIT_DEFAULT_TIMEOUT_MS, PULL_REQUEST_WAIT_MAX_TIMEOUT_MS, PULL_REQUEST_WAIT_READ_GRACE_MS, parsePullRequestRef } from "./pull-request-wait.js";
import { inspectPullRequestClosures, pullRequestClosures } from "./github-merge-preflight.js";
import { defaultHostAdminIo, hostAdminUsage, runHostAdminCli, type HostAdminIo } from "./host-admin-cli.js";
import { defaultServiceHost, defaultServiceIo, runServiceCli, serviceUsage } from "./service-cli.js";
import { defaultProfileRootCliHost, runProfileRootCli } from "./provider-profile-root-cli.js";
import {
  artifactHelp, decisionHelp, expandCommandAlias, initHelp, pairHelp, pullRequestHelp, resolveHelp, reviewHelp, rootHelp, sessionHelp,
  worktreeHelp,
} from "./wollipog-help.js";
import { resolveWorktreeSetupRepositoryRoot, writeStarterWorktreeSetupConfig } from "./worktree-setup-generator.js";
import { RUNNER_APP_ARGUMENT_INDEX } from "./runner-entry.js";
import {
  AGENT_CONTROL_RELAY_ENDPOINT_ENV,
  AGENT_CONTROL_RELAY_KEY_ENV,
  AGENT_CONTROL_RELAY_KEY_FILE_ENV,
  agentControlRelayFetch,
} from "./agent-control-relay.js";
import { AGENT_CONTROL_RELAY_FIFO_ENV, agentControlFifoRelayFetch } from "./agent-control-fifo-relay.js";

type Write = (text: string) => void;

function readRelayKey(env: NodeJS.ProcessEnv): string | undefined {
  const file = env[AGENT_CONTROL_RELAY_KEY_FILE_ENV];
  if (!file) return env[AGENT_CONTROL_RELAY_KEY_ENV];
  try {
    const key = readFileSync(file, "utf8").trim();
    if (/^[A-Za-z0-9_-]{43}$/u.test(key)) return key;
  } catch {
    // Keep the path and file contents out of CLI and MCP startup errors.
  }
  throw new Error("runner relay key file is missing or invalid");
}

function readToken(env: NodeJS.ProcessEnv, tokenFile?: string): string {
  const file = tokenFile ?? env.WOLLIPOG_SESSION_TOKEN_FILE ?? env.WOLLIPOG_TOKEN_FILE;
  if (file) return readFileSync(file, "utf8").trim();
  return env.WOLLIPOG_TOKEN ?? "";
}

function credentialReady(env: NodeJS.ProcessEnv, token: string): boolean {
  const file = env.WOLLIPOG_SESSION_CREDENTIAL_READY_FILE;
  if (!env.WOLLIPOG_SESSION_ID || !file) return true;
  const expected = createHash("sha256").update(token).digest("hex");
  try {
    return readFileSync(file, "utf8").trim() === expected;
  } catch {
    // Missing, unreadable, or superseded fences must never authorize a request.
    return false;
  }
}

async function waitForCredentialReady(env: NodeJS.ProcessEnv, token: string): Promise<string | null> {
  const deadline = Date.now() + 10_000;
  do {
    if (credentialReady(env, token)) return null;
    await new Promise((resolve) => setTimeout(resolve, 50));
  } while (Date.now() < deadline);
  return "session credential was not acknowledged by the control plane within 10 seconds";
}

function option(args: string[], name: string): string | undefined {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === name) return args[i + 1];
    if (args[i]?.startsWith(`${name}=`)) return args[i]!.slice(name.length + 1);
  }
  return undefined;
}

function options(args: string[], name: string): string[] {
  const values: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === name && args[i + 1] !== undefined) values.push(args[++i]!);
    else if (args[i]?.startsWith(`${name}=`)) values.push(args[i]!.slice(name.length + 1));
  }
  return values;
}

function flag(args: string[], name: string): boolean {
  return args.includes(name);
}

function optionPresent(args: string[], name: string): boolean {
  return args.some((arg) => arg === name || arg.startsWith(`${name}=`));
}

function positional(args: string[], extraValueOptions: readonly string[] = []): string[] {
  const values: string[] = [];
  const valueOptions = new Set([
    "--url", "--token-file", "--runner", "--agent", "--workspace", "--path", "--prompt",
    "--title", "--model", "--effort", "--permission-mode", "--after", "--limit", "--for", "--timeout",
    "--interval", "--cost-budget", "--max-tool-calls", "--session", "--branch", "--base", "--base-ref",
    "--max-child-sessions", "--offset", "--event-epoch", "--work-item",
    "--revision", "--ref",
    ...extraValueOptions,
  ]);
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]!;
    if (arg.startsWith("--") && arg.includes("=")) continue;
    if (valueOptions.has(arg)) { i++; continue; }
    if (arg.startsWith("--")) continue;
    values.push(arg);
  }
  return values;
}

function numeric(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function usage(): string {
  return rootHelp();
}

function jsonObjectOption(
  args: string[],
  name: string,
): { value: Record<string, unknown> } | { error: string } {
  const raw = option(args, name);
  if (!optionPresent(args, name) || raw === undefined || !raw.trim() || raw.startsWith("--")) {
    return { error: `${name} requires a JSON object` };
  }
  try {
    const value = JSON.parse(raw) as unknown;
    return value !== null && typeof value === "object" && !Array.isArray(value)
      ? { value: value as Record<string, unknown> }
      : { error: `${name} must be a JSON object` };
  } catch {
    return { error: `${name} must be valid JSON` };
  }
}

/** The bytes of one regular file, or null once it holds more than `maxBytes`. The file is opened once
 * and without blocking, so a pipe is refused instead of waited on, and what was checked is what is
 * read. The read itself stops past the limit, whatever size the file reports or grows to. */
function readRegularFile(path: string, maxBytes: number): Buffer | null {
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  try {
    if (!fstatSync(fd).isFile()) throw new Error("it is not a regular file");
    const bytes = Buffer.alloc(maxBytes + 1);
    let length = 0;
    while (length < bytes.length) {
      const count = readSync(fd, bytes, length, bytes.length - length, null);
      if (count === 0) return bytes.subarray(0, length);
      length += count;
    }
    return null;
  } finally { closeSync(fd); }
}

/**
 * The `--snapshot` of a decision request or consume, with a publication's `sanitizedBody` read from
 * `--body-file` (#2380): the file's exact text, never trimmed or normalized, so it is not retyped as
 * JSON. Only the body comes from a file; every other field, and all of a pr_merge, stays inline.
 */
function decisionSnapshotOption(
  args: string[],
): { value: Record<string, unknown>; bodyFileSha256?: string } | { error: string } {
  const snapshot = jsonObjectOption(args, "--snapshot");
  if ("error" in snapshot || !optionPresent(args, "--body-file")) return snapshot;
  const file = option(args, "--body-file");
  if (!file || file.startsWith("--")) return { error: "--body-file requires a file path" };
  if (snapshot.value.category !== "follow_up_issue_publication") {
    return { error: "--body-file supplies sanitizedBody, which only a follow_up_issue_publication snapshot has" };
  }
  if (snapshot.value.sanitizedBody !== undefined) {
    return { error: "--body-file supplies sanitizedBody; leave sanitizedBody out of --snapshot" };
  }
  let bytes: Buffer | null;
  // A UTF-16 character takes at most three UTF-8 bytes, so a file past this size cannot fit.
  try { bytes = readRegularFile(resolvePath(file), ISSUE_PUBLICATION_BODY_MAX_CHARS * 3); }
  catch (error) { return { error: `could not read --body-file: ${(error as Error).message}` }; }
  if (!bytes) return { error: `--body-file is longer than ${ISSUE_PUBLICATION_BODY_MAX_CHARS} characters` };
  let sanitizedBody: string;
  // `ignoreBOM` keeps a leading byte order mark in the text instead of dropping it.
  try { sanitizedBody = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); }
  catch { return { error: "--body-file is not valid UTF-8" }; }
  // The control plane's own rule, whose refusal there names every publication field at once.
  const problem = boundedDecisionStringProblem(sanitizedBody, ISSUE_PUBLICATION_BODY_MAX_CHARS);
  if (problem) return { error: `--body-file ${problem}` };
  return { value: { ...snapshot.value, sanitizedBody }, bodyFileSha256: createHash("sha256").update(bytes).digest("hex") };
}

export async function runWollipogInit(
  directory: string,
  json: boolean,
  io: { stdout: Write; stderr: Write },
): Promise<number> {
  try {
    const repository = await resolveWorktreeSetupRepositoryRoot({ kind: "native" }, directory);
    const generated = await writeStarterWorktreeSetupConfig({ kind: "native" }, repository);
    const result = {
      status: "created",
      path: generated.path,
      detected: generated.detected,
      executed: false,
      staged: false,
      committed: false,
    };
    io.stdout(json
      ? `${JSON.stringify(result)}\n`
      : `Created ${generated.path} for review. No tools were run, and nothing was staged or committed.\n`);
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    (json ? io.stdout : io.stderr)(json ? `${JSON.stringify({ error: message })}\n` : `${message}\n`);
    if (message.startsWith("not a Git repository:")) return 3;
    if (message.includes("already exists") || message.includes("regular file")) return 4;
    return 1;
  }
}

const PULL_REQUEST_WAIT_SUCCESS = new Set(["checks_passed", "merged", "no_required_checks"]);

/**
 * `wollipog pr wait`: local and read-only. It uses this machine's `gh` login, needs neither a
 * session credential nor the control plane, and runs the same `wait_pull_request` handler the MCP
 * server exposes. A bare number resolves against the current directory's GitHub repository.
 */
export async function runPullRequestCli(
  args: string[],
  json: boolean,
  io: { stdout: Write; stderr: Write },
  gh: GhRunner = contextGhRunner({ kind: "native" }, process.cwd()),
  signal?: AbortSignal,
  /** Kept for the routed GitLab wait, which allows bounded read grace. */
  graceMs = PULL_REQUEST_WAIT_READ_GRACE_MS,
  /** `glab` for a GitLab merge request (#3602); defaults to this machine's own login. */
  glab?: GlabRunner,
  timing: Pick<McpDeps, "now" | "sleep"> = {},
): Promise<number> {
  const fail = (message: string, code: number): number => {
    const details = code === 124 ? { outcome: "timeout", observation: null, transientErrorCount: 0, forgeDegraded: false } : {};
    (json ? io.stdout : io.stderr)(json ? `${JSON.stringify({ error: message, ...details })}\n` : `${message}\n`);
    return code;
  };
  const words = positional(args, ["--repo", "--head", "--file", "--intended"]);
  if (words[1] === "closures") {
    return runPullRequestClosuresCli(args, words, json, io, gh, signal, glab ?? contextGlabRunner({ kind: "native" }, process.cwd()));
  }
  if (words[1] !== "wait" || words.length !== 3) return fail(pullRequestHelp(), 2);
  const timeoutMs = numeric(option(args, "--timeout"));
  const intervalMs = numeric(option(args, "--interval"));
  if ((optionPresent(args, "--timeout") && timeoutMs === undefined) || (optionPresent(args, "--interval") && intervalMs === undefined)) {
    return fail("--timeout and --interval take milliseconds", 2);
  }
  let repository = option(args, "--repo");
  let remainingMs = timeoutMs;
  if (!repository && /^#?\d+$/u.test(words[2]!)) {
    // A bare number requires a GitHub repository lookup within the same deadline as the wait.
    const budgetMs = Math.min(PULL_REQUEST_WAIT_MAX_TIMEOUT_MS, Math.max(1, Math.floor(timeoutMs ?? PULL_REQUEST_WAIT_DEFAULT_TIMEOUT_MS)));
    const startedAt = (timing.now ?? Date.now)();
    if (signal?.aborted) return fail("request cancelled", 1);
    const lookup = new AbortController();
    let stop!: () => void;
    const stopped = new Promise<null>((resolve) => {
      stop = () => { resolve(null); lookup.abort(); };
    });
    const timer = setTimeout(stop, budgetMs);
    signal?.addEventListener("abort", stop, { once: true });
    try {
      const resolved = await Promise.race([
        gh(["repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner"], lookup.signal), stopped,
      ]);
      if (signal?.aborted) return fail("request cancelled", 1);
      remainingMs = budgetMs - ((timing.now ?? Date.now)() - startedAt);
      if (remainingMs <= 0 || !resolved) {
        return fail("resolving the repository used the whole timeout; pass --repo <owner/name>", 124);
      }
      repository = resolved.code === null ? resolved.stdout.trim() : "";
      if (!repository) return fail("could not resolve this directory's GitHub repository; pass --repo <owner/name>", 1);
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", stop);
    }
  }
  const result = await executeManagerTool("wait_pull_request", {
    pullRequest: words[2],
    ...(repository ? { repository } : {}),
    ...(option(args, "--head") !== undefined ? { headSha: option(args, "--head") } : {}),
    ...(remainingMs !== undefined ? { timeoutMs: remainingMs } : {}),
    ...(intervalMs !== undefined ? { intervalMs } : {}),
    ...(flag(args, "--any-failure") ? { returnOnAnyFailure: true } : {}),
  }, {
    fetch: () => Promise.reject(new Error("no control plane")), cpUrl: "", selfSessionId: "", token: "", gh,
    ...(glab ? { glab } : {}),
    ...(signal ? { signal } : {}),
    pullRequestReadGraceMs: graceMs,
    ...timing,
  });
  const data = payload(result);
  io.stdout(json ? `${JSON.stringify(data)}\n` : `${JSON.stringify(data, null, 2)}\n`);
  if (result.isError) return 1;
  const outcome = (data as { outcome?: unknown }).outcome;
  if (outcome === "timeout") return 124;
  return PULL_REQUEST_WAIT_SUCCESS.has(String(outcome)) ? 0 : 3;
}

/** The largest draft description `pr closures --file` reads; GitHub's own limit is 65,536 characters. */
const CLOSURES_FILE_MAX_BYTES = 1024 * 1024;

/**
 * `wollipog pr closures` (#3713): every issue merging a pull request would close, or a draft
 * description would, compared with the ones meant to close (`--intended`). Local and read-only, like
 * `pr wait`, and the same read the control plane makes before a merge decision. A GitLab merge
 * request (#3762), named by URL, `<host>/group/project!<iid>`, or `--repo <host>/group/project`,
 * is read with `glab`: GitLab's closing pattern on the description and GitLab's own list.
 */
async function runPullRequestClosuresCli(
  args: string[],
  words: string[],
  json: boolean,
  io: { stdout: Write; stderr: Write },
  gh: GhRunner,
  signal: AbortSignal | undefined,
  glab: GlabRunner,
): Promise<number> {
  const fail = (message: string, code: number): number => {
    (json ? io.stdout : io.stderr)(json ? `${JSON.stringify({ error: message })}\n` : `${message}\n`);
    return code;
  };
  const file = option(args, "--file");
  if ((optionPresent(args, "--file") && (!file || file.startsWith("--"))) || (file ? words.length !== 2 : words.length !== 3) ||
      options(args, "--intended").length !== args.filter((arg) => arg === "--intended" || arg.startsWith("--intended=")).length) {
    return fail(pullRequestHelp(), 2);
  }
  let repository = option(args, "--repo");
  if (!repository && (file || /^#?\d+$/u.test(words[2]!))) {
    const resolved = await gh(["repo", "view", "--json", "nameWithOwner", "--jq", ".nameWithOwner"], signal);
    repository = resolved.code === null ? resolved.stdout.trim() : "";
    if (!repository) return fail("could not resolve this directory's GitHub repository; pass --repo <owner/name>", 1);
  }
  let pullRequest: number | undefined;
  if (!file) {
    const parsed = parsePullRequestRef(words[2], repository);
    if ("error" in parsed) return fail(parsed.error, 2);
    repository = parsed.repository;
    pullRequest = parsed.number;
  }
  const gitlab = campaignRepositoryLocation(repository)?.forge === "gitlab";
  if (!gitlab && !/^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9._-]{1,100}$/u.test(repository!)) {
    return fail("pr closures reads GitHub pull requests and GitLab merge requests; pass a GitHub owner/name or a GitLab <host>/group/project", 2);
  }
  const intended: string[] = [];
  for (const value of options(args, "--intended")) {
    const issue = gitlab ? canonicalGitLabIssueReference(value, repository!) : canonicalIssueReference(value, repository);
    if (!issue) {
      return fail(gitlab
        ? `--intended takes #N, group/project#N, <host>/group/project#N, or an issue URL on that GitLab instance, not ${JSON.stringify(value)}`
        : `--intended takes #N, owner/name#N, or a GitHub issue URL, not ${JSON.stringify(value)}`, 2);
    }
    if (!intended.includes(issue)) intended.push(issue);
  }
  let read: { state?: string; headSha?: string; closures: ReturnType<typeof pullRequestClosures> };
  if (file) {
    let text: string;
    try {
      const bytes = readFileSync(resolvePath(file));
      if (bytes.length > CLOSURES_FILE_MAX_BYTES) return fail(`${file} is larger than ${CLOSURES_FILE_MAX_BYTES} bytes`, 2);
      text = bytes.toString("utf8");
    } catch {
      return fail(`could not read ${file}`, 1);
    }
    read = { closures: pullRequestClosures(text, repository!, [], gitlab ? findGitLabClosingReferences : undefined) };
  } else {
    const inspected = gitlab
      ? await inspectMergeRequestClosures(repository!, pullRequest!, glab, signal)
      : await inspectPullRequestClosures(repository!, pullRequest!, gh, signal);
    if (!inspected.ok) return fail(inspected.reason, 1);
    read = inspected;
  }
  const undeclared = read.closures.map((closure) => closure.issue).filter((issue) => !intended.includes(issue));
  const unmade = intended.filter((issue) => !read.closures.some((closure) => closure.issue === issue));
  const data = { repository, ...(pullRequest ? { pullRequest, state: read.state, headSha: read.headSha } : {}),
    closures: read.closures, undeclared, unmade };
  io.stdout(json ? `${JSON.stringify(data)}\n` : `${JSON.stringify(data, null, 2)}\n`);
  return undeclared.length || unmade.length ? 3 : 0;
}

function invocationArgs(argv: string[]): string[] {
  // The dispatcher recognizes an internal marker only in the first application-argument
  // position. Mirror that boundary here: a marker later in user data must never cause this
  // parser to discard the real command that preceded it. Node and SEA both start at index 2.
  const appIndex = RUNNER_APP_ARGUMENT_INDEX;
  return argv.slice(argv[appIndex] === "--wollipog-cli" ? appIndex + 1 : appIndex);
}

function command(args: string[]): { tool: string; input: Record<string, unknown>; bodyFileSha256?: string } | { error: string } {
  const words = positional(args, ["--repo", "--head"]);
  if (words[0] === "pr" && (words[1] === "park" || (words[1] === "wait" && flag(args, "--park")))) {
    const headSha = option(args, "--head");
    const pullRequest = words[2];
    if (words.length !== 3 || !pullRequest || !headSha) return { error: "use pr park <owner/repo#number or URL> --head <SHA> [--repo <owner/repo>]" };
    return { tool: "park_on_pull_request", input: { pullRequest, headSha,
      ...(option(args, "--repo") ? { repository: option(args, "--repo") } : {}) } };
  }
  if (words[0] === "automation") {
    if (optionPresent(args, "--session")) return { error: "automation commands act only on the injected session" };
    const groupIndex = args.indexOf("automation");
    const verb = args[groupIndex + 1];
    if (verb === "request") {
      const proposal = jsonObjectOption(args, "--proposal");
      return "error" in proposal ? proposal : { tool: "request_automation_creation", input: proposal.value };
    }
    const occurrenceId = args[groupIndex + 2];
    if (verb === "get" && occurrenceId && !occurrenceId.startsWith("--")) return { tool: "get_automation_creation", input: { occurrenceId } };
    const resourceDigest = option(args, "--digest");
    if (verb === "execute" && occurrenceId && !occurrenceId.startsWith("--") && resourceDigest) {
      return { tool: "execute_automation_creation", input: { occurrenceId, resourceDigest } };
    }
    return { error: "use automation request --proposal <json>, automation get <occurrence-id>, or automation execute <occurrence-id> --digest <digest>" };
  }
  if (words[0] === "location-switch") {
    if (optionPresent(args, "--session")) return { error: "location-switch commands act only on the injected session" };
    const groupIndex = args.indexOf("location-switch");
    const verb = args[groupIndex + 1];
    if (verb === "request") {
      const request = jsonObjectOption(args, "--request");
      return "error" in request ? request : { tool: "request_location_switch", input: request.value };
    }
    const occurrenceId = args[groupIndex + 2];
    if (verb === "get" && occurrenceId && !occurrenceId.startsWith("--")) return { tool: "get_location_switch", input: { occurrenceId } };
    const resourceDigest = option(args, "--digest");
    if (verb === "execute" && occurrenceId && !occurrenceId.startsWith("--") && resourceDigest) {
      return { tool: "execute_location_switch", input: { occurrenceId, resourceDigest } };
    }
    return { error: "use location-switch request --request <json>, location-switch get <occurrence-id>, or location-switch execute <occurrence-id> --digest <digest>" };
  }
  if (words[0] === "issue-scope") {
    if (optionPresent(args, "--session")) return { error: "issue-scope commands act only on the injected session" };
    if (words[1] === "get") {
      const epic = option(args, "--epic");
      if (epic && (!/^[1-9][0-9]*$/u.test(epic) || !Number.isSafeInteger(Number(epic)))) return { error: "epic must be a positive issue number" };
      const repository = option(args, "--repository");
      if (repository && !epic) return { error: "--repository names an epic's repository, so it requires --epic" };
      return { tool: "get_campaign_issue_scope", input: epic ? { epic: Number(epic), ...(repository ? { repository } : {}) } : {} };
    }
    if (words[1] === "request") {
      const proposal = jsonObjectOption(args, "--proposal");
      return "error" in proposal ? proposal : { tool: "request_campaign_issue_scope_change", input: proposal.value };
    }
    return { error: "use issue-scope get [--epic <number> [--repository <owner/name>]] or issue-scope request --proposal <json>" };
  }
  if (words[0] === "issue-closure") {
    if (optionPresent(args, "--session")) return { error: "issue-closure commands act only on the injected session" };
    const groupIndex = args.indexOf("issue-closure");
    const verb = args[groupIndex + 1];
    if (verb === "request") {
      const proposal = jsonObjectOption(args, "--proposal");
      return "error" in proposal ? proposal : { tool: "request_github_issue_closure", input: proposal.value };
    }
    const occurrenceId = args[groupIndex + 2];
    const resourceDigest = option(args, "--digest");
    if (verb === "execute" && occurrenceId && !occurrenceId.startsWith("--") && resourceDigest) {
      return { tool: "close_github_issue", input: { occurrenceId, resourceDigest } };
    }
    return { error: "use issue-closure request --proposal <json> or issue-closure execute <occurrence-id> --digest <digest>" };
  }
  if (words[0] === "campaign") {
    if (optionPresent(args, "--session")) {
      return { error: "campaign commands act only on the injected Orchestrator session and do not accept --session" };
    }
    const groupIndex = args.indexOf("campaign");
    const verb = args[groupIndex + 1];
    const operand = (offset: number) => {
      const value = args[groupIndex + offset];
      return value && !value.startsWith("--") ? value : undefined;
    };
    const input = () => jsonObjectOption(args, "--input");
    if (verb === "allocate") {
      const body = input();
      return "error" in body ? body : { tool: "allocate_campaign_budget", input: body.value };
    }
    if (["review", "review-job", "review-jobs", "review-report"].includes(verb ?? "")) {
      return { error: REVIEW_JOBS_RETIRED_REASON };
    }
    if (verb === "plan") {
      const body = input();
      return "error" in body ? body : { tool: "record_campaign_plan", input: body.value };
    }
    // #4117: ask the campaign's owner to add a Project repository, read it, and carry out the approval.
    if (verb === "repository-addition") {
      const step = args[groupIndex + 2];
      if (step === "request") {
        const body = input();
        return "error" in body ? body : { tool: "request_campaign_repository_addition", input: body.value };
      }
      const occurrenceId = operand(3);
      if (step === "get" && occurrenceId) return { tool: "get_campaign_repository_addition", input: { occurrenceId } };
      const resourceDigest = option(args, "--digest");
      if (step === "execute" && occurrenceId && resourceDigest) {
        return { tool: "execute_campaign_repository_addition", input: { occurrenceId, resourceDigest } };
      }
      return { error: "use campaign repository-addition request --input <json>, campaign repository-addition get <occurrence-id>, " +
        "or campaign repository-addition execute <occurrence-id> --digest <digest>" };
    }
    if (verb === "update-item" && operand(2)) {
      const body = input();
      return "error" in body ? body : { tool: "update_campaign_work_item", input: { ...body.value, workItemId: operand(2) } };
    }
    if (verb === "deliver" && operand(2)) {
      const body = input();
      return "error" in body ? body : { tool: "record_campaign_work_item_delivery", input: { ...body.value, workItemId: operand(2) } };
    }
    if (verb === "assign" && operand(2) && operand(3)) {
      return { tool: "assign_campaign_work_item", input: { workItemId: operand(2), childSessionId: operand(3) } };
    }
    if (verb === "adjudicate" && operand(2)) {
      const body = input();
      return "error" in body ? body : {
        tool: "adjudicate_campaign_recommendation",
        input: { ...body.value, recommendationId: operand(2) },
      };
    }
    if (verb === "work-items") {
      const query: Record<string, unknown> = {};
      for (const [name, key] of [["--item", "workItemId"], ["--cursor", "cursor"], ["--origin", "origin"],
        ["--state", "state"], ["--sort", "sort"]] as const) {
        const value = option(args, name);
        if (optionPresent(args, name) && (value === undefined || value.startsWith("--"))) return { error: `${name} requires a value` };
        if (value !== undefined) query[key] = value;
      }
      if (optionPresent(args, "--limit")) {
        const limit = numeric(option(args, "--limit"));
        if (limit === undefined) return { error: "--limit requires a number" };
        query.limit = limit;
      }
      if (flag(args, "--recommendations")) query.includeRecommendations = true;
      return { tool: "get_campaign_work_items", input: query };
    }
    return { error: "use campaign plan, update-item, deliver, assign, adjudicate, or work-items; see wollipog help campaign" };
  }
  // Like artifact, this group reads only its fixed leading words. Keeping its JSON value options
  // out of the shared positional-option set ensures an unrelated command cannot become valid just
  // because it happens to include --snapshot or --action.
  if (["decision", "decisions", "workflow-decision", "workflow-decisions"].includes(words[0] ?? "")) {
    const groupIndex = args.findIndex((arg) =>
      ["decision", "decisions", "workflow-decision", "workflow-decisions"].includes(arg));
    const verb = args[groupIndex + 1];
    const occurrenceId = args[groupIndex + 2];
    if (optionPresent(args, "--session") && verb !== "get" && verb !== "list" && verb !== "withdraw" && verb !== "retire" && verb !== "hand-to-owner") {
      return { error: "decision commands act only on the injected session and do not accept --session" };
    }
    if (optionPresent(args, "--body-file") && verb !== "request" && verb !== "consume") {
      return { error: "only decision request and decision consume accept --body-file" };
    }
    if (verb === "owner-operation") {
      const slot = numeric(option(args, "--slot"));
      const nonce = numeric(option(args, "--nonce"));
      if (!slot || !nonce) return { error: "decision owner-operation requires --slot and --nonce" };
      const plan = optionPresent(args, "--plan") ? jsonObjectOption(args, "--plan") : undefined;
      if (plan && "error" in plan) return plan;
      const delegate = option(args, "--delegate");
      if (optionPresent(args, "--delegate") && (!plan || !delegate)) return { error: "--delegate needs a child ID and --plan" };
      return { tool: "request_owner_operation", input: { slot, nonce, ...(plan ? { plan: plan.value } : {}),
        ...(delegate ? { delegate } : {}), ...(flag(args, "--reconcile") ? { reconcile: true } : {}) } };
    }
    if (verb === "ask-owner") {
      const input: Record<string, unknown> = {};
      for (const [optionName, key] of [["--request-id", "requestId"], ["--resource-key", "resourceKey"], ["--question", "question"]] as const) {
        const value = option(args, optionName);
        if (!value || value.startsWith("--")) return { error: `decision ask-owner requires ${optionName}` };
        input[key] = value;
      }
      // An Owner Question (#4270) may suggest no options; an Owner Approval names its one action (v439).
      if (optionPresent(args, "--kind")) {
        const kind = option(args, "--kind");
        if (kind !== "question" && kind !== "approval") return { error: "--kind requires question or approval" };
        input.kind = kind;
      }
      const raw = option(args, "--options");
      if (input.kind === "question" && !optionPresent(args, "--options")) {
        input.options = [];
      } else {
        if (!raw || raw.startsWith("--")) return { error: "decision ask-owner requires --options as a JSON array" };
        try {
          input.options = JSON.parse(raw) as unknown;
        } catch {
          return { error: "--options must be valid JSON" };
        }
      }
      if (!Array.isArray(input.options)) return { error: "--options requires a JSON array of {optionId, label, description?}" };
      for (const [optionName, key] of [["--recommended", "recommendedOptionId"], ["--material", "material"]] as const) {
        if (!optionPresent(args, optionName)) continue;
        const value = option(args, optionName);
        if (!value || value.startsWith("--")) return { error: `${optionName} requires a value` };
        input[key] = value;
      }
      return { tool: "request_owner_decision", input };
    }
    if (verb === "hand-to-owner") {
      if (!occurrenceId || occurrenceId.startsWith("--")) {
        return { error: "decision hand-to-owner requires an occurrence id" };
      }
      const reason = option(args, "--reason");
      if (!reason || reason.startsWith("--") || !reason.trim()) return { error: "decision hand-to-owner requires --reason" };
      const sessionId = option(args, "--session");
      if (optionPresent(args, "--session") && (!sessionId || sessionId.startsWith("--"))) {
        return { error: "--session requires a session id" };
      }
      return { tool: "hand_workflow_decision_to_owner", input: { occurrenceId, reason, ...(sessionId ? { sessionId } : {}) } };
    }
    if (verb === "request") {
      const requestId = option(args, "--request-id");
      const resourceKey = option(args, "--resource-key");
      if (!requestId || requestId.startsWith("--")) return { error: "decision request requires --request-id" };
      if (!resourceKey || resourceKey.startsWith("--")) return { error: "decision request requires --resource-key" };
      const snapshot = decisionSnapshotOption(args);
      if ("error" in snapshot) return snapshot;
      // #4137: the rule that keeps this gate for a person, given as both its source and its quote.
      const hasSource = optionPresent(args, "--owner-rule-source");
      const hasQuote = optionPresent(args, "--owner-rule-quote");
      if (hasSource && !hasQuote) return { error: "--owner-rule-source requires --owner-rule-quote" };
      if (hasQuote && !hasSource) return { error: "--owner-rule-quote requires --owner-rule-source" };
      const source = option(args, "--owner-rule-source");
      const quote = option(args, "--owner-rule-quote");
      if (hasSource && (!source || source.startsWith("--"))) return { error: "--owner-rule-source requires a file path" };
      if (hasQuote && (!quote || quote.startsWith("--"))) return { error: "--owner-rule-quote requires the quoted requirement" };
      return {
        tool: "request_workflow_decision",
        input: { requestId, resourceKey, resourceSnapshot: snapshot.value,
          ...(hasSource ? { ownerRule: { source, quote } } : {}) },
        ...(snapshot.bodyFileSha256 ? { bodyFileSha256: snapshot.bodyFileSha256 } : {}),
      };
    }
    if (verb === "get") {
      const sessionId = option(args, "--session");
      if (optionPresent(args, "--session") && (!sessionId || sessionId.startsWith("--"))) {
        return { error: "--session requires a session id" };
      }
      return occurrenceId && !occurrenceId.startsWith("--")
        ? { tool: "get_workflow_decision", input: { occurrenceId, ...(sessionId ? { sessionId } : {}) } }
        : { error: "decision get requires an occurrence id" };
    }
    if (verb === "list") {
      if (positional(args.slice(groupIndex), ["--cursor"]).length !== 2) {
        return { error: "decision list does not accept an occurrence id; use decision get <occurrence-id>" };
      }
      const input: Record<string, unknown> = {};
      for (const [optionName, key] of [["--session", "sessionId"], ["--cursor", "cursor"]] as const) {
        if (!optionPresent(args, optionName)) continue;
        const value = option(args, optionName);
        if (!value || value.startsWith("--")) return { error: `${optionName} requires a value` };
        input[key] = value;
      }
      if (optionPresent(args, "--limit")) {
        const limit = numeric(option(args, "--limit"));
        if (!Number.isInteger(limit) || limit! < 1 || limit! > 100) return { error: "--limit requires an integer from 1 to 100" };
        input.limit = limit;
      }
      return { tool: "list_workflow_decisions", input };
    }
    if (verb === "consume") {
      if (!occurrenceId || occurrenceId.startsWith("--")) {
        return { error: "decision consume requires an occurrence id" };
      }
      const snapshot = decisionSnapshotOption(args);
      if ("error" in snapshot) return snapshot;
      let action: Record<string, unknown> | undefined;
      if (optionPresent(args, "--action")) {
        const parsedAction = jsonObjectOption(args, "--action");
        if ("error" in parsedAction) return parsedAction;
        action = parsedAction.value;
      }
      return {
        tool: "consume_workflow_decision",
        input: { occurrenceId, resourceSnapshot: snapshot.value, ...(action ? { action } : {}) },
      };
    }
    if (verb === "reconcile") {
      if (!occurrenceId || occurrenceId.startsWith("--")) {
        return { error: "decision reconcile requires an occurrence id" };
      }
      if (optionPresent(args, "--action")) {
        return { error: "decision reconcile does not accept --action" };
      }
      if (args.some((arg) => arg.startsWith("--external-merge="))) {
        return { error: "decision reconcile --external-merge does not accept a value" };
      }
      const snapshot = jsonObjectOption(args, "--snapshot");
      if ("error" in snapshot) return snapshot;
      return {
        tool: "reconcile_workflow_decision",
        input: { occurrenceId, resourceSnapshot: snapshot.value,
          ...(flag(args, "--external-merge") ? { externalMerge: true } : {}) },
      };
    }
    if (verb === "execute") {
      if (!occurrenceId || occurrenceId.startsWith("--")) {
        return { error: "decision execute requires an occurrence id" };
      }
      const resourceDigest = option(args, "--resource-digest");
      if (!resourceDigest || !/^[0-9a-f]{64}$/u.test(resourceDigest)) {
        return { error: "decision execute requires --resource-digest <64 hex characters>" };
      }
      return { tool: "execute_workflow_decision", input: { occurrenceId, resourceDigest } };
    }
    if (verb === "withdraw" || verb === "retire") {
      if (!occurrenceId || occurrenceId.startsWith("--")) {
        return { error: `decision ${verb} requires an occurrence id` };
      }
      const reason = option(args, "--reason");
      if (!reason || reason.startsWith("--") || !reason.trim()) return { error: `decision ${verb} requires --reason` };
      const sessionId = option(args, "--session");
      if (optionPresent(args, "--session") && (!sessionId || sessionId.startsWith("--"))) {
        return { error: "--session requires a session id" };
      }
      return {
        tool: verb === "retire" ? "retire_workflow_decision" : "withdraw_workflow_decision",
        input: { occurrenceId, reason, ...(sessionId ? { sessionId } : {}) },
      };
    }
    return { error: decisionHelp() };
  }
  // Only the group and verb are read positionally, so --file and --name are deliberately not added
  // to the shared value-option set: doing so would change how every other command counts its words.
  if (words[0] === "artifact" || words[0] === "artifacts") {
    if (words[1] !== "attach") return { error: artifactHelp() };
    const file = option(args, "--file");
    if (!file) return { error: "artifact attach requires --file" };
    const sessionId = option(args, "--session");
    const name = option(args, "--name");
    return {
      tool: "attach_session_artifact",
      input: {
        // The tool requires an absolute path because the MCP server's working directory is not the
        // agent's. Here the working directory IS the caller's, so a relative path means what it says.
        path: resolvePath(file),
        ...(name ? { name } : {}),
        ...(sessionId ? { sessionId } : {}),
      },
    };
  }
  if (words[0] === "branch" && words[1] === "create-temporary") {
    if (optionPresent(args, "--session")) return { error: "temporary branch creation acts only on the injected member session" };
    const requestId = option(args, "--request-id"), branch = option(args, "--branch"), headSha = option(args, "--head");
    if (!requestId || !branch || !headSha) return { error: "branch create-temporary requires --request-id, --branch and --head" };
    return { tool: "create_temporary_branch", input: { requestId, branch, headSha } };
  }
  if (words[0] === "worktree" || words[0] === "worktrees") {
    const verb = words[1];
    const sessionId = option(args, "--session");
    if (verb === "create") {
      const branch = option(args, "--branch");
      if (!branch) return { error: "worktree create requires --branch" };
      return {
        tool: "create_worktree",
        input: {
          ...(sessionId ? { sessionId } : {}),
          branch,
          ...((option(args, "--base") ?? option(args, "--base-ref"))
            ? { baseRef: option(args, "--base") ?? option(args, "--base-ref") }
            : {}),
        },
      };
    }
    if (verb === "delete-refs") {
      if (sessionId) return { error: "worktree delete-refs acts only on the injected session and does not accept --session" };
      const refs: Array<{ ref: string; oldOid: string }> = [];
      for (const value of options(args, "--ref")) {
        const separator = value.lastIndexOf("=");
        if (separator <= 0 || separator === value.length - 1) {
          return { error: "each --ref must be <ref>=<expected-object-id>" };
        }
        refs.push({ ref: value.slice(0, separator), oldOid: value.slice(separator + 1) });
      }
      if (!refs.length) return { error: "worktree delete-refs requires at least one --ref <ref>=<expected-object-id>" };
      const path = option(args, "--path");
      return { tool: "delete_worktree_refs", input: { ...(path ? { path } : {}), refs } };
    }
    if (verb === "attach" || verb === "select" || verb === "discard") {
      const path = option(args, "--path");
      if (!path) return { error: `worktree ${verb} requires --path` };
      return {
        tool: verb === "attach"
          ? "attach_worktree"
          : verb === "select" ? "select_worktree" : "discard_worktree",
        input: { ...(sessionId ? { sessionId } : {}), path },
      };
    }
    return { error: worktreeHelp() };
  }
  if (words[0] === "review" && words[1] === "session") {
    if (optionPresent(args, "--session")) return { error: "review commands act only on the injected session and do not accept --session" };
    const verb = words[2];
    if (verb === "run") {
      const repository = option(args, "--repo");
      const number = option(args, "--pr");
      const headSha = option(args, "--head");
      const briefFile = option(args, "--brief-file");
      if (!repository || !number || !/^[1-9][0-9]*$/u.test(number) || !headSha || !briefFile || briefFile.startsWith("--")) {
        return { error: "review session run requires --repo <owner/name or GitLab host/group/project>, --pr <number or merge request IID>, --head <sha> and --brief-file <path>" };
      }
      let brief: string;
      try { brief = readFileSync(resolvePath(briefFile), "utf8"); }
      catch (error) { return { error: `could not read the brief: ${(error as Error).message}` }; }
      const recoveryOccurrenceId = option(args, "--recovery-occurrence-id");
      if (optionPresent(args, "--recovery-occurrence-id") && (!recoveryOccurrenceId?.trim() || recoveryOccurrenceId.startsWith("--"))) {
        return { error: "--recovery-occurrence-id needs the approved review_attempt_recovery occurrence" };
      }
      const fullReason = option(args, "--full-reason");
      if (optionPresent(args, "--full-reason") && (!fullReason?.trim() || fullReason.startsWith("--"))) {
        return { error: "review session run --full-reason needs text" };
      }
      const mode = option(args, "--mode");
      if (mode !== undefined && mode !== "contributor") return { error: "review session run --mode must be contributor" };
      const harness = option(args, "--reviewer");
      const model = option(args, "--model");
      const effort = option(args, "--effort");
      if ((harness || model || effort) && (mode !== "contributor" || !["codex", "claude-code"].includes(harness ?? "") || !model || !effort)) {
        return { error: "explicit review selection requires --mode contributor --reviewer codex|claude-code --model <model> --effort <effort>" };
      }
      return { tool: "request_review_session", input: { repository, number: Number(number), headSha, brief,
        ...(mode ? { mode } : {}), ...(harness ? { reviewer: { harness, model, effort } } : {}), ...(recoveryOccurrenceId ? { recoveryOccurrenceId } : {}), ...(fullReason ? { fullReason } : {}) } };
    }
    if ((verb === "get" || verb === "cancel") && words[3]) {
      return { tool: verb === "get" ? "get_review_session" : "cancel_review_session", input: { reviewSessionId: words[3] } };
    }
    if (verb === "list") {
      return { tool: "list_review_sessions", input: { limit: numeric(option(args, "--limit")), afterReviewSessionId: option(args, "--cursor") } };
    }
    return { error: reviewHelp() };
  }
  if (words[0] === "review") {
    if (optionPresent(args, "--session")) return { error: "review commands act only on the injected session and do not accept --session" };
    const verb = words[1];
    if (["run", "get", "list", "cancel"].includes(verb ?? "")) return { error: REVIEW_JOBS_RETIRED_REASON };
    return { error: reviewHelp() };
  }
  if (words[0] !== "session" && words[0] !== "sessions") return { error: usage() };
  const verb = words[1];
  switch (verb) {
    case "list":
      return { tool: "list_sessions", input: { archived: flag(args, "--archived") } };
    case "get":
      return words[2] ? { tool: "get_session", input: { sessionId: words[2] } } : { error: "session get requires an id" };
    case "events": {
      if (!words[2]) return { error: "session events requires an id" };
      // The epoch fences a cursor against a replaced history; dropping a malformed one would silently
      // turn a pinned read into an unpinned one.
      const eventEpoch = option(args, "--event-epoch");
      if (optionPresent(args, "--event-epoch") &&
          (eventEpoch === undefined || !/^\d+$/.test(eventEpoch) || !Number.isSafeInteger(Number(eventEpoch)))) {
        return { error: "session events --event-epoch requires a non-negative integer" };
      }
      return {
        tool: "get_session_events",
        input: {
          sessionId: words[2],
          after: numeric(option(args, "--after")),
          limit: numeric(option(args, "--limit")),
          eventEpoch: numeric(eventEpoch),
        },
      };
    }
    case "capabilities": {
      const runnerId = option(args, "--runner");
      const agentId = option(args, "--agent");
      if (!runnerId || !agentId) return { error: "session capabilities requires --runner and --agent" };
      const offset = option(args, "--offset");
      const limit = option(args, "--limit");
      for (const [name, value] of [["--offset", offset], ["--limit", limit]] as const) {
        if (optionPresent(args, name) &&
            (value === undefined || !value.trim() || value.startsWith("--") || !Number.isFinite(Number(value)))) {
          return { error: `session capabilities ${name} requires a number` };
        }
      }
      const modelId = option(args, "--model");
      if (optionPresent(args, "--model") &&
          (modelId === undefined || !modelId.trim() || modelId.startsWith("--"))) {
        return { error: "session capabilities --model requires a non-empty value" };
      }
      if (modelId !== undefined &&
          (optionPresent(args, "--offset") || optionPresent(args, "--limit") || flag(args, "--include-hidden"))) {
        return { error: "session capabilities --model cannot be combined with --offset, --limit, or --include-hidden" };
      }
      return {
        tool: "get_agent_capabilities",
        input: {
          runnerId,
          agentId,
          offset: numeric(offset),
          limit: numeric(limit),
          includeHidden: flag(args, "--include-hidden"),
          modelId,
        },
      };
    }
    case "create": {
      const runnerId = option(args, "--runner");
      const agentId = option(args, "--agent");
      if (!runnerId || !agentId) return { error: "session create requires --runner and --agent" };
      const effort = option(args, "--effort");
      const effortRequested = args.some((arg) => arg === "--effort" || arg.startsWith("--effort="));
      if (effortRequested && (!effort?.trim() || effort.startsWith("--"))) {
        return { error: "session create --effort requires a non-empty value" };
      }
      const campaignWorkItemId = option(args, "--work-item");
      if (optionPresent(args, "--work-item") && (!campaignWorkItemId?.trim() || campaignWorkItemId.startsWith("--"))) {
        return { error: "session create --work-item requires a campaign work item ID" };
      }
      const providerAccountId = option(args, "--provider-account");
      if (optionPresent(args, "--provider-account") && (!providerAccountId?.trim() || providerAccountId.startsWith("--"))) {
        return { error: "session create --provider-account requires an account reference from session accounts" };
      }
      return {
        tool: "create_session",
        input: {
          runnerId,
          agentId,
          workspaceId: option(args, "--workspace"),
          workspacePath: option(args, "--path"),
          prompt: option(args, "--prompt"),
          title: option(args, "--title"),
          model: option(args, "--model"),
          effort,
          permissionMode: option(args, "--permission-mode"),
          useWorktree: flag(args, "--worktree"),
          costBudgetUsd: numeric(option(args, "--cost-budget")),
          maxToolCalls: numeric(option(args, "--max-tool-calls")),
          maxChildSessions: numeric(option(args, "--max-child-sessions")),
          campaignWorkItemId,
          providerAccountId,
        },
      };
    }
    case "accounts": {
      const runnerId = option(args, "--runner");
      const agentId = option(args, "--agent");
      if (!runnerId || !agentId) return { error: "session accounts requires --runner and --agent" };
      return { tool: "get_provider_account_selection", input: { runnerId, agentId, workspaceId: option(args, "--workspace"), model: option(args, "--model") } };
    }
    case "prompt":
      return words[2] && words.slice(3).join(" ").trim()
        ? { tool: "prompt_session", input: { sessionId: words[2], text: words.slice(3).join(" ") } }
        : { error: "session prompt requires an id and text" };
    case "handoff-result": {
      const revision = option(args, "--revision");
      return words[2] && revision
        ? { tool: "handoff_session_result", input: { sessionId: words[2], revision } }
        : { error: "session handoff-result requires an id and --revision" };
    }
    case "steering":
      return words[2]
        ? { tool: "list_steering_attempts", input: { sessionId: words[2] } }
        : { error: "session steering requires a session id" };
    case "steering-get":
      return words[2] && words[3]
        ? { tool: "get_steering_attempt", input: { sessionId: words[2], submissionId: words[3] } }
        : { error: "session steering-get requires a session id and submission id" };
    case "resolve-steering":
      return words[2] && words[3] && (words[4] === "queue_again" || words[4] === "dismiss")
        ? { tool: "resolve_steering_attempt", input: { sessionId: words[2], submissionId: words[3], action: words[4] } }
        : { error: "session resolve-steering requires a session id, submission id, and queue_again or dismiss" };
    case "wait":
      return words[2]
        ? {
            tool: "wait_session",
            input: {
              sessionId: words[2],
              states: (option(args, "--for") ?? "input_required,completed,failed,stopped").split(",").filter(Boolean),
              timeoutMs: numeric(option(args, "--timeout")),
              intervalMs: numeric(option(args, "--interval")),
              ...(flag(args, "--full") ? { fullMetadata: true } : {}),
            },
          }
        : { error: "session wait requires an id" };
    case "stop":
      return words[2] ? { tool: "stop_session", input: { sessionId: words[2] } } : { error: "session stop requires an id" };
    case "stop-job":
      return words[2] && words[3]
        ? { tool: "stop_background_job", input: { sessionId: words[2], jobId: words[3] } }
        : { error: "session stop-job requires a session id and a job id" };
    case "release-hold":
      return words[2] && words[3]
        ? { tool: "release_queue_hold", input: { sessionId: words[2], holdId: words[3] } }
        : { error: "session release-hold requires a session id and a hold id" };
    case "restart":
      return words[2] ? { tool: "restart_session", input: { sessionId: words[2] } } : { error: "session restart requires an id" };
    case "archive":
      return words[2] ? { tool: "archive_session", input: { sessionId: words[2] } } : { error: "session archive requires an id" };
    case "unarchive":
      return words[2] ? { tool: "unarchive_session", input: { sessionId: words[2] } } : { error: "session unarchive requires an id" };
    case "guardrails":
      return words[2]
        ? {
            tool: "set_guardrails",
            input: {
              sessionId: words[2],
              costBudgetUsd: numeric(option(args, "--cost-budget")),
              maxToolCalls: numeric(option(args, "--max-tool-calls")),
              maxChildSessions: numeric(option(args, "--max-child-sessions")),
            },
          }
        : { error: "session guardrails requires an id" };
    default:
      return { error: sessionHelp() };
  }
}

function payload(result: ToolResult): unknown {
  const raw = result.content[0]?.text ?? "";
  try { return JSON.parse(raw); } catch { return { error: raw }; }
}

async function compatible(
  fetchImpl: McpFetch,
  cpUrl: string,
  requiredProtocol: number,
  token: string,
  sessionId: string,
): Promise<{ error: string | null; protocolVersion?: number }> {
  try {
    const headers: Record<string, string> = { authorization: `Bearer ${token}` };
    if (sessionId) headers[WOLLIPOG_AGENT_ACTOR_SESSION_HEADER] = sessionId;
    let response = await fetchImpl(`${cpUrl}/api/compatibility`, {
      method: "GET",
      headers,
      // Longer than the runner relay's 10-second credential-acknowledgement wait, so its named
      // failure reaches the caller instead of this timeout's bare abort (#1841).
      signal: AbortSignal.timeout(15_000),
    });
    // Protocol v100-v102 dogfood control planes predate the authenticated route but still expose
    // the version on their public health response. Released pre-v100 peers never receive this CLI.
    if (response.status === 404) {
      response = await fetchImpl(`${cpUrl}/healthz`, {
        method: "GET",
        signal: AbortSignal.timeout(10_000),
      });
    }
    if (!response.ok) {
      let detail = "";
      try {
        const body = JSON.parse(await response.text()) as { error?: unknown };
        if (typeof body.error === "string") detail = `: ${body.error}`;
      } catch { /* Keep the status alone when the body is not a JSON error. */ }
      if (response.status === 401 && sessionId) detail = `: ${sessionCredentialRefusal(detail.replace(/^: /u, ""))}`;
      return { error: `control plane compatibility check failed: HTTP ${response.status}${detail}` };
    }
    const body = JSON.parse(await response.text()) as { protocolVersion?: unknown };
    if (typeof body.protocolVersion !== "number" || body.protocolVersion < requiredProtocol) {
      return {
        error: `control plane protocol v${String(body.protocolVersion ?? "unknown")} is incompatible; this Wollipog CLI command requires v${requiredProtocol}`,
      };
    }
    return { error: null, protocolVersion: body.protocolVersion };
  } catch (error) {
    return { error: `control plane compatibility check failed: ${(error as Error).message}${sandboxRefusalHint(error)}` };
  }
}

/** A provider sandbox without network access refuses every connect() with EPERM, loopback and
 * Unix sockets included (#3270). Name that cause and the path that still works, instead of leaving
 * a bare errno for the agent to puzzle over. */
function sandboxRefusalHint(error: unknown): string {
  const codes = [error, (error as { cause?: unknown } | null)?.cause]
    .map((candidate) => (candidate as NodeJS.ErrnoException | null | undefined)?.code);
  return codes.includes("EPERM")
    ? ". This command's sandbox blocks network and loopback connections, so the Wollipog CLI cannot reach the runner from here; use the wollipog MCP tools instead, or run the command outside the sandbox"
    : "";
}

/** Ask this session's runner about the turn running now, over the relay a sandboxed command can
 * still use. Without a relay, or from a runner that does not answer, the result is unknown. */
async function readCommandApproval(env: NodeJS.ProcessEnv): Promise<CommandApproval> {
  const key = readRelayKey(env);
  const endpoint = env[AGENT_CONTROL_RELAY_ENDPOINT_ENV];
  const fifo = env[AGENT_CONTROL_RELAY_FIFO_ENV];
  if (!key || !endpoint) return "unknown";
  const relay = fifo ? agentControlFifoRelayFetch(fifo, key) : agentControlRelayFetch(endpoint, key);
  // The relay carries only the path, so this host is never contacted.
  const response = await relay(`http://runner.invalid${COMMAND_APPROVAL_PATH}`, { signal: AbortSignal.timeout(5_000) });
  if (!response.ok) return "unknown";
  const { commandApproval } = JSON.parse(await response.text()) as { commandApproval?: unknown };
  return commandApproval === "available" || commandApproval === "unavailable" ? commandApproval : "unknown";
}

export async function runWollipogCli(
  argv: string[],
  env: NodeJS.ProcessEnv,
  io: { stdout: Write; stderr: Write } = {
    stdout: (text) => process.stdout.write(text),
    stderr: (text) => process.stderr.write(text),
  },
  fetchImpl: McpFetch = globalThis.fetch,
  hostAdminIo: HostAdminIo = { ...defaultHostAdminIo(), stdout: io.stdout, stderr: io.stderr },
): Promise<number> {
  const invocation = invocationArgs(argv);
  if (flag(invocation, "--version")) {
    io.stdout(`${VERSION} (protocol v${PROTOCOL_VERSION})\n`);
    return 0;
  }
  const help = resolveHelp(invocation);
  if (help) {
    const json = flag(invocation, "--json");
    (help.ok || json ? io.stdout : io.stderr)(help.ok || !json
      ? `${help.text}\n`
      : `${JSON.stringify({ error: help.text })}\n`);
    return help.ok ? 0 : 2;
  }
  const args = expandCommandAlias(invocation);
  const json = flag(args, "--json");
  if (args[0] === "profile-root") {
    return runProfileRootCli(args, defaultProfileRootCliHost(env), io);
  }
  // A known pair verb expands above. Refuse an incomplete or unknown alias before credential
  // discovery so even usage mistakes retain the host-administration fail-closed boundary.
  if (args[0] === "pair") {
    (json ? io.stdout : io.stderr)(json ? `${JSON.stringify({ error: pairHelp() })}\n` : `${pairHelp()}\n`);
    return 2;
  }
  // Host administration authenticates with the control plane's own protected local credential,
  // not a session or device token, so it branches before any session plumbing runs.
  if (positional(args)[0] === "admin") {
    if (positional(args).length === 1 || flag(args, "--help")) {
      (json ? io.stdout : io.stderr)(json ? `${JSON.stringify({ error: hostAdminUsage() })}\n` : `${hostAdminUsage()}\n`);
      return 2;
    }
    return runHostAdminCli(args, env, hostAdminIo, fetchImpl);
  }
  if (positional(args)[0] === "service") {
    if (positional(args).length === 1 || flag(args, "--help")) {
      (json ? io.stdout : io.stderr)(json ? `${JSON.stringify({ error: serviceUsage() })}\n` : `${serviceUsage()}\n`);
      return 2;
    }
    return runServiceCli(args, defaultServiceHost(fetchImpl), { ...defaultServiceIo(), stdout: io.stdout, stderr: io.stderr });
  }
  // Repository initialization is deliberately local and credential-free. It branches before
  // control-plane discovery and can only create the canonical file in the current Git checkout.
  if (positional(args)[0] === "init") {
    if (positional(args).length !== 1) {
      (json ? io.stdout : io.stderr)(json ? `${JSON.stringify({ error: initHelp() })}\n` : `${initHelp()}\n`);
      return 2;
    }
    return runWollipogInit(process.cwd(), json, io);
  }
  // Waiting on a pull request is local and read-only too: it reads GitHub through this machine's
  // `gh` login and never needs a session credential or the control plane.
  if (positional(args)[0] === "pr" && positional(args)[1] !== "park" && !flag(args, "--park")) return runPullRequestCli(args, json, io);
  // The preflight must observe this command's own boundary, so it runs here, not behind a tool. It
  // needs no credential: without an answer from the runner the approval route is unknown.
  if (args[0] === "browser") {
    const target = parseBrowserPreflightArgs(args);
    if ("error" in target) {
      (json ? io.stdout : io.stderr)(json ? `${JSON.stringify({ error: target.error })}\n` : `${target.error}\n`);
      return 2;
    }
    const report = await browserPreflight(target.ports, env, {
      platform: process.platform,
      networkNamespace: currentNetworkNamespace,
      connect: connectLoopback,
      readCommandApproval: () => readCommandApproval(env),
    });
    io.stdout(json ? `${JSON.stringify(report)}\n` : `${formatBrowserPreflight(report)}\n`);
    return report.outcome === "listening" ? 0 : 3;
  }
  const parsed = command(args);
  if ("error" in parsed) {
    (json ? io.stdout : io.stderr)(json ? `${JSON.stringify({ error: parsed.error })}\n` : `${parsed.error}\n`);
    return 2;
  }
  const cpUrl = (option(args, "--url") ?? env.WOLLIPOG_CONTROL_PLANE_URL ?? "").replace(/\/+$/, "");
  const sessionId = env.WOLLIPOG_SESSION_ID ?? "";
  const relayEndpoint = env[AGENT_CONTROL_RELAY_ENDPOINT_ENV];
  const explicitTokenFile = option(args, "--token-file");
  let activeFetch = fetchImpl;
  let token = "";
  try {
    if (explicitTokenFile) {
      token = readToken(env, explicitTokenFile);
    } else if (relayEndpoint || env[AGENT_CONTROL_RELAY_KEY_ENV] || env[AGENT_CONTROL_RELAY_KEY_FILE_ENV]) {
      const relayKey = readRelayKey(env);
      if (!relayEndpoint || !relayKey) throw new Error("incomplete runner relay configuration");
      // A shell command may run inside a provider sandbox that refuses every socket, so the CLI
      // takes the session's FIFO channel when the runner injected one (#3270). The MCP adapter
      // runs outside any provider sandbox and keeps the loopback relay.
      const fifoRelay = env[AGENT_CONTROL_RELAY_FIFO_ENV];
      activeFetch = fifoRelay
        ? agentControlFifoRelayFetch(fifoRelay, relayKey)
        : agentControlRelayFetch(relayEndpoint, relayKey);
    } else {
      token = readToken(env, option(args, "--token-file"));
    }
  } catch (error) {
    const message = `could not read Wollipog token: ${(error as Error).message}`;
    (json ? io.stdout : io.stderr)(json ? `${JSON.stringify({ error: message })}\n` : `${message}\n`);
    return 1;
  }
  if (!cpUrl || (!token && !relayEndpoint)) {
    const message = "WOLLIPOG_CONTROL_PLANE_URL and an injected runner relay or token are required";
    (json ? io.stdout : io.stderr)(json ? `${JSON.stringify({ error: message })}\n` : `${message}\n`);
    return 2;
  }
  const readinessError = token ? await waitForCredentialReady(env, token) : null;
  if (readinessError) {
    (json ? io.stdout : io.stderr)(json ? `${JSON.stringify({ error: readinessError })}\n` : `${readinessError}\n`);
    return 1;
  }
  const worktreeTools = new Set(["create_worktree", "attach_worktree", "select_worktree"]);
  const workflowDecisionTools = new Set([
    "request_workflow_decision", "get_workflow_decision", "consume_workflow_decision",
  ]);
  const requiredProtocol = parsed.tool === "get_provider_account_selection" ||
      (parsed.tool === "create_session" && typeof parsed.input.providerAccountId === "string")
    ? RUNNER_CAPABILITY_MIN_PROTOCOL.providerAccountAgentChoice
    : parsed.tool === "create_session" && typeof parsed.input.campaignWorkItemId === "string"
    ? RUNNER_CAPABILITY_MIN_PROTOCOL.campaignWorkItemAtCreation
    : parsed.tool === "create_session" && typeof parsed.input.effort === "string"
    ? RUNNER_CAPABILITY_MIN_PROTOCOL.sessionAgentControlReasoningEffort
    : parsed.tool === "list_workflow_decisions" || (parsed.tool === "get_workflow_decision" &&
      typeof parsed.input.sessionId === "string" && parsed.input.sessionId !== sessionId)
    ? RUNNER_CAPABILITY_MIN_PROTOCOL.descendantWorkflowDecisionInspection
    : parsed.tool === "create_temporary_branch"
    ? RUNNER_CAPABILITY_MIN_PROTOCOL.temporaryBranchReceipts
    : parsed.tool === "discard_worktree"
    ? RUNNER_CAPABILITY_MIN_PROTOCOL.sessionWorktreeRetirement
    : parsed.tool === "delete_worktree_refs"
    ? RUNNER_CAPABILITY_MIN_PROTOCOL.sessionWorktreeRefDeletion
    : parsed.tool === "attach_session_artifact"
    ? RUNNER_CAPABILITY_MIN_PROTOCOL.sessionArtifactFileAttach
    : parsed.tool === "reconcile_workflow_decision"
    ? parsed.input.externalMerge === true ? RUNNER_CAPABILITY_MIN_PROTOCOL.workflowDecisionExternalMergeReconciliation
      : RUNNER_CAPABILITY_MIN_PROTOCOL.workflowDecisionActionReconciliation
    : parsed.tool === "retire_workflow_decision"
    ? RUNNER_CAPABILITY_MIN_PROTOCOL.workflowDecisionRetirement
    : parsed.tool === "withdraw_workflow_decision"
    ? RUNNER_CAPABILITY_MIN_PROTOCOL.workflowDecisionWithdrawal
    : parsed.tool === "execute_workflow_decision"
    ? RUNNER_CAPABILITY_MIN_PROTOCOL.forgeDecisionActions
    : parsed.tool === "request_owner_operation" && parsed.input.plan ? RUNNER_CAPABILITY_MIN_PROTOCOL.runnerAdministration
    : parsed.tool === "request_owner_operation" ? RUNNER_CAPABILITY_MIN_PROTOCOL.ownerOperations
    : parsed.tool === "request_owner_decision" && env.WOLLIPOG_PERMISSION_PRESET !== "orchestrator"
    ? RUNNER_CAPABILITY_MIN_PROTOCOL.standaloneOwnerDecisions
    : parsed.tool === "request_owner_decision" && parsed.input.kind === "question"
    ? RUNNER_CAPABILITY_MIN_PROTOCOL.ownerQuestions
    : parsed.tool === "request_owner_decision" || parsed.tool === "hand_workflow_decision_to_owner"
    ? RUNNER_CAPABILITY_MIN_PROTOCOL.ownerDecisions
    : ["request_campaign_repository_addition", "get_campaign_repository_addition", "execute_campaign_repository_addition"].includes(parsed.tool)
    ? RUNNER_CAPABILITY_MIN_PROTOCOL.campaignRepositoryAddition
    : parsed.tool === "request_workflow_decision" &&
      (parsed.input.resourceSnapshot as { category?: string; kind?: string } | undefined)?.category === "implementation_question" &&
      (parsed.input.resourceSnapshot as { kind?: string }).kind === "question"
    ? RUNNER_CAPABILITY_MIN_PROTOCOL.childQuestions
    : parsed.tool === "request_workflow_decision" && parsed.input.ownerRule !== undefined
    ? RUNNER_CAPABILITY_MIN_PROTOCOL.workflowDecisionOwnerRule
    : ["get_campaign_issue_scope", "request_campaign_issue_scope_change"].includes(parsed.tool)
    ? RUNNER_CAPABILITY_MIN_PROTOCOL.campaignIssueScopeChanges
    : ["request_github_issue_closure", "close_github_issue"].includes(parsed.tool)
    ? env.WOLLIPOG_PERMISSION_PRESET === "orchestrator"
      ? RUNNER_CAPABILITY_MIN_PROTOCOL.orchestratorIssueClosure
      : RUNNER_CAPABILITY_MIN_PROTOCOL.standaloneOwnerDecisions
    : parsed.tool === "allocate_campaign_budget"
    ? RUNNER_CAPABILITY_MIN_PROTOCOL.campaignBudgetAdmission
    : parsed.tool === "request_review_session" && parsed.input.mode === "contributor"
    ? RUNNER_CAPABILITY_MIN_PROTOCOL.contributorReviews
    : ["request_review_session", "get_review_session", "list_review_sessions", "cancel_review_session"].includes(parsed.tool)
    ? RUNNER_CAPABILITY_MIN_PROTOCOL.reviewSession
    : parsed.tool === "record_campaign_work_item_delivery"
    ? RUNNER_CAPABILITY_MIN_PROTOCOL.campaignHandoffs
    : ["record_campaign_plan", "update_campaign_work_item", "assign_campaign_work_item",
      "adjudicate_campaign_recommendation", "get_campaign_work_items"].includes(parsed.tool)
    ? RUNNER_CAPABILITY_MIN_PROTOCOL.campaignWorkLedger
    : workflowDecisionTools.has(parsed.tool)
    ? RUNNER_CAPABILITY_MIN_PROTOCOL.typedWorkflowDecisionDelegation
    : worktreeTools.has(parsed.tool)
      ? RUNNER_CAPABILITY_MIN_PROTOCOL.sessionWorktrees
      : RUNNER_CAPABILITY_MIN_PROTOCOL.sessionAgentControl;
  const compatibility = await compatible(activeFetch, cpUrl, requiredProtocol, token, sessionId);
  if (compatibility.error) {
    (json ? io.stdout : io.stderr)(json ? `${JSON.stringify({ error: compatibility.error })}\n` : `${compatibility.error}\n`);
    return 1;
  }
  const result = await executeManagerTool(parsed.tool, parsed.input, {
    fetch: activeFetch,
    cpUrl,
    selfSessionId: sessionId,
    token,
    actorHeader: sessionId ? WOLLIPOG_AGENT_ACTOR_SESSION_HEADER : null,
    orchestrator: env.WOLLIPOG_PERMISSION_PRESET === "orchestrator",
    uiEvidenceReviewer: env.WOLLIPOG_PERMISSION_PRESET === UI_EVIDENCE_REVIEWER_PRESET,
    controlPlaneProtocolVersion: compatibility.protocolVersion,
  });
  let data = payload(result);
  // #2380: a request from a file knows what it meant to store, so a difference is a failure here
  // instead of something the requester has to notice. The decision exists, so it stays in the result.
  const bodyDiffers = !result.isError && parsed.bodyFileSha256 !== undefined &&
    (data as { storedBody?: { sha256?: string } }).storedBody?.sha256 !== parsed.bodyFileSha256;
  if (bodyDiffers) {
    data = { error: "The stored body differs from --body-file. Do not rely on an approval of this decision; withdraw it.",
      bodyFileSha256: parsed.bodyFileSha256, ...(data as Record<string, unknown>) };
  }
  if (json) io.stdout(`${JSON.stringify(data)}\n`);
  else io.stdout(`${JSON.stringify(data, null, 2)}\n`);
  if (result.isError || bodyDiffers) return 1;
  // `session wait` exits like `pr wait`: 124 when the timeout elapsed first, so scripts can tell
  // an unreached state from success without parsing the summary (#3269).
  return parsed.tool === "wait_session" && (data as { outcome?: unknown }).outcome === "timeout" ? 124 : 0;
}

export async function runAgentControlMcp(env: NodeJS.ProcessEnv): Promise<void> {
  const cpUrl = (env.WOLLIPOG_CONTROL_PLANE_URL ?? "").replace(/\/+$/, "");
  const selfSessionId = env.WOLLIPOG_SESSION_ID ?? "";
  const relayEndpoint = env[AGENT_CONTROL_RELAY_ENDPOINT_ENV];
  let fetchImpl: McpFetch = globalThis.fetch;
  let token = "";
  try {
    const relayKey = readRelayKey(env);
    if (relayEndpoint || relayKey) {
      if (!relayEndpoint || !relayKey) throw new Error("incomplete runner relay configuration");
      fetchImpl = agentControlRelayFetch(relayEndpoint, relayKey);
    } else {
      token = readToken(env);
    }
  } catch (error) {
    console.error(`[wollipog-mcp] could not read session token: ${(error as Error).message}`);
    process.exit(1);
  }
  if (!cpUrl || !selfSessionId || (!token && !relayEndpoint)) {
    console.error("[wollipog-mcp] session URL, id, and runner relay or token file are required");
    process.exit(1);
  }
  if (!relayEndpoint) {
    const transportFetch = fetchImpl;
    let unavailable = false;
    // MCP initialization, discovery, and ping are local. Keep the stdio connection alive
    // while re-registration is pending, and check the current credential on every HTTP
    // request so the same MCP process can recover after a runner reconnect or rotation.
    fetchImpl = async (url, init) => {
      let currentToken = "";
      try {
        currentToken = readToken(env);
      } catch {
        // Provisioning may temporarily replace the token file; retry without leaking paths.
      }
      if (!currentToken || !credentialReady(env, currentToken)) {
        if (!unavailable) console.error(JSON.stringify({
          event: "mcp_credential_pending", sessionId: selfSessionId, entryPoint: "mcp",
        }));
        unavailable = true;
        throw new Error("session credential is awaiting control-plane acknowledgment; retry this tool call after the runner reconnects");
      }
      if (unavailable) console.error(JSON.stringify({
        event: "mcp_credential_ready", sessionId: selfSessionId, entryPoint: "mcp",
      }));
      unavailable = false;
      return transportFetch(url, { ...init, headers: { ...init?.headers, authorization: `Bearer ${currentToken}` } });
    };
  }
  const deps: McpDeps = {
    fetch: fetchImpl,
    cpUrl,
    selfSessionId,
    token,
    actorHeader: WOLLIPOG_AGENT_ACTOR_SESSION_HEADER,
    orchestrator: env.WOLLIPOG_PERMISSION_PRESET === "orchestrator",
    uiEvidenceReviewer: env.WOLLIPOG_PERMISSION_PRESET === UI_EVIDENCE_REVIEWER_PRESET,
  };
  serveSessionManagementMcp(process.stdin, process.stdout, deps);
  process.stdin.on("end", () => process.exit(0));
  console.error(`[wollipog-mcp] serving session-scoped tools for ${selfSessionId}`);
}
