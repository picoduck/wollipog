import { useEffect, useReducer } from "react";
import { DEVICE_TOKEN_CHANGED_EVENT } from "./device-token.js";

/** A number that changes when the device credential does, in this tab or another one. State read
 * with the previous credential must be dropped then: pairing again keeps the same API client. */
export function useCredentialEpoch(enabled = true): number {
  const [epoch, credentialChanged] = useReducer((value: number) => value + 1, 0);
  useEffect(() => {
    if (!enabled || typeof window === "undefined") return;
    const onStorage = (event: StorageEvent) => {
      if (event.key === "wollipog.deviceToken" || event.key === null) credentialChanged();
    };
    window.addEventListener(DEVICE_TOKEN_CHANGED_EVENT, credentialChanged);
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener(DEVICE_TOKEN_CHANGED_EVENT, credentialChanged);
      window.removeEventListener("storage", onStorage);
    };
  }, [enabled]);
  return epoch;
}
