import assert from "node:assert/strict";
import { afterEach, beforeEach, mock, test } from "node:test";
import React, { act, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { Window } from "happy-dom";
import { assertNoDomNode } from "../dom-test-assertions.js";
import { installDomTestCleanup } from "../dom-test-cleanup.js";
import { formatClock } from "../format.js";
import { StoreProvider, useStoreActions, useStoreSelector } from "../store.js";
import type { UiConnectionRuntime, UiSocket } from "../ui-transport.js";
import { ConnectionStatusProvider, useConnectionStatusSource } from "./ConnectionStatus.js";
import { PageHeader } from "./PageHeader.js";
import { NO_PULL, PullRowProvider } from "./PullRow.js";
import { PullToRefresh } from "./PullToRefresh.js";

/**
 * docs/design-system.md §12.5 and §15.4: the connection status line, Try Now, and pull to refresh,
 * wired as the Shell wires them against the real StoreProvider and its socket lifecycle.
 */

const domWindow = new Window({ url: "http://localhost/" });
installDomTestCleanup(domWindow);
for (const [name, value] of Object.entries({
  window: domWindow,
  document: domWindow.document,
  navigator: domWindow.navigator,
  localStorage: domWindow.localStorage,
  getComputedStyle: domWindow.getComputedStyle.bind(domWindow),
  Element: domWindow.Element,
  HTMLElement: domWindow.HTMLElement,
  Node: domWindow.Node,
  Event: domWindow.Event,
  React,
  IS_REACT_ACT_ENVIRONMENT: true,
})) Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });

// happy-dom binds its timers to Node's at import, so `node:test` mock timers never reach them. The
// window's timeout pair and the wall clock are replaced instead, and move only when a test says so.
const START = new Date(2026, 5, 1, 11, 42, 0).getTime();
const pendingTimeouts = new Map<number, { at: number; run: () => void }>();
let clockNow = START;
let nextTimeoutId = 1;
Object.assign(domWindow, {
  setTimeout: (callback: (...args: unknown[]) => void, delay = 0, ...args: unknown[]) => {
    const id = nextTimeoutId++;
    pendingTimeouts.set(id, { at: clockNow + Math.max(0, Number(delay) || 0), run: () => callback(...args) });
    return id;
  },
  clearTimeout: (id: number) => { pendingTimeouts.delete(id); },
});

async function advance(ms: number) {
  const until = clockNow + ms;
  for (;;) {
    const [next] = [...pendingTimeouts]
      .filter(([, timeout]) => timeout.at <= until)
      .sort(([leftId, left], [rightId, right]) => left.at - right.at || leftId - rightId);
    if (!next) break;
    const [id, timeout] = next;
    pendingTimeouts.delete(id);
    clockNow = timeout.at;
    await act(async () => { timeout.run(); });
  }
  clockNow = until;
}

class FakeSocket implements UiSocket {
  readonly readyState = 1;
  closed = false;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  send() {}
  /** As a dead peer behaves: asking to close reports nothing back. */
  close() { this.closed = true; }
}

const snapshot = (more = {}) => JSON.stringify({ type: "snapshot", runners: [], sessions: [],
  capabilities: { sessionSubscriptionsV2: true }, ...more });

beforeEach(() => {
  clockNow = START;
  pendingTimeouts.clear();
  mock.method(Math, "random", () => 0);
  mock.method(Date, "now", () => clockNow);
});
afterEach(() => { mock.restoreAll(); });

type Actions = ReturnType<typeof useStoreActions>;

