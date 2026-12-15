import React from "react";
import { createRoot } from "react-dom/client";
import {
  RUNNER_CAPABILITY_MIN_PROTOCOL,
  type ControlPlaneToUi,
  type RunnerView,
  type SessionEvent,
  type SessionView,
  type SessionWorktreeCreateOperationSummary,
  type SessionWorktreeProgressPhase,
} from "@wollipog/protocol";
import { api, ApiError, type ApiClient } from "../api.js";
import { ApiProvider } from "../api-context.js";
import type { ViewNavigation } from "../navigation.js";
import { StoreProvider, useStoreActions, useStoreSelector } from "../store.js";
import { UI_SOCKET_OPEN, type UiConnectionRuntime, type UiSocket } from "../ui-transport.js";
import { SessionDetail } from "../components/SessionDetail.js";
import "../styles.css";

/** Real-browser SessionDetail harness for recovery geometry and earlier-history pagination:
 * `?mode=preview|expanded`, `?height=<px>`, and `?pinned=1` configure the recovery fixture.
 * By default recovery stays active for the page life; `?settled=1` completes it, while
 * `?pagination=1` resolves a bounded opening window and then holds the automatic earlier-page
 * request in flight for inspection. `?pagination=resolve` serves multiple variable-height pages;
 * `?event-heavy=1` makes 200 raw opening events collapse into one partial rendered response, and
 * `?live=1` adds a live tail event during the first prepend. With `?worktree-recovery=1`,
 * `?create-progress=complete|fail` answers replacement creation as a progress-aware control plane
 * whose phases advance every `?phase-ms=<ms>`; the operation lives in sessionStorage so a reload
 * rejoins it. Without it the fixture answers like an older, synchronous control plane.
 * `?setup-step=1` has the setup phase name its step, as #1348 control planes report it;
 * `?offline=1` disconnects the fixture's Machine, `?machine=<name>` names it,
 * `?extra-worktrees=<n>` links n more worktrees to the session, `?not-sent=1` adds a message that
 * failed to send, `window.appendFixtureEvents(n)` streams n new rows onto the tail, and
 * `?theme=light|dark` picks the theme. */
const params = new URLSearchParams(window.location.search);
// Only when asked, so the geometry specs keep the page they were measured on.
if (params.has("theme")) {
  document.documentElement.setAttribute("data-theme", params.get("theme") === "light" ? "light" : "dark");
}
const mode = params.get("mode") === "preview" ? ("preview" as const) : ("expanded" as const);
const frameHeight = Number(params.get("height") ?? "600");
const frameWidth = Number(params.get("width") ?? "900");
const pagination = params.get("pagination") === "1";
const retryPagination = params.get("pagination") === "retry";
const resolvedPagination = params.get("pagination") === "resolve" || retryPagination;
const oneEarlierPage = params.get("one-earlier-page") === "1";
const eventHeavyOpening = params.get("event-heavy") === "1";
const liveDuringPagination = params.get("live") === "1";
const paginationDelay = Number(params.get("pagination-delay") ?? "80");
const settled = params.get("settled") === "1";
const worktreeRecoveryFixture = params.get("worktree-recovery") === "1";
const drift = params.get("branch-drift");
const recorded = drift ? "feature/restore-the-session-worktree-after-switching-branches" : "fix/missing-worktree";
const current = "feature/preserve-the-open-pull-request-and-all-commits-on-the-new-branch";
const createProgress = params.get("create-progress");
const phaseMs = Number(params.get("phase-ms") ?? "400");
const reportSetupStep = params.get("setup-step") === "1";
const machineOffline = params.get("offline") === "1";
const extraWorktrees = Number(params.get("extra-worktrees") ?? "0");
const notSentFixture = params.get("not-sent") === "1";
const promptHistoryFixture = params.get("prompt-history") === "1";

const SESSION_ID = "recovery-e2e-session";

const runner = {
  runnerId: "runner-1",
  hostname: "runner-host",
  ...(params.get("machine") ? { displayName: params.get("machine")! } : {}),
  os: "linux",
  version: "1",
  status: machineOffline ? "offline" : "online",
  agents: [{
    id: "codex",
    name: "Codex",
    command: "codex",
    args: [],
    env: {},
    driver: "codex-app-server",
    available: true,
  }],
  workspaces: [],
  connectedAt: 1,
  lastSeen: 1,
  // The recovery branch advertises the version that actually carries worktree recovery state, so
  // the fixture stays a real peer; the geometry branch keeps its original legacy version.
  protocolVersion: drift ? RUNNER_CAPABILITY_MIN_PROTOCOL.worktreeBranchRecovery : worktreeRecoveryFixture ? RUNNER_CAPABILITY_MIN_PROTOCOL.worktreeRecovery : 67,
} as RunnerView;

