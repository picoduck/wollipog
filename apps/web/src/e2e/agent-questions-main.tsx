import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { CAMPAIGN_HANDOFF_QUESTION_KEY, ONE_ACTION_APPROVE_LABEL, oneActionApprovalOption, ownerQuestionAgentQuestions, presentOwnerQuestionRequest,
  scopeProposalAgentQuestions, summarizeQuestionAnswers, type AgentQuestion,
  type CampaignIssueScopeSnapshot, type CampaignScopeProposal, type OwnerDecisionSnapshot,
  type PendingApproval, type SessionView, type WorkflowDecisionOption, type WorkflowDecisionResourceSnapshot,
  type WorkflowDecisionView } from "@wollipog/protocol";
import { api, type ApiClient } from "../api.js";
import { ApiProvider } from "../api-context.js";
import { focusSessionRequest, useQuestionDraftRetirement } from "../components/SessionApproval.js";
import { ComposerQuestionResponse, type AnswerField } from "../components/ComposerQuestionResponse.js";
import { QueuedMessages } from "../components/QueuedMessages.js";
import { EventTimeline, type TimelineRevealRequest } from "../components/EventTimeline.js";
import { SESSION_NOTICE_RANK, SessionNoticeSlot, type SessionNoticeEntry } from "../components/SessionNoticeSlot.js";
import { RequestDock } from "../components/requests/RequestDock.js";
import { RequestKindIcon, pendingRequestsTitle } from "../components/requests/request-meta.js";
import { useQuestionWhereAsked } from "../components/requests/where-asked.js";
import type { TimelineItem } from "../timeline.js";
import { QuestionRowGallery } from "./question-row-gallery.js";
import { ResolverGallery, SignInResolverGallery } from "./resolver-gallery.js";
import { setQuestionResponseStyle, useQuestionResponseStyle } from "../question-response-style.js";
import { useSessionReadingKeys } from "../useSessionReadingKeys.js";
import { useFollowTail } from "../useFollowTail.js";
import { SessionStatusButton } from "../components/SessionStatusButton.js";
import { sessionHeaderStatusSummary } from "../session-row-status.js";
import { useDismissiblePopover } from "../components/interactions.js";
import { withPresentedOwnerQuestions } from "../owner-question-presentation.js";
import "../styles.css";

interface AnswerCall {
  sessionId: string;
  requestId: string;
  answers: Record<string, string | string[]>;
  action?: "submit" | "dismiss";
}

declare global {
  interface Window {
    agentQuestionCalls: AnswerCall[];
    /** Approve and Do Not Proceed presses on a workflow decision card, as sent. */
    agentDecisionCalls: Array<{ sessionId: string; requestId: string; optionId: string }>;
    replaceAgentQuestion(): void;
    rerenderAgentQuestion(): void;
    clearAgentQuestion(): void;
    releaseAgentQuestion(): void;
    setAgentQuestionOnline(online: boolean): void;
    setAgentQuestionKeyboard(open: boolean): void;
  }
}

const params = new URLSearchParams(window.location.search);
if (params.has("theme")) document.documentElement.dataset.theme = params.get("theme") === "light" ? "light" : "dark";
setQuestionResponseStyle(["composer", "text"].includes(params.get("style") ?? "") ? "composer" : "interactive");
const initialOnline = params.get("offline") !== "1";
const shouldFail = params.get("failure") === "1";
// The session around the question, as SessionDetail lays it out (#2205): the transcript with the
// question's marker after `before` rows and before `after` rows, and the request dock above the
// composer. `keyboard=1` simulates the software keyboard open; `unloaded=1` leaves the question's
// event out of a fully loaded transcript, so Show Where Asked can't find it.
const rowsBefore = Number(params.get("before") ?? 12);
const rowsAfter = Number(params.get("after") ?? 2);
const keyboardOpen = params.get("keyboard") === "1";
const questionUnloaded = params.get("unloaded") === "1";
const recoveryRequired = params.get("recovery") === "1";
const recoveryCanResume = recoveryRequired && params.get("resume") === "1";
// `more=1` puts a second request behind the question, so the dock leads with "+1 More Request".
const waitingRequests: PendingApproval[] = params.get("more") === "1" ? [{
  kind: "question",
  requestId: "ask-waiting",
  title: "Workflow Decision",
  options: [],
  questions: [{ id: "next", question: "Which wave lands next?", options: [{ label: "First" }, { label: "Second" }] }],
}] : [];
// `queued=N` lines N messages up in the composer's queue tray, as a session waiting on the question
// does (#2786).
const queuedPrompts = Array.from({ length: Number(params.get("queued") ?? 0) }, (_, index) => ({
  id: `queued-${index + 1}`,
  text: `Queued follow-up ${index + 1}: run the next check once the question is answered`,
  steerable: false,
  liveQueueObserved: true,
  editable: true,
  editRevision: "r1",
}));
const queuedSteering = {
  runnerProtocolVersion: 200,
  runnerOnline: true,
  sessionStatus: "input_required",
  activeTurnId: "turn-1",
  supportsSteering: true,
  policyPaused: false,
  inputPending: true,
  queueHeld: false,
  stopPending: false,
} as const;
// `notice=1` gives the session a condition of its own, which waits behind the card's "+1 More".
const noticeEntries: SessionNoticeEntry[] = params.get("notice") === "1" ? [{
  key: "archived",
  severity: "warning",
  rank: SESSION_NOTICE_RANK.archived,
  title: "Session Archived",
  render: () => <p>This session is archived.</p>,
}] : [];
// Keycaps are a fine pointer's hints; the session shows them where a keyboard is likely (#2196).
const showKeyHints = params.get("keys") === "1";
let shouldHold = params.get("hold") === "1";
let releasePending: (() => void) | null = null;

