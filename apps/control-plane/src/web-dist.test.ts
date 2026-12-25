import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "@wollipog/test-support/bounded-child-process";
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { join, resolve } from "node:path";
import {
  appShellSecurityHeaders,
  injectManifestLink,
  injectSameOriginMarker,
  isIndexHtmlPath,
  isPackagedExec,
  isSpaNavigation,
  normalizeRequestPath,
  readWebIndexHtml,
  resolveWebDist,
  shouldCacheWebIndex,
  skippedWebBundleMessage,
  webBundleNotServedError,
  webBundleRemedy,
  webDistCandidates,
  type WebDistFiles,
} from "./web-dist.js";

/** Only these paths exist; reading one fails with the code `failures` gives it. */
const files = (paths: string[], failures: Record<string, string> = {}): WebDistFiles => ({
  exists: (p) => paths.includes(p),
  readFailure: (p) => failures[p] ?? (paths.includes(p) ? null : "ENOENT"),
});

/** Only `index.html` exists in `dir` — a well-formed built bundle. */
const bundleAt = (...dirs: string[]) => files(dirs.map((d) => join(d, "index.html")));

const served = (dir: string | null) => ({ dir, unreadable: [] });

test("isPackagedExec: true only for a packaged binary, not a plain node/tsx run", () => {
  assert.equal(isPackagedExec("/opt/app/control-plane"), true);
  assert.equal(isPackagedExec("C:\\app\\control-plane.exe"), true);
  assert.equal(isPackagedExec("/usr/bin/node"), false);
  assert.equal(isPackagedExec("C:\\Program Files\\nodejs\\node.exe"), false);
  assert.equal(isPackagedExec("C:\\Program Files\\nodejs\\NODE.EXE"), false); // case-insensitive
});

test("shouldCacheWebIndex reloads only the pnpm dev lifecycle", () => {
  assert.equal(shouldCacheWebIndex("/opt/app/control-plane", "dev"), true);
  assert.equal(shouldCacheWebIndex("/usr/bin/node", "dev"), false);
  assert.equal(shouldCacheWebIndex("/usr/bin/node", "start"), true);
  assert.equal(shouldCacheWebIndex("/usr/bin/node"), true);
});

test("webDistCandidates: env override wins, then execDir (packaged only), then the cwd layouts", () => {
  const c = webDistCandidates({ WOLLIPOG_WEB_DIST: "/custom/dist" }, "/repo", "/opt/app/cp");
  assert.equal(c[0], "/custom/dist");
  assert.equal(c[1], join("/opt/app", "web"));
  assert.equal(c[2], join("/repo", "apps", "web", "dist"));
  assert.equal(c[3], join("/repo", "..", "web", "dist"));

  // No override, packaged → the packaged location leads.
  const d = webDistCandidates({}, "/repo", "/opt/app/cp");
  assert.equal(d[0], join("/opt/app", "web"));
  assert.equal(d.length, 3);
});

test("webDistCandidates prefers the Wollipog override and warns only on legacy fallback", () => {
  const warnings: string[] = [];
  assert.equal(
    webDistCandidates(
      { WOLLIPOG_WEB_DIST: "/current", MAM_WEB_DIST: "/legacy" },
      "/repo",
      "/opt/app/cp",
      (warning) => warnings.push(warning),
    )[0],
    "/current",
  );
  assert.deepEqual(warnings, []);
  assert.equal(
    webDistCandidates(
      { MAM_WEB_DIST: "/legacy" },
      "/repo",
      "/opt/app/cp",
      (warning) => warnings.push(warning),
    )[0],
    "/legacy",
  );
  assert.deepEqual(warnings, ["MAM_WEB_DIST is deprecated; use WOLLIPOG_WEB_DIST"]);
  assert.equal(
    webDistCandidates({ WOLLIPOG_WEB_DIST: "", MAM_WEB_DIST: "/legacy" }, "/repo", "/opt/app/cp")[0],
    join("/opt/app", "web"),
    "an explicitly empty new value suppresses the legacy override",
  );
});

test("webDistCandidates resolves a relative override against the working directory", () => {
  // `@fastify/static` refuses a relative root, so passing one through stopped the control plane.
  assert.equal(webDistCandidates({ WOLLIPOG_WEB_DIST: "web" }, "/srv/wollipog", "/opt/app/cp")[0], resolve("/srv/wollipog", "web"));
});

