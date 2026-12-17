import assert from "node:assert/strict";
import { test } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { Window } from "happy-dom";
import { api, ApiError } from "../api.js";
import { assertNoDomNode } from "../dom-test-assertions.js";
import { installDomTestCleanup } from "../dom-test-cleanup.js";
import { AgentQuestionSettings, AGENT_QUESTIONS_NOTICE, AGENT_QUESTIONS_UNSUPPORTED } from "./AgentQuestionSettings.js";

const dom = new Window({ url: "http://localhost/" });
installDomTestCleanup(dom);
for (const [name, value] of Object.entries({
  window: dom, document: dom.document, navigator: dom.navigator, localStorage: dom.localStorage,
  HTMLElement: dom.HTMLElement, HTMLButtonElement: dom.HTMLButtonElement,
  Event: dom.Event, MouseEvent: dom.MouseEvent, Node: dom.Node, React, IS_REACT_ACT_ENVIRONMENT: true,
  requestAnimationFrame: dom.requestAnimationFrame.bind(dom), cancelAnimationFrame: dom.cancelAnimationFrame.bind(dom),
  getComputedStyle: dom.getComputedStyle.bind(dom),
})) Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });

const trigger = (container: HTMLElement) =>
  [...container.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.getAttribute("aria-label")?.startsWith("Agent Questions:"))!;
const description = (container: HTMLElement) => container.querySelector(".setting-row-desc:not([aria-hidden])")?.textContent;
async function choose(container: HTMLElement, label: string) {
  await act(async () => trigger(container).click());
  const option = [...document.querySelectorAll<HTMLElement>("[role=option]")].find((el) => el.textContent?.startsWith(label));
  assert.ok(option, `the list offers ${label}`);
  await act(async () => option.click());
}

async function render(read: () => Promise<{ preference: "structured" | "text" | "none" }>,
  write: (input: { preference: "structured" | "text" | "none" }) => Promise<{ preference: "structured" | "text" | "none" }>) {
  const get = api.agentQuestionSettings;
  const put = api.updateAgentQuestionSettings;
  api.agentQuestionSettings = read;
  api.updateAgentQuestionSettings = write;
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(<AgentQuestionSettings />));
  return {
    container,
    async unmount() {
      await act(async () => root.unmount()); container.remove();
      api.agentQuestionSettings = get; api.updateAgentQuestionSettings = put;
    },
  };
}

