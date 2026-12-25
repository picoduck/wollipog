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

function parseUrl(href: string): URL | null {
  try {
    return new URL(href);
  } catch {
    return null;
  }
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
  // S3 V2, Google Cloud Storage V2 and CloudFront: epoch seconds.
  const epoch = only(params, "Expires") ?? "";
  const seconds = /^\d{1,12}$/u.test(epoch) ? Number(epoch) : 0;
  // Azure SAS.
  const end = only(params, "se") ?? "";
  const endsAt = SAS_TIME.test(end) ? Date.parse(end) : Number.NaN;
  return [
    ...v4,
    { signed: Boolean(only(params, "Signature")), expiresAt: seconds >= FIRST_EPOCH_SECONDS ? seconds * 1000 : null },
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

/** The private storage APIs whose hosts are known exactly, each with the query parameters that authorize
 * a request to it. Any other host, a look-alike included, is not judged. */
const STORAGE_APIS: ReadonlyArray<{ host: RegExp; authorization: RegExp }> = [
  {
    host: S3_REST_HOST,
    authorization: /^(?:x-amz-(?:algorithm|credential|date|expires|signedheaders|signature|security-token)|signature|expires|awsaccesskeyid)$/iu,
  },
  {
    // The bucket's own subdomain is any DNS name; the JSON API also accepts an OAuth token here.
    host: /^(?:.+\.)?storage\.googleapis\.com$/u,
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
const SIGNATURE_PARAMETER = /[?&;](?:x-(?:amz|goog)-(?:signature|credential|security-token)|signature|sig)=/iu;
/** Google Cloud Storage also accepts an OAuth token in the query. It is a credential of the evidence link
 * there; on any other host the name says nothing about a signed link, so it is left alone. */
const ACCESS_TOKEN_PARAMETER = /[?&;]access_token=/iu;
const ACCESS_TOKEN_HOST = /https?:\/\/(?:[^/?#\s@]*@)?(?:[\w-]+\.)*storage\.googleapis\.com\.?(?::\d*)?(?![\w.:@-])/giu;
/** Whether a link's query authorizes a request. A link can carry another one, in its query or joined to
 * it by punctuation such as Markdown's `](`, so the host is looked for in each. One that is part of the path
 * (`/https://…`, `source=https://…`) is only a name there: the query belongs to the link around it. */
function carriesCredential(link: string): boolean {
  const query = unescapedQuery(link);
  if (SIGNATURE_PARAMETER.test(query)) return true;
  if (!ACCESS_TOKEN_PARAMETER.test(query)) return false;
  if (query.search(ACCESS_TOKEN_HOST) >= 0) return true;
  const path = unescaped(link.slice(0, link.indexOf("?")));
  return [...path.matchAll(ACCESS_TOKEN_HOST)].some(({ index }) => index === 0 || !/[\w/=]/u.test(path[index - 1]!));
}
/** Parameters that only signed links carry, by name or by the shape of their value. In a link cut off
 * before its signature arrived, they are the sign that one was coming. */
const SIGNING_PARAMETER = /[?&;](?:x-(?:amz|goog)-(?:algorithm|date|expires|signedheaders)=|(?:awsaccesskeyid|googleaccessid|key-pair-id|skoid|sktid)=|expires=\d{9}|policy=eyJ|(?:se|st|sv|ske|skt|skv)=\d{4}-\d{2}-\d{2})/iu;

/** A link with its JSON, HTML, shell and percent escapes undone, only for finding parameter names. */
function unescaped(link: string): string {
  let text = link.replace(/\\+/gu, "\\").replace(/\\u([0-9a-f]{4})/giu, (_match, code: string) => String.fromCharCode(Number.parseInt(code, 16)))
    .replace(/\\(?=[^\w\s])/gu, "").replace(/&amp;/giu, "&");
  for (let pass = 0; pass < 2; pass++) {
    text = text.replace(/%([0-9a-f]{2})/giu, (_match, code: string) => String.fromCharCode(Number.parseInt(code, 16)));
  }
  return text;
}

/** A link's query from its `?`, with its escapes undone. An escaped `?` before that is part of the path. */
function unescapedQuery(link: string): string {
  const question = link.indexOf("?");
  return question < 0 ? "" : unescaped(link.slice(question));
}

/** One link with its signed query replaced, or null when it carries no signature. */
export function redactSignedUrl(uri: string): string | null {
  const url = parseUrl(uri);
  return url && carriesCredential(`${url.origin}${url.pathname}${url.search}`)
    ? `${url.origin}${url.pathname}?${REDACTED_QUERY}` : null;
}

/** A link in text runs to whitespace, a double quote, an angle bracket or a backtick, and to the `#` after
 * its query: what follows that may be another link. Escapes that JSON writes inside a string (`\/`,
 * `\u0026`) and a shell writes in a word (`\&`) belong to it, except those that spell one of those ends. A
 * single quote belongs to it only in the middle, so a shell-quoted link ends at its quote. */
const linkCharacters = (end: "?" | "#") => `(?:[^\\s"<>\`'\\\\\\u0000-\\u001f${end}]|'(?=[\\w&%;=.~-])` +
  `|\\\\+(?:[/&=%+~,;:!$*()@${end === "?" ? "#" : "?"}]|u(?!00(?:0[0-9a-f]|1[0-9a-f]|20|22|3c|3e|60))[0-9a-f]{4}))*`;
const LINK_TEXT = `https?:(?:\\\\*\\/){2}${linkCharacters("?")}(?:\\\\*\\?${linkCharacters("#")})?`;
const LINK = new RegExp(LINK_TEXT, "giu");
/** The same, for text that may stop anywhere: an escape or a quote at the very end may still go on. */
const OPEN_LINK = new RegExp(`${LINK_TEXT}(?:(?:'|\\\\+(?:u[0-9a-f]{0,3})?)$)?`, "giu");
/** The start of a link's scheme at the very end of the text. */
const OPEN_SCHEME = /h(?:t(?:t(?:p(?:s?(?::(?:\\*(?:\/\\*)?)?)?)?)?)?)?$/iu;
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
  const question = link.indexOf("?");
  if (question < 0) return null;
  const start = question + 1;
  return { start, end: Math.max(start, runStart(link, link.length, TRAILING_PUNCTUATION)) };
}

/**
 * Text with the query of every signed link replaced by `[redacted]`; everything else is returned as it
 * was. Pass the whole text: a link that was already shortened may have lost the signature it is
 * recognized by. For text that arrives in pieces, use {@link SignedUrlStreamRedactor}.
 */
export function redactSignedUrls(text: string): string {
  let kept = "";
  let read = 0;
  for (const { start, end } of signedQuerySpans(text)) {
    kept += text.slice(read, start) + REDACTED_QUERY;
    read = end;
  }
  return kept + text.slice(read);
}

/** Where the query of every signed link in `text` is, in order. */
export function signedQuerySpans(text: string): QuerySpan[] {
  if (!text.includes("?")) return [];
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
/** Enough of a link's start to name its host, and of its end to hold any unfinished escape. */
const HOST_LENGTH = 1024;
const TAIL_LENGTH = 64;
const UNFINISHED_ESCAPE = /\\+(?:u[0-9a-f]{0,3})?$/iu;
/** Stands for the part of a link that came before the text at hand. */
const EARLIER_LINK = "https://-/?-";

/** The end of `text` when it is a link that may still go on, for {@link signedLinkPieces}. One that is too long to
 * keep is replaced by a short one that is judged the same. */
export function unfinishedLink(text: string): string {
  const link = text.slice(openLinkStart(text));
  if (link.length <= OPEN_LINK_LIMIT) return link;
  return link.includes("?") ? "https://-/?sig=-" : link.slice(0, HOST_LENGTH) + link.slice(-TAIL_LENGTH);
}

/** Longer than any parameter name. */
const NAME_LENGTH = 64;

/** A piece of a signed link's query, from `start` to `end` in one run. */
export interface SignedLinkPiece {
  run: number;
  start: number;
  end: number;
  /** Its link ends the stream so far, so that link's verdict is the stream's. */
  ending: boolean;
  /** More of the link may follow at `end`. */
  open: boolean;
  /** The run holds the whole link, so it is recognized there by itself. */
  whole: boolean;
}

/**
 * The queries of the signed links one stream printed, in pieces. `runs` are what it printed, in order, where
 * something else stands between two runs, and `before` is the unfinished link that came before them. A link that ends the last run counts as signed when
 * `ending` says so, because only the stream knows what may follow. A piece that holds nothing but part of a
 * parameter's name is left out: it says nothing, and other text may well use the word.
 */
export function signedLinkPieces(before: string, runs: readonly string[], ending: boolean): SignedLinkPiece[] {
  const whole = before + runs.join("");
  const pieces: SignedLinkPiece[] = [];
  let run = 0;
  let runStart = before.length;
  for (const { 0: link, index } of whole.matchAll(OPEN_LINK)) {
    while (run < runs.length && runStart + runs[run]!.length <= index) runStart += runs[run++]!.length;
    if (run >= runs.length) break;
    const span = querySpan(link);
    if (!span) continue;
    const inOneRun = index >= runStart && index + link.length <= runStart + runs[run]!.length;
    const last = ending && index + link.length === whole.length;
    // A link that stands in one run and is not known to be signed yet is an undecidedLink.
    if ((!last || inOneRun) && !carriesCredential(link.slice(0, span.end))) continue;
    const end = index + span.end;
    for (let at = run, start = runStart; at < runs.length && start < end; start += runs[at++]!.length) {
      const from = Math.max(start, index + span.start);
      const to = Math.min(start + runs[at]!.length, end);
      const text = whole.slice(from, to);
      const inName = !/[=&;%\\]/u.test(text) && /[?&;][^=&;%\\]*$/u.test(whole.slice(Math.max(index + span.start - 1, from - NAME_LENGTH), from));
      if (text && !inName) pieces.push({ run: at, start: from - start, end: to - start, ending: last, open: last && to === end, whole: inOneRun });
    }
  }
  return pieces;
}

/** The link that ends `text` with an unfinished query, not known to be signed yet, and where that query
 * starts in it. Null when there is none. */
export function undecidedLink(text: string): { link: string; query: number } | null {
  const link = text.slice(openLinkStart(text));
  const span = querySpan(link);
  return span && span.start < link.length && !carriesCredential(link) ? { link, query: span.start } : null;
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

/**
 * {@link redactSignedUrls} for one stream of text that may be cut anywhere, including inside a link, a
 * parameter name or an escape. The query of a link that may still go on is held back until the link ends
 * or proves to be signed, so none of a signed query is ever returned. A query that outgrows
 * `OPEN_LINK_LIMIT` before that is replaced as if it were signed.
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

  /** The link that ended what was pushed so far. Null when none did. */
  get link(): StreamLink | null {
    return this.current;
  }

  /** The link whose query is being held back because it may still prove to be signed. */
  get held(): StreamLink | null {
    return this.open.length > this.returned ? this.current : null;
  }

  push(piece: string): string {
    if (!piece) return piece;
    return this.dropping ? this.drop(piece) : this.scan(piece);
  }

  /** The stream ended: what was held back, without the query of a link cut off before its signature. */
  flush(): string {
    const { open, returned, dropped, current } = this;
    this.open = this.dropped = "";
    this.returned = 0;
    this.dropping = false;
    const signed = SIGNING_PARAMETER.test(unescapedQuery(open));
    const rest = signed ? REDACTED_QUERY : open.slice(returned);
    if (current?.signed === null) Object.assign(current, { signed, rest });
    return open.length <= returned ? dropped : rest;
  }

  private scan(piece: string): string {
    const text = this.open + piece;
    const start = openLinkStart(text);
    const earlier = this.open ? this.current : null;
    if (earlier && start > 0) decide(earlier, text.slice(0, start));
    this.current = start === text.length ? null : start === 0 && earlier ? earlier : { signed: null, rest: "" };
    // Redaction keeps a link up to its query, and no more than that of the open one was returned.
    let output = redactSignedUrls(text.slice(0, start)).slice(this.returned);
    const link = text.slice(start);
    const returned = Math.max(0, this.returned - start);
    this.open = "";
    this.returned = 0;
    const span = querySpan(link);
    if (!span) {
      output += link.slice(returned);
      this.open = link.length > OPEN_LINK_LIMIT ? link.slice(0, HOST_LENGTH) + link.slice(-TAIL_LENGTH) : link;
      this.returned = this.open.length;
      return output;
    }
    output += link.slice(returned, span.start);
    if (carriesCredential(link.slice(0, span.end)) || link.length - span.start > OPEN_LINK_LIMIT) {
      this.dropping = true;
      Object.assign(this.current!, { signed: true, rest: REDACTED_QUERY });
      return output + REDACTED_QUERY + this.drop(link.slice(span.start));
    }
    this.open = link.length > 2 * OPEN_LINK_LIMIT ? link.slice(0, HOST_LENGTH) + link.slice(span.start - 1) : link;
    this.returned = span.start - (link.length - this.open.length);
    return output;
  }

  private drop(piece: string): string {
    const text = this.dropped + piece;
    this.dropped = "";
    const end = linkEnd(text);
    if (end === text.length) {
      const escape = UNFINISHED_ESCAPE.exec(text.slice(-TAIL_LENGTH))?.[0].length ?? 0;
      this.dropped = text.slice(Math.max(text.length - TAIL_LENGTH, runStart(text, text.length - escape, TRAILING_PUNCTUATION)));
      return "";
    }
    this.dropping = false;
    return this.scan(text.slice(end));
  }
}

/** The link that `text` starts with has ended. */
function decide(link: StreamLink, text: string): void {
  const match = text.matchAll(LINK).next().value;
  const span = match?.index === 0 ? querySpan(match[0]) : null;
  link.signed = span !== null && carriesCredential(match![0].slice(0, span.end));
  if (link.signed) link.rest = REDACTED_QUERY;
  else if (span) link.rest = match![0].slice(span.start, Math.max(span.start, runStart(match![0], match![0].length, TRAILING_PUNCTUATION)));
}
