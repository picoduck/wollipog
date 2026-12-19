import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { GitStatusInfo, GitSummaryInfo, SessionView } from "@wollipog/protocol";
import { ApiError } from "../api.js";
import { useApi } from "../api-context.js";
import { isGitNoRepositoryError } from "../pinned-summary.js";

interface TaggedGitRead<T> {
  sessionId: string;
  value: T | null;
  observation: number;
  observedAt: number | null;
  settled: boolean;
  busy: boolean;
  error: string | null;
  errorCode: string | null;
}

let observationSequence = 0;

function nextObservation(): number {
  observationSequence += 1;
  return observationSequence;
}

function emptyRead<T>(sessionId: string): TaggedGitRead<T> {
  return {
    sessionId,
    value: null,
    observation: 0,
    observedAt: null,
    settled: false,
    busy: false,
    error: null,
    errorCode: null,
  };
}

function messageFor(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export const GIT_STATUS_POLL_MS = 60_000;
const GIT_ACTIVE_STATUSES = new Set(["queued", "starting", "running", "input_required"]);

function isGitTurnActive(session: SessionView | undefined): boolean {
  return Boolean(session && GIT_ACTIVE_STATUSES.has(session.status));
}

export interface GitStatus {
  status: GitStatusInfo | null;
  observation: number;
  observedAt: number | null;
  settled: boolean;
  busy: boolean;
  error: string | null;
  errorCode: string | null;
  refresh: () => Promise<void>;
  /** Status half of a caller-orchestrated paired refresh. Does not trigger summary itself. */
  refreshStatusOnly: () => Promise<void>;
  /** Install a status a mutation reply carried (stage-hunk returns a fresh read). */
  install: (status: GitStatusInfo) => void;
  /** Changes for imperative status refreshes and mutation-carried status, so the richer summary
   * follows Review actions without duplicating its ordinary paired mount request. */
  mutationRevision: number;
  /** Settles when no status read is in flight or waiting to start. A session's first summary waits
   * on it, so opening a session never runs the same local repository read twice on the runner at
   * once (#5222). It resolves, once, to the runner's token for the settled read's local collection,
   * which that summary passes on so the runner reuses the collection instead of repeating it. A
   * waiter whose `stillWanted` reports false when the read settles leaves the token to the next. */
  whenSettled?: (stillWanted?: () => boolean) => Promise<string | undefined>;
}

export interface GitSummary {
  summary: GitSummaryInfo | null;
  observation: number;
  observedAt: number | null;
  settled: boolean;
  busy: boolean;
  error: string | null;
  errorCode: string | null;
  refresh: () => Promise<void>;
  /** The session's first summary while it is in flight; undefined once a summary has settled or
   * while none is running. The paired status reader waits on it at a lifecycle boundary (#5222). */
  whenFirstSettled?: () => Promise<void> | undefined;
}

/**
 * One status reader for the mounted session. A linked worktree is readable on every supported
 * runner generation; a primary checkout is readable only after the v76 gitVisibility proof.
 *
 * State is tagged with its session id. React may render a new session before effects clean up the
 * old request, so untagged state clearing is not sufficient: an old value must be impossible to
 * project during that render, and a late response must fail the active-session check.
 */
export function useGitStatus(
  session: SessionView | undefined,
  runnerOnline: boolean,
  richGitSupported = false,
  reconnectRevision = 0,
  /** The paired summary's first read while in flight; a lifecycle status read starts after it. */
  beforeStatus?: () => Promise<void> | undefined,
): GitStatus {
  const api = useApi();
  const beforeStatusRef = useRef(beforeStatus);
  beforeStatusRef.current = beforeStatus;
  // Counts lifecycle reads, so one waiting on the summary knows a newer boundary superseded it.
  const issuedStatusRef = useRef(0);
  const deferredStatusRef = useRef<Promise<void> | null>(null);
  // The runner's token for the local collection behind the latest applied status read.
  const collectionRef = useRef<{ sessionId: string; collection: string } | null>(null);
  const sessionId = session?.id ?? "";
  const worktreePath = session?.worktreePath ?? null;
  const readable = Boolean(session && (worktreePath || richGitSupported));
  const enabled = readable && runnerOnline;
  const [read, setRead] = useState<TaggedGitRead<GitStatusInfo>>(() => emptyRead(sessionId));
  const [mutationRevision, setMutationRevision] = useState(0);
  const [cadenceRevision, setCadenceRevision] = useState(0);
  const requestRef = useRef(0);
  const inFlightRef = useRef<Promise<void> | null>(null);
  const trailingRef = useRef(false);
  const trailingForegroundRef = useRef(false);
  const pollDeadlineRef = useRef(0);
  const pollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);
  const activeSessionRef = useRef(sessionId);
  const enabledRef = useRef(enabled);
  const richGitSupportedRef = useRef(richGitSupported);
  const turnActive = isGitTurnActive(session);
  const turnActiveRef = useRef(turnActive);
  const lifecycleRef = useRef<{
    enabled: boolean;
    reconnectRevision: number;
    sessionId: string;
    turnActive: boolean;
    worktreePath: string | null;
  } | null>(null);
  activeSessionRef.current = sessionId;
  enabledRef.current = enabled;
  richGitSupportedRef.current = richGitSupported;
  turnActiveRef.current = turnActive;

  const clearPollTimer = useCallback(() => {
    if (pollTimerRef.current === null) return;
    clearTimeout(pollTimerRef.current);
    pollTimerRef.current = null;
  }, []);

  const resetPollWindow = useCallback(() => {
    clearPollTimer();
    pollDeadlineRef.current = Date.now() + GIT_STATUS_POLL_MS;
    if (mountedRef.current) setCadenceRevision((value) => value + 1);
  }, [clearPollTimer]);

  const requestStatus = useCallback((queueIfBusy: boolean, background = false): Promise<void> => {
    if (!sessionId || !enabledRef.current || activeSessionRef.current !== sessionId) {
      return Promise.resolve();
    }
    if (inFlightRef.current) {
      if (queueIfBusy) {
        trailingRef.current = true;
        if (!background) {
          trailingForegroundRef.current = true;
          setRead((current) => ({
            ...(current.sessionId === sessionId ? current : emptyRead<GitStatusInfo>(sessionId)),
            busy: true,
            error: null,
            errorCode: null,
          }));
        }
      } else {
        resetPollWindow();
      }
      return inFlightRef.current;
    }

    const launch = (backgroundRead = false): Promise<void> => {
      clearPollTimer();
      pollDeadlineRef.current = Date.now() + GIT_STATUS_POLL_MS;
      const requestId = ++requestRef.current;
      if (!backgroundRead) {
        setRead((current) => ({
          ...(current.sessionId === sessionId ? current : emptyRead<GitStatusInfo>(sessionId)),
          busy: true,
          error: null,
          errorCode: null,
        }));
      }

      let requestPromise: Promise<void>;
      requestPromise = (async () => {
        try {
          const data = await api.git(sessionId, { action: "status" });
          if (
            requestRef.current !== requestId ||
            activeSessionRef.current !== sessionId ||
            !enabledRef.current
          ) return;
          collectionRef.current = typeof data.statusCollection === "string"
            ? { sessionId, collection: data.statusCollection } : null;
          setRead({
            sessionId,
            value: data.status ?? null,
            observation: nextObservation(),
            observedAt: Date.now(),
            settled: true,
            busy: trailingRef.current && trailingForegroundRef.current,
            error: null,
            errorCode: null,
          });
        } catch (error) {
          if (
            requestRef.current !== requestId ||
            activeSessionRef.current !== sessionId ||
            !enabledRef.current
          ) return;
          collectionRef.current = null;
          const errorCode = error instanceof ApiError ? error.code ?? null : null;
          if (backgroundRead && !isGitNoRepositoryError(messageFor(error), errorCode)) return;
          setRead((current) => ({
            ...(current.sessionId === sessionId ? current : emptyRead<GitStatusInfo>(sessionId)),
            settled: true,
            busy: trailingRef.current && trailingForegroundRef.current,
            error: messageFor(error),
            errorCode,
          }));
        }
      })().finally(async () => {
        if (inFlightRef.current !== requestPromise) return;
        inFlightRef.current = null;
        if (
          trailingRef.current &&
          enabledRef.current &&
          activeSessionRef.current === sessionId
        ) {
          const backgroundTail = !trailingForegroundRef.current;
          trailingRef.current = false;
          trailingForegroundRef.current = false;
          await launch(backgroundTail);
          return;
        }
        trailingRef.current = false;
        trailingForegroundRef.current = false;
        resetPollWindow();
      });
      inFlightRef.current = requestPromise;
      return requestPromise;
    };

    return launch(background);
  }, [api, clearPollTimer, resetPollWindow, sessionId, worktreePath]);

  const refreshStatusOnly = useCallback(
    () => requestStatus(true),
    [requestStatus],
  );
  const refresh = useCallback(async () => {
    await requestStatus(true);
    if (enabledRef.current && activeSessionRef.current === sessionId) {
      setMutationRevision((value) => value + 1);
    }
  }, [requestStatus, sessionId]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      requestRef.current += 1;
      inFlightRef.current = null;
      trailingRef.current = false;
      trailingForegroundRef.current = false;
      clearPollTimer();
    };
  }, [clearPollTimer]);

  useEffect(() => {
    if (!enabled) {
      requestRef.current += 1;
      inFlightRef.current = null;
      trailingRef.current = false;
      trailingForegroundRef.current = false;
      pollDeadlineRef.current = 0;
      clearPollTimer();
      setRead((current) => current.sessionId === sessionId
        ? current.busy ? { ...current, busy: false } : current
        : emptyRead(sessionId));
    }
  }, [clearPollTimer, enabled, sessionId]);

  useEffect(() => () => {
    requestRef.current += 1;
    inFlightRef.current = null;
    trailingRef.current = false;
    trailingForegroundRef.current = false;
    pollDeadlineRef.current = 0;
    clearPollTimer();
  }, [clearPollTimer, sessionId]);

  // Mount/session, runner recovery, dashboard reconnect, and active-to-idle boundaries all
  // refresh. Active turns suppress automatic reads; the explicit Refresh control remains usable.
  useEffect(() => {
    const previous = lifecycleRef.current;
    lifecycleRef.current = { enabled, reconnectRevision, sessionId, turnActive, worktreePath };
    if (!enabled) return;
    const enteredActiveWithoutAnotherBoundary = Boolean(
      previous && previous.enabled && previous.sessionId === sessionId &&
      previous.reconnectRevision === reconnectRevision && previous.worktreePath === worktreePath &&
      !previous.turnActive && turnActive,
    );
    if (enteredActiveWithoutAnotherBoundary) return;
    const background = read.sessionId === sessionId && read.settled;
    const issued = ++issuedStatusRef.current;
    deferredStatusRef.current = null;
    // A boundary that lands while the session's first summary is still running would otherwise
    // run a second local repository read beside it; start this one when that summary settles
    // (#5222). A newer boundary, or a change of session, worktree or availability, drops it.
    const summaryRead = beforeStatusRef.current?.();
    if (!summaryRead) {
      void requestStatus(true, background);
      return;
    }
    const deferred: Promise<void> = summaryRead.catch(() => undefined).then(() => {
      const latest = lifecycleRef.current;
      if (!mountedRef.current || issuedStatusRef.current !== issued || !latest?.enabled ||
          latest.sessionId !== sessionId || latest.worktreePath !== worktreePath) return;
      return requestStatus(true, background);
    }).finally(() => {
      if (deferredStatusRef.current === deferred) deferredStatusRef.current = null;
    });
    deferredStatusRef.current = deferred;
  }, [enabled, reconnectRevision, requestStatus, sessionId, turnActive, worktreePath]);

  // A single timeout is owned only while this rich session is online, idle, and visible.
  // Hiding preserves the deadline; foregrounding immediately catches up only when overdue.
  useEffect(() => {
    clearPollTimer();
    const noRepository = read.sessionId === sessionId &&
      isGitNoRepositoryError(read.error, read.errorCode);
    if (!enabled || !richGitSupported || turnActive || session?.archived || noRepository) return;

    const schedule = () => {
      clearPollTimer();
      if (
        !enabledRef.current ||
        !richGitSupportedRef.current ||
        turnActiveRef.current ||
        document.visibilityState !== "visible"
      ) return;
      const remaining = pollDeadlineRef.current - Date.now();
      if (remaining <= 0) {
        void requestStatus(false, true);
        return;
      }
      pollTimerRef.current = setTimeout(() => {
        pollTimerRef.current = null;
        if (
          !enabledRef.current ||
          !richGitSupportedRef.current ||
          turnActiveRef.current ||
          document.visibilityState !== "visible"
        ) return;
        void requestStatus(false, true);
      }, remaining);
    };
    const onVisibilityChange = () => schedule();
    document.addEventListener("visibilitychange", onVisibilityChange);
    schedule();
    return () => {
      document.removeEventListener("visibilitychange", onVisibilityChange);
      clearPollTimer();
    };
  }, [
    cadenceRevision,
    clearPollTimer,
    enabled,
    requestStatus,
    richGitSupported,
    read.errorCode,
    read.error,
    read.sessionId,
    session?.archived,
    sessionId,
    turnActive,
  ]);

  const install = useCallback((status: GitStatusInfo) => {
    if (!sessionId || activeSessionRef.current !== sessionId) return;
    collectionRef.current = null;
    requestRef.current += 1;
    trailingRef.current = false;
    trailingForegroundRef.current = false;
    setRead({
      sessionId,
      value: status,
      observation: nextObservation(),
      observedAt: Date.now(),
      settled: true,
      busy: false,
      error: null,
      errorCode: null,
    });
    setMutationRevision((value) => value + 1);
    resetPollWindow();
  }, [resetPollWindow, sessionId]);

  const whenSettled = useCallback(
    (stillWanted?: () => boolean) => (deferredStatusRef.current ?? inFlightRef.current ?? Promise.resolve()).then(() => {
      if (stillWanted && !stillWanted()) return undefined;
      const kept = collectionRef.current;
      collectionRef.current = null;
      return kept?.sessionId === activeSessionRef.current ? kept.collection : undefined;
    }),
    [],
  );

  const current = read.sessionId === sessionId ? read : emptyRead<GitStatusInfo>(sessionId);
  return useMemo(
    () => ({
      status: current.value,
      observation: current.observation,
      observedAt: current.observedAt,
      settled: current.settled,
      busy: current.busy,
      error: current.error,
      errorCode: current.errorCode,
      refresh,
      refreshStatusOnly,
      install,
      mutationRevision,
      whenSettled,
    }),
    [current, install, mutationRevision, refresh, refreshStatusOnly, whenSettled],
  );
}

