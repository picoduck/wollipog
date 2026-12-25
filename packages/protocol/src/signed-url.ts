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
 * acceleration and access points, in the commercial, GovCloud and China partitions. A website endpoint
 * (`s3-website-…`) serves public pages without a signature, so it is not one. */
const S3_REST_HOST = new RegExp(
  "^(?:.+\\.)?(?:s3|s3-external-1|s3[.-]" + AWS_REGION + "|s3-fips[.-]" + AWS_REGION +
  "|s3(?:-fips)?\\.dualstack\\." + AWS_REGION + "|s3-accelerate(?:\\.dualstack)?" +
  "|s3-accesspoint(?:-fips)?(?:\\.dualstack)?\\." + AWS_REGION + ")\\.amazonaws\\.com(?:\\.cn)?$", "u");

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
const ACCESS_TOKEN_LINK = /^https?:(?:\\*\/){2}(?:[^/?#\\]*[.@])?storage\.googleapis\.com(?![\w-])(?!\.[\w-])/iu;
/** Whether `query`, unescaped, holds what authorizes a request to `link`. */
const carriesCredential = (link: string, query: string): boolean =>
  SIGNATURE_PARAMETER.test(query) || (ACCESS_TOKEN_PARAMETER.test(query) && ACCESS_TOKEN_LINK.test(link));
/** Parameters that only signed links carry, by name or by the shape of their value. In a link cut off
 * before its signature arrived, they are the sign that one was coming. */
const SIGNING_PARAMETER = /[?&;](?:x-(?:amz|goog)-(?:algorithm|date|expires|signedheaders)=|(?:awsaccesskeyid|googleaccessid|key-pair-id|skoid|sktid)=|expires=\d{9}|policy=eyJ|(?:se|st|sv|ske|skt|skv)=\d{4}-\d{2}-\d{2})/iu;

/** A query with its JSON, HTML and percent escapes undone, only for finding parameter names. */
function unescapedQuery(query: string): string {
  let text = query.replace(/\\+/gu, "\\").replace(/\\u([0-9a-f]{4})/giu, (_match, code: string) => String.fromCharCode(Number.parseInt(code, 16)))
    .replace(/&amp;/giu, "&");
  for (let pass = 0; pass < 2; pass++) {
    text = text.replace(/%([0-9a-f]{2})/giu, (_match, code: string) => String.fromCharCode(Number.parseInt(code, 16)));
  }
  return text;
}

/** One link with its signed query replaced, or null when it carries no signature. */
export function redactSignedUrl(uri: string): string | null {
  const url = parseUrl(uri);
  return url && carriesCredential(url.href, unescapedQuery(url.search))
    ? `${url.origin}${url.pathname}?${REDACTED_QUERY}` : null;
}

/** A link in text runs to whitespace, a double quote, an angle bracket or a backtick. Escapes that JSON
 * writes inside a string (`\/`, `\u0026`) belong to it, except those that spell one of those ends. A
 * single quote belongs to it only in the middle, so a shell-quoted link ends at its quote. */
const LINK_CHARACTER = "[^\\s\"<>`'\\\\\\u0000-\\u001f]|'(?=[\\w&%;=.~-])" +
  "|\\\\+(?:\\/|u(?!00(?:0[0-9a-f]|1[0-9a-f]|20|22|3c|3e|60))[0-9a-f]{4})";
const LINK = new RegExp(`https?:(?:\\\\*\\/){2}(?:${LINK_CHARACTER})*`, "giu");
/** The same, for text that may stop anywhere: an escape or a quote at the very end may still go on. */
const OPEN_LINK = new RegExp(`https?:(?:\\\\*\\/){2}(?:${LINK_CHARACTER})*(?:(?:'|\\\\+(?:u[0-9a-f]{0,3})?)$)?`, "giu");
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

interface QuerySpan { start: number; end: number }

/** The query of `link`, without its `?`, the fragment or the punctuation that follows the link. */
function querySpan(link: string): QuerySpan | null {
  const question = link.indexOf("?");
  if (question < 0) return null;
  const fragment = link.indexOf("#", question);
  const start = question + 1;
  return { start, end: fragment < 0 ? Math.max(start, runStart(link, link.length, TRAILING_PUNCTUATION)) : fragment };
}

/**
 * Text with the query of every signed link replaced by `[redacted]`; everything else is returned as it
 * was. Pass the whole text: a link that was already shortened may have lost the signature it is
 * recognized by. For text that arrives in pieces, use {@link SignedUrlStreamRedactor}.
 */
export function redactSignedUrls(text: string): string {
  if (!text.includes("?")) return text;
  return text.replace(LINK, (link) => {
    const span = querySpan(link);
    return span && carriesCredential(link, unescapedQuery(link.slice(span.start - 1, span.end)))
      ? link.slice(0, span.start) + REDACTED_QUERY + link.slice(span.end) : link;
  });
}

/** A link longer than this keeps only what is needed to go on recognizing it. */
const OPEN_LINK_LIMIT = 16_384;

/**
 * {@link redactSignedUrls} for one stream of text that may be cut anywhere, including inside a link, a
 * parameter name or an escape. Each piece is returned at once. A link cut before its signature is
 * already redacted once it shows a parameter that only signed links carry.
 */
export class SignedUrlStreamRedactor {
  /** The unfinished link, as received, that ended the previous piece. */
  private open = "";
  /** Its query was already replaced, so the rest of it is dropped. */
  private redacting = false;
  /** How much of its end was neither returned nor dropped: an escape that may yet end the link. */
  private undecided = 0;

  /** The text just before the next piece was lost, so that piece may start inside a link. */
  resume(): void {
    this.open = "https://-/?";
    this.redacting = false;
    this.undecided = 0;
  }

  push(piece: string): string {
    if (!piece) return piece;
    const text = this.open + piece;
    const redacting = this.redacting;
    let output = "";
    let copied = this.open.length - this.undecided;
    this.open = "";
    this.redacting = false;
    this.undecided = 0;
    for (const match of text.matchAll(OPEN_LINK)) {
      const link = match[0];
      const unfinished = match.index + link.length === text.length;
      const continued = redacting && match.index === 0;
      const span = querySpan(link);
      const query = span ? unescapedQuery(link.slice(span.start - 1, span.end)) : "";
      const signed = span !== null && (continued || carriesCredential(link, query) || (unfinished && SIGNING_PARAMETER.test(query)));
      if (signed) {
        const start = Math.max(match.index + span.start, copied);
        output += text.slice(copied, start) + (continued ? "" : REDACTED_QUERY);
        copied = Math.max(match.index + span.end, start);
      }
      if (unfinished) {
        this.open = link.length <= OPEN_LINK_LIMIT ? link
          : `https://-/${span ? `?${signed ? "sig=&" : ""}` : ""}${link.slice(-64)}`;
        this.redacting = signed;
        if (signed) {
          const escape = link.length - (/u[0-9a-f]{0,3}$/iu.exec(link.slice(-4))?.[0].length ?? 0);
          const start = runStart(link, escape, "\\");
          this.undecided = start < escape ? Math.min(link.length - start, this.open.length) : 0;
        }
      }
    }
    if (!this.open) this.open = OPEN_SCHEME.exec(text)?.[0] ?? "";
    return output + text.slice(copied);
  }
}
