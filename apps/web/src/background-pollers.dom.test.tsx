import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { Window } from "happy-dom";
import type {
  AssistantThread,
  CampaignWorkItemDetail,
  ControlPlaneToUi,
  RunnerView,
  SessionView,
} from "@wollipog/protocol";
import { api, type ApiClient } from "./api.js";
import { ApiProvider } from "./api-context.js";
import { DEFAULT_CAMPAIGN_WORK_FILTERS } from "./campaign-status.js";
import { installDomTestCleanup } from "./dom-test-cleanup.js";
import { StoreProvider } from "./store.js";
import { UI_SOCKET_OPEN, type UiConnectionRuntime, type UiSocket } from "./ui-transport.js";
import { AssistantsView } from "./components/AssistantsView.js";
import { CampaignClosureReports } from "./components/CampaignClosureReports.js";
import { CampaignDecisions } from "./components/CampaignDecisions.js";
import { FeedbackProvider } from "./components/FeedbackProvider.js";
import { useMachineAccountUsage } from "./components/ProviderAccountUsage.js";
import type { RightPanelState } from "./components/right-panel-state.js";
import { withScopedClockOverrides } from "./components/test-clock-overrides.js";
import { useCampaignStatus } from "./components/useCampaignStatus.js";

const domWindow = new Window({ url: "http://localhost/" });
installDomTestCleanup(domWindow);
Object.defineProperty(domWindow, "matchMedia", {
  configurable: true,
  writable: true,
  value: () => ({
    matches: false,
    media: "",
    onchange: null,
    addEventListener() {},
    removeEventListener() {},
    addListener() {},
    removeListener() {},
    dispatchEvent: () => false,
  }),
});
for (const [name, value] of Object.entries({
  window: domWindow,
  document: domWindow.document,
  navigator: domWindow.navigator,
  localStorage: domWindow.localStorage,
  Element: domWindow.Element,
  HTMLElement: domWindow.HTMLElement,
  Node: domWindow.Node,
  Event: domWindow.Event,
  CustomEvent: domWindow.CustomEvent,
  MouseEvent: domWindow.MouseEvent,
  KeyboardEvent: domWindow.KeyboardEvent,
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
  requestAnimationFrame: (callback: FrameRequestCallback) => setTimeout(() => callback(0), 0) as unknown as number,
  cancelAnimationFrame: (id: number) => clearTimeout(id as unknown as NodeJS.Timeout),
  React,
  IS_REACT_ACT_ENVIRONMENT: true,
})) Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });

class FakeSocket implements UiSocket {
  readonly readyState = UI_SOCKET_OPEN;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  send() {}
  close() {}
  push(message: ControlPlaneToUi) {
    this.onmessage?.({ data: JSON.stringify(message) });
  }
}

function makeConnection(id: string) {
  const socket = new FakeSocket();
  const connection: UiConnectionRuntime = {
    instanceId: id,
    runtimeKey: `${id}:1`,
    createSocket: () => socket,
    close() {},
  };
  return { socket, connection };
}

function makeVisibilityController() {
  let hidden = true;
  Object.defineProperty(domWindow.document, "hidden", {
    configurable: true,
    get: () => hidden,
  });
  Object.defineProperty(domWindow.document, "visibilityState", {
    configurable: true,
    get: () => (hidden ? "hidden" : "visible"),
  });
  return {
    setHidden: async (next: boolean) => {
      hidden = next;
      await act(async () => {
        domWindow.document.dispatchEvent(new domWindow.Event("visibilitychange"));
      });
    },
    restore: () => {
      Reflect.deleteProperty(domWindow.document, "hidden");
      Reflect.deleteProperty(domWindow.document, "visibilityState");
    },
  };
}

const rightPanel = {
  open: false,
  mode: "launcher",
  width: 380,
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
} satisfies RightPanelState;

const runnerFixture: RunnerView = {
  runnerId: "runner-1",
  hostname: "box",
  os: "linux",
  version: "1.0.0",
  status: "online",
  agents: [],
  workspaces: [],
  connectedAt: 1,
  lastSeen: 1,
  providerAccounts: [],
};

