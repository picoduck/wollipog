import assert from "node:assert/strict";
import test, { mock } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { Window } from "happy-dom";
import { ApiError, type ApiClient } from "../api.js";
import { ApiProvider } from "../api-context.js";
import { forgetMicrophoneProblem } from "../dictation-access.js";
import { dictationStore } from "../dictation-store.js";
import { TEST_DICTATION_VIEW, TestMicrophone } from "../dictation-test-microphone.js";
import { assertNoDomNode } from "../dom-test-assertions.js";
import { installDomTestCleanup } from "../dom-test-cleanup.js";
import { DictationMic } from "./DictationMic.js";
import { DictationNotices } from "./DictationNotices.js";
import { DictationStrip } from "./DictationStrip.js";
import { FeedbackProvider } from "./FeedbackProvider.js";
import { HOLD_THRESHOLD_MS, useDictationTargets, useVoiceDictation, type VoiceDictation } from "./useVoiceDictation.js";

/** Tap-or-hold dictation (#2193), its mic, strip and notices, over a fake microphone and server. */

const domWindow = new Window({ url: "http://localhost/" });
installDomTestCleanup(domWindow);
for (const [name, value] of Object.entries({
  window: domWindow,
  document: domWindow.document,
  navigator: domWindow.navigator,
  HTMLElement: domWindow.HTMLElement,
  Node: domWindow.Node,
  React,
  IS_REACT_ACT_ENVIRONMENT: true,
})) Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });

const TAIL_MS = 150;
const settle = async () => { for (let turn = 0; turn < 60; turn++) await Promise.resolve(); };
let drafts = 0;

interface Rendered {
  mic: TestMicrophone;
  texts: string[];
  stored: string[];
  dictation: () => VoiceDictation;
  act: (run: (dictation: VoiceDictation) => void) => Promise<void>;
  advance: (ms: number) => Promise<void>;
  button: (name: string) => HTMLButtonElement;
  showDraft: (draft: string) => Promise<void>;
  leave: () => Promise<void>;
  host: HTMLDivElement;
}

/** Runs `body` with the hook, mic, strip and notices on screen, and time standing still. */
function withDictation(body: (rendered: Rendered) => Promise<void>, prepare: (mic: TestMicrophone) => void = () => undefined) {
  return async () => {
    mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
    const mic = new TestMicrophone().install(domWindow.navigator);
    prepare(mic);
    const texts: string[] = [];
    const stored: string[] = [];
    let current: VoiceDictation | null = null;
    function Probe({ draft }: { draft: string }) {
      const dictation = useVoiceDictation(draft, async (text) => { stored.push(text); return true; });
      current = dictation;
      useDictationTargets([draft], (_draft, text) => { texts.push(text); return "inserted"; });
      return <>
        <DictationMic dictation={dictation} disabled={false} />
        {dictation.busy && <DictationStrip dictation={dictation} onDiscard={dictation.discard} />}
      </>;
    }
    const host = domWindow.document.createElement("div") as unknown as HTMLDivElement;
    domWindow.document.body.append(host as never);
    const root = createRoot(host);
    const show = (draft: string | null) => act(async () => {
      root.render(<ApiProvider client={mic.client as unknown as ApiClient}>
        <FeedbackProvider><DictationNotices />{draft !== null && <Probe draft={draft} />}</FeedbackProvider>
      </ApiProvider>);
      await settle();
    });
    const dictation = () => { assert.ok(current); return current; };
    const first = `draft-${++drafts}`;
    await show(first);
    try {
      await body({
        mic, texts, stored, dictation, host, showDraft: show, leave: () => show(null),
        act: async (run) => { await act(async () => { run(dictation()); await settle(); }); },
        advance: async (ms) => { await act(async () => { mock.timers.tick(ms); await settle(); }); },
        button: (name) => {
          const found = [...domWindow.document.querySelectorAll("button")]
            .find((button) => (button.getAttribute("aria-label") ?? button.textContent) === name);
          assert.ok(found, `${name} is on screen`);
          return found as unknown as HTMLButtonElement;
        },
      });
    } finally {
      await act(async () => { dictationStore.discard(first); root.unmount(); mock.timers.tick(TAIL_MS); await settle(); });
      host.remove();
      forgetMicrophoneProblem();
      mic.remove();
      mock.timers.reset();
    }
  };
}

const NO_KEY = { ...TEST_DICTATION_VIEW, keys: { personal: false, organization: false, inUse: null } };
const bodyText = () => domWindow.document.body.textContent ?? "";

