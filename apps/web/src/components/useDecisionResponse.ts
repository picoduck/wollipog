import { useCallback } from "react";
import type { ApprovalResponse } from "@wollipog/protocol";
import { useFeedback } from "./FeedbackProvider.js";

/** Resolution removes its card. Report the wake-up separately and keep this
 * response's metadata out of the session store. */
export function useDecisionResponse() {
  const { showToast } = useFeedback();
  return useCallback((response: ApprovalResponse) => {
    if (!response?.resumeDelivery) return response;
    const { resumeDelivery: { status, reason }, ...session } = response;
    showToast(`Decision recorded. Wake-up ${status}. ${reason}`, {
      tone: status === "delivered" ? "success" : status === "queued" ? "info" : "warning",
    });
    return session;
  }, [showToast]);
}
