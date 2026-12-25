import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { Window } from "happy-dom";
import type { ControlPlaneToUi, PendingApproval, SessionView, UiSnapshotMessage } from "@wollipog/protocol";
import { api, ApiError, type ApiClient } from "../../api.js";
import { ApiProvider } from "../../api-context.js";
import { assertNoDomNode } from "../../dom-test-assertions.js";
import { installDomTestCleanup } from "../../dom-test-cleanup.js";
import { StoreProvider } from "../../store.js";
import type { ViewNavigation } from "../../navigation.js";
import { UI_SOCKET_OPEN, type UiConnectionRuntime, type UiSocket } from "../../ui-transport.js";
import { RequestCard } from "./RequestCard.js";

const domWindow = new Window({ url: "http://localhost/" });
installDomTestCleanup(domWindow);
// happy-dom would load an opened link: a lookup of its host, timed out by the test's mocked timers. One that
// failed during a later test cleared that test's own timer, because Node removes a mocked timer by position.
const openedLinks: string[] = [];
domWindow.open = ((url: string) => { openedLinks.push(url); return null; }) as never;
for (const [name, value] of Object.entries({
  window: domWindow,
  document: domWindow.document,
  navigator: domWindow.navigator,
  localStorage: domWindow.localStorage,
  HTMLElement: domWindow.HTMLElement,
  HTMLButtonElement: domWindow.HTMLButtonElement,
  HTMLInputElement: domWindow.HTMLInputElement,
  Node: domWindow.Node,
  Event: domWindow.Event,
  MouseEvent: domWindow.MouseEvent,
  KeyboardEvent: domWindow.KeyboardEvent,
  requestAnimationFrame: domWindow.requestAnimationFrame.bind(domWindow),
  cancelAnimationFrame: domWindow.cancelAnimationFrame.bind(domWindow),
  React,
  IS_REACT_ACT_ENVIRONMENT: true,
})) Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });

// Made-up hosts and signatures; nothing fetches them (#1329).
const NOW = Date.UTC(2026, 0, 2, 12);
const MINUTE = 60_000;
const signed = (evidenceId: string, expiresAt: number) => ({ evidenceId, sha256: "a".repeat(64),
  uri: `https://evidence.example/${evidenceId}.png?Signature=made-up-secret&Expires=${expiresAt / 1000}` });
const unsigned = (evidenceId: string) => ({ evidenceId, sha256: "b".repeat(64),
  uri: `https://made-up-bucket.s3.amazonaws.com/${evidenceId}.png?versionId=made-up-secret` });

type Evidence = { evidenceId: string; uri: string; sha256: string };

class FakeSocket implements UiSocket {
  readonly readyState = UI_SOCKET_OPEN;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  send() {}
  close() {}
  push(message: ControlPlaneToUi) { this.onmessage?.({ data: JSON.stringify(message) }); }
}
const navigation: ViewNavigation = { current: () => ({ name: "inbox" }), push: () => {}, listen: () => () => {} };

/** The card of one stored evidence request, on a clock the test moves, beside a control plane that judges
 * evidence links itself unless `judges` is false. */
