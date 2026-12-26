import assert from "node:assert/strict";
import { test } from "node:test";
import { fireDomEvent } from "./test-dom-events.js";
import React, { act, useCallback, useLayoutEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { Window } from "happy-dom";
import type { SessionView, UiSnapshotMessage } from "@wollipog/protocol";
import { ApiError, type ApiClient } from "../api.js";
import {
  answered,
  archivedWaitingSession,
  ATTENTION_FIXTURE_NOW,
  ATTENTION_IDS,
  ATTENTION_OFFLINE_RUNNER,
  ATTENTION_TITLES,
  attentionFixture,
  attentionReminders,
  urgentArrival,
} from "../e2e/palette-attention-fixture.js";
import { archivedSessionIdFixture, SESSION_IDS, sessionIdFixture } from "../e2e/session-id-fixture.js";
import { DEVICE_TOKEN_CHANGED_EVENT, storeDeviceToken } from "../device-token.js";
import { ApiProvider } from "../api-context.js";
import type { View, ViewNavigation } from "../navigation.js";
import { StoreProvider, useStoreActions, useStoreSelector } from "../store.js";
import { UI_SOCKET_OPEN, type UiConnectionRuntime, type UiSocket } from "../ui-transport.js";
import { installDomTestCleanup } from "../dom-test-cleanup.js";
import { assertNoDomNode } from "../dom-test-assertions.js";
import { getRailPreferences, resetRailPreferencesForTest, setRailViewHidden } from "../rail-preferences.js";
import { SESSION_PIN_KEY } from "../pins.js";
import { RECENT_SESSIONS_KEY } from "../recent-sessions.js";
import { saveInstanceStorageValue } from "../instance-storage.js";
import { shortcutDisplay } from "../shortcuts.js";
import { CommandPalette, useSearchShortcut } from "./CommandPalette.js";
import { PALETTE_CATALOG_MAX_AGE_MS } from "../palette-catalog.js";
import { takePrimedSessionDetail } from "../session-open-prefetch.js";
import { AppBarSearchProvider, DetailBar, PageHeader } from "./PageHeader.js";
import { Rail } from "./Rail.js";
import { useIsMobile } from "./useIsMobile.js";

/**
 * The command palette in the DOM (#1978): each trigger gets focus back when the palette closes,
 * and the sections, the searching row, the short-query hint and the no-results sentence render as
 * the issue specifies. The section model itself is palette.test.ts.
 */

const domWindow = new Window({ url: "http://localhost/", width: 1440, height: 900 });
const { cleanup } = installDomTestCleanup(domWindow, {
  reset: () => {
    domWindow.localStorage.clear();
    resetRailPreferencesForTest();
  },
});
for (const [name, value] of Object.entries({
  window: domWindow,
  document: domWindow.document,
  navigator: domWindow.navigator,
  localStorage: domWindow.localStorage,
  HTMLElement: domWindow.HTMLElement,
  HTMLButtonElement: domWindow.HTMLButtonElement,
  HTMLInputElement: domWindow.HTMLInputElement,
  KeyboardEvent: domWindow.KeyboardEvent,
  Event: domWindow.Event,
  Element: domWindow.Element,
  Node: domWindow.Node,
  React,
  IS_REACT_ACT_ENVIRONMENT: true,
})) Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });

class FakeSocket implements UiSocket {
  readonly readyState = UI_SOCKET_OPEN;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  readonly sent: string[] = [];
  send(data: string) { this.sent.push(data); }
  close() {}
  push(message: UiSnapshotMessage) { this.onmessage?.({ data: JSON.stringify(message) }); }
}

function session(id: string, title: string, over: Partial<SessionView> = {}): SessionView {
  return {
    id, runnerId: "runner-1", workspaceId: "w", workspaceName: "repo", agentId: "claude", agentName: "Claude Code",
    title, status: "idle", column: "review", archived: false, createdAt: 1, updatedAt: 1, pendingApproval: null,
    driver: "claude-code", ...over,
  } as unknown as SessionView;
}

const SESSIONS = [
  session("s-login", "Fix the login bug", { updatedAt: 3 }),
  session("s-docs", "Write the docs", { updatedAt: 2 }),
  session("s-other", "Other work", { updatedAt: 1 }),
];

const snapshot = (sessions: SessionView[], over: object = {}) => ({
  type: "snapshot",
  capabilities: { sessionSubscriptionsV2: false, boundedDelivery: false, paginatedSessionHistory: false, projects: true },
  runners: [], boxes: [], projects: [], sessions, ...over,
}) as unknown as UiSnapshotMessage;

interface SearchCall {
  query: string;
  resolve: (results: { sessionId: string; snippet: string; title: string }[]) => void;
  reject: (error: Error) => void;
}

interface LookupCall {
  id: string;
  found: (session: SessionView) => void;
  fail: (error: Error) => void;
}

let sequence = 0;

async function mount(options: {
  view?: View;
  appBarSearchOnPhoneOnly?: boolean;
  catalog?: () => Promise<{ sessions: SessionView[] }>;
  /** Called as the palette's first commit lands, before any passive effect runs. */
  onOpenCommitted?: () => void;
  /** Called in every commit that renders the palette, once its DOM is updated. */
  onPaletteCommit?: () => void;
  /** What the store's inventory holds. */
  sessions?: SessionView[];
  /** More of the first snapshot: runners, reminders. */
  snapshotOver?: object;
  /** False leaves the store without its first inventory. */
  snapshot?: boolean;
  /** The query the palette opens with, as Sessions' Search Transcripts passes it (#2200). */
  initialQuery?: string;
  /** Given, the palette can open the Keyboard Shortcuts reference; each opening records its return target. */
  shortcutsOpened?: Array<HTMLElement | null>;
  /** Under Strict Mode, as the development app renders. */
  strict?: boolean;
} = {}) {
  const container = domWindow.document.createElement("div") as unknown as HTMLDivElement;
  domWindow.document.body.append(container as never);
  const root = createRoot(container);
  const socket = new FakeSocket();
  sequence += 1;
  const connection: UiConnectionRuntime = {
    instanceId: `palette-${sequence}`,
    runtimeKey: `palette-${sequence}:1`,
    createSocket: () => socket,
    onCredentialChange(listener) {
      domWindow.addEventListener(DEVICE_TOKEN_CHANGED_EVENT, listener as never);
      return () => domWindow.removeEventListener(DEVICE_TOKEN_CHANGED_EVENT, listener as never);
    },
    close() {},
  };
  const navigation: ViewNavigation = { current: () => options.view ?? { name: "inbox" }, push() {}, listen: () => () => {} };
  const searches: SearchCall[] = [];
  const lookups: LookupCall[] = [];
  const calls: string[] = [];
  const answers: Record<string, unknown> = {
    session: (id: string) => new Promise((resolve, reject) => {
      lookups.push({ id, found: (session) => resolve({ session }), fail: reject });
    }),
    listAllSessions: options.catalog ?? (async () => ({ sessions: SESSIONS })),
    search: (query: string) => new Promise((resolve, reject) => {
      searches.push({ query, resolve: (results) => resolve({ results }), reject });
    }),
  };
  // Every request the shell or the palette makes, by the client method it uses.
  const client = new Proxy(answers, {
    get(target, name, receiver) {
      const method = Reflect.get(target, name, receiver) as unknown;
      if (typeof method !== "function") return method;
      return (...args: unknown[]) => { calls.push(String(name)); return (method as (...args: unknown[]) => unknown)(...args); };
    },
  }) as unknown as ApiClient;
  let currentView: View | null = null;
  let dispatch!: ReturnType<typeof useStoreActions>["dispatch"];
  let storedSessions: ReadonlyMap<string, SessionView> | null = null;
  function ViewProbe() {
    dispatch = useStoreActions().dispatch;
    currentView = useStoreSelector((state) => state.view);
    storedSessions = useStoreSelector((state) => state.sessions);
    return null;
  }
  function Harness() {
    const [open, setOpen] = useState(false);
    useLayoutEffect(() => { if (open) options.onOpenCommitted?.(); }, [open]);
    const openPalette = useCallback(() => setOpen(true), []);
    const toggle = useCallback(() => setOpen((value) => !value), []);
    useSearchShortcut(toggle);
    // As in App: the app bar's Search exists only at 760px and below.
    const isMobile = useIsMobile();
    const appBarSearch = options.appBarSearchOnPhoneOnly && !isMobile ? undefined : openPalette;
    return (
      <>
        <Rail
          view={{ name: "inbox" }}
          blockedCount={0}
          onNavigate={() => {}}
          onSearch={openPalette}
        />
        <AppBarSearchProvider onSearch={appBarSearch}>
          <div className="page-app-bar"><PageHeader title="Projects" /></div>
          <div className="entity-app-bar"><DetailBar title="A Pod" backLabel="Back to Pods" onBack={() => {}} /></div>
        </AppBarSearchProvider>
        <input aria-label="Elsewhere" />
        <ViewProbe />
        {open && (
          <React.Profiler id="palette" onRender={() => options.onPaletteCommit?.()}>
            <CommandPalette
              initialQuery={options.initialQuery}
              onClose={() => setOpen(false)}
              onOpenShortcuts={options.shortcutsOpened ? (returnFocus) => options.shortcutsOpened!.push(returnFocus) : undefined}
            />
          </React.Profiler>
        )}
      </>
    );
  }
  const Mode = options.strict ? React.StrictMode : React.Fragment;
  await act(async () => {
    root.render(
      <Mode>
        <ApiProvider client={client}>
          <StoreProvider connection={connection} navigation={navigation}>
            <Harness />
          </StoreProvider>
        </ApiProvider>
      </Mode>,
    );
  });
  if (options.snapshot !== false) await act(async () => {
    socket.push(snapshot(options.sessions ?? SESSIONS, options.snapshotOver));
  });
  cleanup(async () => {
    await act(async () => root.unmount());
    container.remove();
  });
  const doc = domWindow.document as unknown as Document;
  return {
    doc,
    client,
    socket,
    dispatch: (action: Parameters<typeof dispatch>[0]) => dispatch(action),
    stored: (id: string) => storedSessions?.get(id),
    storedAll: () => storedSessions,
    calls,
    searches,
    lookups,
    view: () => currentView,
    palette: () => doc.querySelector<HTMLElement>('[role="dialog"][aria-label="Search"]'),
    input: () => doc.querySelector<HTMLInputElement>(".palette-input")!,
    /** The status after the results; the one before them speaks for a session ID (#4240). */
    transcriptStatus: () => doc.querySelector<HTMLElement>('.palette [role="listbox"] + [role="status"]')!,
    sections: () => [...doc.querySelectorAll<HTMLElement>('.palette [role="group"]')].map((group) => [
      doc.getElementById(group.getAttribute("aria-labelledby")!)!.textContent,
      [...group.querySelectorAll('[role="option"] .palette-label')].map((label) => label.textContent),
    ]),
    type: async (value: string) => {
      const input = doc.querySelector<HTMLInputElement>(".palette-input")!;
      await act(async () => { fireDomEvent.change(input, { target: { value } }); });
    },
    key: async (target: Element, key: string, init: { ctrlKey?: boolean; shiftKey?: boolean; altKey?: boolean; metaKey?: boolean; code?: string } = {}) => {
      await act(async () => {
        target.dispatchEvent(new domWindow.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init }) as never);
      });
    },
  };
}

