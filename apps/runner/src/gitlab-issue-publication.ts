import { campaignPublicationSubject, gitlabPublicationPayloadValid, type ForgeDecisionAction } from "@wollipog/protocol";
import type { GlabRunner } from "./campaign-gitlab-status.js";
import type { ForgeDecisionActionResult, IssuePublicationSteps } from "./forge-decision-action.js";
import { readGitlabIssue, readGitlabProject, type GitlabProject } from "./gitlab-issue-closure.js";

type Run = Parameters<typeof readGitlabProject>[0];
type Publication = Extract<ForgeDecisionAction, { kind: "issue_publication" | "issue_publication_observe" }>;

const fail = (message: string) => new Error(message);

function receipt(project: GitlabProject, row: Record<string, unknown>) {
  const issue = row?.iid;
  if (typeof issue !== "number" || !Number.isSafeInteger(issue) || issue < 1 || row.project_id !== project.id ||
      row.web_url !== `${project.webUrl}/-/issues/${issue}`) throw fail("Invalid GitLab issue identity");
  return { issue, issueUrl: row.web_url };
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
    return { ...receipt(project, row), title: row.title as string };
  });
}

export async function gitlabPublicationTitles(run: Run, origin: { host: string; project: string }, title: string) {
  const project = await readGitlabProject(run, origin, fail);
  const recent = await issuePage(run, project);
  const matches = await issuePage(run, project, campaignPublicationSubject(title));
  return [...recent, ...matches];
}

/** Resolve the approved path to GitLab's numeric project ID before fencing the single POST.
 * After dispatch even a lost or malformed response can mean success. Never release that fence. */
export async function gitlabIssuePublication(action: Publication, origin: { host: string; project: string },
  glab: GlabRunner, steps: IssuePublicationSteps): Promise<ForgeDecisionActionResult & { issue?: number; issueUrl?: string }> {
  if (typeof action.title !== "string" || !action.title || typeof action.body !== "string" ||
      !Array.isArray(action.labels) || action.labels.some((label) => typeof label !== "string") ||
      !gitlabPublicationPayloadValid(action.body, action.labels)) {
    return { outcome: "refused", refusal: { reason: "publication_refused", summary: "Invalid GitLab issue payload." } };
  }
  const run: Run = async (_, args) => {
    const result = await glab(args);
    if (result.code !== null || result.timedOut) throw result;
    return result.stdout;
  };
  let project: GitlabProject;
  try {
    project = await readGitlabProject(run, origin, fail);
  } catch {
    return { outcome: "refused", refusal: { reason: "forge_unavailable",
      summary: `Check the Location's glab login and project access at ${origin.host}. GitLab could not verify the approved project.` } };
  }
  if (action.kind === "issue_publication_observe") {
    const candidates = action.issue === undefined
      ? (await issuePage(run, project)).filter((row) => row.title === action.title) : [{ issue: action.issue }];
    if (candidates.length !== 1) return { outcome: "uncertain" };
    const iid = candidates[0]!.issue;
    if (!Number.isSafeInteger(iid) || iid < 1) return { outcome: "uncertain" };
    const issue = await readGitlabIssue(run, project, iid, fail);
    return issue.title === action.title && issue.description === action.body &&
      JSON.stringify(issue.labels) === JSON.stringify([...action.labels].sort())
      ? { outcome: "already_published", issue: iid, issueUrl: issue.url } : { outcome: "uncertain" };
  }
  const payload = JSON.stringify({ title: action.title, description: action.body, labels: action.labels.join(",") });
  return steps.withPayloadFile(payload, async (path) => {
    if (!steps.fence()) return { outcome: "uncertain" };
    const result = await glab(["api", `projects/${project.id}/issues`, "--hostname", project.host,
      "--method", "POST", "--header", "Content-Type: application/json", "--input", path]);
    if (result.code !== null || result.timedOut) return { outcome: "uncertain" };
    return { outcome: "published", ...receipt(project, JSON.parse(result.stdout)) };
  });
}
