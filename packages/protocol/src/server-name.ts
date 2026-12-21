/**
 * Server Name (#5404): a short label for one control plane. It names the installed web app, so
 * several servers can sit side by side on a home screen and still be told apart.
 *
 * The label is served in `/manifest.webmanifest`, which browsers fetch without credentials, so
 * anyone who can reach the server's address can read it. Nothing fills it in automatically.
 */

/** In characters (code points). Home screens show about 12; the app switcher shows more. */
export const SERVER_NAME_MAX_LENGTH = 30;

export interface ServerNameView {
  /** `null` is unset: the installed app keeps the plain "Wollipog" name. */
  serverName: string | null;
  /** The caller may change it: an owner or admin of this server's organization. */
  canConfigure: boolean;
}

export interface UpdateServerNameRequest {
  /** `null` clears it. */
  serverName: string | null;
}

// C0/C1 controls (line breaks and tabs included) and the bidirectional embedding, override and
// isolate marks, which could make the label read differently from what was typed.
const FORBIDDEN = /[\p{Cc}‪-‮⁦-⁩]/u;

/** The name as it is stored: trimmed and NFC-normalized. */
export function normalizeServerName(name: string): string {
  return name.normalize("NFC").trim();
}

/** Why a typed name can't be saved, in one sentence, or `null` when it can. Checks the normalized name. */
export function serverNameError(name: string): string | null {
  const normalized = normalizeServerName(name);
  if (!normalized) return "Enter a name, or clear the field to use the default.";
  if ([...normalized].length > SERVER_NAME_MAX_LENGTH) return `Use ${SERVER_NAME_MAX_LENGTH} characters or fewer.`;
  if (FORBIDDEN.test(normalized)) return "Remove line breaks, tabs and other control characters.";
  return null;
}
