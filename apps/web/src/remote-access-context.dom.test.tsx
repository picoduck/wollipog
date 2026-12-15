import assert from "node:assert/strict";
import test from "node:test";
import React, { act, memo, useState } from "react";
import { createRoot } from "react-dom/client";
import { Window } from "happy-dom";
import type { ControlPlaneToUi, RemoteAccessView } from "@wollipog/protocol";
import { api, type ApiClient } from "./api.js";
import { ApiProvider } from "./api-context.js";
import { installDomTestCleanup } from "./dom-test-cleanup.js";
import type { ViewNavigation } from "./navigation.js";
import { REMOTE_ACCESS_FOCUS_THROTTLE_MS, RemoteAccessProvider, useRemoteAccess } from "./remote-access-context.js";
import { StoreProvider } from "./store.js";
import { UI_SOCKET_OPEN, type UiConnectionRuntime, type UiSocket } from "./ui-transport.js";
import { withScopedClockOverrides } from "./components/test-clock-overrides.js";

const domWindow = new Window({ url: "http://localhost/" });
installDomTestCleanup(domWindow);
for (const [name, value] of Object.entries({
  window: domWindow,
  document: domWindow.document,
  navigator: domWindow.navigator,
  localStorage: domWindow.localStorage,
  HTMLElement: domWindow.HTMLElement,
  Node: domWindow.Node,
  Event: domWindow.Event,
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

const readyView: RemoteAccessView = {
  canConfigure: true,
  phase: "ready",
  provider: "https",
  origin: "https://wollipog.example.test",
  message: "Ready.",
  canDisable: true,
  verifiedAt: 100,
};

test("RemoteAccessProvider memoizes its context value across parent renders and identical refetches", async (t) => {
  let now = 1_000_000;
  t.mock.method(Date, "now", () => now);
  let reads = 0;
  const client: ApiClient = {
    ...api,
    remoteAccess: async () => {
      reads += 1;
      return { ...readyView };
    },
  };
  let consumerRenders = 0;
  const seenValues: Array<ReturnType<typeof useRemoteAccess>> = [];
  const Consumer = memo(function Consumer() {
    const value = useRemoteAccess();
    consumerRenders += 1;
    seenValues.push(value);
    return <output>{value?.view?.origin ?? "loading"}</output>;
  });

  let bumpParent!: () => void;
  function Host() {
    const [tick, setTick] = useState(0);
    bumpParent = () => setTick((count) => count + 1);
    return (
      <RemoteAccessProvider>
        <span data-tick={tick} />
        <Consumer />
      </RemoteAccessProvider>
    );
  }

  const container = domWindow.document.createElement("div") as unknown as HTMLDivElement;
  domWindow.document.body.append(container as never);
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(
        <ApiProvider client={client}>
          <Host />
        </ApiProvider>,
      );
    });
    assert.equal(reads, 1);
    assert.equal(container.querySelector("output")?.textContent, readyView.origin);
    const rendersAfterLoad = consumerRenders;
    const settledValue = seenValues.at(-1);

    // Unrelated parent re-renders must reuse the exact memoized context object and skip consumer renders.
    await act(async () => { bumpParent(); });
    await act(async () => { bumpParent(); });
    assert.equal(consumerRenders, rendersAfterLoad, "memoized consumer does not re-render when parent re-renders");
    assert.equal(seenValues.at(-1), settledValue);

    // An identical refetch after the throttle window must not trigger a consumer re-render either.
    now += REMOTE_ACCESS_FOCUS_THROTTLE_MS;
    await act(async () => {
      domWindow.dispatchEvent(new domWindow.Event("focus"));
    });
    assert.equal(reads, 2);
    assert.equal(consumerRenders, rendersAfterLoad, "identical remote-access payload keeps the same context value");
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
  }
});