/** Rich status + PR/checks reader with the same session-tagged and late-response guarantees. */
export function useGitSummary(
  session: SessionView | undefined,
  runnerOnline: boolean,
  richGitSupported = false,
  mutationRevision = 0,
  reconnectRevision = 0,
  /** The paired status reader's settlement; a session's first summary starts after it. */
  afterStatus?: (stillWanted?: () => boolean) => Promise<string | undefined>,
): GitSummary {
  const api = useApi();
  const afterStatusRef = useRef(afterStatus);
  afterStatusRef.current = afterStatus;
  // Counts summaries this reader's lifecycle has issued, so a waiting one knows it was superseded.
  const issuedSummaryRef = useRef(0);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);
  const sessionId = session?.id ?? "";
  const worktreePath = session?.worktreePath ?? null;
  const readable = Boolean(session && (worktreePath || richGitSupported));
  const enabled = readable && runnerOnline;
  const [read, setRead] = useState<TaggedGitRead<GitSummaryInfo>>(() => emptyRead(sessionId));
  const requestRef = useRef(0);
  const inFlightRef = useRef<Promise<void> | null>(null);
  const trailingRef = useRef(false);
  const trailingForegroundRef = useRef(false);
  const activeSessionRef = useRef(sessionId);
  const enabledRef = useRef(enabled);
  const turnActive = isGitTurnActive(session);
  const seenMutationRevisionRef = useRef(mutationRevision);
  const lifecycleRef = useRef<{
    enabled: boolean;
    reconnectRevision: number;
    sessionId: string;
    turnActive: boolean;
    worktreePath: string | null;
  } | null>(null);
  activeSessionRef.current = sessionId;
  enabledRef.current = enabled;

  const requestSummary = useCallback((background = false, reuseStatusCollection?: string): Promise<void> => {
    if (!sessionId || !enabledRef.current || activeSessionRef.current !== sessionId) {
      return Promise.resolve();
    }
    if (inFlightRef.current) {
      trailingRef.current = true;
      if (!background) {
        trailingForegroundRef.current = true;
        setRead((current) => ({
          ...(current.sessionId === sessionId ? current : emptyRead<GitSummaryInfo>(sessionId)),
          busy: true,
          error: null,
          errorCode: null,
        }));
      }
      return inFlightRef.current;
    }

    const launch = (backgroundRead = false, reuse?: string): Promise<void> => {
      const requestId = ++requestRef.current;
      if (!backgroundRead) {
        setRead((current) => ({
          ...(current.sessionId === sessionId ? current : emptyRead<GitSummaryInfo>(sessionId)),
          busy: true,
          error: null,
          errorCode: null,
        }));
      }

      let requestPromise: Promise<void>;
      requestPromise = (async () => {
        try {
          const data = await api.gitSummary(sessionId, reuse);
          if (
            requestRef.current !== requestId ||
            activeSessionRef.current !== sessionId ||
            !enabledRef.current
          ) return;
          setRead({
            sessionId,
            value: data.summary ?? null,
            observation: nextObservation(),
            observedAt: Date.now(),
            settled: true,
            busy: trailingRef.current && trailingForegroundRef.current,
            error: null,
            errorCode: null,
          });
        } catch (error) {
          if (
            requestRef.current !== requestId ||
            activeSessionRef.current !== sessionId ||
            !enabledRef.current
          ) return;
          const errorCode = error instanceof ApiError ? error.code ?? null : null;
          if (backgroundRead && !isGitNoRepositoryError(messageFor(error), errorCode)) return;
          setRead((current) => ({
            ...(current.sessionId === sessionId ? current : emptyRead<GitSummaryInfo>(sessionId)),
            settled: true,
            busy: trailingRef.current && trailingForegroundRef.current,
            error: messageFor(error),
            errorCode,
          }));
        }
      })().finally(async () => {
        if (inFlightRef.current !== requestPromise) return;
        inFlightRef.current = null;
        if (
          trailingRef.current &&
          enabledRef.current &&
          activeSessionRef.current === sessionId
        ) {
          const backgroundTail = !trailingForegroundRef.current;
          trailingRef.current = false;
          trailingForegroundRef.current = false;
          await launch(backgroundTail);
          return;
        }
        trailingRef.current = false;
        trailingForegroundRef.current = false;
      });
      inFlightRef.current = requestPromise;
      return requestPromise;
    };

    return launch(background, reuseStatusCollection);
  }, [api, sessionId, worktreePath]);

  const refresh = useCallback(
    () => requestSummary(false),
    [requestSummary],
  );
  const firstSettledRef = useRef(false);
  firstSettledRef.current = read.sessionId === sessionId && read.settled;
  const whenFirstSettled = useCallback(
    () => firstSettledRef.current ? undefined : inFlightRef.current ?? undefined,
    [],
  );

  useEffect(() => {
    if (!enabled) {
      requestRef.current += 1;
      inFlightRef.current = null;
      trailingRef.current = false;
      trailingForegroundRef.current = false;
      setRead((current) => current.sessionId === sessionId
        ? current.busy ? { ...current, busy: false } : current
        : emptyRead(sessionId));
      return;
    }
  }, [enabled, sessionId]);

  useEffect(() => () => {
    requestRef.current += 1;
    inFlightRef.current = null;
    trailingRef.current = false;
    trailingForegroundRef.current = false;
  }, [sessionId]);

  useEffect(() => {
    const previous = lifecycleRef.current;
    lifecycleRef.current = { enabled, reconnectRevision, sessionId, turnActive, worktreePath };
    if (!enabled) return;
    const enteredActiveWithoutAnotherBoundary = Boolean(
      previous && previous.enabled && previous.sessionId === sessionId &&
      previous.reconnectRevision === reconnectRevision && previous.worktreePath === worktreePath &&
      !previous.turnActive && turnActive,
    );
    if (enteredActiveWithoutAnotherBoundary) return;
    const background = read.sessionId === sessionId && read.settled;
    const issued = ++issuedSummaryRef.current;
    // Opening a session reads its status and summary together, and both run the session's local
    // repository status on the runner. Until this reader has a settled summary for the session,
    // start the summary once the status read settles, naming that read's local collection so a
    // runner that still holds it reuses it and the forge lookup is the only work the summary adds
    // (#5222). Refreshing settled facts at later boundaries keeps both reads concurrent. A newer
    // boundary's summary, or a change of session, worktree or availability, drops a waiting one.
    // A superseded waiter must not consume the collection token its replacement needs.
    const stillWanted = () => {
      const latest = lifecycleRef.current;
      return mountedRef.current && issuedSummaryRef.current === issued && Boolean(latest?.enabled) &&
        latest?.sessionId === sessionId && latest?.worktreePath === worktreePath;
    };
    const statusRead = background ? undefined : afterStatusRef.current?.(stillWanted);
    if (!statusRead) {
      void requestSummary(background);
      return;
    }
    void statusRead.catch(() => undefined).then((collection) => {
      if (stillWanted()) void requestSummary(background, collection);
    });
  }, [enabled, reconnectRevision, requestSummary, sessionId, turnActive, worktreePath]);

  // A mutation-carried status is already the latest local read. It refreshes only the unique
  // summary/forge fields once, even during an active turn, and never couples polling to gh.
  useEffect(() => {
    if (seenMutationRevisionRef.current === mutationRevision) return;
    seenMutationRevisionRef.current = mutationRevision;
    if (enabled) void requestSummary(false);
  }, [enabled, mutationRevision, requestSummary]);

  const current = read.sessionId === sessionId ? read : emptyRead<GitSummaryInfo>(sessionId);
  return useMemo(
    () => ({
      summary: current.value,
      observation: current.observation,
      observedAt: current.observedAt,
      settled: current.settled,
      busy: current.busy,
      error: current.error,
      errorCode: current.errorCode,
      refresh,
      whenFirstSettled,
    }),
    [current, refresh, whenFirstSettled],
  );
}