test("a tap shorter than the hold threshold starts dictation, and the next tap stops it", withDictation(async (hook) => {
  assert.equal(hook.dictation().problem, null);
  await hook.act((d) => d.pressStart());
  assert.equal(hook.dictation().phase, "recording");
  assert.equal(hook.dictation().startedAt, 1_000_000);
  await hook.advance(HOLD_THRESHOLD_MS - 150);
  await hook.act((d) => d.pressEnd());
  assert.equal(hook.dictation().recording, true, "a short press leaves it recording");
  // Well past the threshold, the hold timer of the finished tap never claims a hold.
  await hook.advance(2_000);
  assert.equal(hook.dictation().held, false);

  hook.mic.speak("ship it");
  await hook.act((d) => d.pressStart());
  assert.equal(hook.dictation().phase, "processing", "the second tap stops it");
  await hook.act((d) => d.pressEnd());
  await hook.advance(TAIL_MS);
  assert.deepEqual(hook.texts, ["ship it"]);
  assert.equal(hook.dictation().phase, "idle");
  assert.deepEqual(hook.mic.log, ["open", "close", "transcribe", "clean up"]);
}));

test("a hold past the threshold says so, and its release stops dictation", withDictation(async (hook) => {
  await hook.act((d) => d.pressStart());
  assert.equal(hook.dictation().held, false, "a press is not a hold until the threshold passes");
  await hook.advance(HOLD_THRESHOLD_MS);
  assert.equal(hook.dictation().held, true);
  assert.equal(hook.host.querySelector(".dictation-hint")?.textContent, "Release to stop");
  await hook.act((d) => d.pressEnd());
  assert.equal(hook.dictation().recording, false, "releasing a hold stops");
  assert.equal(hook.dictation().held, false);
}));

test("a hold released before the microphone is ready says nothing was recorded", withDictation(async (hook) => {
  await hook.act((d) => d.pressStart());
  assert.equal(hook.dictation().phase, "starting");
  await hook.advance(HOLD_THRESHOLD_MS);
  await hook.act((d) => d.pressEnd());
  assert.equal(hook.dictation().phase, "idle");
  assert.ok(bodyText().includes("The microphone wasn't ready yet"));
}, (mic) => { mic.opening = new Promise(() => undefined); }));

test("a press that never completes stops dictation, short or long", withDictation(async (hook) => {
  for (const held of [50, HOLD_THRESHOLD_MS + 100]) {
    await hook.act((d) => d.pressStart());
    await hook.advance(held);
    await hook.act((d) => d.pressCancel());
    assert.equal(hook.dictation().recording, false);
    assert.equal(hook.dictation().held, false);
    await hook.advance(TAIL_MS);
  }
  // After a completed tap, the pointerleave a touch fires on lifting changes nothing.
  await hook.act((d) => d.pressStart());
  await hook.act((d) => d.pressEnd());
  await hook.act((d) => d.pressCancel());
  assert.equal(hook.dictation().recording, true);
}));

test("toggle starts and stops, as Enter or Space on the mic do", withDictation(async (hook) => {
  await hook.act((d) => d.toggle());
  await hook.advance(5_000);
  assert.equal(hook.dictation().recording, true);
  assert.equal(hook.dictation().held, false, "a keyboard start is never a hold");
  await hook.act((d) => d.toggle());
  assert.equal(hook.dictation().recording, false);
}));

test("Discard Dictation drops the words and closes the microphone", withDictation(async (hook) => {
  await hook.act((d) => d.toggle());
  hook.mic.speak("half a thought");
  await act(async () => hook.button("Discard Dictation").click());
  await hook.advance(TAIL_MS);
  assert.deepEqual([hook.dictation().phase, hook.mic.live, hook.texts, hook.stored], ["idle", 0, [], []]);
  assertNoDomNode(hook.host.querySelector(".dictation-strip"));
}));

test("leaving while recording closes the microphone and stores the words", withDictation(async (hook) => {
  await hook.act((d) => d.toggle());
  hook.mic.speak("keep this");
  await hook.leave();
  await hook.advance(TAIL_MS);
  assert.deepEqual([hook.mic.live, hook.texts, hook.stored], [0, [], ["keep this"]]);
}));

test("moving to another draft leaves the words with the first", withDictation(async (hook) => {
  await hook.act((d) => d.toggle());
  hook.mic.speak("for the first");
  await hook.showDraft(`draft-${++drafts}`);
  assert.equal(hook.dictation().phase, "idle", "the second draft is not dictating");
  await hook.advance(TAIL_MS);
  assert.deepEqual([hook.texts, hook.stored], [[], ["for the first"]]);
}));

