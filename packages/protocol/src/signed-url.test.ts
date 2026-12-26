import assert from "node:assert/strict";
import test from "node:test";
import {
  SignedUrlStreamRedactor,
  evidenceLinkExpiry,
  evidenceLinkProblem,
  parseEvidenceLink,
  redactSignedUrl,
  redactSignedUrls,
  signedLinkHasRawCharacter,
  signedUrlExpiry,
  unavailableEvidence,
  unavailableEvidenceSentence,
} from "./signed-url.js";

// Every host, bucket, account and signature here is made up, and nothing fetches any of them (#1329).
const NOW = Date.UTC(2026, 0, 2, 12);
const ACCOUNT = "0123456789abcdef0123456789abcdef";
const V4 = "X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=made-up%2F20260102&X-Amz-Date=20260102T110000Z" +
  "&X-Amz-Expires=3600&X-Amz-SignedHeaders=host&X-Amz-Signature=made0up0secret";

test("an unsigned link to a private storage API carries no authorization", () => {
  const hosts = [
    // S3: virtual-hosted and path style, regional, legacy dash, dual-stack, FIPS, acceleration, access points.
    "bucket.s3.amazonaws.com", "s3.amazonaws.com", "a.dotted.bucket.s3.amazonaws.com", "s3-external-1.amazonaws.com",
    "bucket.s3.eu-west-1.amazonaws.com", "s3.eu-west-1.amazonaws.com", "bucket.s3-us-west-2.amazonaws.com",
    "bucket.s3.dualstack.ap-southeast-2.amazonaws.com", "s3.dualstack.us-east-1.amazonaws.com",
    "bucket.s3-fips.us-east-1.amazonaws.com", "s3-fips.dualstack.us-east-1.amazonaws.com",
    "bucket.s3-accelerate.amazonaws.com", "bucket.s3-accelerate.dualstack.amazonaws.com",
    "point-123456789012.s3-accesspoint.us-east-1.amazonaws.com",
    "example.mrap.accesspoint.s3-global.amazonaws.com", "point-123456789012.s3-object-lambda.us-east-1.amazonaws.com",
    "point-123456789012.op-0123.s3-outposts.us-east-1.amazonaws.com",
    "bucket--use1-az5--x-s3.s3express-use1-az5.us-east-1.amazonaws.com",
    "bucket.vpce-0123abcd-4567.s3.us-east-1.vpce.amazonaws.com",
    // China and GovCloud.
    "bucket.s3.cn-north-1.amazonaws.com.cn", "s3.dualstack.cn-northwest-1.amazonaws.com.cn",
    "bucket.s3.us-gov-west-1.amazonaws.com", "s3-fips.us-gov-east-1.amazonaws.com",
    // Google Cloud Storage, Azure Blob Storage and Cloudflare R2.
    "storage.googleapis.com", "bucket.storage.googleapis.com", "a.dotted.bucket.storage.googleapis.com",
    "account1.blob.core.windows.net", "account1.blob.core.usgovcloudapi.net", "account1.blob.core.chinacloudapi.cn",
    "account1.z12.blob.storage.azure.net", "account1-secondary.blob.core.windows.net",
    `${ACCOUNT}.r2.cloudflarestorage.com`, `bucket.${ACCOUNT}.eu.r2.cloudflarestorage.com`,
  ];
  for (const host of hosts) {
    for (const query of ["", "?versionId=1", "?x-id=GetObject&response-content-type=image%2Fpng", "#top"]) {
      assert.equal(evidenceLinkProblem(`https://${host}/path/shot.png${query}`, NOW), "no_authorization", host + query);
    }
  }
  assert.equal(evidenceLinkProblem("https://BUCKET.S3.Amazonaws.COM./shot.png", NOW), "no_authorization",
    "host names ignore case and a trailing dot");
});

test("a host that is not exactly a private storage API is not judged", () => {
  const hosts = [
    // Look-alikes: the storage host as a prefix, a suffix without its dot, a path, a query and user info.
    "s3.amazonaws.com.evil.example", "bucket.s3.us-east-1.amazonaws.com.evil.example", "nots3.amazonaws.com",
    "storage.googleapis.com.evil.example", "mystorage.googleapis.com", "account1.blob.core.windows.net.evil.example",
    `${ACCOUNT}.r2.cloudflarestorage.com.evil.example`, "evil.example/s3.amazonaws.com", "evil.example?host=s3.amazonaws.com",
    "s3.amazonaws.com@evil.example", "s3.amazonaws.com.cn.example", "s3-evil.amazonaws.com",
    "example.mrap.accesspoint.s3-global.amazonaws.com.evil.example", "notaccesspoint.s3-global.amazonaws.com",
    // Public, or signed another way.
    "bucket.s3-website-us-east-1.amazonaws.com", "bucket.s3-website.eu-central-1.amazonaws.com",
    "d111111abcdef8.cloudfront.net", "pub-0123.r2.dev", "storage.cloud.google.com", "account1.z6.web.core.windows.net",
    "ec2.us-east-1.amazonaws.com", "console.aws.amazon.com", "captures.example", "account1.file.core.windows.net",
    "bucket.s3.amazonaws.com:8443",
  ];
  for (const host of hosts) assert.equal(evidenceLinkProblem(`https://${host}/shot.png`, NOW), null, host);
  assert.equal(evidenceLinkProblem("not a url", NOW), null);
});

