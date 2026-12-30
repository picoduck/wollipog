import { LEGACY_OWNER_CONFIRMATION_OPENINGS, type WollipogPromptOrigin } from "@wollipog/protocol";

export type TimelinePromptOrigin = WollipogPromptOrigin | { kind: "legacy_confirmation" };

/** Legacy history lacks trustworthy provenance. Recognize the envelope without deriving
 * an authorization, receipt, or navigation target from conversational text. */
export function legacyOwnerConfirmationOrigin(text: string): TimelinePromptOrigin | undefined {
  return LEGACY_OWNER_CONFIRMATION_OPENINGS.some((opening) => text.startsWith(opening))
    ? { kind: "legacy_confirmation" } : undefined;
}