/** Wait out the palette's restore timer (a zero-delay timeout after it unmounts). */
async function settle(ms = 0) {
  // On the window's own timer queue, so it runs after the palette's zero-delay restore timer.
  await act(async () => { await new Promise((resolve) => domWindow.setTimeout(resolve, ms)); });
}

test("closing the palette returns focus to whichever trigger opened it", async () => {
  const ui = await mount();
  const triggers: Array<[string, () => HTMLElement]> = [
    ["the rail's Search item", () => ui.doc.querySelector<HTMLElement>('.app-rail [aria-label="Search"]')!],
    ["a destination's app bar Search icon", () => ui.doc.querySelector<HTMLElement>('.page-app-bar [aria-label="Search"]')!],
    ["an entity page's app bar Search icon", () => ui.doc.querySelector<HTMLElement>('.entity-app-bar [aria-label="Search"]')!],
  ];
  for (const [name, trigger] of triggers) {
    await act(async () => { trigger().click(); });
    assert.ok(ui.palette(), `${name} opens the palette`);
    assert.equal(ui.doc.activeElement, ui.input(), "the search field takes focus");
    await ui.key(ui.input(), "Escape");
    assertNoDomNode(ui.palette(), "Escape closes it");
    await settle();
    assert.equal(ui.doc.activeElement, trigger(), `focus is back on ${name}`);
  }

  // Ctrl+K from wherever focus is, and Ctrl+K again to close.
  const elsewhere = ui.doc.querySelector<HTMLElement>('input[aria-label="Elsewhere"]')!;
  await act(async () => { elsewhere.focus(); });
  await ui.key(elsewhere, "k", { ctrlKey: true });
  assert.ok(ui.palette(), "Ctrl+K opens the palette");
  await ui.key(ui.input(), "k", { ctrlKey: true });
  assertNoDomNode(ui.palette(), "Ctrl+K closes it again");
  await settle();
  assert.equal(ui.doc.activeElement, elsewhere, "focus is back where Ctrl+K was pressed");
});

test("an empty query shows Recent, Go To and Actions; arrows move across sections", async () => {
  saveInstanceStorageValue(RECENT_SESSIONS_KEY, JSON.stringify(["s-other", "s-login"]));
  setRailViewHidden("usage", true);
  const ui = await mount();
  await ui.key(ui.doc.body, "k", { ctrlKey: true });
  const [recent, goTo, actions] = ui.sections();
  assert.deepEqual(recent, ["Recent", ["Other work", "Fix the login bug"]]);
  assert.equal(goTo![0], "Go To");
  assert.deepEqual((goTo![1] as string[]).slice(0, 3), ["Sessions", "Assistants", "Automations"]);
  assert.ok((goTo![1] as string[]).includes("Appearance"), "Settings sections are named by themselves");
  assert.ok(!(goTo![1] as string[]).includes("Usage and Cost"), "a hidden destination is not listed");
  assert.deepEqual(actions, ["Actions", ["Switch to Board View", "Show Navigation Labels"]]);
  const appearance = [...ui.doc.querySelectorAll<HTMLElement>('[role="option"]')]
    .find((option) => option.querySelector(".palette-label")?.textContent === "Appearance")!;
  assert.equal(appearance.querySelector(".palette-detail")?.textContent, "Settings");
  const sessions = [...ui.doc.querySelectorAll<HTMLElement>('[role="option"]')]
    .find((option) => option.querySelector(".palette-label")?.textContent === "Sessions")!;
  assert.equal(sessions.querySelector("kbd")?.textContent, "1", "a destination shows its digit");
  assert.equal(ui.doc.querySelectorAll(".palette-kind").length, 0);
  const recentRow = [...ui.doc.querySelectorAll<HTMLElement>('[role="option"]')]
    .find((option) => option.querySelector(".palette-label")?.textContent === "Other work")!;
  const time = recentRow.querySelector(".palette-line > time.palette-time");
  assert.equal(time?.getAttribute("dateTime"), new Date(1).toISOString(), "a Recent row trails line 1 with its last activity");
  assert.match(time?.textContent ?? "", / ago$/);
  assertNoDomNode(sessions.querySelector(".palette-time"), "a destination has no time");
  assert.equal(ui.doc.querySelector(".palette-bar > kbd.palette-esc")?.textContent, "Esc", "the field ends with the key that closes it");
  assert.equal(ui.doc.querySelector(".palette-foot-note")?.textContent, "Transcripts are searched from 3 characters.",
    "an empty query says when transcript search starts");

  // The active row walks from Recent into Go To with one listbox's aria-activedescendant.
  const active = () => ui.doc.getElementById(ui.input().getAttribute("aria-activedescendant")!)!;
  assert.equal(active().querySelector(".palette-label")?.textContent, "Other work");
  await ui.key(ui.input(), "ArrowDown");
  await ui.key(ui.input(), "ArrowDown");
  assert.equal(active().querySelector(".palette-label")?.textContent, "Sessions");
  assert.equal(active().getAttribute("aria-selected"), "true");
  assert.equal(ui.doc.querySelectorAll('[role="listbox"]').length, 1, "one listbox holds every section");
});

test("Show Navigation Labels turns the labelled rail on through the one preference writer", async () => {
  const ui = await mount();
  assert.equal(getRailPreferences().labels, false);
  await ui.key(ui.doc.body, "k", { ctrlKey: true });
  await ui.type("navigation labels");
  assert.deepEqual(ui.sections(), [["Actions", ["Show Navigation Labels"]]]);
  await ui.key(ui.input(), "Enter");
  assertNoDomNode(ui.palette());
  assert.equal(getRailPreferences().labels, true);
  await ui.key(ui.doc.body, "k", { ctrlKey: true });
  await ui.type("navigation labels");
  assert.deepEqual(ui.sections(), [["Actions", ["Hide Navigation Labels"]]], "the action names the state it switches to");
});

test("Keyboard Shortcuts opens the reference in the palette's place, and Settings has no Keyboard section (#3023)", async () => {
  const shortcutsOpened: Array<HTMLElement | null> = [];
  const ui = await mount({ shortcutsOpened });
  const opener = ui.doc.querySelector<HTMLElement>('[aria-label="Elsewhere"]')!;
  await act(async () => opener.focus());
  await ui.key(ui.doc.body, "k", { ctrlKey: true });
  const goTo = ui.sections().find(([label]) => label === "Go To")![1] as string[];
  assert.ok(!goTo.includes("Keyboard"), "the folded section is not a destination");
  await ui.type("keyboard");
  assert.deepEqual(ui.sections(), [["Actions", ["Keyboard Shortcuts"]]]);
  const option = ui.doc.querySelector<HTMLElement>('[role="option"]')!;
  assert.equal(option.querySelector("kbd")?.textContent, shortcutDisplay("shortcut-reference"), "with the key that opens it anywhere");
  await ui.key(ui.input(), "Enter");
  assertNoDomNode(ui.palette());
  assert.deepEqual(shortcutsOpened, [opener], "closing the reference returns to what had focus before the palette");
});

test("at 760px and below the palette does not offer Keyboard Shortcuts", async () => {
  await act(async () => { domWindow.happyDOM.setViewport({ width: 390, height: 844 }); });
  try {
    const ui = await mount({ shortcutsOpened: [] });
    await act(async () => { ui.doc.querySelector<HTMLElement>('.page-app-bar [aria-label="Search"]')!.click(); });
    await ui.type("keyboard");
    assert.equal(ui.sections().some(([, labels]) => (labels as string[]).includes("Keyboard Shortcuts")), false);
  } finally {
    await act(async () => { domWindow.happyDOM.setViewport({ width: 1440, height: 900 }); });
  }
});

