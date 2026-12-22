import React, { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type MutableRefObject, type ReactNode, type RefObject } from "react";
import { pendingRequests, type AgentQuestion, type PendingApproval, type SessionView } from "@wollipog/protocol";
import { useDecisionResponse } from "./useDecisionResponse.js";
import { useApi } from "../api-context.js";
import { useOptionalStoreSelector } from "../store.js";
import { sessionCommandRefusal } from "../session-command-permissions.js";
import {
  clearQuestionDrafts,
  claimQuestionResponseOperation,
  dictatedAnswerKey,
  holdDictatedAnswers,
  isAnswerableAgentQuestion,
  questionDraftAnswers,
  questionDraftSelections,
  questionDraftIdentity,
  reconcileQuestionDrafts,
  storedQuestionDrafts,
  storedQuestionStep,
  storeQuestionDrafts,
  storeQuestionStep,
  subscribeDictatedAnswers,
  type QuestionResponseDraft,
} from "../question-response.js";
import { dictationStore } from "../dictation-store.js";
import { useQuestionResponseStyle } from "../question-response-style.js";
import { useInstanceScope } from "../instance-scope.js";
import { clearEvidenceReviewDraft } from "../evidence-review-drafts.js";
import { ChevronDownIcon, ChevronUpIcon, LocateIcon, QuestionIcon } from "./Icons.js";
import { Notice } from "./Notice.js";
import { StructuredQuestionText } from "./StructuredQuestionText.js";
import { BusyButton } from "./ui/BusyButton.js";
import { RequestCardHead, type RequestIntentHandler } from "./requests/RequestCard.js";
import {
  QUESTION_CARD_COPY,
  QuestionStep,
  questionEyebrowParts,
  questionOtherChosen,
  questionStepLabel,
  questionTypesWords,
  type QuestionChoice,
} from "./requests/QuestionStep.js";
import { useIsTouchPhone } from "./useIsMobile.js";
import { holdFieldFocus } from "./requests/hold-field-focus.js";
import { revealDockedRequest } from "./requests/request-reveal.js";
import { useClipEdges } from "./requests/clip-edges.js";

const useIsomorphicLayoutEffect = typeof window === "undefined" ? useEffect : useLayoutEffect;
/** Below this much room for its body, a capped question card scrolls as a whole (#2683): about a row. */
const CRAMPED_BODY_PX = 72;

export function approvalFocusDestination(
  previousRequestId: string | null,
  nextRequestId: string | null,
  focusOwned: boolean,
): "request" | "fallback" | null {
  if (!focusOwned || previousRequestId === nextRequestId) return null;
  return nextRequestId ? "request" : "fallback";
}

/** Why the signed-in person may not answer or decide this session's requests (#1857), from the
 * session's view in the store. Without a store or a view it is `fallback`: a caller that knows the
 * requester's verdict from another view passes it, and otherwise the server still decides. */
export function useSessionResponseRefusal(sessionId: string, fallback: string | null = null): string | null {
  const stored = useOptionalStoreSelector((state) => {
    const session = state.sessions.get(sessionId);
    return session ? sessionCommandRefusal(session, "respond") : undefined;
  });
  return stored === undefined ? fallback : stored;
}

/** Stable focus/live boundary across coalesced approval replacement and final resolution. The
 * session's own requests, questions included, are answered on the request dock above the composer
 * (#2179, #2205); this region owns where focus goes as they come and go, and announces them. */
export function SessionApprovalRegion({
  session,
  runnerOnline,
  fallbackFocusRef,
  alternateFallbackFocusRef,
  onFallbackFocus,
}: {
  session: SessionView;
  runnerOnline: boolean;
  fallbackFocusRef: RefObject<HTMLElement | null>;
  alternateFallbackFocusRef?: RefObject<HTMLElement | null>;
  onFallbackFocus?: () => boolean;
}) {
  const approval = session.pendingApproval;
  useQuestionDraftRetirement(session);
  return (
    <SessionRequestCoordinator
      sessionId={session.id}
      requestId={approval?.requestId ?? null}
      requestIsQuestion={approval?.kind === "question"}
      runnerOnline={runnerOnline}
      fallbackFocusRef={fallbackFocusRef}
      alternateFallbackFocusRef={alternateFallbackFocusRef}
      onFallbackFocus={onFallbackFocus}
    />
  );
}

/** Retire drafts against the session's complete request list, including external resolution. */
export function useQuestionDraftRetirement(session: SessionView): void {
  const instanceScope = useInstanceScope();
  useEffect(() => {
    reconcileQuestionDrafts(session.id, pendingRequests(session.pendingApproval), instanceScope);
  }, [session.id, session.pendingApproval, instanceScope]);
}

/** Clears the saved review of a UI evidence decision once it is no longer pending, wherever it was
 * resolved: on this card, on another device, or replaced by a new occurrence (#1107). */
