import assert from "node:assert/strict";
import { test } from "node:test";
import React, { act, useRef } from "react";
import { createRoot } from "react-dom/client";
import { Window } from "happy-dom";
import type { SessionEvent } from "@wollipog/protocol";
import { TimelineBuilder, timelineSnapshotDelta, type TimelineItem } from "../timeline.js";
import { useFoldedTimelineTail } from "./live-timeline-tail.js";
import { observeRenderProbe, TIMELINE_ROW_PROBE } from "./render-probe.js";
import { installDomTestCleanup } from "../dom-test-cleanup.js";
import { EventTimeline } from "./EventTimeline.js";

// happy-dom has no layout. Each virtual row reports a fixed content height plus its own bottom
// padding, as a browser's border box does, so the list's committed row positions are exactly the
// rhythm the transcript asks for.
const domWindow = new Window({ url: "http://localhost/" });
const rowMeasurements = new WeakMap<Element, () => void>();
class RowResizeObserver {
  constructor(private callback: ResizeObserverCallback) {}
  observe(target: HTMLElement) {
    if (!isRow(target)) return;
    rowMeasurements.set(target, () => {
      const entry = { target, borderBoxSize: [{ blockSize: rowHeight(target) }] } as unknown as ResizeObserverEntry;
      this.callback([entry], this as unknown as ResizeObserver);
    });
  }
  unobserve(target: HTMLElement) { rowMeasurements.delete(target); }
  disconnect() {}
}
for (const [name, value] of Object.entries({
  window: domWindow,
  document: domWindow.document,
  navigator: domWindow.navigator,
  Element: domWindow.Element,
  HTMLElement: domWindow.HTMLElement,
  Node: domWindow.Node,
  Event: domWindow.Event,
  MutationObserver: domWindow.MutationObserver,
  React,
  IS_REACT_ACT_ENVIRONMENT: true,
  ResizeObserver: RowResizeObserver,
  requestAnimationFrame: domWindow.requestAnimationFrame.bind(domWindow),
  cancelAnimationFrame: domWindow.cancelAnimationFrame.bind(domWindow),
})) Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
Object.defineProperty(domWindow, "ResizeObserver", { configurable: true, writable: true, value: RowResizeObserver });

const { cleanup } = installDomTestCleanup(domWindow);

const CONTENT_HEIGHT = 40;
const READER_HEIGHT = 4_000;
const isRow = (element: Element) => element.hasAttribute("data-virtual-row");
const rowHeight = (row: HTMLElement) => CONTENT_HEIGHT + (Number.parseFloat(row.style.paddingBottom) || 0);
const rowTop = (row: HTMLElement) => Number(/translateY\((-?[\d.]+)px\)/.exec(row.style.transform)?.[1] ?? 0);

const elementPrototype = domWindow.HTMLElement.prototype as unknown as HTMLElement;
Object.defineProperty(elementPrototype, "offsetHeight", {
  configurable: true,
  get(this: HTMLElement) { return isRow(this) ? rowHeight(this) : READER_HEIGHT; },
});
Object.defineProperty(elementPrototype, "offsetWidth", { configurable: true, get: () => 800 });
// The scroll viewport uses client dimensions; rows retain border-box measurements above.
Object.defineProperty(elementPrototype, "clientHeight", { configurable: true, get: () => READER_HEIGHT });
Object.defineProperty(elementPrototype, "clientWidth", { configurable: true, get: () => 800 });
elementPrototype.getBoundingClientRect = function (this: HTMLElement) {
  const height = isRow(this) ? rowHeight(this) : READER_HEIGHT;
  return { top: 0, left: 0, right: 800, bottom: height, width: 800, height, x: 0, y: 0, toJSON() {} } as DOMRect;
};

