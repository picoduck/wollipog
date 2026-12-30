import assert from "node:assert/strict";
import test from "node:test";
import React, { act, Profiler } from "react";
import { createRoot } from "react-dom/client";
import { Window } from "happy-dom";
import { api, type ApiClient } from "../api.js";
import { ApiProvider } from "../api-context.js";
import { assertNoDomNode } from "../dom-test-assertions.js";
import { installDomTestCleanup } from "../dom-test-cleanup.js";
import type { PromptEntry } from "../prompt-outline.js";
import { MINIMAP_REPLY_DELAY_MS, MINIMAP_REPLY_REFRESH_MS, TranscriptMinimap, type TranscriptMinimapHandle } from "./TranscriptMinimap.js";
import { YourMessagesDialog } from "./YourMessagesDialog.js";

const domWindow = new Window({ url: "http://localhost/" });
installDomTestCleanup(domWindow);
// The rail is 400px tall from the top of the page: with five messages, one mark every 100px.
Object.defineProperty(domWindow.HTMLElement.prototype, "clientHeight", { configurable: true, get() { return 400; } });
Object.defineProperty(domWindow.Element.prototype, "getBoundingClientRect", {
  configurable: true, value: () => ({ top: 0, bottom: 400, height: 400, left: 0, right: 40, width: 40 }),
});
domWindow.Element.prototype.scrollIntoView = () => {};
for (const [name, value] of Object.entries({
  window: domWindow, document: domWindow.document, navigator: domWindow.navigator, HTMLElement: domWindow.HTMLElement,
  Element: domWindow.Element, Node: domWindow.Node, KeyboardEvent: domWindow.KeyboardEvent, React,
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} }, IS_REACT_ACT_ENVIRONMENT: true,
})) Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });

const prompts: PromptEntry[] = [10, 20, 30, 40, 50].map((seq) => ({ seq, text: seq === 30 ? "" : `Message ${seq}` }));
const wait = (ms: number) => act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)); });

let mounted = 0;
async function mount({ running = (_seq: number): boolean => false, final = (): boolean => true, reply = async (seq: number): Promise<string | null> => `Reply **${seq}**` } = {}) {
  const reads: number[] = [];
  const signals: AbortSignal[] = [];
  const jumps: number[] = [];
  let commits = 0;
  const sessionId = `session-${++mounted}`;
  const client = { ...api, getSessionPromptReply: async (_id: string, seq: number, eventEpoch: number, signal: AbortSignal) => {
    reads.push(seq);
    signals.push(signal);
    return { seq, eventEpoch, reply: await reply(seq), final: final(), running: running(seq) };
  } } as ApiClient;
  const visible: { current: readonly [number, number] | null } = { current: null };
  const handle = React.createRef<TranscriptMinimapHandle>();
  const scrollRef = { current: document.createElement("div") as unknown as HTMLElement };
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host as unknown as HTMLElement);
  await act(async () => root.render(
    <ApiProvider client={client}>
      <Profiler id="minimap" onRender={() => { commits += 1; }}>
        <TranscriptMinimap ref={handle} sessionId={sessionId} eventEpoch={0} prompts={prompts} visible={visible}
          scrollRef={scrollRef} onJump={(seq) => jumps.push(seq)} />
      </Profiler>
    </ApiProvider>));
  const rail = host.querySelector<HTMLElement>(".transcript-minimap")!;
  return {
    reads, signals, jumps, rail,
    commits: () => commits,
    show: (first: number, last: number) => { visible.current = [first, last]; handle.current!.syncVisible(); },
    marks: (attribute: string) => [...rail.querySelectorAll(".transcript-minimap-mark")]
      .flatMap((mark, index) => mark.hasAttribute(attribute) ? [index] : []),
    point: (clientY: number, clientX = 0, buttons = 0) => act(async () => {
      rail.dispatchEvent(new domWindow.PointerEvent("pointermove", { bubbles: true, clientX, clientY, buttons }) as never);
    }),
    card: () => host.querySelector<HTMLElement>(".transcript-minimap-card"),
    /** Selects the reply's text as a drag would, and leaves the preview. */
    select: () => act(async () => {
      const card = host.querySelector(".transcript-minimap-card")!, reply = card.querySelector(".transcript-minimap-reply")!;
      reply.dispatchEvent(new domWindow.PointerEvent("pointerdown", { bubbles: true, button: 0, pointerId: 1 }) as never);
      document.getSelection()!.setBaseAndExtent(reply.firstChild!, 0, reply.firstChild!, 5);
      document.dispatchEvent(new domWindow.PointerEvent("pointerup", { bubbles: true }) as never);
      card.dispatchEvent(new domWindow.PointerEvent("pointerout", { bubbles: true }) as never);
    }),
    click: (clientY: number) => act(async () => {
      rail.dispatchEvent(new domWindow.MouseEvent("click", { bubbles: true, clientY }) as never);
    }),
    press: (key: string) => act(async () => {
      rail.dispatchEvent(new domWindow.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }) as never);
    }),
    text: (part: "prompt" | "reply") => host.querySelector(`.transcript-minimap-${part}`)?.textContent,
    announced: () => host.querySelector('[role="status"]')?.textContent,
    unmount: () => act(async () => { root.unmount(); host.remove(); }),
  };
}