// Under `node`/`tsx`, execPath is the shared Node binary — a `web/` folder beside it is not ours,
// and serving it would grant a stale/planted page same-origin trust over the API.
test("webDistCandidates: a node/tsx run never consults <dirname(node)>/web", () => {
  const c = webDistCandidates({}, "/repo", "C:\\Program Files\\nodejs\\node.exe");
  assert.ok(!c.some((p) => p.toLowerCase().includes("nodejs")), "the node bin dir must not be a candidate");
  assert.equal(c[0], join("/repo", "apps", "web", "dist"), "the repo build leads in dev");
});

test("resolveWebDist: under node, the repo dist wins over a planted web/ beside the node binary", () => {
  const nodeExe = "C:\\Program Files\\nodejs\\node.exe";
  const planted = join("C:\\Program Files\\nodejs", "web");
  const repo = join("/repo", "apps", "web", "dist");
  assert.deepEqual(resolveWebDist({}, "/repo", nodeExe, bundleAt(planted, repo)), served(repo));
  // With nothing in the repo, the planted dir is still NOT served.
  assert.deepEqual(resolveWebDist({}, "/repo", nodeExe, bundleAt(planted)), served(null));
});

test("resolveWebDist: picks the first candidate holding a built bundle, else null", () => {
  const present = join("/repo", "apps", "web", "dist");
  assert.deepEqual(resolveWebDist({}, "/repo", "/opt/app/cp", bundleAt(present)), served(present));

  // An override that exists outranks the repo build.
  assert.deepEqual(resolveWebDist({ WOLLIPOG_WEB_DIST: "/custom" }, "/repo", "/opt/app/cp", bundleAt(present, "/custom")), served("/custom"));

  // An override pointing at nothing falls through rather than breaking serving.
  assert.deepEqual(resolveWebDist({ WOLLIPOG_WEB_DIST: "/gone" }, "/repo", "/opt/app/cp", bundleAt(present)), served(present));

  // Nothing built anywhere → null (API-only; the UI just isn't browser-served).
  assert.deepEqual(resolveWebDist({}, "/repo", "/opt/app/cp", bundleAt()), served(null));
});

// `WOLLIPOG_WEB_DIST=apps/web` (missing `/dist`) would publish src/, package.json and configs.
test("resolveWebDist never serves a source root, readable or not", () => {
  const srcRoot = join("/repo", "apps", "web");
  const dist = join("/repo", "apps", "web", "dist"); // must match webDistCandidates' join() exactly
  const env = { WOLLIPOG_WEB_DIST: srcRoot };
  const index = join(srcRoot, "index.html");
  for (const marker of ["package.json", "src"]) {
    const paths = [index, join(srcRoot, marker)];
    // A misconfigured override is ignored rather than publishing the source tree.
    assert.deepEqual(resolveWebDist(env, "/repo", "/opt/app/cp", files([...paths, join(dist, "index.html")])), served(dist), marker);
    assert.deepEqual(resolveWebDist(env, "/repo", "/opt/app/cp", files(paths)), served(null), marker);
    // Fixing its permissions would not make it servable, so it is not reported as unreadable.
    assert.deepEqual(resolveWebDist(env, "/repo", "/opt/app/cp", files(paths, { [index]: "EACCES" })), served(null), marker);
  }
});

