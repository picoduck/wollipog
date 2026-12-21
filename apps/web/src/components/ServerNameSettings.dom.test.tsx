import assert from "node:assert/strict";
import { test } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { Window } from "happy-dom";
import type { ServerNameView, UpdateServerNameRequest } from "@wollipog/protocol";
import { api, ApiError } from "../api.js";
import { installDomTestCleanup } from "../dom-test-cleanup.js";
import { assertNoDomNode, assertSameDomNode } from "../dom-test-assertions.js";
import { ServerNameSettings, SERVER_NAME_READ_ONLY } from "./ServerNameSettings.js";

const dom = new Window({ url: "http://localhost/" });
installDomTestCleanup(dom);
for (const [name, value] of Object.entries({
  window: dom, document: dom.document, navigator: dom.navigator, localStorage: dom.localStorage,
  HTMLElement: dom.HTMLElement, HTMLButtonElement: dom.HTMLButtonElement, HTMLInputElement: dom.HTMLInputElement,
  Event: dom.Event, MouseEvent: dom.MouseEvent, KeyboardEvent: dom.KeyboardEvent, Node: dom.Node, React, IS_REACT_ACT_ENVIRONMENT: true,
  requestAnimationFrame: dom.requestAnimationFrame.bind(dom), cancelAnimationFrame: dom.cancelAnimationFrame.bind(dom),
  getComputedStyle: dom.getComputedStyle.bind(dom),
})) Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });

const field = (container: HTMLElement) => container.querySelector<HTMLInputElement>(".setting-row input")!;
const description = (container: HTMLElement) => container.querySelector(".setting-row-desc:not([aria-hidden])")?.textContent;

async function type(container: HTMLElement, value: string) {
  await act(async () => {
    const input = field(container);
    input.focus();
    Object.getOwnPropertyDescriptor(dom.HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new dom.InputEvent("input", { bubbles: true }) as unknown as Event);
    // happy-dom's input event alone doesn't reach React's change tracking; a key event does.
    input.dispatchEvent(new dom.KeyboardEvent("keyup", { bubbles: true }) as unknown as Event);
  });
}
const retryButton = (container: HTMLElement) => [...container.querySelectorAll("button")].find((button) => button.textContent === "Retry");
async function settle() {
  for (let i = 0; i < 5; i += 1) await act(async () => { await new Promise((resolve) => dom.setTimeout(resolve, 0)); });
}
async function press(container: HTMLElement, key: string) {
  await act(async () => {
    field(container).dispatchEvent(new dom.KeyboardEvent("keydown", { key, bubbles: true }) as unknown as Event);
  });
  await settle();
}

async function mount(read: () => Promise<ServerNameView>, write: (input: UpdateServerNameRequest) => Promise<ServerNameView>) {
  const get = api.serverName;
  const put = api.setServerName;
  api.serverName = read;
  api.setServerName = write;
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(<ServerNameSettings />));
  await settle();
  assert.equal(field(container)?.disabled ?? false, false, "the read has answered");
  return {
    container,
    unmount: async () => {
      await act(async () => root.unmount()); container.remove();
      api.serverName = get; api.setServerName = put;
    },
  };
}