test("a signed link works until its own expiry, on any host", () => {
  const queries = [
    "X-Amz-Signature=s&X-Amz-Date=20260102T110000Z&X-Amz-Expires=3600",
    "X-Goog-Signature=s&X-Goog-Date=20260102T110000Z&X-Goog-Expires=3600",
    `Signature=s&Expires=${NOW / 1000}`,
    "sig=s&se=2026-01-02T12%3A00%3A00Z",
    "sig=s&se=2026-01-02T12:00Z",
    "sig=s&se=2026-01-02T14:00:00%2B02:00",
  ];
  for (const query of queries) {
    for (const host of ["captures.example", "bucket.s3.amazonaws.com", "account1.blob.core.windows.net"]) {
      const uri = `https://${host}/shot.png?${query}`;
      assert.equal(evidenceLinkExpiry(uri), NOW, uri);
      assert.equal(evidenceLinkProblem(uri, NOW - 1), null, uri);
      assert.equal(evidenceLinkProblem(uri, NOW), "expired", uri);
    }
  }
  assert.equal(evidenceLinkExpiry("https://captures.example/a?sig=s&se=2026-01-02"), Date.UTC(2026, 0, 2));
});

test("a partial, malformed or ambiguous signature is not judged", () => {
  const queries = [
    "X-Amz-Date=20200101T000000Z&X-Amz-Expires=60",
    "X-Amz-Signature=&X-Amz-Date=20200101T000000Z&X-Amz-Expires=60",
    "X-Amz-Signature=s",
    "X-Amz-Signature=s&X-Amz-Date=garbage&X-Amz-Expires=60",
    "X-Amz-Signature=s&X-Amz-Date=20201399T000000Z&X-Amz-Expires=60",
    "X-Amz-Signature=s&X-Amz-Date=20200101T000000Z&X-Amz-Expires=-60",
    "X-Amz-Signature=s&X-Amz-Date=20200101T000000Z&X-Amz-Expires=60&X-Amz-Expires=999999999",
    "X-Goog-Signature=s&X-Amz-Date=20200101T000000Z&X-Amz-Expires=60",
    "Signature=s&Expires=60",
    "Signature=s&Expires=soon",
    "Signature=s&Policy=eyJ9&Key-Pair-Id=K",
    "Signature=s&Policy=eyJ9&Key-Pair-Id=K&Expires=1000000001",
    "Expires=1000000001",
    "AWSAccessKeyId=made-up",
  ];
  for (const query of queries) {
    for (const host of ["bucket.s3.amazonaws.com", "captures.example"]) {
      assert.equal(evidenceLinkProblem(`https://${host}/shot.png?${query}`, NOW), null, `${host} ${query}`);
    }
  }
  for (const query of ["sig=s", "sig=s&se=2020-01-01T00:00", "sig=s&se=soon", "se=2020-01-01", "sv=2024-11-04"]) {
    assert.equal(evidenceLinkProblem(`https://account1.blob.core.windows.net/c/shot.png?${query}`, NOW), null, query);
  }
  assert.equal(evidenceLinkProblem("https://storage.googleapis.com/b/shot.png?access_token=made-up", NOW), null);
});

/** A CloudFront custom policy as it is written in a link. */
const cloudFrontPolicy = (policy: unknown) => Buffer.from(typeof policy === "string" ? policy : JSON.stringify(policy))
  .toString("base64").replaceAll("+", "-").replaceAll("=", "_").replaceAll("/", "~");
const until = (seconds: unknown, more: object = {}) => ({ Statement: [{ Resource: "https://d1.cloudfront.example/*",
  Condition: { DateLessThan: { "AWS:EpochTime": seconds }, ...more } }] });

test("a CloudFront custom policy says when its link expires", () => {
  const link = (policy: unknown, rest = "&Signature=made-up&Key-Pair-Id=MADEUP") =>
    `https://d1.cloudfront.example/shot.png?Policy=${cloudFrontPolicy(policy)}${rest}`;
  for (const policy of [until(NOW / 1000), until(NOW / 1000, { IpAddress: { "AWS:SourceIp": "192.0.2.0/24" }, DateGreaterThan: { "AWS:EpochTime": 1 } }),
    // Lengths that need no, one and two padding characters.
    ...["a", "ab", "abc"].map((Id) => ({ ...until(NOW / 1000), Id }))]) {
    const uri = link(policy);
    assert.equal(evidenceLinkExpiry(uri), NOW, uri);
    assert.equal(evidenceLinkProblem(uri, NOW - 1), null);
    assert.equal(evidenceLinkProblem(uri, NOW), "expired");
  }
  assert.equal(evidenceLinkProblem(link(until(NOW / 1000), "&Signature=made-up&Key-Pair-Id=MADEUP&Expires=1000000001"), NOW - 1), null,
    "the policy decides");
  // Unreadable, malformed or partial: presented as before, never as expired.
  const past = until(1_000_000_001);
  for (const uri of [link("not json"), link("null"), link({}), link({ Statement: [] }), link({ Statement: [...past.Statement, ...past.Statement] }),
    link({ Statement: past.Statement[0] }), link(until("1000000001")), link(until(-1)), link(until(60)), link(until(1.5e9 + 0.5)), link(until(1e300)),
    link(past, ""), link(past, "&Signature=made-up"), link(past, "&Key-Pair-Id=MADEUP"), `${link(past)}&Policy=again`,
    "https://d1.cloudfront.example/shot.png?Policy=%%%&Signature=made-up&Key-Pair-Id=MADEUP"]) {
    assert.equal(evidenceLinkProblem(uri, NOW), null, uri);
  }
});

test("the expiry shown for a link that failed to load does not need its signature", () => {
  assert.equal(signedUrlExpiry("https://b.example/a.png?X-Goog-Date=20260101T120000Z&X-Goog-Expires=60"), Date.UTC(2026, 0, 1, 12, 1));
  assert.equal(signedUrlExpiry("https://b.example/a.png?X-Amz-Date=garbage&X-Amz-Expires=60"), null);
  assert.equal(signedUrlExpiry("not a url"), null);
});

