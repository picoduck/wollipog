/**
 * Signed links, read offline (#1329): whether a link carries authorization, when it expires, and how to
 * keep its query out of records. The control plane, the browser and the runner share this one parser, so
 * they cannot disagree about a link. Nothing here fetches anything: a link is judged by its host, its
 * query string and the caller's clock.
 */

/** Why an evidence link cannot be opened. A fact read from the link, not a claim about the object. */
export type EvidenceLinkProblem = "no_authorization" | "expired";

/** One link-only evidence item that could not be opened when its decision was denied (#1329). */
export interface UnavailableEvidence {
  evidenceId: string;
  reason: EvidenceLinkProblem;
}

/** The predicate of a sentence about the link: "its link has expired". */
export const EVIDENCE_LINK_PROBLEM_TEXT: Readonly<Record<EvidenceLinkProblem, string>> = {
  no_authorization: "carries no authorization",
  expired: "has expired",
};

/** The one reading of a link: the server that accepts it, the card that shows it and the redactor that
 * finds it in text all use it, so none of them misses a spelling another one takes (`https:host/…`). */
function parseUrl(href: string): URL | null {
  try {
    return new URL(href);
  } catch {
    return null;
  }
}

/** An evidence link: an HTTPS URL without a username or password. Null for anything else. */
export function parseEvidenceLink(uri: string): URL | null {
  const url = parseUrl(uri);
  return url?.protocol === "https:" && !url.username && !url.password ? url : null;
}

/** A query parameter named exactly once; a repeated one is ambiguous, so it reads as absent. */
function only(params: URLSearchParams, name: string): string | null {
  const values = params.getAll(name);
  return values.length === 1 ? values[0]! : null;
}

const SIGNING_TIME = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/u;
/** The Azure SAS end time: a UTC date, or a date and time that names its zone. */
const SAS_TIME = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,7})?)?(?:Z|[+-]\d{2}:\d{2}))?$/u;
/** Below this an `Expires` value is a lifetime or a counter, not an epoch time (September 2001). */
const FIRST_EPOCH_SECONDS = 1_000_000_000;

function signingTime(value: string | null): number | null {
  const match = SIGNING_TIME.exec(value ?? "");
  if (!match) return null;
  const [year, month, day, hour, minute, second] = match.slice(1).map(Number) as [number, number, number, number, number, number];
  const time = Date.UTC(year, month - 1, day, hour, minute, second);
  // Date.UTC rolls an impossible date over; such a value is not a readable time.
  return new Date(time).toISOString().replace(/[-:]|\.000/gu, "") === value ? time : null;
}

/** The end time in a CloudFront custom policy, which is JSON in base64 with three characters exchanged.
 * Null unless its one statement states a readable one. */
function policyExpiry(policy: string | null): number | null {
  try {
    const { Statement: statements } = JSON.parse(atob((policy ?? "").replace(/-/gu, "+").replace(/_/gu, "=").replace(/~/gu, "/"))) as
      { Statement?: Array<{ Condition?: { DateLessThan?: Record<string, unknown> } }> };
    const seconds = Array.isArray(statements) && statements.length === 1
      ? statements[0]?.Condition?.DateLessThan?.["AWS:EpochTime"] : undefined;
    return typeof seconds === "number" && Number.isSafeInteger(seconds) && seconds >= FIRST_EPOCH_SECONDS && seconds < 1e12
      ? seconds * 1000 : null;
  } catch {
    return null;
  }
}

interface SignatureScheme {
  signed: boolean;
  /** Epoch milliseconds, or null when this scheme's expiry is absent or unreadable. */
  expiresAt: number | null;
}

