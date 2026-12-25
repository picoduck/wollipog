/** A non-blank string of at most `max` characters without control characters other than tab and
 * line breaks: the bound every workflow-decision text field shares. */
export function boundedDecisionString(value: unknown, max: number): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= max &&
    !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value);
}

/** Why `value` fails {@link boundedDecisionString}, as a predicate for a refusal ("is longer than 256
 * characters"), or null when it passes. It never quotes the value (#4511). */
export function boundedDecisionStringProblem(value: unknown, max: number): string | null {
  if (value === undefined) return "is missing";
  if (typeof value !== "string") return "must be text";
  if (value.trim().length === 0) return "is blank";
  if (value.length > max) return `is longer than ${max} characters`;
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/u.test(value)) return "contains a control character";
  return null;
}

/** The most evidence references one `ui_evidence_approval` decision may name. */
export const UI_EVIDENCE_DECISION_MAX_ITEMS = 32;
