import { SignedUrlStreamRedactor, redactSignedUrls, type SessionEventPayload } from "@wollipog/protocol";

/** Tool text that may still stop in the middle of a link, such as the output of a command so far. When it
 * does, the start of that link's query is left out ("…"): the text that completes it may show it is signed. */
export function redactPartialToolText(text: string): string {
  const redactor = new SignedUrlStreamRedactor();
  const redacted = redactor.push(text);
  return redactor.holding ? `${redacted}…` : redacted;
}

/**
 * A tool event as it is stored and sent on: without the query of any signed link, which is a credential
 * (#1329). Only the recorded text of tool calls and their output is affected. What a person decides on,
 * what an agent writes, and the command, receipt and digest an approved action is proven by are other
 * fields or other events, and stay exact.
 *
 * A driver that shortens text does this itself first, on the whole text: a shortened link can lose the
 * signature it is recognized by.
 */
export function withoutSignedQueries(payload: SessionEventPayload): SessionEventPayload {
  if (payload.kind !== "tool_call" && payload.kind !== "tool_call_update" && payload.kind !== "command_output") return payload;
  const partial = payload.kind === "tool_call_update" && payload.status !== "completed" && payload.status !== "failed";
  const text = payload.text === undefined ? undefined : partial ? redactPartialToolText(payload.text) : redactSignedUrls(payload.text);
  const title = payload.kind === "command_output" || payload.title === undefined ? undefined : redactSignedUrls(payload.title);
  return {
    ...payload,
    ...(text === undefined ? {} : { text }),
    ...(title === undefined ? {} : { title }),
  } as SessionEventPayload;
}