test("an admin names the server on Enter, sees Saved, and clears it with an empty field (#5404)", async () => {
  const saves: Array<string | null> = [];
  let stored: string | null = null;
  const { container, unmount } = await mount(
    async () => ({ serverName: stored, canConfigure: true }),
    async ({ serverName }) => { saves.push(serverName); stored = serverName; return { serverName, canConfigure: true }; },
  );
  try {
    assert.equal(container.querySelector(".settings-group-title")?.textContent, "Installed App");
    assert.equal(container.querySelector(".settings-group-scope")?.textContent, "This Server");
    assert.equal(container.querySelector(".setting-row-title")?.textContent, "Server Name");
    assert.equal(field(container).value, "");
    assert.equal(field(container).placeholder, "Wollipog", "an empty field means the plain name");
    assert.equal(saves.length, 0, "opening Settings saves nothing");
    const about = container.querySelector(".settings-group-foot details")!;
    assert.match(about.textContent ?? "", /Anyone who can reach this server's address can read this name/);

    await type(container, "  Studio ");
    await press(container, "Enter");
    assert.deepEqual(saves, ["Studio"], "the trimmed name is sent once");
    assert.equal(field(container).value, "Studio");
    assert.ok(container.querySelector(".setting-row-saved"), "the Saved check shows");
    assert.equal(container.querySelector("[role=status]")?.textContent, "Server Name saved");

    await press(container, "Enter");
    assert.equal(saves.length, 1, "an unchanged name is not saved again");

    await type(container, "x".repeat(31));
    assertNoDomNode(container.querySelector(".setting-row-saved"), "an edit retires the last save's check");
    await press(container, "Enter");
    assertNoDomNode(container.querySelector(".setting-row-saved"), "an invalid name never shows Saved beside its error");
    assert.equal(saves.length, 1);

    await type(container, "");
    await act(async () => { field(container).blur(); });
    assert.deepEqual(saves, ["Studio", null], "leaving an emptied field clears the name");
  } finally { await unmount(); }
});

test("an invalid name shows why under the field and is never sent; Escape restores the saved name", async () => {
  const saves: Array<string | null> = [];
  const { container, unmount } = await mount(
    async () => ({ serverName: "Studio", canConfigure: true }),
    async ({ serverName }) => { saves.push(serverName); return { serverName, canConfigure: true }; },
  );
  try {
    await type(container, "x".repeat(31));
    await press(container, "Enter");
    assert.equal(saves.length, 0);
    assert.equal(field(container).getAttribute("aria-invalid"), "true");
    const error = document.getElementById(field(container).getAttribute("aria-describedby")!);
    assert.equal(error?.textContent, "Use 30 characters or fewer.");
    await press(container, "Escape");
    assert.equal(field(container).value, "Studio");
    assert.equal(field(container).getAttribute("aria-invalid"), null);
  } finally { await unmount(); }
});

test("a field of spaces is an error, not a way to clear the name", async () => {
  const saves: Array<string | null> = [];
  const { container, unmount } = await mount(
    async () => ({ serverName: "Studio", canConfigure: true }),
    async ({ serverName }) => { saves.push(serverName); return { serverName, canConfigure: true }; },
  );
  try {
    await type(container, "   ");
    await press(container, "Enter");
    assert.deepEqual(saves, [], "nothing is sent");
    assert.equal(description(container), "Enter a name, or clear the field to use the default.");
    await act(async () => { field(container).blur(); });
    await settle();
    assert.deepEqual(saves, [], "leaving the field doesn't send it either");
  } finally { await unmount(); }
});

test("pasting a name with a line break is refused with the reason, not silently joined", async () => {
  const saves: Array<string | null> = [];
  const { container, unmount } = await mount(
    async () => ({ serverName: "Studio", canConfigure: true }),
    async ({ serverName }) => { saves.push(serverName); return { serverName, canConfigure: true }; },
  );
  const paste = async (text: string) => {
    const data = new dom.DataTransfer();
    data.setData("text/plain", text);
    const event = new dom.ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: data });
    await act(async () => { field(container).dispatchEvent(event as unknown as Event); });
    return event.defaultPrevented;
  };
  try {
    assert.equal(await paste("Build\nServer"), true, "the paste never reaches the field");
    assert.equal(description(container), "Remove line breaks, tabs and other control characters.");
    assert.equal(field(container).value, "Studio");
    assert.deepEqual(saves, []);
    assert.equal(await paste("Garage"), false, "an ordinary name pastes as usual");

    // Replacing the name: the field is emptied, the paste is refused, then focus leaves.
    await type(container, "");
    assert.equal(await paste("Build\nServer"), true);
    assert.equal(field(container).value, "");
    await act(async () => { field(container).blur(); });
    await settle();
    await press(container, "Enter");
    assert.deepEqual(saves, [], "neither leaving the field nor Enter clears the name past the refusal");
    assert.equal(description(container), "Remove line breaks, tabs and other control characters.", "the reason stays");
    await type(container, "Garage");
    await press(container, "Enter");
    assert.deepEqual(saves, ["Garage"], "an edit answers the reason, and the field saves again");
  } finally { await unmount(); }
});

test("Escape during a pending save keeps the text, and Retry after a failure sends it again", async () => {
  const outcomes: Array<(view: ServerNameView | Error) => void> = [];
  const saves: Array<string | null> = [];
  const { container, unmount } = await mount(
    async () => ({ serverName: "Studio", canConfigure: true }),
    ({ serverName }) => {
      saves.push(serverName);
      return new Promise<ServerNameView>((resolve, reject) => {
        outcomes.push((outcome) => outcome instanceof Error ? reject(outcome) : resolve(outcome));
      });
    },
  );
  try {
    await type(container, "Garage");
    await press(container, "Enter");
    await press(container, "Escape");
    assert.equal(field(container).value, "Garage", "Escape waits for the pending save");
    await act(async () => outcomes[0]!(new ApiError("database is locked", 500)));
    await settle();
    assert.equal(field(container).value, "Garage");
    const retry = retryButton(container)!;
    await act(async () => retry.click());
    await settle();
    assert.deepEqual(saves, ["Garage", "Garage"], "Retry sends the text that failed");
    assert.equal(field(container).value, "Garage");
    await act(async () => outcomes[1]!({ serverName: "Garage", canConfigure: true }));
    await settle();
    assert.ok(container.querySelector(".setting-row-saved"));
    assertNoDomNode(container.querySelector("[role=alert]"));
  } finally { await unmount(); }
});

