import assert from "node:assert/strict";
import { test } from "node:test";
import type { GithubIssueClosureSnapshot } from "@wollipog/protocol";
import { executeGithubIssueClosure, inspectGithubIssueClosure, issueClosureRun } from "./github-issue-closure.js";
import { gitlabClosureNote, gitlabIssueOrigin } from "./gitlab-issue-closure.js";

const HEAD = "b".repeat(40);
const MERGE = "c".repeat(40);
const SQUASH = "e".repeat(40);

/** A fake `glab api` shaped on GitLab's documented REST answers, for a nested project on a
 * self-managed host. Paths are matched case-insensitively, as GitLab resolves project paths. */
function gitlab(options: { host?: string; path?: string; remote?: string } = {}) {
  const host = options.host ?? "gitlab.example.com";
  const path = options.path ?? "Platform/Backend/Service";
  const web = `https://${host}/${path}`;
  const project: Record<string, unknown> = { id: 42, path_with_namespace: path, web_url: web, default_branch: "main" };
  const issue: Record<string, unknown> = {
    id: 9001, iid: 123, project_id: 42, title: "Obsolete task", description: "Original description", state: "opened",
    web_url: `${web}/-/issues/123`, updated_at: "2026-10-01T10:00:00Z", assignees: [{ username: "worker" }], labels: ["enhancement"],
  };
  const lists = { related: [] as unknown[], closedBy: [] as unknown[], open: [] as unknown[], locked: [] as unknown[] };
  const mergeRequests = new Map<number, Record<string, unknown>>();
  let mergeBase: (commit: string) => string = (commit) => commit;
  const calls: Array<{ command: string; args: string[] }> = [];
  let remote = options.remote ?? `git@${host.replace(/:\d+$/u, "")}:${path.toLowerCase()}.git`;
  let failPut = false;
  let leaveOpen = false;
  let onQuery: ((target: string, query?: string) => void) | undefined;
  const base = `projects/${encodeURIComponent(path)}`.toLowerCase();
  const run = async (command: string, args: string[]) => {
    calls.push({ command, args });
    if (command === "git") return remote;
    assert.equal(command, "glab");
    assert.equal(args[0], "api");
    assert.equal(args[args.indexOf("--hostname") + 1], host, "every glab call names the origin's host");
    const method = args[1] === "--method" ? args[2] : "GET";
    const target = (method === "GET" ? args[1]! : args[3]!).toLowerCase();
    const field = (name: string) => {
      for (let i = 0; i < args.length - 1; i++) {
        if (args[i] === "-f" && args[i + 1]!.startsWith(`${name}=`)) return args[i + 1]!.slice(name.length + 1);
      }
      return undefined;
    };
    const queryArg = target === "graphql" ? (field("query") ?? "") : undefined;
    onQuery?.(target, queryArg);
    if (method === "POST") {
      assert.equal(target, `${base}/issues/123/notes`);
      return JSON.stringify({ id: 1 });
    }
    if (method === "PUT") {
      assert.equal(target, `${base}/issues/123`);
      assert.deepEqual(args.slice(-2), ["-f", "state_event=close"]);
      if (failPut) throw Object.assign(new Error("glab failed"), { stderr: "error connecting to gitlab.example.com", code: 1 });
      if (!leaveOpen) issue.state = "closed";
      return JSON.stringify(issue);
    }
    if (target === base) return JSON.stringify(project);
    if (target === `${base}/issues/123`) return JSON.stringify(issue);
    if (target === `${base}/issues/123/related_merge_requests?per_page=100`) return JSON.stringify(lists.related);
    if (target === `${base}/issues/123/closed_by?per_page=100`) return JSON.stringify(lists.closedBy);
    if (target === `${base}/merge_requests?state=opened&per_page=100`) return JSON.stringify(lists.open);
    if (target === `${base}/merge_requests?state=locked&per_page=100`) return JSON.stringify(lists.locked);
    if (target === "graphql") {
      const query = queryArg!;
      const fullPath = field("fullPath");
      assert.equal(fullPath?.toLowerCase(), path.toLowerCase(), "GraphQL query names the project fullPath");
      const wantsDescription = /\bdescription\b/u.test(query);
      const formatNode = (mr: Record<string, unknown>) => ({
        iid: String(mr.iid),
        title: mr.title,
        webUrl: mr.web_url,
        diffHeadSha: mr.sha,
        state: mr.state,
        ...(wantsDescription ? { description: mr.description } : {}),
      });
      const allByIid = new Map<number, Record<string, unknown>>();
      for (const raw of [...lists.open, ...lists.locked, ...mergeRequests.values()] as Array<Record<string, unknown>>) {
        if (typeof raw.iid === "number" && !allByIid.has(raw.iid)) allByIid.set(raw.iid, raw);
      }
      const counts = () => {
        const rows = [...allByIid.values()];
        return {
          all: { count: rows.length },
          closed: { count: rows.filter((mr) => mr.state === "closed").length },
          merged: { count: rows.filter((mr) => mr.state === "merged").length },
        };
      };
      const iidsMatch = /iids:(\[[^\]]*\])/u.exec(query);
      if (iidsMatch) {
        const iids = (JSON.parse(iidsMatch[1]!) as string[]).map(Number);
        const rows = iids.flatMap((iid) => (allByIid.has(iid) ? [allByIid.get(iid)!] : []));
        return JSON.stringify({
          data: {
            project: {
              fullPath: path,
              mergeRequests: { nodes: rows.map(formatNode), pageInfo: { hasNextPage: false } },
            },
          },
        });
      }
      assert.match(query, /opened:mergeRequests/u);
      assert.match(query, /locked:mergeRequests/u);
      const openRows = [...allByIid.values()].filter((mr) => mr.state === "opened");
      const lockedRows = [...allByIid.values()].filter((mr) => mr.state === "locked");
      return JSON.stringify({
        data: {
          project: {
            fullPath: path,
            ...counts(),
            opened: { nodes: openRows.slice(0, 100).map(formatNode), pageInfo: { hasNextPage: openRows.length > 100 } },
            locked: { nodes: lockedRows.slice(0, 100).map(formatNode), pageInfo: { hasNextPage: lockedRows.length > 100 } },
          },
        },
      });
    }
    const mr = /\/merge_requests\/(\d+)$/u.exec(target);
    if (mr && mergeRequests.has(Number(mr[1]))) return JSON.stringify(mergeRequests.get(Number(mr[1])));
    const bases = /\/repository\/merge_base\?refs\[\]=([0-9a-f]{40})&refs\[\]=main$/u.exec(target);
    if (bases) return JSON.stringify({ id: mergeBase(bases[1]!) });
    throw Object.assign(new Error("glab failed"), { stderr: "HTTP 404 Not Found", code: 1 });
  };
  const mergeRequest = (iid: number, extra: Record<string, unknown> = {}) => ({
    iid, project_id: 42, target_project_id: 42, state: "opened", title: "Work", description: "No mention",
    web_url: `${web}/-/merge_requests/${iid}`, sha: "a".repeat(40), updated_at: "2026-10-01T09:00:00Z",
    target_branch: "main", merge_commit_sha: null, squash_commit_sha: null, ...extra,
  });
  return { host, path, web, project, issue, lists, mergeRequests, mergeRequest, calls, run,
    setRemote: (value: string) => { remote = value; }, setMergeBase: (value: (commit: string) => string) => { mergeBase = value; },
    failPut: () => { failPut = true; }, leaveOpen: () => { leaveOpen = true; },
    setOnQuery: (value: ((target: string, query?: string) => void) | undefined) => { onQuery = value; } };
}

