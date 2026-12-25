import { SignedUrlStreamRedactor, redactSignedUrls, type SessionEventPayload } from "@wollipog/protocol";

/** Tool text that may still stop in the middle of a link, such as the output of a command so far. When it
 * does, that link's query is kept only if nothing in it shows that a signature may follow. */
export function redactPartialToolText(text: string): string {
  const redactor = new SignedUrlStreamRedactor();
  return redactor.push(text) + redactor.flush();
}

/** Tool text without signed queries and without any run of 16 or more characters that are not whitespace
 * ("…"). For text that may repeat a part of a signed link, which nothing in the part itself shows. */
export function withoutLongStrings(text: string): string {
  return redactSignedUrls(text).replace(/\S{16,}/gu, "…");
}

/**
 * A tool event as it is stored and sent on: without the query of any signed link, which is a credential
 * (#1329). Only the recorded text of tool calls and their results is affected. What a person decides on,
 * what an agent writes, and the command, receipt and digest an approved action is proven by are other
 * fields or other events, and stay exact.
 *
 * Command output is redacted where it is read, each stream by itself: here, what two streams printed one
 * after the other could look like one link.
 *
 * A driver that shortens text does this itself first, on the whole text: a shortened link can lose the
 * signature it is recognized by.
 */
export function withoutSignedQueries(payload: SessionEventPayload): SessionEventPayload {
  if (payload.kind !== "tool_call" && payload.kind !== "tool_call_update") return payload;
  const partial = payload.kind === "tool_call_update" && payload.status !== "completed" && payload.status !== "failed";
  const text = payload.text === undefined ? undefined : partial ? redactPartialToolText(payload.text) : redactSignedUrls(payload.text);
  const title = payload.title === undefined ? undefined : redactSignedUrls(payload.title);
  return {
    ...payload,
    ...(text === undefined ? {} : { text }),
    ...(title === undefined ? {} : { title }),
  } as SessionEventPayload;
}