test("the strip counts each second, names the stop for the gesture, and says when it cleans up", withDictation(async (hook) => {
  let finish = () => {};
  hook.mic.cleanup = new Promise((resolve) => { finish = resolve; });
  await hook.act((d) => d.toggle());
  const text = (part: string) => hook.host.querySelector(`.dictation-strip .dictation-${part}`)?.textContent;
  assert.deepEqual([text("label"), text("timer"), text("hint")], ["Listening…", "00:00", "Tap mic to stop"]);
  await hook.advance(1_000);
  assert.equal(text("timer"), "00:01");
  await hook.advance(64_000);
  assert.equal(text("timer"), "01:05");
  assert.equal(hook.host.querySelector(".dictation-strip")?.getAttribute("role"), "status");
  assert.equal(hook.host.querySelector(".dictation-timer")?.getAttribute("aria-live"), "off");

  hook.mic.speak("fix the sidebar");
  await hook.act((d) => d.toggle());
  await hook.advance(TAIL_MS);
  assert.deepEqual([text("label"), text("timer"), text("hint"), text("interim")],
    ["Cleaning Up…", undefined, undefined, "fix the sidebar"]);
  const mic = hook.button("Cleaning Up Dictation");
  assert.equal(mic.getAttribute("aria-disabled"), "true");
  assert.equal(mic.disabled, false, "it keeps the focus of whoever stopped it from the keyboard");
  await act(async () => mic.click());
  assert.equal(hook.dictation().phase, "processing", "a press does nothing until the text is in");
  await act(async () => { finish(); await settle(); });
  assert.deepEqual(hook.texts, ["fix the sidebar"]);
}));

test("without a key the mic is red, never records, and says where to add one", withDictation(async (hook) => {
  assert.equal(hook.dictation().problem, "no-key");
  await hook.act((d) => d.toggle());
  assert.deepEqual([hook.dictation().phase, hook.mic.log], ["idle", []]);
  const mic = hook.button("Dictation Unavailable");
  assert.ok(mic.classList.contains("is-unavailable"));
  assert.equal(mic.getAttribute("aria-expanded"), "false");
  // Saved meanwhile in another tab: opening the explanation finds it.
  await act(async () => { mic.click(); });
  assert.ok(bodyText().includes("Voice dictation needs an OpenRouter API key."));
  hook.mic.view = TEST_DICTATION_VIEW;
  await act(async () => { domWindow.dispatchEvent(new domWindow.Event("focus")); await settle(); });
  hook.button("Dictate");
}, (mic) => { mic.view = NO_KEY; }));

test("a press before the settings are read waits for them, and records only with a key", async () => {
  for (const [answer, problem, message] of [
    [async () => TEST_DICTATION_VIEW, null, null],
    [async () => NO_KEY, "no-key", "Voice dictation needs an OpenRouter API key."],
    [async () => { throw new ApiError("Not Found", 404); }, "outdated", "This Wollipog server doesn't support voice dictation."],
    [async () => { throw new TypeError("offline"); }, null, "Nothing was recorded, because Wollipog couldn't be reached."],
  ] as const) {
    let settingsArrive = () => {};
    const read = new Promise<void>((resolve) => { settingsArrive = resolve; });
    await withDictation(async (hook) => {
      await hook.act((d) => d.toggle());
      assert.deepEqual([hook.dictation().phase, hook.mic.log], ["starting", []]);
      await act(async () => { settingsArrive(); await settle(); });
      assert.deepEqual([hook.dictation().phase, hook.mic.log], message ? ["idle", []] : ["recording", ["open"]]);
      assert.equal(hook.dictation().problem, problem);
      if (message) assert.ok(bodyText().includes(message));
    }, (mic) => { mic.client.dictation = async () => { await read; return answer(); }; })();
  }
});

test("a press stopped while the settings are read never opens the microphone", async () => {
  let settingsArrive = () => {};
  const read = new Promise<void>((resolve) => { settingsArrive = resolve; });
  await withDictation(async (hook) => {
    await hook.act((d) => d.toggle());
    await hook.act((d) => d.toggle());
    await act(async () => { settingsArrive(); await settle(); });
    assert.deepEqual([hook.dictation().phase, hook.mic.log], ["idle", []]);
  }, (mic) => { mic.client.dictation = async () => { await read; return TEST_DICTATION_VIEW; }; })();
});

test("a key removed in another tab is noticed on coming back, before anything records", withDictation(async (hook) => {
  hook.mic.view = NO_KEY;
  await act(async () => {
    domWindow.dispatchEvent(new domWindow.Event("focus"));
    hook.dictation().toggle();
    await settle();
  });
  assert.deepEqual([hook.dictation().problem, hook.dictation().phase, hook.mic.log], ["no-key", "idle", []]);
}));

test("a key that can't be confirmed again records nothing until the settings are read", withDictation(async (hook) => {
  hook.mic.client.dictation = async () => { throw new TypeError("offline"); };
  // During the failing read, then after it.
  await act(async () => {
    domWindow.dispatchEvent(new domWindow.Event("focus"));
    hook.dictation().toggle();
    await settle();
  });
  assert.ok(bodyText().includes("Nothing was recorded, because Wollipog couldn't be reached."));
  await hook.act((d) => d.toggle());
  assert.deepEqual([hook.dictation().phase, hook.mic.log], ["idle", []]);
  hook.mic.client.dictation = async () => TEST_DICTATION_VIEW;
  await hook.act((d) => d.toggle());
  assert.deepEqual([hook.dictation().phase, hook.mic.log], ["recording", ["open"]]);
}));