const session: SessionView = {
  id: SESSION_ID,
  runnerId: runner.runnerId,
  workspaceId: null,
  workspaceName: null,
  projectId: null,
  agentId: "codex",
  agentName: "Codex",
  title: drift ? "Recover Worktree" : worktreeRecoveryFixture ? "Recover Missing Worktree" : "Recovery Notice Geometry Fixture",
  status: worktreeRecoveryFixture ? "input_required" : "idle",
  column: worktreeRecoveryFixture ? "input_required" : "review",
  useWorktree: true,
  worktreePath: "/tmp/recovery-e2e-worktree",
  archived: false,
  createdAt: 1,
  updatedAt: 1,
  lastEventAt: null,
  messageCount: 0,
  eventEpoch: 0,
  preview: null,
  pendingApproval: null,
  driver: "codex-app-server",
  model: "codex-large",
  effort: null,
  permissionMode: null,
  tokensIn: 4200,
  tokensOut: 1337,
  costUsd: 0.42,
  adopted: false,
  ...(worktreeRecoveryFixture ? {
    worktreeRecovery: {
      recoveryId: "worktree-recovery:e2e",
      detectedAt: 2,
      selectedPath: "/repos/wollipog/worktrees/missing",
      expectedBranch: recorded,
      ...(drift ? { currentBranch: current } : {}),
      detail: drift ? `The worktree is now on branch ${current} instead of ${recorded}.` : "The selected worktree is no longer registered. Restore it or select another worktree for this session.",
    },
    worktrees: [{
      id: "missing",
      path: "/repos/wollipog/worktrees/missing",
      branch: recorded,
      baseRef: "origin/main",
      source: "created" as const,
    }, {
      id: "replacement",
      path: "/repos/wollipog/worktrees/replacement",
      branch: "fix/recovered-worktree",
      baseRef: "origin/main",
      source: "created" as const,
    }, ...Array.from({ length: extraWorktrees }, (_, index) => ({
      id: `extra-${index + 1}`,
      path: `/repos/wollipog/worktrees/extra-${index + 1}`,
      branch: `fix/extra-worktree-${index + 1}`,
      baseRef: "origin/main",
      source: "created" as const,
    }))],
    pendingPrompts: [{
      commandId: "prompt-worktree-recovery",
      text: "Please continue with the queued refactor and use the attached design reference.",
      hasImages: true,
      state: "failed" as const,
      revision: 2,
      attemptCount: 1,
      error: "The selected worktree could not be verified; this message was not sent.",
      errorCode: "WORKTREE_RECOVERY_REQUIRED" as const,
      createdAt: 2,
      updatedAt: 2,
      canDismiss: true,
      canRetry: true,
    }],
  } : {}),
  // A known context window makes the ContextWindowMeter render in the composer bar.
  contextWindow: 200_000,
  ...(notSentFixture ? {
    pendingPrompts: [{
      commandId: "prompt-not-sent",
      text: "Please also update the changelog before you open the pull request.",
      hasImages: false,
      state: "failed" as const,
      revision: 1,
      attemptCount: 1,
      error: "The machine went offline before this message was delivered.",
      createdAt: 2,
      updatedAt: 2,
      canDismiss: true,
      canRetry: true,
    }],
  } : {}),
};

const snapshotMessage: ControlPlaneToUi = {
  type: "snapshot",
  capabilities: {
    sessionSubscriptionsV2: false,
    boundedDelivery: false,
    paginatedSessionHistory: false,
    projects: true,
  },
  runners: [runner],
  boxes: [],
  projects: [],
  sessions: [session],
};

let fixtureSocket: FixtureSocket | null = null;
class FixtureSocket implements UiSocket {
  readonly readyState = UI_SOCKET_OPEN;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor() {
    fixtureSocket = this;
    setTimeout(() => {
      this.onopen?.();
      this.onmessage?.({ data: JSON.stringify(snapshotMessage) });
    }, 0);
  }
  send() {}
  close() {}
}

/** Streams `count` new agent rows onto the tail, as live activity would while someone reads back. */
let appendedEvents = 0;
(window as typeof window & { appendFixtureEvents?: (count: number) => void }).appendFixtureEvents = (count) => {
  for (let index = 0; index < count; index += 1) {
    appendedEvents += 1;
    const seq = 10_000 + appendedEvents;
    fixtureSocket?.onmessage?.({ data: JSON.stringify({
      type: "session_event",
      event: {
        id: seq,
        sessionId: SESSION_ID,
        seq,
        ts: seq,
        payload: { kind: "agent_message", text: `new answer ${appendedEvents} arrived while reading back`, final: true },
      },
    } satisfies ControlPlaneToUi) });
  }
};