const mutations = (f: ReturnType<typeof gitlab>) => f.calls.filter((call) => call.args[1] === "--method");

async function snapshot(f: ReturnType<typeof gitlab>, patch: Partial<GithubIssueClosureSnapshot> = {}): Promise<GithubIssueClosureSnapshot> {
  const { state: _state, ...inspection } = await inspectGithubIssueClosure(123, f.run);
  return { ...inspection, category: "issue_closure", reason: "completed", explanation: "Retire obsolete work.",
    evidence: ["Superseded by the new design."], activeChildren: [], ...patch };
}

test("GitLab origins are recognised by host-qualified project, never as GitHub", () => {
  assert.deepEqual(gitlabIssueOrigin("git@gitlab.example.com:Platform/Backend/Service.git"), { host: "gitlab.example.com", project: "Platform/Backend/Service" });
  assert.deepEqual(gitlabIssueOrigin("https://GitLab.Example.com:8443/group/sub/project.git"), { host: "gitlab.example.com:8443", project: "group/sub/project" });
  for (const remote of ["git@github.com:team/repo.git", "git@localhost:group/project.git", "/srv/repo.git", "https://user:token@gitlab.example.com/group/project.git"]) {
    assert.equal(gitlabIssueOrigin(remote), null, remote);
  }
});

test("GitLab closure inspection reads a nested self-managed project through glab with a stable digest", async () => {
  const f = gitlab();
  const first = await inspectGithubIssueClosure(123, f.run);
  assert.equal(first.repository, "gitlab.example.com/Platform/Backend/Service");
  assert.equal(first.url, "https://gitlab.example.com/Platform/Backend/Service/-/issues/123");
  assert.equal(first.state, "OPEN");
  assert.equal(first.title, "Obsolete task");
  assert.deepEqual(first.openPullRequests, []);
  assert.ok(f.calls.every((call) => call.command === "git" || call.command === "glab"), "GitLab never runs gh");
  assert.equal((await inspectGithubIssueClosure(123, f.run)).forgeDigest, first.forgeDigest);
  for (const change of [
    () => { f.issue.description = "Edited"; }, () => { f.issue.labels = ["blocked"]; },
    () => { f.issue.assignees = [{ username: "other" }]; }, () => { f.issue.updated_at = "2026-10-02T00:00:00Z"; },
  ]) {
    change();
    assert.notEqual((await inspectGithubIssueClosure(123, f.run)).forgeDigest, first.forgeDigest);
  }
});

test("GitLab closure inspection keeps a web port in the repository", async () => {
  const f = gitlab({ host: "gitlab.example.com:8443", path: "group/sub/project", remote: "https://gitlab.example.com:8443/group/sub/project.git" });
  const inspection = await inspectGithubIssueClosure(123, f.run);
  assert.equal(inspection.repository, "gitlab.example.com:8443/group/sub/project");
  assert.equal(inspection.url, "https://gitlab.example.com:8443/group/sub/project/-/issues/123");
});

