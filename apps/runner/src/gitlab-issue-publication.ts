import { campaignPublicationSubject, campaignPublicationTitle, gitlabPublicationPayloadValid, validGitlabPublisher,
  type ForgeDecisionAction, type IssuePublisher } from "@wollipog/protocol";
import type { GlabRunner } from "./campaign-gitlab-status.js";
import type { ForgeDecisionActionResult, IssuePublicationSteps } from "./forge-decision-action.js";
import { readGitlabIssue, readGitlabProject, type GitlabProject } from "./gitlab-issue-closure.js";

type Run = Parameters<typeof readGitlabProject>[0];
type Publication = Extract<ForgeDecisionAction, { kind: "issue_publication" | "issue_publication_observe" }>;

const fail = (message: string) => new Error(message);

function publicationReader(glab: GlabRunner): Run {
  return async (_, args) => {
    const result = await glab(args);
    if (result.code !== null || result.timedOut) throw fail("GitLab unavailable");
    return result.stdout;
  };
}

/** Check local configuration before sending credentials to a requester-named host. */
export async function inspectGitlabPublisher(glab: GlabRunner, origin: { host: string; project: string }, labels: string[] = []) {
  const run = publicationReader(glab);
  const { host } = origin;
  if (host !== "gitlab.com" &&
      (await run("glab", ["config", "get", "api_protocol", "--host", host, "--global"])).trim() !== "https") {
    throw fail("Unsupported GitLab host");
  }
  const project = await readGitlabProject(run, origin, fail);
  const user = JSON.parse(await run("glab", ["api", "user", "--hostname", host]));
  const publisher: IssuePublisher = { login: user.username, accountId: user.id,
    gitlab: { host, project: project.project, projectId: project.id } };
  if (!project.issuesAvailable || project.webUrl !== `https://${host}/${project.project}` ||
      user.state !== "active" || !validGitlabPublisher(publisher, project.repository)) throw fail("Invalid GitLab publisher");
  // GitLab can create unknown project labels as a side effect of issue creation.
  // Require positive evidence for every name, even if a page of labels is incomplete.
  if (labels.length) {
    const rows: unknown = JSON.parse(await run("glab", ["api",
      `projects/${project.id}/labels?include_ancestor_groups=true&per_page=100`, "--hostname", host]));
    if (!Array.isArray(rows) || !labels.every(label => rows.some(row => row?.name === label))) {
      throw fail("Unverified GitLab labels");
    }
  }
  return { publisher, project };
}

function samePublisher(approved: IssuePublisher, current: IssuePublisher) {
  return approved.login === current.login && approved.accountId === current.accountId &&
    approved.gitlab?.host === current.gitlab?.host && approved.gitlab?.project === current.gitlab?.project &&
    approved.gitlab?.projectId === current.gitlab?.projectId;
}

function issueNumber(project: GitlabProject, row: Record<string, unknown>) {
  const issue = row?.iid;
  if (typeof issue !== "number" || !Number.isSafeInteger(issue) || issue < 1 ||
      row.project_id !== project.id) throw fail("Invalid GitLab issue identity");
  return issue;
}

/** Check the latest page as well as title search, which can lag. A full search page
 * cannot establish that all matches have been inspected. */
async function issuePage(run: Run, project: GitlabProject, subject?: string) {
  const query = subject === undefined ? "order_by=created_at&sort=desc" : `in=title&search=${encodeURIComponent(subject)}`;
  const rows: unknown = JSON.parse(await run("glab", ["api",
    `projects/${project.id}/issues?scope=all&state=all&per_page=100&${query}`, "--hostname", project.host]));
  if (!Array.isArray(rows) || rows.length > 100 || (subject !== undefined && rows.length === 100)) throw fail("Incomplete GitLab issue search");
  return rows.map((row) => {
    if (typeof row?.title !== "string") throw fail("Invalid GitLab issue title");
    // Lists can include other work item types. Only the create receipt and the individual
    // issue read establish a published URL, never a list row.
    return { issue: issueNumber(project, row), title: row.title as string };
  });
}

export async function gitlabPublicationTitles(run: Run, origin: { host: string; project: string }, title: string) {
  const project = await readGitlabProject(run, origin, fail);
  const recent = await issuePage(run, project);
  const matches = await issuePage(run, project, campaignPublicationSubject(title));
  return [...recent, ...matches];
}

