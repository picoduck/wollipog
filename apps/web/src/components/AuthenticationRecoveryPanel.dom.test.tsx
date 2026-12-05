import { fireDomEvent } from "./test-dom-events.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { Window } from "happy-dom";
import {
  RUNNER_CAPABILITY_MIN_PROTOCOL,
  type PendingApproval,
  type ProviderAuthenticationAccountOption,
  type ProviderAuthenticationCurrentIdentity,
  type RunnerView,
  type SessionView,
} from "@wollipog/protocol";
import { api, ApiError, type ApiClient } from "../api.js";
import { ApiProvider } from "../api-context.js";
import {
  AuthenticationRecoveryPanel,
  authenticationAccountChoiceApplies,
  authenticationRecoveryPanelApplies,
} from "./AuthenticationRecoveryPanel.js";
import { assertNoDomNode, textBefore } from "../dom-test-assertions.js";

const domWindow = new Window({ url: "http://localhost/session/session-auth" });
domWindow.localStorage.setItem("wollipog.hide-account-emails", "true");
for (const [name, value] of Object.entries({
  window: domWindow,
  document: domWindow.document,
  navigator: domWindow.navigator,
  HTMLElement: domWindow.HTMLElement,
  HTMLButtonElement: domWindow.HTMLButtonElement,
  Element: domWindow.Element,
  Node: domWindow.Node,
  Event: domWindow.Event,
  MouseEvent: domWindow.MouseEvent,
  KeyboardEvent: domWindow.KeyboardEvent,
  getComputedStyle: domWindow.getComputedStyle.bind(domWindow),
  React,
  IS_REACT_ACT_ENVIRONMENT: true,
})) Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });

const tick = () => new Promise<void>((resolve) => domWindow.setTimeout(resolve, 0));
const EMAIL = "person@example.test";
const CARD = "provider-auth:recovery-1";

const approval: PendingApproval = {
  kind: "authentication",
  requestId: CARD,
  title: "Authentication Required — Claude Code",
  options: [{ optionId: "auth:revalidate", name: "Retry", kind: "allow_once" }],
};

function session(overrides: Partial<SessionView> = {}): SessionView {
  return {
    id: "session-auth",
    runnerId: "runner-1",
    title: "Session",
    status: "input_required",
    driver: "claude-code",
    providerAccountId: "claude-work",
    providerAccountLabel: "Claude Work",
    pendingApproval: approval,
    ...overrides,
  } as SessionView;
}

test("baseline decisions keep their consent explanation instead of the ordinary sign-in panel", () => {
  const codex = session({ driver: "codex-app-server" });
  assert.equal(authenticationRecoveryPanelApplies(codex,
    { ...approval, context: { providerRecoveryBaseline: true } }), false);
  for (const optionId of ["auth:baseline:review", "auth:baseline:opaque-confirmation"]) {
    const baseline = { ...approval, options: [...approval.options,
      { optionId, name: "Review Recovery Baseline", kind: "allow_once" }] };
    assert.equal(authenticationRecoveryPanelApplies(codex, baseline), false);
    assert.equal(authenticationAccountChoiceApplies(codex, baseline, runner()), false);
  }
  const ordinary = { ...approval, options: [...approval.options,
    { optionId: "auth:baseline:preview", name: "Review Recovery Baseline", kind: "allow_once" }] };
  assert.equal(authenticationRecoveryPanelApplies(codex, ordinary), true);
});

function runner(overrides: Partial<RunnerView> = {}): RunnerView {
  return {
    runnerId: "runner-1",
    protocolVersion: RUNNER_CAPABILITY_MIN_PROTOCOL.providerAuthenticationAccountRecovery,
    canManage: true,
    providerAccounts: [],
    providerLogins: [],
    ...overrides,
  } as unknown as RunnerView;
}

const accounts: ProviderAuthenticationAccountOption[] = [
  { id: "claude-work", label: "Claude Work", authStatus: "authenticated", availability: "current" },
  { id: "claude-personal", label: "Claude Personal", authStatus: "authenticated", availability: "available" },
  { id: "claude-old", label: "Claude Old", authStatus: "unauthenticated", availability: "sign_in_required" },
  { id: "claude-maybe", label: "Claude Maybe", authStatus: "unknown", availability: "status_unknown" },
];