test("resolveWebDist passes over an unreadable bundle and reports which one", () => {
  const env = { WOLLIPOG_WEB_DIST: "/custom" };
  const sibling = join("/opt/app", "web");
  const repo = join("/repo", "apps", "web", "dist");
  const at = (dir: string) => join(dir, "index.html");
  for (const code of ["EACCES", "EPERM", "EIO", "NOT_A_FILE"]) {
    assert.deepEqual(
      resolveWebDist(env, "/repo", "/opt/app/cp", files([at("/custom"), at(sibling)], { [at("/custom")]: code })),
      { dir: sibling, unreadable: [{ dir: "/custom", code }] },
    );
  }
  // Every unreadable candidate ahead of the served one is reported, in lookup order.
  const denied = { [at("/custom")]: "EACCES", [at(sibling)]: "EACCES" };
  const both = [{ dir: "/custom", code: "EACCES" }, { dir: sibling, code: "EACCES" }];
  const present = [sibling, at("/custom"), at(sibling)];
  assert.deepEqual(resolveWebDist(env, "/repo", "/opt/app/cp", files([...present, at(repo)], denied)), { dir: repo, unreadable: both });
  assert.deepEqual(resolveWebDist(env, "/repo", "/opt/app/cp", files(present, denied)), { dir: null, unreadable: both });
  // One behind the served bundle is never reached.
  assert.deepEqual(resolveWebDist(env, "/repo", "/opt/app/cp", files([at("/custom"), at(sibling)], { [at(sibling)]: "EACCES" })), served("/custom"));
});

test("resolveWebDist reports a default location it cannot enter only when that directory is known to exist", () => {
  const sibling = join("/opt/app", "web");
  const denied: WebDistFiles = { exists: () => false, readFailure: () => "EACCES" };
  assert.deepEqual(resolveWebDist({}, "/home/other", "/opt/app/cp", denied), served(null), "nothing shows a bundle is there");
  assert.deepEqual(resolveWebDist({ WOLLIPOG_WEB_DIST: "/custom" }, "/home/other", "/opt/app/cp", denied),
    { dir: null, unreadable: [{ dir: "/custom", code: "EACCES" }] }, "the operator chose this one");
  assert.deepEqual(resolveWebDist({}, "/home/other", "/opt/app/cp", { ...denied, exists: (p) => p === sibling }),
    { dir: null, unreadable: [{ dir: sibling, code: "EACCES" }] });
});

test("a directory reached through two lookup locations is tried and reported once", () => {
  // The documented direct launch sets the variable to the `web/` directory beside the executable.
  const sibling = join("/opt/app", "web");
  const denied = files([sibling, join(sibling, "index.html")], { [join(sibling, "index.html")]: "EACCES" });
  for (const override of [sibling, `${sibling}/`]) {
    const env = { WOLLIPOG_WEB_DIST: override };
    assert.deepEqual(resolveWebDist(env, "/repo", "/opt/app/cp", denied), { dir: null, unreadable: [{ dir: override, code: "EACCES" }] });
    assert.equal(webDistCandidates(env, "/repo", "/opt/app/cp").length, 3);
  }
});

test("a FIFO swapped in for index.html during the check cannot block startup", { skip: process.platform === "win32" && "no FIFOs" }, (t) => {
  const dir = mkdtempSync(join(tmpdir(), "wollipog-web-dist-fifo-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "index.html"), "<html></html>");
  execFileSync("mkfifo", [join(dir, "replacement")]);
  // In a child process, because a blocked synchronous open could not be interrupted here.
  const script = `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    const [dir, module] = process.argv.slice(1);
    const stat = fs.statSync;
    fs.statSync = (path, ...rest) => {
      const info = stat(path, ...rest);
      if (path === dir + "/index.html" && info.isFile()) fs.renameSync(dir + "/replacement", path);
      return info;
    };
    syncBuiltinESMExports();
    const { resolveWebDist } = await import(module);
    console.log(JSON.stringify(resolveWebDist({ WOLLIPOG_WEB_DIST: dir }, dir + "/cwd", process.execPath)));
  `;
  const child = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "-e", script, dir, new URL("./web-dist.ts", import.meta.url).href],
    { encoding: "utf8", timeout: 15_000 });
  assert.equal(child.status, 0, child.error?.message ?? child.stderr);
  assert.deepEqual(JSON.parse(child.stdout), { dir: null, unreadable: [{ dir, code: "NOT_A_FILE" }] });
});

