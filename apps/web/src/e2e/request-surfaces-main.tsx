import { automationDecisions } from "./automation-decisions.js";
import { useCallback, useRef, useState, type MutableRefObject } from "react";
import { createRoot } from "react-dom/client";
import {
  githubIssueClosureRefusal,
  pendingRequests,
  prioritizedPendingRequests,
  removePendingRequest,
  sessionHolds,
  type DescendantRequestView,
  type PendingApproval,
  type SessionView,
  type UiSnapshotMessage,
  type AutomationCreationSnapshot,
  type CampaignRecoveryDecisionSnapshot,
  type CampaignRepositoryAdditionSnapshot,
  type LocationSwitchSnapshot,
} from "@wollipog/protocol";
import { api, ApiError, type ApiClient } from "../api.js";
import { ApiProvider } from "../api-context.js";
import { useToastChrome } from "../components/useToastChrome.js";
import { FeedbackProvider } from "../components/FeedbackProvider.js";
import { CampaignContinuationNotice, useDescendantRequestPolling } from "../components/SessionDetail.js";
import { CampaignHeldChildren } from "../components/CampaignHeldChildren.js";
import { RightPanel, type RightPanelState } from "../components/RightPanel.js";
import { Notice } from "../components/Notice.js";
import { Rail } from "../components/Rail.js";
import {
  SESSION_NOTICE_RANK,
  SessionNoticeSlot,
  type SessionNoticeEntry,
  type SessionNoticeLead,
} from "../components/SessionNoticeSlot.js";
import { RequestDock, dockRequests } from "../components/requests/RequestDock.js";
import { RequestKindIcon, pendingRequestsTitle } from "../components/requests/request-meta.js";
import { decideDockedRequest } from "../components/requests/request-reveal.js";
import { useSessionReadingKeys } from "../useSessionReadingKeys.js";
import { useFollowTail } from "../useFollowTail.js";
import { SessionApprovalRegion, focusSessionRequest } from "../components/SessionApproval.js";
import { EventTimeline } from "../components/EventTimeline.js";
import {
  sessionRequestPanelKey,
  type DescendantRequestStatus,
} from "../components/SessionRequestPanel.js";
import { SessionStatusButton } from "../components/SessionStatusButton.js";
import { useDismissiblePopover } from "../components/interactions.js";
import type { RightPanelMode } from "../right-panel.js";
import { sessionStatusSummary } from "../status-meta.js";
import { StoreProvider } from "../store.js";
import type { TimelineItem } from "../timeline.js";
import { UI_SOCKET_OPEN, type UiConnectionRuntime, type UiSocket } from "../ui-transport.js";
import "../styles.css";

declare global {
  interface Window {
    __OWNER_OPERATION_FIXTURE__?: { pending: PendingApproval[]; messages: string[] };
    __WOLLIPOG_REQUEST_SURFACES_E2E__: {
      openedChild(): DescendantRequestView | null;
      /** How often the Requests panel's Retry asked for the child requests again. */
      retries(): number;
      evidenceChild(): DescendantRequestView;
      setConnected(connected: boolean): void;
      submissions(): unknown[];
      artifactRequests(): string[];
      /** The fixture links an Open Link activated; the page never navigates to them. */
      openedLinks(): string[];
      openedHeldChild(): string | null;
      clearHold(sessionId: string): void;
      /** The next decision fails, as a runner that refuses it would. */
      failNextDecision(): void;
      /** What the status control and the working line's Review do: bring a request into view. */
      reveal(requestId: string): boolean;
      /** A request arrives while the dock is pending (#2195). */
      addRequest(kind: "sign-in" | "budget"): void;
      setKeyboard(open: boolean): void;
    };
  }
}

const scenario = new URLSearchParams(window.location.search).get("scenario") ?? "evidence";
// The request dock's states (#2179): `runner=offline`, `respond=viewer` (a Viewer's refusal),
// `notices=1` (two session notices behind the card's "+N More"), `tall=1` (a body taller than the
// dock's cap) and `keyboard=1` (the software keyboard is open).
const query = new URLSearchParams(window.location.search);
// `theme=light` switches the palette, for UI evidence.
if (query.get("theme") === "light") document.documentElement.dataset.theme = "light";
const runnerOnline = query.get("runner") !== "offline";
const respondAs = query.get("respond");
const withNotices = query.get("notices") === "1";
const tallBody = query.get("tall") === "1";
const keyboardOpen = query.get("keyboard") === "1";
// `follow=1`: the transcript follows its tail as the session's does, so reading back shrinks the
// dock to its strip (#2195).
const followTailEnabled = query.get("follow") === "1";
let failNextDecision = false;
// `links` shows links that can't be opened (#1329), judged at EVIDENCE_LINKS_NOW, so the page's clock
// must be set to it: `mixed` (a signed link, an unsigned one, an expired one and a screenshot),
// `unavailable` (one unsigned link) or `stress` (`mixed` three times over, with long evidence ids).
// Hosts and signatures are made up and never requested. With `linkValidation=0` the control plane is
// an older one that does not judge links, and neither does the card.
const linkMode = query.get("links");
class LinkSocket implements UiSocket {
  readonly readyState = UI_SOCKET_OPEN;
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: string }) => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  onerror: (() => void) | null = null;
  constructor() {
    queueMicrotask(() => {
      this.onopen?.();
      this.onmessage?.({ data: JSON.stringify({ type: "snapshot", runners: [], boxes: [], sessions: [], capabilities: {
        sessionSubscriptionsV2: false, boundedDelivery: false, paginatedSessionHistory: false,
        ...(query.get("linkValidation") === "0" ? {} : { evidenceLinkValidation: true }) } } as unknown as UiSnapshotMessage) });
    });
  }
  send() {}
  close() {}
}
const linkConnection: UiConnectionRuntime = {
  instanceId: "request-surfaces-links", runtimeKey: "request-surfaces-links", createSocket: () => new LinkSocket(), close() {},
};
const EVIDENCE_LINKS_NOW = Date.UTC(2026, 0, 2, 12);
const evidenceCount = linkMode ? { mixed: 4, unavailable: 1, stress: 12 }[linkMode]!
  : Number(new URLSearchParams(window.location.search).get("items")) || 8;
// `bounded=1` replaces the held children with one whose handoff the runner bounds (#1778);
// `bounded=legacy` shows the same hold as a runner without the bound reports it.
const boundedParam = new URLSearchParams(window.location.search).get("bounded");
const boundedHold = boundedParam === "1" || boundedParam === "legacy";
// `restart=keeps` reports that hold as a v191 runner does, whose restart keeps the queue (#1779).
const restartKeepsQueue = new URLSearchParams(window.location.search).get("restart") === "keeps";
// `reader=viewer` writes the held children's advice as the control plane writes it for a Viewer, who
// may take none of its actions (#1867, #1875); `reader=admin`, for an admin who does not own them
// and so may restart them but not stop their jobs (#1875).
const readerParam = new URLSearchParams(window.location.search).get("reader");
const heldChildReader = readerParam === "viewer"
  ? { canStopJobs: false, canRestart: false, canManageWorktrees: false }
  : readerParam === "admin"
  ? { canStopJobs: false, canRestart: true, canManageWorktrees: true }
  : undefined;
// `stoppable=1` reports the bounded hold as a v190 runner does, which can stop one of its jobs (#1780).
const stoppableJobs = new URLSearchParams(window.location.search).get("stoppable") === "1";
// `continuation=<state>` picks the continuation the `continuation` scenario shows: `missing_result`
// (the default), `failed` (automatic retries stopped), `failed-auto` (Wollipog retries it), `pending`,
// `running` or `held`. `busy=1` shows its action running and `refusal=1` refuses it to the reader.
// `scenario=gallery` stacks every state; `scenario=both` shows a failed continuation over Held Children.
const continuationParam = new URLSearchParams(window.location.search).get("continuation") ?? "missing_result";
const continuationBusy = new URLSearchParams(window.location.search).get("busy") === "1";
const continuationRefusal = new URLSearchParams(window.location.search).get("refusal") === "1"
  ? "Your Viewer role is read-only." : null;
// `scenario=empty` is a campaign with nothing pending: the Requests panel's "Nothing Waiting" (#2206).
// `scenario=child-sign-in` is a Claude Code child's sign-in under an ACP parent, or with
// `parentAccount=1` under a Claude Code parent bound to another account (#2714).
const parentAccount = new URLSearchParams(window.location.search).get("parentAccount") === "1";
const requestScenario = scenario === "descendants" || scenario === "polling" || scenario === "held" ||
  scenario === "empty" || scenario === "child-sign-in";
const includeDescendants = scenario === "descendants" || scenario === "held" || scenario === "child-sign-in" ||
  new URLSearchParams(window.location.search).get("children") === "1";
const requestedPollStatus = new URLSearchParams(window.location.search).get("pollStatus");
const descendantRequestStatus: DescendantRequestStatus = requestedPollStatus === "loading" ||
  requestedPollStatus === "unavailable" ? requestedPollStatus : "ready";
// `artifacts` makes the evidence artifact-backed: `ready` (every item), `mixed` (artifact, URI-only,
// and video items together), `unrenderable` (a PNG artifact, a URI-only item, and two artifacts the card
// cannot draw, one SVG and one with no media type, both carrying an external copy), `mismatch` (item 2's bytes do not match its digest), `unavailable`
// (item 2 is gone), `unavailable-retry` (item 2's download fails and can be retried), or `undecodable` (item 2 has a PNG signature, a correct digest, and a body no
// browser can draw, which is exactly what the artifact validator's signature check admits). The captures are drawn here so the fixture needs no binary files.
const artifactMode = new URLSearchParams(window.location.search).get("artifacts");
// `hold=1` keeps every artifact download pending, so each tile stays in its loading state.
const holdArtifacts = new URLSearchParams(window.location.search).get("hold") === "1";
const openedLinks: string[] = [];
// The fixture's evidence links point at a host that does not exist. The click still reaches the
// card, which records the link as opened, but the browser does not open a tab for it.
document.addEventListener("click", (event) => {
  const link = (event.target as Element | null)?.closest?.('.ev-tile a[href^="https://"]');
  if (!(link instanceof HTMLAnchorElement)) return;
  event.preventDefault();
  openedLinks.push(link.href);
}, true);
const artifactBytes = new Map<string, ArrayBuffer>();
const artifactDigests = new Map<string, string>();
const artifactRequests: string[] = [];

