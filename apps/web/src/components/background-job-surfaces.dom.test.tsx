import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { Window } from "happy-dom";
import {
  PROTOCOL_VERSION,
  type BackgroundDeliveryView,
  type ManagedBackgroundJobView,
  type SessionView,
} from "@wollipog/protocol";
import { api, type ApiClient } from "../api.js";
import { ApiProvider } from "../api-context.js";
import { installDomTestCleanup } from "../dom-test-cleanup.js";
import { formatClock } from "../format.js";
import { StoreProvider } from "../store.js";
import { UI_SOCKET_OPEN, type UiConnectionRuntime } from "../ui-transport.js";
import { AgentsPanel } from "./AgentsPanel.js";
import { BackgroundWorkPanel, backgroundJobPageKey } from "./BackgroundWorkPanel.js";
import { FeedbackProvider } from "./FeedbackProvider.js";

/**
 * What one job reads on each surface that shows it (#5151): its Background Work row, the Job Detail
 * page the row opens, and the same page opened from Agents. The clock is fixed and the text exact,
 * so a change to when a duration ticks, what ends it, or which jobs count as siblings shows here.
 */

const domWindow = new Window({ url: "http://localhost/" });
const globals: Record<string, unknown> = {
  window: domWindow,
  document: domWindow.document,
  navigator: domWindow.navigator,
  localStorage: domWindow.localStorage,
  Element: domWindow.Element,
  HTMLElement: domWindow.HTMLElement,
  HTMLButtonElement: domWindow.HTMLButtonElement,
  Node: domWindow.Node,
  ResizeObserver: domWindow.ResizeObserver,
  React,
  IS_REACT_ACT_ENVIRONMENT: true,
};
const prior = Object.fromEntries(
  Object.keys(globals).map((name) => [name, (globalThis as Record<string, unknown>)[name]]),
);
before(() => {
  for (const [name, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }
});
after(() => {
  for (const [name, value] of Object.entries(prior)) {
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }
  domWindow.close();
});
const { cleanup } = installDomTestCleanup(domWindow);

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const NOW = Date.UTC(2026, 0, 15, 12, 0, 0);
const TARGET = "job-shell-a1f3c9";

const job = (overrides: Partial<ManagedBackgroundJobView> = {}): ManagedBackgroundJobView => ({
  id: TARGET,
  parentTurnId: "turn-4",
  launchType: "shell",
  registeredAt: NOW - 10 * MINUTE,
  // Apart from the clock and from any finish, so a duration says which timestamp ended it.
  lastObservedAt: NOW - 2 * MINUTE,
  sourcePresent: true,
  ...overrides,
});
const finished = (overrides: Partial<ManagedBackgroundJobView> = {}) => job({
  terminalStatus: "completed", terminalObservedAt: NOW - 5 * MINUTE, continuationRequired: true, ...overrides,
});
const receipt = (overrides: Partial<BackgroundDeliveryView> = {}): BackgroundDeliveryView => ({
  parentTurnId: "turn-4", jobCount: 1, terminalCount: 1, ...overrides,
});

interface SurfaceCase {
  name: string;
  /** The first is the job the surfaces are read for. */
  jobs: ManagedBackgroundJobView[];
  session?: Partial<SessionView>;
  runnerOnline?: boolean;
  /** The badge on the row and on the page. */
  badge: string;
  /** The row's sentence and its duration. */
  row: [sentence: string, duration: string];
  /** The page's age in Started, and its facts between Started and Started By. */
  started?: string;
  facts: Record<string, string>;
  turn?: string;
  /** Stop Job… and any reason under it, or null where the page offers none. */
  stop?: string | null;
}

const connection: UiConnectionRuntime = {
  instanceId: "job-surfaces", runtimeKey: "job-surfaces",
  createSocket: () => ({ readyState: UI_SOCKET_OPEN, onopen: null, onmessage: null,
    onclose: null, onerror: null, send() {}, close() {} }), close() {},
};
const client: ApiClient = { ...api, childSessions: async () => { throw new Error("registry unavailable"); } };

async function mount(element: React.ReactElement): Promise<HTMLElement> {
  const happyContainer = domWindow.document.createElement("div");
  domWindow.document.body.append(happyContainer);
  const container = happyContainer as unknown as HTMLElement;
  const root = createRoot(container);
  cleanup(async () => { await act(async () => root.unmount()); container.remove(); });
  await act(async () => root.render(
    <ApiProvider client={client}><FeedbackProvider><StoreProvider connection={connection}>
      {element}
    </StoreProvider></FeedbackProvider></ApiProvider>,
  ));
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  return container;
}

const text = (element: Element | null | undefined) => element?.textContent ?? null;

async function click(element: HTMLElement | null | undefined) {
  assert.ok(element, "the control is on screen");
  await act(async () => element.click());
}

function readPage(page: Element | null) {
  assert.ok(page, "the job's page is open");
  return {
    name: page.getAttribute("aria-label"),
    badge: text(page.querySelector(":scope > .status")),
    facts: [...page.querySelectorAll(".facts > div")].map((entry) => [
      text(entry.querySelector("dt")),
      // Started By's value is its turn, beside View Turn.
      text(entry.querySelector("dd > span") ?? entry.querySelector("dd")),
    ]),
    stop: text(page.querySelector(".job-detail-stop")),
  };
}

const acknowledgements = [["before", undefined], ["after", NOW - MINUTE]] as const;
const cases: SurfaceCase[] = [
  {
    name: "a long-running job the runner still lists keeps ticking past the one-hour mark",
    jobs: [job({ registeredAt: NOW - 3 * HOUR - 25 * MINUTE, stalledSince: NOW - 2 * HOUR })],
    badge: "Running",
    row: ["Started 3h ago", "3h 25m"],
    started: "3h ago",
    facts: { "Running For": "3h 25m", "Last Activity": "2m ago", Result: "Returns to this conversation when the job finishes" },
    stop: "Stop Job…",
  },
  {
    name: "a finished job ends at its terminal timestamp",
    jobs: [finished()],
    badge: "Completed",
    row: ["Finished 5m ago", "5m 0s"],
    facts: { Duration: "5m 0s", Finished: "5m ago", "Last Activity": "2m ago",
      Result: "Waiting for the follow-up to return this result" },
  },
  {
    name: "a finished job without a terminal timestamp ends when it was last seen",
    jobs: [finished({ terminalStatus: "failed", terminalObservedAt: undefined })],
    badge: "Failed",
    row: ["Finished 2m ago", "8m 0s"],
    facts: { Duration: "8m 0s", "Last Activity": "2m ago", Result: "Waiting for the follow-up to return this result" },
  },
  {
    name: "a lost job ends when it was last seen",
    jobs: [job()],
    session: { backgroundWorkState: "orphaned" },
    badge: "Lost",
    row: ["Last seen 2m ago", "8m 0s"],
    facts: { Duration: "8m 0s", "Last Activity": "2m ago", Result: "Can't return to this conversation, because the job was lost" },
  },
  {
    name: "a job an offline runner can't vouch for ends when it was last seen",
    jobs: [job()],
    runnerOnline: false,
    badge: "Unverified",
    row: ["Last seen 2m ago", "8m 0s"],
    facts: { Duration: "8m 0s", "Last Activity": "2m ago", Result: "Returns to this conversation when the job finishes" },
  },
  {
    name: "a job the runner no longer lists ends when it was last seen",
    jobs: [job({ sourcePresent: false })],
    badge: "Unverified",
    row: ["Last seen 2m ago", "8m 0s"],
    facts: { Duration: "8m 0s", "Last Activity": "2m ago", Result: "Returns to this conversation when the job finishes" },
  },
  {
    name: "a finish recorded before the job was registered took no time, never a negative one",
    jobs: [finished({ registeredAt: NOW - 4 * MINUTE })],
    badge: "Completed",
    row: ["Finished 5m ago", "0ms"],
    started: "4m ago",
    facts: { Duration: "0ms", Finished: "5m ago", "Last Activity": "2m ago",
      Result: "Waiting for the follow-up to return this result" },
  },
  {
    name: "a job last seen before it was registered took no time",
    jobs: [job({ registeredAt: NOW - MINUTE, sourcePresent: false })],
    badge: "Unverified",
    row: ["Last seen 2m ago", "0ms"],
    started: "1m ago",
    facts: { Duration: "0ms", "Last Activity": "2m ago", Result: "Returns to this conversation when the job finishes" },
  },
  {
    name: "a running job registered ahead of this clock has taken no time",
    jobs: [job({ registeredAt: NOW + MINUTE })],
    badge: "Running",
    row: ["Started just now", "0ms"],
    started: "just now",
    facts: { "Running For": "0ms", "Last Activity": "2m ago", Result: "Returns to this conversation when the job finishes" },
    stop: "Stop Job…",
  },
  {
    name: "a duration that can't be measured is blank in the row and Unavailable on the page",
    jobs: [job({ sourcePresent: false, lastObservedAt: Number.NaN })],
    badge: "Unverified",
    row: ["Last seen ", ""],
    facts: { Duration: "Unavailable", "Last Activity": "Unavailable", Result: "Returns to this conversation when the job finishes" },
  },
  {
    name: "a finished job waits for its turn's one unfinished job",
    jobs: [finished(), job({ id: "job-monitor-7be210", launchType: "monitor" }),
      finished({ id: "job-agent-04d2e1", launchType: "agent" })],
    badge: "Completed",
    row: ["Result waits for the other job", "5m 0s"],
    facts: { Duration: "5m 0s", Finished: "5m ago", "Last Activity": "2m ago",
      Result: "Returns to this conversation when the other job finishes" },
  },
  {
    name: "a finished job counts every unfinished job of its turn and none of another's",
    jobs: [finished(), job({ id: "job-monitor-7be210", launchType: "monitor" }),
      job({ id: "job-agent-04d2e1", launchType: "agent" }), job({ id: "job-shell-0aa111", parentTurnId: "turn-3" })],
    badge: "Completed",
    row: ["Result waits for 2 other jobs", "5m 0s"],
    facts: { Duration: "5m 0s", Finished: "5m ago", "Last Activity": "2m ago",
      Result: "Returns to this conversation when the other 2 jobs finish" },
  },
  {
    name: "an unfinished job says nothing of its siblings",
    jobs: [job(), job({ id: "job-monitor-7be210", launchType: "monitor" }),
      finished({ id: "job-agent-04d2e1", launchType: "agent" })],
    badge: "Running",
    row: ["Started 10m ago", "10m 0s"],
    facts: { "Running For": "10m 0s", "Last Activity": "2m ago", Result: "Returns to this conversation when the job finishes" },
    stop: "Stop Job…",
  },
  {
    name: "a truncated list still waits for the running sibling its receipt reports",
    jobs: [finished(), finished({ id: "job-agent-04d2e1", launchType: "agent" })],
    session: { backgroundJobsTruncated: true, backgroundDeliveries: [receipt({ jobCount: 2, terminalCount: 2,
      watchdogState: "continuation_blocked", unfinishedSiblingJobs: 1 })] },
    badge: "Completed",
    row: ["Result waits for the other job", "5m 0s"],
    facts: { Duration: "5m 0s", Finished: "5m ago", "Last Activity": "2m ago",
      Result: "Returns to this conversation when the other job finishes" },
  },
  {
    name: "acknowledging that blocked result leaves it waiting, with its notification",
    jobs: [finished(), finished({ id: "job-agent-04d2e1", launchType: "agent" })],
    session: { backgroundJobsTruncated: true, backgroundDeliveries: [receipt({ jobCount: 2, terminalCount: 2,
      unfinishedSiblingJobs: 1, blockedResultRevision: "revision", blockedResultAcknowledgedAt: NOW - MINUTE,
      notificationQueuedAt: NOW - 3 * MINUTE })] },
    badge: "Completed",
    row: ["Result waits for the other job", "5m 0s"],
    facts: { Duration: "5m 0s", Finished: "5m ago", "Last Activity": "2m ago",
      Result: "Returns to this conversation when the other job finishes", Notification: "Queued" },
  },
  {
    name: "jobs of an unknown turn are never each other's siblings",
    jobs: [finished({ parentTurnId: "unknown" }),
      job({ id: "job-monitor-7be210", launchType: "monitor", parentTurnId: "unknown" })],
    session: { backgroundDeliveries: [receipt({ parentTurnId: "unknown", unfinishedSiblingJobs: 1 })] },
    badge: "Completed",
    row: ["Finished 5m ago", "5m 0s"],
    facts: { Duration: "5m 0s", Finished: "5m ago", "Last Activity": "2m ago",
      Result: "Waiting for the follow-up to return this result" },
    turn: "Unknown Turn",
  },
  ...acknowledgements.map(([when, acknowledgedAt]): SurfaceCase => ({
    name: `retries that ran out say so ${when} they are acknowledged`,
    jobs: [finished({ continuationId: "continuation", continuationSubmittedAt: NOW - 4 * MINUTE })],
    session: { backgroundDeliveries: [receipt({ continuationId: "continuation", retryExhaustedAt: NOW - 3 * MINUTE,
      retryExhaustionAcknowledgedAt: acknowledgedAt, notificationQueuedAt: NOW - 3 * MINUTE })] },
    badge: "Completed",
    row: ["Result return stopped", "5m 0s"],
    facts: { Duration: "5m 0s", Finished: "5m ago", "Last Activity": "2m ago",
      Result: "Automatic capacity retries ended before this result was accepted", Notification: "Queued" },
  })),
  ...acknowledgements.map(([when, acknowledgedAt]): SurfaceCase => ({
    name: `a missing result says so ${when} it is acknowledged`,
    jobs: [finished({ continuationId: "continuation", continuationAcceptedAt: NOW - 4 * MINUTE,
      continuationMissingResultAt: NOW - 3 * MINUTE })],
    session: { backgroundDeliveries: [receipt({ continuationId: "continuation", acceptedAt: NOW - 4 * MINUTE,
      missingResultAt: NOW - 3 * MINUTE, missingResultAcknowledgedAt: acknowledgedAt, notificationQueuedAt: NOW - 3 * MINUTE,
      notifications: [{ deliveryId: "d", endpointKey: "e", state: "shown", attemptCount: 1, shownAt: NOW - 3 * MINUTE }] })] },
    badge: "Completed",
    row: ["Result never arrived", "5m 0s"],
    facts: { Duration: "5m 0s", Finished: "5m ago", "Last Activity": "2m ago", Result: "Never reached this conversation",
      Notification: "Shown" },
  })),
];

for (const { name, jobs, session: overrides, runnerOnline = true, badge, row, started = "10m ago", facts, turn = "Turn 4",
  stop = null } of cases) {
  test(`a job's row and its page from Background Work and Agents: ${name} (#5151)`, async (t) => {
    t.mock.timers.enable({ apis: ["Date"], now: NOW });
    const session = {
      id: "session", runnerId: "runner", workspaceId: null, agentId: null, title: "Session", status: "running",
      driver: "claude-code", archived: false, createdAt: NOW - 4 * HOUR, updatedAt: NOW, lastEventAt: NOW,
      messageCount: 10, eventEpoch: 0, pendingApproval: null, worktreePath: "/work/repo",
      backgroundWorkTracking: "managed", backgroundWorkState: "running", backgroundJobsAvailable: true,
      backgroundJobs: jobs, backgroundDeliveries: [], ...overrides,
    } as unknown as SessionView;
    const shared = { session, runnerOnline, runnerProtocolVersion: PROTOCOL_VERSION,
      parentTurns: new Map([["turn-4", { eventId: 40, turn: 4 }]]), onViewTurn: () => {} };
    const jobRow = `[data-panel-page-key="${backgroundJobPageKey(TARGET)}"]`;
    const page = {
      name: "Shell Job a1f3c9",
      badge,
      facts: [["Started", `${started} at ${formatClock(jobs[0]!.registeredAt)}`], ...Object.entries(facts), ["Started By", turn]],
      stop,
    };

    const background = await mount(<BackgroundWorkPanel {...shared} />);
    const button = background.querySelector<HTMLButtonElement>(`.background-job-row${jobRow}`);
    assert.deepEqual([".status", ".row-sub", ".row-trail"].map((part) => text(button?.querySelector(part))), [badge, ...row],
      "the Background Work row");
    await click(button);
    assert.deepEqual(readPage(background.querySelector(".background-work-page .job-detail")), page,
      "Job Detail from Background Work");

    const agents = await mount(<AgentsPanel {...shared} items={[]} requestedId={null} onSelect={() => {}} />);
    await click([...agents.querySelectorAll<HTMLElement>('[role="radio"]')].find((option) => text(option)?.startsWith("All")));
    await click(agents.querySelector<HTMLButtonElement>(`.agents-panel ${jobRow}`));
    assert.deepEqual(readPage(agents.querySelector(".agents-page .job-detail")), page, "Job Detail from Agents");
  });
}