if (worktreeRecoveryFixture) {
  (window as typeof window & { emitWorktreeRecoveryUpdate?: () => void }).emitWorktreeRecoveryUpdate = () => {
    fixtureSocket?.onmessage?.({ data: JSON.stringify({
      type: "session_upsert",
      session: {
        ...session,
        updatedAt: session.updatedAt + 1,
        worktrees: session.worktrees?.map((worktree) => ({ ...worktree })),
      },
    } satisfies ControlPlaneToUi) });
  };
}

const connection: UiConnectionRuntime = {
  instanceId: "recovery-e2e",
  runtimeKey: "recovery-e2e:1",
  createSocket: () => new FixtureSocket(),
  close() {},
};

const navigation: ViewNavigation = {
  current: () => ({ name: "session", id: SESSION_ID }),
  push() {},
  listen: () => () => {},
};

/** The default endpoints never answer, keeping recovery active for geometry tests. Pagination mode
 * resolves only the opening window; its next request stays pending so loading state is observable. */
const OPERATION_KEY = "recovery-e2e-create-operation";
const FIXTURE_PHASES: SessionWorktreeProgressPhase[] = ["fetching_remote", "materializing", "running_setup", "activating"];

/** Derives the fixture create's state from elapsed time, so progress is identical across reloads. */
function fixtureOperation(): SessionWorktreeCreateOperationSummary | null {
  const raw = sessionStorage.getItem(OPERATION_KEY);
  if (!raw) return null;
  const { startedAt, branch, baseRef } = JSON.parse(raw) as { startedAt: number; branch: string; baseRef?: string };
  const coordinates = { branch, ...(baseRef ? { baseRef } : {}), recoveryId: "worktree-recovery:e2e" };
  const index = Math.floor((Date.now() - startedAt) / phaseMs);
  const failAt = FIXTURE_PHASES.indexOf("running_setup");
  const setupStep = reportSetupStep ? { setupStep: { name: "pnpm install" } } : {};
  if (createProgress === "fail" && index > failAt) {
    return {
      id: "fixture-create", status: "failed", phase: "running_setup", ...setupStep,
      error: "Setup step \"pnpm install\" exited with code 1.", ...coordinates,
    };
  }
  if (index >= FIXTURE_PHASES.length) return { id: "fixture-create", status: "completed", ...coordinates };
  const phase = FIXTURE_PHASES[index]!;
  return {
    id: "fixture-create", status: "in_progress", phase, ...(phase === "running_setup" ? setupStep : {}), ...coordinates,
  };
}

function recoveredByCreate(input: { branch: string; baseRef?: string }) {
  return {
    worktree: {
      id: "created-replacement",
      path: `/repos/wollipog/worktrees/${input.branch}`,
      branch: input.branch,
      ...(input.baseRef ? { baseRef: input.baseRef } : {}),
      source: "created" as const,
    },
    session: {
      ...session,
      status: "idle" as const,
      column: "review" as const,
      worktreePath: `/repos/wollipog/worktrees/${input.branch}`,
      worktreeRecovery: undefined,
    },
  };
}

