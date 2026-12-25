import { fireDomEvent } from "./test-dom-events.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { Window } from "happy-dom";
import type { RunnerView, SessionView, UiSnapshotMessage } from "@wollipog/protocol";
import type { ViewNavigation } from "../navigation.js";
import { StoreProvider, useStoreSelector } from "../store.js";
import { UI_SOCKET_OPEN, type UiSocket } from "../ui-transport.js";
import { ModelEffortControl } from "./ComposerControls.js";
import { installDomTestCleanup } from "../dom-test-cleanup.js";

/** Model Settings of a Codex that is being checked again and whose model list was never read (#5369):
 * only what the session itself saved or resolved may show, never a fallback. */

const domWindow = new Window({ url: "http://localhost/", width: 1280, height: 800 });
const { cleanup } = installDomTestCleanup(domWindow);
for (const [name, value] of Object.entries({
  window: domWindow,
  document: domWindow.document,
  navigator: domWindow.navigator,
  localStorage: domWindow.localStorage,
  HTMLElement: domWindow.HTMLElement,
  HTMLButtonElement: domWindow.HTMLButtonElement,
  Node: domWindow.Node,
  Event: domWindow.Event,
  MouseEvent: domWindow.MouseEvent,
  KeyboardEvent: domWindow.KeyboardEvent,
  React,
  IS_REACT_ACT_ENVIRONMENT: true,
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
})) Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });

const runner: RunnerView = {
  runnerId: "runner-1", hostname: "studio", displayName: "Studio", os: "linux", version: "1", status: "online",
  agents: [{
    id: "codex", name: "Codex", command: "codex", args: [], env: {}, driver: "codex-app-server", available: true,
    codexAppServer: { status: "supported", appServerAvailable: true, revalidation: { verifiedAt: 1,
      failure: { code: "probe_timeout", message: "Wollipog couldn't check this Codex installation in time.", retryable: true } } },
    capabilities: { models: [], effortLevels: [], slashCommands: [], supportsImages: true, supportsApprovals: true,
      permissionModes: ["auto-review"] },
  }],
  workspaces: [], connectedAt: 1, lastSeen: 1,
};
const navigation: ViewNavigation = { current: () => ({ name: "board" }), push() {}, listen: () => () => {} };

function Harness() {
  const session = useStoreSelector((state) => state.sessions.get("s-1"));
  return session ? <ModelEffortControl session={session} apply={() => {}} /> : null;
}

let sequence = 0;
async function openModelSettings(models: Pick<SessionView, "model"> & Partial<SessionView>) {
  const container = domWindow.document.createElement("div") as unknown as HTMLDivElement;
  domWindow.document.body.append(container as never);
  const root = createRoot(container);
  cleanup(async () => { await act(async () => root.unmount()); container.remove(); });
  const socket: UiSocket = { readyState: UI_SOCKET_OPEN, onopen: null, onmessage: null, onclose: null, onerror: null, send() {}, close() {} };
  const instanceId = `checking-again-${sequence += 1}`;
  await act(async () => root.render(
    <StoreProvider navigation={navigation}
      connection={{ instanceId, runtimeKey: `${instanceId}:1`, createSocket: () => socket, close() {} }}><Harness /></StoreProvider>));
  const session = { id: "s-1", runnerId: "runner-1", agentId: "codex", driver: "codex-app-server", workspaceId: "w", title: "s-1",
    status: "idle", column: "running", archived: false, createdAt: 1, updatedAt: 1, ...models } as unknown as SessionView;
  await act(async () => socket.onmessage?.({ data: JSON.stringify({
    type: "snapshot", capabilities: { sessionSubscriptionsV2: false, boundedDelivery: false, paginatedSessionHistory: false },
    runners: [runner], boxes: [], sessions: [session],
  } as unknown as UiSnapshotMessage) }));
  await act(async () => { fireDomEvent.click(container.querySelector(".model-chip") as never); });
  const settings = domWindow.document.querySelector('[role="dialog"]') as unknown as HTMLElement;
  assert.match(settings.textContent!, /Model \(Checking Again\)/);
  return { settings, rows: [...settings.querySelectorAll('[role="radio"]')].map((row) =>
    [row.querySelector(".menu-text")?.textContent, row.getAttribute("aria-checked")]) };
}

test("without a model list, a session's saved model is the only row", async () => {
  assert.deepEqual((await openModelSettings({ model: "gpt-saved" })).rows, [["gpt-saved", "true"]]);
});

test("without a model list, a session that saved no model shows no row and no Default", async () => {
  const { settings, rows } = await openModelSettings({ model: null });
  assert.deepEqual(rows, []);
  assert.doesNotMatch(settings.textContent!, /Default/);
});