test("RemoteAccessProvider throttles focus refetches and prevents overlapping slow requests", async (t) => {
  let now = 5_000_000;
  t.mock.method(Date, "now", () => now);
  let reads = 0;
  let hold = false;
  let release: ((view: RemoteAccessView) => void) | undefined;
  let currentOrigin = readyView.origin!;
  const client: ApiClient = {
    ...api,
    remoteAccess: () => {
      reads += 1;
      const payload: RemoteAccessView = { ...readyView, origin: currentOrigin };
      if (!hold) return Promise.resolve(payload);
      return new Promise<RemoteAccessView>((resolve) => {
        release = resolve;
      });
    },
  };

  function Probe() {
    const remote = useRemoteAccess();
    return <output>{remote?.view?.origin ?? "loading"}</output>;
  }

  const container = domWindow.document.createElement("div") as unknown as HTMLDivElement;
  domWindow.document.body.append(container as never);
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(
        <ApiProvider client={client}>
          <RemoteAccessProvider>
            <Probe />
          </RemoteAccessProvider>
        </ApiProvider>,
      );
    });
    assert.equal(reads, 1);

    // Repeated focus events inside the throttle window trigger zero fetches.
    for (const delta of [0, 500, 5_000, REMOTE_ACCESS_FOCUS_THROTTLE_MS - 1]) {
      now = 5_000_000 + delta;
      await act(async () => { domWindow.dispatchEvent(new domWindow.Event("focus")); });
    }
    assert.equal(reads, 1, "repeated focus events within throttle window are ignored");

    // Once the throttle window elapses, focus triggers one refetch; overlapping focus while in flight is blocked.
    hold = true;
    now = 5_000_000 + REMOTE_ACCESS_FOCUS_THROTTLE_MS;
    await act(async () => { domWindow.dispatchEvent(new domWindow.Event("focus")); });
    assert.equal(reads, 2);

    now += REMOTE_ACCESS_FOCUS_THROTTLE_MS * 2;
    await act(async () => { domWindow.dispatchEvent(new domWindow.Event("focus")); });
    assert.equal(reads, 2, "in-flight focus refetch cannot overlap");

    currentOrigin = "https://updated.example.test";
    await act(async () => { release?.({ ...readyView, origin: currentOrigin }); });
    hold = false;
    assert.equal(container.querySelector("output")?.textContent, currentOrigin);

    // Throttle resets relative to the request that ran, so immediate focus after settlement is still gated.
    now = 5_000_000 + REMOTE_ACCESS_FOCUS_THROTTLE_MS + 1_000;
    await act(async () => { domWindow.dispatchEvent(new domWindow.Event("focus")); });
    assert.equal(reads, 2);

    now = 5_000_000 + REMOTE_ACCESS_FOCUS_THROTTLE_MS * 2;
    await act(async () => { domWindow.dispatchEvent(new domWindow.Event("focus")); });
    assert.equal(reads, 3, "focus after the next throttle window refetches cleanly");
  } finally {
    release?.(readyView);
    await act(async () => { root.unmount(); });
    container.remove();
  }
});

test("RemoteAccessProvider defers initial Inbox fetch until snapshot hydration and idle, and flushes on navigation", async () => {
  const idleCallbacks = new Map<number, () => void>();
  let nextIdleId = 1;
  let reads = 0;
  const client: ApiClient = {
    ...api,
    remoteAccess: async () => {
      reads += 1;
      return readyView;
    },
  };
  const socket = new FakeSocket();
  const connection: UiConnectionRuntime = {
    instanceId: "remote-access-defer",
    runtimeKey: "remote-access-defer:1",
    createSocket: () => socket,
    close() {},
  };
  let listener: ((view: { name: "inbox" } | { name: "session"; id: string }) => void) | null = null;
  let currentView: { name: "inbox" } | { name: "session"; id: string } = { name: "inbox" };
  const navigation: ViewNavigation = {
    current: () => currentView,
    push() {},
    listen: (cb) => {
      listener = cb as typeof listener;
      return () => { listener = null; };
    },
  };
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
              <RemoteAccessProvider><div /></RemoteAccessProvider>
            </StoreProvider>
          </ApiProvider>,
        );
      });
      // Bring WS online before snapshot completes (paginated snapshot in progress).
      await act(async () => {
        socket.push({ type: "snapshot", runners: [], boxes: [], sessions: [], sessionsComplete: false });
      });
      assert.equal(reads, 0, "does not fetch /api/remote-access while initial Inbox snapshot is hydrating");
      assert.equal(idleCallbacks.size, 0, "does not even schedule idle fetch before snapshotLoaded");

      // Focus during hydration does not bypass the initial Inbox hydration gate.
      await act(async () => { domWindow.dispatchEvent(new domWindow.Event("focus")); });
      assert.equal(reads, 0);

      // Snapshot finishes: still deferred to idle time rather than firing synchronously.
      await act(async () => {
        socket.push({ type: "session_snapshot_page", sessions: [], complete: true });
      });
      assert.equal(reads, 0, "defers /api/remote-access until browser idle after snapshotLoaded");
      assert.equal(idleCallbacks.size, 1);

      // Navigating to a session surface flushes immediately and cancels the pending idle callback.
      currentView = { name: "session", id: "s_1" };
      await act(async () => { listener?.(currentView); });
      assert.equal(idleCallbacks.size, 0, "pending idle callback is cancelled when flushing early");
      assert.equal(reads, 1, "opening a surface that uses dashboard origins fetches immediately");
    });
  } finally {
    await act(async () => { root.unmount(); });
    container.remove();
  }
});