async function drawCapture(index: number): Promise<ArrayBuffer> {
  const wide = index % 2 === 0;
  const canvas = document.createElement("canvas");
  canvas.width = wide ? 960 : 390;
  canvas.height = wide ? 600 : 760;
  const context = canvas.getContext("2d")!;
  context.fillStyle = "#0f1720";
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.fillStyle = "#1c2b3a";
  context.fillRect(0, 0, canvas.width, 56);
  context.fillStyle = ["#2f8f83", "#c9772e", "#5b7fd6", "#a65bb5"][index % 4]!;
  context.fillRect(24, 88, canvas.width - 48, 140);
  context.fillStyle = "#223446";
  for (let row = 0; row < 5; row += 1) context.fillRect(24, 260 + row * 56, canvas.width - 48 - row * 40, 36);
  context.fillStyle = "#e6edf3";
  context.font = "600 22px system-ui, sans-serif";
  context.fillText(`Capture ${index + 1} — ${wide ? "Desktop" : "Mobile"} After`, 24, 36);
  const blob = await new Promise<Blob>((resolve) => canvas.toBlob((value) => resolve(value!), "image/png"));
  return blob.arrayBuffer();
}

// A page opened over plain HTTP at a network address has no SubtleCrypto. The card refuses such
// evidence before hashing it, so the recorded digest is never compared there; a placeholder keeps
// the fixture loadable, and a card that did show the bytes would read them as a mismatch.
async function fixtureDigest(bytes: ArrayBuffer): Promise<string> {
  if (!globalThis.crypto?.subtle) return "e".repeat(64);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

async function prepareArtifacts(): Promise<void> {
  if (!artifactMode && !linkMode) return;
  if (artifactMode === "video" || artifactMode === "mixed") {
    const bytes = await fetch(new URL("../../e2e/fixtures/session-artifact-review.webm", import.meta.url)).then((response) => response.arrayBuffer());
    artifactBytes.set("art_clip", bytes);
    artifactDigests.set("art_clip", await fixtureDigest(bytes));
  }
  for (let index = 0; index < evidenceCount; index += 1) {
    const bytes = artifactMode === "undecodable" && index === 1
      ? new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...new TextEncoder().encode("not an image")]).buffer
      : await drawCapture(index);
    artifactBytes.set(`art_${index + 1}`, bytes);
    artifactDigests.set(`art_${index + 1}`, await fixtureDigest(bytes));
  }
}

let openedChild: DescendantRequestView | null = null;
let openedHeldChild: string | null = null;
let retries = 0;
let setConnected: (connected: boolean) => void = () => {};
let clearHold: (sessionId: string) => void = () => {};
let addRequest: (kind: "sign-in" | "budget") => void = () => {};
let setKeyboard: (open: boolean) => void = () => {};
const submissions: unknown[] = [];

function linkEvidence(index: number) {
  const names = ["signed-link", "unsigned-storage-link", "expired-link", "screenshot"] as const;
  const kind = linkMode === "unavailable" ? 1 : index % 4;
  const evidenceId = linkMode === "stress"
    ? `settings-appearance-390x844-dark-long-item-names-target44csspx-text12csspx-run-${index + 1}-${names[kind]}` : names[kind]!;
  if (kind === 3) {
    return { evidenceId, artifactId: `art_${index + 1}`, mediaType: "image/png", sha256: artifactDigests.get(`art_${index + 1}`)! };
  }
  const expires = Math.floor(EVIDENCE_LINKS_NOW / 1000) + (kind === 0 ? 3600 : -3600);
  return { evidenceId, sha256: String(index).padStart(64, "0"), uri: kind === 1
    ? `https://made-up-captures.s3.us-east-1.amazonaws.com/item-${index + 1}.png?versionId=hidden-${index + 1}`
    : `https://evidence.example/item-${index + 1}.png?Signature=hidden-${index + 1}&Expires=${expires}` };
}

function evidenceSession(): SessionView {
  const evidence = Array.from({ length: evidenceCount }, (_, index) => {
    if (linkMode) return linkEvidence(index);
    const base = {
      evidenceId: `viewport-${index + 1}`,
      uri: `https://evidence.example/item-${index + 1}.png?signature=hidden-${index + 1}`,
      sha256: String(index).padStart(64, "0"),
    };
    if (!artifactMode) return base;
    if (artifactMode === "video") return {
      evidenceId: "interaction-clip",
      artifactId: "art_clip",
      mediaType: "video/webm",
      sha256: artifactDigests.get("art_clip")!,
    };
    if ((artifactMode === "mixed" || artifactMode === "unrenderable") && index === 1) return base;
    if (artifactMode === "unrenderable" && index === 2) {
      return { ...base, evidenceId: "vector-diagram", uri: "https://evidence.example/diagram.svg?signature=hidden-svg",
        artifactId: "art_svg", mediaType: "image/svg+xml" };
    }
    if (artifactMode === "unrenderable" && index === 3) {
      return { ...base, evidenceId: "untyped-capture", artifactId: "art_untyped" };
    }
    if (artifactMode === "mixed" && index === 2) {
      return { ...base, evidenceId: "interaction-clip", artifactId: "art_clip", mediaType: "video/webm",
        sha256: artifactDigests.get("art_clip")! };
    }
    const artifact = {
      ...base,
      artifactId: `art_${index + 1}`,
      mediaType: "image/png",
      sha256: artifactMode === "mismatch" && index === 1 ? "f".repeat(64) : artifactDigests.get(`art_${index + 1}`)!,
    };
    if (artifactMode === "artifact-only") {
      const { uri: _externalCopy, ...withoutUri } = artifact;
      return withoutUri;
    }
    return artifact;
  });
  return {
    id: "evidence-session",
    runnerId: "runner",
    workspaceId: null,
    workspaceName: null,
    title: "Responsive Evidence Review",
    status: "input_required",
    eventEpoch: 3,
    updatedAt: Date.now(),
    pendingApproval: {
      requestId: "evidence-occurrence",
      occurrenceId: "evidence-occurrence",
      kind: "workflow_decision",
      title: "UI Evidence Approval Required",
      context: { input: JSON.stringify({ evidence }) },
      options: [
        { optionId: "approve", name: "Approve", kind: "allow_once" },
        { optionId: "deny", name: "Deny", kind: "reject_once" },
      ],
      workflowDecision: {
        requestId: "evidence-request",
        occurrenceId: "evidence-occurrence",
        sessionId: "evidence-session",
        controllingSessionId: "parent",
        category: "ui_evidence_approval",
        resourceKey: "pr-1107-ui",
        resourceSnapshot: { category: "ui_evidence_approval", evidence },
        resourceDigest: "a".repeat(64),
        policyRevision: 1,
        authority: "human",
        status: "pending",
        createdAt: Date.now() - 40_000,
      },
    },
  } as SessionView;
}

function issueScopeSession(): SessionView {
  const base=evidenceSession();
  // `ownerReview=1` (#4267): the Orchestrator's proposal without lineage, with the Maximum Issues increase it needs.
  const snapshot = query.get("ownerReview") === "1" ? { category: "campaign_issue_scope" as const, repository: "team/repo", expectedRevision: 3,
    before: [130, 131, 132, 133, 134], removals: [],
    affectedAssignments: [], affectedDecisions: ["merge-4141"], activeChildren: [],
    ...(new URLSearchParams(window.location.search).get("lineageReview") === "1" ? {
      additions: [141],
      explanation: "Adopt the verified published follow-up under the current campaign boundary.",
      lineage: { kind: "follow_up" as const, publicationOccurrenceId: "published-repair" },
      verifiedPublications: [{ publicationOccurrenceId: "published-repair", issue: 141 }],
      ownerReview: { cause: "publication_authority_changed" as const },
    } : { additions: [141, 142],
      explanation: "You asked me to start #141 and #142 after launch. Neither is an epic member or a published follow-up.",
      ownerReview: { cause: "lineage_missing" as const, maxIssuesIncrease: { from: 6, increase: 1 } } }) }
    : {category:"campaign_issue_scope" as const,repository:"team/repo",expectedRevision:1,before:[123,124],additions:[125],removals:[124],
    explanation: tallBody ? Array.from({ length: 12 }, (_, index) =>
      `Review scope item ${index + 1}: confirm the requested work, dependencies, and affected assignments before approving this campaign change.`).join("\n\n")
      : "Update the intended epic members.",affectedAssignments:[{sessionId:"child",issue:124}],affectedDecisions:["closure-member-124"],activeChildren:[{sessionId:"child",title:"Implement Member Work",assignmentDigest:"a".repeat(64)}],
    // `repositories=1`: the same change also adds and removes issues in a second campaign repository (#4118).
    ...(query.get("repositories") === "1" ? { otherRepositories: [{ repository: "team/api", before: [5, 124], additions: [40], removals: [5] }],
      affectedAssignments: [{ sessionId: "child", issue: 124 }, { sessionId: "api-child", issue: 5, repository: "team/api" }] } : {})};
  return {...base,title:"Campaign Issue Scope",pendingApproval:{...base.pendingApproval!,title:"Campaign Issue Scope Approval Required",context:{input:JSON.stringify(snapshot)},
    workflowDecision:{...base.pendingApproval!.workflowDecision!,category:"campaign_issue_scope",resourceSnapshot:snapshot,controllingSessionId:base.id,authority:"human"}}};
}

/** A follow-up past the campaign's approval limit, the root's own Human decision (#2940); with
 * `scenario=follow-up-rebinding`, another recommendation accepted into a follow-up already admitted. */