test("transcript search: a hint under three characters, a searching row, and earlier hits kept until replaced", async () => {
  const ui = await mount();
  await ui.key(ui.doc.body, "k", { ctrlKey: true });
  await ui.type("lo");
  assert.match(ui.transcriptStatus().textContent!, /Type 3 or more characters to search transcripts\./);
  assertNoDomNode(ui.doc.querySelector(".palette-foot-note"), "the hint row replaces the footer's empty-query note");
  assert.deepEqual(ui.sections(), [["Sessions", ["Fix the login bug"]]]);
  assertNoDomNode(ui.doc.querySelector(".palette-time"), "a title match has no time");

  await ui.type("login");
  assert.match(ui.transcriptStatus().textContent!, /Searching transcripts…/);
  await settle(250);
  assert.equal(ui.searches.at(-1)?.query, "login");
  await act(async () => {
    ui.searches.at(-1)!.resolve([
      { sessionId: "s-login", title: "Fix the login bug", snippet: "the ⟪login⟫ form" },
      { sessionId: "s-docs", title: "Write the docs", snippet: "…t document the ⟪login⟫ flow" },
    ]);
  });
  assert.deepEqual(ui.sections(), [["Sessions", ["Fix the login bug"]], ["In Transcripts", ["Write the docs"]]]);
  assert.equal(ui.doc.querySelector(".palette-snippet")?.textContent, "the login form",
    "the title match carries its transcript hit as a third line instead of a second row");
  assert.equal(ui.doc.querySelectorAll(".palette-snippet")[1]?.textContent, "…document the login flow",
    "a snippet starts on a word");
  assert.doesNotMatch(ui.transcriptStatus().textContent!, /Searching/);

  await ui.type("login form");
  assert.match(ui.transcriptStatus().textContent!, /Searching transcripts…/);
  assert.deepEqual(ui.sections(), [["In Transcripts", ["Fix the login bug", "Write the docs"]]],
    "the earlier hits stay until new ones arrive, rather than clearing on every keystroke");
  await settle(250);
  await act(async () => {
    ui.searches.at(-1)!.resolve([{ sessionId: "s-other", title: "Other work", snippet: "the ⟪login⟫ ⟪form⟫" }]);
  });
  assert.deepEqual(ui.sections(), [["In Transcripts", ["Other work"]]], "and are replaced when they do");
});

test("a palette opened with a query searches it at once, with the caret after it (#2200)", async () => {
  const ui = await mount({ initialQuery: "login" });
  await ui.key(ui.doc.body, "k", { ctrlKey: true });
  const input = ui.input();
  assert.equal(input.value, "login");
  assert.equal(ui.doc.activeElement, input);
  assert.equal(input.selectionStart, 5, "the caret follows the query, to refine it");
  assert.match(ui.transcriptStatus().textContent!, /Searching transcripts…/);
  await settle(250);
  assert.equal(ui.searches.at(-1)?.query, "login");
});

test("no results: the sentence, Clear Search and Search Archived Sessions", async () => {
  const ui = await mount();
  await ui.key(ui.doc.body, "k", { ctrlKey: true });
  await ui.type("zzzz");
  await settle(250);
  await act(async () => { ui.searches.at(-1)!.resolve([]); });
  const empty = ui.doc.querySelector<HTMLElement>(".palette-empty")!;
  assert.equal(empty.querySelector("p")?.textContent, "No sessions, transcripts or pages match “zzzz”.");
  const [clear, archive] = [...empty.querySelectorAll<HTMLButtonElement>("button")];
  assert.equal(clear?.textContent, "Clear Search");
  assert.equal(archive?.textContent, "Search Archived Sessions");
  await act(async () => { clear!.click(); });
  assert.equal(ui.input().value, "");
  assert.equal(ui.doc.activeElement, ui.input());

  await ui.type("zzzz");
  await settle(250);
  await act(async () => { ui.searches.at(-1)!.resolve([]); });
  await act(async () => { ui.doc.querySelectorAll<HTMLButtonElement>(".palette-empty button")[1]!.click(); });
  assertNoDomNode(ui.palette());
  const view = ui.view();
  assert.ok(view);
  assert.equal(view.name, "archived");
  assert.equal(view.name === "archived" ? view.archiveSearch : undefined, "zzzz", "Archived Sessions opens searching for the same words");
});

test("at 760px and below: Cancel closes, and the labelled rail is not offered", async () => {
  await act(async () => { domWindow.happyDOM.setViewport({ width: 390, height: 844 }); });
  try {
    const ui = await mount();
    await act(async () => { ui.doc.querySelector<HTMLElement>('.page-app-bar [aria-label="Search"]')!.click(); });
    const actions = ui.sections().find(([label]) => label === "Actions");
    assert.deepEqual(actions, ["Actions", ["Switch to Board View"]]);
    const sessions = [...ui.doc.querySelectorAll<HTMLElement>('[role="option"]')]
      .find((option) => option.querySelector(".palette-label")?.textContent === "Sessions")!;
    assertNoDomNode(sessions.querySelector("kbd"), "a phone has no digit shortcuts to show");
    const cancel = [...ui.doc.querySelectorAll<HTMLButtonElement>(".palette button")].find((button) => button.textContent === "Cancel")!;
    await act(async () => { cancel.click(); });
    assertNoDomNode(ui.palette());
  } finally {
    await act(async () => { domWindow.happyDOM.setViewport({ width: 1440, height: 900 }); });
  }
});

test("crossing 760px with Cancel focused keeps focus in the palette, so Escape still closes it", async () => {
  await act(async () => { domWindow.happyDOM.setViewport({ width: 390, height: 844 }); });
  try {
    const ui = await mount({ appBarSearchOnPhoneOnly: true });
    await act(async () => { ui.doc.querySelector<HTMLElement>('.page-app-bar [aria-label="Search"]')!.click(); });
    const cancel = [...ui.doc.querySelectorAll<HTMLButtonElement>(".palette button")].find((button) => button.textContent === "Cancel")!;
    await act(async () => { cancel.focus(); });
    await act(async () => { domWindow.happyDOM.setViewport({ width: 1440, height: 900 }); });
    assert.ok(ui.doc.activeElement === ui.input(), `Cancel went with the phone layout, so focus moves to the field (found ${ui.doc.activeElement?.tagName})`);
    await ui.key(ui.input(), "Escape");
    assertNoDomNode(ui.palette(), "Escape still reaches the palette");
  } finally {
    await act(async () => { domWindow.happyDOM.setViewport({ width: 1440, height: 900 }); });
  }
});

test("a late catalog that replaces the no-results actions keeps focus in the palette", async () => {
  let deliver!: (value: { sessions: SessionView[] }) => void;
  const ui = await mount({ catalog: () => new Promise((resolve) => { deliver = resolve; }) });
  await ui.key(ui.doc.body, "k", { ctrlKey: true });
  await ui.type("zq");
  const archive = ui.doc.querySelectorAll<HTMLButtonElement>(".palette-empty button")[1]!;
  assert.equal(archive.textContent, "Search Archived Sessions");
  await act(async () => { archive.focus(); });
  // The archive holds a session the live list did not, so the no-results block goes away.
  await act(async () => { deliver({ sessions: [...SESSIONS, session("s-zq", "Zq notes", { archived: true })] }); });
  assertNoDomNode(ui.doc.querySelector(".palette-empty"), "the match replaced the no-results actions");
  assert.ok(ui.doc.activeElement === ui.input(), `focus is back on the field (found ${ui.doc.activeElement?.tagName})`);
  await ui.key(ui.input(), "Escape");
  assertNoDomNode(ui.palette(), "Escape still reaches the palette");
});

test("a field blurred on purpose stays blurred when results arrive (Android Back closes the keyboard)", async () => {
  const ui = await mount();
  await ui.key(ui.doc.body, "k", { ctrlKey: true });
  await ui.type("login");
  await settle(250);
  // mobile-viewport.ts blurs the field when the keyboard is dismissed without one.
  await act(async () => { ui.input().blur(); });
  await act(async () => {
    ui.searches.at(-1)!.resolve([{ sessionId: "s-docs", title: "Write the docs", snippet: "the ⟪login⟫ flow" }]);
  });
  assert.ok(ui.palette(), "the palette is still open");
  assert.ok(ui.doc.activeElement !== ui.input(), "focusing the field again would reopen the keyboard");
});

test("returning to a query already answered searches again, keeping its hits and showing Searching", async () => {
  const ui = await mount();
  await ui.key(ui.doc.body, "k", { ctrlKey: true });
  await ui.type("login");
  await settle(250);
  await act(async () => { ui.searches.at(-1)!.resolve([{ sessionId: "s-docs", title: "Write the docs", snippet: "the ⟪login⟫ flow" }]); });
  await ui.type("loginx");
  await ui.type("login");
  assert.match(ui.transcriptStatus().textContent!, /Searching transcripts…/,
    "pending from the first frame of the returned query");
  assert.deepEqual(ui.sections()[1], ["In Transcripts", ["Write the docs"]], "the earlier hits stay meanwhile");
  await settle(250);
  assert.deepEqual(ui.searches.map((call) => call.query), ["login", "login"]);
  assert.match(ui.transcriptStatus().textContent!, /Searching transcripts…/,
    "still pending while the request is out");
  await act(async () => { ui.searches.at(-1)!.resolve([{ sessionId: "s-docs", title: "Write the docs", snippet: "the ⟪login⟫ flow" }]); });
  assert.doesNotMatch(ui.transcriptStatus().textContent!, /Searching/);
});

test("a failed transcript search is asked again when its query returns, and shows Searching meanwhile", async () => {
  const ui = await mount();
  await ui.key(ui.doc.body, "k", { ctrlKey: true });
  await ui.type("zzzz");
  await settle(250);
  await act(async () => { ui.searches.at(-1)!.reject(new Error("offline")); });
  assert.doesNotMatch(ui.transcriptStatus().textContent!, /Searching/,
    "a failure ends the Searching row");
  assert.ok(ui.doc.querySelector(".palette-empty"), "and no results is the answer shown");
  await ui.type("zzzzx");
  await ui.type("zzzz");
  await settle(250);
  assert.deepEqual(ui.searches.map((call) => call.query), ["zzzz", "zzzz"],
    "a failure is not an answer, so the restored query searches again");
  assert.match(ui.transcriptStatus().textContent!, /Searching transcripts…/);
  assertNoDomNode(ui.doc.querySelector(".palette-empty"), "no results is not claimed while the retry is out");
  await act(async () => { ui.searches.at(-1)!.reject(new Error("offline again")); });
  assert.doesNotMatch(ui.transcriptStatus().textContent!, /Searching/,
    "the spinner does not run on after the retry fails");
});