test("unavailable evidence is listed by id and reason, and an artifact is never judged by its link", () => {
  const evidence = [
    { evidenceId: "usable", uri: "https://captures.example/a.png" },
    { evidenceId: "private", uri: "https://bucket.s3.amazonaws.com/a.png" },
    { evidenceId: "artifact", artifactId: "art_1", uri: "https://bucket.s3.amazonaws.com/a.png" },
    { evidenceId: "expired", uri: `https://captures.example/a.png?${V4}` },
  ];
  assert.deepEqual(unavailableEvidence(evidence, NOW),
    [{ evidenceId: "private", reason: "no_authorization" }, { evidenceId: "expired", reason: "expired" }]);
  assert.equal(unavailableEvidenceSentence(2, 5), "2 of 5 evidence items were unavailable when this was decided.");
  assert.equal(unavailableEvidenceSentence(1, 5), "1 of 5 evidence items was unavailable when this was decided.");
  assert.equal(unavailableEvidenceSentence(1, 1), "The evidence item was unavailable when this was decided.");
  assert.equal(unavailableEvidenceSentence(0, 5), null);
});

test("a signed link in text loses its query and nothing else", () => {
  const link = `https://captures.example/shot.png?${V4}`;
  const cut = "https://captures.example/shot.png?[redacted]";
  const cases: Array<[string, string]> = [
    [`curl -o a.png '${link}' && ls`, `curl -o a.png '${cut}' && ls`],
    [`curl "${link}#top"`, `curl "${cut}#top"`],
    [`See ${link}. Then (${link}), [x](${link})`, `See ${cut}. Then (${cut}), [x](${cut})`],
    [`<img src="${link.replaceAll("&", "&amp;")}">`, `<img src="${cut}">`],
    ["https://a.example/?sig=s https://b.example/?Signature=s\nhttps://c.example/?x-goog-signature=s",
      "https://a.example/?[redacted] https://b.example/?[redacted]\nhttps://c.example/?[redacted]"],
    // A signed link carried inside another link's query.
    [`https://proxy.example/?u=${encodeURIComponent(link)}`, "https://proxy.example/?[redacted]"],
    // Written as one shell word without quotes.
    [`curl ${link.replaceAll(/[?&=%]/gu, "\\$&")} -o a.png`, "curl https://captures.example/shot.png\\?[redacted] -o a.png"],
    [`curl ${link.replaceAll("&", "\\&")}; ls`, `curl ${cut}; ls`],
    [`https://user:made-up@captures.example/a.png?versionId=1\\&sig=s`, "https://user:made-up@captures.example/a.png?[redacted]"],
  ];
  for (const [text, expected] of cases) {
    assert.equal(redactSignedUrls(text), expected);
    assert.equal(redactSignedUrls(expected), expected, "a second pass changes nothing");
  }
  for (const text of [
    "https://captures.example/shot.png?versionId=1&design=2&assignature=3",
    "X-Amz-Signature=made0up0secret with no link",
    "git log --format='%h?sig=1'",
    "",
  ]) assert.equal(redactSignedUrls(text), text);
});

test("a signed link inside escaped JSON is redacted and the JSON still parses", () => {
  const link = `https://captures.example/shot.png?${V4}`;
  const shell = JSON.stringify({ command: `curl ${link.replaceAll("&", "\\&")} -o a.png` });
  assert.deepEqual(JSON.parse(redactSignedUrls(shell)), { command: "curl https://captures.example/shot.png?[redacted] -o a.png" });
  const once = JSON.stringify({ cmd: `curl "${link}"`, note: `line\n${link}\nnext`, count: 1 });
  const shapes: Array<[string, (text: string) => unknown]> = [
    [once, JSON.parse],
    [once.replaceAll("&", "\\u0026").replaceAll("/", "\\/"), JSON.parse],
    [JSON.stringify(once.replaceAll("&", "\\u0026")), (text) => JSON.parse(JSON.parse(text) as string)],
    [once.replaceAll("\\\"", "\\u0022").replaceAll("\\n", "\\u000A"), JSON.parse],
  ];
  const expected = {
    cmd: 'curl "https://captures.example/shot.png?[redacted]"',
    note: "line\nhttps://captures.example/shot.png?[redacted]\nnext",
    count: 1,
  };
  for (const [text, parse] of shapes) {
    const redacted = redactSignedUrls(text);
    assert.doesNotMatch(redacted, /made0up0secret|X-Amz/u, text);
    assert.deepEqual(parse(redacted), expected, text);
  }
});

test("a stream cut anywhere never shows a signature, and keeps the text around the link", () => {
  const link = `https://captures.example/shot.png?${V4}`;
  const texts = [
    `before '${link}' after https://captures.example/?plain=1 end`,
    JSON.stringify({ cmd: `curl "${link}"`, next: "kept" }).replaceAll("&", "\\u0026"),
    "https://account1.blob.core.windows.net/c/a.png?sp=r&st=2026-01-01T00:00:00Z&se=2026-01-02T00:00:00Z&sv=2024-11-04&sr=b&sig=made0up0secret\nend",
    "https://captures.example/a.png?Expires=1767225600&Signature=made0up0secret&Key-Pair-Id=K end",
    // The query starts with parameters any link may have.
    `see https://captures.example/shot.png?versionId=made-up&response-content-disposition=made-up&${V4}#top, then more`,
    `curl https://captures.example/shot.png?versionId=made-up\\&${V4.replaceAll("&", "\\&")} -o a.png`,
    "[a](https://captures.example/a?sig=made0up0secret), https://captures.example/b?plain=1 and https://captures.example/c?sig=made0up0secret",
    "https://captures.example/?a=1,https://storage.googleapis.com/b/a.png?alt=media&access_token=made0up0secret end",
  ];
  for (const text of texts) {
    const whole = redactSignedUrls(text);
    assert.doesNotMatch(whole, /secret|made-up/u);
    const check = (pieces: string[]) => {
      const redactor = new SignedUrlStreamRedactor();
      const out = pieces.map((piece) => redactor.push(piece)).join("") + redactor.flush();
      assert.equal(out, whole, JSON.stringify(pieces.map((piece) => piece.slice(-20))));
    };
    check([text]);
    check([...text]);
    for (let first = 1; first < text.length; first++) {
      check([text.slice(0, first), text.slice(first)]);
      check([text.slice(0, first), text.slice(first, first + 7), text.slice(first + 7)]);
    }
  }
});