async function open(t: TestContext, evidence: Evidence[],
  approve: ApiClient["approve"] = async () => { throw new Error("not expected"); }, judges = true) {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: NOW });
  const request = {
    requestId: "evidence", occurrenceId: "evidence", kind: "workflow_decision", title: "UI Evidence Approval Required",
    options: [{ optionId: "approve", name: "Approve", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }],
    workflowDecision: {
      requestId: "evidence", occurrenceId: "evidence", sessionId: "session-evidence", controllingSessionId: "parent",
      category: "ui_evidence_approval", resourceKey: "ui", resourceSnapshot: { category: "ui_evidence_approval", evidence },
      resourceDigest: "e".repeat(64), policyRevision: 1, authority: "human", status: "pending", createdAt: NOW,
    },
  } as PendingApproval;
  const session = { id: "session-evidence", runnerId: "runner", title: "Evidence", status: "input_required",
    eventEpoch: 1, pendingApproval: request } as SessionView;
  const container = domWindow.document.createElement("div") as unknown as HTMLDivElement;
  domWindow.document.body.append(container as never);
  let root = createRoot(container);
  let socket = new FakeSocket();
  /** What a control plane says first on every connection. */
  const connect = (validates: boolean) => act(async () => {
    socket.push({ type: "snapshot", runners: [], boxes: [], sessions: [], capabilities: {
      sessionSubscriptionsV2: false, boundedDelivery: false, paginatedSessionHistory: false,
      ...(validates ? { evidenceLinkValidation: true } : {}) } } as unknown as UiSnapshotMessage);
  });
  const render = async () => {
    socket = new FakeSocket();
    const connection: UiConnectionRuntime = { instanceId: "evidence", runtimeKey: "evidence:1", createSocket: () => socket,
      onCredentialChange: () => () => {}, close() {} };
    await act(async () => root.render(
      <ApiProvider client={{ ...api, approve, listAllSessions: async () => ({ sessions: [] }) } as unknown as ApiClient}>
        <StoreProvider connection={connection} navigation={navigation}>
          <RequestCard session={session} request={request} runnerOnline presentation="dock" />
        </StoreProvider>
      </ApiProvider>));
    await connect(judges);
  };
  await render();
  const tile = (evidenceId: string) => container.querySelector<HTMLElement>(`[data-evidence-id="${evidenceId}"]`)!;
  const button = (name: string) => [...container.querySelectorAll<HTMLButtonElement>(".request-card-foot button")]
    .find((candidate) => candidate.textContent === name)!;
  return {
    container, tile, button, connect,
    mark: (evidenceId: string) => tile(evidenceId).querySelector<HTMLInputElement>('input[type="checkbox"]'),
    review: async (evidenceId: string) => {
      await act(async () => { tile(evidenceId).querySelector<HTMLAnchorElement>("a.btn")!.click(); });
      assert.ok(openedLinks.pop()?.includes(`/${evidenceId}.png`), "the link was opened, and only recorded");
      await act(async () => { tile(evidenceId).querySelector<HTMLInputElement>('input[type="checkbox"]')!.click(); });
    },
    pass: (ms: number) => act(async () => { t.mock.timers.tick(ms); }),
    remount: async () => {
      await act(async () => root.unmount());
      root = createRoot(container);
      await render();
    },
    close: async () => {
      await act(async () => root.unmount());
      container.remove();
      domWindow.localStorage.clear();
    },
  };
}

test("an unusable evidence link is told apart in words, with its reason and no working link (#1329)", async (t) => {
  const card = await open(t, [signed("usable", NOW + MINUTE), unsigned("private"), signed("expired", NOW - MINUTE)]);
  try {
    for (const [evidenceId, reason] of [["private", "No authorization."], ["expired", "Link expired."]] as const) {
      const tile = card.tile(evidenceId);
      assert.equal(tile.dataset.state, "unavailable");
      assert.equal(tile.querySelector(".ev-blocked-label")?.textContent, "Unavailable");
      assert.equal(tile.querySelector(".ev-facts")?.textContent, reason);
      assertNoDomNode(tile.querySelector("a"), "no link that cannot work");
      assertNoDomNode(card.mark(evidenceId), "nothing to mark as reviewed");
    }
    assert.equal(card.container.querySelector(".request-card-reasons")?.textContent,
      "2 of 3 evidence items are unavailable. Deny this request and ask for a new capture.");
    assertNoDomNode(card.container.querySelector(".notice"));
    assert.equal(card.container.querySelector(".ev-progress")?.textContent, "0 of 3 reviewed, 2 unavailable");
    assert.equal(card.button("Approve").disabled, true);
    assert.equal(card.button("Deny").disabled, false, "Deny never waits on evidence");
    assert.equal(card.tile("usable").querySelector("a")?.textContent, "Open Link");
    assert.doesNotMatch(card.container.textContent!, /made-up-secret|amazonaws/u);
    assert.doesNotMatch(card.tile("private").outerHTML + card.tile("expired").outerHTML, /made-up-secret/u);
  } finally { await card.close(); }
});