function client(options: {
  identity?: ProviderAuthenticationCurrentIdentity;
  select?: (input: { requestId: string; providerAccountId: string; expectedProviderAccountId: string | null }) => Promise<void>;
} = {}) {
  const calls = { identity: 0, accounts: 0, selections: [] as unknown[], signIns: [] as unknown[] };
  const value = {
    ...api,
    authenticationCurrentIdentity: async (_id: string, requestId: string) => {
      assert.equal(requestId, CARD);
      calls.identity += 1;
      return {
        identity: options.identity ??
          { status: "authenticated" as const, emailSupported: true, email: EMAIL, observedAt: Date.now() - 2 * 60_000 },
      };
    },
    authenticationAccounts: async () => {
      calls.accounts += 1;
      return { accounts };
    },
    selectAuthenticationAccount: async (
      _id: string,
      input: { requestId: string; providerAccountId: string; expectedProviderAccountId: string | null },
    ) => {
      calls.selections.push(input);
      await options.select?.(input);
      return { accepted: true as const };
    },
    startProviderLogin: async (_runnerId: string, input: unknown) => {
      calls.signIns.push(input);
      return {} as never;
    },
  } as ApiClient;
  return { value, calls };
}

/** A fact's value, by its Title Case label. */
function fact(container: HTMLElement, label: string): HTMLElement | null {
  const term = [...container.querySelectorAll("dt")].find((dt) => dt.textContent === label);
  return (term?.nextElementSibling as HTMLElement | null) ?? null;
}