/** Each signing scheme's own signature and expiry, in the order they are preferred. */
function signatureSchemes(params: URLSearchParams): SignatureScheme[] {
  // S3 and Google Cloud Storage V4: a signing time plus a lifetime in seconds.
  const v4 = ["X-Amz", "X-Goog"].map((prefix): SignatureScheme => {
    const signedAt = signingTime(only(params, `${prefix}-Date`));
    const lifetime = only(params, `${prefix}-Expires`) ?? "";
    return {
      signed: Boolean(only(params, `${prefix}-Signature`)),
      expiresAt: signedAt !== null && /^\d{1,9}$/u.test(lifetime) ? signedAt + Number(lifetime) * 1000 : null,
    };
  });
  // S3 V2, Google Cloud Storage V2 and CloudFront's canned policy: epoch seconds.
  const epoch = only(params, "Expires") ?? "";
  const seconds = /^\d{1,12}$/u.test(epoch) ? Number(epoch) : 0;
  // Azure SAS.
  const end = only(params, "se") ?? "";
  const endsAt = SAS_TIME.test(end) ? Date.parse(end) : Number.NaN;
  return [
    ...v4,
    // Key-Pair-Id makes it a CloudFront link; with a custom policy that expires when the policy says, whatever
    // else the query says. Without one, Policy is a parameter like any other.
    params.has("Policy") && params.has("Key-Pair-Id")
      ? { signed: Boolean(only(params, "Signature") && only(params, "Key-Pair-Id")), expiresAt: policyExpiry(only(params, "Policy")) }
      : { signed: Boolean(only(params, "Signature")), expiresAt: seconds >= FIRST_EPOCH_SECONDS ? seconds * 1000 : null },
    { signed: Boolean(only(params, "sig")), expiresAt: Number.isFinite(endsAt) ? endsAt : null },
  ];
}

/** When a signed link stops working, read from its own query string; null when it names no readable
 * expiry. For explaining a link that already failed to load: it does not require the signature. */
export function signedUrlExpiry(href: string): number | null {
  const url = parseUrl(href);
  if (!url) return null;
  return signatureSchemes(url.searchParams).find((scheme) => scheme.expiresAt !== null)?.expiresAt ?? null;
}

/** When an evidence link expires: only a readable expiry beside its own scheme's signature counts. */
export function evidenceLinkExpiry(uri: string): number | null {
  const url = parseUrl(uri);
  if (!url) return null;
  return signatureSchemes(url.searchParams).find((scheme) => scheme.signed && scheme.expiresAt !== null)?.expiresAt ?? null;
}

const AWS_REGION = "[a-z]{2}(?:-[a-z]+)+-\\d+";
/** The S3 REST endpoints, path style or after a bucket: global, regional, dual-stack, FIPS, transfer
 * acceleration, access points (Multi-Region, Object Lambda and Outposts too), directory buckets and VPC
 * endpoints, in the commercial, GovCloud and China partitions. A website endpoint
 * (`s3-website-…`) serves public pages without a signature, so it is not one. */
const S3_REST_HOST = new RegExp(
  "^(?:.+\\.)?(?:s3|s3-external-1|s3[.-]" + AWS_REGION + "|s3-fips[.-]" + AWS_REGION +
  "|s3(?:-fips)?\\.dualstack\\." + AWS_REGION + "|s3-accelerate(?:\\.dualstack)?" +
  "|s3-accesspoint(?:-fips)?(?:\\.dualstack)?\\." + AWS_REGION + "|accesspoint\\.s3-global" +
  "|s3-(?:object-lambda|outposts)(?:-fips)?\\." + AWS_REGION +
  "|s3express-[a-z0-9]+-az\\d+(?:\\.dualstack)?\\." + AWS_REGION + "|vpce-[a-z0-9-]+\\.s3\\." + AWS_REGION + "\\.vpce" + ")\\.amazonaws\\.com(?:\\.cn)?$", "u");

/** The bucket's own subdomain is any DNS name. */
const GCS_HOST = /^(?:.+\.)?storage\.googleapis\.com$/u;

/** The private storage APIs whose hosts are known exactly, each with the query parameters that authorize
 * a request to it. Any other host, a look-alike included, is not judged. */
