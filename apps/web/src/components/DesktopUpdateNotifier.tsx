import { useEffect } from "react";
import { invoke, isTauri } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import {
  checkForDesktopUpdate,
  DESKTOP_UPDATE_CHANNEL_CHANGED,
  errorMessage,
  type DesktopUpdateRuntime,
} from "../desktop-updates.js";

/** Long enough after launch that the check never competes with starting the control plane. */
export const FIRST_CHECK_DELAY_MS = 15_000;
/** A window left open for days still hears about a release. */
export const RECHECK_INTERVAL_MS = 12 * 60 * 60 * 1000;

const shell: DesktopUpdateRuntime = { isTauri, invoke, listen: (event, handler) => listen(event, (received) => handler(received.payload)) };

/** Keep the schedule above instance switches. The shell enforces preferences and publishes
 * completed checks to useDesktopUpdateSetting, which feeds both Updates and About. */
export function DesktopUpdateNotifier({
  desktop = shell,
  firstCheckDelayMs = FIRST_CHECK_DELAY_MS,
  recheckIntervalMs = RECHECK_INTERVAL_MS,
}: {
  desktop?: DesktopUpdateRuntime;
  firstCheckDelayMs?: number;
  recheckIntervalMs?: number;
} = {}) {
  useEffect(() => {
    if (!desktop.isTauri()) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    const check = () => {
      if (!disposed) void checkForDesktopUpdate(true, desktop).catch((cause) => {
        console.debug("[desktop] update check failed:", errorMessage(cause));
      });
    };
    void desktop.listen?.(DESKTOP_UPDATE_CHANNEL_CHANGED, check)
      .then((stop) => { if (disposed) stop(); else unlisten = stop; }).catch(() => undefined);
    const first = window.setTimeout(() => void check(), firstCheckDelayMs);
    const repeat = window.setInterval(() => void check(), recheckIntervalMs);
    return () => {
      disposed = true;
      window.clearTimeout(first);
      window.clearInterval(repeat);
      unlisten?.();
    };
  }, [desktop, firstCheckDelayMs, recheckIntervalMs]);

  return null;
}
