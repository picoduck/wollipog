import { redactSignedUrl } from "@wollipog/protocol";

/**
 * What an agent receives of UI evidence another session asked for (#1329). A signed link's query is a
 * credential, and whatever an agent reads is written to its transcript, so an Orchestrator or an
 * Assistant gets such a link without its query, marked `uriRedacted`. The requester still reads its own
 * exact snapshot, which it must send back unchanged to consume an approval, and a person's view keeps the
 * link they open. `resourceDigest` is always the stored one, so a marked snapshot does not hash to it.
 *
 * `viewerSessionId` is the session the credential belongs to, or null when it can request no decision.
 * Everything else is returned unchanged and nothing is mutated.
 */
export function withoutSignedEvidenceLinks<T>(value: T, viewerSessionId: string | null): T {
  return narrow(value, viewerSessionId, false) as T;
}

type Fields = Record<string, unknown>;

function fields(value: unknown): Fields | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const prototype = Object.getPrototypeOf(value) as unknown;
  return prototype === Object.prototype || prototype === null ? value as Fields : null;
}

/** `own`: `value` is part of a decision the viewer itself requested. */
function narrow(value: unknown, viewer: string | null, own: boolean): unknown {
  if (Array.isArray(value)) {
    let copy: unknown[] | undefined;
    value.forEach((item, index) => {
      const narrowed = narrow(item, viewer, own);
      if (narrowed !== item) (copy ??= [...value])[index] = narrowed;
    });
    return copy ?? value;
  }
  const record = fields(value);
  if (!record) return value;
  if (record.category === "ui_evidence_approval" && Array.isArray(record.evidence)) return own ? record : withoutQueries(record);
  // The decision itself, or a request card that carries it.
  const decision = record.resourceSnapshot !== undefined ? record : fields(record.workflowDecision);
  const owned = decision ? viewer !== null && decision.sessionId === viewer : own;
  let copy: Fields | undefined;
  for (const [key, child] of Object.entries(record)) {
    const narrowed = narrow(child, viewer, owned);
    if (narrowed !== child) (copy ??= { ...record })[key] = narrowed;
  }
  // A card repeats its snapshot as text. It is written again from the redacted snapshot rather than
  // searched for links, so one parser decides what is signed in both.
  const context = fields(record.context);
  const snapshot = decision && !owned ? fields(decision.resourceSnapshot) : null;
  if (context && typeof context.input === "string" && snapshot?.category === "ui_evidence_approval") {
    const redacted = narrow(snapshot, viewer, false);
    if (redacted !== snapshot) (copy ??= { ...record }).context = { ...context, input: JSON.stringify(redacted, null, 2) };
  }
  return copy ?? record;
}

function withoutQueries(snapshot: Fields): Fields {
  let changed = false;
  const evidence = (snapshot.evidence as unknown[]).map((item) => {
    const entry = fields(item);
    const uri = typeof entry?.uri === "string" ? redactSignedUrl(entry.uri) : null;
    if (uri === null) return item;
    changed = true;
    return { ...entry, uri, uriRedacted: true };
  });
  return changed ? { ...snapshot, evidence } : snapshot;
}