test("a stream without a signed link is returned exactly as it arrived", () => {
  const text = "see https://captures.example/search?q=a&page=2\\nand 'https://x.example/?design=1&se=x' http";
  for (const size of [1, 2, 3, 7, 50]) {
    const redactor = new SignedUrlStreamRedactor();
    let out = "";
    for (let at = 0; at < text.length; at += size) out += redactor.push(text.slice(at, at + size));
    assert.equal(out + redactor.flush(), text);
  }
});

test("a stream holds back a query until its link ends, and says so", () => {
  const redactor = new SignedUrlStreamRedactor();
  assert.equal(redactor.push("see https://captures.example/a?versionId=1"), "see https://captures.example/a?");
  assert.deepEqual(redactor.held, { signed: null, rest: "" });
  assert.equal(redactor.push(" next"), "versionId=1 next");
  assert.equal(redactor.held, null);
  assert.equal(redactor.push("https://captures.example/a?q=1"), "https://captures.example/a?");
  assert.equal(redactor.flush(), "q=1", "the stream ended with an ordinary link");
  redactor.push("https://captures.example/a?versionId=1&X-Amz-Date=20260102T110000Z");
  assert.equal(redactor.flush(), "[redacted]", "a signed link was cut off before its signature");
});

/** What `parts` says about `pieces` pushed one after another: every part of a query, by its link's verdict now. */
function queryParts(pieces: readonly string[], flush = false): Array<[string, boolean | null]> {
  const redactor = new SignedUrlStreamRedactor();
  const found = pieces.flatMap((piece) => {
    redactor.push(piece);
    return redactor.parts.map(({ start, end, of }) => ({ text: piece.slice(start, end), of }));
  });
  if (flush) redactor.flush();
  return found.map(({ text, of }) => [text, of.signed]);
}

test("a stream says which parts of what it was given belong to a signed link's query", () => {
  const query = "versionId=1&X-Amz-Signature=made0up0secret";
  const text = `see https://captures.example/shot.png?${query}. And https://docs.example/a?tab=1#x end`;
  for (let first = 1; first < text.length; first++) {
    for (const pieces of [[text.slice(0, first), text.slice(first)], [text.slice(0, first), text.slice(first, first + 5), text.slice(first + 5)]]) {
      const parts = queryParts(pieces, true).filter(([, signed]) => signed !== false);
      assert.equal(parts.map(([part]) => part).join(""), query, `cut at ${first}`);
      assert.ok(parts.every(([, signed]) => signed));
    }
  }
  const link = "https://captures.example/a?versionId=1";
  assert.deepEqual(queryParts([link, "2"]), [["versionId=1", null], ["2", null]], "it may still prove to be signed");
  assert.deepEqual(queryParts([link, "2 end"]), [["versionId=1", false]], "it was ordinary");
  assert.deepEqual(queryParts([link], true), [["versionId=1", false]]);
  assert.deepEqual(queryParts([`${link}.`, " end"]), [["versionId=1", false]], "the full stop is not the link's");
  assert.deepEqual(queryParts([`${link}&sig=x.`, " end"]), [["versionId=1&sig=x", true]]);
  assert.deepEqual(queryParts(["https://captures.example/a", " no ?query=1"]), []);
});

test("a stream says what became of the link it stopped in, to those who took it before", () => {
  const link = "https://captures.example/a?versionId=1";
  for (const [rest, signed, query] of [
    ["23#top), then https://captures.example/b?sig=made0up", false, "versionId=123"],
    ["&sig=made0up", true, "[redacted]"], ["&Signat", null, ""], [" next", false, "versionId=1"],
  ] as const) {
    const redactor = new SignedUrlStreamRedactor();
    redactor.push(link);
    const held = redactor.held!;
    redactor.push(rest);
    assert.deepEqual(held, { signed, rest: query }, rest);
  }
  const ended = new SignedUrlStreamRedactor();
  ended.push(link);
  const held = ended.held!;
  ended.flush();
  assert.deepEqual(held, { signed: false, rest: "versionId=1" });
});

test("a link in a value has one query, and a question mark in it is only data", () => {
  for (const link of ["https://docs.example/open?to=https://docs.example/search?q=example?sig=name",
    "https://docs.example/open?to=https%3A%2F%2Fdocs.example%2Fsearch%3Fq%3Dexample%3Fsig%3Dname"]) {
    assert.equal(redactSignedUrls(`see ${link} now`), `see ${link} now`);
  }
  for (const value of ["https://b.example/x?sig=made0up0secret", "https://b.example/x?to=https://c.example/?sig=made0up0secret",
    "https://b.example/x?q=1&sig=made0up0secret"]) {
    assert.equal(redactSignedUrls(`https://docs.example/open?to=${value} now`), "https://docs.example/open?[redacted] now", value);
  }
  // A scheme that no host follows is a word, not one more link.
  for (const value of ["https:?sig=public", "https://?sig=public", "https:/?sig=public"]) {
    const text = `see https://docs.example/open?to=https://docs.example/search?q=${value} now`;
    assert.equal(redactSignedUrls(text), text);
    for (let cut = 1; cut < text.length; cut++) {
      const stream = new SignedUrlStreamRedactor();
      assert.equal(stream.push(text.slice(0, cut)) + stream.push(text.slice(cut)) + stream.flush(), text, `cut at ${cut}`);
    }
  }
});

