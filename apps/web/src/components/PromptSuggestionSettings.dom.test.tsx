import assert from "node:assert/strict";
import { test } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { Window } from "happy-dom";
import type { PromptSuggestionSettingsView } from "@wollipog/protocol";
import { api, ApiError, type ApiClient } from "../api.js";
import { ApiProvider } from "../api-context.js";
import { assertNoDomNode } from "../dom-test-assertions.js";
import { installDomTestCleanup } from "../dom-test-cleanup.js";
import { promptSuggestionAgents } from "../prompt-suggestion-agents.js";
import { PromptSuggestionSettings, PROMPT_SUGGESTIONS_UNSUPPORTED, promptSuggestionDescription } from "./PromptSuggestionSettings.js";

const dom = new Window({ url: "http://localhost/" });
installDomTestCleanup(dom);
for (const [name, value] of Object.entries({
  window: dom, document: dom.document, navigator: dom.navigator, localStorage: dom.localStorage,
  HTMLElement: dom.HTMLElement, HTMLButtonElement: dom.HTMLButtonElement,
  Event: dom.Event, MouseEvent: dom.MouseEvent, Node: dom.Node, React, IS_REACT_ACT_ENVIRONMENT: true,
  requestAnimationFrame: dom.requestAnimationFrame.bind(dom), cancelAnimationFrame: dom.cancelAnimationFrame.bind(dom),
  getComputedStyle: dom.getComputedStyle.bind(dom),
})) Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });

type Read = () => Promise<PromptSuggestionSettingsView>;
type Write = (input: PromptSuggestionSettingsView) => Promise<PromptSuggestionSettingsView>;
const echo: Write = async (input) => input;
const clientOf = (read: Read, write: Write) =>
  ({ ...api, promptSuggestionSettings: read, updatePromptSuggestionSettings: write }) as unknown as ApiClient;

async function render(read: Read, write: Write = echo, agents?: readonly string[]) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const draw = (client: ApiClient) => act(async () => root.render(
    <ApiProvider client={client}><PromptSuggestionSettings agents={agents} /></ApiProvider>));
  await draw(clientOf(read, write));
  return {
    container,
    toggle: () => container.querySelector<HTMLButtonElement>("[role=switch]")!,
    /** Another connection's client takes over the same row. */
    reconnect: (nextRead: Read) => draw(clientOf(nextRead, echo)),
    async unmount() { await act(async () => root.unmount()); container.remove(); },
  };
}

const press = (container: HTMLElement, label: string) => act(async () =>
  [...container.querySelectorAll("button")].find((button) => button.textContent === label)!.click());

test("the switch loads on, says what it does, and saves a change at once", async () => {
  const saves: PromptSuggestionSettingsView[] = [];
  const view = await render(async () => ({ enabled: true }), async (input) => { saves.push(input); return input; });
  const { container, toggle } = view;
  try {
    assert.equal(container.querySelector(".settings-group-title")?.textContent, "Composer");
    assert.equal(container.querySelector(".settings-group-scope")?.textContent, "Your Account");
    assert.equal(document.getElementById(toggle().getAttribute("aria-labelledby")!)?.textContent, "Suggested Follow-Ups");
    assert.equal(toggle().getAttribute("aria-checked"), "true");
    assert.equal(container.querySelector(".settings-group-foot")?.textContent,
      "Turning this on reaches a running Claude Code session the next time its process starts.");
    assert.deepEqual(saves, [], "opening Settings never saves");

    await act(async () => toggle().click());
    assert.deepEqual(saves, [{ enabled: false }]);
    assert.equal(toggle().getAttribute("aria-checked"), "false");
    assert.match(container.querySelector(".setting-row-saved")?.textContent ?? "", /Saved/);
    assert.equal(container.querySelector("[role=status]")?.textContent, "Suggested Follow-Ups saved");
    await act(async () => toggle().click());
    assert.deepEqual(saves.at(-1), { enabled: true });
  } finally { await view.unmount(); }
});

