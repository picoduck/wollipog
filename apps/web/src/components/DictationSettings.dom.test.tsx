import { fireDomEvent } from "./test-dom-events.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { Window } from "happy-dom";
import {
  DEFAULT_DICTATION_SETTINGS,
  type DictationKeySource,
  type DictationSettings as Settings,
  type DictationView,
} from "@wollipog/protocol";
import { ApiError, type ApiClient } from "../api.js";
import { ApiProvider } from "../api-context.js";
import { dictationProblem } from "../dictation-access.js";
import { TestMicrophone } from "../dictation-test-microphone.js";
import { assertNoDomNode } from "../dom-test-assertions.js";
import { installDomTestCleanup } from "../dom-test-cleanup.js";
import type { SettingsFocus } from "../navigation.js";
import { DictationSettings } from "./DictationSettings.js";
import { FeedbackProvider } from "./FeedbackProvider.js";

const dom = new Window({ url: "http://localhost/" });
installDomTestCleanup(dom);
for (const [name, value] of Object.entries({
  window: dom, document: dom.document, navigator: dom.navigator, localStorage: dom.localStorage,
  HTMLElement: dom.HTMLElement, HTMLButtonElement: dom.HTMLButtonElement, HTMLInputElement: dom.HTMLInputElement,
  Event: dom.Event, MouseEvent: dom.MouseEvent, Node: dom.Node, React, IS_REACT_ACT_ENVIRONMENT: true,
  requestAnimationFrame: dom.requestAnimationFrame.bind(dom), cancelAnimationFrame: dom.cancelAnimationFrame.bind(dom),
  getComputedStyle: dom.getComputedStyle.bind(dom),
})) Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });

const NO_KEY = { personal: false, organization: false, inUse: null } as const;
const OWN_KEY = { personal: true, organization: false, inUse: "personal" } as const;