const at = (minute: number, second = 0) => Date.UTC(2026, 9, 2, 9, minute, second);
const turn = (base: number, number: number): TimelineItem[] => [
  { kind: "user_message", id: base, text: `Prompt ${number}`, createdAt: at(number * 5) },
  { kind: "checkpoint", id: base + 1, turn: number },
  { kind: "agent_message", id: base + 2, text: `Looking at turn ${number}.`, createdAt: at(number * 5, 2) },
  { kind: "agent_message", id: base + 3, text: `Turn ${number} is done.`, createdAt: at(number * 5, 20), lastActivityAt: at(number * 5, 26) },
  { kind: "conversation_checkpoint", id: base + 4, turn: number },
];
const threeTurns: TimelineItem[] = [...turn(10, 1), ...turn(20, 2), ...turn(30, 3)];

function Reader({ items, sessionActive, ariaLabel }: { items: TimelineItem[]; sessionActive: boolean; ariaLabel?: string }) {
  const scrollRef = useRef<HTMLDivElement>(null);
  return (
    <div ref={scrollRef} className="detail-scroll" style={{ height: READER_HEIGHT, overflow: "auto" }}>
      <EventTimeline ariaLabel={ariaLabel} items={items} sessionActive={sessionActive} scrollRef={scrollRef} historyKey="turns" />
    </div>
  );
}

async function mount(items: TimelineItem[], sessionActive: boolean) {
  const container = domWindow.document.createElement("div") as unknown as HTMLElement;
  domWindow.document.body.append(container as never);
  const root = createRoot(container);
  await act(async () => root.render(<Reader items={items} sessionActive={sessionActive} />));
  // Measurement settles over a commit or two; let it.
  await act(async () => root.render(<Reader items={items} sessionActive={sessionActive} />));
  const rows = [...container.querySelectorAll<HTMLElement>("[data-virtual-row]")]
    .sort((left, right) => Number(left.dataset.index) - Number(right.dataset.index));
  cleanup(() => act(async () => root.unmount()));
  const update = (next: TimelineItem[], active: boolean) =>
    act(async () => root.render(<Reader ariaLabel="Updated" items={next} sessionActive={active} />));
  return { container, rows, update };
}

test("a cited artifact on the final row does not invalidate it on list renders", async () => {
  const reply: TimelineItem[] = [{ kind: "agent_message", id: 9, text: "See art_123456789abc" }];
  let renders = 0;
  cleanup(observeRenderProbe(`${TIMELINE_ROW_PROBE}:9`, () => { renders++; }));
  const { update } = await mount(reply, false);
  assert.ok(renders > 0);
  const before = renders;
  await update(reply, false);
  assert.equal(renders, before);
});

test("the final turn refreshes its footer and virtual spacing after streaming", async () => {
  const builder = new TimelineBuilder();
  let seq = 0;
  function push(payload: Parameters<typeof builder.push>[0]["payload"]) {
    builder.push({ id: ++seq, seq, ts: at(seq), sessionId: "fixture", payload });
    return builder.snapshot();
  }
  push({ kind: "user_message", text: "Go" });
  const { container, update } = await mount(push({ kind: "agent_message", text: "One" }), true);
  for (const text of [" two", " three"]) await update(push({ kind: "agent_message", text }), true);
  assert.equal(container.querySelectorAll(".tl-turn-footer").length, 0);
  await update(builder.snapshot(), false);
  const footer = container.querySelector(".tl-turn-footer")!;
  assert.equal(footer.querySelector("time")?.getAttribute("datetime"), new Date(at(seq)).toISOString());
  const copied: string[] = [];
  Object.defineProperty(domWindow.navigator, "clipboard", {
    configurable: true, value: { writeText: async (text: string) => { copied.push(text); } },
  });
  await act(async () => footer.querySelector<HTMLButtonElement>("[aria-label='Copy Response']")!.click());
  assert.deepEqual(copied, ["One two three"]);
  await update(push({ kind: "user_message", text: "Next" }), true);
  const rows = container.querySelectorAll<HTMLElement>("[data-virtual-row]");
  assert.equal(rows[1]!.style.paddingBottom, "32px");
  await act(async () => { rowMeasurements.get(rows[1]!)!(); });
  assert.equal(rowTop(rows[2]!) - rowTop(rows[1]!) - CONTENT_HEIGHT, 32);
});