function followUpBatchSession(): SessionView {
  const base = followUpAdmissionSession();
  const original = base.pendingApproval!.workflowDecision!.resourceSnapshot;
  if (original.category !== "campaign_follow_up_admission") throw new Error("admission fixture expected");
  const admission = { ...base.pendingApproval!, requestId: "follow-up-admission", occurrenceId: "follow-up-admission",
    workflowDecision: { ...base.pendingApproval!.workflowDecision!, requestId: "follow-up-admission", occurrenceId: "follow-up-admission", status: "pending" as const,
      resourceSnapshot: { ...original, issue: null, title: "Show Runner Contention in Campaign Status",
        recommendationTitle: "Show Runner Contention in Campaign Status" } } };
  const stress = query.get("stress") === "1";
  const publication: PendingApproval = { ...admission, requestId: "follow-up-publication", occurrenceId: "follow-up-publication", title: "Issue Publication Approval Required",
    workflowDecision: { ...admission.workflowDecision, requestId: "follow-up-publication", occurrenceId: "follow-up-publication", category: "follow_up_issue_publication",
      authorityEvaluation: { owner: "human", basis: "human_required", reason: "owner_kept", operation: "follow_up_issue_publication",
        publicationRoute: { operation: "execute_workflow_decision", external: true, runnerId: stress ? "remote-runner-for-documentation-and-issue-reports" : "reports",
          login: stress ? "example-publishing-account-long-name" : "example-maintainer", accountId: 42, workspaceId: "repo", workspaceDigest: "a".repeat(64) } },
      resourceSnapshot: { category: "follow_up_issue_publication", repository: "picoduck/wollipog", recommendationId: "rec_accepted_merge_retry",
        sanitizedTitle: stress ? original.title + " After Checking All Required Jobs on the Exact Reviewed Head" : original.title,
        labels: stress ? Array.from({ length: 8 }, (_, index) => `integration-regression-${index + 1}`) : ["bug"],
        sanitizedBody: "## Problem\n\nA merge retry can wait after main recovers.\n\n## Expected Behavior\n\nRetry the unchanged reviewed head after verifying main and the exact approval." } } };
  if (query.get("gitlab") === "1") {
    const gitlab = { host: "gitlab.example.com", project: stress ? "Engineering/Platform/Build-Systems/Continuous-Integration" : "Team/Sub/Project", projectId: 5731 };
    publication.workflowDecision!.authorityEvaluation!.publicationRoute!.gitlab = gitlab;
    const snapshot = publication.workflowDecision!.resourceSnapshot;
    if (snapshot.category === "follow_up_issue_publication") snapshot.repository = (gitlab.host + "/" + gitlab.project).toLowerCase();
  }
  if (query.get("legacy") === "1") delete publication.workflowDecision!.authorityEvaluation;
  admission.context = { input: JSON.stringify(admission.workflowDecision.resourceSnapshot) };
  publication.context = { input: JSON.stringify(publication.workflowDecision!.resourceSnapshot) };
  const additionalRequests = Array.from({ length: stress ? 7 : 1 }, (_, index) => {
    const id = index ? `follow-up-publication-${index}` : "follow-up-publication";
    return { ...publication, requestId: id, occurrenceId: id, workflowDecision: { ...publication.workflowDecision!, requestId: id, occurrenceId: id } };
  });
  if (query.get("single") === "1") return { ...base, pendingApproval: publication };
  return { ...base, pendingApproval: { ...admission, additionalRequests } };
}

function followUpAdmissionSession(rebinding = false): SessionView {
  const base = evidenceSession();
  const snapshot = rebinding
    ? { category: "campaign_follow_up_admission" as const, subject: { kind: "recommendation" as const, recommendationId: "rec_follow_up_2" },
      title: "Retry the Merge Group When Main Is Red", issue: { repository: "picoduck/wollipog", number: 3770 },
      recommendationTitle: "Delete Every Stale Branch", identityDigest: "e".repeat(64), acceptedFollowUps: 4, limit: 3,
      revises: "workflow_follow_up_1", rebinds: true as const }
    : { category: "campaign_follow_up_admission" as const, subject: { kind: "recommendation" as const, recommendationId: "rec_follow_up_1" },
      title: "Retry the Merge Group When Main Is Red", issue: { repository: "picoduck/wollipog", number: 3770 },
      recommendationTitle: "Retry the Merge Group When Main Is Red", identityDigest: "d".repeat(64), acceptedFollowUps: 3, limit: 3 };
  return { ...base, title: "Campaign Orchestrator", pendingApproval: {
    ...base.pendingApproval!, title: "Follow-Up Approval Required", context: { input: JSON.stringify(snapshot) },
    workflowDecision: { ...base.pendingApproval!.workflowDecision!, category: "campaign_follow_up_admission", resourceSnapshot: snapshot,
      controllingSessionId: base.id, authority: "human" },
  } };
}

/** `refused`: the last approved closure was refused, so this request shows why (#4059). The
 * `excluded` query parameter picks the excluded children (#3237): one by default, `none` for an
 * empty list, or `old` for a snapshot from a release that did not record them. */
function issueClosureSession(refused = false): SessionView {
  const base = evidenceSession();
  const excluded = query.get("excluded");
  const excludedChildren = excluded === "old" ? {} : { excludedChildren: excluded === "none" ? [] : [{ sessionId: "other-child",
    title: "Fix the <b>Settings</b> Sync Race", reason: { attemptedIssues: [{ repository: "team/repo", number: 131 }],
      attemptedIssueCount: 1, attemptedWithoutIssue: 0, linkedWorkItems: 0 } }] };
  const snapshot = { category: "issue_closure" as const, repository: "team/repo", issue: 123,
    title: "Obsolete Task", url: "https://github.com/team/repo/issues/123", forgeDigest: "a".repeat(64),
    reason: "not_planned" as const, explanation: "The replacement design makes this task obsolete.",
    evidence: ["Replacement issue #124 covers the current design."], comment: "Retired in favor of #124.",
    openPullRequests: [{ number: 77, title: "Earlier Implementation", url: "https://github.com/team/repo/pull/77", headSha: "b".repeat(40) }],
    activeChildren: [{ sessionId: "child", title: "Implement Issue 123", assignmentDigest: "c".repeat(64) }], ...excludedChildren,
    ...(refused ? { previousRefusal: { occurrenceId: "wd_occ_closure_1", completedAt: Date.UTC(2026, 10, 1, 17, 32),
      refusal: githubIssueClosureRefusal("closing_reference_changed", { pullRequests: [77] }) } } : {}),
  };
  return { ...base, title: "Campaign Issue Closure", pendingApproval: {
    ...base.pendingApproval!, title: "Issue Closure Approval Required", context: { input: JSON.stringify(snapshot) },
    workflowDecision: { ...base.pendingApproval!.workflowDecision!, category: "issue_closure", resourceSnapshot: snapshot,
      controllingSessionId: base.id, authority: "human" },
  } };
}

function temporaryBranchSession(): SessionView {
  const base = evidenceSession();
  const snapshot = { category: "merged_branch_deletion" as const, merged: false as const,
    repository: "picoduck/wollipog", branch: "temporary/4535-retirement-check", headSha: "b587f97abc0ff007a1620f7c5385388e251b9860",
    ...(query.get("missing") === "1" ? {} : { temporaryReceiptId: "tbr_6cbed790-43c7-4dea-b4b8-14cecacb46a7",
      creation: { sessionId: "s_72ceeb54b976", sessionTitle: "Campaign Worktree Retirement", defaultBranch: "main",
        defaultHeadSha: "ccd213ef702537b220d3073779475498759481c4", checkedAt: Date.parse("2026-11-13T08:00:00Z") } }),
    dependentPullRequests: { checkedAt: 1, open: [] } };
  return { ...base, title: "Temporary Branch Cleanup", pendingApproval: { ...base.pendingApproval!,
    title: query.get("owner") === "1" ? "Owner Decision: Delete Temporary Branch"
      : query.get("unavailable") === "1" || query.get("boundary") === "1" ? "Delegation Unavailable: Delete Temporary Branch" : "Delete Temporary Branch", context: { input: JSON.stringify(snapshot) },
    workflowDecision: { ...base.pendingApproval!.workflowDecision!, category: "merged_branch_deletion",
      resourceSnapshot: snapshot, authority: query.get("missing") === "1" || query.get("owner") === "1" || query.get("unavailable") === "1" || query.get("boundary") === "1" ? "human" : "orchestrator",
      ...(query.get("owner") === "1" ? { authorityEvaluation: { owner: "human" as const, basis: "custom_policy" as const,
        reason: "custom_owner" as const, operation: "merged_branch_deletion" as const } }
        : query.get("unavailable") === "1" ? { authorityEvaluation: { owner: "human" as const, basis: "human_required" as const,
          reason: "temporary_branch_peer_unsupported" as const, operation: "merged_branch_deletion" as const } }
        : query.get("boundary") === "1" ? { authorityEvaluation: { owner: "human" as const, basis: "human_required" as const,
          reason: "outside_boundary" as const, operation: "merged_branch_deletion" as const } } : {}),
    } } };
}

function automationCreationSession(): SessionView {
  const base = evidenceSession();
  const snapshot: AutomationCreationSnapshot = { category: "automation_creation", targetDigest: "a".repeat(64), requestedSpecDigest: "b".repeat(64),
    effectiveTargets: [{ runnerId: "example-machine", workspaceId: "example-workspace", agentId: "example-agent", role: "agent",
      config: { model: "example-model", effort: "high", permissionMode: "default" } }],
    nextFireAt: Date.parse("2026-10-21T06:00:00Z"), expiresAt: Date.parse("2026-10-21T05:00:00Z"),
    spec: { name: "Daily CI Reliability Review", cron: "0 6 * * *", timezone: "UTC", enabled: query.get("paused") !== "1",
      action: { kind: "create_session" as const, request: { runnerId: "example-machine", workspaceId: "example-workspace", agentId: "example-agent",
        projectId: "example-project", projectLocationId: "example-location", useWorktree: true,
        config: { model: "example-model", effort: "high", permissionMode: "default" },
        prompt: "Inspect CI outcomes and report reliability.\nKeep all repository protections unchanged." },
        installationBindings: { agent: { driver: "acp" as const, context: { kind: "native" as const }, installationId: "example-installation" } } },
      misfirePolicy: { kind: "skip" as const }, runnerPolicy: { kind: "wait" as const }, concurrencyPolicy: "wait" as const,
      limits: { maxCostUsd: 5, maxToolCalls: 50 }, notifications: { pushEvents: ["succeeded" as const, "failed" as const] } } };
  if (query.has("campaign") && snapshot.spec.action.kind === "create_session") {
    const request = snapshot.spec.action.request;
    request.role = "orchestrator";
    request.orchestrator = { delegation: { decisions: automationDecisions.decisions } };
    request.campaign = { controlMode: "full_control", repository: "example/project", tasks: [],
      fullControl: { operations: automationDecisions.fullControlOperations } };
  }
  if (query.get("action") === "prompt") {
    snapshot.spec.action = { kind: "prompt_session", sessionId: "example-target-session", request: { text: "", slashCommand: "/inspect-ci" } };
    snapshot.effectiveTargets[0]!.config.permissionMode = "read-only";
  }

  return { ...base, title: "Automation Creation", pendingApproval: { ...base.pendingApproval!, title: "Create Automation Approval Required",
    context: { input: JSON.stringify(snapshot) }, workflowDecision: { ...base.pendingApproval!.workflowDecision!,
      category: "automation_creation", resourceSnapshot: snapshot, controllingSessionId: base.id, authority: "human" } } };
}

/** `scenario=repository-addition` (#4117): a campaign root asks its owner to add one inspected
 * Project Location's repository for a recorded follow-up. */