test("the description names the agents in the list, and none when it is empty", async () => {
  const sentence = "When an agent finishes, shows a message you might send next in the empty message box. " +
    "It is never sent for you. Uses a little extra model usage.";
  assert.equal(promptSuggestionDescription([]), sentence);
  assert.equal(promptSuggestionDescription(["Claude Code"]), `${sentence} Works with Claude Code.`);
  assert.equal(promptSuggestionDescription(["Claude Code", "Codex"]), `${sentence} Works with Claude Code and Codex.`);
  const order = ["Claude Code", "Codex", "Pi", "Antigravity"];
  assert.deepEqual(promptSuggestionAgents, order.filter((name) => promptSuggestionAgents.includes(name)));
  for (const name of ["Claude Code", "Codex", "Antigravity"]) assert.ok(promptSuggestionAgents.includes(name), name);
  const view = await render(async () => ({ enabled: false }), echo, ["Claude Code", "Codex", "Pi", "Antigravity"]);
  try {
    const described = document.getElementById(view.toggle().getAttribute("aria-describedby")!);
    assert.equal(described?.textContent, `${sentence} Works with Claude Code, Codex, Pi and Antigravity.`);
    assert.equal(view.toggle().getAttribute("aria-checked"), "false", "a stored off reads back off");
  } finally { await view.unmount(); }
});

test("a failed save keeps the confirmed value, and Try Again repeats the change", async () => {
  const saves: boolean[] = [];
  let fail = true;
  const view = await render(async () => ({ enabled: true }), async (input) => {
    if (fail) throw new ApiError("preference store is read-only", 500);
    saves.push(input.enabled);
    return input;
  });
  const { container, toggle } = view;
  try {
    await act(async () => toggle().click());
    assert.equal(toggle().getAttribute("aria-checked"), "true");
    assert.match(container.querySelector(".setting-row-failure")?.textContent ?? "", /^Suggested Follow-Ups wasn't saved\. ?Try Again$/);
    fail = false;
    await press(container, "Try Again");
    assert.deepEqual(saves, [false]);
    assert.equal(toggle().getAttribute("aria-checked"), "false");
    assertNoDomNode(container.querySelector(".setting-row-failure"));
  } finally { await view.unmount(); }
});

test("a failed read offers Retry and leaves the switch disabled until it succeeds", async () => {
  let cause: unknown = new ApiError("database is locked", 500);
  const view = await render(async () => { if (cause) throw cause; return { enabled: false }; });
  const { container, toggle } = view;
  try {
    assert.equal(toggle().disabled, true);
    assert.match(container.querySelector("[role=alert]")?.textContent ?? "", /^Couldn't load Suggested Follow-Ups\. Try again\./);
    cause = new TypeError("Failed to fetch");
    await press(container, "Retry");
    assert.match(container.querySelector("[role=alert]")?.textContent ?? "", /^Couldn't reach Wollipog\. Check the connection, then try again\./);
    cause = undefined;
    await press(container, "Retry");
    assertNoDomNode(container.querySelector("[role=alert]"));
    assert.equal(toggle().disabled, false);
    assert.equal(toggle().getAttribute("aria-checked"), "false");
  } finally { await view.unmount(); }
});

test("a server that predates the setting leaves the row disabled with the reason", async () => {
  const view = await render(async () => { throw new ApiError("not found", 404); });
  try {
    assert.equal(view.toggle().disabled, true);
    assert.equal(view.container.querySelector(".setting-row-reason")?.textContent, PROMPT_SUGGESTIONS_UNSUPPORTED);
    assertNoDomNode(view.container.querySelector("[role=alert]"));
  } finally { await view.unmount(); }
});

test("an answer from an earlier connection never replaces the current one's", async () => {
  let answer!: (value: PromptSuggestionSettingsView) => void;
  const view = await render(() => new Promise((resolve) => { answer = resolve; }));
  try {
    await view.reconnect(async () => ({ enabled: false }));
    assert.equal(view.toggle().getAttribute("aria-checked"), "false");
    await act(async () => answer({ enabled: true }));
    assert.equal(view.toggle().getAttribute("aria-checked"), "false");
  } finally { await view.unmount(); }
});
