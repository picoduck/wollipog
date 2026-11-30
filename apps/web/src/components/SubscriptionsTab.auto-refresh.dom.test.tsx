import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { Window } from "happy-dom";
import {
  SUBSCRIPTION_USAGE_AUTO_REFRESH_MAX_AGE_MS,
  type SubscriptionUsageResponse,
  type SubscriptionUsageSourceView,
} from "@wollipog/protocol";
import { api, type ApiClient } from "../api.js";
import { ApiProvider } from "../api-context.js";
import { assertNoDomNode } from "../dom-test-assertions.js";
import { installDomTestCleanup } from "../dom-test-cleanup.js";
import { FeedbackContext } from "./FeedbackProvider.js";
import { UsageView } from "./UsageView.js";

const domWindow = new Window({ url: "http://localhost/" });
for (const [name, value] of Object.entries({
  window: domWindow,
  document: domWindow.document,
  navigator: domWindow.navigator,
  HTMLElement: domWindow.HTMLElement,
  HTMLButtonElement: domWindow.HTMLButtonElement,
  HTMLInputElement: domWindow.HTMLInputElement,
  Element: domWindow.Element,
  Node: domWindow.Node,
  Event: domWindow.Event,
  MouseEvent: domWindow.MouseEvent,
  requestAnimationFrame: domWindow.requestAnimationFrame.bind(domWindow),
  cancelAnimationFrame: domWindow.cancelAnimationFrame.bind(domWindow),
  React,
  IS_REACT_ACT_ENVIRONMENT: true,
})) Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });

installDomTestCleanup(domWindow);

function setVisibility(state: "visible" | "hidden") {
  Object.defineProperty(domWindow.document, "visibilityState", {
    configurable: true,
    value: state,
  });
}

function makeSource(over: Partial<SubscriptionUsageSourceView> = {}): SubscriptionUsageSourceView {
  const now = Date.now();
  return {
    sourceId: "a".repeat(32),
    runnerId: "runner-1",
    runnerName: "build-box",
    runnerStatus: "online",
    agentId: "google-antigravity",
    agentName: "Google Antigravity",
    provider: "antigravity",
    plan: "ultra",
    state: "available",
    freshness: "fresh",
    refreshable: true,
    fetchedAt: now,
    buckets: [{
      id: "gemini:five_hour",
      label: "Gemini Models — Five-Hour Window",
      usedPercent: 10,
      remainingPercent: 90,
      resetsAt: now + 3_600_000,
      status: "available",
    }],
    ...over,
  };
}

function makeResponse(sources: SubscriptionUsageSourceView[]): SubscriptionUsageResponse {
  return { sources, staleAfterMs: 600_000, generatedAt: Date.now() };
}

async function mountUsage(client: Partial<ApiClient>, tab?: "api") {
  const toasts: Array<{ message: string; tone?: string }> = [];
  const feedback = {
    confirm: async () => false,
    showToast: (message: string, options?: { tone?: string }) => {
      toasts.push({ message, tone: options?.tone });
      return toasts.length;
    },
    showUndo: () => -1,
    dismissToast: () => undefined,
  };
  const full = {
    ...api,
    usage: () => new Promise(() => undefined),
    usageDailyBudget: async () => ({ dailyBudget: { perUserUsd: null, updatedAt: null } }),
    usageUsers: async () => ({ users: [] }),
    ...client,
  } as unknown as ApiClient;
  const container = domWindow.document.createElement("div") as unknown as HTMLDivElement;
  domWindow.document.body.append(container as never);
  const root = createRoot(container);
  await act(async () => {
    root.render(
      <ApiProvider client={full}>
        <FeedbackContext.Provider value={feedback as never}><UsageView tab={tab} /></FeedbackContext.Provider>
      </ApiProvider>,
    );
  });
  await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
  return {
    container,
    toasts,
    unmount: async () => { await act(async () => root.unmount()); container.remove(); },
  };
}

