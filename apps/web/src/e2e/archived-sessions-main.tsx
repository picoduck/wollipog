import React from "react";
import { createRoot } from "react-dom/client";
import {
  ARCHIVE_SESSION_TYPE_LABELS, archiveSessionSearch, archiveSessionType, type ArchiveSessionExcludingFilter,
  type ArchiveSessionFacets, type ArchiveSessionMatchSource, type ControlPlaneToUi, type SessionView,
} from "@wollipog/protocol";
import { archiveSessionMetadata, lifecycleSearchLabels, stableArchiveOrder } from "../archive-browser.js";
import { api, ApiError, type ApiClient } from "../api.js";
import { ApiProvider } from "../api-context.js";
import type { ViewNavigation } from "../navigation.js";
import { pushPositionedEntry } from "../history-position.js";
import { StoreProvider, useStoreActions, useStoreSelector } from "../store.js";
import { UI_SOCKET_OPEN, type UiConnectionRuntime, type UiSocket } from "../ui-transport.js";
import { ArchivedSessionsView } from "../components/ArchivedSessionsView.js";
import { FeedbackProvider } from "../components/FeedbackProvider.js";
import "../styles.css";

/**
 * Real-browser Archived Sessions harness: retained rows, stop recovery and search context.
 * `?theme=light|dark` picks the theme.
 */
const params = new URLSearchParams(window.location.search);
const scenario = params.get("state");
document.documentElement.setAttribute("data-theme", params.get("theme") === "light" ? "light" : "dark");

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 9, 16, 12);

function session(index: number, title: string, overrides: Partial<SessionView> = {}): SessionView {
  const archivedAt = NOW - (index + 15) * DAY;
  return {
    id: `archived-${index}`, runnerId: "runner-1", workspaceId: "workspace-1", workspaceName: "wollipog",
    projectId: "project-1", projectName: "Wollipog", projectLocationId: null, agentId: "claude", agentName: "Claude Code",
    title, status: "completed", column: "done", useWorktree: false, worktreePath: null,
    archived: true, archivedAt, createdAt: archivedAt - 30 * DAY,
    updatedAt: archivedAt, lastEventAt: archivedAt, messageCount: 40, eventEpoch: 1,
    preview: null, pendingApproval: null, driver: "claude-code", model: "claude-opus-5-5", effort: null, permissionMode: null,
    tokensIn: 0, tokensOut: 0, costUsd: 0, adopted: false, ...overrides,
  } as SessionView;
}