let tailRequestCount = 0;
let rejectNextOlderPage = retryPagination;
const client = {
  ...api,
  getSessionPromptHistory: async (_id: string, before: number | undefined, eventEpoch: number) => {
    const prompts = servedFixtureEvents.flatMap(event => event.payload.kind === "user_message" &&
      (before === undefined || event.seq < before) ? [{ seq: event.seq, text: event.payload.text }] : []);
    // Small pages exercise recall independently of the transcript's much larger event pages.
    const entries = prompts.slice(-2);
    document.body.dataset.promptHistoryReads = String(Number(document.body.dataset.promptHistoryReads ?? 0) + 1);
    return { prompts: entries, nextBefore: entries[0]?.seq, hasMore: entries.length < prompts.length,
      eventEpoch, cacheComplete: true };
  },
  getSessionEventPage: () => new Promise<never>(() => {}),
  getSessionEventTailPage: (_id: string, before: number | undefined, eventEpoch: number) => {
    tailRequestCount += 1;
    document.body.dataset.tailRequestCount = String(tailRequestCount);
    if (settled && before === undefined) {
      return Promise.resolve({
        events: servedFixtureEvents, eventEpoch, nextBefore: 0, hasMoreOlder: false, cacheComplete: true,
      });
    }
    if (resolvedPagination && before !== undefined) {
      if (rejectNextOlderPage) {
        rejectNextOlderPage = false;
        return new Promise((_, reject) => window.setTimeout(() => reject(new Error(
          "Fixture rejected the first earlier-activity request.",
        )), paginationDelay));
      }
      const sourceEvents = servedFixtureEvents;
      const pageSize = eventHeavyOpening ? 200 : 8;
      const pageEnd = sourceEvents.findIndex((event) => event.seq === before);
      if (pageEnd < 0) throw new Error(`Fixture could not find pagination cursor ${before}.`);
      const pageStart = Math.max(0, pageEnd - pageSize);
      const events = sourceEvents.slice(pageStart, pageEnd);
      if (liveDuringPagination && tailRequestCount === 2) {
        window.setTimeout(() => fixtureSocket?.onmessage?.({ data: JSON.stringify({
          type: "session_event",
          event: {
            id: 81,
            sessionId: SESSION_ID,
            seq: 81,
            ts: 81,
            payload: {
              kind: "agent_message",
              text: `live answer ${"arriving while older activity loads ".repeat(5)}`,
              final: true,
            },
          },
        } satisfies ControlPlaneToUi) }), 30);
      }
      return new Promise((resolve) => window.setTimeout(() => resolve({
        events,
        eventEpoch,
        nextBefore: events[0]?.seq ?? 0,
        hasMoreOlder: pageStart > 0,
        cacheComplete: true,
      }), paginationDelay));
    }
    if ((!pagination && !resolvedPagination) || before !== undefined) return new Promise<never>(() => {});
    const openingWindow = servedFixtureEvents.slice(promptHistoryFixture ? -4 : -24);
    const boundedOpeningWindow = eventHeavyOpening ? servedFixtureEvents.slice(-200) : openingWindow;
    return Promise.resolve({
      events: boundedOpeningWindow, eventEpoch, nextBefore: boundedOpeningWindow[0]?.seq ?? 0,
      hasMoreOlder: true, turnAligned: eventHeavyOpening ? false : true, cacheComplete: true,
    });
  },
  createSessionWorktreeWithProgress: async (_id: string, input: { branch: string; baseRef?: string }) => {
    if (!createProgress) return recoveredByCreate(input);
    const existing = fixtureOperation();
    if (existing?.status === "failed") {
      sessionStorage.removeItem(OPERATION_KEY);
      throw new ApiError(existing.error, 409, undefined, { operation: existing });
    }
    if (existing?.status === "completed") {
      sessionStorage.removeItem(OPERATION_KEY);
      return { operation: { id: existing.id, status: "completed" as const }, ...recoveredByCreate(existing) };
    }
    if (!existing) {
      sessionStorage.setItem(OPERATION_KEY, JSON.stringify({ startedAt: Date.now(), ...input }));
    }
    return { operation: { id: "fixture-create", status: "in_progress" as const } };
  },
  sessionWorktreeOperations: async () => {
    if (!createProgress) throw new ApiError("Route GET not found", 404);
    const operation = fixtureOperation();
    return { operations: operation ? [operation] : [] };
  },
  session: async () => {
    const operation = fixtureOperation();
    if (operation?.status === "completed") {
      sessionStorage.removeItem(OPERATION_KEY);
      return recoveredByCreate(operation);
    }
    return new Promise<never>(() => {});
  },
  recoverWorktreeBranch: async (_id: string, recoveryId: string, method: string) => {
    if (recoveryId !== session.worktreeRecovery?.recoveryId) throw new Error("The worktree recovery changed.");
    if (drift === "blocked") {
      throw new Error("This worktree has uncommitted changes. Commit or stash them before switching branches.");
    }
    if ((drift === "switch" && method !== "switch_back") || (drift === "own" && method !== "own_worktree")) {
      throw new Error("Unexpected recovery method.");
    }
    return { session: { ...session, status: "idle", column: "review", worktreeRecovery: undefined,
      worktreePath: method === "switch_back" ? session.worktreeRecovery.selectedPath : "/repos/wollipog/worktrees/current" } };
  },
  selectSessionWorktree: async (_id: string, path: string) => ({
    worktree: session.worktrees?.find((worktree) => worktree.path === path),
    session: {
      ...session,
      status: "idle" as const,
      column: "review" as const,
      worktreePath: path,
      worktreeRecovery: undefined,
    },
  }),
} as unknown as ApiClient;

