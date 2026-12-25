import { useEffect, useState } from "react";
import type { SessionView } from "@wollipog/protocol";
import { ApiError } from "./api.js";
import { useApi } from "./api-context.js";

/** `missing` covers a session the person cannot see: the server answers both alike. `unavailable` is
 * a request that failed or a server without the lookup, which says nothing about the session. */
export type SessionIdLookup =
  | { state: "none" | "pending" | "missing" | "unavailable" }
  | { state: "found"; session: SessionView };

/**
 * One authorized read of a session no list here holds (#4240), or none for a null ID. The answer is
 * kept with the ID it is for and reset while rendering a new one, so no frame shows another's.
 */
export function useSessionIdLookup(sessionId: string | null): SessionIdLookup {
  const api = useApi();
  const [answer, setAnswer] = useState<{ sessionId: string | null; lookup: SessionIdLookup }>(
    { sessionId: null, lookup: { state: "none" } },
  );
  if (answer.sessionId !== sessionId) {
    setAnswer({ sessionId, lookup: { state: sessionId === null ? "none" : "pending" } });
  }
  useEffect(() => {
    if (sessionId === null) return;
    let current = true;
    const settle = (lookup: SessionIdLookup) => { if (current) setAnswer({ sessionId, lookup }); };
    api.session(sessionId).then(
      ({ session }) => settle({ state: "found", session }),
      // Only the route's own refusal is an answer: a server without the route is a 404 too.
      (cause: unknown) => settle({
        state: cause instanceof ApiError && cause.status === 404 && cause.details?.error === "session not found"
          ? "missing" : "unavailable",
      }),
    );
    return () => { current = false; };
  }, [api, sessionId]);
  return answer.lookup;
}