test("what follows a link's fragment is judged by itself", () => {
  const signed = `https://captures.example/shot.png?${V4}`;
  const redacted = "https://captures.example/shot.png?[redacted]";
  for (const [text, expected] of [
    [`[https://docs.example/a?tab=1#top](${signed})`, `[https://docs.example/a?tab=1#top](${redacted})`],
    [`[${signed}#top](https://docs.example/a?tab=1#x)`, `[${redacted}#top](https://docs.example/a?tab=1#x)`],
    ["https://app.example/#/shot?sig=made0up0secret", "https://app.example/#/shot?[redacted]"],
  ] as const) {
    assert.equal(redactSignedUrls(text), expected);
    const redactor = new SignedUrlStreamRedactor();
    assert.equal([...text].map((letter) => redactor.push(letter)).join("") + redactor.flush(), expected);
  }
});

test("an access token belongs to the host whose query it is in", () => {
  const storage = "https://storage.googleapis.com/archive?access_token=made0up0secret";
  for (const text of [`https://diagnostics.example/report/${storage}`, `https://diagnostics.example/source=${storage}`,
    `https://diagnostics.example/report/redirect%3Fnext=${storage}`]) {
    assert.equal(redactSignedUrl(text), null);
    assert.equal(redactSignedUrls(text), text);
  }
  for (const joint of [",", ";", "|", "](", "[", "{", ")", ":", "+", "?next=/", "?next="]) {
    const text = `[https://a.example/x${joint}${storage})`;
    assert.doesNotMatch(redactSignedUrls(text), /secret/u, text);
  }
  assert.equal(redactSignedUrls(`[https://docs.example/report](${storage})`), "[https://docs.example/report](https://storage.googleapis.com/archive?[redacted])");
});

test("a very long link in a stream stays redacted without being kept whole", () => {
  const redactor = new SignedUrlStreamRedactor();
  let out = redactor.push(`https://captures.example/a?${V4}`);
  for (let index = 0; index < 40; index++) out += redactor.push("z".repeat(1000));
  assert.equal(out + redactor.push(" end"), "https://captures.example/a?[redacted] end");
  const late = new SignedUrlStreamRedactor();
  out = late.push(`https://captures.example/a?q=${"z".repeat(20_000)}`);
  out += late.push("&X-Amz-Signa") + late.push("ture=made0up0secret");
  assert.doesNotMatch(out, /made0up0secret/u);
  const token = new SignedUrlStreamRedactor();
  out = token.push(`https://storage.googleapis.com/${"p".repeat(40_000)}?alt=media`) + token.push("&access_token=made0up0secret end");
  assert.equal(out, `https://storage.googleapis.com/${"p".repeat(40_000)}?[redacted] end`);
  const path = new SignedUrlStreamRedactor();
  out = path.push(`https://storage.googleapis.com/${"p".repeat(40_000)}`) + path.push("?access_token=made0up0secret end");
  assert.equal(out, `https://storage.googleapis.com/${"p".repeat(40_000)}?[redacted] end`);
});

test("links are read in time linear in their length", () => {
  const started = performance.now();
  for (const text of [
    "\\".repeat(200_000), `https://a.example/?${"\\".repeat(200_000)}`, `https://a.example/?${"'".repeat(200_000)}`,
    `https://a.example/?${"&a=".repeat(70_000)}`, "https://".repeat(25_000), `https://a.example/?x${".".repeat(200_000)}z`,
    "https:/\\".repeat(25_000), `https:${"\\".repeat(200_000)}`,
  ]) {
    redactSignedUrls(text);
    new SignedUrlStreamRedactor().push(text);
  }
  assert.ok(performance.now() - started < 5_000, `${performance.now() - started} ms`);
});