test("stale Subscriptions view renders cached data immediately, refreshes silently with staleOnly, and emits no toast", async () => {
  setVisibility("visible");
  const now = Date.now();
  const stale = makeSource({
    freshness: "stale",
    fetchedAt: now - SUBSCRIPTION_USAGE_AUTO_REFRESH_MAX_AGE_MS - 60_000,
    buckets: [{ id: "gemini:five_hour", label: "Gemini Models — Five-Hour Window", usedPercent: 60, remainingPercent: 40, status: "available" }],
  });
  const fresh = makeSource({
    freshness: "fresh",
    fetchedAt: now,
    buckets: [{ id: "gemini:five_hour", label: "Gemini Models — Five-Hour Window", usedPercent: 0, remainingPercent: 100, status: "available" }],
  });
  let resolveRefresh!: (value: SubscriptionUsageResponse) => void;
  const calls: Array<{ target: unknown; options: unknown }> = [];

  const view = await mountUsage({
    subscriptionUsage: async () => makeResponse([stale]),
    refreshSubscriptionUsage: (target, options) => {
      calls.push({ target, options });
      return new Promise((resolve) => { resolveRefresh = resolve; });
    },
  });
  try {
    // Cached stale reading renders immediately alongside the subtle updating indicator.
    assert.match(view.container.textContent ?? "", /40% left/);
    assert.match(view.container.textContent ?? "", /Updating…/);
    assert.deepEqual(calls, [{ target: undefined, options: { staleOnly: true } }]);

    await act(async () => {
      resolveRefresh(makeResponse([fresh]));
      await Promise.resolve();
    });
    assert.match(view.container.textContent ?? "", /100% left/);
    assert.doesNotMatch(view.container.textContent ?? "", /Updating…/);
    assert.deepEqual(view.toasts, [], "automatic refresh never emits toast spam");
  } finally {
    await view.unmount();
  }
});

test("an elapsed bucket resetsAt triggers silent staleOnly refresh even when fetchedAt is recent", async () => {
  setVisibility("visible");
  const now = Date.now();
  const elapsed = makeSource({
    freshness: "fresh",
    fetchedAt: now - 30_000,
    buckets: [{
      id: "gemini:five_hour",
      label: "Gemini Models — Five-Hour Window",
      usedPercent: 100,
      remainingPercent: 0,
      resetsAt: now - 5_000,
      status: "exhausted",
    }],
  });
  const calls: Array<{ target: unknown; options: unknown }> = [];
  const view = await mountUsage({
    subscriptionUsage: async () => makeResponse([elapsed]),
    refreshSubscriptionUsage: async (target, options) => {
      calls.push({ target, options });
      return makeResponse([makeSource({ fetchedAt: now })]);
    },
  });
  try {
    assert.deepEqual(calls, [{ target: undefined, options: { staleOnly: true } }]);
    assert.match(view.container.textContent ?? "", /90% left/);
    assert.deepEqual(view.toasts, []);
  } finally {
    await view.unmount();
  }
});