test("a request whose links all work reads as it did (#1329)", async (t) => {
  const card = await open(t, [signed("one", NOW + MINUTE), { evidenceId: "two", uri: "https://evidence.example/two.png", sha256: "c".repeat(64) }]);
  try {
    assert.deepEqual([...card.container.querySelectorAll(".ev-tile a.btn")].map((link) => link.getAttribute("href")),
      [signed("one", NOW + MINUTE).uri, "https://evidence.example/two.png"]);
    assertNoDomNode(card.container.querySelector(".notice"));
    assert.doesNotMatch(card.container.textContent!, /unavailable/iu);
    await card.review("one");
    await card.review("two");
    assert.equal(card.button("Approve").disabled, false);
  } finally { await card.close(); }
});

test("a link that expires while the card is open changes state without a reload and loses its mark (#1329)", async (t) => {
  const card = await open(t, [signed("later", NOW + 90 * 24 * 60 * MINUTE), signed("soon", NOW + 5 * MINUTE)]);
  try {
    await card.review("later");
    await card.review("soon");
    assert.equal(card.button("Approve").disabled, false);
    await card.pass(5 * MINUTE - 1);
    assert.equal(card.tile("soon").dataset.state, "reviewable");
    await card.pass(1);
    assert.equal(card.tile("soon").dataset.state, "unavailable");
    assert.equal(card.container.querySelector(".ev-progress")?.textContent, "1 of 2 reviewed, 1 unavailable");
    assert.equal(card.button("Approve").disabled, true);
    assert.equal(card.mark("later")?.checked, true, "the other mark is kept");
    await card.remount();
    assert.equal(card.mark("later")?.checked, true);
    const saved = Object.values(JSON.parse(JSON.stringify(domWindow.localStorage)) as Record<string, string>).join();
    assert.ok(saved.includes("later") && !saved.includes("soon"), "the saved mark does not survive the link");
    // Further away than a timer can count: it is still judged on time.
    await card.pass(90 * 24 * 60 * MINUTE);
    assert.equal(card.tile("later").dataset.state, "unavailable");
  } finally { await card.close(); }
});

test("a link that expires while the card is being drawn again for another one is not missed (#1329)", async (t) => {
  const card = await open(t, [signed("first", NOW + MINUTE), signed("second", NOW + MINUTE + 1000), signed("later", NOW + 60 * MINUTE)]);
  try {
    const clock = Date.now;
    // The second one expires after the card was drawn without the first and before its next timer is set.
    const drawn = t.mock.method(Date, "now", () => clock() + (card.tile("first").dataset.state === "unavailable" ? 2000 : 0));
    await card.pass(MINUTE);
    assert.equal(card.tile("first").dataset.state, "unavailable");
    assert.equal(card.tile("second").dataset.state, "unavailable");
    assert.notEqual(card.tile("later").dataset.state, "unavailable");
    drawn.mock.restore();
    await card.pass(60 * MINUTE);
    assert.equal(card.tile("later").dataset.state, "unavailable", "the next one is still judged on time");
  } finally { await card.close(); }
});

test("a link written without slashes opens where the server read it to point (#1329)", async (t) => {
  const card = await open(t, [{ evidenceId: "short", uri: "https:evidence.example/short.png?v=1", sha256: "d".repeat(64) }]);
  try {
    assert.equal(card.tile("short").querySelector("a.btn")!.getAttribute("href"), "https://evidence.example/short.png?v=1");
  } finally { await card.close(); }
});