// Last in the file on purpose: five tests above end with the palette open after a query, which
// left a zero-delay window timer pending when the shared cleanup aborted the window. That used to
// kill every later zero-delay timer in this file, so this test's `settle()` hung (#2113).
test("closing the palette after its phone opener was removed across 760px returns focus to the page title", async () => {
  await act(async () => { domWindow.happyDOM.setViewport({ width: 390, height: 844 }); });
  try {
    const ui = await mount({ appBarSearchOnPhoneOnly: true });
    await act(async () => { ui.doc.querySelector<HTMLElement>('.page-app-bar [aria-label="Search"]')!.click(); });
    assert.ok(ui.palette(), "the phone app bar's Search opens the palette");
    await act(async () => { domWindow.happyDOM.setViewport({ width: 1440, height: 900 }); });
    assertNoDomNode(ui.doc.querySelector('.page-app-bar [aria-label="Search"]'), "the opener went with the phone layout");
    await ui.key(ui.input(), "Escape");
    assertNoDomNode(ui.palette(), "Escape closes the palette");
    await settle();
    const title = ui.doc.querySelector<HTMLElement>(".page-app-bar #page-title")!;
    assert.ok(ui.doc.activeElement === title, `focus is on the page title, not <body> (found ${ui.doc.activeElement?.tagName})`);
  } finally {
    await act(async () => { domWindow.happyDOM.setViewport({ width: 1440, height: 900 }); });
  }
});

test("a credential change closes the palette, and nothing it read is shown to the next person", async () => {
  storeDeviceToken("first-person-token-0001");
  const reads: Array<(value: { sessions: SessionView[] }) => void> = [];
  const h = await mount({ catalog: () => new Promise((resolve) => { reads.push(resolve); }) });
  const answer = (index: number, title: string) => act(async () => {
    reads[index]!({ sessions: [...SESSIONS, session(`s-${index}`, title, { archived: true })] });
  });
  const pair = (token: string) => act(async () => {
    storeDeviceToken(token);
    domWindow.dispatchEvent(new domWindow.Event(DEVICE_TOKEN_CHANGED_EVENT));
  });
  const text = () => h.palette()?.textContent ?? "";
  const open = async () => {
    await h.key(h.doc.body, "k", { ctrlKey: true });
    await h.type("quarterly");
  };
  await act(async () => {
    h.socket.push({ type: "session_upsert", session: session("s-private", "Private quarterly budget") } as never);
  });
  await open();
  await answer(0, "First quarterly plan");
  await settle(250);
  await act(async () => { h.searches[0]!.resolve([{ sessionId: "s-x", snippet: "secret ⟪quarterly⟫", title: "Notes" }]); });
  for (const title of [/First quarterly plan/, /Private quarterly budget/, /secret quarterly/]) assert.match(text(), title);

  // At once: no snapshot for the new person has arrived.
  await pair("second-person-token-002");
  assertNoDomNode(h.palette());
  await act(async () => { h.socket.push(snapshot(SESSIONS)); });
  await open();
  assert.equal(reads.length, 2, "the next open reads again as the new person");
  assert.doesNotMatch(text(), /First quarterly plan|Private quarterly budget|secret/);

  // The credential changes again before that read answers. Its answer arrives before this tab hears.
  storeDeviceToken("third-person-token-0003");
  await answer(1, "Second quarterly plan");
  assert.doesNotMatch(text(), /Second quarterly plan/);
  await pair("third-person-token-0003");
  assertNoDomNode(h.palette());
  await open();
  await answer(2, "Third quarterly plan");
  assert.match(text(), /Third quarterly plan/);
});

for (const [where, view] of [["Sessions", { name: "inbox" }], ["that session's own page", { name: "session", id: "s-private" }]] as const) {
  test(`a palette opened after pairing again, from ${where}, lists nothing the store holds from before (#5362)`, async () => {
    storeDeviceToken("first-person-token-0001");
    saveInstanceStorageValue(RECENT_SESSIONS_KEY, JSON.stringify(["s-login"]));
    const asked = (over: Partial<SessionView>) => session("s-private", "Private quarterly budget", { ...over, status: "input_required" });
    const reads: Array<(value: { sessions: SessionView[] }) => void> = [];
    const h = await mount({ view, sessions: [...SESSIONS, asked({})], catalog: () => new Promise((resolve) => { reads.push(resolve); }) });
    const text = () => h.palette()?.textContent ?? "";
    const open = () => h.key(h.doc.body, "k", { ctrlKey: true });
    const absent = async (when: string) => {
      assert.ok(h.palette(), when);
      assert.doesNotMatch(text(), /Private quarterly budget/, when);
      await h.type("quarterly");
      assert.doesNotMatch(text(), /Private quarterly budget/, `${when}, searched`);
      await h.type("");
    };
    await open();
    await act(async () => { h.socket.push({ type: "session_upsert", session: asked({ archived: true }) } as never); });
    assert.match(text(), /Private quarterly budget/, "its row stays while the palette is open");

    await act(async () => {
      storeDeviceToken("second-person-token-002");
      domWindow.dispatchEvent(new domWindow.Event(DEVICE_TOKEN_CHANGED_EVENT));
    });
    assertNoDomNode(h.palette());
    assert.ok(h.stored("s-private"), "the store still holds it");
    await open();
    await absent("before the next inventory");
    await act(async () => { reads.at(-1)!({ sessions: SESSIONS }); });
    await absent("with the next person's catalog");
    assert.deepEqual(h.sections().at(-1), ["Recent", ["Fix the login bug"]], "which is the first list it takes rows from");
    await act(async () => { h.socket.push(snapshot(SESSIONS)); });
    await absent("after the next inventory");
    assert.equal(h.stored("s-private"), undefined, "nor does the store keep the page's own session across the pairing");
    await h.type("login");
    assert.match(text(), /Fix the login bug/, "the next person's sessions are listed");
  });
}

test("a reused catalog neither rolls back nor restores live sessions", async () => {
  let reads = 0;
  const h = await mount({
    catalog: async () => { reads += 1; return { sessions: [...SESSIONS,
      session("s-old", "Old archived plan", { archived: true }),
      session("s-listed", "Deleted while listed", { archived: true })] }; },
  });
  const text = () => h.palette()?.textContent ?? "";
  await h.key(h.doc.body, "k", { ctrlKey: true });
  await h.type("Old archived");
  assert.match(text(), /repo · /);
  await h.type("Deleted while listed");
  assert.match(text(), /repo · /);
  await act(async () => { h.socket.push({ type: "session_removed", sessionId: "s-listed" } as never); });
  assert.doesNotMatch(text(), /repo · /, "a deleted archived session leaves an open palette");
  await h.key(h.input(), "Escape");
  await act(async () => {
    h.socket.push({ type: "session_upsert", session: session("s-login", "Login bug fixed", { updatedAt: 9 }) } as never);
    h.socket.push({ type: "session_removed", sessionId: "s-docs" } as never);
    // Unarchived, then deleted while this client was disconnected: only the next snapshot says so.
    h.socket.push({ type: "session_upsert", session: session("s-old", "Old archived plan") } as never);
    h.socket.push(snapshot(SESSIONS.filter(({ id }) => id !== "s-docs")
      .map((row) => row.id === "s-login" ? session("s-login", "Login bug fixed", { updatedAt: 9 }) : row)));
  });
  await h.key(h.doc.body, "k", { ctrlKey: true });
  assert.equal(reads, 1, "the second open reuses the catalog");
  for (const [id, title] of [["s-docs", "Write the docs"], ["s-old", "Old archived plan"]] as const) {
    await h.type(title);
    assert.doesNotMatch(text(), /repo · /, `${id} is not listed`);
    await h.key(h.input(), "Enter");
    assert.equal(h.stored(id), undefined);
    if (!h.palette()) await h.key(h.doc.body, "k", { ctrlKey: true });
  }
  await h.type("Login bug fixed");
  await h.key(h.input(), "Enter");
  assert.deepEqual(h.view(), { name: "session", id: "s-login" });
  assert.equal(h.stored("s-login")?.title, "Login bug fixed");
});

test("live sessions come from the catalog while the store has no current inventory", async () => {
  const h = await mount({ snapshot: false });
  const text = () => h.palette()?.textContent ?? "";
  await h.key(h.doc.body, "k", { ctrlKey: true });
  await h.type("Write the docs");
  assert.match(text(), /repo · /, "before the first snapshot");
  await h.key(h.input(), "Enter");
  assert.equal(h.stored("s-docs")?.title, "Write the docs");
});

test("a live session a complete snapshot omits does not come back when the socket drops", async () => {
  const h = await mount();
  const text = () => h.palette()?.textContent ?? "";
  await h.key(h.doc.body, "k", { ctrlKey: true });
  await h.type("Write the docs");
  await act(async () => { h.socket.push(snapshot(SESSIONS.filter(({ id }) => id !== "s-docs"))); });
  assert.doesNotMatch(text(), /repo · /);
  await act(async () => { h.socket.onclose?.({ code: 1006 }); });
  assert.doesNotMatch(text(), /repo · /, "after the socket closed");
  await h.key(h.input(), "Enter");
  assert.equal(h.stored("s-docs"), undefined);
});