function repositoryAdditionSession(): SessionView {
  const base = evidenceSession();
  const snapshot: CampaignRepositoryAdditionSnapshot = { category: "campaign_repository_addition", locationId: "loc-docs",
    locationName: "Docs Site", repository: "acme/docs", reason: "The follow-up fixes the install link in the documentation repository.",
    work: { kind: "follow_up", id: "fu-docs", title: "Fix the Broken Install Link" } };
  return { ...base, title: "Release Campaign", pendingApproval: { ...base.pendingApproval!, title: "Add Repository to Campaign Approval Required",
    context: { toolName: "Typed Workflow Decision", input: JSON.stringify(snapshot) },
    workflowDecision: { ...base.pendingApproval!.workflowDecision!, category: "campaign_repository_addition",
      resourceKey: "campaign_repository_addition:acme/docs", resourceSnapshot: snapshot, controllingSessionId: base.id, sessionId: base.id,
      authority: "human" } } };
}

function reviewRecoverySession(): SessionView {
  const base = evidenceSession();
  const headSha = "ab".repeat(20);
  return { ...base, pendingApproval: { ...base.pendingApproval!, title: "Review Attempt Recovery Approval Required",
    options: [{ optionId: "approve", name: "Approve", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }],
    workflowDecision: { ...base.pendingApproval!.workflowDecision!, category: "review_attempt_recovery",
      resourceSnapshot: { category: "review_attempt_recovery", repository: "example/repository", pullRequest: 42, headSha,
        epoch: 1, round: 1, lastReviewSessionId: "review-second", reason: "Fixed the reviewer configuration.",
        failures: [{ reviewSessionId: "review-first", attempt: 1, failureClass: "snapshot", headSha },
          { reviewSessionId: "review-second", attempt: 2, failureClass: "tool_policy", headSha }] },
      controllingSessionId: base.id, sessionId: base.id, authority: "human" } } };
}

function campaignRecoverySession(): SessionView {
  const base = evidenceSession();
  const snapshot: CampaignRecoveryDecisionSnapshot = {
    category: "campaign_recovery", repository: "example/repository", pullRequest: 42, headSha: "ab".repeat(20),
    recoveryId: "recovery-fixture", action: "repair_checks", attempts: 4, extraInstructions: 1, after: 41,
    requesterSessionId: "session-original-requester", worktree: { id: "preserved-worktree",
      path: "/fixture/worktrees/archived-original-requester/repair-branch", branch: "repair-branch" },
    restoreRequester: true, binding: "b".repeat(64), requestingThreadId: "assistant-fixture",
  };
  return { ...base, title: "Release Campaign", status: "idle", pendingApproval: { ...base.pendingApproval!,
    title: "Campaign Recovery Approval Required", async: true,
    options: [{ optionId: "approve", name: "Authorize Recovery", kind: "allow_once" },
      { optionId: "deny", name: "Deny", kind: "reject_once" }],
    workflowDecision: { ...base.pendingApproval!.workflowDecision!, category: snapshot.category,
      resourceSnapshot: snapshot, controllingSessionId: base.id, sessionId: base.id, authority: "human" } } };
}

/** `scenario=location-switch` (#4138): a regular session's repository mismatch, with `locations=2`
 * for a second matching Location on another machine and `unavailable=1` for one that cannot be used. */
function locationSwitchSession(): SessionView {
  const base = evidenceSession();
  const locations = Number(query.get("locations") ?? "1");
  const candidates = [
    { locationId: "loc-docs", name: "Docs Site", runnerId: "workstation", machineName: "Workstation", workspaceId: "docs",
      path: "/home/dev/src/docs", repository: "acme/docs", sameRunner: true, actions: ["new_session" as const] },
    { locationId: "loc-docs-laptop", name: "Docs Site (Laptop)", runnerId: "laptop", machineName: "Laptop", workspaceId: "docs",
      path: "/Users/dev/src/docs", repository: "acme/docs", sameRunner: false, actions: ["new_session" as const] },
  ].slice(0, locations);
  // `live=1`: this machine's Location can take the live session itself (Switch and Continue).
  if (query.get("live") === "1") candidates[0]!.actions = ["switch", "new_session"] as never;
  const snapshot: LocationSwitchSnapshot = { category: "location_switch", repository: "acme/docs",
    ...(query.get("branch") === "1" ? { recoverBranch: "fix/install-link" } : {}),
    reason: "Issue acme/docs#12 is in the documentation repository, and this session runs in acme/app.",
    handoff: "Fix the broken install link reported in acme/docs#12.\nNothing has been changed yet; no branch or pull request exists.",
    trigger: query.get("trigger") === "review" ? "review" : "early", projectId: "acme", projectName: "Acme",
    current: { locationId: "loc-app", name: "App", runnerId: "workstation", machineName: "Workstation", workspaceId: "app",
      path: "/home/dev/src/app", repository: "acme/app" },
    candidates,
    unavailable: query.get("unavailable") === "1"
      ? [{ locationId: "loc-mirror", name: "Docs Mirror", machineName: "Build Server", reason: "The Location's machine is offline." }] : [],
    options: candidates.flatMap((candidate) => (candidate.actions as Array<"switch" | "new_session">).map((action) => ({
      optionId: `${action}:${candidate.locationId}`, label: action === "switch" ? "Switch and Continue" : "Start a New Session",
      description: `${candidate.name} on ${candidate.machineName}` }))),
    targetDigest: "a".repeat(64), expiresAt: Date.now() + 86_400_000 };
  return { ...base, title: "App Session", pendingApproval: { ...base.pendingApproval!, title: "Location Switch Approval Required",
    context: { toolName: "Typed Workflow Decision", input: JSON.stringify(snapshot) },
    options: [
      ...snapshot.options.map((option) => ({ optionId: option.optionId, name: option.label, description: option.description, kind: "allow_once" as const })),
      { optionId: "__workflow_deny__", name: "Stay Here", kind: "reject_once" as const },
    ],
    workflowDecision: { ...base.pendingApproval!.workflowDecision!, category: "location_switch", resourceKey: "location_switch:acme/docs",
      resourceSnapshot: snapshot, controllingSessionId: base.id, sessionId: base.id, policyRevision: 0, authority: "human" } } };
}

function standaloneApprovalSession(): SessionView {
  return {
    ...evidenceSession(),
    id: "worktree-setup-session",
    title: "Worktree Setup",
    pendingApproval: {
      requestId: "worktree-setup:one:hash",
      occurrenceId: "worktree-setup-occurrence",
      kind: "permission",
      title: "Trust Worktree Setup Configuration?",
      context: {
        toolName: "wollipog.worktree_setup",
        path: "/workspace/project",
        branch: "fix/responsive-approval",
        input: [
          "Copies:",
          ...Array.from({ length: 12 }, (_, index) => `  config/example-${index + 1}.env -> .env-${index + 1}`),
          "Commands:",
          ...Array.from({ length: 12 }, (_, index) => `  pnpm setup:step-${index + 1}`),
          "Environment: API_BASE_URL, PORT, WOLLIPOG_PROJECT",
        ].join("\n"),
      },
      options: [
        { optionId: "trust", name: "Trust This Configuration", kind: "allow_always" },
        { optionId: "skip", name: "Create Without Setup", kind: "reject_once" },
      ],
    },
  } as SessionView;
}

function descendantRequests(): DescendantRequestView[] {
  if (scenario === "child-sign-in") {
    return [{
      sessionId: "child-sign-in",
      sessionTitle: "Claude Code Child",
      runnerId: "runner",
      runnerOnline: true,
      eventEpoch: 1,
      createdAt: Date.now() - 2 * 60_000,
      responseOwner: "human",
      occurrenceId: "occurrence-sign-in",
      request: { ...signInRequest(), occurrenceId: "occurrence-sign-in" },
      driver: "claude-code",
      providerAccountId: "claude-work",
      providerAccountLabel: "Claude Work",
    }];
  }
  return Array.from({ length: 12 }, (_, index) => {
    const orchestrator = index % 3 === 2;
    // Child 4's merge waits for the person: a merge decision answered on the panel's card (#2206).
    const humanMerge = index === 3;
    return {
      sessionId: `child-${index + 1}`,
      sessionTitle: `Child Session ${index + 1}`,
      runnerId: "runner",
      runnerOnline: true,
      eventEpoch: index + 1,
      createdAt: Date.now() - ((index + 1) * 60_000),
      responseOwner: orchestrator ? "orchestrator" : "human",
      occurrenceId: `occurrence-${index + 1}`,
      request: index === 0 ? {
        requestId: "child-evidence",
        occurrenceId: "occurrence-1",
        kind: "workflow_decision",
        title: "Child UI Evidence Approval",
        options: [
          { optionId: "approve", name: "Approve", kind: "allow_once" },
          { optionId: "deny", name: "Deny", kind: "reject_once" },
        ],
        workflowDecision: {
          requestId: "child-evidence-request",
          occurrenceId: "occurrence-1",
          sessionId: "child-1",
          controllingSessionId: "parent",
          category: "ui_evidence_approval",
          resourceKey: "pr-1107-child-ui",
          resourceSnapshot: {
            category: "ui_evidence_approval",
            evidence: linkMode ? Array.from({ length: evidenceCount }, (_, item) => linkEvidence(item)) : [{
              evidenceId: "child-viewport",
              uri: "https://evidence.example/child.png?signature=hidden-child",
              sha256: "d".repeat(64),
            }],
          },
          resourceDigest: "e".repeat(64),
          policyRevision: 1,
          authority: "human",
          status: "pending",
          createdAt: Date.now() - 60_000,
        },
      } : orchestrator || humanMerge ? {
        requestId: `merge-${index + 1}`,
        occurrenceId: `occurrence-${index + 1}`,
        kind: "workflow_decision",
        title: "PR Merge Approval Required",
        options: [
          { optionId: "approve", name: "Approve", kind: "allow_once" },
          { optionId: "deny", name: "Deny", kind: "reject_once" },
        ],
        workflowDecision: {
          requestId: `merge-request-${index + 1}`,
          occurrenceId: `occurrence-${index + 1}`,
          sessionId: `child-${index + 1}`,
          controllingSessionId: "parent",
          category: "pr_merge",
          resourceKey: `pr-${100 + index}`,
          resourceSnapshot: {
            category: "pr_merge",
            repository: "picoduck/wollipog",
            pullRequest: 100 + index,
            headSha: "b".repeat(40),
            reviewResult: "merge",
            requiredChecks: { headSha: "b".repeat(40), status: "passed", checkedAt: 1, checks: [] },
          },
          resourceDigest: "c".repeat(64),
          policyRevision: 1,
          authority: humanMerge ? "human" : "orchestrator",
          status: "pending",
          createdAt: Date.now() - ((index + 1) * 60_000),
        },
      } : {
        requestId: `question-${index + 1}`,
        occurrenceId: `occurrence-${index + 1}`,
        kind: "question",
        title: "Question",
        options: [],
        questions: [{
          id: "target",
          question: `Choose the deployment target for child ${index + 1}`,
          options: [{ label: "Staging" }, { label: "Production" }],
        }],
      },
    } satisfies DescendantRequestView;
  });
}