const memberSession = {
  id: "s_member",
  title: "Member",
  status: "running",
  driver: "codex",
  runnerId: "runner-1",
  parentSessionId: "s_root",
  campaignMembership: { campaignSessionId: "s_root", workItemId: "cwi_1" },
} as unknown as SessionView;

const rootSession = {
  id: "s_root",
  title: "Campaign Root",
  status: "running",
  driver: "codex",
  runnerId: "runner-1",
  orchestratorCampaign: {
    status: "active",
    work: {
      revision: 1,
      counts: { queued: 0, running: 1, blocked: 0, done: 0, failed: 0, cancelled: 0 },
      planComplete: true,
      cost: { usd: 0, inputTokens: 0, outputTokens: 0 },
    },
  },
} as unknown as SessionView;

const workDetail = {
  id: "cwi_1",
  key: "issue-1",
  title: "Item 1",
  origin: "plan",
  state: "running",
  stage: { stage: "in_review", note: null, pullRequests: [{ repository: "picoduck/wollipog", number: 42 }], sourceSessionId: "s_member", reportedAt: 1 },
  observed: {
    pullRequests: [{
      ref: { repository: "picoduck/wollipog", number: 42 },
      fact: { availability: "fresh", value: { state: "open", reviewDecision: "pending", mergeQueue: null, requiredChecks: { state: "passing", passing: 1, failing: 0, pending: 0 }, mergeCommitSha: null }, observedAt: 1 },
    }],
  },
  attempts: [],
  blocker: null,
  handoff: null,
  cost: { usd: 0, inputTokens: 0, outputTokens: 0 },
} as unknown as CampaignWorkItemDetail;

const workingThread: AssistantThread = {
  id: "thr_working",
  assistant: "wollipog",
  title: "Working Thread",
  harness: "codex",
  sessionId: "s_assistant",
  status: "working",
  access: { level: "full_access", destructive: "ask" },
  connectionId: null,
  launchedSessionIds: [],
  confirmations: [],
  lastActivityAt: 1,
  createdAt: 1,
  archivedAt: null,
};

function CampaignRootPollProbe() {
  const data = useCampaignStatus({
    session: memberSession,
    availability: { kind: "available", campaignSessionId: "s_root", role: "member", currentWorkItemId: "cwi_1" },
    filters: DEFAULT_CAMPAIGN_WORK_FILTERS,
    selectedItemId: null,
  });
  return <output>{data.summary.status}</output>;
}

function CampaignForgePollProbe() {
  const data = useCampaignStatus({
    session: rootSession,
    availability: { kind: "available", campaignSessionId: "s_root", role: "campaign", currentWorkItemId: null },
    filters: DEFAULT_CAMPAIGN_WORK_FILTERS,
    selectedItemId: "cwi_1",
  });
  return <output>{data.detail?.status ?? "none"}</output>;
}

function ProviderUsageProbe() {
  const usage = useMachineAccountUsage(runnerFixture, true);
  return <output>{usage.response ? "ready" : "loading"}</output>;
}

type PollerSurface =
  | "campaign-closure-reports"
  | "campaign-root-session"
  | "campaign-forge-refresh"
  | "campaign-decisions"
  | "provider-account-usage";

