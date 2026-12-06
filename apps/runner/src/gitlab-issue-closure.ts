/**
 * GitLab issue closure and campaign issue reads (#3539, protocol v249): the GitLab counterpart of
 * `inspectGithubIssueClosure`, run through the session's own `glab` login and always naming the
 * host. Every read is bounded and validated against GitLab's documented API shape; a list that
 * reaches its bound is a refusal, never a partial answer. Every failure is a fixed sentence that
 * names GitLab, never `glab` output.
 */
import { createHash } from "node:crypto";
import type { GithubIssueClosureInspection, GithubIssueClosureSnapshot } from "@wollipog/protocol";
import { campaignIssueForgeUrl, campaignRepositoryLocation } from "@wollipog/protocol";
import { classifyGlabFailure } from "./campaign-gitlab-status.js";
import { parseForgeRemote } from "./git-ops.js";
import { closureDigestPullRequest, IssueClosureInspectionError } from "./github-issue-closure.js";

type Run = (command: string, args: string[]) => Promise<string>;

/** GitLab lists are read one page of 100; a full page cannot prove the list is complete. */
const PAGE = 100;
/** Bounded pages for unknown-history (`campaignPullRequests === null`) project-wide GraphQL scans
 * (`state: all, sort: CREATED_ASC`, compact projection without descriptions). Exceeding this cap
 * fails closed rather than guessing from clock heuristics. */
const MAX_NULL_SCAN_PAGES = 10;
const SHA = /^[0-9a-f]{40}$/u;

/** A non-GitHub origin that can name a host-qualified GitLab project, or null. The host is lower
 * case; the project keeps the origin's spelling until GitLab confirms it. */
export function gitlabIssueOrigin(origin: string): { host: string; project: string } | null {
  const parsed = parseForgeRemote(origin);
  if (!parsed || parsed.provider === "github") return null;
  const location = campaignRepositoryLocation(`${parsed.host.toLowerCase()}/${parsed.project}`);
  return location?.forge === "gitlab" ? { host: location.host, project: location.project } : null;
}

function record(value: unknown, error: () => Error): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw error();
  return value as Record<string, unknown>;
}

/** A fixed sentence for a failed `glab` run; only `glab`'s status words are matched, never echoed. */
function glabFailure(error: unknown, host: string): string {
  const failure = error as { stdout?: unknown; stderr?: unknown; code?: unknown; killed?: unknown; signal?: unknown; message?: unknown };
  const reason = classifyGlabFailure({
    stdout: typeof failure?.stdout === "string" ? failure.stdout : "",
    stderr: typeof failure?.stderr === "string" ? failure.stderr : String(failure?.message ?? ""),
    code: typeof failure?.code === "number" || typeof failure?.code === "string" ? failure.code : 1,
    timedOut: failure?.killed === true || typeof failure?.signal === "string",
  });
  const words: Record<string, string> = {
    forge_cli_missing: "GitLab issue access requires glab in this session's context",
    forge_unauthenticated: `glab in this session's context is not signed in to GitLab at ${host}`,
    forge_unreachable: `GitLab at ${host} could not be reached`,
    forge_rate_limited: `GitLab at ${host} rate-limited this glab login`,
    forge_not_found: "GitLab has no such project, issue or merge request, or this glab login cannot see it",
  };
  return words[reason] ?? "GitLab could not provide complete issue evidence";
}

/** One `glab api` read, parsed. Failures become `fail(sentence)`. */
async function glabRead(run: Run, host: string, path: string, fail: (message: string) => Error): Promise<unknown> {
  let stdout: string;
  try {
    stdout = await run("glab", ["api", path, "--hostname", host]);
  } catch (error) {
    throw fail(glabFailure(error, host));
  }
  try {
    return JSON.parse(stdout);
  } catch {
    throw fail("GitLab returned incomplete issue evidence");
  }
}

/** One `glab api graphql` read, parsed and checked for GraphQL errors. */
async function glabGraphql(
  run: Run,
  host: string,
  query: string,
  variables: Record<string, string>,
  fail: (message: string) => Error,
): Promise<Record<string, unknown>> {
  const args = ["api", "graphql", "--hostname", host, "-f", `query=${query}`];
  for (const [key, value] of Object.entries(variables)) args.push("-f", `${key}=${value}`);
  let stdout: string;
  try {
    stdout = await run("glab", args);
  } catch (error) {
    throw fail(glabFailure(error, host));
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    throw fail("GitLab returned incomplete issue evidence");
  }
  const response = record(parsed, () => fail("GitLab returned incomplete issue evidence"));
  if (response.errors && (!Array.isArray(response.errors) || response.errors.length > 0)) {
    throw fail("GitLab could not provide complete issue evidence");
  }
  return record(response.data, () => fail("GitLab returned incomplete issue evidence"));
}

