import type { SessionView } from "@wollipog/protocol";

/**
 * A busy instance for finding a session by its ID (#4240): campaign roots with near-identical
 * titles, children that differ by one word, a reviewer, and one title past 90 characters. Every
 * name is fictional and every time is fixed, so a capture under a fixed clock is reproducible.
 */
export const SESSION_ID_FIXTURE_NOW = Date.parse("2026-03-02T15:00:00Z");

export const SESSION_IDS = {
  root: "s_4c1d90be72a5",
  secondRoot: "s_4c1d9f03e8b6",
  child: "s_7be20a94c3d1",
  reviewer: "s_e85f16b0d7c2",
  hexTitle: "s_19d3c7a2f640",
  /** Archived: neither the live list nor the palette's catalog holds it. */
  archived: "s_b6a07e5f41c9",
  /** Well formed, and answered as neither existing nor visible. */
  missing: "s_ffffffffffff",
} as const;

const PROJECT = {
  workspaceId: "workspace-harborline",
  workspaceName: "Harborline Freight Dispatch and Regional Route Planning Platform",
};
const SECOND_PROJECT = { workspaceId: "workspace-lantern", workspaceName: "Lantern Docs" };

function row(id: string, minutesAgo: number, title: string, over: Partial<SessionView> = {}): SessionView {
  const at = SESSION_ID_FIXTURE_NOW - minutesAgo * 60_000;
  return {
    id,
    title,
    runnerId: "runner-1",
    ...PROJECT,
    agentId: "claude",
    agentName: "Claude Code",
    driver: "claude-code",
    status: "idle",
    column: "review",
    useWorktree: false,
    worktreePath: null,
    archived: false,
    createdAt: at - 3_600_000,
    updatedAt: at,
    lastEventAt: at,
    messageCount: 4,
    preview: "Waiting for the next prompt.",
    pendingApproval: null,
    model: null,
    effort: null,
    permissionMode: null,
    tokensIn: 0,
    tokensOut: 0,
    costUsd: 0,
    adopted: false,
    ...over,
  } as SessionView;
}

const child = (id: string, minutesAgo: number, title: string, over: Partial<SessionView> = {}) =>
  row(id, minutesAgo, title, { parentSessionId: SESSION_IDS.root, ...over });

/** The live sessions the client holds. */
export function sessionIdFixture(): SessionView[] {
  const running = { status: "running", column: "running" } as const;
  const done = { status: "completed", column: "done" } as const;
  return [
    // Its latest message names the child, as an Orchestrator's report does.
    row(SESSION_IDS.root, 3, "Dispatch Reliability Campaign: Wave 2", {
      ...running, role: "orchestrator", preview: `Started ${SESSION_IDS.child} on the retry fix.` }),
    child("s_7be14d02fa98", 4, "Fix the dispatch retry timeout for region east", running),
    child(SESSION_IDS.child, 5, "Fix the dispatch retry timeout for region west", running),
    child("s_c20b8e61f7a4", 9, "Fix the dispatch retry timeout for region north", done),
    child("s_5fa9d3176ce0", 14, "Fix the dispatch retry timeout for region south"),
    child(SESSION_IDS.reviewer, 6, "Review: Fix the dispatch retry timeout for region west", {
      ...running, kind: "review", parentSessionId: SESSION_IDS.child, agentId: "codex", agentName: "Codex", driver: "codex-app-server" }),
    row(SESSION_IDS.secondRoot, 21, "Dispatch Reliability Campaign: Wave 3", { role: "orchestrator" }),
    row("s_92e4b05cd813", 34, "Dispatch Reliability Campaign: Wave 1", { ...done, role: "orchestrator" }),
    row("s_d71f3a86e02b", 42, "Reconcile the regional carrier manifests with the overnight route plan before the morning dispatch window opens"),
    row(SESSION_IDS.hexTitle, 55, "Repaint the facade of the booking page"),
    row("s_3a8c5be9f217", 63, "Profile the route planner's cold start"),
    row("s_60f2d4a1b9ce", 71, "Profile the route planner's warm start"),
    row("s_ab35e7c09d62", 88, "Draft the carrier onboarding guide", SECOND_PROJECT),
    row("s_08d6f1e4a37b", 97, "Draft the carrier offboarding guide", SECOND_PROJECT),
  ];
}

/** What the server answers for the session no list here holds. */
export function archivedSessionIdFixture(): SessionView {
  return row(SESSION_IDS.archived, 60 * 24 * 40, "Fix the dispatch retry timeout for region central", {
    archived: true, status: "completed", column: "done" });
}
