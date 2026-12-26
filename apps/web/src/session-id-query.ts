import { archiveSessionSearch } from "@wollipog/protocol";

/**
 * A search query read as a session ID (#4240), for Sessions search and the command palette. The
 * pasted forms are Archived Sessions' own (#5035); a prefix of six or more characters counts too.
 */

/** What copying an ID from a report or terminal leaves around it, paired or not. */
const WRAPPING = /^[\s"'`“”‘’]+|[\s"'`“”‘’]+$/g;

/** The ID's characters after `s_`, 6 to 12 of them, or null when the query is not an ID. */
function queriedIdCharacters(query: string): string | null {
  const { text } = archiveSessionSearch(query.replace(WRAPPING, ""), "id");
  return /^(?:s_)?([0-9a-f]{6,12})$/i.exec(text)?.[1]?.toLowerCase() ?? null;
}

/** The whole session ID a query names, or null when it names none or only a prefix. */
export function completeSessionId(query: string): string | null {
  const characters = queriedIdCharacters(query);
  return characters?.length === 12 ? `s_${characters}` : null;
}

/** Whether a session's ID is the one a query names or begins with, or null when it names none. */
export function sessionIdMatcher(query: string): ((sessionId: string) => boolean) | null {
  const characters = queriedIdCharacters(query);
  if (!characters) return null;
  const prefix = `s_${characters}`;
  return (sessionId) => sessionId.toLowerCase().startsWith(prefix);
}