const shortQuestions: AgentQuestion[] = [{
  id: "language",
  header: "Language",
  question: "Which language should the example use?",
  multiSelect: false,
  options: [
    { label: "TypeScript", description: "Use the existing Node.js toolchain." },
    { label: "Python", description: "Use a standalone script." },
  ],
}];

const signedEvidenceUrl = "https://evidence.example/private/mobile-capture.png?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=temporary-access-key&X-Amz-Signature=very-long-private-signature#full-resolution";
const richQuestions: AgentQuestion[] = [
  {
    id: "target",
    allowOther: false,
    header: "Target",
    question: `Choose **one** deployment target.\n\n- \`staging\` for verification\n- production after approval`,
    context: `Review the [release guide](https://docs.example/release) and evidence at ${signedEvidenceUrl}`,
    options: [{ label: "Staging" }, { label: "Production" }],
  },
  {
    id: "checks",
    header: "Checks",
    question: "Select the required checks:\n\n1. **Unit tests**\n2. Browser tests",
    context: `Keep ${signedEvidenceUrl} available for comparison.`,
    multiSelect: true,
    options: [{ label: "Unit Tests" }, { label: "Browser Tests" }],
  },
];

const longDescription = "A deliberately long description that wraps across several lines on a narrow phone while remaining understandable and tappable.";
const longQuestions: AgentQuestion[] = [
  {
    id: "strategy",
    header: "Strategy",
    question: "Choose the release strategy after reviewing all of these deliberately detailed options.",
    multiSelect: false,
    options: [
      { label: "Canary", description: longDescription },
      { label: "Blue-Green", description: longDescription },
      { label: "Rolling", description: longDescription },
      { label: "Regional", description: longDescription },
    ],
  },
  {
    id: "checks",
    header: "Checks",
    question: "Select every validation that should run before the release is promoted.",
    multiSelect: true,
    options: [
      { label: "Unit Tests", description: longDescription },
      { label: "Browser Tests", description: longDescription },
      { label: "Accessibility Audit", description: longDescription },
      { label: "Smoke Test", description: longDescription },
    ],
  },
  {
    id: "window",
    header: "Window",
    question: "Choose the final deployment window after considering the detailed operational tradeoffs.",
    multiSelect: false,
    options: [
      { label: "Morning", description: longDescription },
      { label: "Afternoon", description: longDescription },
      { label: "Evening", description: longDescription },
      { label: "Overnight", description: longDescription },
    ],
  },
];

// A question whose text alone is taller than the card's cap above the transcript (#2196).
const longTextQuestions: AgentQuestion[] = [{
  id: "plan",
  header: "Plan",
  question: Array.from({ length: 30 }, (_, index) => `Paragraph ${index + 1} explains one more part of the plan.`).join("\n\n"),
  options: [{ label: "Proceed" }, { label: "Hold" }],
}];

// A long question whose options have multi-line descriptions that expand when selected (#5082).
const longTextDescriptionQuestions: AgentQuestion[] = [{
  ...longTextQuestions[0]!,
  options: [
    { label: "Approve Publish", description: longDescription },
    { label: "Hold", description: "Leave the verified draft unpublished." },
    { label: "Stage Longer Verification", description: `${longDescription} Keep reviewing every check before continuing.` },
  ],
}];

// The same question with enough answers that, expanded, the first can scroll up under the head line
// (#2786).
const longChoiceQuestions: AgentQuestion[] = [{
  ...longTextQuestions[0]!,
  options: ["Proceed", "Hold", "Split the Plan", "Ask Again Later", "Escalate", "Close It"].map((label) => ({ label })),
}];

// A phone types Something Else in the composer (#4714): a waiting child, as reported, then a note.
const somethingElseQuestions: AgentQuestion[] = [{
  id: "runner",
  header: "Runner",
  question: "The runner hasn't picked up the child session yet. What should I do?",
  context: "It has waited in the runner's queue for two hours.",
  options: [
    { label: "I'll Check the Runner (Recommended)", description: "You inspect or restart the runner; I wait for it to pick up the child." },
    { label: "Replace the Child", description: "I stop the waiting child and start a fresh one from the same pull request." },
    { label: "Keep Waiting", description: "Leave it queued; I check again on each wake." },
  ],
}, {
  id: "after",
  header: "Afterwards",
  question: "Once it runs, should I merge the pull request myself?",
  options: [{ label: "Yes, Merge It" }, { label: "No, Ask Me First" }],
}];