test("Agent Questions shows Structured Questions by default and says what each choice adds (#5197)", async () => {
  const saves: string[] = [];
  const view = await render(async () => ({ preference: "structured" }), async (input) => { saves.push(input.preference); return input; });
  const { container } = view;
  try {
    assert.equal(saves.length, 0, "opening Settings never saves");
    assert.equal(container.querySelector(".settings-group-title")?.textContent, "Questions");
    assert.equal(container.querySelector(".settings-group-scope")?.textContent, "Your Account");
    assert.equal(trigger(container).getAttribute("aria-label"), "Agent Questions: Structured Questions");
    assert.match(description(container) ?? "", /^Adds instructions when a session starts telling agents to ask with their question tool/);

    // The menu offers exactly the three choices as labels; their sentences are the row's description.
    await act(async () => trigger(container).click());
    const options = [...document.querySelectorAll<HTMLElement>("[role=option]")].map((el) => el.textContent ?? "");
    assert.deepEqual(options, ["Structured Questions", "Text Questions", "No Guidance"]);
    assertNoDomNode(document.querySelector("[role=option] .menu-desc"), "no option carries a description line");
    await act(async () => trigger(container).click());

    // Before any change, the foot says what the first two choices add, warns about Text Questions and
    // says when a change applies, without opening a disclosure.
    const notice = container.querySelector<HTMLElement>(".settings-group-foot > p")!;
    assert.equal(notice.textContent, AGENT_QUESTIONS_NOTICE);
    assert.match(notice.textContent ?? "", /^Structured Questions and Text Questions add instructions to what Wollipog sends agents when a session starts or resumes\. /);
    assert.match(notice.textContent ?? "", /With Text Questions, nothing alerts you when an agent is waiting for your answer\. /);
    assert.match(notice.textContent ?? "", /Changes apply at the next session launch or resume\.$/);
    assert.ok(!notice.closest("details"), "the notice is never inside the closed disclosure");

    const about = container.querySelector<HTMLDetailsElement>(".settings-group-foot > details.disclosure")!;
    assert.equal(about.querySelector("summary")?.textContent, "About Agent Questions");
    assert.equal(about.open, false);
    const text = about.textContent ?? "";
    assert.match(text, /Live sessions keep their current instructions until they launch or resume\./);
    assert.match(text, /With Text Questions, a question creates no question card or notification, so nothing tells you that a response is needed/);
    assert.match(text, /No Guidance adds nothing; agents follow only their own instruction files\./);
    assert.match(text, /Review sessions, Orchestrators and campaign sessions keep their own question rules/);

    for (const [label, value, sentence] of [
      ["Text Questions", "text", /^Adds instructions when a session starts telling agents to ask in chat\. Nothing alerts you that an answer is needed\.$/],
      ["No Guidance", "none", /^Adds nothing\. Agents follow only their own instruction files\.$/],
      ["Structured Questions", "structured", /^Adds instructions when a session starts telling agents to ask with their question tool/],
    ] as const) {
      await choose(container, label);
      assert.equal(saves.at(-1), value);
      assert.equal(trigger(container).getAttribute("aria-label"), `Agent Questions: ${label}`);
      assert.match(description(container) ?? "", sentence, "the description follows the saved value");
      assert.equal(container.querySelector("[role=status]")?.textContent, "Agent Questions saved");
    }
    assertNoDomNode(container.querySelector("[role=alert]"), "nothing failed");
  } finally { await view.unmount(); }
});

test("a saved Text Questions reads back with its warning", async () => {
  const view = await render(async () => ({ preference: "text" }), async (input) => input);
  try {
    assert.equal(trigger(view.container).getAttribute("aria-label"), "Agent Questions: Text Questions");
    assert.match(description(view.container) ?? "", /Nothing alerts you that an answer is needed/);
  } finally { await view.unmount(); }
});

test("a failed save keeps the confirmed choice and Retry repeats the change", async () => {
  const saves: string[] = [];
  let fail = true;
  const view = await render(async () => ({ preference: "structured" }), async (input) => {
    if (fail) throw new ApiError("preference store is read-only", 500);
    saves.push(input.preference); return input;
  });
  const { container } = view;
  try {
    await choose(container, "Text Questions");
    assert.equal(trigger(container).getAttribute("aria-label"), "Agent Questions: Structured Questions");
    const notice = container.querySelector<HTMLElement>("[role=alert]")!;
    assert.ok(notice.textContent?.startsWith("Agent Questions wasn't saved. Try again."), notice.textContent ?? "");
    fail = false;
    await act(async () => [...notice.querySelectorAll("button")].find((button) => button.textContent === "Retry")!.click());
    assert.deepEqual(saves, ["text"]);
    assert.equal(trigger(container).getAttribute("aria-label"), "Agent Questions: Text Questions");
    assertNoDomNode(container.querySelector("[role=alert]"));
  } finally { await view.unmount(); }
});

test("a server that predates the preference leaves the row disabled with the reason", async () => {
  const view = await render(async () => { throw new ApiError("not found", 404); }, async (input) => input);
  try {
    assert.equal(trigger(view.container).getAttribute("aria-disabled"), "true");
    assert.match(view.container.textContent ?? "", new RegExp(AGENT_QUESTIONS_UNSUPPORTED.replace(".", "\\.")));
    assertNoDomNode(view.container.querySelector("[role=alert]"));
  } finally { await view.unmount(); }
});