export interface GitlabProject {
  host: string;
  /** GitLab's own `path_with_namespace`. */
  project: string;
  /** `${host}/${project}`, the campaign repository. */
  repository: string;
  encoded: string;
  id: number;
  webUrl: string;
  defaultBranch: string | null;
}

/** Read the origin's project and prove it is the same project, at the host the origin names. */
export async function readGitlabProject(run: Run, origin: { host: string; project: string }, fail: (message: string) => Error): Promise<GitlabProject> {
  const encoded = encodeURIComponent(origin.project);
  const raw = record(await glabRead(run, origin.host, `projects/${encoded}`, fail), () => fail("GitLab returned incomplete project evidence"));
  const path = raw.path_with_namespace;
  if (typeof path !== "string" || path.toLowerCase() !== origin.project.toLowerCase() || !Number.isSafeInteger(raw.id) || (raw.id as number) < 1 ||
      (raw.web_url !== `https://${origin.host}/${path}` && raw.web_url !== `http://${origin.host}/${path}`) ||
      (raw.default_branch !== null && raw.default_branch !== undefined && (typeof raw.default_branch !== "string" || !raw.default_branch))) {
    throw fail("GitLab project identity is invalid");
  }
  const repository = `${origin.host}/${path}`;
  if (campaignRepositoryLocation(repository)?.forge !== "gitlab") throw fail("GitLab project identity is invalid");
  return { host: origin.host, project: path, repository, encoded: encodeURIComponent(path), id: raw.id as number,
    webUrl: raw.web_url as string, defaultBranch: typeof raw.default_branch === "string" ? raw.default_branch : null };
}

export interface GitlabIssue {
  id: number;
  iid: number;
  title: string;
  description: string;
  state: "OPEN" | "CLOSED";
  url: string;
  updatedAt: string;
  assignees: string[];
  labels: string[];
}

/** Read one issue of `project`, proving its number, project and web address. */
export async function readGitlabIssue(run: Run, project: GitlabProject, iid: number, fail: (message: string) => Error): Promise<GitlabIssue> {
  const invalid = () => fail("GitLab issue identity is invalid");
  const raw = record(await glabRead(run, project.host, `projects/${project.encoded}/issues/${iid}`, fail), invalid);
  const url = `${project.webUrl}/-/issues/${iid}`;
  const state = raw.state === "opened" ? "OPEN" : raw.state === "closed" ? "CLOSED" : null;
  if (raw.iid !== iid || !Number.isSafeInteger(raw.id) || raw.project_id !== project.id || raw.web_url !== url ||
      !campaignIssueForgeUrl(url, project.repository, "issue", iid) || !state ||
      typeof raw.title !== "string" || typeof raw.updated_at !== "string" ||
      (typeof raw.description !== "string" && raw.description !== null) ||
      !Array.isArray(raw.assignees) || raw.assignees.length > PAGE || !Array.isArray(raw.labels) || raw.labels.length > PAGE) throw invalid();
  const assignees = raw.assignees.map((item) => {
    const username = record(item, invalid).username;
    if (typeof username !== "string") throw invalid();
    return username;
  }).sort();
  const labels = raw.labels.map((label) => {
    if (typeof label !== "string") throw invalid();
    return label;
  }).sort();
  return { id: raw.id as number, iid, title: raw.title, description: raw.description ?? "", state, url,
    updatedAt: raw.updated_at, assignees, labels };
}

const closureError = (message: string) => new IssueClosureInspectionError(message);

async function boundedList(run: Run, project: GitlabProject, path: string): Promise<unknown[]> {
  const list = await glabRead(run, project.host, path, closureError);
  if (!Array.isArray(list)) throw closureError("GitLab returned incomplete issue evidence");
  if (list.length >= PAGE) throw closureError("Issue closure requires complete evidence; GitLab's bounded inspection limit was exceeded");
  return list;
}

type Relevant = { number: number; title: string; url: string; headSha: string; body: string; updatedAt: string };