test("the unreadable-bundle messages name the directory and cause locally, and never in the public 404", () => {
  const denied = { dir: "/srv/private/web", code: "EACCES" };
  assert.match(skippedWebBundleMessage(denied), /\/srv\/private\/web.*index\.html.*permission denied/u);
  assert.match(skippedWebBundleMessage({ dir: "/w", code: "NOT_A_FILE" }), /not a regular file/u);
  assert.match(skippedWebBundleMessage({ dir: "/w", code: "EIO" }), /EIO/u);
  // The first is the one the lookup prefers, so fixing it is enough.
  assert.match(webBundleRemedy([denied, { dir: "/later", code: "EIO" }]), /account.*\/srv\/private\/web/u);
  assert.match(webBundleRemedy([{ dir: "/w", code: "NOT_A_FILE" }]), /replace.*\/w/u);
  assert.doesNotMatch(webBundleRemedy([denied]), /wollipog-web\.tar\.gz/u, "the bundle is already there");
  assert.match(webBundleRemedy([]), /wollipog-web\.tar\.gz/u);
  assert.ok(webBundleNotServedError([]).endsWith(webBundleRemedy([])));
  const public404 = webBundleNotServedError([denied]);
  assert.match(public404, /cannot read/u);
  assert.doesNotMatch(public404, /srv|private/u);
});

test("resolveWebDist reads real files: a missing, damaged, readable or denied index.html", (t) => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-web-dist-unit-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, "chosen");
  const index = join(dir, "index.html");
  // No default location exists below `root`, so only the override can match.
  const resolveChosen = () => resolveWebDist({ WOLLIPOG_WEB_DIST: dir }, join(root, "cwd"), join(root, "bin", "cp"));

  assert.deepEqual(resolveChosen(), served(null), "no directory");
  mkdirSync(dir);
  assert.deepEqual(resolveChosen(), served(null), "no index.html");
  mkdirSync(index);
  assert.deepEqual(resolveChosen(), { dir: null, unreadable: [{ dir, code: "NOT_A_FILE" }] });
  rmSync(index, { recursive: true });
  writeFileSync(index, "");
  assert.deepEqual(resolveChosen(), served(dir), "an empty file is still readable");
  writeFileSync(index, "<html></html>");
  assert.deepEqual(resolveChosen(), served(dir));

  // Windows has no POSIX modes and root ignores them.
  if (process.platform === "win32" || process.getuid?.() === 0) return;
  const denied = { dir: null, unreadable: [{ dir, code: "EACCES" }] };
  chmodSync(index, 0o000);
  assert.deepEqual(resolveChosen(), denied, "unreadable file");
  chmodSync(index, 0o600);
  chmodSync(dir, 0o000);
  try {
    assert.deepEqual(resolveChosen(), denied, "directory that cannot be entered");
  } finally {
    chmodSync(dir, 0o700);
  }
});

test("isSpaNavigation: client routes render the shell; assets and the API 404 honestly", () => {
  assert.equal(isSpaNavigation("GET", "/"), true);
  assert.equal(isSpaNavigation("GET", "/sessions/~YQBiAGMA"), true);
  assert.equal(isSpaNavigation("GET", "/runs/~cgB1AG4AXwBhAGIAYwA"), true);
  assert.equal(isSpaNavigation("GET", "/pods/~cABvAGQAXwBhAGIAYwA"), true);
  assert.equal(isSpaNavigation("GET", "/sessions/~ZgBvAG8ALgB0AHgAdAA"), true);
  assert.equal(isSpaNavigation("HEAD", "/sessions/~YQAvAC4ALgAvAGYAbwBvAC4AdAB4AHQA"), true);
  assert.equal(isSpaNavigation("GET", "/automations"), true);
  assert.equal(isSpaNavigation("HEAD", "/board"), true);

  // A missing asset must 404, not return HTML the browser would parse as JS.
  assert.equal(isSpaNavigation("GET", "/assets/index-abc.js"), false);
  assert.equal(isSpaNavigation("GET", "/favicon.ico"), false);
  assert.equal(isSpaNavigation("GET", "/sessions/~YQBiAGMA/nested.js"), false);
  assert.equal(isSpaNavigation("GET", "/runs/~cgB1AG4AXwBhAGIAYwA/chunk.css"), false);

  // The API and sockets never fall back to the shell.
  assert.equal(isSpaNavigation("GET", "/api"), false);
  assert.equal(isSpaNavigation("GET", "/api/nonexistent"), false);
  assert.equal(isSpaNavigation("GET", "/ui"), false);
  assert.equal(isSpaNavigation("GET", "/runner"), false);
  assert.equal(isSpaNavigation("GET", "/hooks"), false);

  // Only navigations — a stray POST/DELETE to an unknown path is a 404, not the shell.
  assert.equal(isSpaNavigation("POST", "/board"), false);
  assert.equal(isSpaNavigation("DELETE", "/board"), false);
});