// A question with no options that asks only for words, with a long context, as an Owner Question
// asking for evidence does: a phone types it in the composer too.
const wordsOnlyQuestions: AgentQuestion[] = [{
  id: "evidence",
  header: "Owner Question",
  question: "What evidence is available for the recovery route, role and network isolation before granting the key?",
  context: "Please provide a short redacted summary or the location of your policy test results. The pilot checks " +
    "call for the intended role, an independent tested owner recovery route, confirmation that the machine is idle " +
    "and outside hosting, private-only reachability, and denied lateral traffic from workers. If you have no policy " +
    "results, say so and I'll identify the minimum further check. Please omit credentials.",
  options: [],
  allowOther: true,
}];

// Complete Markdown drafts taller than the composer viewport (#3256).
const issueDraftQuestions: AgentQuestion[] = [{
  id: "review", header: "Review",
  question: "Review these proposed issues before answering.\n\n" +
    Array.from({ length: 3 }, (_, index) => `## Proposed Issue ${index + 1}\n\n` +
      "### Problem\n\nLong questions must remain readable before answering.\n\n" +
      "### Proposed Behavior\n\nKeep the complete review available.\n\n" +
      "### Acceptance Criteria\n\n" +
      Array.from({ length: 8 }, (_, item) => `- Check ${index + 1}.${item + 1}: preserve the answer and keep every part of the draft reachable.`).join("\n") +
      "\n\n### Security and Compatibility\n\nNone. Presentation only.").join("\n\n") +
    "\n\nEnd of proposed issues.",
  options: [{ label: "Publish These Three Issues" }, { label: "Keep as Drafts" }],
}, { id: "note", question: "Add an optional review note.", options: [], required: false, allowOther: true }];

// A Full Control root's question for its campaign's owner (#4270). `set=owner-question` presents it
// as the question it now is; `set=owner-raw` shows the workflow decision card it used to be.
const ownerDecision: OwnerDecisionSnapshot = {
  category: "owner_decision",
  question: "Should the follow-up issue for the provider bridge keep retrying a failed credential lease, or stop and report it?",
  material: "The bridge loses its lease when the provider restarts. See [#4244](https://github.com/picoduck/wollipog/issues/4244) " +
    "and the [design note](https://github.com/picoduck/wollipog/blob/main/docs/campaign-authority.md).\n\n" +
    "- **Retry** keeps children working through short outages.\n- **Stop** surfaces the failure at once.",
  recommendedOptionId: "retry",
  options: [
    { optionId: "retry", label: "Retry with Backoff", description: "Up to three attempts, then report." },
    { optionId: "stop", label: "Stop and Report", description: "Fail the child's step at once." },
  ],
};
const campaignHandoff = params.get("handoffs") === "true";
const handoffItems = params.has("handoffStress") ? Array.from({ length: 8 }, (_, index) =>
  `- Review Work Item ${index + 1} (human)\n` +
    "  Reason: A prerequisite needs the owner to review the remaining work against the existing design.\n" +
    "  Next action: Confirm the delivery plan and record the next step in Campaign Status."
) : [
  "- picoduck/wollipog#4541: Owner Handoff (human)\n  Reason: A design decision is outside campaign authority.\n  Next action: Choose the supported delivery path.",
  "- picoduck/wollipog#4540: External Review (external)\n  Reason: Awaiting the maintainer's review.\n  Next action: Review the proposed change.",
];
const ownerQuestionSnapshot = campaignHandoff ? {
  category: "owner_decision" as const, kind: "question" as const,
  question: "This campaign handed work to you. What should happen next?", options: [],
  material: [...handoffItems, "This question authorizes nothing. Your answer grants no action authority."].join("\n\n"),
} : { ...ownerDecision, kind: "question" as const };
const ownerQuestionSet = ownerQuestionAgentQuestions(ownerQuestionSnapshot);
const ownerRaw = params.get("set") === "owner-raw";