test("GitLab conflict evidence unites related, closing and mentioning open merge requests of the project", async () => {
  const f = gitlab();
  f.lists.open = [
    f.mergeRequest(77, { title: "Fix #123" }),
    f.mergeRequest(78, { description: `See ${f.web}/-/issues/123` }),
    f.mergeRequest(79),
    f.mergeRequest(80, { title: "Fix #1234 and group/other#123" }),
    f.mergeRequest(81, { description: null }),
  ];
  f.lists.related = [f.mergeRequest(81), f.mergeRequest(83, { project_id: 7, web_url: "https://gitlab.example.com/fork/service/-/merge_requests/83" }),
    f.mergeRequest(84, { state: "merged" })];
  f.lists.closedBy = [f.mergeRequest(82)];
  const inspection = await inspectGithubIssueClosure(123, f.run);
  assert.deepEqual(inspection.openPullRequests.map((mr) => mr.number), [77, 78, 81, 82]);
  assert.deepEqual(inspection.openPullRequests[0], { number: 77, title: "Fix #123", url: `${f.web}/-/merge_requests/77`, headSha: "a".repeat(40), closesIssue: false });
  assert.deepEqual(inspection.openPullRequests.map((mr) => mr.closesIssue), [false, false, false, true]);
  const digest = inspection.forgeDigest;
  // #4059: routine activity on a related merge request keeps the digest an approval was bound to.
  f.lists.open[0] = f.mergeRequest(77, { title: "Fix #123 (rebased)", sha: "d".repeat(40), updated_at: "2026-11-01T17:28:30Z",
    description: "Merged main." });
  const routine = await inspectGithubIssueClosure(123, f.run);
  assert.equal(routine.forgeDigest, digest, "a moved head, edited description or newer update keeps the digest");
  assert.equal(routine.openPullRequests[0]!.headSha, "d".repeat(40), "the displayed head is still current");
  f.lists.closedBy = [f.mergeRequest(82), f.mergeRequest(77)];
  assert.notEqual((await inspectGithubIssueClosure(123, f.run)).forgeDigest, digest, "a new closing reference changes the digest");
  f.lists.closedBy = [f.mergeRequest(82)];
  f.lists.open[0] = f.mergeRequest(77, { title: "Unrelated work" });
  assert.notEqual((await inspectGithubIssueClosure(123, f.run)).forgeDigest, digest, "a merge request that stops naming the issue changes the digest");
});

test("a GitLab closure names the merge request whose closing reference changed (#4059)", async () => {
  const f = gitlab();
  f.lists.open = [f.mergeRequest(77, { title: "Refs #123" })];
  const approved = await snapshot(f);
  f.lists.open = [f.mergeRequest(77, { title: "Refs #123", sha: "d".repeat(40), updated_at: "2026-11-01T17:28:30Z" })];
  f.lists.closedBy = [f.mergeRequest(77, { title: "Refs #123" })];
  const result = await executeGithubIssueClosure(approved, f.run, () => assert.fail("no mutation fence should begin"));
  assert.deepEqual([result.outcome, result.refusal?.reason, result.refusal?.pullRequests], ["refused", "closing_reference_changed", [77]]);
  assert.equal(mutations(f).length, 0);
});

test("a locked merge request is mid-merge, so it stays unresolved conflict evidence", async () => {
  const f = gitlab();
  // From each source: a mentioning open-list row, a related one and a closing one.
  f.lists.open = [f.mergeRequest(90, { state: "locked", title: "Fix #123" })];
  f.lists.related = [f.mergeRequest(91, { state: "locked" })];
  f.lists.closedBy = [f.mergeRequest(92, { state: "locked" })];
  const inspection = await inspectGithubIssueClosure(123, f.run);
  assert.deepEqual(inspection.openPullRequests.map((mr) => mr.number), [90, 91, 92]);
});

