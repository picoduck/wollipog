/**
 * Pull request wait (#3081): block in the runner, not in the model, until a GitHub pull request's
 * required checks or its merge-queue entry reach an outcome, then return one bounded summary.
 *
 * Read-only, through this runner's existing `gh` login: one REST pair reads the base branch's
 * required checks (rulesets plus classic branch protection) and one GraphQL query per poll reads
 * the pull request. Nothing here merges, enqueues, retries, or writes anything.
 *
 * The same query reads the pull request's latest merge-queue timeline events, so a call that starts
 * after GitHub removed the current head's entry reports that removal (#3712) rather than the head's
 * own passing checks.
 *
 * Which checks are required comes from the base branch's rules, never from the job list: a
 * required check GitHub has not reported yet has no node at all, so it reads `pending`
 * (`reported: false`), never passing. A base with no required checks returns at once.
 */
import { campaignRepositoryLocation } from "@wollipog/protocol";
import { classifyGhFailure, githubRepository, type GhOutcome, type GhRunner } from "./campaign-forge-status.js";

export const PULL_REQUEST_WAIT_DEFAULT_TIMEOUT_MS = 240_000;
export const PULL_REQUEST_WAIT_MAX_TIMEOUT_MS = 10_800_000;
export const PULL_REQUEST_WAIT_DEFAULT_INTERVAL_MS = 30_000;
export const PULL_REQUEST_WAIT_MIN_INTERVAL_MS = 10_000;
export const PULL_REQUEST_WAIT_MAX_INTERVAL_MS = 600_000;

/** Contexts read per page, and pages read per commit. Past the last page a pass also needs GitHub's
 * own merge state to confirm it. */
const CONTEXTS_PER_COMMIT = 100;
const MAX_CONTEXT_PAGES = 10;
/** Skip admission adds at most one run list, ten check lookups and ten attempt job lists per poll.
 * Workflow identity can add one bounded list for each of the head and merge-group commits. */
const MAX_SKIP_PROVENANCE_CHECKS = 10;
const MAX_CACHED_SUITES = 2_000;
/** github.com's GitHub Actions app, as returned by checkSuite.app.databaseId. */
const ACTIONS_APP_ID = 15368;
const MAX_LISTED_CHECKS = 30;
const MAX_FAILED_JOBS = 20;
const MAX_NAME = 120;
const MAX_URL = 300;
const MAX_RETRY_DELAY_MS = 120_000;
/** Pause before confirming that a queue entry which vanished without a merge was really ejected. */
const EJECTION_CONFIRM_MS = 10_000;
/** Read grace for the merge gate's one-shot GitHub snapshot and the GitLab waiter. */
export const PULL_REQUEST_WAIT_READ_GRACE_MS = 20_000;
const BUDGET_SPENT: GhOutcome = { stdout: "", stderr: "the wait's time budget is spent", code: "ETIMEDOUT", timedOut: true };

export type PullRequestWaitOutcome =
  | "checks_passed"
  | "checks_failed"
  | "no_required_checks"
  | "merged"
  | "closed"
  | "queue_failed"
  | "queue_ejected"
  | "head_changed"
  | "timeout";

export type CheckState = "passed" | "failed" | "pending";

export interface RequiredCheckSummary {
  name: string;
  state: CheckState;
  /** False while GitHub has not reported the check on this commit; such a check is pending. */
  reported: boolean;
}

export interface FailedJob {
  name: string;
  required: boolean;
  conclusion: string;
  url?: string;
}

interface RunProvenance {
  runId: number;
  event: string;
  admission: "admitted" | "not_admitted" | "unknown";
}

export interface CommitChecksSummary {
  /** Actions runs behind the selected required checks, when available. */
  runs?: Array<RunProvenance & { name: string }>;
  sha: string;
  required: RequiredCheckSummary[];
  /** Checks outside the required set, counted. */
  other: { passed: number; failed: number; pending: number };
  failedJobs: FailedJob[];
  /** Set when a list was cut to its bound or GitHub had more contexts than one page. */
  truncated?: true;
}

export interface PullRequestWaitSummary {
  outcome: PullRequestWaitOutcome;
  repository: string;
  number: number;
  url: string;
  state: "open" | "closed" | "merged";
  merged: boolean;
  mergeCommitSha: string | null;
  isDraft: boolean;
  headSha: string;
  baseRef: string;
  defaultBranch: string | null;
  mergeStateStatus: string | null;
  /** Required check names from the base branch's rules; empty means none are required there.
   * Null when the rules were not read because the pull request had already merged, closed, or
   * moved to another head. */
  requiredCheckNames: string[] | null;
  checks: CommitChecksSummary;
  mergeQueue: null | {
    state: string;
    position: number | null;
    enqueuedAt: string | null;
    checks: CommitChecksSummary | null;
  };
  /** GitHub's latest removal of the current head from the merge queue, when no entry has replaced
   * it: `reason` is GitHub's own (for example `checks_timed_out`, `failed_checks`, `manual`). */
  mergeQueueRemoval: null | { reason: string | null; removedAt: string };
  waitedMs: number;
  polls: number;
  /** Number of polls that could not complete because of a retryable forge read. */
  transientErrorCount: number;
  /** The wait timed out before a fresh observation could resolve the outage. */
  forgeDegraded: boolean;
}

export interface PullRequestWaitInput {
  repository: string;
  number: number;
  /** The head the caller reviewed; a different head returns `head_changed`. */
  headSha?: string;
  timeoutMs?: number;
  intervalMs?: number;
  /** Also return when a check outside the required set fails on the head. A queued pull request
   * still waits for GitHub's own verdict on its entry. */
  returnOnAnyFailure?: boolean;
}

export interface PullRequestWaitDeps {
  gh: GhRunner;
  now?: () => number;
  sleep?: (milliseconds: number) => Promise<void>;
  signal?: AbortSignal;
  random?: () => number;
  /** Allow the merge-readiness gate's one-shot observation to finish without polling again. */
  readGraceMs?: number;
  /** Called after each complete, successful observation: the wait's progress signal (#1280). */
  onObservation?: () => void;
  /** Complete forge snapshot for durable watches; does not change wait outcomes. */
  onSnapshot?: (summary: PullRequestWaitSummary) => void;
}

export type PullRequestWaitResult =
  | { ok: true; summary: PullRequestWaitSummary }
  | { ok: false; error: string; transientErrorCount?: number; timeout?: PullRequestWaitWithoutObservation };

interface PullRequestWaitWithoutObservation {
  outcome: "timeout";
  repository: string;
  number: number;
  observation: null;
  waitedMs: number;
  polls: number;
  transientErrorCount: number;
  forgeDegraded: boolean;
}

const SHA = /^[0-9a-f]{40}$/u;
/** `mergeStateStatus` values under which GitHub has every required check reported and passing. */
const REQUIREMENTS_MET = new Set(["CLEAN", "HAS_HOOKS", "UNSTABLE"]);
const PASS_CONCLUSIONS = new Set(["SUCCESS", "NEUTRAL", "SKIPPED"]);

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