type CampaignContinuation = NonNullable<NonNullable<SessionView["orchestratorCampaign"]>["continuation"]>;

const CONTINUATION_STATES = ["missing_result", "failed", "failed-auto", "pending", "running", "held"] as const;

function continuationFor(state: string): CampaignContinuation {
  const base = {
    pendingEvents: 3,
    continuationId: `campaign_cont_${state}`,
    commandId: "campaign_prompt_evidence",
    eventFromSeq: 8,
    eventThroughSeq: 10,
    attemptCount: 2,
    updatedAt: Date.now(),
  };
  if (state === "failed" || state === "failed-auto") {
    return {
      ...base,
      state: "failed",
      attemptCount: 5,
      error: "Runner queue remained full after 5 attempts (runner-7 rejected the prompt: queue_full).",
      ...(state === "failed" ? { canRetry: true } : {}),
    };
  }
  if (state === "pending" || state === "running" || state === "held") return { ...base, state };
  return {
    ...base,
    state: "missing_result",
    error: "Provider accepted the turn but no terminal result was persisted.",
    canAcknowledgeMissingResult: true,
  };
}

function continuationSession(): SessionView {
  return {
    ...evidenceSession(),
    id: "campaign-session",
    title: "Durable Campaign Recovery",
    status: "idle",
    pendingApproval: null,
    orchestratorCampaign: {
      status: "active",
      policyRevision: 7,
      decisionOwners: {
        implementation_question: "orchestrator",
        pr_merge: "human",
        merged_branch_deletion: "human",
        follow_up_issue_publication: "human",
        ui_evidence_approval: "human",
        review_round_extension: "human",
      },
      limits: { maximumConcurrentChildren: 4, occupied: 2, remaining: 2, costBudgetUsd: null, maxToolCalls: null },
      uiEvidenceReview: { status: "available", effectiveOwner: "orchestrator" },
      children: { total: 4, active: 1, waitingHuman: 0, blocked: 0, verified: 2, cleanupPending: 1 },
      pendingDecisions: { human: 0, orchestrator: 1 },
      followUps: { unique: 0, duplicates: 0 },
      continuation: continuationFor(continuationParam),
    },
  } as SessionView;
}

const HELD_CHILD_TITLES: Record<string, string> = {
  "held-child-1": "Fix #1650: Keep a Decision Resume Across Worktree Recovery",
  "held-child-2": "Fix #1651: Queue Prompts Behind a Handoff Barrier",
  "held-child-3": "Fix #1778: Bound a Handoff Held by a Never-Ending Job",
};

/** A child whose worktree handoff waits on a monitor that never fires, with the runner's bound
 * (#1778). The reason and recovery action come from the protocol, as the control plane derives them. */
function boundedHandoffHeldChild() {
  const since = Date.now() - 41 * 60_000;
  const [hold] = sessionHolds({
    queueHold: {
      kind: "worktree_rebind",
      holdId: `worktree-rebind:${since}`,
      since,
      target: "/home/dev/worktrees/issue-1778",
      queuedPrompts: 2,
      unfinishedBackgroundJobs: 1,
      oldestUnfinishedJob: { launchType: "monitor", startedAt: since - 36 * 60_000 },
      ...(boundedParam === "1" ? { endsAt: since + 60 * 60_000 } : {}),
      ...(restartKeepsQueue ? { restartKeepsQueue: true as const } : {}),
      ...(stoppableJobs ? { canStopJobs: true as const } : {}),
    },
  }, [{ kind: "workflow_decision_resolution", occurrenceId: "wd_occ_merge_1778", since: since + 60_000 }],
  heldChildReader);
  return { sessionId: "held-child-3", holds: [hold!] };
}

/** A campaign whose projection holds two children: one in worktree recovery with a held decision
 * resume, and one with a hold kind this client predates. A third blocked child failed (#1760). */
function heldCampaignSession(): SessionView {
  const base = continuationSession();
  return {
    ...base,
    title: "Issue Campaign With Held Children",
    status: "running",
    orchestratorCampaign: {
      ...base.orchestratorCampaign!,
      status: "blocked",
      continuation: scenario === "both" ? continuationFor("failed") : undefined,
      children: { total: 5, active: 1, waitingHuman: 1, blocked: boundedHold ? 1 : 3, verified: 0, cleanupPending: 0 },
      pendingRequests: { human: 8, orchestrator: 4 },
      heldChildren: boundedHold ? [boundedHandoffHeldChild()] : [
        {
          sessionId: "held-child-1",
          // The reason and recovery action come from the protocol, as the control plane derives them.
          holds: sessionHolds({
            worktreeRecovery: {
              recoveryId: "recovery-held-child-1",
              detectedAt: Date.now() - 7 * 60_000,
              selectedPath: "/home/dev/worktrees/issue-1650",
              expectedBranch: "fix/issue-1650-decision-resume",
              detail: "The selected worktree /home/dev/worktrees/issue-1650 is on branch main, not " +
                "fix/issue-1650-decision-resume.",
            },
          }, [{
            kind: "workflow_decision_resolution",
            occurrenceId: "wd_occ_merge_1752",
            since: Date.now() - 3 * 60_000,
          }], heldChildReader),
        },
        {
          sessionId: "held-child-2",
          holds: [{
            // A runner-side hold kind this client predates renders from its own fields.
            kind: "handoff_barrier" as never,
            holdId: "barrier-held-child-2",
            since: Date.now() - 90_000,
            reason: "A prompt is queued behind a conversation handoff that has not finished.",
            recoveryAction: "Finish or cancel the handoff; the queued prompt is delivered once it clears.",
          }],
        },
      ],
    },
  } as SessionView;
}

/** A session's own requests for the dock (#2179), by scenario. Each is a real request shape: the
 * options are in the provider's order, which the card's footer reorders. */
function permissionRequest(): PendingApproval {
  return {
    requestId: "permission-deploy",
    occurrenceId: "permission-deploy",
    kind: "permission",
    title: "Run pnpm deploy?",
    context: {
      toolName: "Bash",
      path: "/workspace/project",
      branch: "fix/request-dock",
      input: tallBody
        ? Array.from({ length: 60 }, (_, index) => `pnpm deploy --step ${index + 1} --target production`).join("\n")
        : "pnpm deploy --target production",
    },
    options: [
      { optionId: "allow", name: "Allow", kind: "allow_once" },
      {
        optionId: "allow-always",
        name: "Always Allow in This Session",
        description: "Allows pnpm deploy without asking until the session ends.",
        kind: "allow_always",
      },
      { optionId: "deny", name: "Reject", kind: "reject_once" },
    ],
  };
}

function policyRequest(): PendingApproval {
  return {
    requestId: "policy-ask",
    occurrenceId: "policy-ask",
    kind: "policy_hook",
    title: "Bash requires approval.",
    governancePolicyId: "deploy-guard",
    expiresAt: Date.now() + (9 * 60 + 42) * 1000,
    context: { toolName: "Bash", path: "/workspace/project", input: "pnpm deploy --target production" },
    options: [
      { optionId: "allow", name: "Allow", kind: "allow_once" },
      { optionId: "deny", name: "Deny", kind: "reject_once" },
    ],
  };
}

function budgetRequest(estimate = false): PendingApproval {
  return {
    requestId: "cost-budget:session:1",
    kind: "cost_budget",
    // A running Claude turn's live estimate counts toward the budget, and the title says so (#3112).
    title: estimate
      ? "Cost budget reached — $5.02 of $5.00, including an estimate for the running turn. Continue?"
      : "Cost budget reached — $5.02 of $5.00. Continue?",
    options: [
      { optionId: "continue", name: "Continue", kind: "allow_once" },
      { optionId: "cancel", name: "Stop", kind: "reject_once" },
    ],
  };
}

/** The owner's daily allowance crossed while Claude turns run: their live estimates count, and the
 * title says so (#3196). */
function dailyBudgetEstimateRequest(): PendingApproval {
  return {
    requestId: "daily-budget:session:1",
    kind: "daily_budget",
    title: "Daily budget reached — $20.04 of $20.00 today across your sessions, including an estimate for running turns. " +
      "New turns pause until the day rolls over or an owner or admin raises it.",
    options: [
      { optionId: "continue", name: "Check Again", kind: "allow_once" },
      { optionId: "cancel", name: "Stop", kind: "reject_once" },
    ],
  };
}

function toolCallsRequest(): PendingApproval {
  return {
    requestId: "max-tool-calls:session:1",
    kind: "max_tool_calls",
    title: "Tool-call limit reached — 200 of 200 tool calls. Continue?",
    options: [
      { optionId: "continue", name: "Continue", kind: "allow_once" },
      { optionId: "cancel", name: "Stop", kind: "reject_once" },
    ],
  };
}

// `closures=checked` gives the `workflow` merge a runner's closing-reference read with one declared
// closure, `closures=none` a read that found none, and `closures=declared` a declaration from a
// runner that predates the check (#3713). Without it, the merge has neither. `forge=gitlab` makes it
// a GitLab merge request with the same variants, read by GitLab's closing pattern (#3762).
const closuresParam = query.get("closures");
const gitlabMerge = query.get("forge") === "gitlab";
const GITLAB_PROJECT = "gitlab.example.com/platform/wollipog";
// `owner=handoff` makes the `workflow` merge one the Orchestrator handed to its owner, and
// `owner=rule` one a rule kept with them: either way the owner can return the pull request (#4713).
const ownerKept = query.get("owner");
const ownerKeptFields = ownerKept === "handoff"
  ? { returnableOwnerResource: true as const, ownerHandoff: { bySessionId: "parent", at: Date.now() - 8 * 60_000, reason: "The owner kept this merge." } }
  : ownerKept === "rule"
  ? { returnableOwnerResource: true as const, ownerRule: { source: "AGENTS.md", quote: "Ask me before merging." } }
  : {};