for (const surface of [
  "campaign-closure-reports",
  "campaign-root-session",
  "campaign-forge-refresh",
  "campaign-decisions",
  "provider-account-usage",
] as readonly PollerSurface[]) {
  test(`${surface} pauses when document.hidden is true, resumes on visibilitychange, and guards in-flight overlap`, async () => {
    const visibility = makeVisibilityController();
    const intervals = new Map<number, () => void>();
    const idleCallbacks = new Map<number, () => void>();
    let nextId = 1;
    let calls = 0;
    let hold = false;
    let release: (() => void) | undefined;
    const count = async () => {
      calls += 1;
      if (hold) await new Promise<void>((resolve) => { release = resolve; });
    };
    const client = {
      ...api,
      campaignClosureReports: async () => {
        await count();
        return { reports: [] };
      },
      session: async () => {
        await count();
        return { session: rootSession };
      },
      campaignWorkItems: async () => ({ revision: 1, items: [], total: 0, nextCursor: null }),
      campaignWorkItem: async () => ({ revision: 1, item: workDetail }),
      campaignForgeRefresh: async () => {
        await count();
        return { revision: 1, pullRequests: workDetail.observed.pullRequests! };
      },
      campaignDecisions: async (id: string) => {
        await count();
        return { campaignSessionId: id, canClassify: true, decisions: [], usage: { calls: 0, usd: 0, inputTokens: 0, outputTokens: 0, unpricedCalls: 0 } };
      },
      subscriptionUsage: async () => {
        await count();
        return { sources: [], staleAfterMs: 600_000, generatedAt: Date.now() };
      },
    } as unknown as ApiClient;

    const { socket, connection } = makeConnection(`poller-${surface}`);
    const container = domWindow.document.createElement("div") as unknown as HTMLDivElement;
    domWindow.document.body.append(container as never);
    const root = createRoot(container);

    const node =
      surface === "campaign-closure-reports" ? <CampaignClosureReports />
      : surface === "campaign-root-session" ? <CampaignRootPollProbe />
      : surface === "campaign-forge-refresh" ? <CampaignForgePollProbe />
      : surface === "campaign-decisions" ? <CampaignDecisions campaignId="s_root" />
      : <ProviderUsageProbe />;

    const flushIdle = async () => {
      await act(async () => {
        const pending = [...idleCallbacks.values()];
        idleCallbacks.clear();
        for (const run of pending) run();
      });
    };

    try {
      await withScopedClockOverrides(domWindow, {
        setInterval: (callback: () => void) => {
          const id = nextId++;
          intervals.set(id, callback);
          return id;
        },
        clearInterval: (id: number) => { intervals.delete(id); },
        requestIdleCallback: (callback: () => void) => {
          const id = nextId++;
          idleCallbacks.set(id, callback);
          return id;
        },
        cancelIdleCallback: (id: number) => { idleCallbacks.delete(id); },
      }, async () => {
        await act(async () => {
          root.render(
            <ApiProvider client={client}>
              <StoreProvider connection={connection}>{node}</StoreProvider>
            </ApiProvider>,
          );
        });
        await act(async () => {
          socket.push({
            type: "snapshot",
            runners: [runnerFixture],
            boxes: [],
            sessions: surface === "campaign-root-session" ? [memberSession] : [rootSession],
          });
        });
        await flushIdle();
        assert.equal(calls, 0, "mounting while document.hidden is true must not poll");

        await act(async () => { for (const poll of intervals.values()) poll(); });
        assert.equal(calls, 0, "hidden interval ticks do no work");

        await visibility.setHidden(false);
        assert.equal(calls, 1, "becoming visible refreshes immediately");

        await visibility.setHidden(true);
        await act(async () => { for (const poll of intervals.values()) poll(); });
        assert.equal(calls, 1, "re-hiding pauses interval ticks again");

        hold = true;
        await visibility.setHidden(false);
        assert.equal(calls, 2, "returning to visible triggers one refresh");
        await act(async () => { for (const poll of intervals.values()) poll(); });
        await visibility.setHidden(true);
        await visibility.setHidden(false);
        assert.equal(calls, 2, "intervals and visibility bounces cannot overlap an in-flight request");

        await act(async () => { release?.(); });
        hold = false;
        await act(async () => { for (const poll of intervals.values()) poll(); });
        assert.equal(calls, 3, "settled request allows the next visible interval");

        await act(async () => { root.unmount(); });
        assert.equal(intervals.size, 0, "unmount clears recurring interval");
        await visibility.setHidden(true);
        await visibility.setHidden(false);
        assert.equal(calls, 3, "unmount removes visibilitychange listener");
      });
    } finally {
      release?.();
      await act(async () => { root.unmount(); });
      container.remove();
      visibility.restore();
    }
  });
}