test("normalizeRequestPath: alternate spellings collapse to one canonical path", () => {
  assert.equal(normalizeRequestPath("/"), "/");
  assert.equal(normalizeRequestPath("//"), "/");
  assert.equal(normalizeRequestPath("//index.html"), "/index.html");
  assert.equal(normalizeRequestPath("/./index.html"), "/index.html");
  assert.equal(normalizeRequestPath("/index.html/"), "/index.html");
  assert.equal(normalizeRequestPath("/a/../index.html"), "/index.html");
  assert.equal(normalizeRequestPath("\\index.html"), "/index.html"); // backslashes fold
  assert.equal(normalizeRequestPath("/%75i/"), "/ui"); // percent-decoded
  assert.equal(normalizeRequestPath("/ui//"), "/ui");
  assert.equal(normalizeRequestPath("/../package.json"), "/package.json"); // can't escape upward
  assert.equal(normalizeRequestPath("/%zz"), "/%zz"); // malformed escape survives
});

// The exact-string `/index.html` route only beats the wildcard for that exact spelling; every
// other spelling reached the RAW file. An unmarked shell makes a phone target 127.0.0.1 — itself.
test("isIndexHtmlPath: matches every spelling of the entry document, and nothing else", () => {
  for (const p of ["/index.html", "/INDEX.HTML", "/Index.Html", "//index.html", "/./index.html", "/index.html/"]) {
    assert.equal(isIndexHtmlPath(p), true, `${p} must be treated as the entry document`);
  }
  for (const p of ["/", "/board", "/assets/index.html", "/index.htmlx", "/notindex.html"]) {
    assert.equal(isIndexHtmlPath(p), false, `${p} must not be`);
  }
});

test("isSpaNavigation: every entry-document spelling renders the (marked) shell", () => {
  for (const p of ["/", "/index.html", "/INDEX.HTML", "//index.html", "/./index.html", "/index.html/"]) {
    assert.equal(isSpaNavigation("GET", p), true, `${p} should render the shell`);
  }
});

// `/ui/` misses the exact `/ui` socket route. An exact-match check served the SHELL for
// `GET /ui/?token=<device token>`, stranding a reusable credential in history/referrers.
test("isSpaNavigation: reserved paths are prefix-matched, including trailing slash and encoding", () => {
  assert.equal(isSpaNavigation("GET", "/ui/"), false);
  assert.equal(isSpaNavigation("GET", "/runner/"), false);
  assert.equal(isSpaNavigation("GET", "/api/"), false);
  assert.equal(isSpaNavigation("GET", "/hooks/"), false);
  assert.equal(isSpaNavigation("GET", "/ui/anything"), false);

  // Percent-encoded spellings decode to the same reserved prefixes.
  assert.equal(isSpaNavigation("GET", "/%75i/"), false, "/ui/ encoded");
  assert.equal(isSpaNavigation("GET", "/%61pi/x"), false, "/api/x encoded");
  assert.equal(isSpaNavigation("GET", "/%68ooks/v1"), false, "/hooks/v1 encoded");

  // A malformed escape must not throw — it simply isn't a reserved path.
  assert.equal(isSpaNavigation("GET", "/%zz"), true);

  // Lookalikes are still ordinary client routes.
  assert.equal(isSpaNavigation("GET", "/uix"), true);
  assert.equal(isSpaNavigation("GET", "/apix"), true);
  assert.equal(isSpaNavigation("GET", "/hooksx"), true);
});

