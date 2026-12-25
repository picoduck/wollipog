import assert from "node:assert/strict";
import test from "node:test";
import { parseEvidenceLink, redactSignedUrl, redactSignedUrls, signedLinkHasRawCharacter, SignedUrlStreamRedactor } from "./signed-url.js";

/**
 * The server takes whatever `URL` takes as a link; the redactor has to find it in text (#1329). So links are
 * written in many ways at random, always the same ones, and read by `URL` here to say what must happen: a
 * credential of a link that the server takes for a new request is never left in text, and a link without one
 * is left as it is. Hosts and credentials are made up, and nothing fetches them.
 */
const SEED = 1329;
const CASES = 30_000;
const SECRET = "ZQ0ZQ0ZQ0ZQ";

let state = SEED;
const random = () => {
  state = (state + 0x6d2b79f5) | 0;
  let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
  mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
  return ((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32;
};
const pick = <T>(values: readonly T[]): T => values[Math.floor(random() * values.length)]!;
const chance = (share: number) => random() < share;

const GCS = "storage.googleapis.com";
const CREDENTIAL_NAMES = ["X-Amz-Signature", "X-Goog-Signature", "x-amz-credential", "X-Amz-Security-Token", "Signature", "sig", "SIG"];
const CREDENTIAL_NAME = /^(?:x-(?:amz|goog)-(?:signature|credential|security-token)|signature|sig)$/iu;
const ODD = ["\t", "\n", "\r", " ", "\"", "<", ">", "`", "\\", "'", "\u00a0", "''"];

const encoded = (text: string, share: number) => [...text].map((character) => chance(share) && character.charCodeAt(0) < 128
  ? `%${character.charCodeAt(0).toString(16).padStart(2, "0")}` : character).join("");
/** `text` with one odd character somewhere in it, now and then. */
const odd = (text: string, share: number) => {
  if (!chance(share)) return text;
  const at = Math.floor(random() * (text.length + 1));
  return text.slice(0, at) + pick(ODD) + text.slice(at);
};
const word = () => pick(["a", "tab", "v", "q", "page", "design", "signal", "x-amz", "Policy", "it's", "1", "", "caf\u00e9"]);
const value = () => pick([word, word, () => `${word()}?${word()}=${word()}`, () => `${word()};sig=${word()}`, () => `${word()}?sig=${word()}`,
  () => encoded(`${word()}&sig=${word()}`, 1), () => `(${word()}).`, () => `${word()}%2F${word()}`])();

function link(): string {
  const scheme = pick(["https:", "https:", "HTTPS:", "Https:"]);
  const slashes = pick(["//", "//", "//", "/", "", "///", "/".repeat(1050), "/\\"]);
  const host = pick(["docs.example", "docs.example:8443", GCS, `bucket.${GCS}`, GCS.toUpperCase(), `${GCS}.`, encoded(GCS, 0.2),
    `${"a.".repeat(600)}${GCS}`, `${GCS}.docs.example`]);
  const path = pick(["", "/", `/${word()}`, `/${word()}/${encoded(word(), 0.5)}.png`, "/a;b", "/a/https://docs.example/b", "//x"]);
  const parameters = Array.from({ length: Math.floor(random() * 4) }, () => chance(0.15) ? word() : `${word()}=${value()}`);
  if (chance(0.5)) {
    const name = chance(0.25) ? "access_token" : pick(CREDENTIAL_NAMES);
    parameters.splice(Math.floor(random() * (parameters.length + 1)), 0, `${encoded(name, pick([0, 0, 0.3]))}=${SECRET}`);
  }
  const query = parameters.length || chance(0.1) ? `?${parameters.join("&")}` : "";
  return odd(`${scheme}${slashes}${host}${path}${query}`, 0.2) + (chance(0.1) ? `#${word()}` : "");
}

const streamed = (text: string) => {
  const stream = new SignedUrlStreamRedactor();
  let out = "";
  for (let at = 0; at < text.length;) {
    const size = pick([1, 7, 40, 300, 3000]);
    out += stream.push(text.slice(at, at + size));
    at += size;
  }
  return out + stream.flush();
};

test("whatever the server takes for a new link is redacted in text, and an ordinary link is unchanged (seed 1329)", () => {
  let signed = 0, refused = 0, ordinary = 0;
  for (let index = 0; index < CASES; index++) {
    const uri = link();
    const url = parseEvidenceLink(uri);
    if (!url) continue;
    const names = [...url.searchParams.keys()];
    const credential = names.some((name) => CREDENTIAL_NAME.test(name)) ||
      (names.includes("access_token") && new RegExp(`^(?:.+\\.)?${GCS.replaceAll(".", "\\.")}\\.?$`, "u").test(url.hostname));
    if (signedLinkHasRawCharacter(uri)) {
      assert.ok(credential, `an ordinary link was refused: ${JSON.stringify(uri)}`);
      refused++;
      continue;
    }
    const json = JSON.stringify({ evidence: [{ uri }] });
    const texts = [uri, `Open ${uri} now`, json, JSON.stringify(json), json.replaceAll("&", "\\u0026"), `$ open "${uri}"`, `[it](${uri})`];
    if (credential) {
      signed++;
      assert.ok(!(redactSignedUrl(uri) ?? uri).includes(SECRET), JSON.stringify(uri));
      for (const text of texts) {
        assert.ok(!redactSignedUrls(text).includes(SECRET), JSON.stringify(text));
        assert.ok(!streamed(text).includes(SECRET), `in pieces: ${JSON.stringify(text)}`);
      }
    } else {
      ordinary++;
      // Text can escape a link with backslashes (Markdown, a shell), so one there is read either way. JSON
      // writes one for a line break or tab.
      if (uri.includes("\\")) continue;
      for (const text of /[\t\n\r]/u.test(uri) ? [uri] : texts) {
        assert.equal(redactSignedUrls(text), text);
        assert.equal(streamed(text), text);
      }
    }
  }
  assert.ok(signed > 5000 && ordinary > 5000 && refused > 500, `signed ${signed}, ordinary ${ordinary}, refused ${refused}`);
});
