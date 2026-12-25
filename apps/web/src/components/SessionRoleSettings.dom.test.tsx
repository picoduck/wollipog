import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { Window } from "happy-dom";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { DEFAULT_ORCHESTRATOR_DEFAULTS, type OrchestratorDefaults, type OrchestratorSettingsCapabilities, type SessionView } from "@wollipog/protocol";
import { api, type ApiClient } from "../api.js";
import { ApiProvider } from "../api-context.js";
import { assertNoDomNode } from "../dom-test-assertions.js";
import { installDomTestCleanup } from "../dom-test-cleanup.js";
import { StoreProvider } from "../store.js";
import { DELEGATED_UI_EVIDENCE_RETENTION_DISCLOSURE } from "../ui-evidence-disclosure.js";
import { UI_SOCKET_OPEN, type UiConnectionRuntime } from "../ui-transport.js";
import { FeedbackProvider } from "./FeedbackProvider.js";
import { SessionRoleDialog } from "./SessionRoleDialog.js";
import { SessionRoleSettings } from "./SessionRoleSettings.js";

const domWindow = new Window({ url: "http://localhost/", width: 1440, height: 900 });
installDomTestCleanup(domWindow);
const globals: Record<string, unknown> = {
  window: domWindow, document: domWindow.document, navigator: domWindow.navigator, localStorage: domWindow.localStorage,
  HTMLElement: domWindow.HTMLElement, HTMLButtonElement: domWindow.HTMLButtonElement, HTMLInputElement: domWindow.HTMLInputElement,
  Element: domWindow.Element, Node: domWindow.Node, Event: domWindow.Event, MouseEvent: domWindow.MouseEvent,
  KeyboardEvent: domWindow.KeyboardEvent, ResizeObserver: domWindow.ResizeObserver,
  requestAnimationFrame: domWindow.requestAnimationFrame.bind(domWindow), cancelAnimationFrame: domWindow.cancelAnimationFrame.bind(domWindow),
  // The app's components use the classic JSX runtime, which reads a global React.
  React, IS_REACT_ACT_ENVIRONMENT: true,
};
const previous = new Map<string, unknown>();
before(() => {
  for (const [name, value] of Object.entries(globals)) {
    previous.set(name, (globalThis as Record<string, unknown>)[name]);
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }
});
after(() => {
  for (const [name, value] of previous) Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  domWindow.close();
});