test("an unfinished address that is longer than what is held keeps its host, or its link counts as signed", () => {
  const pieces = (text: string, size: number) => {
    const stream = new SignedUrlStreamRedactor();
    let out = "";
    for (let at = 0; at < text.length; at += size) out += stream.push(text.slice(at, at + size));
    return out + stream.flush();
  };
  const token = "?access_token=made0up0secret";
  const inEscapes = (text: string, backslashes: string) => [...text].map((c) => `${backslashes}u${c.charCodeAt(0).toString(16).padStart(4, "0")}`).join("");
  const gcs = "storage.googleapis.com";
  for (const backslashes of ["\\", "\\\\"]) {
    for (const address of [`https:${inEscapes("/".repeat(3500), backslashes)}${gcs}/b`,
      `https://${inEscapes(`${"a.".repeat(1900)}${gcs}`, backslashes)}/b`, `https://docs.example/](https:${inEscapes("/".repeat(3500), backslashes)}${gcs}/b`,
      `https://docs.example/${"x".repeat(17_000)}/](https://${gcs}/b`]) {
      for (const size of [500, 1777, 9000]) assert.equal(pieces(`${address}${token} end`, size), `${address}?[redacted] end`, `${address.slice(0, 40)} ${size}`);
      const ordinary = `${address.replaceAll(gcs, "docs.example").replaceAll(inEscapes(gcs, backslashes), "docs.example")}${token} end`;
      for (const size of [500, 1777, 9000]) assert.equal(pieces(ordinary, size), ordinary);
    }
  }
  // A scheme in its path begins no other link, unless it is the first after a line break that JSON wrote.
  const long = "x".repeat(17_000);
  for (const path of ["archive/https:", "archive/https://", "a=https:", "a_https:", "https://docs.example/https:"]) {
    const address = `https://docs.example/${path}${long}`;
    const stream = new SignedUrlStreamRedactor();
    assert.equal(stream.push(address) + stream.push("?tab=examples end") + stream.flush(), `${address}?tab=examples end`, path);
    assert.equal(stream.push(address) + stream.push("?v=1&sig=made0up0secret end") + stream.flush(), `${address}?[redacted] end`, path);
    const ofGcs = address.replace("docs.example", gcs);
    assert.equal(stream.push(ofGcs) + stream.push(`${token} end`) + stream.flush(), `${ofGcs}?[redacted] end`, path);
  }
  for (const before of ["https://docs.example/a](https:", "https://docs.example/a\\nhttps://", "https://docs.example/a\\nb/https://"]) {
    const stream = new SignedUrlStreamRedactor();
    const out = stream.push(before + long) + stream.push(`.${gcs}/b${token} end`) + stream.flush();
    assert.ok(out.endsWith("[redacted] end") && !out.includes("secret"), before);
  }
  // No link a request accepts is this long.
  const endless = pieces(`https://${"a.".repeat(20_000)}${gcs}/b${token} end`, 1000);
  assert.ok(endless.endsWith("[redacted] end") && !endless.includes("secret"));
});

test("an endless address is read once, not once for each scheme in it", () => {
  for (const tail of ["", "@storage.googleapis.com", "@docs.example"]) {
    const text = "https:".repeat(50_000) + tail;
    const started = performance.now();
    new SignedUrlStreamRedactor().push(text);
    redactSignedUrls(`${text}/?access_token=made0up0secret`);
    assert.ok(performance.now() - started < 1_000, `${tail}: ${performance.now() - started} ms`);
  }
  for (const [address, signed] of [["https:https:https://storage.googleapis.com", true], ["https:https:@storage.googleapis.com", true],
    ["https://user:https:@storage.googleapis.com:443", true], ["https:https:storage.googleapis.com", true],
    ["https://storage.googleapis.com@docs.example", false], ["https:storage.googleapis.com:https:docs.example", false]] as const) {
    const link = `${address}/b/a?access_token=made0up0secret`;
    assert.equal(redactSignedUrls(link), signed ? `${address}/b/a?[redacted]` : link);
  }
});

test("one link's query is replaced and marked, or it is left for the caller", () => {
  assert.equal(redactSignedUrl(`https://user:made-up@captures.example/a.png?${V4}#x`), "https://captures.example/a.png?[redacted]");
  assert.equal(redactSignedUrl("https://captures.example/a.png?v=1"), null);
  assert.equal(redactSignedUrl("not a url"), null);
});

test("every credential that authorizes an evidence link is removed from records", () => {
  const links = [
    "https://bucket.s3.amazonaws.com/shot.png?X-Amz-Credential=made-up-secret",
    "https://bucket.s3.amazonaws.com/shot.png?X-Amz-Security-Token=made-up-secret",
    "https://bucket.s3.amazonaws.com/shot.png?AWSAccessKeyId=id&Signature=made-up-secret",
    "https://storage.googleapis.com/bucket/shot.png?X-Goog-Signature=made-up-secret",
    "https://storage.googleapis.com/bucket/shot.png?access_token=made-up-secret",
    "https://proxy.example/?u=https://storage.googleapis.com/bucket/shot.png?access_token=made-up-secret",
    "https://proxy.example/?u=https%3A%2F%2Fstorage.googleapis.com%2Fbucket%2Fshot.png%3Faccess_token%3Dmade-up-secret",
    "https://storage.googleapis.com:8443/bucket/shot.png?access_token=made-up-secret",
    "https://bucket.storage.googleapis.com/shot.png?alt=media&access_token=made-up-secret",
    "https://account1.blob.core.windows.net/shots/shot.png?sv=2024-11-04&sig=made-up-secret",
  ];
  for (const link of links) {
    assert.equal(evidenceLinkProblem(link, NOW), null, "the parser accepts it as authorization");
    const clean = `${link.slice(0, link.indexOf("?"))}?[redacted]`;
    assert.equal(redactSignedUrl(link), clean);
    assert.equal(redactSignedUrls(`see ${link} now`), `see ${clean} now`);
    const escaped = JSON.stringify({ uri: link }).replaceAll("/", "\\/").replaceAll("&", "\\u0026");
    assert.doesNotMatch(redactSignedUrls(escaped), /made-up-secret/u);
    for (let cut = 1; cut < link.length; cut++) {
      const stream = new SignedUrlStreamRedactor();
      const output = stream.push(link.slice(0, cut)) + stream.push(`${link.slice(cut)} now`);
      assert.doesNotMatch(output, /secret/u, `cut at ${cut}`);
      assert.ok(output.endsWith(" now"));
    }
  }
  // Elsewhere the name does not mark a signed link, and a look-alike host is not the storage API.
  for (const link of ["https://api.example/items?access_token=x", "https://storage.googleapis.com.evil.example/a?access_token=x",
    "https://mystorage.googleapis.com/a?access_token=x", "https://storage.googleapis.com@evil.example/a?access_token=x",
    // The storage host is only a word in these, not a link's host.
    "https://diagnostics.example/report?service=storage.googleapis.com&access_token=x",
    "https://diagnostics.example/storage.googleapis.com/report?access_token=x",
    "https://diagnostics.example/report//storage.googleapis.com/archive?access_token=x",
    "https://diagnostics.example/report?service=a%2Fstorage.googleapis.com%2Fb&access_token=x"]) {
    assert.equal(redactSignedUrl(link), null);
    assert.equal(redactSignedUrls(link), link);
  }
});