test("deleting an archived session here removes it from the next palette, without a socket frame", async () => {
  let reads = 0;
  const h = await mount({
    catalog: async () => { reads += 1; return { sessions: [session("s-old", "Old archived plan", { archived: true })] }; },
  });
  await h.key(h.doc.body, "k", { ctrlKey: true });
  await h.type("Old archived");
  assert.match(h.palette()!.textContent!, /repo · /);
  await h.key(h.input(), "Escape");
  // What Archived Sessions dispatches once its delete succeeds.
  await act(async () => { h.dispatch({ type: "msg", msg: { type: "session_removed", sessionId: "s-old" } }); });
  await h.key(h.doc.body, "k", { ctrlKey: true });
  await h.type("Old archived");
  assert.equal(reads, 1);
  assert.doesNotMatch(h.palette()!.textContent!, /repo · /);
});

test("a transcript hit on a live session the store does not hold opens without entering the store", async () => {
  // Unarchived elsewhere: the catalog and the search know it, and this client's socket is behind.
  const h = await mount({ catalog: async () => ({ sessions: [...SESSIONS, session("s-ahead", "Ahead of the socket")] }) });
  await h.key(h.doc.body, "k", { ctrlKey: true });
  await h.type("zebra");
  await settle(250);
  await act(async () => { h.searches[0]!.resolve([{ sessionId: "s-ahead", snippet: "a ⟪zebra⟫", title: "Ahead of the socket" }]); });
  assert.deepEqual(h.sections(), [["In Transcripts", ["Ahead of the socket"]]]);
  await h.key(h.input(), "Enter");
  assert.deepEqual(h.view(), { name: "session", id: "s-ahead" });
  assert.equal(h.stored("s-ahead"), undefined);
});

test("a row still on screen after its catalog expired opens without entering the store", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  const h = await mount({ catalog: async () => ({ sessions: [session("s-old", "Old archived plan", { archived: true })] }) });
  await h.key(h.doc.body, "k", { ctrlKey: true });
  await h.type("Old archived");
  assert.match(h.palette()!.textContent!, /repo · /);
  t.mock.timers.setTime(1_000_000 + PALETTE_CATALOG_MAX_AGE_MS);
  await h.key(h.input(), "Enter");
  assert.deepEqual(h.view(), { name: "session", id: "s-old" });
  assert.equal(h.stored("s-old"), undefined);
});

test("archived sessions leave an open palette when their catalog expires", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000_000 });
  let reads = 0;
  const h = await mount({
    catalog: async () => {
      reads += 1;
      if (reads > 1) throw new Error("offline");
      return { sessions: [session("s-old", "Deleted since", { archived: true })] };
    },
  });
  const text = () => h.palette()?.textContent ?? "";
  await h.key(h.doc.body, "k", { ctrlKey: true });
  await h.type("Deleted");
  assert.match(text(), /Deleted since/);
  await act(async () => { t.mock.timers.tick(PALETTE_CATALOG_MAX_AGE_MS - 1); });
  assert.match(text(), /Deleted since/);
  await act(async () => { t.mock.timers.tick(1); });
  assert.doesNotMatch(text(), /Deleted since/);
  assert.equal(reads, 2, "it reads again, once");
  await h.type("Deleted s");
  assert.doesNotMatch(text(), /Deleted since/);
});

test("an archived recent row opens by its id while its catalog is read again, and its title returns with it (#5362)", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000_000 });
  let answer!: (value: { sessions: SessionView[] }) => void;
  saveInstanceStorageValue(RECENT_SESSIONS_KEY, JSON.stringify(["s-old"]));
  const archived = (title: string) => ({ sessions: [session("s-old", title, { archived: true })] });
  const h = await mount({ catalog: () => new Promise((resolve) => { answer = resolve; }) });
  await h.key(h.doc.body, "k", { ctrlKey: true });
  await act(async () => { answer(archived("Old archived plan")); });
  const row = () => [...h.palette()!.querySelectorAll<HTMLElement>(".palette-item")].at(-1)!;
  assert.match(row().textContent!, /Old archived plan/);
  const place = row().id;
  await act(async () => { t.mock.timers.tick(PALETTE_CATALOG_MAX_AGE_MS); });
  assert.doesNotMatch(h.palette()!.textContent!, /Old archived plan|deleted/, "its title leaves with the catalog");
  assert.match(row().textContent!, /Session Details Not LoadedYou can still open it\./);
  assert.equal(row().getAttribute("aria-disabled"), null);
  await act(async () => { answer(archived("Renamed archived plan")); });
  assert.equal(row().id, place);
  assert.match(row().textContent!, /Renamed archived plan/);
  await act(async () => { t.mock.timers.tick(PALETTE_CATALOG_MAX_AGE_MS); });
  assert.doesNotMatch(h.palette()!.textContent!, /archived plan/);
  await act(async () => { row().click(); });
  assert.deepEqual(h.view(), { name: "session", id: "s-old" });
  assert.equal(h.stored("s-old"), undefined, "the page reads it, as authorized now");
});

test("a catalog that expires between a render and its effects does not stay on screen", async (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: 1_000_000 });
  let reads = 0;
  let committed = () => {};
  const h = await mount({
    initialQuery: "Deleted",
    onOpenCommitted: () => committed(),
    catalog: async () => {
      reads += 1;
      if (reads > 1) throw new Error("offline");
      return { sessions: [session("s-old", "Deleted since", { archived: true })] };
    },
  });
  await h.key(h.doc.body, "k", { ctrlKey: true });
  assert.match(h.palette()!.textContent!, /Deleted since/);
  await h.key(h.input(), "Escape");
  t.mock.timers.setTime(1_000_000 + PALETTE_CATALOG_MAX_AGE_MS - 1);
  let shown = "";
  committed = () => {
    shown ||= h.palette()?.textContent ?? "";
    t.mock.timers.setTime(1_000_000 + PALETTE_CATALOG_MAX_AGE_MS);
  };
  await h.key(h.doc.body, "k", { ctrlKey: true });
  assert.match(shown, /Deleted since/, "the first commit listed it");
  assert.doesNotMatch(h.palette()!.textContent!, /Deleted since/);
  assert.equal(reads, 2);
});

/** The palette open over a busy instance whose catalog, like its store, holds no archived session. */
async function openOverSessionIds() {
  const ui = await mount({ sessions: sessionIdFixture(), catalog: async () => ({ sessions: sessionIdFixture() }) });
  await ui.key(ui.doc.body, "k", { ctrlKey: true });
  const statuses = () => [...ui.palette()!.querySelectorAll('[role="status"]')].map((region) => region.textContent).join("");
  const active = () => ui.doc.getElementById(ui.input().getAttribute("aria-activedescendant") ?? "");
  const answerSearch = async (results: Parameters<SearchCall["resolve"]>[0] = []) => {
    await settle(250);
    await act(async () => { ui.searches.at(-1)!.resolve(results); });
  };
  return { ...ui, statuses, active, answerSearch };
}
const notFound = () => new ApiError("session not found", 404, undefined, { error: "session not found" });

test("a held session's ID, whole or in part, lists it first without asking the server (#4240)", async () => {
  const ui = await openOverSessionIds();
  for (const query of [SESSION_IDS.child, ` \`${SESSION_IDS.child.toUpperCase()}\` `, "7be20a94c3d1", "s_7be20a", "7BE20A"]) {
    await ui.type(query);
    assert.equal(ui.sections()[0]![0], "Sessions", query);
    assert.equal(ui.sections()[0]![1]![0], "Fix the dispatch retry timeout for region west", query);
    assert.match(ui.active()!.textContent!, /region west/, "and it is the active option");
  }
  await ui.type("facade");
  assert.deepEqual(ui.sections(), [["Sessions", ["Repaint the facade of the booking page"]]], "a hex-like word still matches a title");
  assert.deepEqual(ui.lookups, []);
});

test("a whole ID the client does not hold is looked up once, offered as Open Session, announced and opened (#4240)", async () => {
  const ui = await openOverSessionIds();
  await ui.type(`\`${SESSION_IDS.archived.toUpperCase()}\``);
  assert.deepEqual(ui.lookups.map((lookup) => lookup.id), [SESSION_IDS.archived], "asked for as the server spells it");
  // A report that names the session is often found first, in transcripts.
  await ui.answerSearch([{ sessionId: SESSION_IDS.root, title: "Dispatch Reliability Campaign: Wave 2", snippet: "stopped ⟪b6a07e5f41c9⟫" }]);
  assert.match(ui.statuses(), /Looking up session ID…/);
  await act(async () => { ui.lookups[0]!.found(archivedSessionIdFixture()); });
  assert.deepEqual(ui.sections(), [
    ["Sessions", ["Fix the dispatch retry timeout for region central"]],
    ["In Transcripts", ["Dispatch Reliability Campaign: Wave 2"]],
  ]);
  const option = ui.active()!;
  assert.equal(option.getAttribute("role"), "option");
  assert.equal(option.getAttribute("aria-selected"), "true");
  assert.match(option.textContent!, /region central.*Archived.*Open Session/);
  assert.equal(ui.statuses(), "Session found: Fix the dispatch retry timeout for region central");
  assert.equal(ui.lookups.length, 1);
  await ui.key(ui.input(), "Enter");
  assertNoDomNode(ui.palette());
  assert.deepEqual(ui.view(), { name: "session", id: SESSION_IDS.archived });
  // It may have been deleted since, without word to this client, so its page asks for itself.
  assert.equal(ui.stored(SESSION_IDS.archived), undefined);
  assert.equal(takePrimedSessionDetail(ui.client, SESSION_IDS.archived), undefined);
});

test("a palette that opens with a whole ID asks for it once, also when Strict Mode replays its effects (#4240)", async () => {
  const ui = await mount({ sessions: sessionIdFixture(), initialQuery: SESSION_IDS.archived, strict: true });
  await ui.key(ui.doc.body, "k", { ctrlKey: true });
  assert.deepEqual(ui.lookups.map((lookup) => lookup.id), [SESSION_IDS.archived]);
  await act(async () => { ui.lookups[0]!.found(archivedSessionIdFixture()); });
  assert.deepEqual(ui.sections(), [["Sessions", ["Fix the dispatch retry timeout for region central"]]]);
});