test("scrolling moves the marks in view without rendering the minimap", async () => {
  const view = await mount();
  assert.equal(view.rail.querySelectorAll(".transcript-minimap-mark").length, 5);
  assert.deepEqual(view.marks("data-in-view"), []);
  const commits = view.commits();
  view.show(12, 25);
  assert.deepEqual(view.marks("data-in-view"), [0, 1], "a long reply keeps its message's mark");
  view.show(41, 48);
  assert.deepEqual(view.marks("data-in-view"), [3]);
  assert.equal(view.commits(), commits);
  await view.unmount();
});

test("pointing at a mark previews the message and its reply, read once and only after a pause", async () => {
  const view = await mount();
  await view.point(110);
  await view.point(195);
  assert.equal(view.text("prompt"), "Attachment Only");
  await view.point(305);
  assert.deepEqual([view.text("prompt"), view.text("reply")], ["Message 40", ""]);
  assert.deepEqual(view.marks("data-active"), [3]);
  assert.deepEqual(view.reads, [], "crossing the rail reads nothing");
  await wait(MINIMAP_REPLY_DELAY_MS + 20);
  assert.equal(view.text("reply"), "Reply 40", "and the reply is plain text");
  await view.point(0);
  await view.point(300);
  assert.equal(view.text("reply"), "Reply 40");
  await wait(MINIMAP_REPLY_DELAY_MS + 20);
  assert.deepEqual(view.reads, [40]);
  await view.click(300);
  assert.deepEqual(view.jumps, [40]);
  await view.unmount();
});

test("a reply is kept only once its turn is final", async () => {
  let final = false;
  let text = "Interim";
  const view = await mount({ final: () => final, reply: async () => text });
  const preview = async () => {
    await view.point(0);
    await view.point(300);
    await wait(MINIMAP_REPLY_DELAY_MS + 20);
    return view.text("reply");
  };
  assert.equal(await preview(), "Interim");
  text = "The answer";
  final = true;
  assert.equal(await preview(), "The answer");
  text = "Never read";
  assert.equal(await preview(), "The answer");
  await view.unmount();
});

test("an open preview is read again until its reply is final, and survives a failed refresh", async () => {
  let running = true;
  let offline = false;
  const view = await mount({ running: () => running, final: () => !running, reply: async () => {
    if (offline) throw new Error("offline");
    return running ? "Interim" : "The answer";
  } });
  await view.point(300);
  await wait(MINIMAP_REPLY_DELAY_MS + 20);
  assert.equal(view.text("reply"), "Still Running");
  offline = true;
  await wait(MINIMAP_REPLY_REFRESH_MS + 20);
  assert.equal(view.reads.length, 2);
  assert.equal(view.text("reply"), "Still Running");
  offline = false;
  running = false;
  await wait(MINIMAP_REPLY_REFRESH_MS + 20);
  assert.equal(view.text("reply"), "The answer");
  await wait(MINIMAP_REPLY_REFRESH_MS + 20);
  assert.equal(view.reads.length, 3, "a final reply is not read again");
  await view.unmount();
});