async function mount({ developmentBuild = false, enabled = true }: {
  developmentBuild?: boolean; enabled?: boolean;
} = {}) {
  const sockets: FakeSocket[] = [];
  const conns: string[] = [];
  let actions: Actions | null = null;
  let tryNow = () => false;
  const announced: string[] = [];
  function Fixture() {
    actions = useStoreActions();
    const conn = useStoreSelector((state) => state.conn);
    if (conns.at(-1) !== conn) conns.push(conn);
    const mainRef = useRef<HTMLDivElement>(null);
    const status = useConnectionStatusSource({ enabled, developmentBuild, controlPlaneOrigin: "http://127.0.0.1:4317" });
    tryNow = status.tryNow;
    const [pull, setPull] = useState(NO_PULL);
    const announcement = pull.announcement || status.announcement;
    if ((announced.at(-1) ?? "") !== announcement) announced.push(announcement);
    return (
      <ConnectionStatusProvider value={status}>
        <PullRowProvider value={pull.row}>
          <PullToRefresh mainRef={mainRef} online={conn === "online"} enabled={enabled} onChange={setPull}
            onRefresh={() => {
              if (conn !== "online") status.tryNow();
              return actions!.refreshConnection();
            }} />
          <div ref={mainRef} className="main-body">
            <PageHeader title="Sessions" />
            <div className="tabs" style={{ overflowX: "auto" }}>Tabs</div>
            <div className="scroller"><p className="content">Row</p><input /></div>
            <div className="session-detail collapsed"><p className="preview">Message</p></div>
          </div>
          <p className="outside">Tabs</p>
        </PullRowProvider>
      </ConnectionStatusProvider>
    );
  }
  const connection: UiConnectionRuntime = {
    instanceId: "connection-status",
    runtimeKey: `connection-status:${nextTimeoutId++}`,
    createSocket() {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket;
    },
    close() {},
  };
  const container = domWindow.document.createElement("div") as unknown as HTMLDivElement;
  domWindow.document.body.append(container as never);
  const root = createRoot(container);
  await act(async () => { root.render(<StoreProvider connection={connection}><Fixture /></StoreProvider>); });
  const latest = () => sockets.at(-1)!;
  const touch = async (type: string, target: Element, points: [number, number][]) => {
    const event = new domWindow.Event(type, { bubbles: true, cancelable: true });
    Object.assign(event, { touches: points.map(([clientX, clientY]) => ({ clientX, clientY })) });
    await act(async () => { target.dispatchEvent(event as unknown as Event); });
    return event;
  };
  const view = {
    sockets, conns, announced, container, latest, touch,
    actions: () => actions!,
    pullNow: () => tryNow(),
    query: <T extends Element = HTMLElement>(selector: string) => container.querySelector<T>(selector)!,
    line: () => container.querySelector<HTMLElement>(".connection-line"),
    text: () => container.querySelector(".connection-line")?.textContent ?? "",
    button: () => container.querySelector<HTMLButtonElement>('button[aria-label="Try Now"]'),
    pull: () => container.querySelector<HTMLElement>(".pull-row"),
    async online(socket = latest(), more = {}) {
      await act(async () => { socket.onmessage?.({ data: snapshot(more) }); });
    },
    async push(message: object, socket = latest()) {
      await act(async () => { socket.onmessage?.({ data: JSON.stringify(message) }); });
    },
    async fail(socket = latest(), code = 1006) { await act(async () => { socket.onclose?.({ code }); }); },
    async click() { await act(async () => { view.button()!.click(); }); },
    /** Lost for `ms`, with every automatic retry failing at once. */
    async lose(ms: number) {
      await view.fail();
      const until = clockNow + ms;
      while (clockNow < until) {
        await advance(Math.min(250, until - clockNow));
        if (view.conns.at(-1) === "connecting") await view.fail();
      }
    },
    /** A pull that ends `dy` below where it started. */
    async drag(selector: string, dy: number, dx = 0, { release = true } = {}) {
      const target = view.query(selector);
      await touch("touchstart", target, [[100, 100]]);
      const move = await touch("touchmove", target, [[100 + dx, 100 + dy]]);
      if (release) await touch("touchend", target, []);
      return move;
    },
    async dispose() {
      await act(async () => root.unmount());
      container.remove();
    },
  };
  await view.online();
  return view;
}

async function withView(options: Parameters<typeof mount>[0], run: (view: Awaited<ReturnType<typeof mount>>) => Promise<void>) {
  const view = await mount(options);
  try { await run(view); } finally { await view.dispose(); }
}

