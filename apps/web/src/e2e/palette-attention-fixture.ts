import { attentionRequestRank, type PendingApproval, type SessionReminderView, type SessionView } from "@wollipog/protocol";

/**
 * A supervisor's busy instance for the palette's Needs Your Input and Ready for Review (#5362):
 * near-identical sessions in two projects, ten waiting for the person, five with a result to
 * assess, and one of each kind that must stay out. Every name is fictional and every time is fixed,
 * so a capture under a fixed clock is reproducible.
 */
export const ATTENTION_FIXTURE_NOW = Date.parse("2026-03-02T15:00:00Z");

export const ATTENTION_IDS = {
  /** The most urgent request, then the next ones in the Sessions list's order. */
  east: "s_2b7e10c4a9f1",
  west: "s_2b7e54d8b6c3",
  manifests: "s_6d03a5e7f284",
  /** Its machine is offline. */
  offline: "s_c93e07b5d16a",
  /** Waiting too, past the rows the palette shows. */
  north: "s_2b7e98f2c1a7",
  /** A campaign root whose children ask the person something. */
  campaign: "s_4c1d90be72a5",
  /** Reported by a control plane that sends no attention facts. */
  olderPeer: "s_81f6c2a09e35",
  /** Results to assess, newest first. */
  carrierGuide: "s_ab35e7c09d62",
  coldStart: "s_3a8c5be9f217",
  header: "s_92e4b05cd813",
  /** Kept out of both groups. */
  orchestratorOwned: "s_5fa9d3176ce0",
  snoozed: "s_e85f16b0d7c2",
  archived: "s_b6a07e5f41c9",
  running: "s_7be14d02fa98",
  quiet: "s_60f2d4a1b9ce",
  secondQuiet: "s_08d6f1e4a37b",
} as const;

export const ATTENTION_OFFLINE_RUNNER = "runner-2";

const PROJECT = {
  workspaceId: "workspace-harborline",
  workspaceName: "Harborline Freight Dispatch and Regional Route Planning Platform",
};
const SECOND_PROJECT = { workspaceId: "workspace-lantern", workspaceName: "Lantern Docs" };

const ago = (minutes: number) => ATTENTION_FIXTURE_NOW - minutes * 60_000;

function row(id: string, minutesAgo: number, title: string, over: Partial<SessionView> = {}): SessionView {
  const at = ago(minutesAgo);
  return {
    id,
    title,
    runnerId: "runner-1",
    ...PROJECT,
    agentId: "claude",
    agentName: "Claude Code",
    driver: "claude-code",
    status: "idle",
    column: "review",
    useWorktree: false,
    worktreePath: null,
    archived: false,
    createdAt: at - 3_600_000,
    updatedAt: at,
    lastEventAt: at,
    messageCount: 4,
    preview: "Waiting for the next prompt.",
    pendingApproval: null,
    attention: { version: 1, humanActions: [], meaningfulAt: at, result: null, acknowledgedRevision: null },
    model: null,
    effort: null,
    permissionMode: null,
    tokensIn: 0,
    tokensOut: 0,
    costUsd: 0,
    adopted: false,
    ...over,
  } as SessionView;
}

function approval(id: string): PendingApproval {
  return {
    requestId: `request-${id}`,
    title: "Run the migration",
    options: [
      { optionId: "allow", name: "Allow", kind: "allow_once" },
      { optionId: "deny", name: "Deny", kind: "reject_once" },
    ],
  };
}

function question(id: string): PendingApproval {
  return {
    requestId: `request-${id}`,
    title: "Which region first?",
    kind: "question",
    options: [],
    questions: [{ id: "0", question: "Which region first?", options: [] }],
  };
}

/** A question a provider restart interrupted: the most urgent kind. */
const interrupted = (id: string): PendingApproval => ({ ...question(id), recoveryReason: "provider_restart" });
const budget = (id: string): PendingApproval => ({ ...approval(id), title: "Raise the cost budget", kind: "cost_budget" });

/** Waiting for the person, with the attention facts the control plane derives from the request. */
function waiting(
  id: string,
  minutesAgo: number,
  title: string,
  request: PendingApproval = approval(id),
  over: Partial<SessionView> = {},
): SessionView {
  const at = ago(minutesAgo);
  return row(id, minutesAgo, title, {
    status: "input_required",
    column: "input_required",
    pendingApproval: request,
    attention: {
      version: 1,
      humanActions: [{ requestId: request.requestId, rank: attentionRequestRank(request), requestedAt: at }],
      meaningfulAt: at,
      result: null,
      acknowledgedRevision: null,
    },
    ...over,
  });
}

/** Finished, with a result nobody has assessed yet. */
function ready(id: string, minutesAgo: number, title: string, over: Partial<SessionView> = {}): SessionView {
  const at = ago(minutesAgo);
  return row(id, minutesAgo, title, {
    attention: {
      version: 1,
      humanActions: [],
      meaningfulAt: at,
      result: { revision: `result-${id}`, at, owner: "human" },
      acknowledgedRevision: null,
    },
    ...over,
  });
}