/** The settings page over a server that keeps what it is told. */
async function mount(options: {
  keys?: DictationView["keys"];
  settings?: Partial<Settings>;
  admin?: boolean;
  focus?: SettingsFocus;
  client?: Partial<ApiClient>;
  gone?: string;
} = {}) {
  let view: DictationView = {
    settings: { ...DEFAULT_DICTATION_SETTINGS, ...options.settings },
    keys: options.keys ?? OWN_KEY,
    canManageOrganizationKey: options.admin ?? true,
  };
  const calls: unknown[][] = [];
  const setKey = (owner: DictationKeySource, saved: boolean) => {
    const keys = { ...view.keys, [owner]: saved };
    view = { ...view, keys: { ...keys, inUse: keys.personal ? "personal" : keys.organization ? "organization" : null } };
    return view;
  };
  const client = {
    dictation: async () => view,
    updateDictation: async (change: Partial<Settings>) => {
      calls.push(["settings", change]);
      view = { ...view, settings: { ...view.settings, ...change } };
      return view;
    },
    dictationModels: async () => {
      calls.push(["models"]);
      const listed = [{ id: options.gone ?? "none/none", name: "Gone", available: false }];
      return { transcription: listed, cleanup: listed };
    },
    saveDictationKey: async (owner: DictationKeySource, key: string) => { calls.push(["save", owner, key]); return setKey(owner, true); },
    deleteDictationKey: async (owner: DictationKeySource) => { calls.push(["delete", owner]); return setKey(owner, false); },
    ...options.client,
  } as unknown as ApiClient;
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(
    <ApiProvider client={client}><FeedbackProvider><DictationSettings focus={options.focus} /></FeedbackProvider></ApiProvider>,
  ));
  const all = <T extends HTMLElement>(selector: string) => [...document.body.querySelectorAll<T>(selector)];
  const button = (name: string, within: ParentNode = document.body) => {
    const found = [...within.querySelectorAll<HTMLButtonElement>("button")]
      .filter((candidate) => (candidate.getAttribute("aria-label") ?? candidate.textContent) === name).at(-1);
    assert.ok(found, `${name} is on screen`);
    return found;
  };
  const row = (title: string) => {
    const found = all(".setting-row").find((candidate) => candidate.querySelector(".setting-row-title")?.textContent === title);
    assert.ok(found, `the ${title} row`);
    return found;
  };
  const click = (target: HTMLElement) => act(async () => { target.click(); await new Promise((resolve) => setTimeout(resolve, 0)); });
  return {
    client, calls, container, all, button, row, click,
    text: () => document.body.textContent ?? "",
    picker: (title: string) => {
      const found = all<HTMLButtonElement>("button").find((candidate) => candidate.getAttribute("aria-label")?.startsWith(`${title}:`));
      assert.ok(found, `the ${title} picker`);
      return found;
    },
    async choose(title: string, label: string) {
      await click(this.picker(title));
      const option = all("[role=option]").find((candidate) => candidate.textContent?.startsWith(label));
      assert.ok(option, `${title} offers ${label}`);
      await click(option);
    },
    async type(selector: string, value: string) {
      const field = all<HTMLInputElement>(selector).at(-1);
      assert.ok(field, selector);
      await act(async () => {
        field.value = value;
        fireDomEvent.change(field, { target: { value } } as never);
      });
      return field;
    },
    async unmount() {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

type Mounted = Awaited<ReturnType<typeof mount>>;
const settingsTest = (name: string, options: Parameters<typeof mount>[0], body: (page: Mounted) => Promise<void>) =>
  test(name, async () => {
    const page = await mount(options);
    try { await body(page); } finally { await page.unmount(); }
  });

settingsTest("without a key the page asks for one, and does not ask OpenRouter about models", { keys: NO_KEY }, async (page) => {
  assert.ok(page.row("OpenRouter API Key").textContent?.includes("Voice dictation needs a key from OpenRouter."));
  assert.equal(page.button("Run Test").disabled, true);
  assert.deepEqual(page.calls, []);
});

settingsTest("a new key is for Only Me unless the person shares it, and a red mic learns of it", { keys: NO_KEY }, async (page) => {
  const microphone = new TestMicrophone().install(dom.navigator);
  try {
    assert.equal(dictationProblem(page.client), "no-key");
    await page.click(page.button("Add Key…"));
    const [me, everyone] = page.all<HTMLInputElement>("input[type=radio]");
    assert.deepEqual([me?.checked, everyone?.checked], [true, false]);
    await page.click(page.button("Save Key"));
    assert.ok(page.text().includes("Enter an OpenRouter API key."));
    const field = await page.type("input[type=password]", " sk-or-secret ");
    await page.click(page.button("Save Key"));
    assert.deepEqual(page.calls.filter(([kind]) => kind === "save"), [["save", "personal", "sk-or-secret"]]);
    assert.equal(field.value, "", "the key does not stay in the page");
    assertNoDomNode(document.body.querySelector("[role=dialog]"));
    assert.ok(page.row("OpenRouter API Key").textContent?.includes("Using your key."));
    assert.equal(dictationProblem(page.client), null);
  } finally {
    microphone.remove();
  }
});

settingsTest("an owner or admin can share a key with the organization", { keys: NO_KEY }, async (page) => {
  await page.click(page.button("Add Key…"));
  await page.click(page.all<HTMLInputElement>("input[type=radio]")[1]!);
  await page.type("input[type=password]", "sk-or-shared");
  await page.click(page.button("Save Key"));
  assert.deepEqual(page.calls.filter(([kind]) => kind === "save"), [["save", "organization", "sk-or-shared"]]);
  assert.ok(page.row("OpenRouter API Key").textContent?.includes("Using the organization's key."));
});

settingsTest("a member is not offered the organization's key, only told of it",
  { admin: false, keys: { personal: false, organization: true, inUse: "organization" } }, async (page) => {
    await page.click(page.button("Manage…"));
    assert.equal(page.all("input[type=radio]").length, 0);
    assert.ok(page.text().includes("Organization's Key"));
    assert.equal(page.all("button").some((candidate) => candidate.getAttribute("aria-label")?.startsWith("Delete")), false);
  });

settingsTest("deleting your key goes back to the organization's",
  { keys: { personal: true, organization: true, inUse: "personal" } }, async (page) => {
    await page.click(page.button("Manage…"));
    assert.equal(page.button("Replace Key").type, "submit", "a key is already saved for Only Me");
    await page.click(page.button("Delete Your Key…"));
    await page.click(page.button("Delete API Key"));
    assert.deepEqual(page.calls.filter(([kind]) => kind === "delete"), [["delete", "personal"]]);
    assert.ok(page.text().includes("Your key was deleted."));
    assert.ok(page.row("OpenRouter API Key").textContent?.includes("Using the organization's key."));
  });

settingsTest("choosing a recommended model saves it; one OpenRouter dropped cannot be chosen", { gone: "deepgram/nova-3" }, async (page) => {
  assert.equal(page.picker("Transcription Model").getAttribute("aria-label"), "Transcription Model: ElevenLabs Scribe v3");
  await page.click(page.picker("Transcription Model"));
  const dropped = page.all("[role=option]").find((option) => option.textContent?.startsWith("Deepgram Nova 3"));
  assert.equal(dropped?.getAttribute("aria-disabled"), "true");
  assert.ok(dropped?.textContent?.includes("OpenRouter no longer offers this model."));
  await page.click(page.picker("Transcription Model"));
  await page.choose("Transcription Model", "OpenAI GPT Transcribe");
  assert.deepEqual(page.calls.at(-1), ["settings", { transcriptionModel: "openai/gpt-transcribe" }]);
  assert.equal(page.picker("Transcription Model").getAttribute("aria-label"), "Transcription Model: OpenAI GPT Transcribe");
});

settingsTest("Other Model takes an id, checks its form, and shows the server's refusal at the field", {
  client: {
    updateDictation: async ({ cleanup }: Partial<Settings>) => {
      if (cleanup?.kind === "openrouter" && cleanup.model === "someone/unknown") {
        throw new ApiError("OpenRouter has no text model named someone/unknown.", 400, "dictation_invalid_request");
      }
      return { settings: { ...DEFAULT_DICTATION_SETTINGS, cleanup: cleanup! }, keys: OWN_KEY, canManageOrganizationKey: true };
    },
  },
}, async (page) => {
  await page.choose("Cleanup Model", "Other Model…");
  await page.type("[role=dialog] input", "not a model");
  await page.click(page.button("Save"));
  assert.ok(page.text().includes("Enter a model ID such as"));
  await page.type("[role=dialog] input", "someone/unknown");
  await page.click(page.button("Save"));
  assert.equal(document.body.querySelector(".field-error")?.textContent, "OpenRouter has no text model named someone/unknown.");
  await page.type("[role=dialog] input", "someone/known:free");
  await page.click(page.button("Save"));
  assertNoDomNode(document.body.querySelector("[role=dialog]"));
  assert.equal(page.picker("Cleanup Model").getAttribute("aria-label"), "Cleanup Model: someone/known:free");
});

settingsTest("cleanup can be off, and language detected or chosen", { settings: { language: "sk" } }, async (page) => {
  assert.equal(page.picker("Language").getAttribute("aria-label"), "Language: SK", "a language not listed still shows");
  await page.choose("Cleanup Model", "Off");
  assert.equal(page.picker("Cleanup Model").getAttribute("aria-label"), "Cleanup Model: Off");
  await page.choose("Language", "German");
  await page.choose("Language", "Detect Automatically");
  // Only what changed is sent, so a page opened long ago cannot undo what another one saved.
  assert.deepEqual(page.calls.filter(([kind]) => kind === "settings").map(([, change]) => change),
    [{ cleanup: { kind: "off" } }, { language: "de" }, { language: null }]);
});

settingsTest("the vocabulary is one term per line, within its limits", {}, async (page) => {
  assert.ok(page.row("Vocabulary").textContent?.includes("8 terms"));
  await page.click(page.button("Edit…"));
  await page.type("textarea", Array.from({ length: 101 }, (_, index) => `term ${index}`).join("\n"));
  await page.click(page.button("Save"));
  assert.ok(page.text().includes("Use 100 terms or fewer. There are 101."));
  await page.type("textarea", " Wollipog \n\nCodex\nCodex");
  await page.click(page.button("Save"));
  assert.deepEqual((page.calls.at(-1)?.[1] as Settings).vocabulary, ["Wollipog", "Codex"]);
});

settingsTest("choosing or saving what is already saved sends nothing", {}, async (page) => {
  await page.click(page.button("Edit…"));
  await page.click(page.button("Save"));
  assertNoDomNode(document.body.querySelector("textarea"), "the dialog closes");
  await page.choose("Language", "Detect Automatically");
  assert.deepEqual(page.calls.filter(([kind]) => kind === "settings"), []);
});

settingsTest("a change that is not saved keeps the choice and offers Retry", {
  client: { updateDictation: async () => { throw new ApiError("database is locked", 500); } },
}, async (page) => {
  await page.choose("Language", "German");
  assert.ok(document.body.querySelector("[role=alert]")?.textContent?.includes("Voice Dictation wasn't saved."));
  assert.equal(page.picker("Language").getAttribute("aria-label"), "Language: Detect Automatically");
});

test("Retry sends the failed change alone, and another change that is saved ends the notice", async () => {
  let failures = 1;
  const sent: Partial<Settings>[] = [];
  let settings = DEFAULT_DICTATION_SETTINGS;
  const page = await mount({ client: { updateDictation: async (change: Partial<Settings>) => {
    sent.push(change);
    if (failures-- > 0) throw new ApiError("database is locked", 500);
    settings = { ...settings, ...change };
    return { settings, keys: OWN_KEY, canManageOrganizationKey: true };
  } } });
  try {
    await page.choose("Language", "German");
    await page.click(page.button("Retry"));
    assert.equal(page.picker("Language").getAttribute("aria-label"), "Language: German");
    failures = 1;
    await page.choose("Language", "French");
    await page.click(page.button("Edit…"));
    await page.type("textarea", "Tailscale");
    await page.click(page.button("Save"));
    assertNoDomNode(document.body.querySelector("[role=alert]"));
    assert.deepEqual(sent, [{ language: "de" }, { language: "de" }, { language: "fr" }, { vocabulary: ["Tailscale"] }]);
  } finally {
    await page.unmount();
  }
});

test("Test Dictation sends the bundled recording through both models and shows the text or the reason", async () => {
  const priorFetch = globalThis.fetch;
  const fetched: string[] = [];
  globalThis.fetch = (async (url: string) => { fetched.push(url); return new Response(new Uint8Array(100)); }) as unknown as typeof fetch;
  let rejected = false;
  const page = await mount({ client: {
    dictationTranscribe: async (wav: Uint8Array) => {
      if (rejected) throw new ApiError("Your OpenRouter key was rejected.", 502, "dictation_key_rejected", { retryable: false });
      return { text: `ask not ${wav.byteLength}` };
    },
    dictationCleanUp: async (text: string) => ({ text: `${text}.`, cleaned: true }),
  } as Partial<ApiClient> });
  try {
    await page.click(page.button("Run Test"));
    assert.deepEqual(fetched, ["/dictation-test.wav"]);
    assert.match(page.row("Test Dictation").textContent ?? "", /Heard "ask not 100\." in \d+\.\d seconds\./u);
    rejected = true;
    await page.click(page.button("Run Test"));
    assert.ok(page.row("Test Dictation").textContent?.includes("The test failed. Your OpenRouter key was rejected."));
  } finally {
    globalThis.fetch = priorFetch;
    await page.unmount();
  }
});

settingsTest("Open Settings from the red mic lands on the key", { keys: NO_KEY, focus: { target: "voice-dictation" } }, async (page) => {
  assert.ok(document.activeElement === page.button("Add Key…"));
});

settingsTest("a server without dictation says to update it", {
  client: { dictation: async () => { throw new ApiError("Not Found", 404); } },
}, async (page) => {
  assert.ok(page.text().includes("Update Wollipog to use voice dictation."));
  assert.equal(page.all("button").length, 0);
});