const longProject = "A long Project name for the Archived Sessions layout stress fixture";
const longAgent = "A long Agent name for the Archived Sessions layout stress fixture";
const idLookup = params.has("id-lookup");
const sessions = params.has("stress")
  ? Array.from({ length: 70 }, (_, index) => session(index + 1,
    index === 0
      ? "Review the deployment checklist, status report, and release notes for all integrations ahead of the next quarterly planning cycle and handoff"
      : `Review Changelog ${index + 1}`,
    { projectName: longProject, agentName: longAgent, workspaceName: "Release Checkout" }))
  : params.has("browse") || params.has("paged")
    ? Array.from({ length: 70 }, (_, index) => session(index + 1, `Review Changelog ${index + 1}`))
    : [
  session(1, "Migrate the Usage Dashboard to Daily Buckets",
    { historyPruned: { prunedAt: NOW - 20 * DAY, eventCount: 18_402, retentionDays: 90 } }),
  session(2, "Fix Flaky Checkpoint Restore Test",
    { status: "failed", historyPruned: { prunedAt: NOW - 2 * DAY, eventCount: 6_215, retentionDays: 90 } }),
  session(3, "Add Keyboard Shortcuts to the Board"),
  session(4, "Draft the Release Notes for v0.33", { status: "stopped" }),
  ...(params.has("rows") ? [
    session(5, "Fix the Half-Cent Rounding Bug", { status: "stopped", archiveStatus: "stop_failed",
      archiveOperation: { operationId: "stop-5", status: "stop_failed", requestedAt: NOW, lastAttemptAt: NOW, attemptCount: 3,
        capacityReleased: false, failure: { code: "retry_exhausted", message: "The machine could not stop the session.", failedAt: NOW } } }),
    session(6, "Review the Active Release", { archived: false, status: "running" }),
  ] : []),
];
const transcripts = new Map<string, string>();
if (idLookup) {
  sessions[0]!.id = "s_0123456789a0";
  sessions[1]!.id = "s_0123456789a1";
  sessions[1]!.title = "Record the launch outcomes";
  sessions[2]!.id = "s_0123456789a2";
  sessions[2]!.title = "Confirm rollout readiness";
  sessions.push(
    session(60, "Plan the rollout and review the production checklist", { id: "s_0123456789ab" }),
    session(71, "Investigate a live checkpoint restore", { id: "s_0123456789ac", archived: false, status: "running" }),
  );
  transcripts.set(sessions[0]!.id, "For release history, see the rollout plan in s_0123456789ab.");
  transcripts.set(sessions[1]!.id, "I picked up the rollout checklist from s_0123456789ab.");
  transcripts.set(sessions[2]!.id, "The launch follow-up references s_0123456789ac.");
}
if (params.has("sort-order")) {
  sessions[1]!.updatedAt = NOW;
  sessions[2]!.createdAt = NOW - 20 * DAY;
}
if (params.has("types")) {
  for (const [index, item] of sessions.entries()) {
    if (index === 1) item.kind = "review";
    else if (index === 2) item.role = "normal";
    else if (index === 3 && params.has("assistant")) item.role = "assistant";
    else item.role = "orchestrator";
  }
}
if (params.has("active-types")) {
  sessions.push(
    session(71, "Active Release Orchestrator", { archived: false, status: "running", role: "orchestrator" }),
    ...(params.has("assistant")
      ? [session(72, "Active Release Assistant", { archived: false, status: "running", role: "assistant" })]
      : []),
  );
}
const showAssistant = sessions.some((item) => archiveSessionType(item) === "assistant");
function countTypes(matches: SessionView[]): ArchiveSessionFacets["types"] {
  const types: ArchiveSessionFacets["types"] = showAssistant ? { assistant: 0 } : {};
  for (const item of matches) {
    const type = archiveSessionType(item);
    types[type] = (types[type] ?? 0) + 1;
  }
  return types;
}

class FixtureSocket implements UiSocket {
  readonly readyState = UI_SOCKET_OPEN;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor() {
    const snapshot: ControlPlaneToUi = {
      type: "snapshot",
      capabilities: { sessionSubscriptionsV2: false, boundedDelivery: false, paginatedSessionHistory: false, projects: true },
      runners: [], boxes: [], projects: [], sessions: [],
    };
    setTimeout(() => {
      this.onopen?.();
      this.onmessage?.({ data: JSON.stringify(snapshot) });
      if (scenario === "offline") setTimeout(() => this.onclose?.({ code: 1006 }), 500);
    }, 0);
  }
  send() {}
  close() {}
}

const connection: UiConnectionRuntime = {
  instanceId: "archived-sessions-e2e",
  runtimeKey: "archived-sessions-e2e:1",
  createSocket: () => new FixtureSocket(),
  close() {},
};