test("an insecure page says so instead of recording", async () => {
  Object.defineProperty(domWindow, "isSecureContext", { configurable: true, value: false });
  try {
    await withDictation(async (hook) => {
      assert.equal(hook.dictation().problem, "insecure");
      await act(async () => hook.button("Dictation Unavailable").click());
      assert.ok(bodyText().includes("Browsers only record on a secure address."));
    })();
  } finally {
    Reflect.deleteProperty(domWindow, "isSecureContext");
  }
});

test("a browser that cannot record says so", withDictation(async (hook) => {
  assert.equal(hook.dictation().problem, "unsupported");
}, (mic) => { mic.remove(); }));

test("a missing microphone turns the mic red, and Try Again records once there is one", withDictation(async (hook) => {
  hook.mic.refusal = Object.assign(new Error("none"), { name: "NotFoundError" });
  await hook.act((d) => d.toggle());
  assert.equal(hook.dictation().problem, "missing");
  assert.ok(bodyText().includes("No microphone was found."));
  hook.mic.refusal = null;
  await act(async () => hook.button("Dictation Unavailable").click());
  await act(async () => { hook.button("Try Again").click(); await settle(); });
  assert.deepEqual([hook.dictation().problem, hook.dictation().phase], [null, "recording"]);
}));

test("a blocked microphone is remembered; a busy one, or a prompt only closed, is not", withDictation(async (hook) => {
  hook.mic.refusal = Object.assign(new Error("busy"), { name: "NotReadableError" });
  await hook.act((d) => d.toggle());
  assert.equal(hook.dictation().problem, null);
  assert.ok(bodyText().includes("Another app may be using it."));
  hook.mic.refusal = Object.assign(new Error("no"), { name: "NotAllowedError" });
  const { permissions } = domWindow.navigator;
  try {
    for (const [state, problem] of [["prompt", null], ["denied", "blocked"]] as const) {
      Object.defineProperty(domWindow.navigator, "permissions", {
        configurable: true, value: { query: async () => ({ state, addEventListener() {} }) },
      });
      await hook.act((d) => d.toggle());
      assert.equal(hook.dictation().problem, problem);
    }
  } finally {
    Object.defineProperty(domWindow.navigator, "permissions", { configurable: true, value: permissions });
  }
}));

test("silence adds nothing and says so", withDictation(async (hook) => {
  await hook.act((d) => d.toggle());
  await hook.act((d) => d.toggle());
  await hook.advance(TAIL_MS);
  assert.deepEqual([hook.texts, hook.mic.log], [[], ["open", "close"]]);
  assert.ok(bodyText().includes("No speech was heard, so nothing was added."));
}));

test("a failed transcription keeps the recording, and Try Again delivers it", withDictation(async (hook) => {
  const answer = hook.mic.client.dictationTranscribe;
  hook.mic.client.dictationTranscribe = async () => { throw new TypeError("offline"); };
  await hook.act((d) => d.toggle());
  hook.mic.speak("do not lose me");
  await hook.act((d) => d.toggle());
  for (const wait of [TAIL_MS, 500, 1_500]) await hook.advance(wait);
  assert.ok(bodyText().includes("Your dictation couldn't be transcribed."));
  assert.ok(bodyText().includes("Wollipog couldn't be reached. Check your connection."));
  hook.mic.client.dictationTranscribe = answer;
  await act(async () => { hook.button("Try Again").click(); await settle(); });
  assert.deepEqual(hook.texts, ["do not lose me"]);
}));

test("text whose draft is gone is offered to copy", withDictation(async (hook) => {
  const copied: string[] = [];
  Object.defineProperty(domWindow.navigator, "clipboard", {
    configurable: true, value: { writeText: async (text: string) => { copied.push(text); } },
  });
  try {
    await hook.act((d) => d.toggle());
    hook.mic.speak("now homeless");
    await act(async () => { dictationStore.retireTarget(`draft-${drafts}`); await settle(); });
    await hook.advance(TAIL_MS);
    assert.deepEqual(hook.texts, [], "never into the draft that replaced it");
    assert.ok(bodyText().includes("Dictation Ready"));
    assert.ok(bodyText().includes("now homeless"));
    await act(async () => { hook.button("Copy").click(); await settle(); });
    assert.deepEqual(copied, ["now homeless"]);
    hook.button("Copied");
  } finally {
    Reflect.deleteProperty(domWindow.navigator, "clipboard");
  }
}));