function clip(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

function httpsUrl(value: unknown): string | undefined {
  return typeof value === "string" && value.startsWith("https://") ? clip(value, MAX_URL) : undefined;
}

/** Parse `owner/name#123`, a github.com pull request URL, or a bare number plus a repository. */
export function parsePullRequestRef(
  pullRequest: unknown,
  repository: unknown,
): { repository: string; number: number } | { error: string } {
  let repo = typeof repository === "string" ? repository.trim() : undefined;
  let number: number | undefined;
  if (typeof pullRequest === "number") {
    number = pullRequest;
  } else if (typeof pullRequest === "string") {
    const text = pullRequest.trim();
    const url = /^https:\/\/github\.com\/([^/\s]+\/[^/\s]+)\/pull\/(\d+)(?:[/?#].*)?$/u.exec(text);
    const short = /^([^/\s#]+\/[^/\s#]+)#(\d+)$/u.exec(text);
    // GitLab (#3602): a merge request URL, or `<host>/group[/subgroup…]/project!<iid>`.
    const gitlabUrl = /^https:\/\/([^/\s?#@]+\/[^\s?#]+?)\/-\/merge_requests\/(\d+)(?:[/?#].*)?$/u.exec(text);
    const gitlabShort = /^([^/\s!]+(?:\/[^/\s!]+){2,})!(\d+)$/u.exec(text);
    const match = url ?? short ?? gitlabUrl ?? gitlabShort;
    if (match) {
      if (repo && repo.toLowerCase() !== match[1]!.toLowerCase()) {
        return { error: `pull request ${text} is not in repository ${repo}` };
      }
      repo = match[1]!;
      number = Number(match[2]);
    } else if (/^[#!]?\d+$/u.test(text)) {
      number = Number(text.replace(/^[#!]/u, ""));
    } else {
      return { error: "pullRequest must be a number, owner/name#number, a github.com pull request URL, " +
        "a GitLab merge request URL, or <gitlab-host>/group/project!number" };
    }
  } else {
    return { error: "pullRequest is required" };
  }
  if (!Number.isSafeInteger(number) || number! < 1) return { error: "pullRequest number must be a positive integer" };
  if (!repo) return { error: "repository (owner/name, or <gitlab-host>/group/project) is required when pullRequest is a bare number" };
  if (!githubRepository({ repository: repo, number: number! }) && campaignRepositoryLocation(repo)?.forge !== "gitlab") {
    return { error: `invalid repository: ${repo} (a GitHub owner/name, or a GitLab project with its host)` };
  }
  return { repository: repo, number: number! };
}

/** `gh api` reports an HTTP error as `gh: Not Found (HTTP 404)`, which the shared classifier would
 * read as a missing `gh`, so a status code is classified first. GitHub also answers a rate limit
 * with 403, so its wording is checked before the status. */
function failureReason(outcome: GhOutcome): string {
  const status = /\bHTTP (\d{3})\b/u.exec(outcome.stderr)?.[1];
  if (status === "401") return "forge_unauthenticated";
  if (status === "429" || ((!status || status === "403") && /rate limit/iu.test(outcome.stderr))) return "forge_rate_limited";
  if (status?.startsWith("5")) return "forge_unreachable";
  if (status) return `http_${status}`;
  if (outcome.code === "ETIMEDOUT" || outcome.code === "ECONNRESET" ||
      /connection timed out|read timed out|unexpected EOF|Client\.Timeout/iu.test(outcome.stderr)) return "forge_unreachable";
  return classifyGhFailure(outcome);
}

function ghError(what: string, outcome: GhOutcome): string {
  const reason = failureReason(outcome);
  const detail = outcome.stderr.split(/\r?\n/u).map((line) => line.trim()).find(Boolean);
  return `${what}: ${reason}${detail ? ` (${clip(detail, 200)})` : ""}`;
}

function transient(outcome: GhOutcome): boolean {
  const reason = failureReason(outcome);
  return reason === "forge_unreachable" || reason === "forge_rate_limited";
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/** The base branch's required checks: names, plus the GitHub App ids a name is restricted to. */
export interface RequiredChecks {
  names: string[];
  /** Names a rule restricts to particular apps (ruleset `integration_id`, protection `app_id`). */
  apps: Record<string, number[]>;
}

/**
 * The base branch's required status checks: every active ruleset's `required_status_checks` rule
 * plus classic branch protection. Both endpoints need only read access. Any failure is an error
 * rather than an empty set, so an unreadable base can never look like "nothing required".
 */
export async function requiredCheckNames(
  gh: GhRunner,
  repository: string,
  branch: string,
  signal?: AbortSignal,
): Promise<({ ok: true } & RequiredChecks) | { ok: false; error: string; transient: boolean }> {
  const ref = encodeURIComponent(branch);
  const names = new Set<string>();
  const apps = new Map<string, Set<number>>();
  const add = (context: unknown, app: unknown) => {
    if (typeof context !== "string" || !context) return;
    names.add(context);
    if (Number.isSafeInteger(app) && (app as number) > 0) apps.set(context, (apps.get(context) ?? new Set()).add(app as number));
  };
  const rules = await gh(["api", "--hostname", "github.com", `repos/${repository}/rules/branches/${ref}?per_page=100`]);
  if (rules.code !== null) return { ok: false, error: ghError(`could not read the rules for ${branch}`, rules), transient: transient(rules) };
  const ruleList = parseJson(rules.stdout);
  if (!Array.isArray(ruleList)) return { ok: false, error: `could not read the rules for ${branch}: unexpected response`, transient: false };
  for (const rule of ruleList) {
    const value = record(rule);
    if (value?.type !== "required_status_checks") continue;
    const checks = record(value.parameters)?.required_status_checks;
    for (const check of Array.isArray(checks) ? checks : []) add(record(check)?.context, record(check)?.integration_id);
  }
  if (signal?.aborted) return { ok: false, error: "request cancelled", transient: false };
  const branchInfo = await gh(["api", "--hostname", "github.com", `repos/${repository}/branches/${ref}`]);
  if (branchInfo.code !== null) {
    return { ok: false, error: ghError(`could not read branch ${branch}`, branchInfo), transient: transient(branchInfo) };
  }
  const protection = record(record(parseJson(branchInfo.stdout))?.protection);
  const classic = record(protection?.required_status_checks);
  if (protection?.enabled !== false && classic) {
    for (const context of Array.isArray(classic.contexts) ? classic.contexts : []) add(context, null);
    for (const check of Array.isArray(classic.checks) ? classic.checks : []) add(record(check)?.context, record(check)?.app_id);
  }
  return {
    ok: true,
    names: [...names].sort(),
    apps: Object.fromEntries([...apps].map(([name, ids]) => [name, [...ids].sort((a, b) => a - b)])),
  };
}

const contextFields = (after: string) => `contexts(first:${CONTEXTS_PER_COMMIT}${after}){pageInfo{hasNextPage endCursor} nodes{
  __typename
  ... on CheckRun{databaseId name status conclusion startedAt detailsUrl checkSuite{databaseId app{databaseId} branch{name} createdAt} isRequired(pullRequestNumber:$number)}
  ... on StatusContext{context state createdAt targetUrl isRequired(pullRequestNumber:$number)}
}}`;
const CONTEXT_FIELDS = contextFields("");

export const PULL_REQUEST_WAIT_QUERY = `query($owner:String!,$name:String!,$number:Int!){
  repository(owner:$owner,name:$name){
    defaultBranchRef{name}
    pullRequest(number:$number){
      url state isDraft headRefOid headRefName baseRefName mergeStateStatus createdAt isMergeQueueEnabled
      timelineItems(last:1,itemTypes:[READY_FOR_REVIEW_EVENT]){nodes{... on ReadyForReviewEvent{createdAt}}}
      queueEvents:timelineItems(last:1,itemTypes:[ADDED_TO_MERGE_QUEUE_EVENT,REMOVED_FROM_MERGE_QUEUE_EVENT]){nodes{
        __typename ... on AddedToMergeQueueEvent{createdAt} ... on RemovedFromMergeQueueEvent{createdAt reason}
      }}
      forcePushes:timelineItems(last:1,itemTypes:[HEAD_REF_FORCE_PUSHED_EVENT]){nodes{... on HeadRefForcePushedEvent{createdAt afterCommit{oid}}}}
      mergeCommit{oid}
      mergeQueueEntry{position state enqueuedAt headCommit{oid statusCheckRollup{${CONTEXT_FIELDS}}}}
      commits(last:1){nodes{commit{oid statusCheckRollup{${CONTEXT_FIELDS}}}}}
    }
  }
}`;

/** One further page of a commit's check contexts. */
export const PULL_REQUEST_CONTEXTS_QUERY = `query($owner:String!,$name:String!,$number:Int!,$oid:GitObjectID!,$after:String!){
  repository(owner:$owner,name:$name){
    object(oid:$oid){... on Commit{statusCheckRollup{${contextFields(",after:$after")}}}}
  }
}`;

interface CheckNode {
  kind: "CheckRun" | "StatusContext";
  name: string;
  state: CheckState;
  conclusion: string;
  /** Check run id (assigned in creation order), absent for a status context. */
  id?: number;
  /** When the run started or the status was created; empty when unknown. */
  at: string;
  /** The GitHub App that reported a check run. */
  appId?: number;
  /** Suite identity is available without Actions access; workflow identity is optional REST provenance. */
  suiteId?: number;
  workflowId?: number;
  workflowEvent?: string;
  workflowContext?: string;
  /** The branch a check run's suite was created for, and when: the push or event that created it.
   * A re-run or a delayed start keeps its suite's time. */
  branch?: string;
  suiteCreatedAt?: string;
  url?: string;
  isRequired: boolean;
}

function positiveId(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) > 0;
}

function timestamp(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const time = Date.parse(value);
  return Number.isFinite(time) ? time : null;
}

function checkNode(raw: unknown): CheckNode | null {
  const node = record(raw);
  if (!node) return null;
  if (node.__typename === "CheckRun" && typeof node.name === "string") {
    const completed = node.status === "COMPLETED";
    const conclusion = typeof node.conclusion === "string" ? node.conclusion : "";
    const appId = record(record(node.checkSuite)?.app)?.databaseId;
    const branch = record(record(node.checkSuite)?.branch)?.name;
    const suiteCreatedAt = record(node.checkSuite)?.createdAt;
    return {
      kind: "CheckRun",
      ...(positiveId(record(node.checkSuite)?.databaseId) ? { suiteId: record(node.checkSuite)!.databaseId as number } : {}),
      ...(positiveId(record(node.checkSuite)?.workflowId) ? { workflowId: record(node.checkSuite)!.workflowId as number } : {}),
      ...(typeof record(node.checkSuite)?.workflowEvent === "string" ? { workflowEvent: record(node.checkSuite)!.workflowEvent as string } : {}),
      ...(typeof record(node.checkSuite)?.workflowContext === "string" ? { workflowContext: record(node.checkSuite)!.workflowContext as string } : {}),
      name: node.name,
      state: !completed ? "pending" : PASS_CONCLUSIONS.has(conclusion) ? "passed" : "failed",
      conclusion: completed ? conclusion || "UNKNOWN" : String(node.status ?? "PENDING"),
      ...(positiveId(node.databaseId) ? { id: node.databaseId } : {}),
      at: typeof node.startedAt === "string" ? node.startedAt : "",
      ...(Number.isSafeInteger(appId) ? { appId: appId as number } : {}),
      ...(typeof branch === "string" && branch ? { branch } : {}),
      ...(typeof suiteCreatedAt === "string" ? { suiteCreatedAt } : {}),
      url: httpsUrl(node.detailsUrl),
      isRequired: node.isRequired === true,
    };
  }
  if (node.__typename === "StatusContext" && typeof node.context === "string") {
    const state = String(node.state ?? "PENDING");
    return {
      kind: "StatusContext",
      name: node.context,
      state: state === "SUCCESS" ? "passed" : state === "FAILURE" || state === "ERROR" ? "failed" : "pending",
      conclusion: state,
      at: typeof node.createdAt === "string" ? node.createdAt : "",
      url: httpsUrl(node.targetUrl),
      isRequired: node.isRequired === true,
    };
  }
  return null;
}

/** A missing or equal time cannot prove that a run supersedes another. */
function newer(node: CheckNode, previous: CheckNode): boolean {
  if (node.id !== undefined && previous.id !== undefined && node.id !== previous.id) return node.id > previous.id;
  const time = timestamp(node.at);
  const previousTime = timestamp(previous.at);
  return time !== null && previousTime !== null && time >= Date.UTC(2000, 0, 1) &&
    previousTime >= Date.UTC(2000, 0, 1) && time > previousTime;
}

/** Workflow, event and branch/PR context distinguish jobs; suites remain separate without proof.
 * Without either, no cross-run supersession is provable. Keep the worst unbeaten candidate,
 * including all candidates if inconsistent id/time comparisons form a cycle. */
function latestChecks(rawNodes: unknown[], state: (node: CheckNode) => CheckState = (node) => node.state): CheckNode[] {
  const groups = new Map<string, CheckNode[]>();
  for (const raw of rawNodes) {
    const node = checkNode(raw);
    if (!node) continue;
    const identity = node.workflowId !== undefined && node.workflowEvent && node.workflowContext ? `workflow:${node.workflowId}:${node.workflowEvent}:${node.workflowContext}`
      : node.suiteId !== undefined ? `suite:${node.suiteId}` : "unknown";
    const key = JSON.stringify([node.kind, node.appId ?? null, identity, node.name]);
    const entries = groups.get(key) ?? [];
    entries.push(node);
    groups.set(key, entries);
  }
  return [...groups.values()].map((entries) => {
    const known = entries[0]!.kind === "StatusContext" || entries[0]!.suiteId !== undefined || (entries[0]!.workflowId !== undefined && !!entries[0]!.workflowEvent);
    const unbeaten = known ? entries.filter((entry) => !entries.some((other) => other !== entry && newer(other, entry))) : entries;
    const candidates = unbeaten.length ? unbeaten : entries;
    const severity = { passed: 0, pending: 1, failed: 2 };
    return candidates.reduce((worst, node) => severity[state(node)] > severity[state(worst)] ? node : worst);
  });
}

/**
 * Fold one commit's rollup into a bounded summary. Of provably ordered re-runs of the same
 * workflow job (or suite when workflow access is unavailable), the newest wins. Unknown identity
 * or ordering retains the worse result. A check run and a status context that share a required name must
 * both pass, and a name a rule restricts to particular apps counts only check runs from those apps
 * (a status context carries no app here, so it still matches by name). The verdict covers every
 * required check, including any cut from the bounded list; `complete` is false when GitHub had
 * more contexts than one page, so an unseen context could still change it. When the PR's merge
 * state is supplied, even CLEAN can describe a draft-only skip before admitted CI reports a job.
 * Only a verified current conditional skip can satisfy the requirement.
 */
export function evaluateCommitChecks(
  sha: string,
  rollup: unknown,
  requiredNames: readonly string[],
  requiredApps: Readonly<Record<string, readonly number[]>> = {},
  mergeStateStatus?: string | null,
  admittedSkippedRuns: ReadonlySet<number> = new Set(),
  provenance?: ReadonlyMap<number, RunProvenance | null>,
): { summary: CommitChecksSummary; requiredState: CheckState | "none"; complete: boolean } {
  const contexts = record(record(rollup)?.contexts);
  const rawNodes = Array.isArray(contexts?.nodes) ? contexts.nodes : [];
  const moreContexts = record(contexts?.pageInfo)?.hasNextPage === true;
  // Own properties only: a check may be named `constructor` or `__proto__`.
  const appsFor = (name: string): readonly number[] | undefined =>
    Object.hasOwn(requiredApps, name) ? requiredApps[name] : undefined;
  const counts = (node: CheckNode, name: string): boolean => {
    const apps = appsFor(name);
    return node.name === name &&
      (node.kind === "StatusContext" || !apps || (node.appId !== undefined && apps.includes(node.appId)));
  };
  // Preserve required flags even if a newer run supersedes their reporting node.
  const required = new Set(requiredNames);
  for (const raw of rawNodes) {
    const node = checkNode(raw);
    if (node?.isRequired && !appsFor(node.name)) required.add(node.name);
  }
  // Apply skip admission before choosing the worst unorderable candidate. Otherwise a SUCCESS
  // could hide an unconfirmed SKIPPED requirement solely because it appears first in the rollup.
  const requiredNodeState = (node: CheckNode | undefined): CheckState | undefined =>
    node?.conclusion === "SKIPPED" && mergeStateStatus !== undefined &&
      !(node.id !== undefined && admittedSkippedRuns.has(node.id))
      ? "pending" : node?.state;
  const latest = latestChecks(rawNodes, (node) =>
    required.has(node.name) && counts(node, node.name) ? requiredNodeState(node)! : node.state);
  const requiredList: RequiredCheckSummary[] = [...required].sort().map((name) => {
    const named = [...latest.values()].filter((node) => node.name === name);
    const apps = appsFor(name);
    // One result per requirement: every reported run of an unrestricted name, or each required
    // app's own run plus every same-name status context, which must pass as well. A status context
    // names no app here, so it also stands in for a required app that has no run.
    const statuses = named.filter((node) => node.kind === "StatusContext");
    const results: Array<CheckState | undefined> = apps
      ? [
        ...apps.flatMap((app) => {
          const runs = named.filter((node) => node.kind === "CheckRun" && node.appId === app);
          return runs.length ? runs.map(requiredNodeState) : [requiredNodeState(statuses[0])];
        }),
        ...statuses.map(requiredNodeState),
      ]
      : named.length > 0 ? named.map(requiredNodeState) : [undefined];
    const state: CheckState = results.includes("failed") ? "failed"
      : results.every((result) => result === "passed") ? "passed" : "pending";
    return { name: clip(name, MAX_NAME), state, reported: results.every((result) => result !== undefined) };
  });
  const other = { passed: 0, failed: 0, pending: 0 };
  const failed: FailedJob[] = [];
  const runs: NonNullable<CommitChecksSummary["runs"]> = [];
  for (const node of latest.values()) {
    const isRequired = required.has(node.name) && counts(node, node.name);
    if (!isRequired) other[node.state]++;
    const run = isRequired && node.suiteId !== undefined ? provenance?.get(node.suiteId) : undefined;
    if (run) {
      const unproved = node.conclusion === "SKIPPED" && requiredNodeState(node) === "pending";
      runs.push({ name: clip(node.name, MAX_NAME), ...run,
        admission: unproved && run.admission === "admitted" ? "unknown" : run.admission });
    }
    if (node.state === "failed") {
      failed.push({ name: clip(node.name, MAX_NAME), required: isRequired, conclusion: node.conclusion, ...(node.url ? { url: node.url } : {}) });
    }
  }
  failed.sort((a, b) => Number(b.required) - Number(a.required) || a.name.localeCompare(b.name));
  const truncated = moreContexts || runs.length > MAX_LISTED_CHECKS ||
    requiredList.length > MAX_LISTED_CHECKS || failed.length > MAX_FAILED_JOBS;
  const requiredState = requiredList.length === 0 ? "none"
    : requiredList.some((check) => check.state === "failed") ? "failed"
    : requiredList.every((check) => check.state === "passed") ? "passed"
    : "pending";
  return {
    summary: {
      sha,
      ...(runs.length ? { runs: runs.slice(0, MAX_LISTED_CHECKS) } : {}),
      required: requiredList.slice(0, MAX_LISTED_CHECKS),
      other,
      failedJobs: failed.slice(0, MAX_FAILED_JOBS),
      ...(truncated ? { truncated: true as const } : {}),
    },
    requiredState,
    complete: !moreContexts,
  };
}

export function summarizeCommitChecks(
  sha: string,
  rollup: unknown,
  requiredNames: readonly string[],
  requiredApps: Readonly<Record<string, readonly number[]>> = {},
  mergeStateStatus?: string | null,
  admittedSkippedRuns?: ReadonlySet<number>,
  provenance?: ReadonlyMap<number, RunProvenance | null>,
): CommitChecksSummary {
  return evaluateCommitChecks(sha, rollup, requiredNames, requiredApps, mergeStateStatus, admittedSkippedRuns, provenance).summary;
}

interface Observation {
  url: string;
  state: "open" | "closed" | "merged";
  isDraft: boolean;
  headSha: string;
  baseRef: string;
  defaultBranch: string | null;
  mergeStateStatus: string | null;
  /** The base branch has a merge queue; null when GitHub did not say. */
  mergeQueueEnabled: boolean | null;
  mergeCommitSha: string | null;
  queue: null | { state: string; position: number | null; enqueuedAt: string | null; headSha: string | null; rollup: unknown };
  rollup: unknown;
  /** The commit `rollup` belongs to. */
  rollupSha: string | null;
  /** Latest ready event, or creation for a PR with a known empty ready-event timeline. */
  admittedAfter: number | null;
  neverDraft: boolean;
  provenance: Map<number, RunProvenance | null>;
  admittedSkippedRuns?: ReadonlySet<number>;
  workflowRetry?: ReadonlySet<string>;
  /** The pull request's head branch, which check suites name. */
  headRef: string | null;
  /** The latest merge-queue event, when it is a removal no force push has followed. */
  lastRemoval: null | {
    reason: string | null; removedAt: string; at: number;
    /** The latest force push before the removal, and the commit it left as head. */
    forcePushedAt: number | null; forcePushedTo: string | null;
  };
  /** `lastRemoval`, once the current head is shown to have been the pull request's head then. */
  removal?: { reason: string | null; removedAt: string };
}

/** The latest merge-queue event, when it is a removal. Null for a pull request never enqueued, one
 * queued again since, one force-pushed at or after the removal (a push may be what removed it), or
 * a timeline it cannot read. */
function lastQueueRemoval(events: unknown, forcePushes: unknown): Observation["lastRemoval"] {
  const latest = record((record(events)?.nodes as unknown[] | undefined)?.at(-1));
  const at = timestamp(latest?.createdAt);
  if (latest?.__typename !== "RemovedFromMergeQueueEvent" || at === null) return null;
  const pushes = record(forcePushes)?.nodes;
  if (!Array.isArray(pushes)) return null;
  const push = record(pushes.at(-1));
  const pushed = pushes.length === 0 ? null : timestamp(push?.createdAt);
  if (pushes.length > 0 && (pushed === null || pushed >= at)) return null;
  const to = record(push?.afterCommit)?.oid;
  const reason = typeof latest.reason === "string" && latest.reason ? clip(latest.reason, MAX_NAME) : null;
  return {
    reason, removedAt: latest.createdAt as string, at,
    forcePushedAt: pushed, forcePushedTo: typeof to === "string" && SHA.test(to) ? to : null,
  };
}

/** The removal belongs to the current head only when that commit was already this pull request's
 * head before it: a check suite created for the pull request's own head branch after the latest
 * force push (or in its second, when that push left this very commit) and before the removal. A fast-forward creates no force-push event, but a head
 * pushed afterwards gets its suites later; suites a commit got on another branch, or on this branch
 * before a force push replaced it, do not count. A suite's time is its creating push or event, so a
 * delayed job or a re-run cannot move it. */
function headRemoval(seen: Observation): Observation["removal"] {
  const removal = seen.lastRemoval;
  if (!removal || seen.queue || !seen.headRef || seen.rollupSha !== seen.headSha) return undefined;
  const contexts = record(record(seen.rollup)?.contexts);
  const nodes = Array.isArray(contexts?.nodes) ? contexts.nodes : [];
  const before = nodes.some((raw) => {
    const node = checkNode(raw);
    const at = timestamp(node?.suiteCreatedAt);
    return node?.kind === "CheckRun" && node.branch === seen.headRef && at !== null && at < removal.at &&
      (removal.forcePushedAt === null || at > removal.forcePushedAt ||
        // A rebase's own suites often share its second; a suite of the commit it replaced may too.
        (at === removal.forcePushedAt && removal.forcePushedTo === seen.headSha));
  });
  return before ? { reason: removal.reason, removedAt: removal.removedAt } : undefined;
}

function observation(data: unknown): Observation | null {
  const repository = record(record(data)?.repository);
  const pr = record(repository?.pullRequest);
  if (!pr) return null;
  const state = pr.state === "OPEN" ? "open" : pr.state === "CLOSED" ? "closed" : pr.state === "MERGED" ? "merged" : null;
  if (!state || typeof pr.headRefOid !== "string" || !SHA.test(pr.headRefOid) ||
      typeof pr.baseRefName !== "string" || !pr.baseRefName || typeof pr.url !== "string") return null;
  const commit = record(record((record(pr.commits)?.nodes as unknown[] | undefined)?.[0])?.commit);
  const entry = record(pr.mergeQueueEntry);
  const entryHead = record(entry?.headCommit);
  const defaultBranch = record(repository?.defaultBranchRef)?.name;
  const mergeCommit = record(pr.mergeCommit)?.oid;
  const readyEvents = record(pr.timelineItems)?.nodes;
  const admittedAfter = Array.isArray(readyEvents)
    ? timestamp(readyEvents.length === 0 ? pr.createdAt : record(readyEvents[0])?.createdAt) : null;
  return {
    url: clip(pr.url, MAX_URL),
    state,
    isDraft: pr.isDraft === true,
    headSha: pr.headRefOid,
    headRef: typeof pr.headRefName === "string" && pr.headRefName ? pr.headRefName : null,
    baseRef: pr.baseRefName,
    defaultBranch: typeof defaultBranch === "string" ? clip(defaultBranch, MAX_NAME) : null,
    mergeStateStatus: typeof pr.mergeStateStatus === "string" ? pr.mergeStateStatus : null,
    mergeQueueEnabled: typeof pr.isMergeQueueEnabled === "boolean" ? pr.isMergeQueueEnabled : null,
    mergeCommitSha: typeof mergeCommit === "string" && SHA.test(mergeCommit) ? mergeCommit : null,
    queue: entry
      ? {
          state: typeof entry.state === "string" ? entry.state : "UNKNOWN",
          position: Number.isSafeInteger(entry.position) ? entry.position as number : null,
          enqueuedAt: typeof entry.enqueuedAt === "string" ? entry.enqueuedAt : null,
          headSha: typeof entryHead?.oid === "string" && SHA.test(entryHead.oid) ? entryHead.oid : null,
          rollup: entryHead?.statusCheckRollup ?? null,
        }
      : null,
    rollup: commit?.statusCheckRollup ?? null,
    rollupSha: typeof commit?.oid === "string" && SHA.test(commit.oid) ? commit.oid : null,
    admittedAfter,
    neverDraft: pr.isDraft === false && Array.isArray(readyEvents) && readyEvents.length === 0 && admittedAfter !== null,
    provenance: new Map(),
    lastRemoval: lastQueueRemoval(pr.queueEvents, pr.forcePushes),
  };
}

/** Optional provenance must never turn an otherwise usable PR observation into an error. */
async function provenanceRead(gh: GhRunner, path: string): Promise<Record<string, unknown> | null> {
  try {
    const response = await gh(["api", "--hostname", "github.com", path]);
    const body = response.code === null && !response.timedOut ? record(parseJson(response.stdout)) : null;
    return body && (body.errors === undefined || (Array.isArray(body.errors) && body.errors.length === 0)) ? body : null;
  } catch {
    return null;
  }
}

/** Push events are independent of PR readiness. Keep the run's admission
 * independent of the PR's mutable merge state, too. */
function runAdmission(seen: Observation, run: Record<string, unknown>): RunProvenance["admission"] {
  if (seen.isDraft || run.conclusion === "skipped") return "not_admitted";
  const at = timestamp(run.created_at);
  if (at === null || seen.admittedAfter === null) return "unknown";
  if (at > seen.admittedAfter || run.event === "push") return "admitted";
  if (seen.neverDraft && run.event === "pull_request" && at === seen.admittedAfter) return "admitted";
  return at === seen.admittedAfter ? "unknown" : "not_admitted";
}

function cacheProvenance(seen: Observation, suiteId: number, run: RunProvenance | null): void {
  seen.provenance.set(suiteId, run);
  if (seen.provenance.size > MAX_CACHED_SUITES) seen.provenance.delete(seen.provenance.keys().next().value!);
}

function rememberRun(seen: Observation, run: Record<string, unknown>): void {
  if (!positiveId(run.id) || !positiveId(run.check_suite_id) || typeof run.event !== "string" ||
      run.head_sha !== seen.headSha) return;
  cacheProvenance(seen, run.check_suite_id, { runId: run.id, event: clip(run.event, MAX_NAME), admission: runAdmission(seen, run) });
}

/** Only conditional skips with complete, current Actions provenance can pass independently of
 * aggregate merge state. A bounded REST read sees newer runs before they create any jobs, and
 * per-attempt job reads bind each skipped check to that attempt rather than a suite's latest one.
 * A denied read, truncated list, missing timeline, or same-second admission cannot prove freshness.
 */
async function admittedSkippedRuns(
  gh: GhRunner, repository: string, seen: Observation, required: RequiredChecks,
): Promise<ReadonlySet<number>> {
  const admitted = new Set<number>();
  if (seen.isDraft || seen.queue || seen.admittedAfter === null ||
      (seen.mergeStateStatus !== "BLOCKED" && !REQUIREMENTS_MET.has(seen.mergeStateStatus ?? "")) ||
      seen.rollupSha !== seen.headSha) return admitted;
  const contexts = record(record(seen.rollup)?.contexts);
  const latest = latestChecks(Array.isArray(contexts?.nodes) ? contexts.nodes : []).filter((node) => {
    const apps = Object.hasOwn(required.apps, node.name) ? required.apps[node.name] : undefined;
    return node.kind === "CheckRun" && (required.names.includes(node.name) || node.isRequired) &&
      (!apps || (node.appId !== undefined && apps.includes(node.appId)));
  });
  const candidates = latest.filter((node) => {
    if (node.conclusion !== "SKIPPED" || !positiveId(node.id)) return false;
    // A different CI app has no Actions attempts. Preserve GitHub's verdict when
    // there is no draft event whose skipped result could still be visible.
    if (seen.neverDraft && REQUIREMENTS_MET.has(seen.mergeStateStatus ?? "") &&
        positiveId(node.appId) && node.appId !== ACTIONS_APP_ID) {
      admitted.add(node.id);
      return false;
    }
    return true;
  });
  if (candidates.length === 0 || candidates.length > MAX_SKIP_PROVENANCE_CHECKS) return admitted;
  const possible = new Set([...admitted, ...candidates.map((check) => check.id!)]);
  const checks = evaluateCommitChecks(seen.headSha, seen.rollup, required.names, required.apps, seen.mergeStateStatus, possible);
  if (!checks.complete || checks.requiredState !== "passed") return admitted;
  // The common success/failure/missing-check/optional-skip paths never need this extra request.
  const body = await provenanceRead(gh, `repos/${repository}/actions/runs?head_sha=${seen.headSha}&per_page=100`);
  const runs = body?.workflow_runs;
  if (!Array.isArray(runs) || body?.total_count !== runs.length || runs.length > 100) return admitted;
  const records = runs.map(record);
  if (records.some((run) => !run || !positiveId(run.id) || !positiveId(run.workflow_id) || !positiveId(run.check_suite_id) ||
      !positiveId(run.run_attempt) || run.head_sha !== seen.headSha || timestamp(run.created_at) === null ||
      typeof run.event !== "string" || typeof run.status !== "string")) return admitted;
  for (const run of records) rememberRun(seen, run!);
  const eligibleEvents = new Set(["push", "pull_request", "pull_request_target", "pull_request_review", "deployment", "deployment_status"]);
  const attempts = new Map<string, unknown[]>();
  for (const check of candidates) {
    const detail = await provenanceRead(gh, `repos/${repository}/check-runs/${check.id}`);
    const suiteId = record(detail?.check_suite)?.id;
    if (detail?.id !== check.id || detail?.head_sha !== seen.headSha || detail?.name !== check.name ||
        detail?.status !== "completed" || detail?.conclusion !== "skipped" || !positiveId(suiteId) ||
        (check.suiteId !== undefined && check.suiteId !== suiteId)) continue;
    const matching = records.filter((run) => run!.check_suite_id === suiteId);
    const current = matching.length === 1 ? matching[0] : null;
    if (!current || !eligibleEvents.has(current.event as string) || current.status !== "completed" ||
        runAdmission(seen, current) !== "admitted") continue;
    // For a push preceding readiness or a run in the PR creation second,
    // require both a successful workflow and GitHub's merge confirmation.
    if (timestamp(current.created_at)! <= seen.admittedAfter &&
        (current.conclusion !== "success" || !REQUIREMENTS_MET.has(seen.mergeStateStatus ?? ""))) continue;
    if (records.some((run) => run!.workflow_id === current.workflow_id && run!.id !== current.id &&
        ((run!.id as number) > (current.id as number) || timestamp(run!.created_at)! >= timestamp(current.created_at)!))) continue;
    const key = `${current.id}:${current.run_attempt}`;
    if (!attempts.has(key)) {
      // Bound total extra reads even when many required workflows report skips.
      if (attempts.size >= MAX_SKIP_PROVENANCE_CHECKS) return new Set();
      const jobsBody = await provenanceRead(gh,
        `repos/${repository}/actions/runs/${current.id}/attempts/${current.run_attempt}/jobs?per_page=100`);
      const jobs = jobsBody?.jobs;
      attempts.set(key, Array.isArray(jobs) && jobsBody?.total_count === jobs.length && jobs.length <= 100 ? jobs : []);
    }
    // This job list already came from the requested repository/run/attempt. Check ids are global;
    // canonical owner/name casing or a repository redirect must not invalidate that identity.
    const exactJob = attempts.get(key)!.map(record).find((job) => {
      const match = typeof job?.check_run_url === "string"
        ? /^https:\/\/api\.github\.com\/repos\/[^/]+\/[^/]+\/check-runs\/(\d+)$/u.exec(job.check_run_url) : null;
      return Number(match?.[1]) === check.id;
    });
    if (exactJob && exactJob.run_attempt === current.run_attempt && exactJob.status === "completed" &&
        exactJob.conclusion === "skipped" && exactJob.name === check.name) admitted.add(check.id!);
  }
  return admitted;
}

/** At most one optional 100-run read per commit observation, for shared names in distinct
 * suites with uncached identity, required run diagnostics or failures that a fresh run may supersede before creating jobs.
 * Missing, denied, malformed or truncated provenance retains separate suites and failures. No workflow
 * name is trusted as identity: different workflows can themselves have the same display name. */
type WorkflowIdentity = { workflowId: number; workflowEvent: string; workflowContext: string };
async function workflowChecks(
  gh: GhRunner, repository: string, sha: string | null, rollup: unknown, cache: Map<number, WorkflowIdentity | null>,
  seen?: Observation,
): Promise<{ rollup: unknown; retry: ReadonlySet<string> }> {
  let retry = false;
  const contexts = record(record(rollup)?.contexts);
  const nodes = Array.isArray(contexts?.nodes) ? contexts.nodes : [];
  const enrich = (raw: unknown): unknown => {
    const node = record(raw);
    const suite = record(node?.checkSuite);
    const identity = cache.get(suite?.databaseId as number);
    return !identity ? raw : { ...node, checkSuite: { ...suite, ...identity } };
  };
  const failures = latestChecks(nodes.map(enrich)).filter((node) =>
    node.kind === "CheckRun" && node.state === "failed" && node.suiteId !== undefined);
  // Status is mutable: re-read it each observation, even when suite identity is cached.
  const superseded = new Set<number>();
  const suites = new Map<string, Set<number>>();
  let needProvenance = false;
  for (const raw of nodes) {
    const node = checkNode(raw);
    if (node?.suiteId === undefined) continue;
    // Try optional diagnostics once per suite. A miss never suppresses a read
    // needed to resolve supersession or to verify a conditional skip.
    if (seen && !seen.queue && node.isRequired && node.conclusion !== "SKIPPED" &&
        (node.appId === undefined || node.appId === ACTIONS_APP_ID) && !seen.provenance.has(node.suiteId)) {
      needProvenance = true;
      cacheProvenance(seen, node.suiteId, null);
    }
    const key = JSON.stringify([node.appId, node.name]);
    const ids = suites.get(key) ?? new Set<number>();
    ids.add(node.suiteId);
    suites.set(key, ids);
  }
  if (!sha || (!needProvenance && failures.length === 0 && ![...suites.values()].some((ids) => ids.size > 1))) return { rollup, retry: new Set() };
  const missing = [...suites.values()].some((ids) => ids.size > 1 && [...ids].some((id) => !cache.has(id)));
  if (needProvenance || missing || failures.length > 0) {
    let body: Record<string, unknown> | null = null;
    try {
      const response = await gh(["api", "--hostname", "github.com", `repos/${repository}/actions/runs?head_sha=${sha}&per_page=100`]);
      retry = response.timedOut || transient(response);
      if (response.code === null && !response.timedOut) body = record(parseJson(response.stdout));
      if (body?.errors !== undefined && (!Array.isArray(body.errors) || body.errors.length > 0)) body = null;
    } catch { /* An unclassified denial retains suites; it never fails the wait. */ }
    const runs = body?.workflow_runs;
    if (Array.isArray(runs) && runs.length <= 100 && body?.total_count === runs.length) {
      const found = new Map<number, WorkflowIdentity | null>();
      let valid = true;
      for (const raw of runs) {
        const run = record(raw);
        if (!run || run.head_sha !== sha || !positiveId(run.check_suite_id) || !positiveId(run.workflow_id) ||
            typeof run.event !== "string") { valid = false; break; }
        const prs = Array.isArray(run.pull_requests) ? run.pull_requests.map(record) : [];
        const prEvent = ["pull_request", "pull_request_target"].includes(run.event);
        const branch = typeof run.head_branch === "string" && run.head_branch ? run.head_branch : null;
        const comparable = branch !== null && (run.event === "push" || (prEvent && prs.length > 0 &&
          prs.every((pr) => positiveId(pr?.number) && typeof record(pr?.base)?.ref === "string")));
        const context = comparable ? JSON.stringify([branch, prEvent
          ? prs.map((pr) => [pr!.number, record(pr!.base)!.ref]).sort((a, b) => Number(a[0]) - Number(b[0])) : []]) : null;
        const identity = context === null ? null : { workflowId: run.workflow_id, workflowEvent: run.event, workflowContext: context };
        if (found.has(run.check_suite_id) && JSON.stringify(found.get(run.check_suite_id)) !== JSON.stringify(identity)) {
          valid = false; break;
        }
        const previous = cache.get(run.check_suite_id);
        if (previous && identity && (previous.workflowId !== identity.workflowId || previous.workflowEvent !== identity.workflowEvent ||
            previous.workflowContext !== identity.workflowContext)) { valid = false; break; }
        found.set(run.check_suite_id, identity);
      }
      if (valid && seen) for (const run of runs) rememberRun(seen, record(run)!);
      if (valid) for (const failed of failures) {
        const records = runs.map((run) => record(run)!);
        const current = records.filter((run) => run.check_suite_id === failed.suiteId);
        if (current.length !== 1) continue;
        const old = current[0]!;
        const identity = found.get(failed.suiteId!);
        if (!identity || !positiveId(old.id) || timestamp(old.created_at) === null) continue;
        const peers = records.filter((run) =>
          JSON.stringify(found.get(run.check_suite_id as number)) === JSON.stringify(identity));
        // Every peer must be orderable. The newest must be active, not an intermediate run
        // followed by a completed failure. Equal timestamps or missing metadata prove nothing.
        if (peers.some((run) => !positiveId(run.id) || timestamp(run.created_at) === null)) continue;
        const latest = peers.reduce((a, b) => (a.id as number) > (b.id as number) ? a : b);
        if ((latest.id as number) > old.id && timestamp(latest.created_at)! > timestamp(old.created_at)! &&
            peers.every((run) => run === latest || ((run.id as number) < (latest.id as number) &&
              timestamp(run.created_at)! < timestamp(latest.created_at)!)) &&
            ["queued", "in_progress"].includes(String(latest.status))) superseded.add(failed.suiteId!);
      }
      if (valid) for (const ids of suites.values()) for (const id of ids) {
        // Absence from a list is not immutable evidence: only cache suites actually returned.
        if (!found.has(id)) continue;
        const identity = found.get(id) ?? cache.get(id) ?? null;
        cache.set(id, identity);
        if (cache.size > MAX_CACHED_SUITES) cache.delete(cache.keys().next().value!);
      }
    }
  }
  const retryChecks = new Set<string>();
  if (retry) for (const [key, ids] of suites) {
    if (ids.size > 1 && [...ids].some((id) => !cache.has(id))) retryChecks.add(key);
  }
  return { retry: retryChecks, rollup: { ...record(rollup), contexts: { ...contexts, nodes: nodes.map((raw) => {
    const node = record(raw);
    const suite = record(node?.checkSuite);
    const enriched = enrich(raw);
    // Feed the shared evaluator a pending candidate, so summaries and returnOnAnyFailure
    // cannot keep exposing the superseded failure. No synthetic passing check is created.
    return checkNode(raw)?.state === "failed" && superseded.has(suite?.databaseId as number)
      ? { ...record(enriched), status: "QUEUED", conclusion: null } : enriched;
  }) } } };
}

type Read<T> = { ok: true; value: T } | { ok: false; retryable: boolean; error: string };

/** One GraphQL read. An answer carrying any error is never trusted: a partial answer can null an
 * outcome field such as mergeQueueEntry. Rate limits, transport failures, and partial answers are
 * retryable. */
async function graphqlRead<T>(gh: GhRunner, args: string[], what: string, parse: (data: unknown) => T | null): Promise<Read<T>> {
  const outcome = await gh(["api", "graphql", "--hostname", "github.com", ...args]);
  const response = record(parseJson(outcome.stdout));
  const errors = Array.isArray(response?.errors) ? response.errors.map(record) : [];
  const value = parse(response?.data);
  if (outcome.code === null && !outcome.timedOut && value !== null && errors.length === 0) return { ok: true, value };
  const reason = failureReason(outcome);
  const rateLimited = errors.some((error) => error?.type === "RATE_LIMITED");
  const executionFailed = errors.some((error) => error?.type === "INTERNAL" ||
    (typeof error?.message === "string" && /went wrong while executing your query|result of a timeout/iu.test(error.message)));
  const permanent = reason === "forge_unauthenticated" || reason === "forge_cli_missing" ||
    (reason.startsWith("http_") && !(reason === "http_403" && rateLimited)) ||
    errors.some((error) => error?.type === "NOT_FOUND" || error?.type === "FORBIDDEN" ||
      error?.type === "UNAUTHORIZED" || error?.type === "VALIDATION");
  const retryable = !permanent && (rateLimited || executionFailed || (value !== null && errors.length > 0) || transient(outcome));
  const message = errors.map((error) => typeof error?.message === "string" ? error.message : "").find(Boolean);
  return {
    ok: false,
    retryable,
    error: message ? `${what}: ${clip(message, 200)}`
      : outcome.code === null ? `${what}: unexpected response` : ghError(what, outcome),
  };
}

function clampInteger(value: unknown, fallback: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, typeof value === "number" && Number.isFinite(value) ? Math.floor(value) : fallback));
}

export async function cancellableSleep(deps: Pick<PullRequestWaitDeps, "sleep" | "signal">, milliseconds: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const sleep = deps.sleep ?? ((duration: number) => new Promise<void>((resolve) => { timer = setTimeout(resolve, duration); }));
  const signal = deps.signal;
  if (!signal) {
    await sleep(milliseconds);
    return true;
  }
  if (signal.aborted) return false;
  let onAbort!: () => void;
  const cancelled = new Promise<boolean>((resolve) => {
    onAbort = () => resolve(false);
    signal.addEventListener("abort", onAbort, { once: true });
  });
  try {
    return await Promise.race([sleep(milliseconds).then(() => true), cancelled]);
  } finally {
    clearTimeout(timer);
    signal.removeEventListener("abort", onAbort);
  }
}

/** Wait for an outcome. Every observation is a read; the loop sleeps between them, so a caller
 * blocked here makes no model requests until this returns. */
export async function waitForPullRequest(input: PullRequestWaitInput, deps: PullRequestWaitDeps): Promise<PullRequestWaitResult> {
  const repo = githubRepository({ repository: input.repository, number: input.number });
  const ref = repo ? { ...repo, number: input.number } : null;
  if (!ref || !Number.isSafeInteger(ref.number) || ref.number < 1) {
    return { ok: false, error: "a valid GitHub repository and pull request number are required" };
  }
  if (input.headSha !== undefined && !SHA.test(input.headSha)) return { ok: false, error: "headSha must be a full 40-character commit SHA" };
  const timeoutMs = clampInteger(input.timeoutMs, PULL_REQUEST_WAIT_DEFAULT_TIMEOUT_MS, 1, PULL_REQUEST_WAIT_MAX_TIMEOUT_MS);
  const intervalMs = clampInteger(input.intervalMs, PULL_REQUEST_WAIT_DEFAULT_INTERVAL_MS,
    PULL_REQUEST_WAIT_MIN_INTERVAL_MS, PULL_REQUEST_WAIT_MAX_INTERVAL_MS);
  const now = deps.now ?? Date.now;
  const started = now();
  const deadline = started + timeoutMs;
  const repository = `${ref.owner}/${ref.name}`;
  let expectedHead = input.headSha;
  let required: ({ base: string } & RequiredChecks) | null = null;
  let sawQueue = false;
  /** When the queue entry was first seen missing without a merge; null while it is present. */
  let vanishedAt: number | null = null;
  /** The removal `vanishedAt` is confirming; a different one restarts the interval. */
  let confirming: string | null = null;
  const maxRetryDelayMs = Math.max(intervalMs, MAX_RETRY_DELAY_MS);
  let retryDelayMs = intervalMs;
  let forgeDegraded = false;
  let transientErrorCount = 0;
  let polls = 0;
  let last: PullRequestWaitSummary | null = null;
  let lastError = "the wait expired before GitHub returned an observation";
  // Immutable suite identities, local to this wait and bounded across changing queue heads.
  const workflowCache = new Map<number, WorkflowIdentity | null>();
  let previous: Observation | undefined;

  const summarize = (outcome: PullRequestWaitOutcome, seen: Observation): PullRequestWaitSummary => ({
    outcome,
    repository,
    number: ref.number,
    url: seen.url,
    state: seen.state,
    merged: seen.state === "merged",
    mergeCommitSha: seen.mergeCommitSha,
    isDraft: seen.isDraft,
    headSha: seen.headSha,
    baseRef: clip(seen.baseRef, MAX_NAME),
    defaultBranch: seen.defaultBranch,
    mergeStateStatus: seen.mergeStateStatus,
    requiredCheckNames: required ? required.names.slice(0, MAX_LISTED_CHECKS).map((name) => clip(name, MAX_NAME)) : null,
    checks: summarizeCommitChecks(seen.headSha, seen.rollup, required?.names ?? [], required?.apps, seen.mergeStateStatus,
      seen.admittedSkippedRuns, seen.provenance),
    mergeQueue: seen.queue
      ? {
          state: seen.queue.state,
          position: seen.queue.position,
          enqueuedAt: seen.queue.enqueuedAt,
          checks: seen.queue.headSha
            ? summarizeCommitChecks(seen.queue.headSha, seen.queue.rollup, required?.names ?? [], required?.apps)
            : null,
        }
      : null,
    mergeQueueRemoval: seen.removal ?? null,
    waitedMs: Math.max(0, now() - started),
    polls,
    transientErrorCount,
    forgeDegraded: false,
  });

  const failure = (error: string): PullRequestWaitResult => ({
    ok: false, error, ...(transientErrorCount > 0 ? { transientErrorCount } : {}),
  });

  const timedOut = (): PullRequestWaitResult => {
    const waitedMs = Math.max(0, now() - started);
    return last
      ? { ok: true, summary: { ...last, waitedMs, polls, transientErrorCount, forgeDegraded } }
      : { ok: false, error: lastError, transientErrorCount, timeout: {
          outcome: "timeout", repository, number: ref.number, observation: null,
          waitedMs, polls, transientErrorCount, forgeDegraded,
        } };
  };

  // Sleep until the next poll; false when cancelled.
  const pause = async (milliseconds: number): Promise<boolean> => {
    const remaining = deadline - now();
    if (remaining <= 0) return true;
    return cancellableSleep(deps, Math.min(milliseconds, remaining));
  };

  const retry = (error: string): Promise<boolean> => {
    lastError = error;
    transientErrorCount++;
    forgeDegraded = true;
    const jitter = (deps.random ?? Math.random)();
    const delay = Math.round(retryDelayMs * (0.75 + 0.25 * jitter));
    retryDelayMs = Math.min(retryDelayMs * 2, maxRetryDelayMs);
    return pause(delay);
  };

  // Every read shares one deadline. Only the merge gate's one-shot snapshot has read grace.
  const stopAt = deadline + (deps.readGraceMs ?? 0);
  let readCutOff = false;
  const cutOff = (): GhOutcome => {
    readCutOff = true;
    return BUDGET_SPENT;
  };
  const gh: GhRunner = async (args) => {
    const budget = stopAt - now();
    if (deps.signal?.aborted || budget <= 0) return cutOff();
    const read = new AbortController();
    let stop!: () => void;
    const spent = new Promise<GhOutcome>((resolve) => {
      stop = () => {
        resolve(cutOff());
        read.abort();
      };
    });
    const timer = setTimeout(stop, budget);
    deps.signal?.addEventListener("abort", stop, { once: true });
    try {
      const outcome = await Promise.race([deps.gh(args, read.signal), spent]);
      return now() >= stopAt ? cutOff() : outcome;
    } finally {
      clearTimeout(timer);
      deps.signal?.removeEventListener("abort", stop);
    }
  };
  const what = `could not read ${repository}#${ref.number}`;
  const variables = ["-f", `owner=${ref.owner}`, "-f", `name=${ref.name}`, "-F", `number=${ref.number}`];

  /** Append further pages of one commit's contexts, up to MAX_CONTEXT_PAGES in all. */
  const completeContexts = async (rollup: unknown, sha: string | null): Promise<Read<unknown>> => {
    const contexts = record(record(rollup)?.contexts);
    if (!sha || !contexts) return { ok: true, value: rollup };
    const nodes = Array.isArray(contexts.nodes) ? [...contexts.nodes] : [];
    let pageInfo = record(contexts.pageInfo);
    for (let page = 1; page < MAX_CONTEXT_PAGES && pageInfo?.hasNextPage === true && typeof pageInfo.endCursor === "string"; page++) {
      if (deps.signal?.aborted) break;
      const read = await graphqlRead(gh, [
        "-f", `query=${PULL_REQUEST_CONTEXTS_QUERY}`, ...variables, "-f", `oid=${sha}`, "-f", `after=${pageInfo.endCursor}`,
      ], what, (data) => {
        const more = record(record(record(record(record(data)?.repository)?.object)?.statusCheckRollup)?.contexts);
        return more && Array.isArray(more.nodes) && record(more.pageInfo) ? more : null;
      });
      if (!read.ok) return read;
      nodes.push(...read.value.nodes as unknown[]);
      pageInfo = record(read.value.pageInfo);
    }
    return { ok: true, value: { ...record(rollup), contexts: { pageInfo: { hasNextPage: pageInfo?.hasNextPage === true }, nodes } } };
  };

  const read = async (): Promise<Read<Observation>> => {
    const main = await graphqlRead(gh, ["-f", `query=${PULL_REQUEST_WAIT_QUERY}`, ...variables], what, observation);
    if (!main.ok || main.value.state !== "open") return main;
    const seen = main.value;
    // A cached workflow identity can resolve the next poll without another run list.
    // Carry its diagnostics only while the admission boundary remains the same.
    if (previous?.headSha === seen.headSha && previous.admittedAfter === seen.admittedAfter &&
        previous.isDraft === seen.isDraft) seen.provenance = previous.provenance;
    previous = seen;
    const head = await completeContexts(seen.rollup, seen.rollupSha);
    if (!head.ok) return head;
    const group = seen.queue ? await completeContexts(seen.queue.rollup, seen.queue.headSha) : null;
    if (group && !group.ok) return group;
    const headChecks = await workflowChecks(gh, repository, seen.rollupSha, head.value, workflowCache, seen);
    const groupChecks = seen.queue && group ? await workflowChecks(gh, repository, seen.queue.headSha, group.value, workflowCache) : null;
    return {
      ok: true,
      value: { ...seen, rollup: headChecks.rollup, workflowRetry: headChecks.retry,
        ...(seen.queue && groupChecks ? { queue: { ...seen.queue, rollup: groupChecks.rollup } } : {}) },
    };
  };

  for (;;) {
    if (deps.signal?.aborted) return { ok: false, error: "request cancelled" };
    if (now() >= deadline && (polls > 0 || deps.readGraceMs === undefined)) return timedOut();
    polls++;
    const result = await read();
    if (deps.signal?.aborted) return { ok: false, error: "request cancelled" };
    if (readCutOff) return timedOut();
    if (!result.ok) {
      if (!result.retryable) return failure(result.error);
      if (!await retry(result.error)) return { ok: false, error: "request cancelled" };
      continue;
    }
    const seen = result.value;

    if (seen.state === "merged") return { ok: true, summary: summarize("merged", seen) };
    if (seen.state === "closed") return { ok: true, summary: summarize("closed", seen) };
    if (expectedHead && seen.headSha !== expectedHead) return { ok: true, summary: summarize("head_changed", seen) };
    expectedHead = seen.headSha;

    if (!required || required.base !== seen.baseRef) {
      const names = await requiredCheckNames(gh, repository, seen.baseRef, deps.signal);
      if (deps.signal?.aborted) return { ok: false, error: "request cancelled" };
      if (readCutOff) return timedOut();
      if (!names.ok) {
        if (!names.transient) return failure(names.error);
        if (!await retry(names.error)) return { ok: false, error: "request cancelled" };
        continue;
      }
      required = { base: seen.baseRef, names: names.names, apps: names.apps };
    }
    seen.removal = headRemoval(seen);
    const observed = () => {
      retryDelayMs = intervalMs;
      forgeDegraded = false;
      last = summarize("timeout", seen);
      deps.onObservation?.();
      deps.onSnapshot?.(last);
    };
    if (seen.queue) {
      observed();
      sawQueue = true;
      vanishedAt = null;
      confirming = null;
      // A failed merge-group check is not GitHub's verdict: when an entry ahead caused it, GitHub
      // drops that entry and rebuilds this one's group on a new commit. Only GitHub giving up ends
      // the wait: the entry reads UNMERGEABLE, or it leaves the queue unmerged (confirmed below).
      if (seen.queue.state === "UNMERGEABLE") return { ok: true, summary: summarize("queue_failed", seen) };
    } else if (sawQueue || seen.removal) {
      observed();
      // GitHub can drop the entry a moment before the pull request reads MERGED, so an ejection
      // stands only once the entry has stayed missing for the whole confirmation interval. A removal
      // this call did not see happen (#3712) is confirmed the same way, from its first observation.
      // Another removal (the entry was queued again and left again) gets its own whole interval. Its
      // identity is the timeline's own, whether or not it could be tied to this head.
      const removedAt = seen.lastRemoval?.removedAt ?? null;
      if (removedAt !== null && confirming !== null && removedAt !== confirming) vanishedAt = null;
      confirming = removedAt ?? confirming;
      vanishedAt ??= now();
      const missingFor = now() - vanishedAt;
      if (missingFor >= EJECTION_CONFIRM_MS) return { ok: true, summary: summarize("queue_ejected", seen) };
      // Unconfirmed at the deadline: report a timeout rather than an ejection that may be a merge.
      if (now() >= deadline) return { ok: true, summary: summarize("timeout", seen) };
      if (!await pause(EJECTION_CONFIRM_MS - missingFor)) return { ok: false, error: "request cancelled" };
      continue;
    } else {
      vanishedAt = null;
      confirming = null;
      const initial = evaluateCommitChecks(seen.headSha, seen.rollup, required.names, required.apps, seen.mergeStateStatus);
      let skipReadFailed = false;
      if (initial.requiredState === "pending" && initial.complete &&
          !(input.returnOnAnyFailure && initial.summary.failedJobs.length > 0)) {
        seen.admittedSkippedRuns = await admittedSkippedRuns(async (args) => {
          const response = await gh(args);
          if (response.code !== null && transient(response)) skipReadFailed = true;
          return response;
        }, repository, seen, required);
        if (deps.signal?.aborted) return { ok: false, error: "request cancelled" };
        if (readCutOff) return timedOut();
      }
      const checks = evaluateCommitChecks(seen.headSha, seen.rollup, required.names, required.apps, seen.mergeStateStatus, seen.admittedSkippedRuns);
      // Optional provenance can make a failure ambiguous. A definitive independent failure can
      // still end the wait immediately.
      const unresolved = seen.workflowRetry ?? new Set<string>();
      const contexts = record(record(seen.rollup)?.contexts);
      const independent = unresolved.size > 0 ? evaluateCommitChecks(seen.headSha, {
        contexts: { ...contexts, nodes: (Array.isArray(contexts?.nodes) ? contexts.nodes : [])
          .filter((raw) => {
            const node = checkNode(raw);
            return !unresolved.has(JSON.stringify([node?.appId, node?.name]));
          }) },
      }, required.names, required.apps, seen.mergeStateStatus, seen.admittedSkippedRuns) : checks;
      const independentFailure = independent.requiredState === "failed" ||
        (input.returnOnAnyFailure && independent.summary.failedJobs.length > 0);
      const observedFailure = checks.requiredState === "failed" ||
        (input.returnOnAnyFailure && checks.summary.failedJobs.length > 0);
      if (skipReadFailed && checks.requiredState === "pending") {
        if (!await retry("GitHub could not confirm skipped required checks")) return { ok: false, error: "request cancelled" };
        continue;
      }
      if (observedFailure && unresolved.size > 0 && !independentFailure) {
        if (!await retry("GitHub could not confirm workflow identities")) return { ok: false, error: "request cancelled" };
        continue;
      }
      observed();
      if (checks.requiredState === "failed" || (input.returnOnAnyFailure && checks.summary.failedJobs.length > 0)) {
        return { ok: true, summary: summarize("checks_failed", seen) };
      }
      if (checks.requiredState === "none") return { ok: true, summary: summarize("no_required_checks", seen) };
      // Past one page of contexts an unseen one could still fail, so a pass then also needs GitHub's
      // own merge state to confirm that every requirement is met.
      if (checks.requiredState === "passed" && (checks.complete || REQUIREMENTS_MET.has(seen.mergeStateStatus ?? ""))) {
        return { ok: true, summary: summarize("checks_passed", seen) };
      }
    }

    if (!await pause(intervalMs)) return { ok: false, error: "request cancelled" };
  }
}

/** A check rollup reduced to one word, or null when nothing was reported. */
export type QueueGroupChecks = "passing" | "failing" | "pending" | null;

/** One read of a pull request's merge-queue state (#604): no wait, no required-check rules. */
export interface PullRequestQueueRead {
  state: "open" | "closed" | "merged";
  headSha: string;
  /** The base branch has a merge queue; null when GitHub did not say. */
  mergeQueueEnabled: boolean | null;
  entry: null | {
    /** GitHub's `MergeQueueEntryState`, as GitHub spells it. */
    state: string;
    position: number | null;
    enqueuedAt: string | null;
    /** The merge group's checks: its required checks when GitHub marks any, otherwise every check. */
    groupChecks: QueueGroupChecks;
  };
  /** GitHub's latest removal of the current head from the queue, when no entry replaced it. */
  removal: null | { reason: string | null; removedAt: string };
}

/**
 * Read a pull request's merge-queue entry and its current head's latest removal with the wait's own
 * query and parser (one GraphQL call). The removal is attributed to the current head exactly as a
 * wait attributes it, so a summary and a wait never disagree about whether it was ejected.
 */
export async function readPullRequestQueue(
  repository: string,
  number: number,
  gh: GhRunner,
): Promise<{ ok: true; value: PullRequestQueueRead } | { ok: false; error: string }> {
  const ref = githubRepository({ repository, number });
  if (!ref) return { ok: false, error: "a valid GitHub repository and pull request number are required" };
  const read = await graphqlRead(gh, [
    "-f", `query=${PULL_REQUEST_WAIT_QUERY}`, "-f", `owner=${ref.owner}`, "-f", `name=${ref.name}`, "-F", `number=${number}`,
  ], `could not read ${ref.owner}/${ref.name}#${number}`, observation);
  if (!read.ok) return { ok: false, error: read.error };
  const seen = read.value;
  const queue = seen.state === "open" ? seen.queue : null;
  let groupChecks: QueueGroupChecks = null;
  if (queue?.headSha) {
    const group = evaluateCommitChecks(queue.headSha, queue.rollup, []);
    const other = group.summary.other;
    const seen: QueueGroupChecks = group.requiredState === "failed" ? "failing" : group.requiredState === "pending" ? "pending"
      : group.requiredState === "passed" ? "passing"
      : other.failed > 0 ? "failing" : other.pending > 0 ? "pending" : other.passed > 0 ? "passing" : null;
    // One read sees the first page of contexts only. A failure seen there is real; anything else
    // could still change on a later page, so it stays unknown rather than passing or pending.
    groupChecks = group.complete || seen === "failing" ? seen : null;
  }
  return {
    ok: true,
    value: {
      state: seen.state,
      headSha: seen.headSha,
      mergeQueueEnabled: seen.mergeQueueEnabled,
      entry: queue ? { state: queue.state, position: queue.position, enqueuedAt: queue.enqueuedAt, groupChecks } : null,
      removal: seen.state === "open" ? headRemoval(seen) ?? null : null,
    },
  };
}