const STORAGE_APIS: ReadonlyArray<{ host: RegExp; authorization: RegExp }> = [
  {
    host: S3_REST_HOST,
    authorization: /^(?:x-amz-(?:algorithm|credential|date|expires|signedheaders|signature|security-token)|signature|expires|awsaccesskeyid)$/iu,
  },
  {
    // The JSON API also accepts an OAuth token here.
    host: GCS_HOST,
    authorization: /^(?:x-(?:goog|amz)-(?:algorithm|credential|date|expires|signedheaders|signature|security-token)|signature|expires|googleaccessid|awsaccesskeyid|access_token)$/iu,
  },
  {
    host: /^[a-z0-9]{3,24}(?:-secondary)?\.(?:blob\.core\.(?:windows\.net|usgovcloudapi\.net|chinacloudapi\.cn)|z\d{1,2}\.blob\.storage\.azure\.net)$/u,
    authorization: /^(?:sig|se|sp|sv|sr|st|si|spr|sip|ss|srt|skoid|sktid|skt|ske|sks|skv)$/iu,
  },
  {
    host: /^(?:.+\.)?[0-9a-f]{32}(?:\.(?:eu|fedramp))?\.r2\.cloudflarestorage\.com$/u,
    authorization: /^x-amz-(?:algorithm|credential|date|expires|signedheaders|signature|security-token)$/iu,
  },
];

/**
 * Why this link cannot be opened at `now`, or null when it can, or when that cannot be told offline.
 *
 * `no_authorization`: it names a private storage API and none of the parameters that authorize a request
 * to it, whatever else its query says. A public object there reads the same, because the two cannot be
 * told apart without a request. A partial or malformed signature is not judged.
 * `expired`: on any host, a signature whose own readable expiry has passed.
 */
export function evidenceLinkProblem(uri: string, now: number): EvidenceLinkProblem | null {
  const url = parseUrl(uri);
  if (!url) return null;
  const expiresAt = evidenceLinkExpiry(uri);
  if (expiresAt !== null) return now >= expiresAt ? "expired" : null;
  if (url.port !== "") return null;
  const host = url.hostname.replace(/\.$/u, "");
  const api = STORAGE_APIS.find((candidate) => candidate.host.test(host));
  return api && ![...url.searchParams.keys()].some((name) => api.authorization.test(name)) ? "no_authorization" : null;
}

/** The problem with one evidence item's link. An item that names an artifact is judged by the
 * artifact's checked bytes, so its link never matters. */
export function evidenceItemProblem(item: { uri?: string; artifactId?: string }, now: number): EvidenceLinkProblem | null {
  return item.artifactId === undefined && item.uri !== undefined ? evidenceLinkProblem(item.uri, now) : null;
}

/** Every evidence item whose link cannot be opened at `now`, in the request's order. */
export function unavailableEvidence(
  evidence: ReadonlyArray<{ evidenceId: string; uri?: string; artifactId?: string }>, now: number,
): UnavailableEvidence[] {
  return evidence.flatMap((item) => {
    const reason = evidenceItemProblem(item, now);
    return reason ? [{ evidenceId: item.evidenceId, reason }] : [];
  });
}

/** "2 of 5 evidence items were unavailable when this was decided.": a fact about that moment, never the
 * reason for the decision. Null when none was. */
export function unavailableEvidenceSentence(unavailable: number, total: number): string | null {
  if (unavailable < 1) return null;
  return total === 1 ? "The evidence item was unavailable when this was decided."
    : `${unavailable} of ${total} evidence items ${unavailable === 1 ? "was" : "were"} unavailable when this was decided.`;
}

/** What stands for a signed link's query wherever it was removed. */
export const REDACTED_QUERY = "[redacted]";

/** Parameters that hold a signature or the credential beside it. One of them marks a signed link. */
const SIGNATURE_NAME = /^(?:x-(?:amz|goog)-(?:signature|credential|security-token)|signature|sig)$/iu;
/** Google Cloud Storage also accepts an OAuth token in the query. It is a credential of the evidence link
 * there; on any other host the name says nothing about a signed link, so it is left alone. */
