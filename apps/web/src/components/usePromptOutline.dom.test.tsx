import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { Window } from "happy-dom";
import type { SessionEvent, SessionPromptOutline } from "@wollipog/protocol";
import { api, type ApiClient } from "../api.js";
import { ApiProvider } from "../api-context.js";
import { installDomTestCleanup } from "../dom-test-cleanup.js";
import type { PromptEntry } from "../prompt-outline.js";
import { usePromptOutline } from "./usePromptOutline.js";

const domWindow = new Window({ url: "http://localhost/" });
installDomTestCleanup(domWindow);
for (const [name, value] of Object.entries({
  window: domWindow, document: domWindow.document, navigator: domWindow.navigator, HTMLElement: domWindow.HTMLElement,
  Node: domWindow.Node, React, IS_REACT_ACT_ENVIRONMENT: true,
})) Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });

const typed = (seq: number, text = `prompt ${seq}`): SessionEvent =>
  ({ id: seq, sessionId: "a", seq, ts: seq, payload: { kind: "user_message", text } });
const outline = (seqs: number[], eventEpoch = 0): SessionPromptOutline => ({
  prompts: seqs.map((seq) => ({ seq, text: `prompt ${seq}` })), truncated: false, eventEpoch, cacheComplete: true,
});

function harness(read: (id: string, epoch: number) => Promise<SessionPromptOutline>) {
  const seen: (readonly PromptEntry[])[] = [];
  const reads: string[] = [];
  const client = { ...api, getSessionPromptOutline: (id: string, epoch: number) => {
    reads.push(`${id}:${epoch}`);
    return read(id, epoch);
  } } as ApiClient;
  type Props = Parameters<typeof usePromptOutline>[0];
  const Probe = (props: Props) => { seen.push(usePromptOutline(props)); return null; };
  const root = createRoot(document.body.appendChild(document.createElement("div")) as unknown as HTMLElement);
  const base: Props = { sessionId: "a", eventEpoch: 0, enabled: true, refreshKey: "1", events: [] };
  return {
    seen, reads,
    render: (props: Partial<Props> = {}) => act(async () => {
      root.render(<ApiProvider client={client}><Probe {...base} {...props} /></ApiProvider>);
    }),
    latest: () => seen.at(-1)!.map((prompt) => prompt.seq),
    unmount: () => act(async () => root.unmount()),
  };
}

test("the outline loads once enabled, then grows with live prompts and keeps its identity otherwise", async () => {
  const view = harness(async () => outline([1, 5]));
  await view.render({ enabled: false });
  assert.deepEqual(view.reads, []);
  await view.render();
  assert.deepEqual(view.latest(), [1, 5]);
  const before = view.seen.at(-1);
  const reply = { ...typed(6), payload: { kind: "agent_message", text: "streaming" } } as SessionEvent;
  await view.render({ events: [typed(5), reply] });
  assert.equal(view.seen.at(-1), before);
  await view.render({ events: [typed(5), reply, typed(7)] });
  assert.deepEqual(view.latest(), [1, 5, 7]);
  // An older window replaces the events; what was already listed stays.
  await view.render({ events: [typed(1)] });
  assert.deepEqual(view.latest(), [1, 5, 7]);
  assert.deepEqual(view.reads, ["a:0"]);
  await view.unmount();
});

test("another session or history never shows the previous prompts, and a refresh reads again", async () => {
  let release = () => {};
  const view = harness((id, epoch) => id === "b"
    ? new Promise((resolve) => { release = () => resolve(outline([3], epoch)); })
    : Promise.resolve(outline(epoch === 0 ? [1, 2] : [9], epoch)));
  await view.render();
  await view.render({ sessionId: "b" });
  assert.deepEqual(view.latest(), []);
  await act(async () => release());
  assert.deepEqual(view.latest(), [3]);
  await view.render({ eventEpoch: 1 });
  assert.deepEqual(view.latest(), [9]);
  await view.render({ eventEpoch: 1, refreshKey: "2" });
  assert.deepEqual(view.reads, ["a:0", "b:0", "a:1", "a:1"]);
  await view.unmount();
});

test("a control plane without the outline shows no prompts", async () => {
  const view = harness(async () => { throw new Error("not found"); });
  await view.render({ events: [typed(1), typed(2)] });
  assert.deepEqual(view.latest(), []);
  await view.unmount();
});