// The owner's one approval of an Orchestrator's scope proposal (#4282). `set=scope-proposal` presents
// it as the Owner Question it now is; `set=scope-proposal-raw` shows the workflow decision card.
const scopeProposalSnapshot: CampaignIssueScopeSnapshot & { scopeProposal: CampaignScopeProposal } = {
  category: "campaign_issue_scope", repository: "picoduck/wollipog", expectedRevision: 2, before: [], additions: [4101, 4131, 4140], removals: [],
  explanation: "You named #4101. For the other two I ranked open UI bugs by priority label, then by age.",
  affectedAssignments: [], affectedDecisions: [], activeChildren: [],
  scopeProposal: { initial: true, messageDigest: "a".repeat(64), requestedCount: 3, constraints: ["open", "UI only"], withheldOperations: ["pr_merge"],
    checks: ["chosen_issues", "constraints", "withheld_operations"], route: "owner", ownerCause: "constraint_check_uncertain",
    constraintCheck: { occurrenceId: "dec_scope_check", verdict: "uncertain",
      reason: "The answer can't be settled for 'picoduck/wollipog#4140 Badge Contrast in Light Theme — UI only'." },
    ownerMessage: "Fix #4101 and the two most important open UI bugs, but don't merge anything yet.",
    issues: [
      { number: 4101, origin: "owner_named", rationale: "You named it.", title: "Composer Loses Draft on Reconnect" },
      { number: 4131, origin: "orchestrator_chosen", rationale: "Open UI bug, priority:high, oldest.", title: "Sidebar Collapses on Resize" },
      { number: 4140, origin: "orchestrator_chosen", rationale: "Open UI bug, priority:high.", title: "Badge Contrast in Light Theme" },
    ] },
};
const scopeProposalSet = params.get("set") === "scope-proposal";
const scopeProposalRaw = params.get("set") === "scope-proposal-raw";
function scopeProposalCard(requestId: string): PendingApproval {
  const occurrenceId = `${params.get("epoch") ?? "occurrence"}:${requestId}`;
  return {
    kind: "workflow_decision", requestId: occurrenceId, occurrenceId, requestedAt: askedAt, title: "Campaign Issue Scope", async: true,
    options: [{ optionId: "__workflow_approve__", name: "Approve", kind: "allow_once" as const },
      { optionId: "__workflow_deny__", name: "Deny", kind: "reject_once" as const }],
    context: { toolName: "Typed Workflow Decision", input: JSON.stringify(scopeProposalSnapshot, null, 2) },
    workflowDecision: { occurrenceId, requestId, sessionId: "agent-question-session", controllingSessionId: "agent-question-session",
      resourceKey: "campaign_issue_scope:agent-question-session", category: "campaign_issue_scope", status: "pending", authority: "human", policyRevision: 2,
      resourceDigest: "digest", createdAt: askedAt, authorityEvaluation: { owner: "human", reason: "protected_request" },
      resourceSnapshot: scopeProposalSnapshot } as unknown as WorkflowDecisionView,
  };
}
const ownerQuestion = params.get("set") === "owner-question";
const childDelegated = params.get("set") === "child-delegated";
const childQuestion = params.get("set") === "child-question" || childDelegated;
const childRaw = params.get("set") === "child-raw";
const childQuestionSnapshot = { category: "implementation_question" as const, kind: "question" as const,
  question: "Which approach should the child session use?", recommendedOptionId: "retry", options: ownerDecision.options };
function childQuestionCard(requestId: string): PendingApproval {
  const card = ownerRawCard(requestId);
  const { kind: _kind, ...legacy } = childQuestionSnapshot;
  return { ...card, async: undefined, title: childRaw ? "Implementation Decision Required" : "Question",
    workflowDecision: { ...card.workflowDecision!, category: "implementation_question", controllingSessionId: "campaign-root",
      authority: childDelegated ? "orchestrator" : "human",
      resourceSnapshot: childRaw ? legacy : childQuestionSnapshot } };
}
/** The owner decision card as the control plane stores it: an Owner Approval (`owner-raw`), or the
 * Owner Question clients present as a question card (`owner-question`). */
function ownerRawCard(requestId: string, snapshot: OwnerDecisionSnapshot = ownerDecision): PendingApproval {
  const occurrenceId = `${params.get("epoch") ?? "occurrence"}:${requestId}`;
  const question = snapshot.kind === "question";
  return {
    kind: "workflow_decision", requestId: occurrenceId, occurrenceId, requestedAt: askedAt,
    title: question ? "Owner Question" : "Owner Decision Required", async: true,
    options: decisionCardOptions(snapshot),
    context: { toolName: "Typed Workflow Decision", input: JSON.stringify(snapshot, null, 2) },
    workflowDecision: { occurrenceId, requestId, sessionId: "agent-question-session", controllingSessionId: "agent-question-session",
      resourceKey: campaignHandoff ? CAMPAIGN_HANDOFF_QUESTION_KEY : "bridge-retry", category: "owner_decision", status: "pending", authority: "human", policyRevision: 1,
      resourceDigest: "digest", createdAt: askedAt, authorityEvaluation: { owner: "human", reason: "owner_kept" },
      resourceSnapshot: snapshot } as unknown as WorkflowDecisionView,
  };
}

/** A card's buttons as the control plane builds them: a one-action approval (#5377) is Approve and
 * Do Not Proceed whatever its action says; any other card offers its options. */
function decisionCardOptions(snapshot: WorkflowDecisionResourceSnapshot & { options: WorkflowDecisionOption[]; kind?: "question" }): PendingApproval["options"] {
  const action = oneActionApprovalOption(snapshot);
  return [
    ...(action ? [{ optionId: action.optionId, name: ONE_ACTION_APPROVE_LABEL, kind: "allow_once" as const }]
      : snapshot.options.map((option) => ({ optionId: option.optionId, name: option.label, description: option.description, kind: "allow_once" as const }))),
    { optionId: "__workflow_deny__", name: snapshot.kind === "question" ? "Dismiss Question" : "Do Not Proceed", kind: "reject_once" as const },
  ];
}