test("a failed save's Retry goes once the admin keeps, edits or restores the name, so it can't undo them", async () => {
  // Each failure here is a lost answer: the server stored the name, then the response never arrived.
  let fail = true;
  let stored: string | null = "Studio";
  const saves: Array<string | null> = [];
  const { container, unmount } = await mount(
    async () => ({ serverName: stored, canConfigure: true }),
    async ({ serverName }) => {
      saves.push(serverName);
      stored = serverName;
      if (fail) throw new ApiError("Bad Gateway", 502);
      return { serverName, canConfigure: true };
    },
  );
  try {
    // Clearing seems to fail; the admin types the old name back and presses Enter to keep it.
    await type(container, "");
    await press(container, "Enter");
    assert.deepEqual(saves, [null]);
    assert.ok(retryButton(container), "the failed clear offers Retry");
    await type(container, "Studio");
    assert.ok(retryButton(container) === undefined, "typing the name back retires the failed clear");
    await press(container, "Enter");
    assert.deepEqual(saves, [null, "Studio"], "the failure left the stored name unknown, so keeping it is sent");
    fail = false;
    await act(async () => retryButton(container)!.click());
    await settle();
    assert.deepEqual(saves, [null, "Studio", "Studio"], "Retry now sends the name the admin kept, never the clear");
    assert.equal(stored, "Studio");
    assert.ok(container.querySelector(".setting-row-saved"));
    await press(container, "Enter");
    assert.equal(saves.length, 3, "once confirmed, an unchanged name is not sent again");

    // Escape after a lost answer drops Retry and reads the server's name again, so the field shows
    // what was really stored, and leaving it writes nothing.
    fail = true;
    await type(container, "Garage");
    await press(container, "Enter");
    assert.ok(retryButton(container));
    await press(container, "Escape");
    assert.equal(field(container).value, "Garage", "the lost save was stored, and Settings now says so");
    assert.ok(retryButton(container) === undefined);
    fail = false;
    await act(async () => { field(container).blur(); });
    await settle();
    assert.deepEqual(saves, [null, "Studio", "Studio", "Garage"], "Escape and leaving the field send nothing");

    // Editing after a failure retires it too; the edit is what saves next.
    fail = true;
    await type(container, "Shed");
    await press(container, "Enter");
    assert.ok(retryButton(container));
    await type(container, "Attic");
    assert.ok(retryButton(container) === undefined);
    fail = false;
    await press(container, "Enter");
    assert.deepEqual(saves, [null, "Studio", "Studio", "Garage", "Shed", "Attic"]);
    assert.equal(stored, "Attic");
    assert.equal(field(container).value, "Attic");
  } finally { await unmount(); }
});

test("Escape after a failed save never writes this tab's cached name over another tab's save", async () => {
  let stored: string | null = "Studio";
  let reads = 0;
  const saves: Array<string | null> = [];
  let release: (() => void) | undefined;
  const { container, unmount } = await mount(
    async () => {
      reads += 1;
      // The second read is held, so the test can leave the field while it is in flight.
      if (reads === 2) await new Promise<void>((resolve) => { release = resolve; });
      return { serverName: stored, canConfigure: true };
    },
    async ({ serverName }) => { saves.push(serverName); throw new ApiError("Bad Gateway", 502); },
  );
  try {
    await type(container, "");
    await press(container, "Enter");
    assert.deepEqual(saves, [null], "this tab's clear never reached the server");
    stored = "Attic"; // Another tab saves meanwhile.
    await press(container, "Escape");
    assert.equal(field(container).disabled, false, "the field stays enabled during the read, so it keeps focus");
    assert.equal(field(container).readOnly, true, "but takes no edits until the read answers");
    assertSameDomNode(document.activeElement, field(container));
    await press(container, "Escape");
    assert.equal(reads, 2, "a second Escape lets the pending read finish rather than starting another");
    await act(async () => release!());
    await settle();
    assert.equal(field(container).value, "Attic", "Escape shows the name the server holds");
    assertSameDomNode(document.activeElement, field(container), "focus stayed in the field");
    assert.equal(field(container).readOnly, false);
    await act(async () => { field(container).blur(); });
    await settle();
    assert.deepEqual(saves, [null], "leaving the field after the read sends nothing");
    assert.equal(stored, "Attic");
  } finally { await unmount(); }
});