test("every spelling of an evidence link the server takes is found in text", () => {
  const links = ["https:captures.example/shot.png?sig=made0up0secret", "https:/captures.example/shot.png?sig=made0up0secret",
    "https:////captures.example/shot.png?sig=made0up0secret", "HTTPS:captures.example/shot.png?v=1&SIG=made0up0secret",
    "https:\\\\captures.example\\new\\shot.png?sig=made0up0secret", "https:/\\captures.example\\u\\shot.png?s%69g=made0up0secret",
    "https:storage.googleapis.com/b/a.png?access_token=made0up0secret", "https:\\storage.googleapis.com\\b\\a.png?access_token=made0up0secret",
    "https://storage%2Egoogleapis.com/b/a.png?access_token=made0up0secret"];
  for (const link of links) {
    assert.ok(parseEvidenceLink(link), link);
    assert.doesNotMatch(redactSignedUrl(link)!, /made0up/u);
    for (const text of [link, `see ${link}, then`, JSON.stringify({ uri: link, note: "kept" }), JSON.stringify(JSON.stringify({ uri: link }))]) {
      assert.doesNotMatch(redactSignedUrls(text), /made0up/u, text);
      const stream = new SignedUrlStreamRedactor();
      assert.equal([...text].map((letter) => stream.push(letter)).join("") + stream.flush(), redactSignedUrls(text));
    }
    assert.deepEqual(Object.keys(JSON.parse(redactSignedUrls(JSON.stringify({ uri: link, note: "kept" }))) as object), ["uri", "note"]);
  }
  for (const link of ["http://captures.example/a", "https://user@captures.example/a", "https://:made-up@captures.example/a", "captures.example/a", "https:"]) {
    assert.equal(parseEvidenceLink(link), null, link);
  }
  assert.equal(redactSignedUrls("https://captures.example/a\\u003fsig=made0up0secret end"), "https://captures.example/a\\u003f[redacted] end");
  assert.equal(redactSignedUrls("https://captures.example/a?X\\-Amz\\-Signature=made0up0secret end"), "https://captures.example/a?[redacted] end");
});

test("a line break or tab that JSON wrote between two links keeps them apart", () => {
  const storage = "https://storage.googleapis.com/b?access_token=made0up0secret";
  for (const before of ["", "SHOT=", "path/", "/", "say:", "x", "a/b=c"]) {
    for (const gap of ["\n", "\t", "\r\n", "\nmore\n"]) {
      for (const first of ["https://docs.example/a", "DOCS=https://docs.example/a", "https:docs.example"]) {
        const raw = `${first}${gap}${before}${storage}`;
        for (const text of [JSON.stringify(raw), JSON.stringify(JSON.stringify(raw)), JSON.stringify(raw).replaceAll("/", "\\/")]) {
          assert.doesNotMatch(redactSignedUrls(text), /made0up/u, text);
          assert.ok(redactSignedUrls(text).includes("?[redacted]"));
          for (let cut = 1; cut < text.length; cut++) {
            const stream = new SignedUrlStreamRedactor();
            assert.equal(stream.push(text.slice(0, cut)) + stream.push(text.slice(cut)) + stream.flush(), redactSignedUrls(text), `cut at ${cut}`);
          }
        }
      }
    }
  }
  const ordinary = JSON.stringify("https://docs.example/a\nSHOT=https://docs.example/b?access_token=1");
  assert.equal(redactSignedUrls(ordinary), ordinary);
});

test("an encoded value that only mentions a signature is ordinary, and one that holds a signed link is not", () => {
  for (const link of ["https://docs.example/search?q=example%26sig%3Dname", "https://docs.example/search?q=what%3FSignature%3D1&page=2",
    "https://docs.example/search?q=https%3A%2F%2Fdocs.example%2F%3Fdesign%3D1", "https://docs.example/search?q=100%25&sort=sig"]) {
    assert.equal(redactSignedUrls(`see ${link} end`), `see ${link} end`);
    assert.equal(redactSignedUrl(link), null);
  }
  const signed = "https://captures.example/a?v=1&sig=made0up0secret";
  for (const value of [signed, encodeURIComponent(signed), encodeURIComponent(encodeURIComponent(signed)), `from%20${encodeURIComponent(signed)}`,
    encodeURIComponent(`https://proxy.example/?u=${encodeURIComponent(signed)}`)]) {
    assert.equal(redactSignedUrls(`https://proxy.example/?a=1&u=${value} end`), "https://proxy.example/?[redacted] end");
  }
  assert.equal(redactSignedUrl("https://app.example/#/shot?sig=made0up0secret"), "https://app.example/#/shot?[redacted]", "in a fragment");
});

test("the signature of a link cut off anywhere is never kept, whatever comes first", () => {
  const parameters = ["Signature=made0up", "sig=made0up", "X-Amz-Signature=made0up", "X-Goog-Signature=made0up", "versionId=1", "Expires=1999999999"];
  for (const first of parameters) {
    for (const second of parameters) {
      const link = `https://captures.example/a?${first}&${second}`;
      for (let cut = 1; cut <= link.length; cut++) {
        const redactor = new SignedUrlStreamRedactor();
        assert.doesNotMatch(redactor.push(link.slice(0, cut)) + redactor.flush(), /=m/u, link.slice(0, cut));
      }
    }
  }
});