test("Change Session Role's Orchestrator settings state the video rule once, in the disclosure (#1321)", () => {
  const window = new Window();
  window.document.body.innerHTML = renderToStaticMarkup(
    <SessionRoleSettings value={structuredClone(DEFAULT_ORCHESTRATOR_DEFAULTS)} disabled={false} onChange={() => undefined} />,
  );
  const paragraphs = [...window.document.querySelectorAll("p")].map((node) => node.textContent ?? "");
  assert.ok(paragraphs.includes(DELEGATED_UI_EVIDENCE_RETENTION_DISCLOSURE), "the account-level disclosure is shown");
  assert.match(DELEGATED_UI_EVIDENCE_RETENTION_DISCLOSURE,
    /unless a Full Control campaign's certified media-only reviewer is available\.$/);
  assert.ok(paragraphs.includes("Secrets, authentication, persistent permission grants, governance, budgets, and tool guardrails remain " +
    "human-owned. Unsupported UI evidence routes to a human."));
  // No second sentence sends all video to a person beside the disclosure's certified exception.
  assert.equal(paragraphs.filter((text) => /\bvideo\b/i.test(text)).length, 1, "only the disclosure speaks about video");
  assert.equal(window.document.body.textContent?.includes("Video and unsupported UI evidence routes to a human"), false);
});

const RETIRED = { agentId: "retired-codex", driver: "codex" as const, context: { kind: "native" as const } };
const CAPABILITIES: OrchestratorSettingsCapabilities = {
  harnesses: [
    { agentId: "pi", driver: "pi", context: { kind: "native" }, name: "Pi", models: [{ id: "sol", displayName: "Sol", efforts: ["high"] }],
      effortLevels: ["high"], supportedPairs: [{ modelId: "sol", effortLevels: ["high"] }], installations: 1 },
    { ...RETIRED, name: "Codex Non-Interactive", models: [], effortLevels: [], supportedPairs: [], installations: 0 },
  ],
  models: [{ id: "sol", displayName: "Sol", efforts: ["high"] }], effortLevels: ["high"],
  installations: 1, compatibleInstallations: 0, status: "unavailable",
};
const connection: UiConnectionRuntime = {
  instanceId: "session-role", runtimeKey: "session-role",
  createSocket: () => ({ readyState: UI_SOCKET_OPEN, onopen: null, onmessage: null, onclose: null, onerror: null, send() {}, close() {} }), close() {},
};

const COMBINATION = "No connected machine supports this Child Harness, Child Model and Child Effort together. Choose Automatic or another combination.";

/** Change Session Role open on a Standard session whose proposed Orchestrator settings hold `behavior`.
 * With a `policyError` the server refuses the settings but leaves them open to repair. */
async function openRoleDialog(behavior: Partial<OrchestratorDefaults["behavior"]>, policyError?: string) {
  const defaults = structuredClone(DEFAULT_ORCHESTRATOR_DEFAULTS);
  const policy = { version: 1, ...defaults, behavior: { ...defaults.behavior, ...behavior }, sources: {} };
  const client = {
    ...api,
    sessionRolePreview: async () => ({ currentRole: "normal", targetRole: "orchestrator", available: !policyError,
      ...(policyError ? { reason: policyError, policyError } : {}),
      orchestratorPolicy: policy, orchestratorCapabilities: CAPABILITIES }),
  } as unknown as ApiClient;
  const session = { id: "session", title: "Session", role: "normal", status: "idle" } as unknown as SessionView;
  const container = domWindow.document.createElement("div") as unknown as HTMLDivElement;
  domWindow.document.body.append(container as never);
  const root = createRoot(container);
  await act(async () => root.render(<ApiProvider client={client}><FeedbackProvider><StoreProvider connection={connection}>
    <SessionRoleDialog session={session} supported onClose={() => undefined} />
  </StoreProvider></FeedbackProvider></ApiProvider>));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  const body = domWindow.document.body as unknown as HTMLElement;
  return {
    body,
    problem: () => body.querySelector('.notice[role="alert"]'),
    changeDisabled: () => [...body.querySelectorAll<HTMLButtonElement>("button")]
      .find((node) => node.textContent?.trim() === "Change to Orchestrator")?.disabled,
    async choices(select: string) {
      const trigger = body.querySelector<HTMLButtonElement>(`[aria-label^="${select}:"]`);
      assert.ok(trigger, `${select} is rendered`);
      await act(async () => trigger.click());
      const choices = [...body.querySelectorAll<HTMLElement>('[role="option"], [data-model-choice]')]
        .map((node) => ({ text: node.textContent ?? "", disabled: node.getAttribute("aria-disabled") === "true" }));
      await act(async () => trigger.click());
      return choices;
    },
    async unmount() { await act(async () => root.unmount()); container.remove(); },
  };
}

test("Change Session Role explains unavailable child choices by machines, not installations (#3267)", async () => {
  const forbidden = /installation|runner|advertis/i;
  const view = await openRoleDialog({ childHarness: RETIRED, childModel: "retired-model", childEffort: "max" }, COMBINATION);
  try {
    assert.equal(view.problem()?.textContent?.trim(), COMBINATION);
    assert.equal(view.changeDisabled(), true);
    for (const [select, message] of [
      ["Child Harness", "No connected machine offers this Child Harness."],
      ["Child Model", "This saved model is unavailable."],
      ["Child Effort", "This saved effort is unavailable."],
    ] as const) {
      const choices = await view.choices(select);
      const unavailable = choices.filter((choice) => choice.disabled);
      assert.equal(unavailable.length, 1, `${select} lists the one choice no machine offers`);
      assert.ok(unavailable[0]!.text.endsWith(message), `${select}: ${unavailable[0]!.text}`);
      for (const choice of choices) assert.doesNotMatch(choice.text, forbidden, select);
    }
    assert.doesNotMatch(view.body.textContent ?? "", forbidden, "the whole dialog");
  } finally {
    await view.unmount();
  }
  const automatic = await openRoleDialog({ childHarness: null, childModel: null, childEffort: null });
  try {
    assertNoDomNode(automatic.problem(), "Automatic is never the problem");
    assert.equal(automatic.changeDisabled(), false);
  } finally {
    await automatic.unmount();
  }
});