/** The same session once the person has answered it: it works on, and owes them nothing. */
export function answered(session: SessionView): SessionView {
  return {
    ...session,
    status: "running",
    column: "running",
    pendingApproval: null,
    attention: { ...session.attention!, humanActions: [], result: null },
  };
}

/** A session that has just asked for the most urgent thing on the instance. */
export function urgentArrival(): SessionView {
  return waiting("s_00aa11bb22cc", 0, "Fix the dispatch retry timeout for region coast", interrupted("s_00aa11bb22cc"));
}

export const ATTENTION_TITLES = {
  east: "Fix the dispatch retry timeout for region east",
  west: "Fix the dispatch retry timeout for region west",
  north: "Fix the dispatch retry timeout for region north",
  manifests: "Reconcile the regional carrier manifests with the overnight route plan before the morning dispatch window opens",
} as const;

/** The live sessions, in no useful order. */
export function attentionFixture(): SessionView[] {
  return [
    row(ATTENTION_IDS.running, 1, "Fix the dispatch retry timeout for region central", { status: "running", column: "running" }),
    row(ATTENTION_IDS.quiet, 71, "Profile the route planner's warm start"),
    row(ATTENTION_IDS.secondQuiet, 97, "Draft the carrier offboarding guide", SECOND_PROJECT),
    ready(ATTENTION_IDS.coldStart, 12, "Profile the route planner's cold start"),
    ready(ATTENTION_IDS.carrierGuide, 7, "Draft the carrier onboarding guide", SECOND_PROJECT),
    ready(ATTENTION_IDS.header, 34, "Repaint the booking page header"),
    ready("s_19d3c7a2f640", 55, "Repaint the booking page footer"),
    ready("s_d71f3a86e02b", 63, "Repaint the booking page sidebar"),
    waiting("s_f0417c9ad2e8", 18, "Backfill the route history for region east"),
    waiting("s_f04182bd61c5", 17, "Backfill the route history for region west"),
    waiting("s_f0419e37a0b2", 16, "Backfill the route history for region north"),
    waiting(ATTENTION_IDS.north, 31, ATTENTION_TITLES.north, question(ATTENTION_IDS.north)),
    waiting(ATTENTION_IDS.manifests, 60, ATTENTION_TITLES.manifests, question(ATTENTION_IDS.manifests)),
    waiting(ATTENTION_IDS.west, 44, ATTENTION_TITLES.west, budget(ATTENTION_IDS.west)),
    waiting(ATTENTION_IDS.east, 9, ATTENTION_TITLES.east, interrupted(ATTENTION_IDS.east)),
    row(ATTENTION_IDS.campaign, 21, "Dispatch Reliability Campaign: Wave 2", {
      role: "orchestrator", status: "running", column: "running", campaignRequests: { human: 2, orchestrator: 1 },
    }),
    row(ATTENTION_IDS.olderPeer, 38, "Tidy the depot address book", {
      status: "input_required", column: "input_required",
      pendingApproval: { ...question(ATTENTION_IDS.olderPeer), requestedAt: ago(38) }, attention: undefined,
    }),
    waiting(ATTENTION_IDS.offline, 52, "Rotate the depot label templates", question(ATTENTION_IDS.offline), {
      runnerId: ATTENTION_OFFLINE_RUNNER,
    }),
    // Its Orchestrator answers it, so it never reads as the person's.
    row(ATTENTION_IDS.orchestratorOwned, 14, "Fix the dispatch retry timeout for region south", {
      parentSessionId: ATTENTION_IDS.campaign, status: "input_required", column: "input_required",
      pendingApproval: approval(ATTENTION_IDS.orchestratorOwned),
      pendingRequestOwners: {
        human: 0,
        orchestrator: 1,
        requests: [{ requestId: `request-${ATTENTION_IDS.orchestratorOwned}`, owner: "orchestrator" }],
      },
    }),
    waiting(ATTENTION_IDS.snoozed, 80, "Archive the retired depot map"),
  ];
}

/** Archived while it still held a request. */
export function archivedWaitingSession(): SessionView {
  return waiting(ATTENTION_IDS.archived, 60 * 24 * 40, "Retire the paper manifest scanner", undefined, {
    archived: true, status: "completed", column: "done",
  });
}

export function attentionReminders(): SessionReminderView[] {
  return [{
    reminderId: "reminder-snoozed",
    sessionId: ATTENTION_IDS.snoozed,
    scheduledFor: ATTENTION_FIXTURE_NOW + 86_400_000,
    timeZone: "UTC",
    originalExpression: "tomorrow",
    wakePolicy: "until_activity",
    state: "pending",
    revision: 1,
    createdAt: 1,
    updatedAt: 1,
  }];
}