test("AssistantsView working-thread poller skips duplicate startup poll, pauses when hidden, and resumes on visibilitychange", async () => {
  const visibility = makeVisibilityController();
  const intervals = new Map<number, () => void>();
  let nextId = 1;
  const scopes: Array<"all" | "active"> = [];
  const client = {
    ...api,
    assistantThreads: async (options?: { includeArchived?: boolean }) => {
      scopes.push(options?.includeArchived ? "all" : "active");
      return { threads: [workingThread] };
    },
  } as unknown as ApiClient;
  const { socket, connection } = makeConnection("assistants-visible-poll");
  const container = domWindow.document.createElement("div") as unknown as HTMLDivElement;
  domWindow.document.body.append(container as never);
  const root = createRoot(container);

  try {
    await visibility.setHidden(false);
    await withScopedClockOverrides(domWindow, {
      setInterval: (callback: () => void, ms: number) => {
        const id = nextId++;
        if (ms === 15_000) intervals.set(id, callback);
        return id;
      },
      clearInterval: (id: number) => { intervals.delete(id); },
    }, async () => {
      await act(async () => {
        root.render(
          <FeedbackProvider>
            <ApiProvider client={client}>
              <StoreProvider connection={connection}>
                <AssistantsView rightPanel={rightPanel} />
              </StoreProvider>
            </ApiProvider>
          </FeedbackProvider>,
        );
      });
      await act(async () => {
        socket.push({ type: "snapshot", runners: [], boxes: [], sessions: [] });
      });
      assert.equal(intervals.size, 1, "working thread registers the 15s background poller");
      assert.equal(scopes.filter((scope) => scope === "active").length, 0,
        "starting the working-thread poller does not issue a duplicate immediate active read");

      await act(async () => { for (const poll of intervals.values()) poll(); });
      assert.equal(scopes.filter((scope) => scope === "active").length, 1,
        "visible interval tick refreshes active threads");

      await visibility.setHidden(true);
      await act(async () => { for (const poll of intervals.values()) poll(); });
      assert.equal(scopes.filter((scope) => scope === "active").length, 1,
        "hidden interval ticks do no work");

      await visibility.setHidden(false);
      assert.equal(scopes.filter((scope) => scope === "active").length, 2,
        "becoming visible refreshes working threads immediately");

      await act(async () => { root.unmount(); });
      assert.equal(intervals.size, 0, "unmount clears the working-thread interval");
      await visibility.setHidden(true);
      await visibility.setHidden(false);
      assert.equal(scopes.filter((scope) => scope === "active").length, 2,
        "unmount removes the visibilitychange listener");
    });
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
    visibility.restore();
  }
});

test("AssistantsView drops a queued visibility poll when the tab hides or the view unmounts before an in-flight GET settles", async () => {
  for (const exitMode of ["hide", "unmount"] as const) {
    const visibility = makeVisibilityController();
    const intervals = new Map<number, () => void>();
    let nextId = 1;
    let activeCalls = 0;
    let holdActive = false;
    let releaseActive: (() => void) | undefined;
    const client = {
      ...api,
      assistantThreads: async (options?: { includeArchived?: boolean }) => {
        if (!options?.includeArchived) {
          activeCalls += 1;
          if (holdActive) await new Promise<void>((resolve) => { releaseActive = resolve; });
        }
        return { threads: [workingThread] };
      },
    } as unknown as ApiClient;
    const { socket, connection } = makeConnection(`assistants-queued-${exitMode}`);
    const container = domWindow.document.createElement("div") as unknown as HTMLDivElement;
    domWindow.document.body.append(container as never);
    const root = createRoot(container);

    try {
      await visibility.setHidden(false);
      await withScopedClockOverrides(domWindow, {
        setInterval: (callback: () => void, ms: number) => {
          const id = nextId++;
          if (ms === 15_000) intervals.set(id, callback);
          return id;
        },
        clearInterval: (id: number) => { intervals.delete(id); },
      }, async () => {
        await act(async () => {
          root.render(
            <FeedbackProvider>
              <ApiProvider client={client}>
                <StoreProvider connection={connection}>
                  <AssistantsView rightPanel={rightPanel} />
                </StoreProvider>
              </ApiProvider>
            </FeedbackProvider>,
          );
        });
        await act(async () => {
          socket.push({ type: "snapshot", runners: [], boxes: [], sessions: [] });
        });

        // Start a held active GET via the visible interval.
        holdActive = true;
        await act(async () => { for (const poll of intervals.values()) poll(); });
        assert.equal(activeCalls, 1);

        // Queue a visibility-triggered refresh while the active GET is still in flight.
        await visibility.setHidden(true);
        await visibility.setHidden(false);
        assert.equal(activeCalls, 1);

        // Hide the tab again or unmount before the held GET settles.
        if (exitMode === "hide") await visibility.setHidden(true);
        else await act(async () => { root.unmount(); });

        holdActive = false;
        await act(async () => { releaseActive?.(); });
        assert.equal(activeCalls, 1, `queued visibility poll must not start after ${exitMode}`);
      });
    } finally {
      releaseActive?.();
      await act(async () => { root.unmount(); });
      container.remove();
      visibility.restore();
    }
  }
});