test("the line says nothing for 2s, Reconnecting… until 10s, then since when, and Connected for 2s", async () => {
  await withView({}, async (view) => {
    await view.lose(1_900);
    assertNoDomNode(view.line(), "a blip shows nothing");
    await view.lose(200);
    assert.equal(view.text(), "Reconnecting…");
    assertNoDomNode(view.button(), "nothing to do yet");
    await view.lose(8_000);
    assert.equal(view.text(), `Offline since ${formatClock(START)}`);
    assert.ok(view.button());
    await view.lose(120_000);
    assert.equal(view.text(), `Offline since ${formatClock(START)}`, "the first loss, not the last failed retry");
    await advance(30_000);
    await view.online();
    assert.equal(view.text(), "Connected");
    assertNoDomNode(view.button());
    await advance(2_000);
    assertNoDomNode(view.line());
    assert.deepEqual(view.announced, ["Reconnecting…", `Offline since ${formatClock(START)}`, "Connected", ""],
      "each change of state is announced once, and automatic retries never are");
  });
});

test("a blip that ends within 2s is never mentioned", async () => {
  await withView({}, async (view) => {
    await view.lose(1_000);
    await advance(900);
    await view.online();
    await advance(3_000);
    assertNoDomNode(view.line());
    assert.deepEqual(view.announced, []);
  });
});

test("Try Now starts one attempt, keeps focus while it is busy, and reports a failure once", async () => {
  await withView({}, async (view) => {
    await view.lose(11_000);
    view.button()!.focus();
    const before = view.sockets.length;
    await view.click();
    assert.equal(view.sockets.length, before + 1);
    assert.equal(view.text(), "Connecting…");
    assert.equal(view.button()!.getAttribute("aria-busy"), "true");
    assert.equal(view.button()!.getAttribute("aria-disabled"), "true");
    assert.ok(domWindow.document.activeElement === (view.button() as unknown), "focus stays on the button");
    await view.click();
    await advance(5_000);
    assert.equal(view.sockets.length, before + 1, "neither a second press nor the cancelled retry opens another");
    await view.fail();
    assert.equal(view.text(), "Still can't connect");
    assert.equal(view.button()!.getAttribute("aria-busy"), null);
    await advance(2_500);
    assert.equal(view.text(), `Offline since ${formatClock(START)}`);
    assert.deepEqual(view.announced.slice(-3), ["Connecting…", "Still can't connect", ""], "returning to Offline is not news");
  });
});

test("an unanswered attempt ends as a failure within 10s, each attempt with its own limit", async () => {
  await withView({}, async (view) => {
    await view.lose(11_000);
    await view.click();
    await advance(6_000);
    await view.fail();
    await view.click();
    await advance(9_900);
    assert.equal(view.text(), "Connecting…", "the first attempt's limit does not cut the second short");
    await advance(100);
    assert.equal(view.text(), "Still can't connect");
    assert.ok(view.latest().closed);
  });
});

test("Try Now adopts an automatic attempt that is already opening", async () => {
  await withView({}, async (view) => {
    await view.lose(11_000);
    for (let waited = 0; waited < 40_000 && view.conns.at(-1) !== "connecting"; waited += 250) await advance(250);
    const before = view.sockets.length;
    await view.click();
    assert.equal(view.sockets.length, before, "no second socket");
    assert.equal(view.text(), "Connecting…");
    await view.online();
    assert.equal(view.text(), "Connected");
  });
});

test("a pull before Offline is shown does not silence its first announcement", async () => {
  await withView({}, async (view) => {
    await view.lose(3_000);
    await act(async () => { view.pullNow(); });
    await view.fail();
    await view.lose(8_000);
    assert.equal(view.text(), `Offline since ${formatClock(START)}`);
    assert.deepEqual(view.announced, ["Reconnecting…", `Offline since ${formatClock(START)}`]);
  });
});

test("focus moves to the page title when Try Now leaves with it", async () => {
  await withView({}, async (view) => {
    await view.lose(11_000);
    view.button()!.focus();
    await view.click();
    await view.online();
    assert.equal(domWindow.document.activeElement?.id, "page-title");
  });
});

test("the line is silent while a banner speaks for the connection, and gives the developer hint in a development build only", async () => {
  await withView({ enabled: false }, async (view) => {
    await view.lose(11_000);
    assertNoDomNode(view.line());
    assert.deepEqual(view.announced, []);
  });
  await withView({}, async (view) => {
    await view.lose(11_000);
    assert.equal(view.line()!.getAttribute("title"), null);
  });
  await withView({ developmentBuild: true }, async (view) => {
    await view.lose(11_000);
    assert.match(view.line()!.title, /http:\/\/127\.0\.0\.1:4317.*pnpm dev/u);
  });
});