test("the keyboard announces a reply the pointer already shows", async () => {
  const view = await mount();
  await view.point(400);
  await wait(MINIMAP_REPLY_DELAY_MS + 20);
  assert.equal(view.announced(), "");
  await act(async () => view.rail.focus());
  await view.press("End");
  assert.equal(view.announced(), "Reply 50");
  await view.unmount();
});

test("the keyboard's preview is announced, and the pointer's is not", async () => {
  const view = await mount();
  assert.equal(view.announced(), "");
  await view.point(300);
  await wait(MINIMAP_REPLY_DELAY_MS + 20);
  assert.equal(view.text("reply"), "Reply 40");
  assert.equal(view.announced(), "");
  await act(async () => { view.rail.dispatchEvent(new domWindow.PointerEvent("pointerout", { bubbles: true }) as never); });
  view.show(22, 25);
  await act(async () => view.rail.focus());
  await wait(MINIMAP_REPLY_DELAY_MS + 20);
  assert.equal(view.announced(), "Reply 20");
  await view.press("End");
  assert.equal(view.announced(), "", "the last reply is not left standing for another message");
  await wait(MINIMAP_REPLY_DELAY_MS + 20);
  assert.equal(view.announced(), "Reply 50");
  await view.press("Escape");
  assert.equal(view.announced(), "");
  await view.unmount();
});

test("a running, unanswered or failed reply says so, and leaving cancels its read", async () => {
  let release: ((reply: string | null) => void) | undefined;
  const view = await mount({ running: (seq) => seq === 50, final: () => false, reply: (seq) => {
    if (seq === 10) return Promise.reject(new Error("offline"));
    if (seq === 20) return Promise.resolve(null);
    if (seq === 50) return Promise.resolve("Interim");
    return new Promise((resolve) => { release = resolve; });
  } });
  await view.point(400);
  await wait(MINIMAP_REPLY_DELAY_MS + 20);
  assert.equal(view.text("reply"), "Still Running");
  await view.point(100);
  await wait(MINIMAP_REPLY_DELAY_MS + 20);
  assert.equal(view.text("reply"), "No Reply");
  await view.point(0);
  await wait(MINIMAP_REPLY_DELAY_MS + 20);
  assert.equal(view.text("reply"), "Couldn't load the reply.");
  await view.point(300);
  await wait(MINIMAP_REPLY_DELAY_MS + 20);
  await act(async () => { view.rail.dispatchEvent(new domWindow.PointerEvent("pointerout", { bubbles: true }) as never); });
  assert.equal(view.text("prompt"), undefined);
  assert.equal(view.signals.at(-1)!.aborted, true);
  await act(async () => release!("late"));
  await view.unmount();
});

test("a refresh leaves text being selected alone, and shows once the selection ends", async () => {
  let text = "First answer";
  const view = await mount({ final: () => false, reply: async () => text });
  await view.point(300);
  await wait(MINIMAP_REPLY_DELAY_MS + 20);
  await view.select();
  assert.equal(view.text("reply"), "First answer", "leaving with a selection keeps the preview");
  text = "Second answer";
  await wait(MINIMAP_REPLY_REFRESH_MS + 50);
  assert.equal(view.reads.length, 2);
  assert.equal(view.text("reply"), "First answer");
  assert.equal(document.getSelection()!.toString(), "First");
  await view.point(100);
  assert.equal(view.text("prompt"), "Message 40", "and neither does crossing another mark");
  // The pointer is over the rail again, so the preview stays when the selection ends.
  await act(async () => { document.getSelection()!.removeAllRanges(); document.dispatchEvent(new domWindow.Event("selectionchange") as never); });
  assert.equal(view.text("reply"), "Second answer");
  await view.point(100);
  assert.equal(view.text("prompt"), "Message 20");
  await view.unmount();
});