export function useEvidenceDraftRetirement(sessionId: string, requests: readonly PendingApproval[]): void {
  const instanceScope = useInstanceScope();
  const identities = requests.flatMap((request) => {
    const decision = request.kind === "workflow_decision" ? request.workflowDecision : undefined;
    return decision?.resourceSnapshot.category === "ui_evidence_approval"
      ? [JSON.stringify([sessionId, request.requestId, decision.resourceDigest])]
      : [];
  });
  const signature = identities.join("\n");
  const previousRef = useRef<string[]>(identities);
  useEffect(() => {
    for (const previous of previousRef.current) {
      if (identities.includes(previous)) continue;
      const [previousSession, requestId, resourceDigest] = JSON.parse(previous) as [string, string, string];
      clearEvidenceReviewDraft(instanceScope, previousSession, requestId, resourceDigest);
    }
    previousRef.current = identities;
  // The signature is the set of identities.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [instanceScope, signature]);
}

function requestRegionFor(element: Element | null): HTMLElement | null {
  return element?.closest<HTMLElement>("[data-session-request-id]") ?? null;
}

/** Navigate to an existing request without making a response button the implicit Enter target.
 * False when no mounted surface renders the request, so the caller can route elsewhere. */
export function focusSessionRequest(sessionId: string, requestId: string): boolean {
  if (revealDockedRequest(sessionId, requestId)) return true;
  const region = [...document.querySelectorAll<HTMLElement>("[data-session-request-id]")]
    .find((candidate) => candidate.dataset.sessionRequestId === requestId &&
      candidate.dataset.sessionRequestSession === sessionId);
  if (!region) return false;
  if (!region.hasAttribute("tabindex")) region.tabIndex = -1;
  region.scrollIntoView?.({ block: "nearest" });
  region.focus();
  return true;
}

function enabledRequestControl(
  sessionId: string,
  requestId: string,
  preferredControl: string | null = null,
): HTMLElement | null {
  const regions = document.querySelectorAll<HTMLElement>("[data-session-request-id]");
  const region = [...regions].find((candidate) => candidate.dataset.sessionRequestId === requestId &&
    candidate.dataset.sessionRequestSession === sessionId);
  const controls = [...region?.querySelectorAll<HTMLElement>(
    // A question's choice rows are native inputs that stay reachable while they refuse a choice
    // (`aria-disabled`), so they are no landing place then.
    'button:not(:disabled):not([aria-disabled="true"]), input:not(:disabled):not([aria-disabled="true"])',
  ) ?? []].filter((control) => !control.matches(
    // Reading controls stay reachable by Tab, but replacing a request keeps the established
    // heading/composer destination instead of making expansion the next Enter target.
    ".question-reading-toggle, .question-text-toggle, .decision-reading-toggle",
  ));
  // Composer Response owns entry outside this request region. On replacement, do not turn the
  // card's destructive Dismiss action, or Answer, into the implicit focus target for the user's next
  // Enter: focus falls back to the composer.
  const eligible = region?.querySelector(".question-style-composer")
    ? controls.filter((control) => !["dismiss", "answer"].includes(control.dataset.sessionRequestControl ?? ""))
    : controls;
  // A Request Card names its heading as the landing place: a new request is read before it is
  // answered, and its first button is not the one to press by default.
  return eligible.find((control) => control.dataset.sessionRequestControl === preferredControl) ??
    region?.querySelector<HTMLElement>("[data-session-request-focus]") ?? eligible[0] ?? null;
}

/** Persistent focus and live-announcement owner for the session's requests. */
function SessionRequestCoordinator({
  sessionId,
  requestId,
  requestIsQuestion,
  runnerOnline,
  fallbackFocusRef,
  alternateFallbackFocusRef,
  onFallbackFocus,
}: {
  sessionId: string;
  requestId: string | null;
  requestIsQuestion: boolean;
  runnerOnline: boolean;
  fallbackFocusRef: RefObject<HTMLElement | null>;
  alternateFallbackFocusRef?: RefObject<HTMLElement | null>;
  onFallbackFocus?: () => boolean;
}) {
  const previousRequestRef = useRef<string | null>(null);
  const announcedRequestRef = useRef<string | null>(null);
  const previousRunnerOnlineRef = useRef(runnerOnline);
  const [announcement, setAnnouncement] = useState("");
  const requestWasUnchangedBeforeRender = previousRequestRef.current === requestId;
  const focusedElementBeforeRender = typeof document !== "undefined" && document.activeElement instanceof HTMLElement
    ? document.activeElement : null;
  const focusedRequestBeforeRender = requestRegionFor(focusedElementBeforeRender)?.dataset.sessionRequestId ?? null;
  const focusedRequestSessionBeforeRender = requestRegionFor(focusedElementBeforeRender)?.dataset.sessionRequestSession ?? null;
  const focusedControlBeforeRender = focusedElementBeforeRender?.dataset.sessionRequestControl ?? null;
  const ownedFocusBeforeRender = previousRequestRef.current !== null &&
    focusedRequestBeforeRender === previousRequestRef.current && focusedRequestSessionBeforeRender === sessionId;
  const focusFallback = () => {
    if (onFallbackFocus?.()) return;
    const primary = fallbackFocusRef.current;
    const target = primary && !primary.matches(":disabled") ? primary : alternateFallbackFocusRef?.current;
    target?.focus();
  };

  useIsomorphicLayoutEffect(() => {
    const requestChanged = previousRequestRef.current !== requestId;
    const focusDestination = approvalFocusDestination(previousRequestRef.current, requestId, ownedFocusBeforeRender);
    previousRequestRef.current = requestId;
    const activeRegion = requestRegionFor(document.activeElement);
    const representationMoved = !requestChanged && ownedFocusBeforeRender &&
      (activeRegion?.dataset.sessionRequestId !== requestId || activeRegion?.dataset.sessionRequestSession !== sessionId);
    if (focusDestination === "request" || representationMoved) {
      const target = requestId ? enabledRequestControl(
        sessionId,
        requestId,
        representationMoved ? focusedControlBeforeRender : null,
      ) : null;
      if (target) target.focus();
      else focusFallback();
      return;
    }
    if (focusDestination === "fallback") focusFallback();
  }, [alternateFallbackFocusRef, fallbackFocusRef, onFallbackFocus, ownedFocusBeforeRender, requestId,
    requestIsQuestion, sessionId]);

  useEffect(() => {
    if (announcedRequestRef.current === requestId) return;
    const hadRequest = announcedRequestRef.current !== null;
    announcedRequestRef.current = requestId;
    setAnnouncement(requestId ? (hadRequest ? "Agent request updated" : "Agent response required") : "Agent request resolved");
  }, [requestId]);

  useIsomorphicLayoutEffect(() => {
    const wentOffline = previousRunnerOnlineRef.current && !runnerOnline;
    previousRunnerOnlineRef.current = runnerOnline;
    if (!wentOffline || !requestWasUnchangedBeforeRender || !ownedFocusBeforeRender ||
      requestId === null || !focusedElementBeforeRender) return;
    if (!focusedElementBeforeRender.matches(":disabled")
      && focusedElementBeforeRender.getAttribute("aria-disabled") !== "true") return;
    focusFallback();
  }, [alternateFallbackFocusRef, fallbackFocusRef, focusedElementBeforeRender, onFallbackFocus,
    ownedFocusBeforeRender, requestId, requestWasUnchangedBeforeRender, runnerOnline]);

  return <span className="sr-only" role="status" aria-live="polite">{announcement}</span>;
}

/** Show Where Asked on the docked question card (#2205): back to the question's marker in the
 * transcript, which the transcript may first have to load back to. */
export interface QuestionWhereAsked {
  onShow: () => void;
  /** Why the marker can't be shown: the button is disabled and this is its visible foot-note. */
  unavailableReason: string | null;
  /** The transcript is loading back to the marker. */
  loading: boolean;
}

/** Where the question card puts focus after it renders: its heading, a question's answer (the field
 * to fix, else the chosen or first row), one named control, or the Something Else field. */
type CardFocus =
  | { kind: "title" }
  | { kind: "answer"; questionId: string }
  | { kind: "control"; name: string }
  | { kind: "field" };

/**
 * An agent's questions on the Request Card (docs/design-system.md §13.2; #2196), one question per
 * step over one request-keyed draft that also keeps the step, so a remounted card returns to the
 * same question with the same answers.
 *
 * Top to bottom: the head line (kind, owner, time), the question's header with "Choose one" or
 * "Choose any", the question as the card's heading, the step's body, a failed submission's notice,
 * the reasons nobody can answer now, and a footer whose order is fixed (§3.2): Dismiss at the far
 * left, the step count, Back, then Next or Submit Answers as the one primary, last.
 *
 * Keys, while focus is in the card: 1–9 pick the current question's rows, Enter moves on (Next,
 * then Submit Answers), Ctrl/Cmd+Enter submits from any step and D dismisses.
 *
 * In Composer Response, where the composer can answer the question (`onAnswer`), the card is
 * compact (#2212): the head line, the question as the title, "Your message draft is kept while you
 * answer." and a footer of Dismiss and Answer, which opens Answer Mode (R, too). The question is then
 * shown in the composer alone. A person who may not answer reads why instead, and Answer is off.
 * Without a composer to answer in (a worker's or a child's question in a panel) the card is the form.
 * The form on a touch phone with a composer to answer in types Something Else there (#4714):
 * choosing it opens Answer Mode, and the step shows the answer so far as a button that opens it again.
 *
 * On the request dock (#2205) the head line ends with Show Where Asked, and while the software
 * keyboard is open the card keeps only the question and its answer: no head line, a one-line title,
 * and Back and Next or Submit Answers in the footer. A field that takes focus is scrolled into view
 * within the card's body, never the page, as is any other control in the card reached from the
 * keyboard, clear of a sticky head line and footer (#2801).
 *
 * A question longer than the card's few clamped lines ends on a whole line and offers Show Full
 * Question (#2683), and the head line also offers Expand Question. Expanded, the question is shown
 * whole, that header control becomes Collapse Question,
 * and the card scrolls between its head and its footer. On a session's request dock that is a
 * reading mode (#2786): the card takes the whole reading column over the transcript, which keeps its
 * place underneath, and the keyboard's compact layout gives way to it.
 */
export function SessionQuestionBanner({
  sessionId,
  requestId,
  occurrenceId,
  requestedAt,
  recoveryId: recoveryEpoch,
  questions,
  isAsync,
  recoveryReason,
  recoveryAction,
  runnerOnline,
  responseRefusal: responseRefusalOverride,
  onSessionUpdate,
  showKeyHints = true,
  owner,
  createdAt,
  headingRef,
  headTrailing,
  keyboardOpen = false,
  whereAsked,
  intentRef,
  topRequest = true,
  presentation,
  onAnswer,
  onReadingChange,
  readingExpanded,
}: {
  sessionId: string;
  requestId: string;
  occurrenceId?: string;
  requestedAt?: number;
  recoveryId?: string;
  questions: AgentQuestion[];
  isAsync?: boolean;
  recoveryReason?: "provider_restart";
  recoveryAction?: "resume_answer";
  runnerOnline: boolean;
  /** Why the signed-in person may not answer (#1857); read from the session's view by default. */
  responseRefusal?: string | null;
  onSessionUpdate?: (session: SessionView) => void;
  showKeyHints?: boolean;
  /** Plain text for the head line: who asks. */
  owner?: string;
  /** When the question was asked, when known. */
  createdAt?: number;
  /** Receives the card's heading, which the request dock focuses when it brings the question up. */
  headingRef?: RefObject<HTMLElement | null>;
  /** Controls at the end of the head line: the notice slot's "+N More" while the dock holds it. */
  headTrailing?: ReactNode;
  /** The software keyboard is open (§13.2). */
  keyboardOpen?: boolean;
  whereAsked?: QuestionWhereAsked;
  /** Receives the session's A and D while the dock shows this card (#2179): D dismisses it. */
  intentRef?: MutableRefObject<RequestIntentHandler | null>;
  /** The session's top request, whose A keeps its meaning on the session's other surfaces. */
  topRequest?: boolean;
  /** As the Request Card's: the Requests panel's detail draws it flush with a sticky footer (#2206). */
  presentation?: "dock" | "panel";
  /** Opens Answer Mode for this question, where the composer can answer it (#2212). In Composer
   * Response the card is then compact; without it the card is always the form. In the form, a touch
   * phone opens it to type Something Else (#4714). */
  onAnswer?: () => void;
  /** Whether the person has expanded the question (#2786): the dock then keeps this card up. */
  onReadingChange?: (reading: boolean) => void;
  /** Controlled reading mode on the full session dock, shared with its single-line strip. */
  readingExpanded?: boolean;
}) {
  const reportDecision = useDecisionResponse();
  const api = useApi();
  const storedRefusal = useSessionResponseRefusal(sessionId);
  const responseRefusal = responseRefusalOverride === undefined ? storedRefusal : responseRefusalOverride;
  // A refused person reads the question like one whose runner is offline: every response control
  // is unavailable and the foot-note says why.
  const responsesAvailable = runnerOnline && responseRefusal === null;
  const responseStyle = useQuestionResponseStyle();
  const touchPhone = useIsTouchPhone();
  const instanceScope = useInstanceScope();
  const operationKey = isAsync && occurrenceId ? `${requestId}:${occurrenceId}` : requestId;
  const answerKey = useMemo(() => questionDraftIdentity(requestId, questions, occurrenceId, requestedAt, instanceScope),
    [requestId, questions, occurrenceId, requestedAt, instanceScope]);
  const [busy, setBusy] = useState<"submit" | "dismiss" | null>(null);
  const [drafts, setDrafts] = useState<{
    requestId: string;
    values: Record<string, QuestionResponseDraft>;
    step: number;
  }>(() => ({
    requestId: answerKey,
    values: storedQuestionDrafts(sessionId, answerKey),
    step: storedQuestionStep(sessionId, answerKey),
  }));
  // The questions whose errors show: each one the person tried to move past unanswered (§8.5).
  const [attempted, setAttempted] = useState<ReadonlySet<string>>(() => new Set());
  const [failure, setFailure] = useState<{ action: "submit" | "dismiss"; detail: string } | null>(null);
  // Once a submission failed, the primary reads Try Again until the answers are sent, including
  // while the retry is pending and the failure notice is gone (BusyButton keeps its label).
  const [retrying, setRetrying] = useState(false);
  const [focusRequest, setFocusRequest] = useState<{ target: CardFocus; serial: number } | null>(null);
  const operationPendingRef = useRef<object | null>(null);
  const liveRequestRef = useRef<object | null>(null);
  useLayoutEffect(() => {
    // Retire callbacks at commit, including when the same request is later remounted.
    liveRequestRef.current = {};
    operationPendingRef.current = null;
    return () => { liveRequestRef.current = null; };
  }, [answerKey, sessionId, recoveryEpoch]);
  const titleRef = useRef<HTMLDivElement>(null);
  const setTitle = useCallback((node: HTMLDivElement | null) => {
    titleRef.current = node;
    if (headingRef) headingRef.current = node;
  }, [headingRef]);
  const stepRef = useRef<HTMLDivElement>(null);
  // The question whose whole text is shown (#2683); each question starts clamped.
  const [expandedQuestion, setExpandedQuestion] = useState<string | null>(null);
  const [titleTruncates, setTitleTruncates] = useState(false);
  const titleToggleRef = useRef<HTMLButtonElement>(null);
  const headerToggleRef = useRef<HTMLButtonElement>(null);
  const expandedFromHeader = useRef(false);
  const headerCollapsePending = useRef(false);
  // Set while the control that changed the question's state is the one about to be replaced.
  const toggleFocusPending = useRef(false);
  const onReadingChangeRef = useRef(onReadingChange);
  onReadingChangeRef.current = onReadingChange;
  const cardRef = useRef<HTMLElement>(null);
  const [cardCramped, setCardCramped] = useState(false);
  const previousDraftRequestRef = useRef({ sessionId, requestId: answerKey });
  // React's opaque useId contains colons. They are valid in HTML ids but break the selector-based
  // HTMLInputElement.list lookup used by some DOM implementations, so keep this idref family plain.
  const labelPrefix = useId().replace(/:/g, "");
  const availabilityId = `${labelPrefix}-availability`;
  const unsupportedId = `${labelPrefix}-unsupported`;
  const recoveryId = `${labelPrefix}-recovery`;
  const titleId = `${labelPrefix}-title`;
  const whereAskedId = `${labelPrefix}-where-asked`;
  const recoveryRequired = recoveryReason === "provider_restart";
  const recoveryCanResume = recoveryRequired && recoveryAction === "resume_answer";
  const recoveryRequiresDismiss = recoveryRequired && !recoveryCanResume;

  useEffect(() => {
    const previous = previousDraftRequestRef.current;
    if (previous.sessionId !== sessionId || previous.requestId !== answerKey) {
      clearQuestionDrafts(previous.sessionId, previous.requestId);
      previousDraftRequestRef.current = { sessionId, requestId: answerKey };
      setDrafts({ requestId: answerKey, values: storedQuestionDrafts(sessionId, answerKey),
        step: storedQuestionStep(sessionId, answerKey) });
    } else {
      setDrafts({
        requestId: answerKey,
        values: storedQuestionDrafts(sessionId, answerKey),
        step: storedQuestionStep(sessionId, answerKey),
      });
    }
    setAttempted(new Set());
    setBusy(null);
    setFailure(null);
    setRetrying(false);
  }, [answerKey, sessionId]);

  useEffect(() => {
    setBusy(null);
    setFailure(null);
    setRetrying(false);
  }, [recoveryEpoch]);

  useEffect(() => {
    setDrafts({
      requestId: answerKey,
      values: storedQuestionDrafts(sessionId, answerKey),
      step: storedQuestionStep(sessionId, answerKey),
    });
    setAttempted(new Set());
  }, [answerKey, responseStyle, sessionId]);

  // Words dictated in Answer Mode can join the answer after this card has taken the question back.
  useEffect(() => subscribeDictatedAnswers((session, key) => {
    if (session !== sessionId || key !== answerKey) return;
    setDrafts((current) => current.requestId === answerKey
      ? { ...current, values: { ...current.values, ...storedQuestionDrafts(sessionId, answerKey) } } : current);
  }), [answerKey, sessionId]);
  // They wait while the answers are sent. A failed send lets them in; a successful one takes the
  // question away, and they are offered in a notice.
  const releaseDictationRef = useRef<(() => void) | null>(null);
  const holdDictation = () => {
    releaseDictationRef.current?.();
    releaseDictationRef.current = holdDictatedAnswers(sessionId, answerKey);
  };
  const resumeDictation = () => {
    releaseDictationRef.current?.();
    for (const { id } of questions) dictationStore.targetReady(dictatedAnswerKey(sessionId, answerKey, id));
  };
  useEffect(() => () => { releaseDictationRef.current?.(); }, [answerKey, recoveryEpoch, sessionId]);

  const ownDrafts = drafts.requestId === answerKey;
  const draftValues = ownDrafts ? drafts.values : {};
  const draftValue = (questionId: string) => Object.hasOwn(draftValues, questionId) ? draftValues[questionId] : undefined;
  const resolved = questionDraftAnswers(questions, draftValues);
  const errorFor = (question: AgentQuestion) => {
    const error = Object.hasOwn(resolved.errors, question.id) ? resolved.errors[question.id] : undefined;
    if (error === undefined || question.options.length === 0) return error;
    // Nothing chosen yet: the error names the choice, not a response to type.
    const draft = draftValue(question.id);
    return questionOtherChosen(question, draft) || questionDraftSelections(question, draft).length > 0 ? error
      : question.multiSelect ? QUESTION_CARD_COPY.chooseOptions : QUESTION_CARD_COPY.chooseOption;
  };
  const unsupportedQuestionFormat = questions.some((question) => !isAnswerableAgentQuestion(question));
  // Composer Response answers in the composer, so the card is compact there; where no composer can
  // answer this question, the card is the form whatever the style.
  const compact = responseStyle === "composer" && onAnswer !== undefined;
  const interactive = !compact;
  // On a touch phone the form's answers in words (Something Else, #4714, and a question with no
  // options) are typed in the composer, which has the room, the keyboard's place and the mic that a
  // card's field lacks.
  // A secret answered here lives in this card's memory alone (never storage), and opening Answer
  // Mode takes the card off the dock, so a request with a secret keeps every answer on the card.
  const typeInComposer = interactive && touchPhone && onAnswer !== undefined &&
    !questions.some((candidate) => candidate.secret);
  // A question with no options hands the whole request to Answer Mode, whose line has no date picker
  // or email keyboard, so it does so only when every answer in the request is words. A request with
  // a formatted answer keeps it on the card, with its own input type, as it always has.
  const typeWordsInComposer = typeInComposer && questions.every(questionTypesWords);
  const cardStyle: typeof responseStyle = compact ? "composer" : "interactive";
  const controlsDisabled = busy !== null || !responsesAvailable || unsupportedQuestionFormat || recoveryRequiresDismiss;
  // The form can be answered here: Next checks the step and the last step submits.
  const answerable = interactive && questions.length > 0 && responsesAvailable && !unsupportedQuestionFormat &&
    !recoveryRequiresDismiss;
  const stepCount = questions.length;
  const step = Math.min(Math.max(ownDrafts ? drafts.step : 0, 0), Math.max(stepCount - 1, 0));
  const question = questions[step];
  const lastStep = step >= stepCount - 1;
  // Keep the local per-step disclosure ready for a mobile-to-desktop resize. Mobile's
  // dock owns reading mode; desktop resumes the existing per-question disclosure.
  if (readingExpanded !== undefined) {
    const nextExpanded = readingExpanded ? question?.id ?? null : null;
    if (expandedQuestion !== nextExpanded) setExpandedQuestion(nextExpanded);
  }
  const titleExpanded = readingExpanded ?? (question !== undefined && expandedQuestion === question.id);

  // Whether the clamp hides any of the question is measured, never guessed from its length: against
  // the clamp every time, expanded or not, and again whenever the title or the card is resized. The
  // clamp is put on for the measurement and taken off inside the same layout pass, so nothing paints
  // between. Where no clamp applies (the Requests panel, styles.css) nothing is hidden and no toggle
  // shows.
  //
  // In a capped card (the dock, the Agents panel) the title keeps whole lines and the body scrolls in
  // what is left. Where that would leave the body less than about a row (a phone with "+N More", a
  // long question on a short window), the card scrolls as a whole under its footer instead, as it
  // does expanded. The room is read the same way in either layout: the card's height less everything
  // in it but the body. An uncapped card (the Requests panel) always has room.
  // The compact Composer Response card (#2212) has no body: its title is still measured, and it is
  // never cramped.
  const hasBody = !compact || recoveryRequired;
  useIsomorphicLayoutEffect(() => {
    const title = titleRef.current;
    const card = cardRef.current;
    const body = stepRef.current;
    if (!title || !card) return;
    const measure = () => {
      let hidden: boolean;
      if (titleExpanded) {
        // Temporarily re-clamping an expanded question shrinks the card during layout, which would
        // clamp the browser's scroll offset back toward 0 (#5082). Save and restore every scrolled
        // container around the measurement so nothing jumps.
        const savedScrolls: Array<[HTMLElement, number]> = [];
        for (let current: HTMLElement | null = card; current; current = current.parentElement) {
          if (current.scrollTop > 0) savedScrolls.push([current, current.scrollTop]);
        }
        title.classList.add("is-clamped");
        hidden = title.scrollHeight > title.clientHeight + 1;
        title.classList.remove("is-clamped");
        for (const [scroller, top] of savedScrolls) {
          if (scroller.scrollTop !== top) scroller.scrollTop = top;
        }
      } else {
        title.classList.add("is-clamped");
        hidden = title.scrollHeight > title.clientHeight + 1;
      }
      // A toggle that is about to disappear hands its focus to the question it controlled (§16.1).
      const toggle = titleToggleRef.current;
      const headerToggle = headerToggleRef.current;
      if (!hidden && ((toggle && toggle === toggle.ownerDocument.activeElement) ||
          (!titleExpanded && !onReadingChangeRef.current && headerToggle === title.ownerDocument.activeElement))) {
        title.focus({ preventScroll: true });
      }
      setTitleTruncates(hidden);
      if (!body) {
        setCardCramped(false);
        return;
      }
      const room = card.clientHeight - (card.scrollHeight - body.offsetHeight);
      setCardCramped(room < Math.min(body.scrollHeight, CRAMPED_BODY_PX));
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    // The body is observed too: a notice or a reason that appears above the footer squeezes it without
    // resizing the title or a capped card. Switching layouts resizes the body once, and the room it
    // then reads is the same less the scrolling footer's padding, so the choice holds. While the
    // question is expanded the card already scrolls as a whole, so a body-only resize (expanding a
    // selected option's description or mounting Something Else) cannot change truncation or scroll
    // mode and skips temporary re-clamping altogether (#5082).
    const observer = new ResizeObserver((entries) => {
      if (titleExpanded && Array.isArray(entries) && entries.length > 0 &&
          entries.every((entry) => entry.target === body)) {
        return;
      }
      measure();
    });
    observer.observe(title);
    observer.observe(card);
    if (body) observer.observe(body);
    return () => observer.disconnect();
  }, [question?.question, titleExpanded, step, hasBody]);
  // Expanded is the person's choice, kept until they collapse it: a layout in which the question no
  // longer needs its clamp keeps it expanded, and Collapse Question stays.
  const cardScrolls = titleExpanded || cardCramped;
  // The header toggle keeps focus in place; the inline link returns focus to that same link after
  // collapsing from the header. If the inline link no longer exists, the header remains available.
  useIsomorphicLayoutEffect(() => {
    // Pointer activation can leave focus on a field or elsewhere. Reveal the header on an explicit
    // header collapse independently of focus, without scrolling unrelated request/step changes.
    if (headerCollapsePending.current) {
      headerCollapsePending.current = false;
      const card = cardRef.current;
      if (card) {
        card.scrollTop = 0;
        const dock = card.closest<HTMLElement>(".request-dock");
        if (dock) dock.scrollTop = 0;
      }
    }
    if (!toggleFocusPending.current) return;
    toggleFocusPending.current = false;
    (titleExpanded || expandedFromHeader.current ? headerToggleRef.current ?? titleRef.current
      : titleToggleRef.current ?? headerToggleRef.current ?? titleRef.current)?.focus({ preventScroll: true });
  }, [titleExpanded]);
  const reading = titleExpanded;
  const reportedReading = useRef(false);
  useEffect(() => {
    if (reportedReading.current === reading) return;
    reportedReading.current = reading;
    onReadingChangeRef.current?.(reading);
  }, [reading]);
  useEffect(() => () => {
    if (!reportedReading.current) return;
    reportedReading.current = false;
    onReadingChangeRef.current?.(false);
  }, []);
  const toggleQuestion = (event: React.MouseEvent<HTMLButtonElement>) => {
    if (!question && !titleExpanded) return;
    headerCollapsePending.current = titleExpanded && event.currentTarget === headerToggleRef.current;
    if (!titleExpanded) expandedFromHeader.current = event.currentTarget === headerToggleRef.current;
    toggleFocusPending.current = event.currentTarget === event.currentTarget.ownerDocument.activeElement;
    if (readingExpanded !== undefined) onReadingChange?.(!titleExpanded);
    else setExpandedQuestion(titleExpanded ? null : question?.id ?? null);
  };
  // The whole question is read from its first line: a card scrolled down to reach Show Full Question
  // brings the question's start back into view, within the card alone, below the head line that now
  // stays at its top edge (#2786).
  useIsomorphicLayoutEffect(() => {
    const title = titleRef.current;
    const card = cardRef.current;
    if (!titleExpanded || !title || !card) return;
    const style = (element: Element) => card.ownerDocument.defaultView?.getComputedStyle(element);
    const head = card.querySelector<HTMLElement>(":scope > .request-card-head");
    const padding = parseFloat(style(card)?.paddingTop ?? "") || 0;
    const edge = head && style(head)?.position === "sticky"
      ? head.getBoundingClientRect().bottom
      : card.getBoundingClientRect().top + padding;
    const above = edge - title.getBoundingClientRect().top;
    if (above > 0) card.scrollTop -= above;
  }, [titleExpanded]);

  // While the card itself scrolls (expanded, cramped, or a short column's container rule), the edges
  // it can still scroll past show a line (#2698); while only its body scrolls, the body's edges do,
  // as every Request Card's body does (#2715).
  useClipEdges(cardRef);
  useClipEdges(stepRef);

  /** Keep the non-secret drafts where Answer Mode and a remounted card read them. */
  const storeDrafts = (values: Record<string, QuestionResponseDraft>) => {
    const cacheable: Record<string, QuestionResponseDraft> = {};
    for (const candidate of questions) {
      if (candidate.secret || !Object.hasOwn(values, candidate.id)) continue;
      Object.defineProperty(cacheable, candidate.id, {
        value: values[candidate.id],
        configurable: true,
        enumerable: true,
        writable: true,
      });
    }
    storeQuestionDrafts(sessionId, answerKey, cacheable);
  };

  const updateDraft = (target: AgentQuestion, value: QuestionResponseDraft) => {
    setDrafts((current) => {
      const own = current.requestId === answerKey;
      const values = { ...(own ? current.values : {}), [target.id]: value };
      storeDrafts(values);
      return { requestId: answerKey, values, step: own ? current.step : 0 };
    });
  };

  /** Type the step's answer in words in the composer: Something Else (#4714), or a question with no
   * options. Answer Mode reads the draft and the step from storage, and opening it takes this card
   * off the dock in the same commit, before a queued state update here would run, so both are stored
   * now. A question with no options keeps what was typed for it; Something Else starts empty unless
   * it was already chosen. */
  const typeOtherInComposer = (target: AgentQuestion) => {
    if (!onAnswer || controlsDisabled) return;
    const draft = draftValue(target.id);
    const kept = draft && (target.options.length === 0 || questionOtherChosen(target, draft));
    const values = { ...draftValues, [target.id]: kept ? draft : { kind: "other", value: "" } as const };
    storeDrafts(values);
    storeQuestionStep(sessionId, answerKey, step);
    setDrafts({ requestId: answerKey, values, step });
    onAnswer();
  };

  const choose = (target: AgentQuestion, choice: QuestionChoice) => {
    if (controlsDisabled) return;
    const draft = draftValue(target.id);
    const otherChosen = questionOtherChosen(target, draft);
    if (choice === "other") {
      if (otherChosen && target.multiSelect) updateDraft(target, { kind: "choice", labels: [] });
      else if (typeInComposer && questionTypesWords(target)) typeOtherInComposer(target);
      else if (!otherChosen) updateDraft(target, { kind: "other", value: "" });
      return;
    }
    const label = target.options[choice]?.label;
    if (label === undefined) return;
    const selected = questionDraftSelections(target, draft);
    const labels = target.multiSelect
      ? selected.includes(label) ? selected.filter((candidate) => candidate !== label) : [...selected, label]
      : [label];
    updateDraft(target, { kind: "choice", labels });
  };

  // Focus moves in the commit that renders its target, before the next key is read: a step change
  // unmounts the focused row, and a key typed in between would otherwise land on the page.
  const requestFocus = (target: CardFocus) => setFocusRequest((current) => ({ target, serial: (current?.serial ?? 0) + 1 }));
  useIsomorphicLayoutEffect(() => {
    const target = focusRequest?.target;
    if (!target) return;
    const body = stepRef.current;
    // On a touch phone, Something Else's field is the button that types it in the composer (#4714).
    const field = body?.querySelector<HTMLElement>(":is(.question-input, .question-handoff):not(:disabled)");
    if (target.kind === "title") {
      // A new step is read from its start, wherever the last one's field had scrolled the body.
      if (body) body.scrollTop = 0;
      titleRef.current?.focus();
    } else if (target.kind === "field") {
      field?.focus();
    } else if (target.kind === "control") {
      [...body?.querySelectorAll<HTMLElement>("[data-session-request-control]") ?? []]
        .find((candidate) => candidate.dataset.sessionRequestControl === target.name)?.focus();
    } else {
      const question = questions.find((candidate) => candidate.id === target.questionId);
      const choice = body?.querySelector<HTMLElement>("input[type=radio]:checked, input[type=checkbox]:checked") ??
        body?.querySelector<HTMLElement>("input[type=radio], input[type=checkbox]");
      // The text is the answer to fix when there is no choice to make or Something Else is chosen.
      const textFirst = !question || question.options.length === 0 || questionOtherChosen(question, draftValue(question.id));
      (textFirst ? field ?? choice : choice ?? field)?.focus();
    }
  // Only a new request moves focus; the draft it reads is the one this commit rendered.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusRequest]);
  const goToStep = (next: number, focus: "title" | "answer" = "title") => {
    const clamped = Math.min(Math.max(next, 0), Math.max(stepCount - 1, 0));
    storeQuestionStep(sessionId, answerKey, clamped);
    setDrafts((current) => current.requestId === answerKey ? { ...current, step: clamped } : current);
    const target = questions[clamped];
    requestFocus(focus === "title" || !target ? { kind: "title" } : { kind: "answer", questionId: target.id });
  };
  /** Reveal the errors of `invalid` and move to the first of them (§8.5). */
  const showErrors = (invalid: readonly AgentQuestion[]) => {
    setAttempted((current) => new Set([...current, ...invalid.map((candidate) => candidate.id)]));
    const first = invalid[0];
    const firstStep = first ? questions.indexOf(first) : -1;
    if (firstStep >= 0 && firstStep !== step) goToStep(firstStep, "answer");
    else if (first) requestFocus({ kind: "answer", questionId: first.id });
  };

  const submit = async () => {
    if (operationPendingRef.current || busy !== null || !answerable) return;
    const invalid = questions.filter((candidate) => errorFor(candidate) !== undefined);
    if (invalid.length > 0) {
      showErrors(invalid);
      return;
    }
    const releaseOperation = claimQuestionResponseOperation(sessionId, operationKey);
    if (!releaseOperation) {
      setFailure({ action: "submit", detail: QUESTION_CARD_COPY.alreadySending });
      return;
    }
    const submittedRequest = liveRequestRef.current;
    const operation = {};
    operationPendingRef.current = operation;
    setBusy("submit");
    holdDictation();
    setFailure(null);
    try {
      const updated = await api.answerQuestion(sessionId, {
        requestId, ...(occurrenceId ? { occurrenceId } : {}), answers: resolved.answers, action: "submit",
      }).then(reportDecision);
      if (liveRequestRef.current !== submittedRequest) return;
      clearQuestionDrafts(sessionId, answerKey);
      onSessionUpdate?.(updated);
    } catch (cause) {
      if (liveRequestRef.current === submittedRequest) {
        setFailure({ action: "submit", detail: (cause as Error).message });
        setRetrying(true);
        resumeDictation();
      }
    } finally {
      releaseOperation();
      if (operationPendingRef.current === operation) operationPendingRef.current = null;
      if (liveRequestRef.current === submittedRequest) setBusy(null);
    }
  };

  const dismiss = async () => {
    if (operationPendingRef.current || busy !== null || !responsesAvailable) return;
    const releaseOperation = claimQuestionResponseOperation(sessionId, operationKey);
    if (!releaseOperation) {
      setFailure({ action: "dismiss", detail: QUESTION_CARD_COPY.alreadySending });
      return;
    }
    const submittedRequest = liveRequestRef.current;
    const operation = {};
    operationPendingRef.current = operation;
    setBusy("dismiss");
    holdDictation();
    setFailure(null);
    try {
      const updated = await api.answerQuestion(sessionId, {
        requestId, ...(occurrenceId ? { occurrenceId } : {}), answers: {}, action: "dismiss",
      }).then(reportDecision);
      if (liveRequestRef.current !== submittedRequest) return;
      clearQuestionDrafts(sessionId, answerKey);
      onSessionUpdate?.(updated);
    } catch (cause) {
      if (liveRequestRef.current === submittedRequest) {
        setFailure({ action: "dismiss", detail: (cause as Error).message });
        resumeDictation();
      }
    } finally {
      releaseOperation();
      if (operationPendingRef.current === operation) operationPendingRef.current = null;
      if (liveRequestRef.current === submittedRequest) setBusy(null);
    }
  };

  // The session's A and D act on the card the dock shows, never on a request behind it: D dismisses
  // the question, as the card's own D does. A answers nothing without the card, so on the top request
  // it keeps its meaning elsewhere (the Sessions list opens the question in its session); on another
  // it brings this card's question up.
  const dismissRef = useRef(dismiss);
  dismissRef.current = dismiss;
  const topRequestRef = useRef(topRequest);
  topRequestRef.current = topRequest;
  useEffect(() => {
    if (!intentRef) return;
    const handler: RequestIntentHandler = (intent) => {
      if (intent === "deny") {
        void dismissRef.current();
        return true;
      }
      if (topRequestRef.current) return false;
      requestFocus({ kind: "title" });
      return true;
    };
    intentRef.current = handler;
    return () => {
      if (intentRef.current === handler) intentRef.current = null;
    };
  }, [intentRef]);

  /** Next: an answerable step must be answered before the card moves on; reading moves freely. */
  const next = () => {
    if (lastStep || busy !== null) return;
    if (answerable && question && errorFor(question) !== undefined) {
      showErrors([question]);
      return;
    }
    goToStep(step + 1);
  };
  const back = () => {
    if (step > 0 && busy === null) goToStep(step - 1);
  };
  const advance = () => {
    if (lastStep) void submit();
    else next();
  };
  const pick = (index: number) => {
    if (!question || controlsDisabled || question.options.length === 0) return;
    if (index < question.options.length) {
      choose(question, index);
      requestFocus({ kind: "control", name: `question:${question.id}:option:${index}` });
    } else if (index === question.options.length) {
      choose(question, "other");
      requestFocus({ kind: "field" });
    }
  };

  // A field is scrolled into view within the card's own scrollers alone, the nearest edge first: its
  // body, and in a column too short for the body to scroll, the dock and its slot. Scrolling every
  // ancestor would move the transcript or the page under a software keyboard.
  const revealField = (focused: Element | null) => {
    const card = cardRef.current;
    if (!card || !(focused instanceof HTMLElement) || !card.contains(focused)) return;
    const body = stepRef.current;
    const inBody = body?.contains(focused) === true;
    let field = focused;
    if (inBody) {
      // A text field, or a choice row reached from the keyboard. A tapped row is left where it is: a
      // scroll between the press and the click would move it out from under the finger.
      const choice = focused.matches("input[type=radio], input[type=checkbox]");
      if (!choice && !focused.matches("input, textarea")) return;
      if (choice && !focused.matches(":focus-visible")) return;
      if (choice) field = focused.closest<HTMLElement>(".choice-row") ?? focused;
    } else {
      // Any other control in the card reached from the keyboard (Show Full Question, a failure's Show
      // Details), which the browser scrolls only to the nearest edge, under a sticky footer (#2801).
      // Only a sticky head holds its place: the collapsed head scrolls under the top padding band
      // (#2885). A landing place focused on purpose (the question, tabIndex -1) keeps its own scroll.
      const edges = card.querySelectorAll(":scope > :is(.request-card-head, .request-card-foot)");
      if ([...edges].some((edge) => edge.contains(focused) &&
          (edge.classList.contains("request-card-foot") || getComputedStyle(edge).position === "sticky")) || focused.tabIndex < 0 ||
          !focused.matches(":focus-visible")) return;
    }
    // The outside focus ring needs the same clearance as the control's rectangle. Choice rows
    // retain their own geometry because the input, rather than its enclosing row, owns focus.
    const style = getComputedStyle(field);
    const outline = field.matches(":focus-visible")
      ? Math.max(0, (parseFloat(style.outlineWidth) || 0) + (parseFloat(style.outlineOffset) || 0)) : 0;
    const dock = card.closest<HTMLElement>(".request-dock");
    const scrollers = [inBody ? body : null, card, dock, dock?.parentElement?.closest<HTMLElement>(".session-notice-slot")];
    for (const scroller of scrollers) {
      if (!scroller) continue;
      const bounds = scroller.getBoundingClientRect();
      // The card scrolls under its footer in a short column (styles.css), and expanded under its head
      // line too (#2786): the field must clear both.
      const foot = scroller === card ? card.querySelector<HTMLElement>(":scope > .request-card-foot") : null;
      const head = scroller === card ? card.querySelector<HTMLElement>(":scope > .request-card-head") : null;
      const bottom = foot && getComputedStyle(foot).position === "sticky"
        ? Math.min(bounds.bottom, foot.getBoundingClientRect().top) : bounds.bottom;
      // A card that scrolls keeps its top padding as an edge that content passes under (styles.css),
      // so what is revealed clears that band as well.
      const padTop = scroller === card && getComputedStyle(card, "::before").position === "sticky"
        ? card.clientTop + (parseFloat(getComputedStyle(card).paddingTop) || 0) : 0;
      const top = head && getComputedStyle(head).position === "sticky"
        ? Math.max(bounds.top + padTop, head.getBoundingClientRect().bottom) : bounds.top + padTop;
      const rect = field.getBoundingClientRect();
      if (rect.top - outline < top) scroller.scrollTop -= top - (rect.top - outline);
      else if (rect.bottom + outline > bottom) scroller.scrollTop += Math.min(rect.bottom + outline - bottom, rect.top - outline - top);
    }
  };
  // The keyboard opens after the field took focus and lowers the dock's cap, which can hide it again.
  useIsomorphicLayoutEffect(() => {
    if (keyboardOpen) revealField(stepRef.current?.ownerDocument.activeElement ?? null);
  // Only the keyboard opening moves the body.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [keyboardOpen]);

  const onKeyDown = (event: React.KeyboardEvent<HTMLElement>) => {
    if (event.defaultPrevented || event.nativeEvent.isComposing) return;
    const target = event.target as HTMLElement;
    // A choice row's input takes the card's keys; a field being typed in keeps them.
    const typing = target.isContentEditable || target.matches("textarea, select") ||
      (target.tagName === "INPUT" && !["radio", "checkbox"].includes((target as HTMLInputElement).type));
    if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && !event.altKey && !event.shiftKey) {
      if (!interactive) return;
      event.preventDefault();
      void submit();
      return;
    }
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (event.key === "Enter") {
      // A button, link or disclosure keeps its own Enter.
      if (!interactive || target.closest("button, a[href], summary")) return;
      event.preventDefault();
      if (!event.repeat) advance();
      return;
    }
    if (typing || event.repeat) return;
    if (/^[1-9]$/.test(event.key)) {
      if (!answerable) return;
      event.preventDefault();
      pick(Number(event.key) - 1);
      return;
    }
    if (event.key === "d" || event.key === "D") {
      event.preventDefault();
      void dismiss();
    }
  };

  const availability = responseRefusal ?? (runnerOnline ? null : QUESTION_CARD_COPY.runnerOffline);
  const sharedDescriptions = [
    recoveryRequired ? recoveryId : null,
    availability ? availabilityId : null,
    unsupportedQuestionFormat ? unsupportedId : null,
  ].filter((id): id is string => id !== null);
  const actionDescription = [availability ? availabilityId : null, unsupportedQuestionFormat ? unsupportedId : null]
    .filter(Boolean).join(" ") || undefined;
  const eyebrow = question ? questionEyebrowParts(question) : { header: null, hint: null };
  const headerId = `${labelPrefix}-header-${step}`;
  const keyHints = showKeyHints && interactive;
  const kindLabel = recoveryRequired ? QUESTION_CARD_COPY.recoveryRequired
    : isAsync ? QUESTION_CARD_COPY.asyncQuestion : QUESTION_CARD_COPY.question;
  const failureText = failure?.action === "dismiss" ? QUESTION_CARD_COPY.notDismissed : QUESTION_CARD_COPY.notSent;
  const submitLabel = retrying ? QUESTION_CARD_COPY.tryAgain : QUESTION_CARD_COPY.submitAnswers;
  const navigateOnly = !answerable;
  // The compact card's foot-note; a person who may not answer reads the refusal in its place.
  const draftKept = compact && questions.length > 0 && !recoveryRequiresDismiss && responseRefusal === null;
  const canExpandQuestion = titleExpanded || (question !== undefined && (titleTruncates || onReadingChange !== undefined));

  return (
    <section
      className={`request-card question-card question-bar question-style-${cardStyle}`}
      data-request-kind="question"
      data-presentation={presentation}
      data-tone={recoveryRequired ? "danger" : undefined}
      aria-label={QUESTION_CARD_COPY.agentQuestions}
      aria-busy={busy !== null}
      data-keyboard-open={keyboardOpen ? "" : undefined}
      data-card-scrolls={cardScrolls ? "" : undefined}
      data-question-expanded={titleExpanded ? "" : undefined}
      // The clamp hides some of the question, so Show Full Question is there to show it all (#2828).
      data-question-clamped={titleTruncates && !titleExpanded ? "" : undefined}
      ref={cardRef}
      onKeyDown={onKeyDown}
      onMouseDown={holdFieldFocus}
      onFocus={(event) => revealField(event.target)}
    >
      <RequestCardHead
        kind={<><QuestionIcon />{kindLabel}</>}
        owner={owner}
        time={createdAt}
        trailing={whereAsked || canExpandQuestion || headTrailing ? <>
          {whereAsked && (
            // Icon-only below 760px, under the same name (§15.1).
            <BusyButton
              className="btn sm ghost question-where-asked"
              busy={whereAsked.loading}
              progress={QUESTION_CARD_COPY.findingWhereAsked}
              icon={<LocateIcon size={14} />}
              aria-label={QUESTION_CARD_COPY.showWhereAsked}
              aria-describedby={whereAsked.unavailableReason ? whereAskedId : undefined}
              disabled={whereAsked.unavailableReason !== null}
              // The transcript is what Show Where Asked shows, so an expanded question collapses
              // first rather than covering it (#2786).
              onClick={() => {
                if (titleExpanded) setExpandedQuestion(null);
                whereAsked.onShow();
              }}
            >
              <span className="question-where-asked-label">{QUESTION_CARD_COPY.showWhereAsked}</span>
            </BusyButton>
          )}
          {canExpandQuestion && (
            // Icon-only below 760px, under the same name (§15.1).
            <button
              ref={headerToggleRef}
              type="button"
              className="btn sm ghost question-reading-toggle"
              aria-label={titleExpanded ? QUESTION_CARD_COPY.collapseQuestion : QUESTION_CARD_COPY.expandQuestion}
              aria-expanded={titleExpanded}
              aria-controls={titleId}
              onClick={toggleQuestion}
            >
              {titleExpanded ? <ChevronDownIcon size={14} /> : <ChevronUpIcon size={14} />}
              <span className="question-reading-toggle-label">
                {titleExpanded ? QUESTION_CARD_COPY.collapseQuestion : QUESTION_CARD_COPY.expandQuestion}
              </span>
            </button>
          )}
          {headTrailing}
        </> : undefined}
      />
      {!compact && (eyebrow.header || eyebrow.hint) && (
        <p className="question-eyebrow">
          {eyebrow.header && <span id={headerId}>{eyebrow.header}</span>}
          {eyebrow.hint && <span>{eyebrow.hint}</span>}
        </p>
      )}
      <div
        ref={setTitle}
        className={`request-card-title question-text${titleExpanded ? "" : " is-clamped"}`}
        role="heading"
        aria-level={3}
        id={titleId}
        tabIndex={-1}
        // A card that can be answered here names its question as the landing place: it is read
        // before it is answered. Composer Response answers in the composer, and a card nobody can
        // answer now leaves focus to the next enabled control or the composer.
        data-session-request-focus={interactive && responsesAvailable ? "" : undefined}
      >
        {question ? <StructuredQuestionText>{question.question}</StructuredQuestionText> : QUESTION_CARD_COPY.noDetails}
      </div>
      {question && titleTruncates && !titleExpanded && (
        <button
          ref={titleToggleRef}
          type="button"
          className="link question-text-toggle"
          aria-expanded={false}
          aria-controls={titleId}
          onClick={toggleQuestion}
        >
          {QUESTION_CARD_COPY.showFullQuestion}
        </button>
      )}
      {(!compact || recoveryRequired) && <div className="request-card-body" ref={stepRef}>
        {recoveryRequired && (
          <p className="question-recovery" id={recoveryId}>
            {recoveryCanResume ? QUESTION_CARD_COPY.recoveryResume : QUESTION_CARD_COPY.recoveryDismiss}
          </p>
        )}
        {question && !compact && (
          <QuestionStep
            key={`${answerKey}:${question.id}`}
            question={question}
            ids={{
              header: eyebrow.header ? headerId : undefined,
              title: titleId,
              context: `${labelPrefix}-context-${step}`,
              requirement: `${labelPrefix}-requirement-${step}`,
              error: `${labelPrefix}-error-${step}`,
              somethingElse: `${labelPrefix}-something-else-${step}`,
            }}
            draft={draftValue(question.id)}
            error={attempted.has(question.id) ? errorFor(question) : undefined}
            disabled={controlsDisabled}
            inputDisabled={controlsDisabled}
            describedBy={sharedDescriptions}
            showKeyHints={keyHints && answerable}
            onChoose={(choice) => choose(question, choice)}
            onText={(value) => updateDraft(question, { kind: "other", value })}
            onTypeInComposer={(question.options.length > 0 ? typeInComposer : typeWordsInComposer)
              ? () => typeOtherInComposer(question) : undefined}
          />
        )}
      </div>}
      {failure && (
        <Notice tone="danger" compact role="alert"
          details={failure.detail !== QUESTION_CARD_COPY.alreadySending ? failure.detail : undefined}>
          {failure.detail === QUESTION_CARD_COPY.alreadySending ? failure.detail : failureText}
        </Notice>
      )}
      {(unsupportedQuestionFormat || draftKept || whereAsked?.unavailableReason) && (
        <div className="request-card-reasons">
          {unsupportedQuestionFormat && <p id={unsupportedId}>{QUESTION_CARD_COPY.unsupported}</p>}
          {draftKept && <p>{QUESTION_CARD_COPY.draftKept}</p>}
          {whereAsked?.unavailableReason && <p id={whereAskedId}>{whereAsked.unavailableReason}</p>}
        </div>
      )}
      {/* Why nobody can answer now. Always mounted, so going offline is announced; empty, it takes
          no room (styles.css). */}
      <p className="request-card-reasons question-reason" id={availabilityId} role="status" aria-atomic="true">
        {availability ?? ""}
      </p>
      <div className="request-card-foot">
        {!recoveryRequiresDismiss && (
          <BusyButton
            className="btn ghost question-dismiss"
            busy={busy === "dismiss"}
            progress={QUESTION_CARD_COPY.dismissing}
            data-session-request-control="dismiss"
            aria-describedby={availability ? availabilityId : undefined}
            disabled={busy === "submit" || !responsesAvailable}
            onClick={() => void dismiss()}
          >
            {recoveryRequired ? QUESTION_CARD_COPY.dismissAndContinue : QUESTION_CARD_COPY.dismiss}
            {showKeyHints && <kbd aria-hidden="true">D</kbd>}
          </BusyButton>
        )}
        {!compact && stepCount > 1 && (
          <span className="question-step-note">
            {questionStepLabel(step, stepCount)}
            <span className="question-step-dots" aria-hidden="true">
              {questions.map((candidate, index) => (
                <span key={candidate.id} className={index === step ? "is-current" : undefined} />
              ))}
            </span>
          </span>
        )}
        {!compact && step > 0 && (
          <button type="button" className="btn" data-session-request-control="back" disabled={busy !== null} onClick={back}>
            {QUESTION_CARD_COPY.back}
          </button>
        )}
        {!compact && !lastStep && (
          <button
            type="button"
            className={navigateOnly ? "btn" : "btn primary"}
            data-session-request-control="next"
            disabled={busy !== null}
            onClick={next}
          >
            {QUESTION_CARD_COPY.next}
            {keyHints && answerable && <kbd aria-hidden="true">Enter</kbd>}
          </button>
        )}
        {lastStep && interactive && questions.length > 0 && !recoveryRequiresDismiss && (
          <BusyButton
            className="btn primary"
            busy={busy === "submit"}
            progress={QUESTION_CARD_COPY.sending}
            data-session-request-control="submit"
            aria-describedby={actionDescription}
            disabled={busy === "dismiss" || !answerable}
            onClick={() => void submit()}
          >
            {submitLabel}
            {keyHints && answerable && <kbd aria-hidden="true">Enter</kbd>}
          </BusyButton>
        )}
        {compact && questions.length > 0 && !recoveryRequiresDismiss && (
          // R opens Answer Mode too (the session's Reply key); its keycap shows on fine pointers only.
          <button
            type="button"
            className="btn primary"
            data-session-request-control="answer"
            aria-describedby={responseRefusal !== null ? availabilityId : undefined}
            disabled={busy !== null || responseRefusal !== null}
            onClick={onAnswer}
          >
            {QUESTION_CARD_COPY.answer}
            {showKeyHints && <kbd aria-hidden="true">R</kbd>}
          </button>
        )}
        {recoveryRequiresDismiss && (
          <BusyButton
            className="btn primary"
            busy={busy === "dismiss"}
            progress={QUESTION_CARD_COPY.dismissing}
            data-session-request-control="dismiss"
            aria-describedby={availability ? availabilityId : undefined}
            disabled={!responsesAvailable}
            onClick={() => void dismiss()}
          >
            {QUESTION_CARD_COPY.dismissAndContinue}
            {showKeyHints && <kbd aria-hidden="true">D</kbd>}
          </BusyButton>
        )}
      </div>
    </section>
  );
}
