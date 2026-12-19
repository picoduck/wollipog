import { createContext, useContext, useMemo, type ReactNode } from "react";
import type { ApprovalResponse } from "@wollipog/protocol";
import { api, type ApiClient } from "./api.js";
import { useFeedback } from "./components/FeedbackProvider.js";

const ApiContext = createContext<ApiClient>(api);

export function ApiProvider({
  client = api,
  children,
}: {
  client?: ApiClient;
  children: ReactNode;
}) {
  // A successful resolution removes its card, sometimes before the HTTP response arrives.
  // Announce the wake-up outside the disappearing card on every approval and question surface.
  // Keep response-only metadata out of the shared session store.
  const { showToast } = useFeedback();
  const scopedClient = useMemo<ApiClient>(() => {
    function report(response: ApprovalResponse) {
      if (!response?.resumeDelivery) return response;
      const { resumeDelivery: { status, reason }, ...session } = response;
      showToast(`Decision recorded. Wake-up ${status}. ${reason}`, {
        tone: status === "delivered" ? "success" : status === "queued" ? "info" : "warning",
      });
      return session;
    }
    return {
      ...client,
      approve: (...args) => client.approve(...args).then(report),
      answerQuestion: (...args) => client.answerQuestion(...args).then(report),
    };
  }, [client, showToast]);
  return <ApiContext.Provider value={scopedClient}>{children}</ApiContext.Provider>;
}

/** Returns the API client scoped to the active Wollipog instance. */
export function useApi(): ApiClient {
  return useContext(ApiContext);
}