test("an ID the server does not answer for says No session with this ID, beside other results or alone (#4240)", async () => {
  const ui = await openOverSessionIds();
  await ui.type(SESSION_IDS.missing);
  await act(async () => { ui.lookups[0]!.fail(notFound()); });
  assert.match(ui.statuses(), /No session with this ID\./);
  await ui.answerSearch([{ sessionId: SESSION_IDS.root, title: "Dispatch Reliability Campaign: Wave 2", snippet: "tried ⟪ffffffffffff⟫" }]);
  assert.equal(ui.statuses(), "No session with this ID.");
  assert.deepEqual(ui.sections(), [["In Transcripts", ["Dispatch Reliability Campaign: Wave 2"]]]);

  await ui.type("s_eeeeeeeeeeee");
  assert.doesNotMatch(ui.statuses(), /No session/, "the last answer is not shown for the next ID");
  await act(async () => { ui.lookups[1]!.fail(notFound()); });
  await ui.answerSearch();
  assert.equal(ui.statuses(), "No session with this ID.");
  assert.equal(ui.doc.querySelector(".palette-empty")!.textContent, "Clear SearchSearch Archived Sessions", "said once, with the two ways on");
  assert.equal(ui.input().getAttribute("aria-activedescendant"), null);
});

test("a late or out-of-order ID answer never shows for another query (#4240)", async () => {
  const ui = await openOverSessionIds();
  await ui.type(SESSION_IDS.archived);
  await ui.type(SESSION_IDS.missing);
  assert.deepEqual(ui.lookups.map((lookup) => lookup.id), [SESSION_IDS.archived, SESSION_IDS.missing]);
  await act(async () => { ui.lookups[1]!.fail(notFound()); });
  await act(async () => { ui.lookups[0]!.found(archivedSessionIdFixture()); });
  assert.match(ui.statuses(), /No session with this ID\./);
  assert.deepEqual(ui.sections(), []);

  await ui.type(SESSION_IDS.archived);
  assert.equal(ui.lookups.length, 3, "an ID typed again is asked again");
  await ui.type("region east");
  await act(async () => { ui.lookups[2]!.found(archivedSessionIdFixture()); });
  assert.deepEqual(ui.sections(), [["Sessions", ["Fix the dispatch retry timeout for region east"]]]);
  assert.doesNotMatch(ui.statuses(), /Session found|No session/);
});

test("an older server or a failed lookup never says the session does not exist (#4240)", async () => {
  const ui = await openOverSessionIds();
  const failures = [
    new ApiError("Not Found", 404, undefined, { message: "Route GET:/api/sessions/lookup/by-id not found", error: "Not Found", statusCode: 404 }),
    new ApiError("Internal Server Error", 500),
    new TypeError("Failed to fetch"),
  ];
  for (const [index, failure] of failures.entries()) {
    const id = `s_00000000000${index}`;
    await ui.type(id);
    await act(async () => { ui.lookups[index]!.fail(failure); });
    await ui.answerSearch();
    assert.equal(ui.statuses(), "", failure.message);
    assert.equal(ui.doc.querySelector(".palette-empty p")!.textContent, "Couldn't look up this ID. Nothing else matches.");
  }
});

test("an ID the catalog delivers during its lookup is listed once and the lookup is dropped (#4240)", async () => {
  let deliver!: (value: { sessions: SessionView[] }) => void;
  const ui = await mount({ sessions: sessionIdFixture(), catalog: () => new Promise((resolve) => { deliver = resolve; }) });
  await ui.key(ui.doc.body, "k", { ctrlKey: true });
  await ui.type(SESSION_IDS.archived);
  assert.equal(ui.lookups.length, 1);
  await act(async () => { deliver({ sessions: [...sessionIdFixture(), archivedSessionIdFixture()] }); });
  await act(async () => { ui.lookups[0]!.fail(notFound()); });
  assert.deepEqual(ui.sections(), [["Sessions", ["Fix the dispatch retry timeout for region central"]]]);
  assert.doesNotMatch(ui.palette()!.textContent!, /No session with this ID/);
});

const OFFLINE = { runners: [
  { runnerId: "runner-1", status: "online" }, { runnerId: ATTENTION_OFFLINE_RUNNER, status: "offline" },
], reminders: attentionReminders() };

/** The palette open over a supervisor's busy instance (#5362), with a few sessions opened here before. */
async function openOverWaitingSessions(options: Parameters<typeof mount>[0] = {}, recent: string[] = [ATTENTION_IDS.quiet, ATTENTION_IDS.east, ATTENTION_IDS.secondQuiet]) {
  saveInstanceStorageValue(RECENT_SESSIONS_KEY, JSON.stringify(recent));
  const ui = await mount({ sessions: attentionFixture(), catalog: async () => ({ sessions: attentionFixture() }), snapshotOver: OFFLINE, ...options });
  await ui.key(ui.doc.body, "k", { ctrlKey: true });
  const options_ = () => [...ui.palette()!.querySelectorAll<HTMLElement>('[role="option"]')];
  return {
    ...ui,
    options: options_,
    active: () => ui.doc.getElementById(ui.input().getAttribute("aria-activedescendant") ?? "")!,
    titled: (title: string) => options_().find((option) => option.querySelector(".palette-label")?.textContent === title)!,
    chord: (digit: number, target: Element = ui.input()) =>
      ui.key(target, "!@#$%^"[digit - 1]!, { ctrlKey: true, shiftKey: true, code: `Digit${digit}` }),
    push: (message: object) => act(async () => { ui.socket.push(message as never); }),
    label: (option: Element) => option.querySelector(".palette-label")?.textContent,
    detail: (option: Element) => option.querySelector(".palette-detail")?.textContent ?? "",
  };
}

test("an empty query leads with the sessions waiting for the person, although none was opened here (#5362)", async () => {
  const ui = await openOverWaitingSessions({}, []);
  assert.deepEqual(ui.sections().slice(0, 3).map(([label, titles]) => [label, (titles as string[]).slice(0, 5)]), [
    ["Needs Your Input", [ATTENTION_TITLES.east, ATTENTION_TITLES.west, ATTENTION_TITLES.manifests, "Rotate the depot label templates", "6 More in Sessions"]],
    ["Ready for Review", ["Draft the carrier onboarding guide", "Profile the route planner's cold start", "Repaint the booking page header", "2 More in Sessions"]],
    ["Go To", ["Sessions", "Assistants", "Automations", "Projects", "Connections"]],
  ]);
  assert.equal(ui.active(), ui.options()[0], "the most urgent request is highlighted");
  await ui.key(ui.input(), "Enter");
  assert.deepEqual(ui.view(), { name: "session", id: ATTENTION_IDS.east });
  assertNoDomNode(ui.palette());
});

test("opening the palette acknowledges nothing, resolves nothing and changes no session (#5362)", async () => {
  const sessions = attentionFixture();
  const ui = await mount({ sessions, catalog: async () => ({ sessions }), snapshotOver: OFFLINE });
  const before = ui.storedAll();
  const contents = JSON.stringify([...before!]);
  const sent = ui.socket.sent.length;
  await ui.key(ui.doc.body, "k", { ctrlKey: true });
  for (let step = 0; step < 6; step += 1) await ui.key(ui.input(), "ArrowDown");
  await ui.key(ui.input(), "Escape");
  await settle();
  assert.deepEqual(ui.calls, ["listAllSessions"], "one read, and no write");
  assert.deepEqual(ui.socket.sent.slice(sent), []);
  assert.equal(ui.storedAll(), before);
  assert.equal(JSON.stringify([...ui.storedAll()!]), contents);
  assert.deepEqual(ui.view(), { name: "inbox" });
});

test("Ctrl+Shift+1 to 6 open the numbered sessions, and a bare or shifted digit is still typed (#5362)", async () => {
  const ui = await openOverWaitingSessions();
  const numbered = ui.options().filter((option) => option.hasAttribute("aria-keyshortcuts"));
  assert.deepEqual(numbered.map((option) => [ui.label(option), option.getAttribute("aria-keyshortcuts"), option.querySelector("kbd")?.textContent]), [
    [ATTENTION_TITLES.east, "Control+Shift+1", "Ctrl+Shift+1"],
    [ATTENTION_TITLES.west, "Control+Shift+2", "Ctrl+Shift+2"],
    [ATTENTION_TITLES.manifests, "Control+Shift+3", "Ctrl+Shift+3"],
    ["Rotate the depot label templates", "Control+Shift+4", "Ctrl+Shift+4"],
    ["Draft the carrier onboarding guide", "Control+Shift+5", "Ctrl+Shift+5"],
    ["Profile the route planner's cold start", "Control+Shift+6", "Ctrl+Shift+6"],
  ]);
  assert.equal(ui.titled("Sessions").querySelector("kbd")?.textContent, "1", "a destination keeps its own digit");
  for (const press of [{ key: "2", code: "Digit2" }, { key: "@", code: "Digit2", shiftKey: true }, { key: "2", code: "Digit2", ctrlKey: true },
    { key: "™", code: "Digit2", altKey: true }]) {
    const { key, ...init } = press;
    let prevented = true;
    const watch = (event: Event) => { prevented = event.defaultPrevented; };
    domWindow.addEventListener("keydown", watch as never);
    await ui.key(ui.input(), key, init);
    domWindow.removeEventListener("keydown", watch as never);
    assert.ok(ui.palette(), key);
    assert.equal(prevented, false, `${key} is the field's or the browser's`);
  }
  await ui.chord(2);
  assert.deepEqual(ui.view(), { name: "session", id: ATTENTION_IDS.west });
  assertNoDomNode(ui.palette());
});