function workflowRequest(): PendingApproval {
  const extension = scenario === "review-extension";
  const declared = closuresParam === "checked" || closuresParam === "declared";
  if (!extension && gitlabMerge) {
    const issue = (n: number) => `${GITLAB_PROJECT}#${n}`;
    return {
      requestId: "merge-occurrence", occurrenceId: "merge-occurrence", kind: "workflow_decision", title: "PR Merge Approval Required",
      options: [{ optionId: "approve", name: "Approve", kind: "allow_once" }, { optionId: "deny", name: "Deny", kind: "reject_once" }],
      workflowDecision: {
        requestId: "merge-request", occurrenceId: "merge-occurrence", sessionId: "dock-session", controllingSessionId: "parent",
        category: "pr_merge", resourceKey: `${GITLAB_PROJECT}!2179`,
        resourceSnapshot: {
          category: "pr_merge", repository: GITLAB_PROJECT, pullRequest: 2179, headSha: "c0ffee".repeat(6) + "c0ff", reviewResult: "merge",
          requiredChecks: { headSha: "c0ffee".repeat(6) + "c0ff", status: "passed", checkedAt: 1, checks: [] },
          mergeMethod: "merge_train", squash: true, removeSourceBranch: true,
          ...(declared ? { intendedClosures: [issue(2178), issue(2180)] } : {}),
        },
        ...(closuresParam === "checked" ? { closingReferenceCheck: { checkedAt: 1, closures: [
          { issue: issue(2178), sources: ["description", "linked"], excerpt: "Implements #2178: the request dock keeps its card above the keyboard." },
          { issue: issue(2180), sources: ["linked"] },
        ] } } : closuresParam === "none" ? { closingReferenceCheck: { checkedAt: 1, closures: [] } } : {}),
        resourceDigest: "d".repeat(64), policyRevision: 1, authority: "human", status: "pending", createdAt: Date.now() - 3 * 60_000,
      },
    };
  }
  return {
    requestId: "merge-occurrence",
    occurrenceId: "merge-occurrence",
    kind: "workflow_decision",
    title: extension ? "Review Round Extension Approval Required" : "PR Merge Approval Required",
    options: [
      { optionId: "approve", name: "Approve", kind: "allow_once" },
      { optionId: "deny", name: "Deny", kind: "reject_once" },
    ],
    workflowDecision: {
      requestId: "merge-request",
      occurrenceId: "merge-occurrence",
      sessionId: "dock-session",
      controllingSessionId: "parent",
      category: extension ? "review_round_extension" : "pr_merge",
      resourceKey: "pr-2179",
      resourceSnapshot: extension ? {
        category: "review_round_extension", repository: "example/project", pullRequest: 42,
        epoch: 1, headSha: "c".repeat(40), upvotedHeadSha: "a".repeat(40), roundsUsed: 4,
        blockingFindings: 0, extraRounds: 1, reason: "Review the verified fix added after the fourth-round upvote.",
      } : {
        category: "pr_merge",
        repository: "picoduck/wollipog",
        pullRequest: 2179,
        headSha: "c0ffee".repeat(6) + "c0ff",
        reviewResult: "merge",
        requiredChecks: { headSha: "c0ffee".repeat(6) + "c0ff", status: "passed", checkedAt: 1, checks: [] },
        ...(declared ? { intendedClosures: ["picoduck/wollipog#2178", "picoduck/wollipog#2180"] } : {}),
      },
      ...(closuresParam === "checked" ? { closingReferenceCheck: { checkedAt: 1, closures: [
        { issue: "picoduck/wollipog#2178", sources: ["description", "linked"],
          excerpt: "Closes #2178: the request dock now keeps its card above the keyboard." },
        { issue: "picoduck/wollipog#2180", sources: ["linked"] },
      ] } } : closuresParam === "none" ? { closingReferenceCheck: { checkedAt: 1, closures: [] } } : {}),
      resourceDigest: "d".repeat(64),
      policyRevision: 1,
      authority: "human",
      status: "pending",
      createdAt: Date.now() - 3 * 60_000,
      ...(extension ? {} : ownerKeptFields),
    },
  };
}

function signInRequest(): PendingApproval {
  return {
    requestId: "auth:claude",
    kind: "authentication",
    title: "Sign In to Claude Code",
    options: [
      {
        optionId: "auth:login",
        name: "Start Sign-In",
        description: "Run the provider's login flow in this exact runner context. Output stays on the runner.",
        kind: "allow_once",
      },
      {
        optionId: "auth:revalidate",
        name: "Recheck Authentication",
        description: "Ask the provider in this exact context whether authentication is now valid.",
        kind: "allow_once",
      },
      {
        optionId: "auth:dismiss",
        name: "Dismiss Recovery",
        description: "Discard any retained prompt and make the session promptable without retrying provider work.",
        kind: "reject_once",
      },
    ],
  };
}

const DOCK_SCENARIOS: Record<string, { title: string; requests: () => PendingApproval[] }> = {
  permission: { title: "Deploy the Request Dock", requests: () => [permissionRequest()] },
  policy: { title: "Deploy Behind a Policy", requests: () => [policyRequest()] },
  budget: { title: "Budgeted Session", requests: () => [budgetRequest()] },
  "budget-estimate": { title: "Budgeted Claude Turn", requests: () => [budgetRequest(true)] },
  "daily-budget-estimate": { title: "Claude Turn Past the Daily Budget", requests: () => [dailyBudgetEstimateRequest()] },
  "daily-unpriced": { title: "Codex Daily Budget", requests: () => [{
    ...budgetRequest(), requestId: "daily-unpriced:session:1", kind: "cost_unpriced",
    title: "Daily budget incomplete — some recorded usage has no rate. Continue this session with only priced spend counted?",
  }] },
  "tool-calls": { title: "Tool-Limited Session", requests: () => [toolCallsRequest()] },
  "review-extension": { title: "Post-Upvote Fix", requests: () => [workflowRequest()] },
  workflow: { title: "Campaign Merge", requests: () => [
    workflowRequest(),
    ...(query.has("nextDecision") ? [{ ...workflowRequest(), requestId: "second", occurrenceId: "second" }] : []),
    ...Array.from({ length: query.has("stress") ? 8 : 0 }, (_, i) => ({
      ...permissionRequest(), requestId: `pending-${i}`, title: `Review pending command ${i + 1} before resuming the remaining campaign sessions`,
    })),
  ] },
  // Arrival order: the permission came first, the sign-in last. The dock orders them by priority.
  multiple: { title: "Three Requests at Once", requests: () => [permissionRequest(), budgetRequest(), signInRequest()] },
};

function dockSession(): SessionView {
  const entry = DOCK_SCENARIOS[scenario]!;
  const [first, ...rest] = entry.requests();
  return {
    ...evidenceSession(),
    id: "dock-session",
    title: entry.title,
    ...(scenario === "daily-unpriced"
      ? { agentName: "Codex App Server", driver: "codex-app-server", model: "codex-experimental-long-context-model-without-a-published-rate" }
      : { agentName: "Claude Code", driver: "claude-code" }),
    pendingApproval: { ...first!, ...(rest.length ? { additionalRequests: rest } : {}) },
  } as SessionView;
}

function noticeEntries(): SessionNoticeEntry[] {
  if (!withNotices) return [];
  return [
    {
      key: "composer-error",
      severity: "danger",
      rank: SESSION_NOTICE_RANK.composerError,
      title: "Message Not Sent",
      render: ({ trailing }) => (
        <Notice tone="danger" title="Message Not Sent" trailing={trailing}>
          Couldn't send your message. Try again.
        </Notice>
      ),
    },
    {
      key: "skills",
      severity: "info",
      rank: SESSION_NOTICE_RANK.skillsUnavailable,
      title: "Skills Unavailable",
      render: ({ trailing, onDismiss }) => (
        <Notice tone="info" title="Skills Unavailable" trailing={trailing} onDismiss={onDismiss}>
          This container session can't use the skills on your machine.
        </Notice>
      ),
    },
  ];
}

/** A and D, routed as the session's reading keys route them: to the dock's expanded request. */
function ReadingKeys({ scrollRef }: {
  scrollRef: MutableRefObject<HTMLDivElement | null>;
}) {
  const noop = () => {};
  useSessionReadingKeys({
    enabled: true,
    sessionId: "dock-session",
    scrollRef,
    actions: {
      nextSession: noop,
      previousSession: noop,
      approve: () => { decideDockedRequest("dock-session", "approve"); },
      deny: () => { decideDockedRequest("dock-session", "deny"); },
      archive: noop,
      snooze: noop,
      fork: noop,
      reply: noop,
      markReviewed: noop,
      pauseFollow: noop,
      resumeFollow: noop,
    },
  });
  return null;
}

