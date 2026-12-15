import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { Window } from "happy-dom";
import type { AssistantOwnerConfirmation, AssistantThread, ControlPlaneToUi, SessionView } from "@wollipog/protocol";
import { api, type ApiClient } from "./api.js";
import { ApiProvider } from "./api-context.js";
import { installDomTestCleanup } from "./dom-test-cleanup.js";
import type { ViewNavigation } from "./navigation.js";
import { RemoteAccessProvider, useRemoteAccess } from "./remote-access-context.js";
import { StoreProvider } from "./store.js";
import { UI_SOCKET_OPEN, type UiConnectionRuntime, type UiSocket } from "./ui-transport.js";
import { useAssistantAttention } from "./use-assistant-attention.js";
import { CampaignClosureReports } from "./components/CampaignClosureReports.js";
import { InboxView } from "./components/InboxView.js";
import { RecommendedSkillsNotice, useSkillRecommendations } from "./components/RecommendedSkillsNotice.js";
import type { RightPanelState } from "./components/right-panel-state.js";
import { withScopedClockOverrides } from "./components/test-clock-overrides.js";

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
  sessionStorage: domWindow.sessionStorage,
  Element: domWindow.Element,
  HTMLElement: domWindow.HTMLElement,
  Node: domWindow.Node,
  Event: domWindow.Event,
  CustomEvent: domWindow.CustomEvent,
  MouseEvent: domWindow.MouseEvent,
  KeyboardEvent: domWindow.KeyboardEvent,
  MutationObserver: domWindow.MutationObserver,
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

const pendingConfirmation: AssistantOwnerConfirmation = {
  id: "aoc_1",
  threadId: "thr_1",
  operation: "session_archive",
  title: "Archive Session",
  summary: "Archives it.",
  target: { kind: "session", id: "s_1", label: "Prototype" },
  impact: [],
  arguments: [{ label: "sessionId", value: "s_1" }],
  status: "pending",
  createdAt: 1,
  expiresAt: Date.now() + 3_600_000,
  resolvedAt: null,
};

const attentionThread: AssistantThread = {
  id: "thr_1",
  assistant: "wollipog",
  title: "Triage",
  harness: "codex",
  sessionId: "s_thr",
  status: "needs_you",
  access: { level: "full_access", destructive: "ask" },
  connectionId: null,
  launchedSessionIds: [],
  confirmations: [pendingConfirmation],
  lastActivityAt: 1,
  createdAt: 1,
  archivedAt: null,
};

function InitialInboxSurfaces() {
  const attention = useAssistantAttention();
  const recommendations = useSkillRecommendations();
  const remote = useRemoteAccess();
  return (
    <div>
      <output data-testid="badge">{attention.count}</output>
      <output data-testid="confirmations">{attention.confirmations.length}</output>
      <output data-testid="remote">{remote?.view?.origin ?? "pending"}</output>
      <CampaignClosureReports />
      <RecommendedSkillsNotice recommendations={recommendations} onOpen={() => {}} />
    </div>
  );
}