test("fresh sources, hidden tabs, and inactive API Usage tab do not fire automatic refreshes until visible", async () => {
  setVisibility("visible");
  const freshCalls: unknown[] = [];
  const freshView = await mountUsage({
    subscriptionUsage: async () => makeResponse([makeSource()]),
    refreshSubscriptionUsage: async (target) => {
      freshCalls.push(target);
      return makeResponse([makeSource()]);
    },
  });
  try {
    assert.deepEqual(freshCalls, [], "fresh sources need no automatic refresh");
  } finally {
    await freshView.unmount();
  }

  // Hidden tab suppresses automatic refresh until visibility returns.
  setVisibility("hidden");
  const stale = makeSource({ freshness: "stale", fetchedAt: Date.now() - 20 * 60_000 });
  const visibilityCalls: Array<{ target: unknown; options: unknown }> = [];
  const hiddenView = await mountUsage({
    subscriptionUsage: async () => makeResponse([stale]),
    refreshSubscriptionUsage: async (target, options) => {
      visibilityCalls.push({ target, options });
      return makeResponse([makeSource()]);
    },
  });
  try {
    assert.deepEqual(visibilityCalls, [], "no automatic refresh fires while the tab is hidden");
    setVisibility("visible");
    await act(async () => {
      domWindow.document.dispatchEvent(new domWindow.Event("visibilitychange") as never);
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.deepEqual(visibilityCalls, [{ target: undefined, options: { staleOnly: true } }]);
  } finally {
    await hiddenView.unmount();
  }

  // Inactive tab (API Usage) does not automatically trigger subscription refreshes.
  setVisibility("visible");
  const apiTabCalls: unknown[] = [];
  const apiView = await mountUsage({
    subscriptionUsage: async () => makeResponse([stale]),
    refreshSubscriptionUsage: async (target) => {
      apiTabCalls.push(target);
      return makeResponse([makeSource()]);
    },
  }, "api");
  try {
    assert.deepEqual(apiTabCalls, [], "API Usage tab does not auto-refresh Subscriptions");
  } finally {
    await apiView.unmount();
  }
});

test("automatic refresh failure stays quiet while manual Refresh All still runs and reports toast feedback", async () => {
  setVisibility("visible");
  const stale = makeSource({ freshness: "stale", fetchedAt: Date.now() - 20 * 60_000 });
  const calls: Array<{ target: unknown; options: unknown }> = [];
  const view = await mountUsage({
    subscriptionUsage: async () => makeResponse([stale]),
    refreshSubscriptionUsage: async (target, options) => {
      calls.push({ target, options });
      if (options?.staleOnly) {
        throw new Error("transient failure");
      }
      return { ...makeResponse([makeSource()]), refresh: { attempted: 1, failed: 0 } };
    },
  });
  try {
    assert.deepEqual(calls, [{ target: undefined, options: { staleOnly: true } }]);
    assert.deepEqual(view.toasts, [], "routine automatic refresh failure stays silent");

    const manualButton = [...view.container.querySelectorAll("button")]
      .find((button) => button.textContent?.includes("Refresh All"))!;
    await act(async () => {
      manualButton.click();
      await Promise.resolve();
      await Promise.resolve();
    });
    assert.deepEqual(calls, [
      { target: undefined, options: { staleOnly: true } },
      { target: undefined, options: undefined },
    ]);
    const toasts = view.toasts as Array<{ message: string; tone?: string }>;
    assert.equal(toasts.length, 1);
    assert.equal(toasts[0]?.tone, "success");
  } finally {
    await view.unmount();
  }
});

test("visible periodic polling refreshes once a fresh source ages past the soft TTL and pauses while hidden", async () => {
  setVisibility("visible");
  const realDateNow = Date.now;
  const realSetInterval = domWindow.setInterval.bind(domWindow);
  const realClearInterval = domWindow.clearInterval.bind(domWindow);
  let clock = 1_800_000_000_000;
  const intervalCallbacks: Array<() => void> = [];
  Date.now = () => clock;
  domWindow.setInterval = ((cb: () => void) => {
    intervalCallbacks.push(cb);
    return intervalCallbacks.length as unknown as ReturnType<typeof setInterval>;
  }) as typeof domWindow.setInterval;
  domWindow.clearInterval = (() => undefined) as typeof domWindow.clearInterval;

  try {
    const initialFetchedAt = clock;
    const calls: Array<{ target: unknown; options: unknown }> = [];
    const view = await mountUsage({
      subscriptionUsage: async () => makeResponse([makeSource({ fetchedAt: initialFetchedAt })]),
      refreshSubscriptionUsage: async (target, options) => {
        calls.push({ target, options });
        return makeResponse([makeSource({ fetchedAt: clock })]);
      },
    });
    try {
      assert.deepEqual(calls, [], "initially fresh source makes no automatic call");

      // Advance past soft TTL while hidden: interval tick does not refresh.
      clock += SUBSCRIPTION_USAGE_AUTO_REFRESH_MAX_AGE_MS + 5_000;
      setVisibility("hidden");
      await act(async () => {
        for (const cb of intervalCallbacks) cb();
        await Promise.resolve();
      });
      assert.deepEqual(calls, [], "hidden tab pauses automatic polling");

      // Return to visible: periodic tick triggers one staleOnly refresh.
      setVisibility("visible");
      await act(async () => {
        for (const cb of intervalCallbacks) cb();
        await Promise.resolve();
        await Promise.resolve();
      });
      assert.deepEqual(calls, [{ target: undefined, options: { staleOnly: true } }]);
    } finally {
      await view.unmount();
    }
  } finally {
    Date.now = realDateNow;
    domWindow.setInterval = realSetInterval;
    domWindow.clearInterval = realClearInterval;
  }
});

test("visible polling discovers a reconnected offline runner and an initially empty source list without manual refresh (#4984)", async () => {
  setVisibility("visible");
  const realDateNow = Date.now;
  const realSetInterval = domWindow.setInterval.bind(domWindow);
  const realClearInterval = domWindow.clearInterval.bind(domWindow);
  let clock = 1_800_000_100_000;
  const intervalCallbacks: Array<() => void> = [];
  Date.now = () => clock;
  domWindow.setInterval = ((cb: () => void) => {
    intervalCallbacks.push(cb);
    return intervalCallbacks.length as unknown as ReturnType<typeof setInterval>;
  }) as typeof domWindow.setInterval;
  domWindow.clearInterval = (() => undefined) as typeof domWindow.clearInterval;

  try {
    // 1. Offline source reconnects on the control plane while Subscriptions stays open.
    let currentSources: SubscriptionUsageSourceView[] = [
      makeSource({
        runnerStatus: "offline",
        freshness: "stale",
        fetchedAt: clock - 20 * 60_000,
        buckets: [{ id: "gemini:five_hour", label: "Gemini Models — Five-Hour Window", usedPercent: 80, remainingPercent: 20, status: "available" }],
      }),
    ];
    const offlineView = await mountUsage({
      subscriptionUsage: async () => makeResponse(currentSources),
      refreshSubscriptionUsage: async () => makeResponse(currentSources),
    });
    try {
      assert.match(offlineView.container.textContent ?? "", /20% left/);
      clock += 60_000;
      currentSources = [
        makeSource({
          runnerStatus: "online",
          freshness: "fresh",
          fetchedAt: clock,
          buckets: [{ id: "gemini:five_hour", label: "Gemini Models — Five-Hour Window", usedPercent: 5, remainingPercent: 95, status: "available" }],
        }),
      ];
      await act(async () => {
        for (const cb of intervalCallbacks) cb();
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      assert.match(offlineView.container.textContent ?? "", /95% left/);
    } finally {
      await offlineView.unmount();
    }

    // 2. Initially empty source list discovers a newly connected account on the next visible tick.
    intervalCallbacks.length = 0;
    let emptySources: SubscriptionUsageSourceView[] = [];
    const emptyView = await mountUsage({
      subscriptionUsage: async () => makeResponse(emptySources),
      refreshSubscriptionUsage: async () => makeResponse(emptySources),
    });
    try {
      assert.match(emptyView.container.textContent ?? "", /No Subscriptions Connected/);
      clock += 60_000;
      emptySources = [makeSource({ fetchedAt: clock })];
      await act(async () => {
        for (const cb of intervalCallbacks) cb();
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      assert.doesNotMatch(emptyView.container.textContent ?? "", /No Subscriptions Connected/);
      assert.match(emptyView.container.textContent ?? "", /90% left/);
    } finally {
      await emptyView.unmount();
    }
  } finally {
    Date.now = realDateNow;
    domWindow.setInterval = realSetInterval;
    domWindow.clearInterval = realClearInterval;
  }
});

test("unmapped lockdown-capable Claude source triggers staleOnly sweep while keeping Refresh Account hidden (#4984)", async () => {
  setVisibility("visible");
  const now = Date.now();
  const unmappedClaude = makeSource({
    agentId: "claude",
    agentName: "Claude Code",
    provider: "claude",
    plan: "max",
    refreshable: false,
    autoRefreshable: true,
    freshness: "stale",
    fetchedAt: now - 20 * 60_000,
    buckets: [{ id: "claude:five_hour", label: "Five-Hour Window", usedPercent: 50, remainingPercent: 50, status: "available" }],
  });
  const calls: Array<{ target: unknown; options: unknown }> = [];
  const view = await mountUsage({
    subscriptionUsage: async () => makeResponse([unmappedClaude]),
    refreshSubscriptionUsage: async (target, options) => {
      calls.push({ target, options });
      return makeResponse([{ ...unmappedClaude, freshness: "fresh", fetchedAt: now }]);
    },
  });
  try {
    assert.deepEqual(calls, [{ target: undefined, options: { staleOnly: true } }]);
    assertNoDomNode(
      view.container.querySelector("button[aria-label='Refresh Account']"),
      "unmapped Claude source hides Refresh Account",
    );
  } finally {
    await view.unmount();
  }
});

test("a deferred visible polling GET does not trigger a probe after switching to API Usage until returning (#4984)", async () => {
  setVisibility("visible");
  const realDateNow = Date.now;
  const realSetInterval = domWindow.setInterval.bind(domWindow);
  const realClearInterval = domWindow.clearInterval.bind(domWindow);
  let clock = 1_800_000_200_000;
  const intervalCallbacks: Array<() => void> = [];
  Date.now = () => clock;
  domWindow.setInterval = ((cb: () => void) => {
    intervalCallbacks.push(cb);
    return intervalCallbacks.length as unknown as ReturnType<typeof setInterval>;
  }) as typeof domWindow.setInterval;
  domWindow.clearInterval = (() => undefined) as typeof domWindow.clearInterval;

  try {
    let getCount = 0;
    let resolveDeferredGet!: (res: SubscriptionUsageResponse) => void;
    const postCalls: Array<{ target: unknown; options: unknown }> = [];
    const view = await mountUsage({
      subscriptionUsage: () => {
        getCount += 1;
        if (getCount === 1) return Promise.resolve(makeResponse([makeSource({ fetchedAt: clock })]));
        return new Promise((resolve) => { resolveDeferredGet = resolve; });
      },
      refreshSubscriptionUsage: async (target, options) => {
        postCalls.push({ target, options });
        return makeResponse([makeSource({ fetchedAt: clock })]);
      },
    });
    try {
      assert.deepEqual(postCalls, []);
      // Trigger a visible polling tick (starts deferred GET #2).
      clock += SUBSCRIPTION_USAGE_AUTO_REFRESH_MAX_AGE_MS + 10_000;
      await act(async () => {
        for (const cb of intervalCallbacks) cb();
        await Promise.resolve();
      });
      assert.equal(getCount, 2);

      // Switch to API Usage tab while GET #2 is still in flight.
      const apiTab = [...view.container.querySelectorAll("[role='tab']")]
        .find((el) => el.textContent?.includes("API Usage")) as HTMLElement;
      await act(async () => {
        apiTab.click();
        await Promise.resolve();
      });

      // Now resolve GET #2 with a stale online source: must NOT fire a refresh POST while inactive.
      await act(async () => {
        resolveDeferredGet(makeResponse([makeSource({
          freshness: "stale",
          fetchedAt: clock - SUBSCRIPTION_USAGE_AUTO_REFRESH_MAX_AGE_MS - 60_000,
        })]));
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      assert.deepEqual(postCalls, [], "no staleOnly POST fires while on API Usage tab");

      // Switching back to Subscriptions triggers the staleOnly refresh.
      const subTab = [...view.container.querySelectorAll("[role='tab']")]
        .find((el) => el.textContent?.includes("Subscriptions")) as HTMLElement;
      await act(async () => {
        subTab.click();
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      assert.deepEqual(postCalls, [{ target: undefined, options: { staleOnly: true } }]);
    } finally {
      await view.unmount();
    }
  } finally {
    Date.now = realDateNow;
    domWindow.setInterval = realSetInterval;
    domWindow.clearInterval = realClearInterval;
  }
});