const ACCESS_TOKEN_NAME = /^access_token$/iu;
/** Parameters that only signed links carry, by name or by the shape of their value. In a link cut off
 * before its signature arrived, they are the sign that one was coming. */
const SIGNING_PARAMETER = /^(?:x-(?:amz|goog)-(?:algorithm|date|expires|signedheaders)=|(?:awsaccesskeyid|googleaccessid|key-pair-id|skoid|sktid)=|expires=\d{9}|policy=eyJ|(?:se|st|sv|ske|skt|skv)=\d{4}-\d{2}-\d{2})/iu;

/** A link in text with its JSON, HTML, shell and Markdown escapes undone, only for reading it. A backslash
 * before a letter or digit stays: it is a line break or tab that JSON wrote, or a raw one of the link's. */
function unescaped(link: string): string {
  return link.replace(/\\+/gu, "\\")
    .replace(/\\u([0-9a-f]{4})/giu, (_match, code: string) => String.fromCharCode(Number.parseInt(code, 16)))
    .replace(/\\(?=[^a-z0-9\s])/giu, "").replace(/&(?:amp;)+/giu, "&");
}

function percentDecoded(text: string): string {
  return text.replace(/%([0-9a-f]{2})/giu, (_match, code: string) => String.fromCharCode(Number.parseInt(code, 16)));
}

/** A link's address, before its `?`, and the parts of its query as they are written, split where the URL
 * parser splits them: at `&` only. A part that names another link, with a host, has the first `?` of that link
 * to split at too. */
interface LinkParts {
  address: string;
  parts: string[];
  parameters: Array<{ name: string; value: string }>;
}

function linkParts(link: string): LinkParts {
  const text = unescaped(link);
  const question = text.indexOf("?");
  const parts = question < 0 ? [] : text.slice(question + 1).split("&").flatMap((part) => {
    const split: string[] = [];
    let from = 0;
    let nested = false;
    for (const { 0: found, index } of part.matchAll(/https?:(?=[\\/]*[^\\/?])|\?/giu)) {
      if (nested && found === "?") {
        split.push(part.slice(from, index));
        from = index + 1;
      }
      nested = found !== "?";
    }
    return [...split, part.slice(from)];
  });
  return {
    address: question < 0 ? text : text.slice(0, question),
    parts,
    parameters: parts.flatMap((part) => {
      const equals = part.indexOf("=");
      return equals < 0 ? [] : [{ name: percentDecoded(part.slice(0, equals)), value: part.slice(equals + 1) }];
    }),
  };
}

/** Whether `test` holds for a link, or for one that a part of its query holds, percent-encoded up to
 * `encodings` times. Any other encoded value is only data, whatever words are in it. */
function someLink(link: string, test: (link: LinkParts) => boolean, encodings = 2): boolean {
  const read = linkParts(link);
  if (test(read)) return true;
  return read.parts.some((part) => {
    let text = part;
    for (let left = encodings - 1; left >= 0 && text.includes("%"); left--) {
      text = percentDecoded(text);
      const nested = text.search(/https?:/iu);
      if (nested >= 0 && someLink(text.slice(nested), test, left)) return true;
    }
    return false;
  });
}