function Fixture() {
  const operation = window.__OWNER_OPERATION_FIXTURE__;
  const [keyboard, updateKeyboard] = useState(keyboardOpen);
  setKeyboard = updateKeyboard;
  const [session, setSession] = useState(() => operation ? {
    ...evidenceSession(), title: "Host Operations", status: "running" as const,
    pendingApproval: operation.pending.length ? { ...operation.pending[0]!, additionalRequests: operation.pending.slice(1) } : null,
  } : scenario === "review-recovery" ? reviewRecoverySession()
    : scenario === "campaign-recovery" ? campaignRecoverySession()
    : scenario === "temporary-branch" ? temporaryBranchSession() : scenario === "follow-up-batch" ? followUpBatchSession() : scenario === "automation-creation" ? automationCreationSession() : scenario === "location-switch" ? locationSwitchSession() : scenario === "repository-addition" ? repositoryAdditionSession() : scenario === "issue-scope" ? issueScopeSession() : scenario === "follow-up-admission" ? followUpAdmissionSession() : scenario === "follow-up-rebinding" ? followUpAdmissionSession(true) : scenario === "issue-closure-refused" ? issueClosureSession(true) : scenario === "issue-closure" ? issueClosureSession() : scenario === "continuation"
    ? continuationSession()
    : scenario === "held" || scenario === "both"
    ? heldCampaignSession()
    : scenario === "gallery"
    ? continuationSession()
    : scenario === "descendants" || scenario === "polling" || scenario === "empty" || scenario === "child-sign-in" ? {
        ...evidenceSession(),
        status: "running",
        pendingApproval: null,
        ...(scenario === "child-sign-in" ? parentAccount
          ? { driver: "claude-code", providerAccountId: "claude-parent", providerAccountLabel: "Claude Parent" }
          : { driver: "acp", agentName: "OpenCode" } : {}),
        orchestratorCampaign: {
          pendingRequests: scenario === "descendants"
            ? { human: 8, orchestrator: 4 }
            : scenario === "child-sign-in" ? { human: 1, orchestrator: 0 }
            : scenario === "empty" ? { human: 0, orchestrator: 0 } : { human: 1, orchestrator: 0 },
        } as SessionView["orchestratorCampaign"],
      } as SessionView
    : scenario === "runner-recovery"
      ? { ...standaloneApprovalSession(), title: "Orchestrator Recovery", role: "orchestrator", pendingApproval: {
          requestId: "runner-recovery:fixture", kind: "runner_recovery",
          title: "Relaunch Orchestrator After Runner Restart",
          options: [{ optionId: "relaunch", name: "Relaunch Orchestrator", kind: "allow_once" }],
        } } as SessionView
    : scenario === "standalone" || scenario === "worker"
      ? {
          ...standaloneApprovalSession(),
          pendingApproval: scenario === "worker"
            ? { ...standaloneApprovalSession().pendingApproval!, ownerToolUseId: "worker-tool" }
            : standaloneApprovalSession().pendingApproval,
        } as SessionView
      : DOCK_SCENARIOS[scenario] ? dockSession()
      // The transcript's own artifacts, with no request pending.
      : scenario === "artifact-timeline" ? { ...evidenceSession(), status: "running", pendingApproval: null } as SessionView
      : evidenceSession());
  const sessionRef = useRef(session);
  sessionRef.current = session;
  const viewedSession = respondAs === "viewer" ? {
    ...session,
    commandPermissions: {
      stop: { allowed: true },
      restart: { allowed: true },
      stopBackgroundJob: { allowed: true },
      respond: { allowed: false, reason: "Your Viewer role can read this session but not answer its requests." },
    },
  } as SessionView : session;
  const [descendants, setDescendants] = useState(() => includeDescendants ? descendantRequests() : []);
  // `panel=<mode>` starts with the side panel open in that mode (`launcher` for its list of tools).
  const [open, setOpen] = useState(query.has("panel"));
  const [mode, setMode] = useState<RightPanelMode>(() => (query.get("panel") as RightPanelMode | null) ?? "requests");
  const [width, setWidth] = useState(420);
  clearHold = (sessionId: string) => setSession((current) => {
    const campaign = current.orchestratorCampaign!;
    const heldChildren = (campaign.heldChildren ?? []).filter((child) => child.sessionId !== sessionId);
    return {
      ...current,
      orchestratorCampaign: {
        ...campaign,
        children: { ...campaign.children, active: campaign.children.active + 1, blocked: campaign.children.blocked - 1 },
        ...(heldChildren.length ? { heldChildren } : { heldChildren: undefined }),
      },
    } as SessionView;
  });
  addRequest = (kind) => setSession((current) => {
    const [first, ...rest] = pendingRequests(current.pendingApproval);
    const arriving = kind === "sign-in" ? signInRequest() : budgetRequest();
    return {
      ...current,
      pendingApproval: { ...first!, additionalRequests: [...rest, arriving] },
    } as SessionView;
  });
  // `open=<n>` opens the Requests panel on the nth child request rather than its list.
  const [selectedKey, setSelectedKey] = useState<string | null>(() => {
    if (query.has("live")) return sessionRequestPanelKey("evidence-session", "evidence-occurrence");
    const opened = descendants[Number(query.get("open")) - 1];
    return query.has("open") && opened ? sessionRequestPanelKey(opened.sessionId, opened.occurrenceId) : null;
  });
  const live = query.has("live");
  const [connected, updateConnected] = useState(true);
  setConnected = updateConnected;
  const poll = useDescendantRequestPolling({ sessionId: "parent", enabled: live, available: connected, selectedKey });
  const [statusOpen, setStatusOpen] = useState(false);
  const statusPopover = useDismissiblePopover(statusOpen, setStatusOpen, "session-status");
  const openChildRequests = useCallback(() => {
    setSelectedKey(null);
    setMode("requests");
    setOpen(true);
  }, []);
  const composerRef = useRef<HTMLTextAreaElement>(null);
  const toastComposerRef = useToastChrome<HTMLDivElement>();
  const state: RightPanelState = {
    open,
    mode,
    width,
    dragging: false,
    subagentTarget: null,
    toggle: () => setOpen((value) => !value),
    openMode: (next) => {
      setMode(next);
      setOpen((value) => !(value && mode === next));
    },
    show: (next) => { setMode(next); setOpen(true); },
    setMode,
    setWidth: (update) => setWidth(update),
    expanded: false,
    setExpanded: () => {},
    setDragging: () => {},
    close: () => setOpen(false),
    selectSubagent: () => {},
    showSubagent: () => {},
    consumeSubagentFocusRequest: () => {},
  };
  const client = {
    ...api,
    automationProposalPreview: async () => {
      if (query.has("ended")) throw new ApiError("Campaign preview unavailable", 404);
      return query.has("previewError") ? { error: "The scheduled campaign target is unavailable." }
        : { ...automationDecisions, controlMode: "full_control" as const, parentControl: "questions" as const,
          budget: { costUsd: 5, toolCalls: 50, concurrency: 2, acceptedFollowUps: 1 } };
    },
    authenticationCurrentIdentity: async () => ({
      identity: { status: "unauthenticated" as const, emailSupported: true, email: null, observedAt: Date.now() - 60_000 },
    }),
    artifactExport: async (artifactId: string) => {
      artifactRequests.push(artifactId);
      if (live && artifactId === "art_clip") {
        return fetch(new URL("../../e2e/fixtures/session-artifact-review.webm?export", import.meta.url))
          .then((response) => response.blob());
      }
      if (holdArtifacts) return new Promise<Blob>(() => {});
      const bytes = artifactBytes.get(artifactId);
      if (!bytes || (artifactMode === "unavailable" && artifactId === "art_2")) {
        throw new ApiError("artifact not found", 404);
      }
      // A transport failure, which Retry can recover from.
      if (artifactMode === "unavailable-retry" && artifactId === "art_2") throw new Error("network down");
      return new Blob([bytes], { type: artifactId === "art_clip" ? "video/webm" : "image/png" });
    },
    governancePolicies: async () => ({ policies: [{
      policyId: "deploy-guard", name: "Deploy Guard", effect: "ask", priority: 1, enabled: true, scope: {},
      askTimeout: 600, createdAt: 1, updatedAt: 1,
    }] }),
    returnOwnerResource: async (sessionId: string, occurrenceId: string) => {
      submissions.push({ returnOwnerResource: { sessionId, occurrenceId } });
      return sessionRef.current.pendingApproval!.workflowDecision!;
    },
    approve: async (sessionId: string, body: { requestId: string; optionId: string | null }) => {
      submissions.push(structuredClone(body));
      if (failNextDecision) {
        failNextDecision = false;
        throw new ApiError("The runner did not accept the decision.", 503);
      }
      if (sessionId !== session.id) {
        // A child's request leaves the Requests panel once it is answered.
        setDescendants((current) => current.filter((item) => item.sessionId !== sessionId));
        return session;
      }
      // Only the decided request leaves; the others stay pending in their order.
      const remaining = removePendingRequest(sessionRef.current.pendingApproval, body.requestId);
      const updated = { ...sessionRef.current, status: remaining ? "input_required" : "running", pendingApproval: remaining } as SessionView;
      sessionRef.current = updated;
      setSession(updated);
      const outcome = query.get("delivery");
      if (outcome === "refused") return { ...updated, resumeDelivery: { status: outcome,
        reason: "The cost budget was reached. Once cleared, prompt the session to read this decision." } };
      if (outcome === "queued") return { ...updated, resumeDelivery: { status: outcome, reason: "The runner is offline." } };
      return updated;
    },
    resolvePendingPrompt: async (_sessionId: string, commandId: string, action: "cancel" | "dismiss" | "retry") => {
      submissions.push({ commandId, action });
      const updated = {
        ...session,
        orchestratorCampaign: session.orchestratorCampaign
          ? { ...session.orchestratorCampaign, continuation: undefined }
          : undefined,
      } as SessionView;
      setSession(updated);
      return updated;
    },
  } as ApiClient;
  const [liveClient] = useState(client);
  const transcriptMessages = operation ? operation.messages : scenario === "daily-unpriced" ? [
    "Check the daily budget for this model.",
    `Model: ${session.model}`,
  ] : scenario === "follow-up-batch" && query.get("gitlab") === "1" ? [
    "File a follow-up with the build team on GitLab.",
    "The runner verified the publishing account and project. Review the draft below.",
  ] : scenario === "follow-up-batch" ? [
    "Please publish the reviewed follow-up drafts for picoduck/wollipog.",
    "The merge retry draft is sanitized and ready. Runner contention is a separate recommendation awaiting admission.",
    "Include both exact payloads in one review.",
    "The publication will use its approved title, body and labels. The new recommendation will stay within the follow-up approval gate.",
  ] : scenario === "temporary-branch" ? [
    "The retirement checks are complete. Remove the temporary verification branch through its typed deletion approval.",
    query.get("missing") === "1" ? "The branch has no matching trusted creation receipt, so deletion remains the owner's decision."
      : "The server recorded this member's branch creation at the default-contained tip. Its receipt is attached to the approval.",
  ] : Array.from({ length: scenario === "artifact-timeline" ? 0 : 24 }, (_, index) => `Transcript message ${index + 1}`);
  const standaloneTemplate = scenario === "temporary-branch" ? temporaryBranchSession().pendingApproval! : scenario === "automation-creation" ? automationCreationSession().pendingApproval! : scenario === "issue-scope" ? issueScopeSession().pendingApproval! : scenario === "follow-up-admission" ? followUpAdmissionSession().pendingApproval! : scenario === "follow-up-rebinding" ? followUpAdmissionSession(true).pendingApproval! : scenario === "issue-closure-refused" ? issueClosureSession(true).pendingApproval! : scenario === "issue-closure" ? issueClosureSession().pendingApproval! : scenario === "standalone" || scenario === "worker"
    ? standaloneApprovalSession().pendingApproval!
    // Only a provider's permission has a transcript row; a policy ask or a pause is the control plane's.
    : DOCK_SCENARIOS[scenario]?.requests().find((request) => request.kind === "permission") ?? null;
  const standaloneTimelineItems: TimelineItem[] = standaloneTemplate ? [{
    kind: "permission",
    id: 25,
    requestId: standaloneTemplate.requestId,
    title: standaloneTemplate.title,
    options: standaloneTemplate.options,
    context: standaloneTemplate.context,
    createdAt: Date.now() - 2 * 60_000,
    ...(pendingRequests(session.pendingApproval).some((request) => request.requestId === standaloneTemplate.requestId)
      ? {}
      : { resolvedOptionId: (submissions.at(-1) as { optionId?: string } | undefined)?.optionId ?? "trust",
        resolutionReason: "submitted" as const }),
  }] : [];
  const artifactTimelineItems: TimelineItem[] = scenario === "artifact-timeline" ? [
    ...(artifactMode === "ready" ? Array.from({ length: 24 }, (_, index): TimelineItem =>
      ({ kind: "user_message", id: 100 + index, text: `Earlier transcript message ${index + 1}` })) : []),
    {
      kind: "artifact_attached", id: 26, createdAt: Date.now(), artifact: {
        artifactId: artifactMode === "ready" ? "art_1" : "art_clip", sessionId: session.id,
        kind: artifactMode === "ready" ? "screenshot" : "video",
        name: artifactMode === "ready" ? "Session Screenshot.png" : "Session Walkthrough.webm",
        mimeType: artifactMode === "ready" ? "image/png" : "video/webm", encoding: "base64",
        sizeBytes: artifactBytes.get(artifactMode === "ready" ? "art_1" : "art_clip")?.byteLength ?? 0,
        sha256: artifactDigests.get(artifactMode === "ready" ? "art_1" : "art_clip")!,
        createdBy: { kind: "agent", id: session.id }, createdAt: Date.now(),
      },
    },
    ...(artifactMode === "ready" ? Array.from({ length: 40 }, (_, index): TimelineItem =>
      ({ kind: "user_message", id: 200 + index, text: `Later transcript message ${index + 1}` })) : []),
  ] : [];
  const scrollRef = useRef<HTMLDivElement | null>(null);
  // Without `follow=1` the hook watches no element, so the transcript keeps its resting position.
  const unfollowedRef = useRef<HTMLDivElement | null>(null);
  const followTail = useFollowTail({
    scrollRef: followTailEnabled ? scrollRef : unfollowedRef,
    contentRevision: session.pendingApproval,
    sessionId: session.id,
    persistenceScope: "request-surfaces-e2e",
  });
  const docked = dockRequests(prioritizedPendingRequests(session.pendingApproval));
  const permissionTimes = new Map(standaloneTimelineItems.flatMap((item) =>
    item.kind === "permission" && item.createdAt ? [[item.requestId, item.createdAt] as const] : []));
  const lead: SessionNoticeLead | undefined = docked.length > 0 ? {
    key: "request-dock",
    title: pendingRequestsTitle(docked.length),
    icon: <RequestKindIcon request={docked[0]!} />,
    requestIds: docked.map((request) => request.requestId),
    render: ({ trailing, revealRequestId, concealTrailing }) => (
      <RequestDock
        session={viewedSession}
        requests={docked}
        runnerOnline={runnerOnline}
        owner={scenario === "daily-unpriced" ? "Codex App Server" : "Claude Code"}
        createdAt={(request) => request.workflowDecision?.createdAt ?? permissionTimes.get(request.requestId)}
        headTrailing={trailing}
        onSessionUpdate={setSession}
        showKeyHints
        keyboardOpen={keyboard}
        revealRequestId={revealRequestId}
        followTailState={followTailEnabled ? followTail.state : undefined}
        readerRef={scrollRef}
        onConceal={concealTrailing}
      />
    ),
  } : undefined;

  return (
    <ApiProvider client={live ? liveClient : client}>
      <ReadingKeys scrollRef={scrollRef} />
      <main className="app" style={{ display: "block", height: scenario === "temporary-branch" && window.innerWidth <= 760
        ? "calc(100dvh - var(--bottom-bar-h))" : "100dvh" }}>
        {/* The app's main column, the `app` size container the compact tier answers to (§2.10). */}
        <div className="main" style={{ height: "100%" }}>
        <section className="session-detail expanded" style={{ height: "100%" }}>
          <header className="detail-bar session-bar" style={{ justifyContent: "space-between" }}>
            <h1 className="detail-bar-title session-bar-title">{session.title}</h1>
            {requestScenario ? (
              // The session bar's one status control (#2182), counting child requests as one
              // condition (#2206).
              <SessionStatusButton
                summary={sessionStatusSummary(session, {
                  descendantRequests: descendants.filter((item) => item.responseOwner === "human").length,
                })}
                open={statusOpen}
                popover={statusPopover}
                onToggle={statusPopover.toggle}
                onTriggerKeyDown={statusPopover.onTriggerKeyDown}
                actions={{ onOpenAttention: openChildRequests, onOpenChildRequests: openChildRequests }}
              />
            ) : <span />}
          </header>
          <div className="detail-columns">
            <div className="detail-chat">
              {/* As SessionDetail renders them: the head of the chat column, under the session bar. */}
              {(session.orchestratorCampaign?.continuation && (scenario === "continuation" || scenario === "both") ||
                scenario === "gallery" || (session.orchestratorCampaign?.heldChildren?.length ?? 0) > 0) && (
                <div className="campaign-notices">
                  {(scenario === "continuation" || scenario === "both") && session.orchestratorCampaign?.continuation && (
                    <CampaignContinuationNotice
                      continuation={session.orchestratorCampaign.continuation}
                      acknowledgementPending={continuationBusy}
                      actionRefusal={continuationRefusal}
                      onAcknowledge={(commandId) => void client.resolvePendingPrompt(session.id, commandId, "dismiss")}
                      onRetry={(commandId) => void client.resolvePendingPrompt(session.id, commandId, "retry")}
                    />
                  )}
                  {scenario === "gallery" && CONTINUATION_STATES.map((state) => (
                    <CampaignContinuationNotice
                      key={state}
                      continuation={continuationFor(state)}
                      onAcknowledge={() => {}}
                      onRetry={() => {}}
                    />
                  ))}
                  {(scenario === "held" || scenario === "both") && session.orchestratorCampaign && (
                    <CampaignHeldChildren
                      heldChildren={session.orchestratorCampaign.heldChildren ?? []}
                      blocked={session.orchestratorCampaign.children.blocked}
                      childTitle={(id) => HELD_CHILD_TITLES[id]}
                      onOpenChild={(id) => { openedHeldChild = id; }}
                    />
                  )}
                </div>
              )}
              <SessionApprovalRegion
                session={viewedSession}
                runnerOnline={runnerOnline}
                fallbackFocusRef={composerRef}
              />
              <div className="chat-reading">
                <div className="detail-main">
                  <div className="detail-reader">
                    <div className="detail-scroll measured-virtual-scroll" role="region" aria-label="Session Activity"
                      ref={scrollRef} tabIndex={0}
                      data-follow-tail-state={followTailEnabled ? followTail.state : undefined}
                      onScroll={followTailEnabled ? followTail.onScroll : undefined}
                      onWheel={followTailEnabled ? followTail.onWheel : undefined}
                      onPointerMove={followTailEnabled ? followTail.onPointerMove : undefined}
                      onTouchStart={followTailEnabled ? (event) => followTail.onTouchStart(event.nativeEvent) : undefined}
                      onKeyDown={followTailEnabled ? (event) => {
                        if (!followTail.onKeyDown(event)) return;
                        event.preventDefault();
                        event.stopPropagation();
                      } : undefined}>
                      {transcriptMessages.map((text, index) => (
                        <div className={`tl-row ${index % 2 ? "agent" : "user"}`} key={index}>
                          <div className={index % 2 ? "tl-agent-msg" : "tl-bubble"}>
                            {text}
                          </div>
                        </div>
                      ))}
                      {(standaloneTimelineItems.length > 0 || scenario === "artifact-timeline") && (
                        <EventTimeline
                          items={scenario === "artifact-timeline" ? artifactTimelineItems : standaloneTimelineItems}
                          scrollRef={scenario === "artifact-timeline" ? scrollRef : undefined}
                          historyKey={scenario === "artifact-timeline" ? `${session.id}:0` : undefined}
                        />
                      )}
                    </div>
                  </div>
                </div>
                {lead && (
                  <SessionNoticeSlot sessionId={session.id} entries={noticeEntries()} lead={lead} />
                )}
              </div>
              <div ref={toastComposerRef} className="composer"><div className="composer-box"><textarea ref={composerRef} className="composer-input" aria-label="Composer" /></div></div>
            </div>
            <RightPanel
              state={state}
              session={session}
              runnerOnline
              runnerProtocolVersion={999}
              onOpenSourceLocation={() => {}}
              onClearSourceLocation={() => {}}
              git={{
                status: null,
                observation: 0,
                observedAt: null,
                settled: true,
                busy: false,
                error: null,
                errorCode: null,
                refresh: async () => {},
                refreshStatusOnly: async () => {},
                install: () => {},
                mutationRevision: 0,
              }}
              onOpenTerminal={() => {}}
              onInsertSideChatDraft={() => {}}
              items={[]}
              descendantRequests={live ? poll.requests : descendants}
              descendantRequestStatus={live ? poll.status : descendantRequestStatus}
              selectedRequestKey={selectedKey}
              onSelectedRequestKeyChange={setSelectedKey}
              onDescendantsUpdate={live ? poll.refreshAfterResolution : () => {}}
              retainedReview={poll.retainedReview}
              onRetryDescendantRequests={live ? connected ? poll.retry : undefined : () => { retries += 1; }}
              onOpenChildRequest={(request) => { openedChild = request; }}
            />
          </div>
        </section>
        </div>
      </main>
      {scenario === "temporary-branch" && window.innerWidth <= 760 &&
        <Rail view={{ name: "session", id: session.id }} blockedCount={1} onNavigate={() => {}} />}
    </ApiProvider>
  );
}

window.__WOLLIPOG_REQUEST_SURFACES_E2E__ = {
  setKeyboard: (open) => setKeyboard(open),
  openedChild: () => openedChild,
  retries: () => retries,
  setConnected: (value) => setConnected(value),
  evidenceChild: () => ({
    ...descendantRequests()[0]!,
    sessionTitle: "Responsive Evidence Review Across Multiple Screen Sizes and Network Conditions",
    request: evidenceSession().pendingApproval!,
    sessionId: "evidence-session",
    occurrenceId: "evidence-occurrence",
  }),
  submissions: () => submissions,
  artifactRequests: () => [...artifactRequests],
  openedLinks: () => [...openedLinks],
  openedHeldChild: () => openedHeldChild,
  clearHold: (sessionId) => clearHold(sessionId),
  failNextDecision: () => { failNextDecision = true; },
  reveal: (requestId) => focusSessionRequest("dock-session", requestId),
  addRequest: (kind) => addRequest(kind),
};

void prepareArtifacts().then(() => createRoot(document.getElementById("root")!).render(<FeedbackProvider>
  {linkMode ? <StoreProvider connection={linkConnection}><Fixture /></StoreProvider> : <Fixture />}
</FeedbackProvider>));