test("injectSameOriginMarker: inserts before </head> and is idempotent", () => {
  const html = "<!doctype html><html><head><title>x</title></head><body></body></html>";
  const out = injectSameOriginMarker(html);
  assert.ok(out.includes("window.__WOLLIPOG_SAME_ORIGIN__=1"));
  assert.ok(out.includes("window.__MAM_SAME_ORIGIN__=1"), "a stale pre-rename bundle still detects same-origin serving");
  assert.ok(out.indexOf("__WOLLIPOG_SAME_ORIGIN__") < out.indexOf("</head>"), "marker lands inside <head>");
  // Re-injecting a served page must not stack duplicate scripts.
  assert.equal(injectSameOriginMarker(out), out);
  // No </head> (unexpected minifier output) → prepend rather than silently drop the marker.
  assert.ok(injectSameOriginMarker("<body>hi</body>").startsWith("<script>"));

  const legacy = "<head><script>window.__MAM_SAME_ORIGIN__=1</script></head>";
  const upgraded = injectSameOriginMarker(legacy);
  assert.equal(upgraded.match(/__MAM_SAME_ORIGIN__/g)?.length, 1, "legacy marker is not duplicated");
  assert.ok(upgraded.includes("window.__WOLLIPOG_SAME_ORIGIN__=1"), "new bundles also work with legacy-marked HTML");

  const renamed = "<head><script>window.__WOLLIPOG_SAME_ORIGIN__=1</script></head>";
  const bridged = injectSameOriginMarker(renamed);
  assert.equal(bridged.match(/__WOLLIPOG_SAME_ORIGIN__/g)?.length, 1, "renamed marker is not duplicated");
  assert.ok(bridged.includes("window.__MAM_SAME_ORIGIN__=1"), "stale bundles also work with renamed-marked HTML");
});

test("readWebIndexHtml retains the last complete shell across watched-build races", () => {
  const fresh = readWebIndexHtml("/web", null, (path, encoding) => {
    assert.equal(path, join("/web", "index.html"));
    assert.equal(encoding, "utf8");
    return "<head></head><body>fresh</body>";
  });
  assert.match(fresh!, /__WOLLIPOG_SAME_ORIGIN__/u);
  assert.equal(readWebIndexHtml("/web", fresh, () => { throw new Error("ENOENT"); }), fresh);
  assert.equal(readWebIndexHtml("/web", null, () => { throw new Error("ENOENT"); }), null);
});

test("the HTTP shell links the manifest even when the desktop build stripped it (#5404)", () => {
  // The desktop bundle's index.html, after stripManifestLink: the apple-touch-icon link survives.
  const desktop = `<head><link rel="apple-touch-icon" href="/icons/apple-touch-icon.png" /><title>Wollipog</title></head><body></body>`;
  const linked = injectManifestLink(desktop);
  assert.equal(linked.match(/rel="manifest"/gu)?.length, 1);
  assert.ok(linked.indexOf(`<link rel="manifest" href="/manifest.webmanifest" />`) < linked.indexOf("</head>"));
  assert.equal(injectManifestLink(linked), linked, "idempotent");
  // The browser build already links it, in any quoting; nothing is added.
  for (const browser of [
    `<head><link rel="manifest" href="/manifest.webmanifest" /></head>`,
    `<head><link href="/manifest.webmanifest" rel='manifest'></head>`,
    `<head><LINK REL=manifest href="/m.webmanifest"></head>`,
  ]) assert.equal(injectManifestLink(browser), browser);
  // A shell with no head is left alone rather than given a stray tag.
  assert.equal(injectManifestLink("<body></body>"), "<body></body>");
  // The served shell goes through it.
  const served = readWebIndexHtml("/web", null, () => desktop)!;
  assert.match(served, /<link rel="manifest" href="\/manifest\.webmanifest" \/>/u);
  assert.match(served, /__WOLLIPOG_SAME_ORIGIN__/u);
});

test("appShellSecurityHeaders hashes inline script bodies and ignores external script tags", () => {
  const inline = 'document.createElement("img").src = "/x.png";';
  const html = `<head><script>${inline}</script><script type="module" src="/assets/app.js"></script></head>`;
  const csp = appShellSecurityHeaders(html)["Content-Security-Policy"]!;
  const expected = createHash("sha256").update(inline).digest("base64");
  assert.ok(csp.includes(`'sha256-${expected}'`), "inline body containing src= remains hash-authorized");
  const empty = createHash("sha256").update("").digest("base64");
  assert.ok(!csp.includes(`'sha256-${empty}'`), "external src script is not treated as an empty inline script");
  assert.match(csp, /img-src 'self' data: blob: https:/, "HTTPS transcript images remain loadable in production");
  assert.match(csp, /media-src 'self' blob: https:/, "HTTPS transcript videos remain playable in production");
});
