import { createRoot } from "react-dom/client";
import {
  PROTOCOL_VERSION,
  type ControlPlaneToUi,
  type RunnerView,
  type SessionEvent,
  type SessionEventsResponse,
  type SessionView,
} from "@wollipog/protocol";
import { api, type ApiClient } from "../api.js";
import { ApiProvider } from "../api-context.js";
import { FeedbackProvider } from "../components/FeedbackProvider.js";
import { staticPinnedSummary } from "../components/pinned-summary-state.js";
import { SessionDetail } from "../components/SessionDetail.js";
import type { ViewNavigation } from "../navigation.js";
import { StoreProvider } from "../store.js";
import { UI_SOCKET_OPEN, type UiConnectionRuntime, type UiSocket } from "../ui-transport.js";
import "../styles.css";

/** A long session with the transcript minimap (#8), served in pages as the control plane would.
 * `?prompts=<n>` sets its length, `?theme=light|dark` the theme, and `?text=long` makes every message
 * and reply far longer than its line, some without a space to break at. `window.minimapFixture.stream(n)`
 * adds n live replies at the tail, and `reads` lists the pages the browser asked for. */
const params = new URLSearchParams(window.location.search);
document.documentElement.setAttribute("data-theme", params.get("theme") === "light" ? "light" : "dark");
const TURNS = Number(params.get("prompts") ?? "60");
const LONG = params.get("text") === "long";
const EVENTS_PER_TURN = 12;
const PAGE = 200;
const SESSION_ID = "minimap-e2e-session";
const START = Date.UTC(2026, 0, 5, 9, 0, 0);

const ASKS = [
  "Add a retry to the upload step when the connection drops",
  "Why does the export take so long on large projects?",
  "Move the validation into its own module and add tests for the empty case",
  "Can you check whether the settings page still reads the old key?",
  "Run the full suite and tell me what fails",
  "Make the table columns resizable, and remember the widths between visits",
  "Write the release notes for this week",
];
const ANSWERS = [
  "The upload now retries **three times** with a growing delay, and gives up with a clear message.",
  "Most of the time goes into reading every file twice. Reading once and reusing the result cuts it from 40 to 9 seconds.",
  "Done. The rules live in `validate.ts`, and the empty case has four tests.",
  "It does, in one place. I replaced it and removed the fallback, since nothing else writes that key.",
  "All 412 tests pass.",
  "Columns resize by dragging their edge, and the widths are saved for each table.",
  "I grouped the notes into *New*, *Fixed* and *Changed*, with one line for each item.",
];

/** `text`, or with `?text=long` a version that fits on no line: words on odd turns, one word on even. */
const sized = (text: string, turn: number) =>
  !LONG ? text : turn % 2 ? `${text} and then explain what changed`.repeat(6) : `/srv/${"exports-and-archives/".repeat(18)}report.json`;

const events: SessionEvent[] = [];
for (let turn = 1; turn <= TURNS; turn += 1) {
  const push = (payload: SessionEvent["payload"]) => {
    const seq = events.length + 1;
    events.push({ id: seq, sessionId: SESSION_ID, seq, ts: START + turn * 600_000 + seq * 1_000, payload });
  };
  push({ kind: "user_message", text: `${sized(ASKS[turn % ASKS.length]!, turn)} (${turn})`, images: [], turnId: `turn-${turn}` } as SessionEvent["payload"]);
  for (let step = 2; step < EVENTS_PER_TURN; step += 1) {
    push({ kind: "agent_message", final: true,
      text: `Step ${step - 1} of turn ${turn}. I read the files involved and noted what each one does before changing anything.` });
  }
  push({ kind: "agent_message", text: sized(ANSWERS[turn % ANSWERS.length]!, turn), final: true });
}
const prompts = events.filter((event) => event.payload.kind === "user_message")
  .map((event) => ({ seq: event.seq, text: (event.payload as { text: string }).text }));