test("while a query is typed no row is numbered and a chord opens nothing (#5362)", async () => {
  const ui = await openOverWaitingSessions();
  await ui.type("region");
  assert.deepEqual(ui.sections().map(([label]) => label), ["Sessions"], "search lists what it did");
  assert.equal(ui.palette()!.querySelectorAll("[aria-keyshortcuts]").length, 0);
  await ui.chord(1);
  assert.ok(ui.palette());
  assert.deepEqual(ui.view(), { name: "inbox" });
});

test("live updates never put another session under the highlight, the pointer or a number (#5362)", async () => {
  const ui = await openOverWaitingSessions();
  const places = () => ui.options().map((option) => [option.id, option.getAttribute("aria-keyshortcuts"), ui.label(option)]);
  const before = places();
  await ui.key(ui.input(), "ArrowDown");
  const highlighted = ui.active();
  const west = ui.titled(ATTENTION_TITLES.west);
  assert.equal(highlighted, west);

  // The most urgent request on the instance arrives, and the ones listed first and last are settled.
  const sessions = new Map(attentionFixture().map((session) => [session.id, session]));
  await ui.push({ type: "session_upsert", session: urgentArrival() });
  await ui.push({ type: "session_upsert", session: answered(sessions.get(ATTENTION_IDS.east)!) });
  await ui.push({ type: "session_upsert", session: { ...sessions.get(ATTENTION_IDS.carrierGuide)!, archived: true } });
  assert.deepEqual(places(), before);
  assert.equal(ui.active(), west, "the highlight is still on the same session");
  assert.match(ui.detail(ui.options()[0]!), /^Running · /, "an answered session says so in its place");
  assert.match(ui.detail(ui.titled("Draft the carrier onboarding guide")), /^Archived · /);

  // The same rows, in the same places, after a query is typed and cleared.
  await ui.type("region coast");
  assert.deepEqual(ui.sections(), [["Sessions", ["Fix dispatch retry timeout for region coast"]]], "a query searches what is live");
  await ui.type("");
  assert.deepEqual(places(), before);
  await ui.chord(1);
  assert.deepEqual(ui.view(), { name: "session", id: ATTENTION_IDS.east }, "a number still opens the session it stood beside");
  await ui.key(ui.doc.body, "k", { ctrlKey: true });
  assert.deepEqual(ui.options().slice(0, 2).map(ui.label), ["Fix dispatch retry timeout for region coast", ATTENTION_TITLES.west],
    "the next palette is taken afresh");
});

test("a removed session keeps its row, unavailable: neither Enter, a click nor its number opens anything (#5362)", async () => {
  const ui = await openOverWaitingSessions();
  const next = ui.label(ui.options()[1]!);
  await ui.push({ type: "session_removed", sessionId: ATTENTION_IDS.east });
  const row = ui.options()[0]!;
  assert.equal(ui.active(), row);
  assert.equal(ui.label(ui.options()[1]!), next);
  assert.deepEqual([ui.label(row), ui.detail(row), row.getAttribute("aria-disabled")],
    ["Session Unavailable", "It may have been deleted, or you may not have access.", "true"]);
  assert.deepEqual(ui.options().slice(0, 3).map((option) => [option.getAttribute("aria-keyshortcuts"), option.querySelector("kbd")?.textContent]),
    [[null, undefined], ["Control+Shift+2", "Ctrl+Shift+2"], ["Control+Shift+3", "Ctrl+Shift+3"]],
    "it offers no chord, and the others keep theirs");
  await ui.key(ui.input(), "Enter");
  await ui.chord(1);
  await act(async () => { row.click(); });
  assert.ok(ui.palette());
  assert.deepEqual(ui.view(), { name: "inbox" });
  await ui.type("x");
  await ui.type("");
  assert.equal(ui.label(ui.options()[0]!), "Session Unavailable", "also after a query");
});

test("the palette's rest of a group is one row away, in Sessions (#5362)", async () => {
  const ui = await openOverWaitingSessions({ view: { name: "projects" } as View });
  const more = ui.titled("6 More in Sessions");
  assert.equal(more.closest('[role="group"]')!.getAttribute("aria-labelledby"), ui.titled(ATTENTION_TITLES.east).closest('[role="group"]')!.getAttribute("aria-labelledby"));
  assert.equal(more.hasAttribute("aria-keyshortcuts"), false);
  await act(async () => { more.click(); });
  assert.deepEqual(ui.view(), { name: "inbox" });
  assertNoDomNode(ui.palette());
});

test("sessions that arrive after the palette opened are listed after its rows, which do not move (#5362)", async () => {
  const ui = await openOverWaitingSessions({ snapshot: false, catalog: () => new Promise(() => {}) });
  assert.deepEqual(ui.sections().map(([label]) => label), ["Go To", "Actions"]);
  const highlighted = ui.active();
  const before = ui.options();
  await ui.push(snapshot(attentionFixture(), OFFLINE));
  assert.deepEqual(ui.sections().map(([label]) => label), ["Go To", "Actions", "Needs Your Input", "Ready for Review", "Recent"]);
  assert.deepEqual(ui.options().slice(0, before.length), before);
  assert.equal(ui.active(), highlighted);
  await ui.chord(1);
  assert.deepEqual(ui.view(), { name: "session", id: ATTENTION_IDS.east });
});

test("a catalog that beats the first snapshot calls no session waiting, so a snoozed one never takes a row (#5362)", async () => {
  saveInstanceStorageValue(SESSION_PIN_KEY, JSON.stringify([ATTENTION_IDS.snoozed]));
  const ui = await openOverWaitingSessions({ snapshot: false });
  const text = () => ui.palette()!.textContent!;
  assert.deepEqual(ui.sections().map(([label]) => label), ["Go To", "Actions", "Recent"], "the catalog names Recent");
  assert.doesNotMatch(text(), /Archive the retired depot map/);
  const before = ui.options();
  const active = ui.active();
  await ui.push(snapshot(attentionFixture(), OFFLINE));
  assert.deepEqual(ui.sections().map(([label]) => label), ["Go To", "Actions", "Recent", "Needs Your Input", "Ready for Review"]);
  assert.deepEqual(ui.options().slice(0, before.length), before);
  assert.equal(ui.active(), active);
  assert.doesNotMatch(text(), /Archive the retired depot map/);
  assert.equal(ui.titled(ATTENTION_TITLES.west).getAttribute("aria-keyshortcuts"), "Control+Shift+4", "after the three shown first");
});

for (const outcome of ["answers", "is slow", "fails"] as const) {
  test(`a session archived while the palette is open stays openable across a reconnect when the next catalog read ${outcome} (#5362)`, async () => {
    const west = attentionFixture().find((session) => session.id === ATTENTION_IDS.west)!;
    const live = attentionFixture().filter((session) => session.id !== ATTENTION_IDS.west);
    const archived = { ...west, archived: true };
    let reads = 0;
    const ui = await openOverWaitingSessions({ catalog: () => {
      reads += 1;
      if (reads === 1) return Promise.resolve({ sessions: attentionFixture() });
      return outcome === "answers" ? Promise.resolve({ sessions: [...live, archived] })
        : outcome === "fails" ? Promise.reject(new Error("offline")) : new Promise(() => {});
    } });
    const places = () => ui.options().map((option) => [option.id, option.getAttribute("aria-keyshortcuts")]);
    const before = places();
    await ui.push({ type: "session_upsert", session: archived });
    assert.match(ui.detail(ui.options()[1]!), /^Archived · /);
    assert.equal(reads, 1);
    // A replacement inventory names live sessions only, and the catalog was read before the archiving.
    await ui.push(snapshot(live, OFFLINE));
    assert.equal(ui.stored(ATTENTION_IDS.west), undefined);
    assert.equal(reads, 2);
    assert.equal(ui.label(ui.options()[1]!), outcome === "answers" ? ATTENTION_TITLES.west : "Session Details Not Loaded");
    assert.deepEqual(places(), before, "its place and its number stand");
    // The connection drops again before it is picked.
    await act(async () => { ui.socket.onclose?.({ code: 1006 }); });
    await ui.chord(2);
    assert.deepEqual(ui.view(), { name: "session", id: ATTENTION_IDS.west });
    assert.equal(ui.stored(ATTENTION_IDS.west)?.title, outcome === "answers" ? ATTENTION_TITLES.west : undefined,
      "a named one brings its record, so its page shows it while disconnected");
  });
}

test("a session deleted while the socket was down leaves its row unavailable once the lists agree (#5362)", async () => {
  const live = attentionFixture().filter((session) => session.id !== ATTENTION_IDS.west);
  const west = attentionFixture().find((session) => session.id === ATTENTION_IDS.west)!;
  let reads = 0;
  let answering = true;
  const ui = await openOverWaitingSessions({ catalog: () => {
    reads += 1;
    return answering ? Promise.resolve({ sessions: reads === 1 ? attentionFixture() : live }) : new Promise(() => {});
  } });
  const place = ui.options()[1]!.id;
  await ui.push({ type: "session_upsert", session: { ...west, archived: true } });
  await act(async () => { ui.socket.onclose?.({ code: 1006 }); });
  await ui.push(snapshot(live, OFFLINE));
  assert.equal(reads, 2);
  assert.doesNotMatch(ui.palette()!.textContent!, new RegExp(ATTENTION_TITLES.west));
  assert.deepEqual([ui.options()[1]!.id, ui.label(ui.options()[1]!), ui.options()[1]!.getAttribute("aria-disabled")],
    [place, "Session Unavailable", "true"]);
  // Another row becomes doubtful at the next reconnect. This one is not, while the lists are read again.
  const { east } = ATTENTION_IDS;
  answering = false;
  await ui.push(snapshot(live.filter((session) => session.id !== east), OFFLINE));
  assert.equal(reads, 3);
  assert.deepEqual(ui.options().slice(0, 2).map(ui.label), ["Session Details Not Loaded", "Session Unavailable"]);
});