const navigation: ViewNavigation = {
  current: () => ({ name: "archived" }),
  push(view) {
    document.title = view.name === "session" ? `Session ${view.id}` : "Archived Sessions E2E";
    if (params.has("browse")) {
      pushPositionedEntry(history, `${location.pathname}${location.search}${view.name === "session" ? `#${view.id}` : ""}`);
      history.replaceState({ ...history.state, fixtureView: view }, "");
    }
  },
  listen: (onView) => {
    const listener = () => onView(history.state?.fixtureView ?? { name: "archived" });
    window.addEventListener("popstate", listener);
    return () => window.removeEventListener("popstate", listener);
  },
};

const browse = { requests: 0, invalid: false, deleted: false };
Object.assign(window, { archiveBrowseFixture: browse });
function FixtureView() {
  const view = useStoreSelector((state) => state.view);
  const { navigate } = useStoreActions();
  if (!params.has("browse")) return <ArchivedSessionsView />;
  return <>
    <button type="button" onClick={() => navigate({ name: "archived" })}>Archived Sessions</button>
    <button type="button" onClick={() => navigate({ name: "archived", archiveSearch: "release" })}>Search Archived Sessions</button>
    {view.name === "archived" ? <ArchivedSessionsView key={view.browseVisit?.activationId} restoreBrowse={view.browseVisit?.restore} initialSearch={view.archiveSearch} />
      : <section className="page"><h1>Session Detail</h1><p>{view.name === "session" ? view.id : ""}</p></section>}
  </>;
}

const client = {
  ...api,
  listAllSessions: async () => ({ sessions }),
  search: async () => ({ results: [] }),
  archiveSessionPage: async (input: Parameters<ApiClient["archiveSessionPage"]>[0]) => {
    if (scenario === "loading") await new Promise((resolve) => setTimeout(resolve, 30_000));
    if (scenario === "error") throw new Error("The archive service is unavailable.");
    if (input.q && (scenario === "replacement" || scenario === "failure")) {
      await new Promise((resolve) => setTimeout(resolve, 3000));
      if (scenario === "failure") throw new Error("The replacement search failed.");
    }
    if (scenario === "revalidation" && document.visibilityState === "visible" && refreshRequested) throw new Error("Refresh unavailable.");
    browse.requests++;
    if (browse.invalid && input.cursor) throw new ApiError("cursor is invalid", 400);
    if (idLookup) {
      // This scenario's displayed snippets come from the seeded transcript that matched the
      // request. Keep the other scenarios' fixed snippets for their existing layout contracts.
      const { scope, text, generatedId } = archiveSessionSearch(input.q ?? "", input.scope);
      const needle = text.toLowerCase();
      const direct = sessions.find((item) => item.id === (generatedId ?? (scope === "id" ? text : undefined)));
      const sources = new Map<string, ArchiveSessionMatchSource[]>();
      const snippets: Record<string, string> = {};
      const excludes = (item: SessionView): ArchiveSessionExcludingFilter[] => {
        const type = archiveSessionType(item);
        return ([
          ["archive", input.archive !== "all" && item.archived !== (input.archive === "archived")],
          ["lifecycle", input.lifecycle !== "all" && input.lifecycle !== item.status],
          ["type", input.type && input.type !== "all" && input.type !== type],
          ["project", input.project && input.project !== item.projectName],
          ["location", input.location && input.location !== item.workspaceName],
          ["agent", input.agent && input.agent !== item.agentName],
        ] as const).flatMap(([key, selected]) => selected ? [key] : []);
      };
      const matchesBeforeType = (generatedId && !direct ? [] : sessions).filter((item) => {
        if (excludes(item).some((filter) => filter !== "type")) return false;
        if (!needle) return true;
        const matches: ArchiveSessionMatchSource[] = [];
        if (scope !== "transcripts" && item.id.toLowerCase().includes(needle)) matches.push("id");
        if (scope === "all" || scope === "metadata") {
          if (item.title.toLowerCase().includes(needle)) matches.push("title");
          if ([...Object.values(archiveSessionMetadata(item)), ...lifecycleSearchLabels(item.status),
            ARCHIVE_SESSION_TYPE_LABELS[archiveSessionType(item)]].some((label) => label.toLowerCase().includes(needle))) matches.push("metadata");
        }
        const transcript = transcripts.get(item.id);
        const index = transcript?.toLowerCase().indexOf(needle) ?? -1;
        if ((scope === "all" || scope === "transcripts") && transcript && index >= 0) {
          matches.push("transcript");
          snippets[item.id] = transcript.slice(0, index) + "⟪" + transcript.slice(index, index + needle.length) + "⟫" +
            transcript.slice(index + needle.length);
        }
        sources.set(item.id, matches);
        return matches.length > 0;
      });
      const results = matchesBeforeType.filter((item) => !excludes(item).includes("type"))
        .sort((left, right) => stableArchiveOrder(left, right, input.sort));
      const offset = input.cursor ? 50 : 0;
      const page = results.slice(offset, offset + 50);
      const hasMore = results.length > offset + page.length;
      const excludedBy = direct ? excludes(direct) : [];
      return {
        sessions: page,
        snippets: Object.fromEntries(page.flatMap(({ id }) => snippets[id] ? [[id, snippets[id]]] : [])),
        matchSources: Object.fromEntries(page.map(({ id }) => [id, sources.get(id) ?? []])),
        metadata: Object.fromEntries(page.map((item) => [item.id, archiveSessionMetadata(item)])),
        exactIdMatch: direct ? { session: direct, metadata: archiveSessionMetadata(direct), matchesFilters: !excludedBy.length, excludedBy } : null,
        nextCursor: hasMore ? "page-2" : null,
        hasMore,
        totalCount: results.length,
        facets: {
          projects: [...new Set(sessions.map((item) => item.projectName!))],
          locations: [...new Set(sessions.map((item) => item.workspaceName!))],
          agents: [...new Set(sessions.map((item) => item.agentName!))],
          types: countTypes(matchesBeforeType),
        },
      };
    }
    const matchesBeforeType = (scenario === "empty" || scenario === "no-matches" ? [] : sessions)
      .filter((item) => (input.archive === "all" || (input.archive === "unarchived" ? !item.archived : item.archived))
      && (!input.q || scenario !== "replacement" || item.title.toLowerCase().includes(input.q.toLowerCase()))
      && (!params.has("stress") || input.q !== "no matches")
      && (!input.project || input.project === item.projectName)
      && (!input.location || input.location === item.workspaceName)
      && (!input.agent || input.agent === item.agentName)
      && (input.lifecycle === "all" || input.lifecycle === item.status)
      && !(browse.deleted && item.id === "archived-65"));
    const matched = matchesBeforeType
      .filter((item) => !input.type || input.type === "all" || input.type === archiveSessionType(item))
      .sort((left, right) => stableArchiveOrder(left, right, input.sort));
    const offset = input.cursor ? 50 : 0;
    const hasMore = matched.length > offset + 50;
    return {
      sessions: matched.slice(offset, offset + 50),
      snippets: input.q ? { "archived-1": "The ⟪UI⟫ now groups usage by day." } : {},
      metadata: Object.fromEntries(sessions.map((item, index) => [item.id, {
        project: item.projectName!,
        location: params.has("stress") || index % 2 !== 0 ? "Release Checkout" : "Wollipog",
        agent: item.agentName!,
      }])),
      nextCursor: hasMore ? "page-2" : null,
      hasMore,
      totalCount: matched.length,
      facets: {
        projects: [params.has("stress") ? longProject : "Wollipog", ...(params.has("toolbar") ? Array.from({ length: 13 }, (_, i) => `Project ${i + 1}`) : [])],
        locations: [params.has("stress") ? "Release Checkout" : "wollipog"],
        agents: [params.has("stress") ? longAgent : "Claude Code"],
        types: countTypes(matchesBeforeType),
      },
    };
  },
  stop: async (id: string) => ({ ...sessions.find((item) => item.id === id)!, status: "stopped" }),
  deleteSession: async () => { throw new Error("The server refused this deletion."); },
} as unknown as ApiClient;

let refreshRequested = false;
document.addEventListener("visibilitychange", () => { refreshRequested = true; });

createRoot(document.getElementById("root")!).render(
  <ApiProvider client={client}>
    <FeedbackProvider>
      <StoreProvider connection={connection} navigation={navigation}>
        <div className="app">
          <main className="main">
            <div className="main-body">
              <FixtureView />
            </div>
          </main>
        </div>
      </StoreProvider>
    </FeedbackProvider>
  </ApiProvider>,
);