async function render(element: React.ReactElement, apiClient: ApiClient) {
  const container = domWindow.document.createElement("div") as unknown as HTMLDivElement;
  domWindow.document.body.append(container as never);
  const root = createRoot(container);
  const draw = async (next: React.ReactElement) => {
    await act(async () => {
      root.render(<ApiProvider client={apiClient}>{next}</ApiProvider>);
      await tick();
      await tick();
    });
  };
  await draw(element);
  return {
    container,
    draw,
    button: (name: string) => [...container.querySelectorAll<HTMLButtonElement>("button")]
      .find((button) => (button.getAttribute("aria-label") ?? button.textContent?.trim()) === name),
    cleanup: async () => {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

test("the facts keep the provider email hidden until Show Email, which reveals only Signed In Now", async () => {
  const api = client();
  const view = await render(
    <AuthenticationRecoveryPanel
      session={session({ providerAccountLabel: "work@example.test" })}
      approval={approval}
      runner={runner()}
      runnerOnline
    />,
    api.value,
  );
  try {
    assert.equal(api.calls.identity, 1);
    assert.equal(view.container.innerHTML.includes(EMAIL), false, "the hidden email is absent from text and attributes");
    assert.equal(view.container.innerHTML.includes("work@example.test"), false, "so is an email-shaped session label");
    assert.deepEqual([...view.container.querySelectorAll("dt")].map((dt) => dt.textContent),
      ["This Session Uses", "Signed In Now", "Last Checked"]);
    // The configured label is never presented as verified: its help says so.
    assert.match(fact(view.container, "This Session Uses")!.textContent ?? "",
      /A name chosen on this machine; the provider has not confirmed it\./);
    assert.equal(fact(view.container, "Last Checked")!.textContent, "2m ago");
    assert.equal(view.container.querySelector("[title]")?.outerHTML ?? null, null, "no title tooltips");

    const reveal = view.button("Show Email");
    assert.ok(reveal);
    await act(async () => { reveal.click(); await tick(); });
    assert.equal(fact(view.container, "Signed In Now")!.textContent?.includes(EMAIL), true);
    assert.equal(view.container.innerHTML.includes("work@example.test"), false, "Show Email reveals only Signed In Now");
    const hide = view.button("Hide Email");
    assert.ok(hide);
    await act(async () => { hide.click(); await tick(); });
    assert.equal(view.container.innerHTML.includes(EMAIL), false);
  } finally {
    await view.cleanup();
  }
});

test("Signed In Now says what the provider reported instead of inferring an account", async () => {
  const cases: Array<[ProviderAuthenticationCurrentIdentity, string]> = [
    [{ status: "authenticated", emailSupported: true, email: null, observedAt: 1 }, "Claude Code didn't supply an account email."],
    [{ status: "authenticated", emailSupported: false, email: null, observedAt: 1 }, "Claude Code doesn't report an account email."],
    [{ status: "unauthenticated", emailSupported: true, email: null, observedAt: 1 }, "No account"],
    [{ status: "unknown", emailSupported: true, email: null, observedAt: 1 }, "Claude Code couldn't confirm the account."],
  ];
  for (const [identity, expected] of cases) {
    const api = client({ identity });
    const view = await render(
      <AuthenticationRecoveryPanel session={session()} approval={approval} runner={runner()} runnerOnline />,
      api.value,
    );
    try {
      assert.equal(fact(view.container, "Signed In Now")!.textContent, expected);
      assert.equal(view.button("Show Email"), undefined);
    } finally {
      await view.cleanup();
    }
  }
});

test("the sentence under the facts names the situation and what the primary does", async () => {
  const extra = {
    different: [{ optionId: "auth:accept-current", name: "Use Current Account", kind: "allow_once" }],
    signedOut: [{ optionId: "auth:login", name: "Start Sign-In", kind: "allow_once" }],
    readOnly: [],
  } as const;
  const expected = {
    different: "Claude Code is signed in to a different account than this session uses. Use Current Account continues " +
      "this session with it.",
    signedOut: "Claude Code is signed out. Start Sign-In signs in on this machine, and the session continues.",
    readOnly: "Wollipog can't start a sign-in here. Sign in to Claude Code on the machine as the request details " +
      "describe, then choose Retry.",
  };
  for (const key of ["different", "signedOut", "readOnly"] as const) {
    const request = { ...approval, options: [...extra[key], ...approval.options] } as PendingApproval;
    const view = await render(
      <AuthenticationRecoveryPanel session={session()} approval={request} runner={runner()} runnerOnline />,
      client().value,
    );
    try {
      assert.equal(view.container.querySelector(".sign-in-sentence")?.textContent, expected[key], key);
    } finally {
      await view.cleanup();
    }
  }
});

test("the sentence never claims a mismatch Signed In Now cannot show", async () => {
  const different = { ...approval, options: [
    { optionId: "auth:accept-current", name: "Use Current Account", kind: "allow_once" }, ...approval.options,
  ] } as PendingApproval;
  const older = await render(
    <AuthenticationRecoveryPanel session={session()} approval={different}
      runner={runner({ protocolVersion: RUNNER_CAPABILITY_MIN_PROTOCOL.providerAuthenticationAccountRecovery - 1 })}
      runnerOnline />,
    client().value,
  );
  try {
    assert.equal(older.container.querySelector(".sign-in-sentence")?.textContent,
      "This machine's runner can't tell which account Claude Code uses. Use Current Account continues this session " +
      "with whatever account Claude Code is signed in to.");
  } finally {
    await older.cleanup();
  }
  // While the check runs, the sentence says so; then it states only what Signed In Now shows.
  let resolve: (identity: ProviderAuthenticationCurrentIdentity) => void = () => undefined;
  const deferred = {
    ...client().value,
    authenticationCurrentIdentity: () => new Promise<{ identity: ProviderAuthenticationCurrentIdentity }>((done) => {
      resolve = (identity) => done({ identity });
    }),
  } as ApiClient;
  const checking = await render(
    <AuthenticationRecoveryPanel session={session()} approval={different} runner={runner()} runnerOnline />, deferred);
  try {
    assert.match(checking.container.querySelector(".sign-in-sentence")?.textContent ?? "",
      /^Checking which account Claude Code uses\. Use Current Account continues/);
    await act(async () => { resolve({ status: "authenticated", emailSupported: true, email: EMAIL, observedAt: 1 }); await tick(); });
    assert.match(checking.container.querySelector(".sign-in-sentence")?.textContent ?? "",
      /^Claude Code is signed in to a different account than this session uses\./, "an email shown: the mismatch is a fact");
  } finally {
    await checking.cleanup();
  }
  for (const identity of [
    { status: "unknown" as const, emailSupported: true, email: null, observedAt: 1 },
    { status: "unauthenticated" as const, emailSupported: true, email: null, observedAt: 1 },
    { status: "authenticated" as const, emailSupported: true, email: null, observedAt: 1 },
    { status: "authenticated" as const, emailSupported: false, email: null, observedAt: 1 },
  ]) {
    const view = await render(
      <AuthenticationRecoveryPanel session={session()} approval={different} runner={runner()} runnerOnline />,
      client({ identity }).value,
    );
    try {
      assert.match(view.container.querySelector(".sign-in-sentence")?.textContent ?? "",
        /^Wollipog couldn't check which account Claude Code uses\./, JSON.stringify(identity));
    } finally {
      await view.cleanup();
    }
  }
});

test("Retry runs the recheck, then reads the identity again; it is absent without one", async () => {
  const api = client();
  const runs: string[] = [];
  const view = await render(
    <AuthenticationRecoveryPanel
      session={session()}
      approval={approval}
      runner={runner()}
      runnerOnline
      recheck={{ run: async () => { runs.push("auth:revalidate"); }, busy: false, disabled: false }}
    />,
    api.value,
  );
  try {
    const check = view.button("Retry");
    assert.ok(check && fact(view.container, "Last Checked")!.contains(check), "Retry is on the Last Checked fact");
    assert.ok(check.classList.contains("sm") && check.classList.contains("ghost"));
    await act(async () => { check.click(); await tick(); await tick(); });
    assert.deepEqual(runs, ["auth:revalidate"]);
    assert.equal(api.calls.identity, 2);
    await view.draw(<AuthenticationRecoveryPanel session={session()} approval={approval} runner={runner()} runnerOnline />);
    assert.equal(view.button("Retry"), undefined, "Retry is the card's primary instead");
  } finally {
    await view.cleanup();
  }
});

test("while a sign-in runs only the session's account is a fact, and the sign-in renders below", async () => {
  const api = client();
  const signingIn = { ...approval, title: "Signing In — Claude Code",
    options: [{ optionId: "auth:cancel", name: "Cancel Sign-In", kind: "reject_once" }] } as PendingApproval;
  const login = { operationId: "op-1", accountId: "claude-work", label: "Claude Work", provider: "claude",
    status: "awaiting_code", expectsCode: true, sessionId: "session-auth", startedAt: 1 };
  const view = await render(
    <AuthenticationRecoveryPanel session={session()} approval={signingIn}
      runner={runner({ providerLogins: [login] } as unknown as Partial<RunnerView>)} runnerOnline />,
    api.value,
  );
  try {
    assert.deepEqual([...view.container.querySelectorAll("dt")].map((dt) => dt.textContent), ["This Session Uses"]);
    assert.equal(api.calls.identity, 0);
    const card = view.container.querySelector<HTMLElement>(".provider-login-card");
    assert.ok(card);
    assert.equal(card.dataset.embedded, "true");
    assert.deepEqual([...card.querySelectorAll("button")].map((button) => button.textContent), ["Submit Code"],
      "the card's Cancel Sign-In is the only cancel");
    assert.equal(card.querySelector(".primary")?.outerHTML ?? null, null);
    assert.equal(card.querySelector(".provider-login-head")?.outerHTML ?? null, null,
      "This Session Uses already names the account; the sentence carries the status");
    assert.equal(view.container.querySelector(".sign-in-sentence")?.textContent,
      "Sign in to Claude Code with Open Provider Sign-In, then paste the authorization code here.");
  } finally {
    await view.cleanup();
  }
});

test("a device-code sign-in in the recovery panel copies exactly its code with Copy Device Code (#3521)", async () => {
  const copied: string[] = [];
  Object.defineProperty(domWindow.navigator, "clipboard", {
    configurable: true,
    value: { writeText: async (text: string) => { copied.push(text); } },
  });
  const api = client();
  const signingIn = { ...approval, title: "Signing In — Codex",
    options: [{ optionId: "auth:cancel", name: "Cancel Sign-In", kind: "reject_once" }] } as PendingApproval;
  const login = { operationId: "op-1", accountId: "codex-work", label: "Codex Work", provider: "codex",
    status: "waiting_for_provider", verificationUrl: "https://auth.openai.com/codex/device", userCode: "ABCD-EFGH",
    expectsCode: false, sessionId: "session-auth", startedAt: 1 };
  const view = await render(
    <AuthenticationRecoveryPanel session={session()} approval={signingIn}
      runner={runner({ providerLogins: [login] } as unknown as Partial<RunnerView>)} runnerOnline />,
    api.value,
  );
  try {
    const card = view.container.querySelector<HTMLElement>(".provider-login-card")!;
    assert.equal(card.querySelector(".provider-login-device-code > .code-well > code")?.textContent, "ABCD-EFGH");
    assertNoDomNode(card.querySelector("input"), "a device-code sign-in has nothing to paste");
    const copy = card.querySelector<HTMLButtonElement>('.code-well > button[aria-label="Copy Device Code"]');
    assert.ok(copy?.matches(".icon-btn.sm"));
    const buttons = card.querySelectorAll("button");
    assert.ok(buttons.length === 1 && buttons[0] === copy, "Copy Device Code is the sign-in's only button");
    await act(async () => { copy.click(); await tick(); await tick(); });
    assert.deepEqual(copied, ["ABCD-EFGH"]);
    assert.ok(copy.classList.contains("copy-status-copied"));
  } finally {
    await view.cleanup();
    Reflect.deleteProperty(domWindow.navigator, "clipboard");
  }
});

test("a code pasted into the recovery panel's sign-in is never in the DOM, before or after a failed request (#3529)", async () => {
  const submitted: string[] = [];
  const api = client();
  const signingIn = { ...approval, title: "Signing In — Claude Code",
    options: [{ optionId: "auth:cancel", name: "Cancel Sign-In", kind: "reject_once" }] } as PendingApproval;
  const login = { operationId: "op-1", accountId: "claude-work", label: "Claude Work", provider: "claude",
    status: "awaiting_code", expectsCode: true, sessionId: "session-auth", startedAt: 1 };
  const view = await render(
    <AuthenticationRecoveryPanel session={session()} approval={signingIn}
      runner={runner({ providerLogins: [login] } as unknown as Partial<RunnerView>)} runnerOnline />,
    {
      ...api.value,
      submitProviderLoginCode: async (_runnerId: string, _operationId: string, code: string) => {
        submitted.push(code);
        throw new TypeError("Failed to fetch");
      },
    } as ApiClient,
  );
  try {
    const card = view.container.querySelector<HTMLElement>(".provider-login-card")!;
    const input = card.querySelector<HTMLInputElement>('input[type="password"]')!;
    await act(async () => { fireDomEvent.change(input, { target: { value: "recovery-secret" } }); });
    assert.equal(view.button("Submit Code")?.disabled, false);
    assert.doesNotMatch(view.container.innerHTML, /recovery-secret/, "a typed code is not in the DOM");
    await act(async () => { fireDomEvent.submit(card.querySelector("form")!); await tick(); await tick(); });
    assert.deepEqual(submitted, ["recovery-secret"]);
    assert.equal(card.querySelector(".form-error")?.textContent, "Failed to fetch");
    assert.doesNotMatch(view.container.innerHTML, /recovery-secret/, "a code whose request failed is not in the DOM");
  } finally {
    await view.cleanup();
  }
});

test("a refused account choice elsewhere reads the identity again", async () => {
  const api = client();
  const view = await render(
    <AuthenticationRecoveryPanel session={session()} approval={approval} runner={runner()} runnerOnline />,
    api.value,
  );
  try {
    assert.equal(api.calls.identity, 1);
    await view.draw(<AuthenticationRecoveryPanel session={session()} approval={approval} runner={runner()} runnerOnline refreshKey={1} />);
    assert.equal(api.calls.identity, 2);
    assertNoDomNode(view.container.querySelector(".auth-recovery-accounts"),
      "the Machine's other accounts are not on the card (#2208)");
  } finally {
    await view.cleanup();
  }
});

test("an account change while the card is open discards the old identity and fetches it again", async () => {
  const api = client();
  const view = await render(
    <AuthenticationRecoveryPanel session={session()} approval={approval} runner={runner()} runnerOnline />,
    api.value,
  );
  try {
    await act(async () => { view.button("Show Email")!.click(); await tick(); });
    assert.ok(view.container.innerHTML.includes(EMAIL));
    await view.draw(
      <AuthenticationRecoveryPanel
        session={session({ providerAccountId: "claude-personal", providerAccountLabel: "Claude Personal" })}
        approval={approval}
        runner={runner()}
        runnerOnline
      />,
    );
    assert.equal(api.calls.identity, 2);
    assert.equal(view.container.innerHTML.includes(EMAIL), false, "a revealed email is hidden again for the new state");
  } finally {
    await view.cleanup();
  }
});

test("offline and older runners keep the card usable with clear guidance and no identity request", async () => {
  const offline = client();
  const offlineView = await render(
    <AuthenticationRecoveryPanel session={session()} approval={approval} runner={runner()} runnerOnline={false} />,
    offline.value,
  );
  try {
    assert.equal(fact(offlineView.container, "Signed In Now")!.textContent, "Unknown while the runner is offline.");
    assert.equal(offline.calls.identity + offline.calls.accounts, 0);
  } finally {
    await offlineView.cleanup();
  }

  const older = client();
  const olderRunner = runner({ protocolVersion: RUNNER_CAPABILITY_MIN_PROTOCOL.providerAuthenticationAccountRecovery - 1 });
  const olderView = await render(
    <AuthenticationRecoveryPanel session={session()} approval={approval} runner={olderRunner} runnerOnline />,
    older.value,
  );
  try {
    assert.match(fact(olderView.container, "Signed In Now")!.textContent ?? "",
      /This machine's runner can't report the signed-in account\. Update and restart the runner to see it\./);
    assert.equal(fact(olderView.container, "Last Checked")!.textContent, "Not checked");
    assert.equal(older.calls.identity + older.calls.accounts, 0);
    assert.equal(authenticationAccountChoiceApplies(session(), approval, olderRunner), false,
      "an older runner cannot switch accounts, so the card offers no Choose Another Account…");
  } finally {
    await olderView.cleanup();
  }
});

test("the account panel applies only to open provider recovery, not to retained-message follow-ups", () => {
  assert.equal(authenticationRecoveryPanelApplies(session(), approval), true);
  assert.equal(authenticationRecoveryPanelApplies(session(), {
    ...approval,
    requestId: `${CARD}:retained-messages`,
  }), false);
  assert.equal(authenticationRecoveryPanelApplies(session({ driver: "acp" }), approval), false);
  assert.equal(authenticationRecoveryPanelApplies(session(), {
    ...approval,
    options: [{ optionId: "auth:dismiss", name: "Dismiss Recovery", kind: "reject_once" }],
  }), false, "a dismiss-only card from an unprobeable context has no runner recovery to act on");
});

test("Choose Another Account… applies only where the session can switch accounts", () => {
  assert.equal(authenticationAccountChoiceApplies(session(), approval, runner()), true);
  assert.equal(authenticationAccountChoiceApplies(session({ providerAccountId: undefined }), approval, runner()), true,
    "a session on the machine's default sign-in can choose an added account (#1743)");
  assert.equal(authenticationAccountChoiceApplies(session(), {
    ...approval,
    options: [{ optionId: "auth:cancel", name: "Cancel Sign-In", kind: "reject_once" }],
  }, runner()), false, "not while a sign-in runs");
});