/** The GitLab half of `inspectGithubIssueClosure`, with the same result shape and digest. */
export async function inspectGitlabIssueClosure(
  issue: number,
  run: Run,
  origin: { host: string; project: string },
  deliveryPullRequests?: Array<{ number: number; headSha: string }>,
  campaignPullRequests?: number[] | null,
): Promise<GithubIssueClosureInspection> {
  if (campaignPullRequests !== undefined && campaignPullRequests !== null && (!Array.isArray(campaignPullRequests) || campaignPullRequests.length > 10_000 ||
      campaignPullRequests.some((number) => !Number.isSafeInteger(number) || number < 1))) {
    throw closureError("Campaign pull-request identities are incomplete");
  }
  const project = await readGitlabProject(run, origin, closureError);
  const target = await readGitlabIssue(run, project, issue, closureError);
  const base = `projects/${project.encoded}`;
  // Merge requests that close the issue on merge (returned across all states without a state filter).
  const closing = await boundedList(run, project, `${base}/issues/${issue}/closed_by?per_page=${PAGE}`);
  const invalidMr = () => closureError("GitLab merge-request evidence is invalid");
  const evidence = (raw: unknown): Relevant | null => {
    const mr = record(raw, invalidMr);
    // Other projects' merge requests and closed or merged ones are not conflict evidence. A
    // `locked` one is mid-merge: unresolved work, so it counts as open.
    if ((mr.state !== "opened" && mr.state !== "locked") || mr.project_id !== project.id) return null;
    if (!Number.isSafeInteger(mr.iid) || (mr.iid as number) < 1 || mr.web_url !== `${project.webUrl}/-/merge_requests/${mr.iid}` ||
        typeof mr.sha !== "string" || !SHA.test(mr.sha) || typeof mr.title !== "string" ||
        (typeof mr.description !== "string" && mr.description !== null) || typeof mr.updated_at !== "string") throw invalidMr();
    return { number: mr.iid as number, title: mr.title, url: mr.web_url as string, headSha: mr.sha,
      body: (mr.description ?? "") as string, updatedAt: mr.updated_at };
  };
  const graphqlEvidence = (raw: unknown): Relevant | null => {
    const mr = record(raw, invalidMr);
    const state = typeof mr.state === "string" ? mr.state.toLowerCase() : "";
    if (state === "closed" || state === "merged") return null;
    if (state !== "opened" && state !== "locked") throw invalidMr();
    const iid = typeof mr.iid === "string" && /^[1-9][0-9]*$/u.test(mr.iid) ? Number(mr.iid)
      : Number.isSafeInteger(mr.iid) && (mr.iid as number) >= 1 ? (mr.iid as number) : Number.NaN;
    if (!Number.isSafeInteger(iid) || iid < 1 || mr.webUrl !== `${project.webUrl}/-/merge_requests/${iid}` ||
        typeof mr.diffHeadSha !== "string" || !SHA.test(mr.diffHeadSha) || typeof mr.title !== "string") throw invalidMr();
    return { number: iid, title: mr.title, url: mr.webUrl, headSha: mr.diffHeadSha, body: "", updatedAt: "" };
  };
  const graphqlPage = async (query: string, variables: Record<string, string>) => {
    const data = await glabGraphql(run, project.host, query, variables, closureError);
    const projectNode = record(data.project, () => closureError("GitLab project identity is invalid"));
    if (typeof projectNode.fullPath !== "string" || projectNode.fullPath.toLowerCase() !== project.project.toLowerCase()) {
      throw closureError("GitLab project identity is invalid");
    }
    const connection = record(projectNode.mergeRequests, () => closureError("GitLab returned incomplete issue evidence"));
    const pageInfo = record(connection.pageInfo, () => closureError("GitLab returned incomplete issue evidence"));
    if (typeof pageInfo.hasNextPage !== "boolean" || !Array.isArray(connection.nodes)) {
      throw closureError("GitLab returned incomplete issue evidence");
    }
    return { nodes: connection.nodes, hasNextPage: pageInfo.hasNextPage, endCursor: pageInfo.endCursor };
  };
  const relevant = new Map<number, Relevant>();
  const listed = new Map<number, Relevant>();
  if (campaignPullRequests === undefined) {
    // Legacy/standalone relatedness: issue-linked, closing, and mentioning open MRs.
    const related = await boundedList(run, project, `${base}/issues/${issue}/related_merge_requests?per_page=${PAGE}`);
    const open = await boundedList(run, project, `${base}/merge_requests?state=opened&per_page=${PAGE}`);
    const mention = new RegExp(`(?:^|[^A-Za-z0-9_/])#${issue}(?![0-9])`, "u");
    for (const raw of open) {
      const mr = evidence(raw);
      if (!mr) continue;
      listed.set(mr.number, mr);
      const text = `${mr.title}\n${mr.body}`;
      if (mention.test(text) || text.includes(target.url)) relevant.set(mr.number, mr);
    }
    for (const raw of related) {
      const mr = evidence(raw);
      // The project list's row is preferred, so one merge request has one digest input.
      if (mr && !relevant.has(mr.number)) relevant.set(mr.number, listed.get(mr.number) ?? mr);
    }
  } else if (campaignPullRequests === null) {
    // Unknown/unreadable campaign ledger: conservative project-wide GraphQL scan across all states
    // in immutable `CREATED_ASC` order, omitting descriptions to stay well inside the command
    // buffer. Any incomplete scan (`hasNextPage` past `MAX_NULL_SCAN_PAGES`) fails closed.
    const related = await boundedList(run, project, `${base}/issues/${issue}/related_merge_requests?per_page=${PAGE}`);
    const query = `query($fullPath:ID!,$after:String){project(fullPath:$fullPath){fullPath mergeRequests(state:all,sort:CREATED_ASC,first:${PAGE},after:$after){nodes{iid title webUrl diffHeadSha state} pageInfo{hasNextPage endCursor}}}}`;
    const seenCursors = new Set<string>();
    let after: string | undefined;
    for (let page = 0; ; page++) {
      const result = await graphqlPage(query, after === undefined ? { fullPath: project.project } : { fullPath: project.project, after });
      for (const raw of result.nodes) {
        const mr = graphqlEvidence(raw);
        if (!mr) continue;
        if (!listed.has(mr.number)) listed.set(mr.number, mr);
        if (!relevant.has(mr.number)) relevant.set(mr.number, listed.get(mr.number) ?? mr);
      }
      if (!result.hasNextPage) break;
      if (page + 1 >= MAX_NULL_SCAN_PAGES) {
        throw closureError("Issue closure requires complete evidence; GitLab's bounded inspection limit was exceeded");
      }
      if (typeof result.endCursor !== "string" || !result.endCursor || seenCursors.has(result.endCursor)) {
        throw closureError("GitLab returned incomplete issue evidence");
      }
      seenCursors.add(result.endCursor);
      after = result.endCursor;
    }
    for (const raw of related) {
      const mr = evidence(raw);
      if (mr && !relevant.has(mr.number)) relevant.set(mr.number, listed.get(mr.number) ?? mr);
    }
  } else {
    // Explicit campaign MRs (#5100): read all retained IIDs in compact GraphQL batches (`state: all`,
    // omitting descriptions) so `opened` and `locked` MRs are observed atomically without scanning
    // unrelated open MRs or tripping on large historical descriptions.
    const uniqueCampaign = [...new Set(campaignPullRequests)].sort((a, b) => a - b);
    for (let offset = 0; offset < uniqueCampaign.length; offset += PAGE) {
      const batch = uniqueCampaign.slice(offset, offset + PAGE);
      const iidsLiteral = JSON.stringify(batch.map(String));
      const query = `query($fullPath:ID!){project(fullPath:$fullPath){fullPath mergeRequests(state:all,iids:${iidsLiteral},first:${PAGE}){nodes{iid title webUrl diffHeadSha state} pageInfo{hasNextPage}}}}`;
      const result = await graphqlPage(query, { fullPath: project.project });
      if (result.hasNextPage) {
        throw closureError("Issue closure requires complete evidence; GitLab's bounded inspection limit was exceeded");
      }
      for (const raw of result.nodes) {
        const mr = graphqlEvidence(raw);
        if (!mr || !batch.includes(mr.number)) continue;
        if (!listed.has(mr.number)) listed.set(mr.number, mr);
        if (!relevant.has(mr.number)) relevant.set(mr.number, listed.get(mr.number) ?? mr);
      }
    }
  }
  for (const raw of closing) {
    const mr = evidence(raw);
    if (mr && !relevant.has(mr.number)) relevant.set(mr.number, listed.get(mr.number) ?? mr);
  }
  // GitLab's `closed_by` lists the merge requests that close the issue when merged.
  const closesIssue = new Set(closing.flatMap((raw) => evidence(raw)?.number ?? []));
  const sorted = [...relevant.values()].sort((a, b) => a.number - b.number)
    .map(({ number, title, url, headSha }) => ({ number, title, url, headSha, closesIssue: closesIssue.has(number) }));
  const delivery: NonNullable<GithubIssueClosureInspection["delivery"]> = [];
  if (deliveryPullRequests !== undefined) {
    if (!deliveryPullRequests.length || deliveryPullRequests.length > 100) throw closureError("Completed closure requires bounded actual merged merge-request evidence");
    if (!project.defaultBranch) throw closureError("GitLab project has no default branch to prove delivery against");
    for (const ref of deliveryPullRequests) {
      if (!Number.isSafeInteger(ref.number) || ref.number < 1 || !SHA.test(ref.headSha)) throw closureError("Invalid delivered merge-request reference");
      const notMerged = () => closureError("Delivery merge request has not actually merged at the verified head into the GitLab default branch");
      const mr = record(await glabRead(run, project.host, `${base}/merge_requests/${ref.number}`, closureError), notMerged);
      const mergeCommitSha = mr.merge_commit_sha ?? mr.squash_commit_sha;
      if (mr.iid !== ref.number || mr.state !== "merged" || mr.sha !== ref.headSha || mr.target_branch !== project.defaultBranch ||
          mr.target_project_id !== project.id || typeof mergeCommitSha !== "string" || !SHA.test(mergeCommitSha)) throw notMerged();
      const mergeBase = record(await glabRead(run, project.host,
        `${base}/repository/merge_base?refs[]=${mergeCommitSha}&refs[]=${encodeURIComponent(project.defaultBranch)}`, closureError),
      () => closureError("Delivery merge is not contained in the GitLab default branch"));
      if (mergeBase.id !== mergeCommitSha) throw closureError("Delivery merge is not contained in the GitLab default branch");
      delivery.push({ number: ref.number, headSha: ref.headSha, mergeCommitSha });
    }
  }
  // Bind campaign-relatedness approvals to a distinct digest domain (#5100) so a legacy runner
  // (which ignores `campaignPullRequests` on GitLab) cannot validate an approval across rollback.
  const forgeDigest = createHash("sha256").update(JSON.stringify({
    repository: project.repository, issue, id: String(target.id), title: target.title, body: target.description,
    state: target.state, updatedAt: target.updatedAt, assignees: target.assignees, labels: target.labels,
    relevant: sorted.map(closureDigestPullRequest),
    ...(campaignPullRequests === undefined ? {} : { campaignRelatedness: true }),
  })).digest("hex");
  return { repository: project.repository, issue, title: target.title, url: target.url, state: target.state, forgeDigest,
    ...(campaignPullRequests === undefined ? {} : { campaignPullRequests: campaignPullRequests === null ? null : [...campaignPullRequests] }),
    openPullRequests: sorted, ...(deliveryPullRequests === undefined ? {} : { delivery }) };
}