test("initial Inbox load defers /api/skills, /api/campaign-closure-reports, /api/remote-access, and /api/assistant-threads until snapshot hydration and idle, preserving badges and notices", async () => {
  const idleCallbacks = new Map<number, () => void>();
  let nextIdleId = 1;
  const calls = { skills: 0, closureReports: 0, remoteAccess: 0, assistantThreads: 0 };
  const client = {
    ...api,
    listSkills: async () => {
      calls.skills += 1;
      return {
        skills: [{
          id: "skill-1",
          name: "using-wollipog",
          builtIn: { release: "0.39.0", heldUpdate: null },
          recommendation: { dismissed: false },
          assignmentCount: 0,
        }],
      };
    },
    campaignClosureReports: async () => {
      calls.closureReports += 1;
      return {
        reports: [{
          occurrenceId: "occ_1",
          kind: "landed",
          campaignId: "camp_1",
          campaignTitle: "Wave 1",
          repository: "picoduck/wollipog",
          pullRequest: 5194,
          issues: ["#5194"],
          question: "Review landed closures.",
          material: "Details",
          acknowledgedAt: null,
        }],
      };
    },
    remoteAccess: async () => {
      calls.remoteAccess += 1;
      return {
        canConfigure: true,
        phase: "ready" as const,
        provider: "https" as const,
        origin: "https://secure.example.test",
        message: "Ready.",
        canDisable: true,
        verifiedAt: 1,
      };
    },
    assistantConfirmationThreads: async () => {
      calls.assistantThreads += 1;
      return { threads: [attentionThread] };
    },
  } as unknown as ApiClient;

  const socket = new FakeSocket();
  const connection: UiConnectionRuntime = {
    instanceId: "deferred-inbox",
    runtimeKey: "deferred-inbox:1",
    createSocket: () => socket,
    close() {},
  };
  const navigation: ViewNavigation = { current: () => ({ name: "inbox" }), push() {}, listen: () => () => {} };
  const container = domWindow.document.createElement("div") as unknown as HTMLDivElement;
  domWindow.document.body.append(container as never);
  const root = createRoot(container);

  try {
    await withScopedClockOverrides(domWindow, {
      requestIdleCallback: (callback: () => void) => {
        const id = nextIdleId++;
        idleCallbacks.set(id, callback);
        return id;
      },
      cancelIdleCallback: (id: number) => { idleCallbacks.delete(id); },
    }, async () => {
      await act(async () => {
        root.render(
          <ApiProvider client={client}>
            <StoreProvider connection={connection} navigation={navigation}>
              <RemoteAccessProvider>
                <InitialInboxSurfaces />
              </RemoteAccessProvider>
            </StoreProvider>
          </ApiProvider>,
        );
      });
      assert.deepEqual(calls, { skills: 0, closureReports: 0, remoteAccess: 0, assistantThreads: 0 },
        "no secondary REST endpoint fires before WebSocket hydration");

      // Paginated snapshot starts: WS is online, but hydration is still in flight.
      await act(async () => {
        socket.push({ type: "snapshot", runners: [], boxes: [], sessions: [], sessionsComplete: false });
      });
      assert.deepEqual(calls, { skills: 0, closureReports: 0, remoteAccess: 0, assistantThreads: 0 },
        "no secondary REST endpoint contends with in-progress initial snapshot hydration");

      // Snapshot completes: still deferred to idle callbacks rather than synchronous render.
      await act(async () => {
        socket.push({ type: "session_snapshot_page", sessions: [], complete: true });
      });
      assert.deepEqual(calls, { skills: 0, closureReports: 0, remoteAccess: 0, assistantThreads: 0 },
        "secondary endpoints wait for idle after snapshotLoaded");
      assert.equal(idleCallbacks.size, 4, "all four secondary surfaces scheduled idle callbacks");

      // Flush idle callbacks and verify every badge and notice populates cleanly.
      await act(async () => {
        const ready = [...idleCallbacks.values()];
        idleCallbacks.clear();
        for (const run of ready) run();
      });
      assert.deepEqual(calls, { skills: 1, closureReports: 1, remoteAccess: 1, assistantThreads: 1 });
      assert.equal(container.querySelector('[data-testid="badge"]')?.textContent, "1",
        "Assistants rail badge count is preserved");
      assert.equal(container.querySelector('[data-testid="confirmations"]')?.textContent, "1",
        "Inbox assistant approvals count is preserved");
      assert.equal(container.querySelector('[data-testid="remote"]')?.textContent, "https://secure.example.test");
      assert.ok(container.querySelector('[aria-label="Campaign Reports"]'), "Campaign Reports notice renders after idle");
      assert.ok(container.querySelector('[aria-label="Recommended Skills"]'), "Recommended Skills notice renders after idle");
    });
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
  }
});

test("visibilitychange before idle does not bypass the initial Skills idle gate on Inbox load", async () => {
  const idleCallbacks = new Map<number, () => void>();
  let nextIdleId = 1;
  let skillCalls = 0;
  let hidden = true;
  Object.defineProperty(domWindow.document, "hidden", { configurable: true, get: () => hidden });
  Object.defineProperty(domWindow.document, "visibilityState", {
    configurable: true,
    get: () => (hidden ? "hidden" : "visible"),
  });
  const client = {
    ...api,
    listSkills: async () => {
      skillCalls += 1;
      return { skills: [] };
    },
  } as unknown as ApiClient;
  const socket = new FakeSocket();
  const connection: UiConnectionRuntime = {
    instanceId: "deferred-skills-visibility",
    runtimeKey: "deferred-skills-visibility:1",
    createSocket: () => socket,
    close() {},
  };
  const navigation: ViewNavigation = { current: () => ({ name: "inbox" }), push() {}, listen: () => () => {} };
  function SkillsProbe() {
    useSkillRecommendations();
    return null;
  }
  const container = domWindow.document.createElement("div") as unknown as HTMLDivElement;
  domWindow.document.body.append(container as never);
  const root = createRoot(container);

  try {
    await withScopedClockOverrides(domWindow, {
      requestIdleCallback: (callback: () => void) => {
        const id = nextIdleId++;
        idleCallbacks.set(id, callback);
        return id;
      },
      cancelIdleCallback: (id: number) => { idleCallbacks.delete(id); },
    }, async () => {
      await act(async () => {
        root.render(
          <ApiProvider client={client}>
            <StoreProvider connection={connection} navigation={navigation}>
              <SkillsProbe />
            </StoreProvider>
          </ApiProvider>,
        );
      });
      await act(async () => {
        socket.push({ type: "snapshot", runners: [], boxes: [], sessions: [] });
      });
      assert.equal(skillCalls, 0);
      assert.equal(idleCallbacks.size, 1);

      // Becoming visible before idle fires must not bypass the pending idle gate.
      hidden = false;
      await act(async () => {
        domWindow.document.dispatchEvent(new domWindow.Event("visibilitychange"));
      });
      assert.equal(skillCalls, 0, "visibilitychange before idle keeps /api/skills deferred");
      assert.equal(idleCallbacks.size, 1, "pending idle callback remains scheduled");

      // Flushing idle runs exactly one /api/skills read.
      await act(async () => {
        const ready = [...idleCallbacks.values()];
        idleCallbacks.clear();
        for (const run of ready) run();
      });
      assert.equal(skillCalls, 1, "idle executes /api/skills once");
    });
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
    Reflect.deleteProperty(domWindow.document, "hidden");
    Reflect.deleteProperty(domWindow.document, "visibilityState");
  }
});