test("a row both lists left out stays unavailable when the socket dropped before the second answered (#5362)", async () => {
  const live = attentionFixture().filter((session) => session.id !== ATTENTION_IDS.east);
  const answers: Array<(value: { sessions: SessionView[] }) => void> = [];
  const ui = await openOverWaitingSessions({ catalog: () => new Promise((resolve) => { answers.push(resolve); }) });
  await act(async () => { answers[0]!({ sessions: attentionFixture() }); });
  const row = () => {
    const option = ui.options()[0]!;
    return [ui.label(option), option.getAttribute("aria-disabled"), option.getAttribute("aria-keyshortcuts")];
  };
  await act(async () => { ui.socket.onclose?.({ code: 1006 }); });
  await ui.push(snapshot(live, OFFLINE));
  assert.equal(answers.length, 2);
  assert.equal(row()[0], "Session Details Not Loaded");
  await act(async () => { ui.socket.onclose?.({ code: 1006 }); });
  await act(async () => { answers[1]!({ sessions: live }); });
  assert.deepEqual(row(), ["Session Unavailable", "true", null]);
  // The next inventory leaves out another row, so the lists are read again and stay pending.
  await ui.push(snapshot(live.filter((session) => session.id !== ATTENTION_IDS.west), OFFLINE));
  assert.equal(answers.length, 3);
  assert.equal(ui.label(ui.options()[1]!), "Session Details Not Loaded");
  assert.deepEqual(row(), ["Session Unavailable", "true", null]);
});

test("a session removed while the catalog is still being read is unavailable at once (#5362)", async () => {
  const ui = await openOverWaitingSessions({ catalog: () => new Promise(() => {}) });
  await ui.push({ type: "session_removed", sessionId: ATTENTION_IDS.east });
  const row = ui.options()[0]!;
  assert.deepEqual([ui.label(row), row.getAttribute("aria-disabled"), row.getAttribute("aria-keyshortcuts"), row.querySelector("kbd")],
    ["Session Unavailable", "true", null, null]);
  await ui.key(ui.input(), "Enter");
  await ui.chord(1);
  await act(async () => { row.click(); });
  assert.ok(ui.palette());
  assert.deepEqual(ui.view(), { name: "inbox" });
});

test("no commit shows a removed session's row as one that opens (#5362)", async () => {
  const commits: unknown[][] = [];
  const first = () => (domWindow.document as unknown as Document).querySelector('[role="dialog"] [role="option"]');
  const ui = await openOverWaitingSessions({ catalog: () => new Promise(() => {}), onPaletteCommit: () => {
    const row = first();
    commits.push([row?.querySelector(".palette-label")?.textContent, row?.getAttribute("aria-disabled"), row?.getAttribute("aria-keyshortcuts")]);
  } });
  commits.length = 0;
  // As the browser delivers it: outside act, which would hold every update for one commit.
  const environment = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
  environment.IS_REACT_ACT_ENVIRONMENT = false;
  try {
    await new Promise<void>((resolve) => {
      setTimeout(() => { ui.socket.push({ type: "session_removed", sessionId: ATTENTION_IDS.east } as never); resolve(); }, 0);
    });
    for (let wait = 0; wait < 100 && commits.at(-1)?.[0] !== "Session Unavailable"; wait += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  } finally {
    environment.IS_REACT_ACT_ENVIRONMENT = true;
  }
  const without = commits.filter(([label]) => label !== ATTENTION_TITLES.east);
  assert.ok(without.length > 0);
  for (const commit of without) assert.deepEqual(commit, ["Session Unavailable", "true", null]);
});

test("an archived recent session is listed when the catalog answers while the socket is down (#5362)", async () => {
  let answer = (_: { sessions: SessionView[] }) => {};
  saveInstanceStorageValue(RECENT_SESSIONS_KEY, JSON.stringify([ATTENTION_IDS.archived, ATTENTION_IDS.quiet]));
  const ui = await mount({ sessions: attentionFixture(), snapshotOver: OFFLINE, catalog: () => new Promise((resolve) => { answer = resolve; }) });
  await act(async () => { ui.socket.onclose?.({ code: 1006 }); });
  await ui.key(ui.doc.body, "k", { ctrlKey: true });
  const options = () => [...ui.palette()!.querySelectorAll<HTMLElement>('[role="option"]')];
  const places = () => options().map((option) => [option.id, option.getAttribute("aria-keyshortcuts")]);
  const before = places();
  await act(async () => { answer({ sessions: [...attentionFixture(), archivedWaitingSession()] }); });
  assert.deepEqual(ui.sections().map(([label]) => label), ["Recent", "Go To", "Actions", "Archived"]);
  assert.deepEqual(places().slice(0, before.length), before);
  const named = places();
  await act(async () => { ui.socket.push(snapshot(attentionFixture(), OFFLINE)); });
  assert.deepEqual(ui.sections().map(([label]) => label), ["Recent", "Go To", "Actions", "Archived", "Needs Your Input", "Ready for Review"]);
  assert.deepEqual(places().slice(0, named.length), named);
});

test("an archived session opened after pairing again, before the next inventory, stays on its page (#5362)", async () => {
  storeDeviceToken("first-person-token-0001");
  const h = await mount({ catalog: async () => ({ sessions: [...SESSIONS, session("s-old", "Old archived plan", { archived: true })] }) });
  await act(async () => {
    storeDeviceToken("second-person-token-002");
    domWindow.dispatchEvent(new domWindow.Event(DEVICE_TOKEN_CHANGED_EVENT));
  });
  await h.key(h.doc.body, "k", { ctrlKey: true });
  await h.type("Old archived");
  await h.key(h.input(), "Enter");
  assert.deepEqual(h.view(), { name: "session", id: "s-old" });
  await act(async () => { h.socket.push(snapshot(SESSIONS)); });
  await act(async () => { h.socket.onclose?.({ code: 1006 }); });
  assert.equal(h.stored("s-old")?.title, "Old archived plan");
});

test("nothing is called waiting while the socket is down, not even a session just opened from the catalog: it may be snoozed (#5362)", async () => {
  saveInstanceStorageValue(SESSION_PIN_KEY, JSON.stringify([ATTENTION_IDS.snoozed]));
  const snoozed = "Archive the retired depot map";
  const known = attentionFixture().filter((session) => session.id !== ATTENTION_IDS.snoozed);
  const ui = await openOverWaitingSessions({ sessions: known, snapshotOver: { ...OFFLINE, reminders: [] } });
  const labels = () => ui.sections().map(([label]) => label);
  await ui.key(ui.input(), "Escape");
  await act(async () => { ui.socket.onclose?.({ code: 1006 }); });
  await ui.key(ui.doc.body, "k", { ctrlKey: true });
  await ui.type(snoozed);
  await ui.key(ui.input(), "Enter");
  assert.equal(ui.stored(ATTENTION_IDS.snoozed)?.title, snoozed, "opening it puts it in the store");
  await ui.key(ui.doc.body, "k", { ctrlKey: true });
  assert.deepEqual(labels(), ["Recent", "Go To", "Actions"]);
  const before = ui.options();
  await ui.push(snapshot(attentionFixture(), OFFLINE));
  assert.deepEqual(labels(), ["Recent", "Go To", "Actions", "Needs Your Input", "Ready for Review"], "the next inventory brings the reminders");
  assert.deepEqual(ui.options().slice(0, before.length), before);
  assert.ok(!(ui.sections().slice(3).flatMap(([, titles]) => titles) as string[]).includes(snoozed));
});

test("a waiting session whose machine drops says so in place, and again when it is back (#5362)", async () => {
  const ui = await openOverWaitingSessions();
  const west = () => ui.detail(ui.titled(ATTENTION_TITLES.west));
  assert.match(west(), /^Approval Required · Harborline/);
  const before = ui.options();
  await ui.push(snapshot(attentionFixture(), { ...OFFLINE, runners: OFFLINE.runners.map((runner) => ({ ...runner, status: "offline" })) }));
  assert.match(west(), /^Approval Required · Disconnected · /);
  assert.deepEqual(ui.options(), before);
  await ui.push(snapshot(attentionFixture(), OFFLINE));
  assert.match(west(), /^Approval Required · Harborline/);
});

test("an archived recent session the catalog names late is listed last, and takes no other row's place (#5362)", async () => {
  let answer = (_: { sessions: SessionView[] }) => {};
  const ui = await openOverWaitingSessions({
    catalog: () => new Promise((resolve) => { answer = resolve; }),
  }, [ATTENTION_IDS.archived, ATTENTION_IDS.quiet]);
  const before = ui.options();
  await act(async () => { answer({ sessions: [...attentionFixture(), archivedWaitingSession()] }); });
  assert.deepEqual(ui.options().slice(0, before.length), before);
  assert.deepEqual(ui.sections().at(-1), ["Archived", ["Retire the paper manifest scanner"]]);
  await ui.key(ui.input(), "Escape");
  await ui.key(ui.doc.body, "k", { ctrlKey: true });
  assert.deepEqual(ui.sections()[2], ["Recent", ["Retire the paper manifest scanner", "Profile the route planner's warm start"]],
    "with the catalog at hand it keeps its place in Recent");
});

test("over several hundred sessions the palette lists only a few, the most urgent first (#5362)", async () => {
  const many = Array.from({ length: 600 }, (_, index) => session(`s-many-${index}`, `Backfill the route history, part ${index}`, { updatedAt: index }));
  const ui = await openOverWaitingSessions({ sessions: [...many, ...attentionFixture()], catalog: async () => ({ sessions: many }) });
  assert.ok(ui.options().length < 40, "the list stays short");
  assert.equal(ui.label(ui.active()), ATTENTION_TITLES.east);
});