/** The text a closure posts as a note before closing, or undefined for none. A not-planned closure
 * always states its reason, since GitLab issues have no close reason of their own. */
export function gitlabClosureNote(snapshot: Pick<GithubIssueClosureSnapshot, "reason" | "explanation" | "comment">): string | undefined {
  if (snapshot.reason === "not_planned") {
    return `Closed as not planned: ${snapshot.explanation}${snapshot.comment === undefined ? "" : `\n\n${snapshot.comment}`}`;
  }
  return snapshot.comment;
}

/** Verify the GitLab issue state after closing without re-scanning project merge-request lists
 * (#5100), so a busy project with >= 100 unrelated open MRs cannot turn a closed issue uncertain. */
export async function verifyGitlabIssueClosed(run: Run, snapshot: Pick<GithubIssueClosureSnapshot, "repository" | "issue">): Promise<boolean> {
  const origin = gitlabIssueOrigin((await run("git", ["remote", "get-url", "origin"])).trim());
  if (!origin) return false;
  const project = await readGitlabProject(run, origin, closureError);
  if (project.repository !== snapshot.repository) return false;
  const target = await readGitlabIssue(run, project, snapshot.issue, closureError);
  return target.state === "CLOSED";
}

/** The GitLab mutation: the note (if any), then the close. Each runs once; a failure propagates to
 * the caller, which reports the outcome as uncertain and never retries. */
export async function closeGitlabIssue(run: Run, snapshot: GithubIssueClosureSnapshot): Promise<void> {
  const location = campaignRepositoryLocation(snapshot.repository);
  if (location?.forge !== "gitlab") throw new IssueClosureInspectionError("GitLab issue closure requires a GitLab repository");
  const host = location.host.toLowerCase();
  const path = `projects/${encodeURIComponent(location.project)}/issues/${snapshot.issue}`;
  const note = gitlabClosureNote(snapshot);
  if (note !== undefined) await run("glab", ["api", "--method", "POST", `${path}/notes`, "--hostname", host, "-f", `body=${note}`]);
  await run("glab", ["api", "--method", "PUT", path, "--hostname", host, "-f", "state_event=close"]);
}
