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
const CASES = 15_000;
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
/** A link with some of its characters written as JSON may write any of them, `twice` when that JSON is in JSON.
 * Its `https:` stays, because a link is found by that. */
const escaped = (link: string, share: number, twice: boolean) => [...link].map((character, at) => at > link.indexOf(":") &&
  /[^\\"]/u.test(character) && chance(share) ? `${twice ? "\\\\" : "\\"}u${character.charCodeAt(0).toString(16).padStart(4, "0")}` : character).join("");
/** `text` with one odd character somewhere in it, now and then. */
const odd = (text: string, share: number) => {
  if (!chance(share)) return text;
  const at = Math.floor(random() * (text.length + 1));
  return text.slice(0, at) + pick(ODD) + text.slice(at);
};
const word = () => pick(["a", "tab", "v", "q", "page", "design", "signal", "x-amz", "Policy", "it's", "1", "", "caf\u00e9"]);
const value = () => pick([word, word, () => `${word()}?${word()}=${word()}`, () => `${word()};sig=${word()}`, () => `${word()}?sig=${word()}`,
  () => encoded(`${word()}&sig=${word()}`, 1), () => `(${word()}).`,
  () => ordinaryLink(), () => encoded(ordinaryLink(), 1), () => `${word()}%2F${word()}`])();
/** A question mark after the first one of a link is only data there. */
const ordinaryLink = () => `https://docs.example/${word()}?q=${word()}?sig=${word()}`;

function link(): string {
  const scheme = pick(["https:", "https:", "HTTPS:", "Https:"]);
  const slashes = pick(["//", "//", "//", "/", "", "///", "/".repeat(1050), "/".repeat(3500), "/\\"]);
  const host = pick(["docs.example", "docs.example:8443", GCS, `bucket.${GCS}`, GCS.toUpperCase(), `${GCS}.`, encoded(GCS, 0.2),
    `${"a.".repeat(600)}${GCS}`, `${"a.".repeat(1900)}${GCS}`, `${GCS}.docs.example`]);
  const path = pick(["", "/", `/${word()}`, `/${word()}/${encoded(word(), 0.5)}.png`, "/a;b", "/a/https://docs.example/b", "//x"]);
  const parameters = Array.from({ length: Math.floor(random() * 4) }, () => chance(0.15) ? word() : `${word()}=${value()}`);
  if (chance(0.5)) {
    const name = chance(0.25) ? "access_token" : pick(CREDENTIAL_NAMES);
    parameters.splice(Math.floor(random() * (parameters.length + 1)), 0, `${encoded(name, pick([0, 0, 0.3]))}=${SECRET}`);
  }
  const query = parameters.length || chance(0.1) ? `?${parameters.join("&")}` : "";
  return odd(`${scheme}${slashes}${host}${path}${query}`, 0.2) + (chance(0.1) ? `#${word()}` : "");
}

/** Every way to cut `text` in two. */
const cutAnywhere = (text: string) => Array.from({ length: text.length + 1 }, (_, cut) => {
  const stream = new SignedUrlStreamRedactor();
  return stream.push(text.slice(0, cut)) + stream.push(text.slice(cut)) + stream.flush();
});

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
  let signed = 0, refused = 0, ordinary = 0, cuts = 0;
  for (let index = 0; index < CASES; index++) {
    const uri = link();
    const url = parseEvidenceLink(uri);
    if (!url) continue;
    const names = [...url.searchParams.keys()];
    const credential = names.some((name) => CREDENTIAL_NAME.test(name)) ||
      (names.includes("access_token") && new RegExp(`^(?:.+\\.)?${GCS.replaceAll(".", "\\.")}\\.?$`, "u").test(url.hostname)) ||
      // An odd character in a value can take away the first question mark of the link there, and leave `?sig=`.
      [...url.searchParams.values()].some((text) => /https:[^?]*\?sig=/u.test(text));
    if (signedLinkHasRawCharacter(uri)) {
      assert.ok(credential, `an ordinary link was refused: ${JSON.stringify(uri)}`);
      refused++;
      continue;
    }
    const json = JSON.stringify({ evidence: [{ uri }] });
    const texts = [uri, `Open ${uri} now`, json, JSON.stringify(json), json.replaceAll("&", "\\u0026"), `$ open "${uri}"`, `[it](${uri})`,
      ...[false, true].map((twice) => `{"uri":"${escaped(uri, pick([0.3, 1]), twice)}"}`)];
    // Every place to cut one of them in two, now and then.
    const whole = pick(texts);
    const everywhere = whole.length < 400 && index % 8 === 0;
    if (credential) {
      signed++;
      assert.ok(!(redactSignedUrl(uri) ?? uri).includes(SECRET), JSON.stringify(uri));
      for (const text of texts) {
        assert.ok(!redactSignedUrls(text).includes(SECRET), JSON.stringify(text));
        assert.ok(!streamed(text).includes(SECRET), `in pieces: ${JSON.stringify(text)}`);
      }
      if (everywhere) {
        cuts += whole.length + 1;
        assert.equal(cutAnywhere(whole).findIndex((text) => text.includes(SECRET)), -1, `cut in two: ${JSON.stringify(whole)}`);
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
      if (everywhere && !/[\t\n\r]/u.test(uri)) {
        cuts += whole.length + 1;
        assert.equal(cutAnywhere(whole).findIndex((text) => text !== whole), -1, `cut in two: ${JSON.stringify(whole)}`);
      }
    }
  }
  assert.ok(signed > 3000 && ordinary > 5000 && refused > 500 && cuts > 50_000,
    `signed ${signed}, ordinary ${ordinary}, refused ${refused}, cuts ${cuts}`);
});