const payloads: SessionEvent["payload"][] = [];
for (let turn = 0; turn < 20; turn += 1) {
  payloads.push({
    kind: "user_message",
    text: `cached question ${turn + 1} ${"with variable wrapping ".repeat((turn % 3) + 1)}`,
    images: [],
  });
  payloads.push({
    kind: "agent_thought",
    text: `cached reasoning ${turn + 1} ${"with measured details ".repeat((turn % 2) + 1)}`,
    final: true,
  });
  payloads.push({
    kind: "tool_call",
    toolCallId: `cached-tool-${turn + 1}`,
    title: `Cached Tool ${turn + 1}`,
    status: "completed",
    text: `cached output ${"with variable wrapping ".repeat((turn % 3) + 1)}`,
  });
  payloads.push({
    kind: "agent_message",
    text: `cached answer ${turn + 1} ${"and a differently sized response ".repeat((turn % 4) + 1)}`,
    final: true,
  });
}
const fixtureEvents: SessionEvent[] = payloads.map((payload, index) => ({
  id: index + 1,
  sessionId: SESSION_ID,
  seq: index + 1,
  ts: index + 1,
  payload,
}));
if (promptHistoryFixture) {
  const last = fixtureEvents.at(-1)!;
  if (last.payload.kind === "agent_message") last.payload.text =
    Array.from({ length: 12 }, (_, i) => `Paragraph ${i + 1}: This synthetic response keeps the latest turn scrollable while earlier user turns remain unloaded.`).join("\n\n");
}

const eventHeavyPayloads: SessionEvent["payload"][] = [];
for (let turn = 0; turn < 110; turn += 1) {
  eventHeavyPayloads.push(
    { kind: "user_message", text: `earlier question ${turn + 1}`, images: [] },
    { kind: "agent_message", text: `earlier complete answer ${turn + 1}`, final: true },
  );
}
eventHeavyPayloads.push({
  kind: "user_message",
  text: "Explain the bounded opening-window behavior.",
  images: [],
});
for (let chunk = 0; chunk < 240; chunk += 1) {
  eventHeavyPayloads.push({
    kind: "agent_message",
    text: "x ",
    final: chunk === 239,
  });
}
const eventHeavyFixtureEvents: SessionEvent[] = eventHeavyPayloads.map((payload, index) => ({
  id: index + 1,
  sessionId: SESSION_ID,
  seq: index + 1,
  ts: index + 1,
  payload,
}));
const worktreeRecoveryEvents: SessionEvent[] = [{
  id: 1,
  sessionId: SESSION_ID,
  seq: 1,
  ts: 1,
  payload: { kind: "user_message", text: "Finish the recovery-safe worktree flow.", images: [] },
}, {
  id: 2,
  sessionId: SESSION_ID,
  seq: 2,
  ts: 2,
  payload: { kind: "agent_message", text: drift ? "The earlier turn completed before the branch changed."
    : "The earlier turn completed before the worktree disappeared.", final: true },
}];
const activeFixtureEvents = worktreeRecoveryFixture
  ? worktreeRecoveryEvents
  : eventHeavyOpening ? eventHeavyFixtureEvents : fixtureEvents;
const servedFixtureEvents = oneEarlierPage ? activeFixtureEvents.slice(-32) : activeFixtureEvents;

function EventSeeder() {
  const ready = useStoreSelector((state) => state.sessions.has(SESSION_ID));
  const { dispatch } = useStoreActions();
  React.useEffect(() => {
    if (!ready) return;
    for (const event of promptHistoryFixture ? servedFixtureEvents.slice(-4) : servedFixtureEvents) {
      dispatch({ type: "msg", msg: { type: "session_event", event } });
    }
  }, [dispatch, ready]);
  return null;
}

const rightPanel = {
  open: false,
  mode: "launcher" as const,
  width: 360,
  dragging: false,
  subagentTarget: null,
  toggle() {},
  openMode() {},
  show() {},
  setMode() {},
  setWidth() {},
  expanded: false,
  setExpanded() {},
  setDragging() {},
  close() {},
  selectSubagent() {},
  showSubagent() {},
  consumeSubagentFocusRequest() {},
};

createRoot(document.getElementById("root")!).render(
  <ApiProvider client={client}>
    <StoreProvider connection={connection} navigation={navigation}>
      <EventSeeder />
      {/* The frame stands in for the pane an inbox splitter produces: fixed height, clipped. */}
      <div
        id="frame"
        style={{ height: frameHeight, width: frameWidth, display: "flex", flexDirection: "column", overflow: "hidden" }}
      >
        <SessionDetail
          sessionId={SESSION_ID}
          mode={mode}
          rightPanel={rightPanel}
          onOpenTerminal={() => {}}
          composerDraftLoader={async () => null}
        />
      </div>
    </StoreProvider>
  </ApiProvider>,
);