test("leaving the field while Escape's read is in flight sends nothing, and a failed read takes no edits", async () => {
  let reads = 0;
  const saves: Array<string | null> = [];
  let answer: ((ok: boolean) => void) | undefined;
  const { container, unmount } = await mount(
    async () => {
      reads += 1;
      if (reads >= 2 && !(await new Promise<boolean>((resolve) => { answer = resolve; }))) throw new ApiError("Bad Gateway", 502);
      return { serverName: "Studio", canConfigure: true };
    },
    async ({ serverName }) => { saves.push(serverName); throw new ApiError("Bad Gateway", 502); },
  );
  try {
    await type(container, "Garage");
    await press(container, "Enter");
    await press(container, "Escape");
    await act(async () => { field(container).blur(); });
    await settle();
    assert.deepEqual(saves, ["Garage"], "a blur during the read sends nothing");
    await act(async () => answer!(false));
    await settle();
    assert.equal(field(container).disabled, true, "without a name it can vouch for, the field takes no edits");
    assert.ok(retryButton(container), "the failed read offers Retry");
    await act(async () => retryButton(container)!.click());
    await settle();
    await act(async () => answer!(true));
    await settle();
    assert.equal(field(container).value, "Studio");
    assert.equal(field(container).disabled, false);
    assert.deepEqual(saves, ["Garage"]);
  } finally { await unmount(); }
});

test("the field holds still while a save is pending, so the answer can't replace a newer edit", async () => {
  let release: (view: ServerNameView) => void = () => undefined;
  const saves: Array<string | null> = [];
  const { container, unmount } = await mount(
    async () => ({ serverName: null, canConfigure: true }),
    ({ serverName }) => { saves.push(serverName); return new Promise<ServerNameView>((resolve) => { release = resolve; }); },
  );
  try {
    await type(container, "Studio");
    await press(container, "Enter");
    assert.deepEqual(saves, ["Studio"]);
    assert.equal(field(container).readOnly, true, "read-only while the save is in flight");
    await press(container, "Enter");
    assert.equal(saves.length, 1, "no second save while the first is pending");
    await act(async () => release({ serverName: "Studio", canConfigure: true }));
    await settle();
    assert.equal(field(container).readOnly, false);
    assert.equal(field(container).value, "Studio");
    assert.ok(container.querySelector(".setting-row-saved"));
  } finally { await unmount(); }
});

test("the server's refusal of a name is shown under the field; other failures offer Retry", async () => {
  let fail: ApiError = new ApiError("Remove line breaks, tabs and other control characters.", 400);
  const { container, unmount } = await mount(
    async () => ({ serverName: null, canConfigure: true }),
    async () => { throw fail; },
  );
  try {
    await type(container, "Studio");
    await press(container, "Enter");
    assert.equal(description(container), "Remove line breaks, tabs and other control characters.");
    fail = new ApiError("database is locked", 500);
    await press(container, "Enter");
    assertNoDomNode(container.querySelector("[role=alert]"), "the refused name isn't resent until the field changes");
    await type(container, "Studio 2");
    await press(container, "Enter");
    const alert = container.querySelector("[role=alert]");
    assert.match(alert?.textContent ?? "", /The Server Name wasn't saved/);
    const retry = [...container.querySelectorAll("button")].find((button) => button.textContent === "Retry");
    assert.ok(retry, "the group's failure offers Retry");
    fail = new ApiError("still locked", 500);
    await act(async () => retry.click());
    await settle();
    assert.match(container.querySelector("[role=alert]")?.textContent ?? "", /The Server Name wasn't saved/, "Retry repeats the save");
  } finally { await unmount(); }
});

test("someone who can't change it sees the name read-only, and an older server shows nothing", async () => {
  const saves: unknown[] = [];
  const viewer = await mount(async () => ({ serverName: "Studio", canConfigure: false }), async (input) => { saves.push(input); throw new Error("unreachable"); });
  try {
    assert.equal(field(viewer.container).value, "Studio");
    assert.equal(field(viewer.container).readOnly, true);
    assert.equal(description(viewer.container), SERVER_NAME_READ_ONLY);
    await press(viewer.container, "Enter");
    assert.equal(saves.length, 0);
  } finally { await viewer.unmount(); }

  const older = await mount(async () => { throw new ApiError("Not Found", 404); }, async () => { throw new Error("unreachable"); });
  try {
    assertNoDomNode(older.container.querySelector(".settings-group"));
    assert.equal(older.container.textContent, "");
  } finally { await older.unmount(); }
});