test("CampaignClosureReports applies a successful acknowledgement even if a concurrent background poll fails", async () => {
  const intervals = new Map<number, () => void>();
  const idleCallbacks = new Map<number, () => void>();
  let nextId = 1;
  const unacknowledged = {
    occurrenceId: "occ_1",
    kind: "landed",
    campaignId: "camp_1",
    campaignTitle: "Wave 1",
    repository: "picoduck/wollipog",
    pullRequest: 5215,
    issues: ["#5194"],
    question: "Review landed closures.",
    material: "Details",
    acknowledgedAt: null as number | null,
  };
  let callIndex = 0;
  let resolveAckGet!: (value: { reports: Array<typeof unacknowledged> }) => void;
  let rejectPollGet!: (reason: Error) => void;
  const client = {
    ...api,
    campaignClosureReports: () => {
      callIndex += 1;
      if (callIndex === 1) return Promise.resolve({ reports: [unacknowledged] });
      if (callIndex === 2) {
        return new Promise<{ reports: Array<typeof unacknowledged> }>((resolve) => {
          resolveAckGet = resolve;
        });
      }
      return new Promise<{ reports: Array<typeof unacknowledged> }>((_resolve, reject) => {
        rejectPollGet = reject;
      });
    },
    acknowledgeCampaignClosureReport: async () => ({ acknowledged: true }),
  } as unknown as ApiClient;

  const container = domWindow.document.createElement("div") as unknown as HTMLDivElement;
  domWindow.document.body.append(container as never);
  const root = createRoot(container);

  try {
    await withScopedClockOverrides(domWindow, {
      setInterval: (callback: () => void, ms: number) => {
        const id = nextId++;
        if (ms === 30_000) intervals.set(id, callback);
        return id;
      },
      clearInterval: (id: number) => { intervals.delete(id); },
      requestIdleCallback: (callback: () => void) => {
        const id = nextId++;
        idleCallbacks.set(id, callback);
        return id;
      },
      cancelIdleCallback: (id: number) => { idleCallbacks.delete(id); },
    }, async () => {
      await act(async () => {
        root.render(
          <ApiProvider client={client}>
            <CampaignClosureReports />
          </ApiProvider>,
        );
      });
      await act(async () => {
        const pending = [...idleCallbacks.values()];
        idleCallbacks.clear();
        for (const run of pending) run();
      });
      const openButton = container.querySelector<HTMLButtonElement>("button");
      assert.ok(openButton);
      await act(async () => { openButton.click(); });

      // Click Acknowledge: POST succeeds and the follow-up GET (#2) is pending.
      const ackButton = [...document.querySelectorAll<HTMLButtonElement>("button")]
        .find((button) => button.textContent?.trim() === "Acknowledge");
      assert.ok(ackButton);
      await act(async () => { ackButton.click(); });
      assert.equal(callIndex, 2);

      // Fire a background poll (#3) while the acknowledgement GET is pending, and fail that poll.
      await act(async () => { for (const poll of intervals.values()) poll(); });
      assert.equal(callIndex, 3);
      await act(async () => { rejectPollGet(new Error("transient poll failure")); });

      // Now resolve the acknowledgement GET (#2): modal must immediately show Acknowledged.
      await act(async () => {
        resolveAckGet({ reports: [{ ...unacknowledged, acknowledgedAt: 12345 }] });
      });
      const status = domWindow.document.querySelector('[role="status"]')?.textContent?.trim();
      assert.equal(status, "Acknowledged", "a failed concurrent poll must not discard the successful acknowledgement response");
    });
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
  }
});