/** Enough of a link's end to hold any unfinished escape. */
const TAIL_LENGTH = 64;
/** What follows a link's scheme: any number of slashes, as the URL parser takes them, then a user, host and port. */
const AUTHORITY = /([\\/]*)([^\\/?#]*)/uy;

/** The links in `text`, but for those that are part of a path (`/https://…`, `source=https://…`). One that begins
 * `text`, or is the first after a line break or tab that JSON wrote, never is. */
function joinedLinks(text: string): RegExpExecArray[] {
  let first = true;
  return [...text.matchAll(/\\[bfnrt]|https?:/giu)].filter(({ 0: found, index }) => {
    const standsAlone = first || !/[\w/=]/u.test(text[index - 1]!);
    first = found.startsWith("\\");
    return !first && standsAlone;
  });
}

/** Whether one of the links in `text` is on Google Cloud Storage. `joined`: only one of the
 * {@link joinedLinks}. One that is part of a path is only a name there: the query belongs to the link around it. */
function namesGcs(text: string, joined: boolean): boolean {
  // Links written one after another are read once: they end in the same host.
  let end = -1, user = 0, read = -1, gcs = false;
  return (joined ? joinedLinks(text) : [...text.matchAll(/https?:/giu)]).some(({ 0: found, index }) => {
    let start = index + found.length;
    if (start >= end) {
      AUTHORITY.lastIndex = start;
      const [, slashes, authority] = AUTHORITY.exec(text)!;
      start += slashes!.length;
      end = start + authority!.length;
      user = start + authority!.lastIndexOf("@") + 1;
    }
    start = Math.max(start, user);
    if (start === read) return gcs;
    read = start;
    const host = text.slice(start, end);
    // Only a port follows a colon in a host.
    gcs = !/:(?!\d*$)/u.test(host) && GCS_HOST.test(parseUrl(`https://${host}`)?.hostname.replace(/\.$/u, "") ?? "");
    return gcs;
  });
}

/** What stands for the address of an unfinished link that is too long to hold: the same without its escapes
 * and repeated slashes, or else its end and the one thing about the rest that its query is judged by. Null when
 * the host is too long to be known yet. */
function shortAddress(address: string): string | null {
  const unfinished = /'?(?:\\+(?:u[0-9a-f]{0,3})?)?$/iu.exec(address.slice(-TAIL_LENGTH))![0];
  // What would end the link once its escape is undone may not do so here.
  const read = unescaped(address.slice(0, address.length - unfinished.length))
    .replace(new RegExp(`[${LINK_ENDS}']`, "gu"), "-").replace(/(https?:)[\\/]+/giu, "$1//");
  if (read.length <= OPEN_LINK_LIMIT) return read + unfinished;
  // Only the last of the links joined in it can have a host that still goes on.
  const last = joinedLinks(read).at(-1)!.index;
  const known = /^https?:[\\/]*[^\\/?#]+[\\/?#]/iu.test(read.slice(last));
  if (!known && read.length - last > OPEN_LINK_LIMIT) return null;
  const end = known ? read.slice(-TAIL_LENGTH) : read.slice(last - 1);
  return (namesGcs(read, true) ? "https://storage.googleapis.com/" : "https://-/") + end + unfinished;
}

/** Whether a link's query authorizes a request. */
function carriesCredential(link: string): boolean {
  return someLink(link, ({ address, parts, parameters }) =>
    parameters.some(({ name }) => SIGNATURE_NAME.test(name)) ||
    (parameters.some(({ name }) => ACCESS_TOKEN_NAME.test(name)) &&
      (namesGcs(address, true) || parts.some((part) => namesGcs(percentDecoded(percentDecoded(part)), false)))));
}

/** Whether a link that was cut off shows that a signature was coming. */
function wasBeingSigned(link: string): boolean {
  return someLink(link, ({ parameters }) => parameters.some(({ name, value }) => SIGNING_PARAMETER.test(`${name}=${value}`)));
}

/** One link with its signed query replaced, or null when it carries no signature. */
export function redactSignedUrl(uri: string): string | null {
  const url = parseUrl(uri);
  if (!url) return null;
  if (carriesCredential(`${url.origin}${url.pathname}${url.search}`)) return `${url.origin}${url.pathname}?${REDACTED_QUERY}`;
  // A fragment can hold a signed link of its own.
  const redacted = redactSignedUrls(uri);
  return redacted === uri ? null : redacted;
}

/**
 * Whether a link that carries a credential, as the URL parser reads it, is written with a raw character that
 * would end it in text, so that its credential could not be found there. Such a character can always be
 * percent-encoded. False for any other link.
 */
export function signedLinkHasRawCharacter(uri: string): boolean {
  const url = parseUrl(uri);
  // The URL parser drops whitespace around the link, and so does this. It escapes nothing with a backslash.
  return url !== null && RAW_CHARACTER.test(uri.trim()) && redactSignedUrl(url.href.replaceAll("\\", "%5C")) !== null;
}

/** What ends a link in text: whitespace, a double quote, an angle bracket, a backtick or a control
 * character, as itself or as JSON escapes it. The URL parser reads past them, so a new link that carries a
 * credential is not taken with one in it: {@link signedLinkHasRawCharacter}. */
const LINK_ENDS = "\\s\"<>`\\u0000-\\u001f";
const ESCAPED_LINK_ENDS = "0[0-9a-f]|1[0-9a-f]|20|22|3c|3e|60";
/** A single quote belongs to a link only in the middle, so a shell-quoted link ends at its quote. */
const AFTER_INNER_QUOTE = "(?:[\\w&%;=.~-]|\\\\+u00(?:2[56de]|3[0-9bd]|[46][1-9a-f]|[57][0-9a]|5f|7e))";
const INNER_QUOTE = `'(?=${AFTER_INNER_QUOTE})`;
/** A link's scheme and everything before its query, in any spelling {@link parseUrl} may take: slashes after
 * the scheme can be missing, and a backslash reads as one. Escapes that JSON, a shell or Markdown writes
 * (`\/`, `\u002d`, `\_`) belong to it too. */
const LINK_ADDRESS = `https?:(?:[^${LINK_ENDS}'\\\\?]|${INNER_QUOTE}|\\\\+(?!u00(?:${ESCAPED_LINK_ENDS}|3f))[^${LINK_ENDS}'\\\\?])*`;
/** Its query, up to the `#` after it: what follows that may be another link. There a backslash before one of
 * the letters JSON uses is the line break or tab after the link. */
const LINK_QUERY = `(?:\\\\*\\?|\\\\+u003f)(?:[^${LINK_ENDS}'\\\\#]|${INNER_QUOTE}|\\\\+(?:[^${LINK_ENDS}'\\\\#bfnrtu]|u(?!00(?:${ESCAPED_LINK_ENDS}|23))[0-9a-f]{4}))*`;
const LINK = new RegExp(`${LINK_ADDRESS}(?:${LINK_QUERY})?`, "giu");
/** The same, for text that may stop anywhere: an escape or a quote at the very end may still go on. */
const OPEN_LINK = new RegExp(`${LINK_ADDRESS}(?:${LINK_QUERY})?(?:(?:'|'?\\\\+(?:u[0-9a-f]{0,3})?)$)?`, "giu");
/** A raw character that ends a link in text, or can: a backslash does in the query, or once JSON escaped it. */
const RAW_CHARACTER = new RegExp(`[${LINK_ENDS}\\\\]|'(?!${AFTER_INNER_QUOTE})`, "u");
/** The start of a link's scheme at the very end of the text. */
const OPEN_SCHEME = /h(?:t(?:t(?:ps?)?)?)?$/iu;
/** Punctuation after a link that belongs to the prose or markup around it. */
const TRAILING_PUNCTUATION = "'.,;:!)]}";

/** Where the run of `characters` that ends `text` at `end` starts. */
function runStart(text: string, end: number, characters: string): number {
  let start = end;
  while (start > 0 && characters.includes(text[start - 1]!)) start--;
  return start;
}

export interface QuerySpan { start: number; end: number }

/** The query of `link`, without its `?` or the punctuation that follows the link. */
function querySpan(link: string): QuerySpan | null {
  const question = /\?|\\u003f/iu.exec(link);
  if (!question) return null;
  const start = question.index + question[0].length;
  return { start, end: Math.max(start, runStart(link, link.length, TRAILING_PUNCTUATION)) };
}

/**
 * Text with the query of every signed link replaced by `[redacted]`; everything else is returned as it
 * was. Pass the whole text: a link that was already shortened may have lost the signature it is
 * recognized by. For text that arrives in pieces, use {@link SignedUrlStreamRedactor}.
 */
export function redactSignedUrls(text: string): string {
  return withoutSpans(text, signedQuerySpans(text));
}

function withoutSpans(text: string, spans: readonly QuerySpan[]): string {
  let kept = "";
  let read = 0;
  for (const { start, end } of spans) {
    kept += text.slice(read, start) + REDACTED_QUERY;
    read = end;
  }
  return kept + text.slice(read);
}

/** Where the query of every signed link in `text` is, in order. */
export function signedQuerySpans(text: string): QuerySpan[] {
  if (!/\?|u003f/iu.test(text)) return [];
  return [...text.matchAll(LINK)].flatMap(({ 0: link, index }) => {
    const span = querySpan(link);
    return span && carriesCredential(link.slice(0, span.end)) ? [{ start: index + span.start, end: index + span.end }] : [];
  });
}

/** Where the link, or the start of a link's scheme, that ends `text` and may still go on starts. The length
 * of `text` when it ends in none. */
function openLinkStart(text: string): number {
  for (const match of text.matchAll(OPEN_LINK)) {
    if (match.index + match[0].length === text.length) return match.index;
  }
  return OPEN_SCHEME.exec(text)?.index ?? text.length;
}

/** The longest query held back while it is unknown whether its link is signed. */
const OPEN_LINK_LIMIT = 16_384;
const UNFINISHED_ESCAPE = /\\+(?:u[0-9a-f]{0,3})?$/iu;
/** Stands for the part of a link that came before the text at hand. */
const EARLIER_LINK = "https://-/?-";

/** Where a link that ends `text` and may still go on ends for now, before an unfinished escape or
 * punctuation that may prove to follow it. */
function openLinkEnd(text: string): number {
  const escape = UNFINISHED_ESCAPE.exec(text.slice(-TAIL_LENGTH))?.[0].length ?? 0;
  return runStart(text, text.length - escape, TRAILING_PUNCTUATION);
}

/** Where the link that `text` begins inside ends, before the punctuation that follows it. */
function linkEnd(text: string): number {
  const length = `${EARLIER_LINK}${text}`.matchAll(OPEN_LINK).next().value![0].length - EARLIER_LINK.length;
  return length === text.length ? length : runStart(text, length, TRAILING_PUNCTUATION);
}

/** One link of a stream, as far as it is known. The stream keeps it up to date, also for those who took it
 * while it was not decided yet. */
export interface StreamLink {
  /** Null while the link may still go on and prove to be signed. */
  signed: boolean | null;
  /** Once decided, the query as {@link SignedUrlStreamRedactor} returned it. */
  rest: string;
}

/** A link known to be signed. */
const SIGNED: StreamLink = Object.freeze({ signed: true, rest: REDACTED_QUERY });

/** A part of some text that belongs to the query of a link. */
export interface QueryPart extends QuerySpan { of: StreamLink }

/**
 * {@link redactSignedUrls} for one stream of text that may be cut anywhere, including inside a link, a
 * parameter name or an escape. The query of a link that may still go on is held back until the link ends
 * or proves to be signed, so none of a signed query is ever returned. A query that outgrows
 * `OPEN_LINK_LIMIT` before that is replaced as if it were signed, and so is the rest of a link whose host does.
 */
export class SignedUrlStreamRedactor {
  /** The unfinished link that ended the previous piece, of which `returned` characters were returned. */
  private open = "";
  private returned = 0;
  /** The link that ended what was pushed so far, if any. */
  private current: StreamLink | null = null;
  /** Whether the rest of the current link is being dropped, however long it is. */
  private dropping = false;
  /** The end of what was dropped, which belongs to the text after the link if the link ends there. */
  private dropped = "";
  /** What was pushed last holds these parts of the queries of links that are, or may prove to be, signed. */
  parts: QueryPart[] = [];
  private pushed = 0;

  /** The link that ended what was pushed so far. Null when none did. */
  get link(): StreamLink | null {
    return this.current;
  }

  /** The link whose query is being held back because it may still prove to be signed. */
  get held(): StreamLink | null {
    return this.open.length > this.returned ? this.current : null;
  }

  push(piece: string): string {
    this.parts = [];
    this.pushed = piece.length;
    if (!piece) return piece;
    return this.dropping ? this.drop(piece) : this.scan(piece);
  }

  /** The stream ended: what was held back, without the query of a link cut off before its signature. */
  flush(): string {
    const { open, returned, dropped, current } = this;
    this.open = this.dropped = "";
    this.returned = 0;
    this.dropping = false;
    const signed = wasBeingSigned(open);
    const rest = signed ? REDACTED_QUERY : open.slice(returned);
    if (current?.signed === null) Object.assign(current, { signed, rest });
    return open.length <= returned ? dropped : rest;
  }

  /** `text` ends where what was pushed last does. */
  private note(text: string, start: number, end: number, of: StreamLink): void {
    const earlier = text.length - this.pushed;
    const from = Math.max(0, start - earlier);
    if (end - earlier > from) this.parts.push({ start: from, end: end - earlier, of });
  }

  private scan(piece: string): string {
    const text = this.open + piece;
    const start = openLinkStart(text);
    const earlier = this.open ? this.current : null;
    if (earlier && start > 0) decide(earlier, text.slice(0, start), this.open.length);
    this.current = start === text.length ? null : start === 0 && earlier ? earlier : { signed: null, rest: "" };
    // Redaction keeps a link up to its query, and no more than that of the open one was returned.
    const ended = text.slice(0, start);
    const spans = signedQuerySpans(ended);
    for (const span of spans) this.note(text, span.start, span.end, SIGNED);
    let output = withoutSpans(ended, spans).slice(this.returned);
    const link = text.slice(start);
    const returned = Math.max(0, this.returned - start);
    this.open = "";
    this.returned = 0;
    const span = querySpan(link);
    if (!span) {
      output += link.slice(returned);
      const open = link.length > OPEN_LINK_LIMIT ? shortAddress(link) : link;
      if (open === null) return output + this.startDropping("");
      this.open = open;
      this.returned = open.length;
      return output;
    }
    output += link.slice(returned, span.start);
    const address = link.length > 2 * OPEN_LINK_LIMIT ? shortAddress(link.slice(0, span.start)) : link.slice(0, span.start);
    if (address === null || carriesCredential(link.slice(0, span.end)) || link.length - span.start > OPEN_LINK_LIMIT) {
      return output + this.startDropping(link.slice(span.start));
    }
    this.note(link, span.start, openLinkEnd(link), this.current!);
    this.open = address + link.slice(span.start);
    this.returned = span.start - (link.length - this.open.length);
    return output;
  }

  /** The current link is, or counts as, signed: `rest` of it is left out, and so is what still comes. */
  private startDropping(rest: string): string {
    this.dropping = true;
    Object.assign(this.current!, { signed: true, rest: REDACTED_QUERY });
    return REDACTED_QUERY + this.drop(rest);
  }

  private drop(piece: string): string {
    const text = this.dropped + piece;
    this.dropped = "";
    const end = linkEnd(text);
    const open = end === text.length;
    this.note(text, 0, open ? openLinkEnd(text) : end, this.current ?? SIGNED);
    if (open) {
      this.dropped = text.slice(Math.max(text.length - TAIL_LENGTH, openLinkEnd(text)));
      return "";
    }
    this.dropping = false;
    return this.scan(text.slice(end));
  }
}

/** The link that `text` starts with has ended. Its first `held` characters were held back, punctuation after
 * the link included. */
function decide(link: StreamLink, text: string, held: number): void {
  const match = text.matchAll(LINK).next().value;
  const span = match?.index === 0 ? querySpan(match[0]) : null;
  link.signed = span !== null && carriesCredential(match![0].slice(0, span.end));
  if (link.signed) link.rest = REDACTED_QUERY;
  else if (span) link.rest = text.slice(span.start, Math.max(span.end, held));
}
