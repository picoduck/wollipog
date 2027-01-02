import { NATIVE_TUI_REMOVED_REASON } from "@wollipog/protocol";

/** Why a requested `launchSurface` cannot be launched, or null for the one surface there is. The
 * value is client input: a client or saved request predating #5594 can still name Native TUI. */
export function launchSurfaceError(value: unknown): { status: 400 | 409; error: string } | null {
  if (value === undefined || value === "direct") return null;
  return value === "native_tui"
    ? { status: 409, error: NATIVE_TUI_REMOVED_REASON }
    : { status: 400, error: "launchSurface must be direct" };
}