test("GitLab closure inspection refuses a full page from any list rather than a partial answer", async () => {
  for (const list of ["related", "closedBy", "open"] as const) {
    const f = gitlab();
    f.lists[list] = Array.from({ length: 100 }, (_, i) => f.mergeRequest(i + 1000, { state: "closed" }));
    await assert.rejects(inspectGithubIssueClosure(123, f.run), /GitLab's bounded inspection limit was exceeded/);
  }
});

test("GitLab closure inspection refuses identity and web-address mismatches with fixed sentences", async () => {
  const cases: Array<[(f: ReturnType<typeof gitlab>) => void, RegExp]> = [
    [(f) => { f.project.path_with_namespace = "Platform/Backend/Other"; }, /GitLab project identity is invalid/],
    [(f) => { f.project.web_url = "https://elsewhere.example.com/Platform/Backend/Service"; }, /GitLab project identity is invalid/],
    [(f) => { f.issue.iid = 124; }, /GitLab issue identity is invalid/],
    [(f) => { f.issue.project_id = 7; }, /GitLab issue identity is invalid/],
    [(f) => { f.issue.web_url = "https://gitlab.example.com/Platform/Backend/Other/-/issues/123"; }, /GitLab issue identity is invalid/],
    [(f) => { f.issue.state = "locked"; }, /GitLab issue identity is invalid/],
    [(f) => { f.lists.open = [f.mergeRequest(77, { title: "Fix #123", web_url: "https://gitlab.example.com/x/y/-/merge_requests/77" })]; }, /GitLab merge-request evidence is invalid/],
    [(f) => { f.lists.closedBy = [f.mergeRequest(77, { sha: "short" })]; }, /GitLab merge-request evidence is invalid/],
    [(f) => { f.setRemote("/srv/local/repository.git"); }, /exact github\.com or GitLab origin remote/],
  ];
  for (const [change, expected] of cases) {
    const f = gitlab();
    change(f);
    await assert.rejects(inspectGithubIssueClosure(123, f.run), expected);
  }
  const missing = gitlab();
  await assert.rejects(inspectGithubIssueClosure(124, missing.run), (error: Error) =>
    /^GitLab has no such project, issue or merge request/u.test(error.message) && !error.message.includes("404"));
});

test("GitLab delivery proof requires a merged head into the default branch, contained there", async () => {
  const merged = (extra: Record<string, unknown> = {}) => ({ state: "merged", sha: HEAD, merge_commit_sha: MERGE, ...extra });
  for (const [mode, patch, expected] of [
    ["merge commit", merged(), MERGE],
    ["squash commit", merged({ merge_commit_sha: null, squash_commit_sha: SQUASH }), SQUASH],
    ["not merged", merged({ state: "opened" }), /has not actually merged/],
    ["wrong head", merged({ sha: "d".repeat(40) }), /has not actually merged/],
    ["wrong target branch", merged({ target_branch: "feature" }), /has not actually merged/],
    ["wrong target project", merged({ target_project_id: 7 }), /has not actually merged/],
    ["no merge commit", merged({ merge_commit_sha: null }), /has not actually merged/],
    ["not contained", merged(), /not contained in the GitLab default branch/],
  ] as const) {
    const f = gitlab();
    f.mergeRequests.set(10, f.mergeRequest(10, patch));
    if (mode === "not contained") f.setMergeBase(() => "f".repeat(40));
    const inspect = inspectGithubIssueClosure(123, f.run, [{ number: 10, headSha: HEAD }]);
    if (typeof expected === "string") {
      assert.deepEqual((await inspect).delivery, [{ number: 10, headSha: HEAD, mergeCommitSha: expected }], mode);
      assert.ok(f.calls.some((call) => call.args[1] === `projects/${encodeURIComponent(f.path)}/repository/merge_base?refs[]=${expected}&refs[]=main`), mode);
    } else {
      await assert.rejects(inspect, expected, mode);
    }
  }
  const f = gitlab();
  await assert.rejects(inspectGithubIssueClosure(123, f.run, []), /bounded actual merged merge-request evidence/);
});

test("GitLab completed closure posts a supplied comment as a note, then closes, and verifies", async () => {
  for (const comment of [undefined, "Delivered in !77. `literal` $(literal)"]) {
    const f = gitlab();
    const approved = await snapshot(f, comment === undefined ? {} : { comment });
    let began = 0;
    assert.equal((await executeGithubIssueClosure(approved, f.run, () => ++began === 1)).outcome, "closed");
    const notes = `projects/${encodeURIComponent(f.path)}/issues/123`;
    assert.deepEqual(mutations(f).map((call) => call.args), [
      ...(comment === undefined ? [] : [["api", "--method", "POST", `${notes}/notes`, "--hostname", f.host, "-f", `body=${comment}`]]),
      ["api", "--method", "PUT", notes, "--hostname", f.host, "-f", "state_event=close"],
    ]);
    assert.equal((await executeGithubIssueClosure(approved, f.run, () => { began++; return true; })).outcome, "already_closed");
    assert.equal(began, 1, "an already-closed issue gets no second note");
  }
});

test("GitLab not-planned closure states its reason in a note before closing", async () => {
  for (const comment of [undefined, "Superseded by #200."]) {
    const f = gitlab();
    const approved = await snapshot(f, { reason: "not_planned", ...(comment === undefined ? {} : { comment }) });
    const expected = `Closed as not planned: Retire obsolete work.${comment === undefined ? "" : `\n\n${comment}`}`;
    assert.equal(gitlabClosureNote(approved), expected);
    assert.equal((await executeGithubIssueClosure(approved, f.run, () => true)).outcome, "closed");
    const [note, close] = mutations(f);
    assert.deepEqual(note!.args.slice(-2), ["-f", `body=${expected}`]);
    assert.equal(close!.args[2], "PUT");
    assert.equal(approved.reason, "not_planned");
  }
});

test("GitLab closure refuses digest drift before any mutation and never retries after a partial failure", async () => {
  for (const change of [
    (f: ReturnType<typeof gitlab>) => { f.issue.description = "Edited"; },
    (f: ReturnType<typeof gitlab>) => { f.lists.closedBy = [f.mergeRequest(90)]; },
  ]) {
    const f = gitlab();
    const approved = await snapshot(f, { reason: "not_planned", comment: "Retired." });
    change(f);
    assert.equal((await executeGithubIssueClosure(approved, f.run, () => assert.fail("no mutation fence should begin"))).outcome, "refused");
    assert.deepEqual(mutations(f), []);
  }
  for (const mode of ["failure", "unverified"] as const) {
    const f = gitlab();
    const approved = await snapshot(f, { reason: "not_planned" });
    if (mode === "failure") f.failPut(); else f.leaveOpen();
    assert.equal((await executeGithubIssueClosure(approved, f.run, () => true)).outcome, "uncertain");
    assert.deepEqual(mutations(f).map((call) => call.args[2]), ["POST", "PUT"], "the note and close each run once");
  }
});

test("#5100 GitLab closure inspection applies campaignPullRequests, scans locked MRs, and retains conservative null fallback", async () => {
  const f = gitlab();
  f.lists.open = [
    f.mergeRequest(77, { title: "Refs #123" }),
    f.mergeRequest(78, { description: "Closes #123" }),
    f.mergeRequest(79, { title: "Campaign work without issue mention", description: "Unrelated prose" }),
    f.mergeRequest(80, { title: "Campaign work for #123" }),
    f.mergeRequest(81, { title: "Outside work without mention" }),
  ];
  f.lists.locked = [
    f.mergeRequest(92, { state: "locked", title: "Campaign locked MR without mention" }),
    f.mergeRequest(93, { state: "locked", title: "Outside locked MR without mention" }),
  ];
  f.lists.related = [
    f.mergeRequest(77, { title: "Refs #123" }),
    f.mergeRequest(80, { title: "Campaign work for #123" }),
    f.mergeRequest(91, { state: "locked", title: "Outside locked mention #123" }),
  ];
  f.lists.closedBy = [f.mergeRequest(78, { description: "Closes #123" })];

  const input = [79, 80, 92];
  const filtered = await inspectGithubIssueClosure(123, f.run, undefined, false, input);
  input.push(999);
  assert.deepEqual(filtered.campaignPullRequests, [79, 80, 92]);
  assert.deepEqual(filtered.openPullRequests.map((mr) => [mr.number, mr.closesIssue]), [
    [78, true], [79, false], [80, false], [92, false],
  ]);

  const legacyCallsBefore = f.calls.length;
  const legacy = await inspectGithubIssueClosure(123, f.run);
  assert.equal(legacy.campaignPullRequests, undefined);
  assert.deepEqual(legacy.openPullRequests.map((mr) => mr.number), [77, 78, 80, 91]);
  assert.equal(f.calls.slice(legacyCallsBefore).some((call) => call.args.some((arg) => arg.includes("state=locked"))), false);

  const conservative = await inspectGithubIssueClosure(123, f.run, undefined, false, null);
  assert.equal(conservative.campaignPullRequests, null);
  assert.deepEqual(conservative.openPullRequests.map((mr) => mr.number), [77, 78, 79, 80, 81, 91, 92, 93],
    "a null campaign list cannot exclude even an open or locked merge request without a mention");

  // A migrated campaign (`null` history) on a quiet project with 1,001 historical merged MRs
  // succeeds because exact counts confirm zero unresolved MRs regardless of resolved history size.
  const migrated = gitlab();
  for (let i = 0; i < 1_001; i++) {
    migrated.mergeRequests.set(3000 + i, migrated.mergeRequest(3000 + i, { state: "merged" }));
  }
  assert.deepEqual((await inspectGithubIssueClosure(123, migrated.run, undefined, false, null)).openPullRequests, []);

  // Exactly 100 locked MRs with `hasNextPage: false` is a complete connection and returns all 100;
  // 101 locked MRs sets `hasNextPage: true` and fails closed.
  const exactLocked = gitlab();
  exactLocked.lists.locked = Array.from({ length: 100 }, (_, i) => exactLocked.mergeRequest(i + 2000, { state: "locked" }));
  assert.equal((await inspectGithubIssueClosure(123, exactLocked.run, undefined, false, null)).openPullRequests.length, 100);
  exactLocked.lists.locked.push(exactLocked.mergeRequest(2100, { state: "locked" }));
  await assert.rejects(inspectGithubIssueClosure(123, exactLocked.run, undefined, false, null), /GitLab's bounded inspection limit was exceeded/);

  await assert.rejects(inspectGithubIssueClosure(123, f.run, undefined, false, [0]), /identities are incomplete/u);
});

test("#5100 GitLab closure execution enforces campaignPullRequests and refuses before any forge write", async () => {
  for (const mode of [
    "shrunk-history",
    "new-campaign-no-mention",
    "new-campaign-mention",
    "new-campaign-locked",
    "outside-closing",
    "missing-ledger",
    "closed-history",
    "outside-mention",
  ] as const) {
    const f = gitlab();
    const { state: _state, ...inspection } = await inspectGithubIssueClosure(123, f.run, undefined, false, [79]);
    assert.deepEqual(inspection.campaignPullRequests, [79], mode);
    const approved: GithubIssueClosureSnapshot = {
      ...inspection,
      category: "issue_closure",
      reason: "not_planned",
      explanation: "Retire obsolete work.",
      evidence: ["Verified"],
      activeChildren: [],
    };
    if (mode === "new-campaign-no-mention") {
      f.lists.open = [f.mergeRequest(80, { title: "Unrelated prose", description: "No mention" })];
    } else if (mode === "new-campaign-mention") {
      f.lists.open = [f.mergeRequest(80, { title: "Refs #123" })];
      f.lists.related = [f.mergeRequest(80, { title: "Refs #123" })];
    } else if (mode === "new-campaign-locked") {
      f.lists.locked = [f.mergeRequest(80, { state: "locked", title: "Mid-merge campaign MR", description: "No mention" })];
    } else if (mode === "outside-closing") {
      f.lists.open = [f.mergeRequest(78, { description: "Closes #123" })];
      f.lists.closedBy = [f.mergeRequest(78, { description: "Closes #123" })];
    } else if (mode === "missing-ledger") {
      f.lists.open = [f.mergeRequest(80, { title: "Unrelated prose", description: "No mention" })];
    } else if (mode === "outside-mention") {
      f.lists.open = [f.mergeRequest(77, { title: "Refs #123" })];
      f.lists.related = [f.mergeRequest(77, { title: "Refs #123" })];
    }
    const context = mode === "shrunk-history" ? []
      : mode === "missing-ledger" ? null
      : mode === "outside-mention" || mode === "outside-closing" ? [79]
      : [79, 80];
    const callsBefore = f.calls.length;
    let begun = false;
    const result = await executeGithubIssueClosure(approved, f.run, () => { begun = true; return true; }, context);
    const allowed = mode === "closed-history" || mode === "outside-mention";
    assert.equal(result.outcome, allowed ? "closed" : "refused", mode);
    assert.equal(begun, allowed, mode);
    assert.equal(mutations(f).length, allowed ? 2 : 0, mode);
    if (!allowed) {
      assert.equal(result.refusal?.reason, "related_pull_requests_changed", mode);
      assert.equal(result.refusal?.forgeWritten, false, mode);
      assert.deepEqual(
        result.refusal?.pullRequests,
        mode === "shrunk-history" ? [79] : mode === "outside-closing" ? [78] : [80],
        mode,
      );
      if (mode === "shrunk-history") {
        assert.equal(f.calls.length, callsBefore, "shrunk campaign list refuses before any forge read or write");
      }
    }
  }
});

test("#5100 GitLab campaign approvals bind a distinct forgeDigest so a legacy runner refuses across rollback", async () => {
  const f = gitlab();
  const legacy = await inspectGithubIssueClosure(123, f.run);
  const { state: _state, ...filtered } = await inspectGithubIssueClosure(123, f.run, undefined, false, []);
  assert.deepEqual(filtered.openPullRequests, []);
  assert.deepEqual(filtered.campaignPullRequests, []);
  assert.notEqual(filtered.forgeDigest, legacy.forgeDigest, "campaign-relatedness digest must differ from legacy digest even when both related sets are empty");

  // Simulate rollback to a legacy runner after an unmentioned campaign MR opens: its shrink check
  // passes on `[]`, and its GitLab inspection ignores `campaignPullRequests` (equivalent to legacy
  // `undefined`), producing the legacy digest while retaining the v426 approval's `forgeDigest`.
  // Execution must refuse before any GitLab mutation.
  f.lists.open = [f.mergeRequest(80, { title: "Unmentioned campaign work", description: "No issue ref" })];
  const approved: GithubIssueClosureSnapshot = {
    ...filtered,
    category: "issue_closure",
    reason: "not_planned",
    explanation: "Retire obsolete work.",
    evidence: ["Verified"],
    activeChildren: [],
  };
  const legacyReinspect = await inspectGithubIssueClosure(123, f.run);
  assert.deepEqual(legacyReinspect.openPullRequests, []);
  assert.notEqual(legacyReinspect.forgeDigest, approved.forgeDigest);
  let begun = false;
  const result = await executeGithubIssueClosure({ ...approved, campaignPullRequests: undefined }, f.run, () => { begun = true; return true; });
  assert.equal(result.outcome, "refused");
  assert.equal(result.refusal?.forgeWritten, false);
  assert.equal(begun, false);
  assert.equal(mutations(f).length, 0);
});

test("#5100 GitLab closure execution catches unlock/relock, equal-count swaps, and mid-scan reopen without clock assumptions", async () => {
  for (const mode of ["explicit", "null-reopen-skewed-clock", "null-swap-equal-counts", "null-transient-unlock", "null-persistent-flap"] as const) {
    const f = gitlab();
    // 100 historical merged MRs at 11:58; MR 5 or 80 uses an older 11:57 timestamp (simulating
    // reverse proxy / app node clock skew). Exact counts and snapshots do not depend on clocks.
    for (let i = 0; i < 100; i++) {
      f.mergeRequests.set(3000 + i, f.mergeRequest(3000 + i, { state: "merged", updated_at: "2026-10-01T11:58:00Z" }));
    }
    if (mode === "null-swap-equal-counts") {
      // MR 4 is open and MR 5 is closed when the human approves closure on an unknown ledger.
      f.mergeRequests.set(4, f.mergeRequest(4, { state: "opened", title: "Approved open MR" }));
      f.mergeRequests.set(5, f.mergeRequest(5, { state: "closed", title: "Previously closed MR" }));
    }
    const initialContext = mode === "null-swap-equal-counts" ? null : [];
    const { state: _state, ...inspection } = await inspectGithubIssueClosure(123, f.run, undefined, false, initialContext);
    const approved: GithubIssueClosureSnapshot = {
      ...inspection,
      category: "issue_closure",
      reason: "not_planned",
      explanation: "Retire obsolete work.",
      evidence: ["Verified"],
      activeChildren: [],
    };
    let scanCalls = 0;
    let customRun = f.run;
    if (mode === "explicit") {
      f.lists.locked = [f.mergeRequest(80, { state: "locked", title: "Unmentioned campaign MR", updated_at: "2026-10-01T11:57:00Z" })];
    } else if (mode === "null-reopen-skewed-clock") {
      // MR 5 starts closed during the first read and reopens at 11:57 before the second GraphQL
      // read. Mismatch triggers a follow-up read that observes MR 5 open and refuses before begin().
      f.mergeRequests.set(5, f.mergeRequest(5, { state: "closed", title: "Reopened MR", updated_at: "2026-09-01T00:00:00Z" }));
      f.setOnQuery((target, query) => {
        if (target === "graphql" && query?.includes("opened:mergeRequests") && ++scanCalls === 2) {
          f.mergeRequests.set(5, f.mergeRequest(5, { state: "opened", title: "Reopened MR", updated_at: "2026-10-01T11:57:00Z" }));
        }
      });
    } else if (mode === "null-swap-equal-counts") {
      // Immediately before the second GraphQL read, MR 4 closes and MR 5 reopens so `all`,
      // `closed`, and `merged` counts remain identical, while the unresolved MR set changes from
      // `{4}` to `{5}`. Execution must observe `{5}` and refuse before begin().
      f.setOnQuery((target, query) => {
        if (target === "graphql" && query?.includes("opened:mergeRequests") && ++scanCalls === 2) {
          f.mergeRequests.set(4, f.mergeRequest(4, { state: "closed", title: "Approved open MR" }));
          f.mergeRequests.set(5, f.mergeRequest(5, { state: "opened", title: "Previously closed MR" }));
        }
      });
    } else {
      // Simulate MR 80 unlocking between `opened:` and `locked:` inside the scan request (so the
      // counts report 1 unresolved MR while both `opened` and `locked` returned empty). In
      // `null-transient-unlock` the follow-up reads see MR 80 open; in `null-persistent-flap` every
      // read drops it and inspection fails closed.
      f.lists.open = [f.mergeRequest(80, { state: "opened", title: "Flapping MR", updated_at: "2026-10-01T11:57:00Z" })];
      customRun = async (command, args) => {
        const out = await f.run(command, args);
        if (command === "glab" && args[1] === "graphql" && args.some((arg) => arg.includes("opened:mergeRequests"))) {
          scanCalls++;
          if (mode === "null-persistent-flap" || scanCalls === 1) {
            const parsed = JSON.parse(out) as { data: { project: { opened: { nodes: unknown[] }; locked: { nodes: unknown[] } } } };
            parsed.data.project.opened.nodes = [];
            parsed.data.project.locked.nodes = [];
            return JSON.stringify(parsed);
          }
        }
        return out;
      };
    }
    let begun = false;
    const context = mode === "explicit" ? [80] : null;
    if (mode === "null-persistent-flap") {
      await assert.rejects(executeGithubIssueClosure(approved, customRun, () => { begun = true; return true; }, context),
        /GitLab merge-request state changed during inspection/, mode);
      assert.equal(begun, false, mode);
      assert.equal(mutations(f).length, 0, mode);
    } else {
      const result = await executeGithubIssueClosure(approved, customRun, () => { begun = true; return true; }, context);
      assert.equal(result.outcome, "refused", mode);
      assert.equal(result.refusal?.reason, "related_pull_requests_changed", mode);
      assert.deepEqual(
        result.refusal?.pullRequests,
        mode === "null-reopen-skewed-clock" ? [5] : mode === "null-swap-equal-counts" ? [4, 5] : [80],
        mode,
      );
      assert.equal(result.refusal?.forgeWritten, false, mode);
      assert.equal(begun, false, mode);
      assert.equal(mutations(f).length, 0, mode);
    }
  }
});

test("#5100 GitLab explicit closure succeeds on a busy project with 100 unrelated open MRs and records closed", async () => {
  const f = gitlab();
  f.lists.open = Array.from({ length: 100 }, (_, i) => f.mergeRequest(1000 + i, { title: `Unrelated MR ${i}` }));
  const { state: _state, ...inspection } = await inspectGithubIssueClosure(123, f.run, undefined, false, []);
  assert.deepEqual(inspection.openPullRequests, []);
  assert.deepEqual(inspection.campaignPullRequests, []);
  const approved: GithubIssueClosureSnapshot = {
    ...inspection,
    category: "issue_closure",
    reason: "completed",
    explanation: "Delivered.",
    evidence: ["Verified"],
    activeChildren: [],
  };
  let began = 0;
  const result = await executeGithubIssueClosure(approved, f.run, () => ++began === 1, []);
  assert.equal(result.outcome, "closed");
  assert.equal(f.issue.state, "closed");
  assert.equal(began, 1);
  assert.equal(mutations(f).length, 1);
});

test("#5100 GitLab closure handles 1,001 to 10,000 retained campaign MRs concurrently on busy projects", async () => {
  const f = gitlab();
  const largeHistory = Array.from({ length: 1_001 }, (_, i) => i + 1);
  // 100 unrelated open MRs (IIDs 20000..20099) must not interfere when all campaign MRs are resolved.
  f.lists.open = Array.from({ length: 100 }, (_, i) => f.mergeRequest(20_000 + i, { title: `Outside MR ${i}` }));
  const { state: _state, ...inspection } = await inspectGithubIssueClosure(123, f.run, undefined, false, largeHistory);
  assert.equal(inspection.campaignPullRequests?.length, 1_001);
  assert.deepEqual(inspection.openPullRequests, []);
  const approved: GithubIssueClosureSnapshot = {
    ...inspection,
    category: "issue_closure",
    reason: "completed",
    explanation: "Delivered.",
    evidence: ["Verified"],
    activeChildren: [],
  };
  let began = 0;
  const executed = await executeGithubIssueClosure(approved, f.run, () => ++began === 1, largeHistory);
  assert.equal(executed.outcome, "closed");
  assert.equal(f.issue.state, "closed");
  assert.equal(began, 1);

  // An unresolved campaign MR in the large history is still caught while outside open MRs stay excluded.
  f.issue.state = "opened";
  f.lists.open.push(f.mergeRequest(1_001, { title: "Unmentioned campaign MR" }));
  const withOpen = await inspectGithubIssueClosure(123, f.run, undefined, false, largeHistory);
  assert.deepEqual(withOpen.openPullRequests.map((mr) => mr.number), [1_001]);

  // 10,000 retained IIDs fan out with bounded concurrency (<= 5 in flight, > 1 concurrent) rather
  // than running 100 serial calls that would overrun the 60s RPC deadline.
  const maxHistory = Array.from({ length: 10_000 }, (_, i) => i + 1);
  let inFlight = 0;
  let peakInFlight = 0;
  let graphqlCalls = 0;
  const concurrentRun = async (command: string, args: string[]) => {
    if (command === "glab" && args[1] === "graphql") {
      graphqlCalls++;
      inFlight++;
      peakInFlight = Math.max(peakInFlight, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 1));
      try { return await f.run(command, args); } finally { inFlight--; }
    }
    return f.run(command, args);
  };
  const maxResult = await inspectGithubIssueClosure(123, concurrentRun, undefined, false, maxHistory);
  assert.equal(maxResult.campaignPullRequests?.length, 10_000);
  assert.deepEqual(maxResult.openPullRequests.map((mr) => mr.number), [1_001]);
  assert.equal(graphqlCalls, 100);
  assert.ok(peakInFlight >= 2 && peakInFlight <= 5, `expected bounded concurrency 2..5, saw ${peakInFlight}`);

  // When one in-flight batch fails, sibling workers stop immediately without launching batch #6.
  let startedBatches = 0;
  const releaseOthers: Array<() => void> = [];
  const abortingRun = async (command: string, args: string[]) => {
    if (command === "glab" && args[1] === "graphql") {
      const index = ++startedBatches;
      if (index === 1) return JSON.stringify({ errors: [{ message: "transient failure" }] });
      await new Promise<void>((resolve) => releaseOthers.push(resolve));
      return f.run(command, args);
    }
    return f.run(command, args);
  };
  await assert.rejects(inspectGithubIssueClosure(123, abortingRun, undefined, false, maxHistory),
    /GitLab could not provide complete issue evidence/);
  for (const release of releaseOthers) release();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(startedBatches, 5, "sibling workers must not start a 6th batch after batch #1 failed");
});

test("#5100 GitLab null-history scan stays within the 2 MiB command buffer despite 24 KiB historical MR descriptions", async () => {
  const f = gitlab();
  const bounded = issueClosureRun({ kind: "native" }, process.cwd());
  const hugeDescription = "x".repeat(24 * 1024);
  for (let i = 0; i < 101; i++) {
    f.mergeRequests.set(3000 + i, f.mergeRequest(3000 + i, { state: "merged", description: hugeDescription }));
  }
  // Confirm an unprojected response including descriptions would exceed the 2 MiB stdout bound.
  assert.ok(Buffer.byteLength(JSON.stringify([...f.mergeRequests.values()].slice(0, 100))) > 2 * 1024 * 1024);
  const runThroughBoundedBuffer = async (command: string, args: string[]) => {
    const payload = await f.run(command, args);
    if (command === "glab" && args[1] === "graphql") {
      assert.equal(/\bdescription\b/u.test(args.join(" ")), false, "GraphQL selection must omit descriptions");
      return bounded(process.execPath, ["-e", "process.stdout.write(process.argv[1])", payload]);
    }
    return payload;
  };
  const inspected = await inspectGithubIssueClosure(123, runThroughBoundedBuffer, undefined, false, null);
  assert.equal(inspected.campaignPullRequests, null);
  assert.deepEqual(inspected.openPullRequests, []);

  // More than 100 open MRs (`hasNextPage: true`) is still rejected through the same path.
  f.lists.open = Array.from({ length: 101 }, (_, i) => f.mergeRequest(4000 + i, { title: `Open MR ${i}`, description: hugeDescription }));
  await assert.rejects(inspectGithubIssueClosure(123, runThroughBoundedBuffer, undefined, false, null),
    /GitLab's bounded inspection limit was exceeded/);
});