// An Owner Approval of one action (#5377): `set=owner-approval` presents a root's, and
// `set=child-approval` a child's kind-less implementation_question. Its action is long on purpose.
const ownerApproval = params.get("set") === "owner-approval";
const childApproval = params.get("set") === "child-approval";
const APPROVAL_ACTION: WorkflowDecisionOption = {
  optionId: "rollout",
  label: "Roll the heartbeat change out to every runner now, restarting each one in turn while its sessions are idle so no turn is interrupted",
  description: "Each runner restarts once. Sessions that are mid-turn wait for their next idle moment, and a runner that fails to come back stops the rollout.",
};
const ownerApprovalSnapshot: OwnerDecisionSnapshot = {
  category: "owner_decision", question: "May the campaign roll out the heartbeat change?",
  material: "The change is merged as [#5335](https://github.com/picoduck/wollipog/pull/5335) and passed the merge group.",
  options: [APPROVAL_ACTION],
};
function childApprovalCard(requestId: string): PendingApproval {
  const card = ownerRawCard(requestId);
  const snapshot = { category: "implementation_question" as const, question: "May I roll out the heartbeat change?", options: [APPROVAL_ACTION] };
  return { ...card, async: undefined, title: "Implementation Decision Required", options: decisionCardOptions(snapshot),
    context: { toolName: "Typed Workflow Decision", input: JSON.stringify(snapshot, null, 2) },
    workflowDecision: { ...card.workflowDecision!, category: "implementation_question", controllingSessionId: "campaign-root",
      resourceSnapshot: snapshot } };
}

// The production session shell clips page overflow. Document scrolling must not mask a missing
// scroll region in the composer (#3256).
function SessionShell({ children }: { children: React.ReactNode }) {
  return params.get("shell") === "1" ? (
    <div className="main" data-focus-zone="main" style={{ height: "100%" }}>
      <div className="main-body inbox-main-body">{children}</div>
    </div>
  ) : <>{children}</>;
}

// A paragraph-long question with a header and an inline code span: a few lines more than the docked
// card shows before Show Full Question (#2683).
const paragraphQuestions: AgentQuestion[] = [{
  id: "scope",
  header: "Scope",
  question: "Campaign scope request `epic-initial-scope` (occurrence 2) is still pending, and dispatch waits on it. " +
    "It names every child issue of the epic, the repositories they touch and the order they land in. " +
    "Approving it lets the first wave of children start now; holding it keeps every child queued until the scope is settled. " +
    "Did you approve it, or should it wait?",
  options: [
    { label: "I Approved It", description: "Dispatch the first wave now." },
    { label: "Hold It", description: "Keep every child queued." },
    { label: "Change the Scope", description: "Say what to change first." },
  ],
}];

// Provider labels can hold one long identifier with nowhere to break (#2196).
const longLabelQuestions: AgentQuestion[] = [{
  id: "destination",
  question: "Choose the live destination.",
  options: [{ label: "Destination transcript_overflow_identifier_" + "x".repeat(120), description: "y".repeat(160) }, { label: "Staging" }],
}];

// Two text questions whose context pushes the field below a capped card's fold (#2205).
const noteContext = Array.from({ length: 6 }, (_, index) => `Context line ${index + 1} keeps the field further down the card.`).join("\n\n");
const noteQuestions: AgentQuestion[] = [
  { id: "summary", header: "Summary", question: "Summarize the release.", context: noteContext, options: [], allowOther: true },
  { id: "followUp", header: "Follow-Up", question: "Name one follow-up.", context: noteContext, options: [], allowOther: true },
];

const replacementQuestions: AgentQuestion[] = [{
  id: "replacement",
  header: "Replacement",
  question: "This is a new request. Choose its answer.",
  multiSelect: false,
  options: [
    { label: "Fresh Answer", description: "Belongs only to the replacement request." },
    { label: "Another Fresh Answer", description: "Also belongs only to the replacement request." },
  ],
}];

const formQuestions: AgentQuestion[] = [
  {
    id: "target",
    allowOther: false,
    header: "Target",
    question: "Choose a deployment target.",
    options: [{ label: "Staging" }, { label: "Production" }],
  },
  {
    id: "checks",
    header: "Checks",
    question: "Choose exactly two checks.",
    multiSelect: true,
    minSelections: 2,
    maxSelections: 2,
    options: [{ label: "Unit Tests" }, { label: "Browser Tests" }, { label: "Smoke Test" }],
  },
  {
    id: "note",
    header: "Note",
    question: "Add an optional note.",
    options: [],
    allowOther: true,
    required: false,
    maxLength: 40,
  },
  {
    id: "token",
    header: "Token",
    question: "Enter the temporary token.",
    options: [],
    allowOther: true,
    secret: true,
    minLength: 3,
    maxLength: 12,
  },
  {
    id: "retries",
    header: "Retries",
    question: "Choose the retry count.",
    options: [],
    allowOther: true,
    inputFormat: "integer",
    minimum: 1,
    maximum: 5,
  },
];

window.agentQuestionCalls = [];
window.agentDecisionCalls = [];
const askedAt = Date.UTC(2026, 9, 3, 7, 30, 0);
const SESSION_ID = params.get("session") ?? "agent-question-session";
const QUESTION_EVENT_ID = 1_000;

function transcriptRow(id: number, index: number, label: string): TimelineItem {
  return index % 2 === 0
    ? { kind: "user_message", id, text: `${label} message ${index / 2 + 1}` }
    : { kind: "agent_message", id, text: `${label} reply ${(index + 1) / 2}: the agent explains what it did and why.` };
}