/** Resolve the approved path to GitLab's numeric project ID before fencing the single POST.
 * After dispatch even a lost or malformed response can mean success. Only an explicit
 * rejection in the HTTP status line can release the fence, never text in the body or stderr. */
export async function gitlabIssuePublication(action: Publication, origin: { host: string; project: string },
  glab: GlabRunner, steps: IssuePublicationSteps): Promise<ForgeDecisionActionResult & { issue?: number; issueUrl?: string }> {
  if (typeof action.title !== "string" || !action.title || typeof action.body !== "string" ||
      !Array.isArray(action.labels) || action.labels.some((label) => typeof label !== "string") ||
      !gitlabPublicationPayloadValid(action.body, action.labels)) {
    return { outcome: "refused", refusal: { reason: "publication_refused", summary: "Invalid GitLab issue payload." } };
  }
  const run = publicationReader(glab);
  const changed = { outcome: "refused" as const, refusal: { reason: "repository_mismatch" as const,
    summary: "The approved GitLab account or project changed. Request fresh approval." } };
  const unavailable = { outcome: "refused" as const, refusal: { reason: "forge_unavailable" as const,
    summary: `Check glab login and project access at ${origin.host}. GitLab could not verify the publication.` } };
  let project: GitlabProject;
  try {
    if (action.publisher) {
      const inspected = await inspectGitlabPublisher(glab, origin);
      if (!samePublisher(action.publisher, inspected.publisher)) return changed;
      project = inspected.project;
      if (action.kind === "issue_publication") {
        const recent = await issuePage(run, project);
        const matches = await issuePage(run, project, campaignPublicationSubject(action.title));
        if ([...recent, ...matches].some(row => campaignPublicationTitle(row.title) === campaignPublicationTitle(action.title))) {
          return { outcome: "refused", refusal: { reason: "publication_refused", summary: "A GitLab issue already has this subject." } };
        }
      }
    } else project = await readGitlabProject(run, origin, fail);
  } catch {
    return unavailable;
  }
  if (action.kind === "issue_publication_observe") {
    const candidates = action.issue === undefined
      ? (await issuePage(run, project)).filter((row) => row.title === action.title) : [{ issue: action.issue }];
    if (candidates.length !== 1) return { outcome: "uncertain" };
    const iid = candidates[0]!.issue;
    if (!Number.isSafeInteger(iid) || iid < 1) return { outcome: "uncertain" };
    const issue = await readGitlabIssue(run, project, iid, fail, action.publisher);
    return issue.title === action.title && issue.description === action.body &&
      JSON.stringify(issue.labels) === JSON.stringify([...action.labels].sort())
      ? { outcome: "already_published", issue: iid, issueUrl: issue.url } : { outcome: "uncertain" };
  }
  const payload = JSON.stringify({ title: action.title, description: action.body, labels: action.labels.join(",") });
  return steps.withPayloadFile(payload, async (path) => {
    if (action.publisher) {
      const current = await inspectGitlabPublisher(glab, origin, action.labels).catch(() => null);
      if (!current) return unavailable;
      if (!samePublisher(action.publisher, current.publisher)) return changed;
    }
    if (!steps.fence()) return { outcome: "uncertain" };
    const result = await glab(["api", `projects/${project.id}/issues`, "--hostname", project.host,
      "--method", "POST", "--include", "--header", "Content-Type: application/json", "--input", path]);
    const status = /^HTTP\/\d+(?:\.\d+)? (\d{3})\b/u.exec(result.stdout)?.[1];
    const separator = /\r?\n\r?\n/u.exec(result.stdout);
    if (result.timedOut || !status || !separator) return { outcome: "uncertain" };
    if (result.code !== null && ["400", "401", "403", "404", "422", "429"].includes(status)) {
      steps.release();
      return { outcome: "refused", refusal: { reason: "forge_refused", summary:
        `GitLab rejected issue creation (HTTP ${status}). Check glab permissions, rate limit and issue fields before retrying.` } };
    }
    if (result.code !== null || status !== "201") return { outcome: "uncertain" };
    const row = JSON.parse(result.stdout.slice(separator.index + separator[0].length));
    const issue = issueNumber(project, row);
    const issueUrl = `${project.webUrl}/-/issues/${issue}`;
    if (row.web_url !== issueUrl) return { outcome: "uncertain" };
    return { outcome: "published", issue, issueUrl };
  });
}