test("useAssistantAttention flushes immediately on live assistant_thread_upsert without waiting for idle", async () => {
  const idleCallbacks = new Map<number, () => void>();
  let nextIdleId = 1;
  let reads = 0;
  const client = {
    ...api,
    assistantConfirmationThreads: async () => {
      reads += 1;
      return { threads: [attentionThread] };
    },
  } as unknown as ApiClient;
  const socket = new FakeSocket();
  const connection: UiConnectionRuntime = {
    instanceId: "deferred-upsert",
    runtimeKey: "deferred-upsert:1",
    createSocket: () => socket,
    close() {},
  };
  const navigation: ViewNavigation = { current: () => ({ name: "inbox" }), push() {}, listen: () => () => {} };
  function BadgeProbe() {
    const attention = useAssistantAttention();
    return <output>{attention.count}</output>;
  }
  const container = domWindow.document.createElement("div") as unknown as HTMLDivElement;
  domWindow.document.body.append(container as never);
  const root = createRoot(container);

  try {
    await withScopedClockOverrides(domWindow, {
      requestIdleCallback: (callback: () => void) => {
        const id = nextIdleId++;
        idleCallbacks.set(id, callback);
        return id;
      },
      cancelIdleCallback: (id: number) => { idleCallbacks.delete(id); },
    }, async () => {
      await act(async () => {
        root.render(
          <ApiProvider client={client}>
            <StoreProvider connection={connection} navigation={navigation}>
              <BadgeProbe />
            </StoreProvider>
          </ApiProvider>,
        );
      });
      await act(async () => {
        socket.push({ type: "snapshot", runners: [], boxes: [], sessions: [] });
      });
      assert.equal(reads, 0);
      assert.equal(idleCallbacks.size, 1);

      // A live thread event arrives before idle: flush immediately and cancel the pending idle callback.
      await act(async () => {
        socket.push({ type: "assistant_thread_upsert", userId: "u_1", thread: attentionThread });
      });
      assert.equal(idleCallbacks.size, 0, "live upsert cancels pending idle callback");
      assert.equal(reads, 1, "live upsert reads immediately without waiting for idle");
      assert.equal(container.querySelector("output")?.textContent, "1");
    });
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
  }
});

test("expanding a session occludes InboxView and stops CampaignClosureReports polling", async () => {
  const intervals = new Map<number, () => void>();
  const idleCallbacks = new Map<number, () => void>();
  let nextId = 1;
  let closureCalls = 0;
  let skillCalls = 0;
  const client = {
    ...api,
    campaignClosureReports: async () => {
      closureCalls += 1;
      return { reports: [] };
    },
    listSkills: async () => {
      skillCalls += 1;
      return { skills: [] };
    },
  } as unknown as ApiClient;
  const socket = new FakeSocket();
  const connection: UiConnectionRuntime = {
    instanceId: "inbox-occluded",
    runtimeKey: "inbox-occluded:1",
    createSocket: () => socket,
    close() {},
  };
  const sessionFixture = {
    id: "s_1",
    title: "Session 1",
    status: "idle",
    driver: "codex",
    runnerId: "runner-1",
    createdAt: 1,
    updatedAt: 1,
  } as unknown as SessionView;
  const container = domWindow.document.createElement("div") as unknown as HTMLDivElement;
  domWindow.document.body.append(container as never);
  const root = createRoot(container);
  const renderInbox = async (expandedSessionId: string | null) => {
    await act(async () => {
      root.render(
        <ApiProvider client={client}>
          <StoreProvider connection={connection}>
            <InboxView
              expandedSessionId={expandedSessionId}
              rightPanel={rightPanel}
              onOpenTerminal={() => undefined}
            />
          </StoreProvider>
        </ApiProvider>,
      );
    });
  };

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
      await renderInbox(null);
      await act(async () => {
        socket.push({ type: "snapshot", runners: [], boxes: [], sessions: [sessionFixture] });
      });
      assert.equal(closureCalls, 0);
      assert.equal(skillCalls, 0);

      // Flush idle on visible Inbox: both start.
      await act(async () => {
        const pending = [...idleCallbacks.values()];
        idleCallbacks.clear();
        for (const run of pending) run();
      });
      assert.equal(closureCalls, 1);
      assert.equal(skillCalls, 1);
      assert.equal(intervals.size, 1, "CampaignClosureReports interval is active while Inbox is visible");

      // Expand a session: Inbox list pane is occluded and CampaignClosureReports unmounts/stops polling.
      await renderInbox("s_1");
      assert.equal(intervals.size, 0, "CampaignClosureReports clears its interval when occluded behind an expanded session");
      await act(async () => { for (const poll of intervals.values()) poll(); });
      assert.equal(closureCalls, 1, "occluded CampaignClosureReports makes zero polls");
    });
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
  }
});