async function refresh(view: Awaited<ReturnType<typeof mount>>) {
  let refreshed: boolean | undefined;
  await act(async () => { void view.actions().refreshConnection().then((result) => { refreshed = result; }); });
  return () => refreshed;
}

test("a refresh replaces the connection, and succeeds once the new one has delivered everything", async () => {
  await withView({}, async (view) => {
    const old = view.sockets[0]!;
    const first = await refresh(view);
    assert.equal(old.closed, true);
    assert.equal(old.onclose, null, "nothing the old connection says counts any more");
    const second = await refresh(view);
    assert.equal(view.sockets.length, 2, "a second refresh joins the first");
    await view.online(view.latest(), { sessionsComplete: false });
    assert.equal(first(), undefined, "the rest of the inventory is still arriving");
    await view.push({ type: "session_snapshot_page", sessions: [], complete: true });
    assert.deepEqual([first(), second()], [true, true]);
    assert.deepEqual(view.conns, ["connecting", "online", "connecting", "online"], "pages see a reconnect");
    assertNoDomNode(view.line(), "too brief to mention");
  });
});

test("a refresh that gets no answer ends within 10s, and a later one starts afresh", async () => {
  await withView({}, async (view) => {
    const unanswered = await refresh(view);
    await advance(9_900);
    assert.equal(unanswered(), undefined);
    assert.equal(view.text(), "", "not known to be lost until it fails; the pull's row speaks meanwhile");
    await advance(100);
    assert.equal(unanswered(), false);
    assert.equal(view.conns.at(-1), "offline");
    assert.equal(view.sockets[1]!.closed, true);
    await advance(1_500);
    assert.equal(view.sockets.length, 3, "one automatic retry follows");
  });
  await withView({}, async (view) => {
    const partial = await refresh(view);
    await advance(6_000);
    await view.online(view.latest(), { sessionsComplete: false });
    await advance(6_000);
    await view.push({ type: "session_snapshot_page", sessions: [], complete: false });
    await advance(9_900);
    assert.equal(partial(), undefined, "a connection that is delivering may take its time");
    assert.equal(view.conns.at(-1), "online");
    await advance(100);
    assert.equal(partial(), false, "one that stalls midway is given up");
    assert.equal(view.conns.at(-1), "offline");
    await advance(1_500);
    await view.online();
    assert.equal(view.sockets.length, 3, "and one retry recovers it");
    const again = await refresh(view);
    await view.online();
    assert.equal(again(), true);
  });
  await withView({}, async (view) => {
    const refused = await refresh(view);
    await view.fail();
    assert.equal(refused(), false);
  });
});

test("pulling down past the threshold refreshes, waits for the new connection, and closes", async () => {
  await withView({}, async (view) => {
    const move = await view.drag(".content", 40, 0, { release: false });
    assert.equal(move.defaultPrevented, true, "the page does not scroll with the pull");
    assert.equal(view.pull()!.textContent, "Pull to Refresh");
    assert.ok(view.pull()!.previousElementSibling?.matches(".page-header"), "under the header");
    await view.touch("touchmove", view.query(".content"), [[100, 260]]);
    assert.equal(view.pull()!.textContent, "Release to Refresh");
    await view.touch("touchend", view.query(".content"), []);
    await advance(500);
    assert.equal(view.pull()!.textContent, "Refreshing…");
    await view.online();
    assert.equal(view.pull()!.textContent, "Updated just now");
    await advance(900 + 180);
    assertNoDomNode(view.pull());
    assert.deepEqual(view.announced, ["Refreshing…", "Updated just now", ""]);
  });
});