const slice = (first: number, last: number) => events.slice(first - 1, last);
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const reads: string[] = [];
function turnPage(first: number): SessionEventsResponse {
  const last = Math.min(events.length, first + PAGE - 1);
  return { events: slice(first, last), eventEpoch: 0, turnStartSeq: first, nextAfter: last, tailSeq: events.length,
    hasMoreLater: last < events.length, hasMoreOlder: first > 1, cacheComplete: true };
}
const client = {
  ...api,
  session: () => new Promise<never>(() => {}),
  getSessionTurnStartPage: undefined,
  getSessionHistoryPreview: undefined,
  getSessionEventTailPage: async (_id: string, before: number | undefined) => {
    reads.push(before === undefined ? "tail" : `before ${before}`);
    const last = (before ?? events.length + 1) - 1;
    const first = Math.max(1, last - PAGE + 1);
    return { events: slice(first, last), eventEpoch: 0, nextBefore: first, hasMoreOlder: first > 1, cacheComplete: true, tailSeq: events.length };
  },
  getSessionEventPage: async (_id: string, after: number) => {
    reads.push(`after ${after}`);
    await wait(20);
    const last = Math.min(events.length, after + PAGE);
    return { events: slice(after + 1, last), eventEpoch: 0, nextAfter: last, tailSeq: events.length, hasMoreCached: last < events.length, cacheComplete: true };
  },
  getSessionTurnPage: async (_id: string, seq: number) => {
    reads.push(`turn ${seq}`);
    await wait(20);
    return turnPage(seq);
  },
  getSessionPromptOutline: async () => ({ prompts, truncated: false, eventEpoch: 0, cacheComplete: true }),
  getSessionPromptReply: async (_id: string, seq: number) => {
    reads.push(`reply ${seq}`);
    const turn = (seq - 1) / EVENTS_PER_TURN + 1;
    return { seq, eventEpoch: 0, reply: sized(ANSWERS[turn % ANSWERS.length]!, turn), final: true, running: false };
  },
} as unknown as ApiClient;

const runner = {
  runnerId: "runner-1", hostname: "studio", displayName: "Studio", os: "linux", version: "1", status: "online",
  agents: [], workspaces: [], connectedAt: 1, lastSeen: 1, protocolVersion: PROTOCOL_VERSION,
} as unknown as RunnerView;
const session = {
  id: SESSION_ID, runnerId: runner.runnerId, workspaceId: null, workspaceName: null, projectId: null, agentId: "claude",
  agentName: "Claude Code", title: "Speed Up the Export", status: "idle", column: "review", useWorktree: false,
  worktreePath: null, archived: false, createdAt: START, updatedAt: START, lastEventAt: null, messageCount: events.length,
  eventEpoch: 0, preview: null, pendingApproval: null, driver: "claude-code", model: null, effort: null,
  permissionMode: null, tokensIn: 0, tokensOut: 0, costUsd: 0, adopted: false,
} as unknown as SessionView;

let socket: FixtureSocket | null = null;
class FixtureSocket implements UiSocket {
  readonly readyState = UI_SOCKET_OPEN;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor() {
    socket = this;
    setTimeout(() => {
      this.onopen?.();
      this.push({
        type: "snapshot",
        capabilities: { sessionSubscriptionsV2: false, boundedDelivery: false, paginatedSessionHistory: false, projects: true },
        runners: [runner], boxes: [], projects: [], sessions: [session],
      } as unknown as ControlPlaneToUi);
    }, 0);
  }
  push(message: ControlPlaneToUi) { this.onmessage?.({ data: JSON.stringify(message) }); }
  send() {}
  close() {}
}

declare global {
  interface Window { minimapFixture: { reads: string[]; stream: (count: number) => void } }
}
window.minimapFixture = {
  reads,
  stream(count) {
    for (let index = 0; index < count; index += 1) {
      const seq = events.length + 1;
      const event: SessionEvent = { id: seq, sessionId: SESSION_ID, seq, ts: START + seq * 1_000,
        payload: { kind: "agent_message", text: `Live reply ${seq}`, final: true } };
      events.push(event);
      socket?.push({ type: "session_event", event });
    }
  },
};

const connection: UiConnectionRuntime = {
  instanceId: SESSION_ID, runtimeKey: `${SESSION_ID}:1`, createSocket: () => new FixtureSocket(), close() {},
};
const navigation: ViewNavigation = { current: () => ({ name: "session", id: SESSION_ID }), push() {}, listen: () => () => {} };
const rightPanel = {
  open: false, mode: "background" as const, width: 400, dragging: false, subagentTarget: null, expanded: false,
  toggle() {}, openMode() {}, show() {}, setMode() {}, setWidth() {}, setExpanded() {}, setDragging() {}, close() {},
  selectSubagent() {}, showSubagent() {}, consumeSubagentFocusRequest() {},
};

createRoot(document.getElementById("root")!).render(
  <FeedbackProvider>
    <ApiProvider client={client}>
      <StoreProvider connection={connection} navigation={navigation}>
        <main style={{ display: "flex", flexDirection: "column", height: "100vh", background: "var(--bg)" }}>
          <SessionDetail sessionId={SESSION_ID} mode="expanded" rightPanel={rightPanel} onOpenTerminal={() => {}}
            pinnedSummary={staticPinnedSummary(false)} composerDraftLoader={async () => null} />
        </main>
      </StoreProvider>
    </ApiProvider>
  </FeedbackProvider>,
);