test("live folds publish exactly the changed slots against the preceding snapshot", async () => {
  const event = (seq: number, payload: SessionEvent["payload"]): SessionEvent =>
    ({ id: seq, seq, ts: at(seq), sessionId: "fixture", payload });
  const derived = [event(1, { kind: "user_message", text: "Go" }), event(2, { kind: "agent_message", text: "One" })];
  const builder = new TimelineBuilder();
  for (const item of derived) builder.push(item);
  const items = builder.snapshot();
  let result = items;
  function Probe({ live }: { live: SessionEvent[] }) {
    result = useFoldedTimelineTail(items, derived, live);
    return null;
  }
  const root = createRoot(domWindow.document.createElement("div") as unknown as HTMLElement);
  cleanup(() => act(async () => root.unmount()));
  let live = derived;
  await act(async () => root.render(<Probe live={live} />));
  for (const text of [" two", " three"]) {
    const previous = result;
    live = [...live, event(live.length + 1, { kind: "agent_message", text })];
    await act(async () => root.render(<Probe live={live} />));
    const delta = timelineSnapshotDelta(result)!;
    assert.equal(delta.previous, previous);
    assert.deepEqual(delta.dirtyIndexes, [1]);
    assert.deepEqual(delta.dirtyIndexes, result.flatMap((item, i) => item === previous[i] ? [] : [i]));
  }
});

test("rows inside a turn are 12px apart and each new turn opens 32px below the previous footer", async () => {
  const { container, rows } = await mount(threeTurns, false);
  assert.equal(rows.length, 9, "three prompts and six answers; checkpoints render no row");
  assert.doesNotMatch(container.textContent ?? "", /Start Turn|End Turn/);

  const gaps = rows.slice(1).map((row, index) => rowTop(row) - (rowTop(rows[index]!) + CONTENT_HEIGHT));
  assert.deepEqual(gaps, [12, 12, 32, 12, 12, 32, 12, 12]);

  const footers = [...container.querySelectorAll<HTMLElement>(".tl-turn-footer")];
  assert.equal(footers.length, 3, "one footer per settled turn");
  for (const [index, footer] of footers.entries()) {
    const owner = footer.closest<HTMLElement>("[data-virtual-row]")!;
    assert.equal(owner, rows[index * 3 + 2], "the footer closes its turn's last row");
    assert.equal(owner.lastElementChild, footer, "nothing in the row follows the footer");
    assert.equal(footer.querySelector(".tl-turn-label")?.textContent, `Turn ${index + 1}`);
    assert.match(footer.querySelector("time")?.textContent ?? "", /2026.*\d{1,2}:\d{2}:\d{2}\s?[AP]M$/, "a full date and time");
    assert.match(footer.querySelector("[role='tooltip']")?.textContent ?? "",
      /^Started \d{1,2}:\d{2}:00\s?[AP]M, finished \d{1,2}:\d{2}:26\s?[AP]M \(26s\)$/);
    assert.ok(footer.querySelector("[aria-label='Copy Response']"));
    assert.ok(footer.querySelector("[aria-label='More Turn Actions']"));
  }
  for (const row of rows) {
    assert.doesNotMatch(row.textContent?.replace(/Started .*\(\d+s\)/, "") ?? "", /Recorded|Started|Last Activity|→/,
      "no message row names a time range or timestamp label");
  }
});

test("a running turn has no footer; the settled turns before it keep theirs", async () => {
  const running = [...threeTurns.slice(0, -1)];
  const { container } = await mount(running, true);
  const labels = [...container.querySelectorAll(".tl-turn-footer .tl-turn-label")].map((label) => label.textContent);
  assert.deepEqual(labels, ["Turn 1", "Turn 2"]);
});