test("a page shown again judges links that expired while its timers slept (#1329)", async (t) => {
  const card = await open(t, [signed("soon", NOW + 5 * MINUTE)]);
  try {
    await card.review("soon");
    t.mock.timers.setTime(NOW + 6 * MINUTE);
    await act(async () => { domWindow.document.dispatchEvent(new domWindow.Event("visibilitychange")); });
    assert.equal(card.tile("soon").dataset.state, "unavailable");
    assert.equal(card.container.querySelector(".request-card-reasons")?.textContent,
      "This evidence is unavailable. Deny this request and ask for a new capture.");
  } finally { await card.close(); }
});

test("a link that expires between the last render and Approve is not sent as reviewed, and the server's reason is shown (#1329)", async (t) => {
  const refusal = 'Evidence "soon": its link has expired. Deny this request and ask for a new capture';
  const sent: unknown[] = [];
  const card = await open(t, [signed("later", NOW + 60 * MINUTE), signed("soon", NOW + 5 * MINUTE)], async (_id, body) => {
    sent.push(structuredClone(body));
    throw new ApiError(refusal, 409);
  });
  try {
    await card.review("later");
    await card.review("soon");
    // The clock passes the expiry, but no timer has fired yet.
    t.mock.method(Date, "now", () => NOW + 5 * MINUTE);
    await act(async () => { card.button("Approve").click(); });
    assert.deepEqual(sent, [{ requestId: "evidence", optionId: "approve", evidenceReviewed: ["later"] }]);
    assert.ok(card.container.textContent!.includes(refusal), card.container.textContent!);
    assert.equal(card.button("Deny").disabled, false);
  } finally { await card.close(); }
});

test("beside a control plane that doesn't judge evidence links, the card reads and approves as it always did (#1329)", async (t) => {
  const sent: unknown[] = [];
  const card = await open(t, [unsigned("private"), signed("expired", NOW - MINUTE), signed("soon", NOW + MINUTE)], async (_id, body) => {
    sent.push(structuredClone(body));
    return {} as never;
  }, false);
  try {
    await card.pass(2 * MINUTE);
    assert.doesNotMatch(card.container.textContent!, /unavailable|No authorization|Link expired/iu);
    for (const evidenceId of ["private", "expired", "soon"]) {
      assert.equal(card.tile(evidenceId).querySelector("a")?.textContent, "Open Link");
      await card.review(evidenceId);
    }
    await act(async () => { card.button("Approve").click(); });
    assert.deepEqual(sent, [{ requestId: "evidence", optionId: "approve", evidenceReviewed: ["private", "expired", "soon"] }]);
  } finally { await card.close(); }
});

test("a reconnect to another version of the control plane changes who judges the links of an open card (#1329)", async (t) => {
  const card = await open(t, [signed("later", NOW + 60 * MINUTE), signed("soon", NOW + MINUTE)]);
  try {
    await card.review("later");
    await card.review("soon");
    await card.pass(MINUTE);
    assert.equal(card.tile("soon").dataset.state, "unavailable");
    assert.equal(card.button("Approve").disabled, true);
    // The server was rolled back while the tab stayed open. Nothing of the old judgment keeps Approve off.
    await card.connect(false);
    assert.equal(card.tile("soon").querySelector("a")?.textContent, "Open Link");
    assert.doesNotMatch(card.container.textContent!, /unavailable/iu);
    assert.equal(card.mark("later")?.checked, true, "the other mark is kept");
    await card.review("soon");
    assert.equal(card.button("Approve").disabled, false);
    // Upgraded again: the mark given in between does not survive the server's rule.
    await card.connect(true);
    assert.equal(card.tile("soon").dataset.state, "unavailable");
    assert.equal(card.button("Approve").disabled, true);
    assert.equal(card.mark("later")?.checked, true);
    await card.connect(false);
    assert.equal(card.mark("soon")?.checked, false, "and does not come back by itself");
    assert.equal(card.mark("soon")?.disabled, true, "until the link is opened again");
    await card.review("soon");
    assert.equal(card.button("Approve").disabled, false);
    // The clock runs again as soon as links are judged.
    await card.connect(true);
    await card.pass(60 * MINUTE);
    assert.equal(card.tile("later").dataset.state, "unavailable");
  } finally { await card.close(); }
});