test("a storage host is found after any number of slashes and in any bucket name, whole or in pieces", () => {
  const query = "/b/a?access_token=made0up0secret";
  for (const address of [`https:${"/".repeat(1050)}storage.googleapis.com`, `https:${"/".repeat(40_000)}storage.googleapis.com`,
    `https://${"a.".repeat(700)}storage.googleapis.com`]) {
    const link = `got ${address}${query} end`;
    const redacted = `got ${address}/b/a?[redacted] end`;
    assert.equal(redactSignedUrls(link), redacted);
    for (const size of [1, 700, 5000, 20_000]) {
      if (size === 1 && link.length > 5000) continue;
      const stream = new SignedUrlStreamRedactor();
      let out = "";
      for (let at = 0; at < link.length; at += size) out += stream.push(link.slice(at, at + size));
      assert.equal(out + stream.flush(), redacted, `in pieces of ${size}`);
    }
  }
});

test("parameters are read as the URL parser reads them: split at & only", () => {
  for (const link of ["https://docs.example/search?q=example?sig=name", "https://docs.example/search?q=example;sig=name",
    "https://docs.example/search?q=a?b;Signature=1&page=2", "https://storage.googleapis.com/b?q=x;access_token=1"]) {
    assert.ok(![...new URL(link).searchParams.keys()].some((name) => /^(?:sig|signature|access_token)$/iu.test(name)));
    assert.equal(redactSignedUrl(link), null, link);
    assert.equal(redactSignedUrls(link), link);
    assert.equal(redactSignedUrls(`${link} end`), `${link} end`);
  }
  // A value or a bare part that is a link has parameters of its own.
  for (const [link, kept] of [
    ["https://docs.example/open?to=https://captures.example/a?sig=made0up0secret", "https://docs.example/open?"],
    ["https://docs.example/open?https://captures.example/a?v=1&sig=made0up0secret", "https://docs.example/open?"],
    ["https://docs.example/open?https%3A%2F%2Fcaptures.example%2Fa%3Fsig%3Dmade0up0secret", "https://docs.example/open?"],
    ["[https://docs.example/a?b](https://captures.example/a?sig=made0up0secret", "[https://docs.example/a?"],
    ["https://captures.example/a?v=1&amp;amp;sig=made0up0secret", "https://captures.example/a?"],
  ] as const) assert.equal(redactSignedUrls(link), `${kept}[redacted]`);
});

test("a Policy parameter speaks for a link's expiry only beside Key-Pair-Id", () => {
  const now = Date.UTC(2026, 0, 2);
  const v2 = (expires: number, more = "") =>
    `https://made-up.s3.amazonaws.com/a.png?AWSAccessKeyId=made-up&Signature=made-up&Expires=${expires}${more}`;
  for (const more of ["", "&Policy=download", "&Policy="]) {
    assert.equal(evidenceLinkProblem(v2(now / 1000 - 1, more), now), "expired", more);
    assert.equal(evidenceLinkProblem(v2(now / 1000 + 1, more), now), null, more);
  }
  const policy = (end: number) => btoa(JSON.stringify({ Statement: [{ Resource: "https://cdn.example/*",
    Condition: { DateLessThan: { "AWS:EpochTime": end } } }] })).replace(/\+/gu, "-").replace(/=/gu, "_").replace(/\//gu, "~");
  const cloudFront = (end: number) => `https://cdn.example/a.png?Policy=${policy(end)}&Signature=made-up&Key-Pair-Id=made-up&Expires=1767225600`;
  assert.equal(evidenceLinkProblem(cloudFront(now / 1000 - 1), now), "expired");
  assert.equal(evidenceLinkProblem(cloudFront(now / 1000 + 1), now), null, "the policy, not Expires, says when");
});

test("a single quote before an ampersand belongs to the link, however JSON writes the ampersand", () => {
  for (const ampersand of ["&", "\\u0026", "\\\\u0026"]) {
    const link = `https://captures.example/a?title=it'${ampersand}sig=made0up0secret`;
    assert.equal(redactSignedUrls(`${link} end`), "https://captures.example/a?[redacted] end");
    for (let cut = 1; cut < link.length; cut++) {
      const stream = new SignedUrlStreamRedactor();
      assert.equal(stream.push(link.slice(0, cut)) + stream.push(`${link.slice(cut)} end`) + stream.flush(), "https://captures.example/a?[redacted] end", `cut at ${cut}`);
    }
  }
});

test("a new signed link must be written so that text shows it whole", () => {
  const signed = "https://captures.example/a?v=1&X-Amz-Signature=made0up0secret";
  for (const link of [signed, `${signed}\n`, " https://docs.example/a file?x=1", "https://docs.example/a?q=two words", "https://docs.example/a?q=a\\b",
    "https://docs.example/a?Signature\\=made-up",     "https://captures.example/it's?sig=made0up0secret", "not a link"]) assert.equal(signedLinkHasRawCharacter(link), false, link);
  for (const raw of ["\t", "\n", "\r", " ", "\"", "<", ">", "`", "\\", "''", "\u00a0", "\u2028"]) {
    for (const link of [`https://captures.example/a${raw}b?sig=made0up0secret`, `https://captures.example/a?v=1${raw}2&sig=made0up0secret`,
      `https://storage.googleapis.com/a?v=${raw}&access_token=made0up0secret`]) {
      assert.equal(signedLinkHasRawCharacter(link), true, JSON.stringify(link));
    }
  }
  assert.equal(signedLinkHasRawCharacter("https://captures.example/a?X-Amz-Signa\tture=made0up0secret"), true, "as the URL parser reads it");
});