test("a pull waits out a slow inventory, and does not report a connection that is gone again", async () => {
  await withView({}, async (view) => {
    await view.drag(".content", 200);
    await advance(6_000);
    await view.online(view.latest(), { sessionsComplete: false });
    for (let page = 0; page < 3; page += 1) {
      await advance(6_000);
      assert.equal(view.pull()!.textContent, "Refreshing…");
      await view.push({ type: "session_snapshot_page", sessions: [], complete: page === 2 });
    }
    await advance(0);
    assert.equal(view.pull()!.textContent, "Updated just now");
  });
  await withView({}, async (view) => {
    await view.drag(".content", 200);
    await view.online();
    await view.fail(view.latest(), 1013);
    await advance(500);
    assert.equal(view.pull()!.textContent, "Couldn't refresh");
  });
});

test("while disconnected a pull reconnects and reports how that went", async () => {
  await withView({}, async (view) => {
    await view.lose(11_000);
    const before = view.sockets.length;
    await view.drag(".content", 40, 0, { release: false });
    assert.equal(view.pull()!.textContent, "Pull to Reconnect");
    await view.touch("touchmove", view.query(".content"), [[100, 260]]);
    assert.equal(view.pull()!.textContent, "Release to Reconnect");
    await view.touch("touchend", view.query(".content"), []);
    assert.equal(view.sockets.length, before + 1);
    assert.equal(view.text(), "Connecting…");
    await view.fail();
    await advance(500);
    assert.equal(view.pull()!.textContent, "Still can't connect");
    await advance(1_600 + 180);
    assertNoDomNode(view.pull());

    await view.drag(".content", 200);
    await view.online();
    await advance(500);
    assert.equal(view.pull()!.textContent, "Connected");
  });
});

test("only a deliberate downward pull from the top of a page refreshes", async () => {
  await withView({}, async (view) => {
    const none = async (why: string) => {
      await advance(1_000);
      assert.equal(view.sockets.length, 1, why);
      assertNoDomNode(view.pull(), why);
    };
    await view.drag(".content", 60);
    await none("too short");
    await view.drag(".content", 200, 220);
    await none("mainly horizontal");
    await view.drag(".content", -200);
    await none("upwards");
    await view.drag("input", 200);
    await none("in a text field");
    await view.drag(".preview", 200);
    await none("in an open session");

    view.query(".scroller").scrollTop = 30;
    assert.equal((await view.drag(".content", 200)).defaultPrevented, false, "normal scrolling is left alone");
    await none("away from the top");
    view.query(".scroller").scrollTop = 0;

    const target = view.query(".content");
    await view.touch("touchstart", target, [[100, 100]]);
    await view.touch("touchmove", target, [[100, 300]]);
    await view.touch("touchstart", target, [[100, 300], [200, 300]]);
    await view.touch("touchmove", target, [[100, 320], [200, 320]]);
    await view.touch("touchend", target, []);
    await none("two fingers");

    await view.touch("touchstart", target, [[100, 100]]);
    await view.touch("touchmove", target, [[100, 300]]);
    await view.touch("touchend", target, [[200, 800]]);
    await none("another finger still down outside the page");

    await view.touch("touchstart", target, [[100, 100]]);
    await view.touch("touchmove", target, [[100, 300]]);
    await view.touch("touchstart", domWindow.document.body as unknown as Element, [[100, 300], [200, 800]]);
    await view.touch("touchend", domWindow.document.body as unknown as Element, [[100, 300]]);
    await view.touch("touchend", target, []);
    await none("another finger that tapped outside the page");

    await view.drag(".outside", 200);
    await none("outside the page");

    const tabs = view.query(".tabs");
    Object.defineProperties(tabs, { scrollWidth: { value: 600 }, clientWidth: { value: 300 } });
    await view.touch("touchstart", tabs, [[100, 100]]);
    assert.equal((await view.touch("touchmove", tabs, [[100, 101]])).defaultPrevented, false);
    await view.touch("touchmove", tabs, [[300, 101]]);
    await view.touch("touchend", tabs, []);
    await none("a sideways swipe that starts a pixel downwards");

    await view.touch("touchstart", target, [[100, 100]]);
    await view.touch("touchmove", target, [[100, 300]]);
    await view.touch("touchmove", target, [[100, 110]]);
    await view.touch("touchend", target, []);
    await none("pushed back up");

    view.query(".session-detail").classList.replace("collapsed", "expanded");
    await view.drag(".content", 200);
    await none("beside an open session");
  });
});