test("Escape ends a selection and closes its preview, and nothing else hears it", async () => {
  const view = await mount();
  let heard = 0;
  const listener = () => { heard += 1; };
  window.addEventListener("keydown", listener);
  const escape = () => act(async () => {
    document.body.dispatchEvent(new domWindow.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }) as never);
  });
  await view.point(300);
  await wait(MINIMAP_REPLY_DELAY_MS + 20);
  await escape();
  assert.deepEqual([heard, view.text("prompt")], [1, "Message 40"], "without a selection it is not the preview's key");
  await view.select();
  await escape();
  assert.deepEqual([heard, view.text("prompt"), document.getSelection()!.toString()], [1, undefined, ""]);
  assert.equal(document.body.classList.contains("transcript-minimap-selecting"), false);
  window.removeEventListener("keydown", listener);
  await view.unmount();
});

test("removing the minimap mid-press lets the page be selected again", async () => {
  const view = await mount();
  await view.point(300);
  await act(async () => { view.card()!.dispatchEvent(new domWindow.PointerEvent("pointerdown", { bubbles: true, button: 0, pointerId: 1 }) as never); });
  assert.equal(document.body.classList.contains("transcript-minimap-selecting"), true);
  await view.unmount();
  assert.equal(document.body.classList.contains("transcript-minimap-selecting"), false);
});

test("a press that began elsewhere opens no preview, and one on the rail follows the marks", async () => {
  const view = await mount();
  await view.point(300, 0, 1);
  assertNoDomNode(view.card(), "no preview");
  await act(async () => { view.rail.dispatchEvent(new domWindow.PointerEvent("pointerdown", { bubbles: true, buttons: 1 }) as never); });
  await view.point(200, 0, 1);
  assert.equal(view.text("prompt"), "Attachment Only");
  await view.unmount();
});

test("moving right from a mark keeps its preview, and moving right onto the rail shows the mark there", async () => {
  const view = await mount();
  await act(async () => view.rail.focus());
  assert.equal(view.text("prompt"), "Message 50");
  await view.point(100, 10);
  assert.equal(view.text("prompt"), "Message 20", "the keyboard's preview does not hold against a pointer arriving");
  await view.point(190, 110);
  assert.equal(view.text("prompt"), "Message 20");
  await view.click(190);
  assert.deepEqual(view.jumps, [20], "a click goes to the message shown");
  await view.point(200, 110);
  assert.equal(view.text("prompt"), "Attachment Only");
  await view.unmount();
});

test("the keyboard starts at the message being read, moves, jumps and closes", async () => {
  const view = await mount();
  view.show(22, 25);
  await act(async () => view.rail.focus());
  assert.equal(view.text("prompt"), "Message 20");
  await view.press("ArrowDown");
  assert.equal(view.rail.getAttribute("aria-valuetext"), "3 of 5: Attachment Only");
  await view.press("End");
  await view.press("ArrowDown");
  assert.equal(view.rail.getAttribute("aria-valuenow"), "5");
  await view.press("Home");
  await view.press("Enter");
  assert.deepEqual(view.jumps, [10]);
  await view.press("Escape");
  assert.equal(view.text("prompt"), undefined);
  await view.unmount();
});

test("Your Messages opens at the message being read and goes to the chosen one", async () => {
  const actions: string[] = [];
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host as unknown as HTMLElement);
  await act(async () => root.render(<YourMessagesDialog prompts={prompts} visible={{ current: [22, 25] }}
    onClose={() => actions.push("close")} onJump={(seq) => actions.push(`jump ${seq}`)} />));
  const rows = [...document.querySelectorAll<HTMLButtonElement>(".your-messages button")];
  assert.deepEqual(rows.map((row) => row.textContent), ["Message 10", "Message 20", "Attachment Only", "Message 40", "Message 50"]);
  assert.equal(document.activeElement, rows[1]);
  assert.equal(rows[1]!.getAttribute("aria-current"), "location");
  await act(async () => {
    rows[1]!.dispatchEvent(new domWindow.KeyboardEvent("keydown", { key: "End", bubbles: true, cancelable: true }) as never);
  });
  assert.equal(document.activeElement, rows[4]);
  await act(async () => rows[3]!.click());
  assert.deepEqual(actions, ["close", "jump 40"]);
  await act(async () => { root.unmount(); host.remove(); });
});