function Fixture() {
  const responseStyle = useQuestionResponseStyle();
  const [requestId, setRequestId] = useState("ask-1");
  const [questions, setQuestions] = useState(
    childQuestion || childRaw
      ? ownerQuestionAgentQuestions(childQuestionSnapshot)
      : params.get("set") === "owner-question" || ownerRaw
      ? ownerQuestionSet
      : scopeProposalSet || scopeProposalRaw
      ? scopeProposalAgentQuestions(scopeProposalSnapshot)
      : params.get("set") === "issue-drafts"
      ? issueDraftQuestions
      : params.get("set") === "something-else"
      ? somethingElseQuestions
      : params.get("set") === "words-only"
      ? wordsOnlyQuestions
      : params.get("set") === "long"
      ? longQuestions
      : params.get("set") === "long-text"
        ? longTextQuestions
      : params.get("set") === "long-text-descriptions"
        ? longTextDescriptionQuestions
      : params.get("set") === "long-choices"
        ? longChoiceQuestions
        : params.get("set") === "long-label"
          ? longLabelQuestions
        : params.get("set") === "paragraph"
          ? paragraphQuestions
      : params.get("set") === "long-note"
        ? formQuestions.map((question) => question.id === "note" ? { ...question, maxLength: 8000 } : question)
      : params.get("set") === "budget-note"
        ? [{ id: "note", header: "Note", question: "Add a note.", options: [], allowOther: true, maxLength: 250000 }]
      : params.get("set") === "forms"
        ? formQuestions
        : params.get("set") === "notes"
          ? noteQuestions
        : params.get("set") === "rich"
          ? richQuestions
          : params.get("set") === "rich-single" ? richQuestions.slice(0, 1) : shortQuestions,
  );
  const [runnerOnline, setRunnerOnline] = useState(initialOnline);
  const [resolved, setResolved] = useState(false);
  const [answerActive, setAnswerActive] = useState(responseStyle === "composer");
  const answerInputRef = useRef<AnswerField>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  // As the session does, a card's Answer (or a phone's Something Else, #4714) hands focus to the
  // answer field in the commit that opens Answer Mode.
  const focusAnswerRef = useRef(false);
  const enterAnswerMode = useCallback(() => {
    focusAnswerRef.current = true;
    setAnswerActive(true);
  }, []);
  useLayoutEffect(() => {
    if (!answerActive || !focusAnswerRef.current) return;
    focusAnswerRef.current = false;
    answerInputRef.current?.focus();
  }, [answerActive]);

  useEffect(() => {
    if (!resolved && responseStyle === "composer") setAnswerActive(true);
  }, [requestId, resolved, responseStyle]);

  window.replaceAgentQuestion = () => {
    setRequestId("ask-2");
    setQuestions(replacementQuestions);
    setResolved(false);
  };
  window.rerenderAgentQuestion = () => setQuestions((current) => current.map((question) => ({ ...question,
    options: question.options.map((option) => ({ ...option })) })));
  window.releaseAgentQuestion = () => releasePending?.();
  window.clearAgentQuestion = () => setResolved(true);
  window.setAgentQuestionOnline = (online) => setRunnerOnline(online);
  // The software keyboard opening or closing while the session is shown.
  const [keyboard, setKeyboard] = useState(keyboardOpen);
  window.setAgentQuestionKeyboard = (open) => setKeyboard(open);

  const client = useMemo(() => ({
    ...api,
    answerQuestion: async (
      sessionId: string,
      body: { requestId: string; answers: Record<string, string | string[]> },
    ) => {
      window.agentQuestionCalls.push({
        sessionId,
        requestId: body.requestId,
        answers: body.answers,
        action: (body as { action?: "submit" | "dismiss" }).action,
      });
      if (params.has("wire")) return api.answerQuestion(sessionId, body);
      if (shouldHold) {
        shouldHold = false;
        await new Promise<void>((resolve) => { releasePending = resolve; });
      }
      if (shouldFail) throw new Error("The runner rejected this answer. Try again.");
      return { id: sessionId, pendingApproval: null, status: "running" } as SessionView;
    },
    approve: async (sessionId: string, body: { requestId: string; optionId: string }) => {
      window.agentDecisionCalls.push({ sessionId, requestId: body.requestId, optionId: body.optionId });
      window.clearAgentQuestion();
      return { id: sessionId, pendingApproval: null, status: "running" } as SessionView;
    },
  }), []) as ApiClient;

  // The control plane stores a summary of what was submitted (#2188); a dismissal stores none.
  const lastCall = resolved ? [...window.agentQuestionCalls].reverse().find((call) => call.requestId === requestId) : undefined;
  const dismissed = lastCall?.action === "dismiss";
  const items = useMemo<TimelineItem[]>(() => [
    ...Array.from({ length: rowsBefore }, (_, index) => transcriptRow(index + 1, index, "Earlier")),
    ...(questionUnloaded || campaignHandoff || ownerApproval || childApproval ? [] : [{
      kind: "question" as const,
      id: QUESTION_EVENT_ID,
      requestId,
      questions,
      createdAt: askedAt,
      ...(resolved ? {
        answered: !dismissed,
        resolvedAt: askedAt + 60_000,
        ...(lastCall && !dismissed ? { answers: summarizeQuestionAnswers(questions, lastCall.answers) } : {}),
      } : {}),
    }]),
    ...Array.from({ length: rowsAfter }, (_, index) => transcriptRow(QUESTION_EVENT_ID + 1 + index, index, "Later")),
  ], [dismissed, lastCall, questions, requestId, resolved]);
  const request = useMemo<PendingApproval | null>(() => resolved ? null : ownerRaw ? ownerRawCard(requestId)
    : ownerApproval ? ownerRawCard(requestId, ownerApprovalSnapshot) : childApproval ? childApprovalCard(requestId)
    : campaignHandoff ? presentOwnerQuestionRequest(ownerRawCard(requestId, ownerQuestionSnapshot))
    : childRaw ? childQuestionCard(requestId) : childQuestion ? presentOwnerQuestionRequest(childQuestionCard(requestId))
    : scopeProposalRaw ? scopeProposalCard(requestId) : scopeProposalSet ? presentOwnerQuestionRequest(scopeProposalCard(requestId)) : {
    kind: "question",
    requestId,
    occurrenceId: `${params.get("epoch") ?? "occurrence"}:${requestId}`,
    requestedAt: askedAt,
    title: questions[0]?.header ?? "Agent Question",
    options: [],
    questions,
    ...(recoveryRequired ? { recoveryReason: "provider_restart" as const } : {}),
    ...(recoveryCanResume ? { recoveryAction: "resume_answer" as const } : {}),
  }, [questions, requestId, resolved]);
  const session = useMemo(() => ({
    id: SESSION_ID, runnerId: "runner-1", title: "Agent Questions", status: "input_required",
    pendingApproval: request ?? undefined,
  }) as SessionView, [request]);
  useQuestionDraftRetirement(session);
  // The session header's badges (#4270): from the Owner Question card the control plane stores, as the
  // session detail presents it, on a root that keeps working while it waits.
  const [statusOpen, setStatusOpen] = useState(false);
  const statusPopover = useDismissiblePopover(statusOpen, setStatusOpen, "fixture-session-status");
  const ownerStatusSession = useMemo(() => ownerQuestion || childQuestion || childRaw ? withPresentedOwnerQuestions({
    id: SESSION_ID, runnerId: "runner-1", title: "Agent Questions", status: "running",
    pendingApproval: resolved ? undefined : childQuestion || childRaw ? childQuestionCard(requestId) : ownerRawCard(requestId, ownerQuestionSnapshot),
    ...(childDelegated ? { pendingRequestOwners: { human: 0, orchestrator: 1, requests: [
      { requestId: childQuestionCard(requestId).requestId, owner: "orchestrator" },
    ] } } : {}),
  } as SessionView) : null, [requestId, resolved]);

  // Reading back and Show Where Asked work as in a session: the reader follows its tail, and a reveal
  // pauses it, so the dock takes its strip.
  const followTail = useFollowTail({ scrollRef, contentRevision: items, sessionId: SESSION_ID, persistenceScope: "agent-questions-e2e" });
  // The real desktop session listens in capture phase; keep that owner in the shell regression.
  const readingActions = useMemo(() => {
    const noop = () => {};
    return { nextSession: noop, previousSession: noop, approve: noop, deny: noop, archive: noop,
      snooze: noop, fork: noop, reply: noop, markReviewed: noop, pauseFollow: followTail.pause, resumeFollow: followTail.follow };
  }, [followTail.pause, followTail.follow]);
  useSessionReadingKeys({ enabled: params.get("shell") === "1", sessionId: SESSION_ID, scrollRef, actions: readingActions });

  const [revealRequest, setRevealRequest] = useState<TimelineRevealRequest | null>(null);
  const revealSerial = useRef(0);
  const reveal = useCallback((eventId: number) => {
    followTail.pause();
    revealSerial.current += 1;
    setRevealRequest({ eventId, requestId: revealSerial.current, historyKey: SESSION_ID, align: "upper-third", focus: true });
  }, [followTail.pause]);
  const handleRevealed = useCallback((serial: number) => {
    setRevealRequest((current) => current?.requestId === serial ? null : current);
  }, []);
  const pendingRequestIds = useMemo(() => request ? [request.requestId] : [], [request]);
  const { whereAsked, selectedRequestId } = useQuestionWhereAsked({
    items,
    history: { hasOlder: false, loadingOlder: false, complete: true },
    loadOlder: () => false,
    pendingQuestions: pendingRequestIds.map((requestId) => ({ requestId })),
    reveal,
    readerRef: scrollRef,
    following: followTail.state === "following",
    resetKey: SESSION_ID,
  });
  const questionContext = useMemo(() => ({
    pendingRequestIds,
    onJumpToQuestion: (id: string) => { focusSessionRequest(SESSION_ID, id); },
    selectedRequestId,
  }), [pendingRequestIds, selectedRequestId]);

  // Composer Response answers in the composer (#2212): the dock's card is compact, and while Answer
  // Mode is open the question is shown there alone. The form's card can hand a touch phone's Something
  // Else to the composer too (#4714), as the session does; `composer=1` offers it. Without it the form
  // stands for a card no composer can answer (a worker's or a child's), which keeps its own field.
  const composerAnswers = request?.kind === "question" && !resolved && !ownerRaw && !childRaw &&
    (responseStyle === "composer" || params.get("composer") === "1") && (!recoveryRequired || recoveryCanResume);
  const answering = composerAnswers && answerActive;
  const composerContent = (
    <div className={answering ? "composer-box answer-mode" : "composer-box"}>
      {queuedPrompts.length > 0 && (
        <QueuedMessages
          sessionId={SESSION_ID}
          prompts={queuedPrompts}
          queueHeld={false}
          agent="Claude Code"
          steering={queuedSteering}
          requestBusy={false}
          refusal={null}
          steeringPending={new Set()}
          editingPromptId={null}
          editOpen={false}
          pendingAction={undefined}
          onSteer={() => {}}
          onEdit={() => {}}
          onCancel={() => {}}
          onDismiss={() => {}}
        />
      )}
      {answering ? <ComposerQuestionResponse
        sessionId={SESSION_ID}
        requestId={requestId}
        occurrenceId={request?.occurrenceId}
        requestedAt={request?.requestedAt}
        questions={questions}
        runnerOnline={runnerOnline}
        active
        recovery={recoveryRequired}
        inputRef={answerInputRef}
        onExit={() => setAnswerActive(false)}
        onSessionUpdate={() => setResolved(true)}
      /> : <textarea className="composer-input" aria-label="Composer" placeholder="Do anything" />}
    </div>
  );

  return (
    <ApiProvider client={client}>
      <main id="question-frame" className="app" style={{ display: "block", height: "100dvh" }}>
        <SessionShell>
        <section className="session-detail expanded" style={{ height: "100%" }}>
          {ownerStatusSession && (
            <header className="session-bar"><SessionStatusButton summary={sessionHeaderStatusSummary(ownerStatusSession, { runnerOnline })}
              open={statusOpen} popover={statusPopover} onToggle={statusPopover.toggle}
              onTriggerKeyDown={statusPopover.onTriggerKeyDown} actions={{}} /></header>
          )}
          <div className="detail-columns">
            <div className="detail-chat">
              <div className="chat-reading">
                <div className="detail-main">
                  <div className="detail-reader">
                    <div
                      className="detail-scroll measured-virtual-scroll"
                      role="region"
                      aria-label="Session Activity"
                      ref={scrollRef}
                      tabIndex={0}
                      data-follow-tail-state={followTail.state}
                      onScroll={followTail.onScroll}
                      onWheel={followTail.onWheel}
                      onPointerMove={followTail.onPointerMove}
                      onTouchStart={(event) => followTail.onTouchStart(event.nativeEvent)}
                      onKeyDown={(event) => {
                        if (!followTail.onKeyDown(event)) return;
                        event.preventDefault();
                        event.stopPropagation();
                      }}
                    >
                      <EventTimeline
                        items={items}
                        scrollRef={scrollRef}
                        historyKey={SESSION_ID}
                        getInitialAnchor={followTail.getInitialAnchor}
                        preserveAnchor={!followTail.isFollowing}
                        onVisibleAnchorChange={followTail.onVisibleAnchorChange}
                        onAnchorLost={followTail.onAnchorLost}
                        revealRequest={revealRequest}
                        onRevealHandled={handleRevealed}
                        questionContext={questionContext}
                      />
                      {resolved && <p role="status">{campaignHandoff ? "Handoffs Acknowledged" : "Question Answered"}</p>}
                    </div>
                  </div>
                </div>
                {request && !answering && (
                  <SessionNoticeSlot sessionId={SESSION_ID} entries={noticeEntries} lead={{
                    key: "request-dock",
                    title: pendingRequestsTitle(1 + waitingRequests.length),
                    icon: <RequestKindIcon request={request} />,
                    requestIds: [request.requestId, ...waitingRequests.map((waiting) => waiting.requestId)],
                    render: ({ trailing, revealRequestId, concealTrailing }) => (
                      <RequestDock
                        session={session}
                        requests={[request, ...waitingRequests]}
                        runnerOnline={runnerOnline}
                        owner="Claude Code"
                        createdAt={() => askedAt}
                        headTrailing={trailing}
                        onSessionUpdate={() => setResolved(true)}
                        showKeyHints={showKeyHints}
                        keyboardOpen={keyboard}
                        revealRequestId={revealRequestId}
                        followTailState={followTail.state}
                        readerRef={scrollRef}
                        onConceal={concealTrailing}
                        whereAsked={whereAsked}
                        composerAnswer={composerAnswers ? { requestId, onAnswer: enterAnswerMode } : undefined}
                      />
                    ),
                  }} />
                )}
              </div>
              <div className="composer">
                {composerContent}
              </div>
            </div>
          </div>
        </section>
        </SessionShell>
      </main>
    </ApiProvider>
  );
}

createRoot(document.getElementById("root")!).render(params.get("set") === "gallery"
  ? <main id="question-frame" className="timeline"><QuestionRowGallery /></main>
  : params.get("set") === "resolvers"
    ? <main id="question-frame" className="timeline"><ResolverGallery solo={params.get("viewer") === "solo"} /></main>
    : params.get("set") === "sign-in-resolvers"
      ? <main id="question-frame" className="timeline"><SignInResolverGallery solo={params.get("viewer") === "solo"} /></main>
      : <Fixture />);
