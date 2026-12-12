import assert from "node:assert/strict";
import { spawnSync } from "@wollipog/test-support/bounded-child-process";
import { mkdtempSync, writeFileSync, rmSync, mkdirSync, chmodSync, readFileSync, copyFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { checkInstallFreshness } from "./check-install-freshness.mjs";

const project = "lockfileVersion: '9.0'\nsettings:\n  autoInstallPeers: true\nimporters:\n  .:\n    dependencies:\n      example:\n        specifier: ^1.0.0\n        version: 1.0.0\n";
const environment = "lockfileVersion: '9.0'\nimporters:\n  .:\n    packageManagerDependencies:\n      pnpm: 12.27.0\n";

function fixture(t, wanted = project, installed = project) {
  const dir = mkdtempSync(join(tmpdir(), "install-freshness-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const paths = [join(dir, "wanted.yaml"), join(dir, "installed.yaml")];
  [wanted, installed].forEach((content, index) => {
    if (content !== null) writeFileSync(paths[index], content);
  });
  return paths;
}

test("single project document and pnpm 12 environment prefix both pass", (t) => {
  checkInstallFreshness(...fixture(t));
  checkInstallFreshness(...fixture(t, `---\n${environment}\n--- # project\n${project}`));
  checkInstallFreshness(...fixture(t, `${environment}\n# variable prefix length\n\n---\n${project}`));
});

test("formatting changes do not hide or invent project dependency differences", (t) => {
  checkInstallFreshness(...fixture(t, project.replaceAll("\n", "\r\n")));
  assert.throws(() => checkInstallFreshness(...fixture(t, project.replace("version: 1.0.0", "version: 1.0.1"))), /differs/);
  assert.throws(() => checkInstallFreshness(...fixture(t, `${environment}\n---\n${project}`, project.replace("specifier: ^1.0.0", "specifier: ^2.0.0"))), /differs/);
});

test("missing and unreadable paths fail", (t) => {
  assert.throws(() => checkInstallFreshness(...fixture(t, project, null)), /ENOENT/);
  assert.throws(() => checkInstallFreshness(...fixture(t, null)), /ENOENT/);
  const paths = fixture(t, project, null);
  mkdirSync(paths[1]);
  assert.throws(() => checkInstallFreshness(...paths), /EISDIR/);
  const protectedPaths = fixture(t);
  chmodSync(protectedPaths[1], 0);
  if (process.getuid?.() !== 0) assert.throws(() => checkInstallFreshness(...protectedPaths), /EACCES/);
});

test("malformed YAML, duplicate keys, invalid UTF-8 and empty/non-lock input fail on either side", (t) => {
  for (const invalid of ["", "[broken", "null", "---\n", "plain text", "lockfileVersion: 9\nimporters: []\n", `${project}lockfileVersion: 9\n`, Buffer.from([0xff])]) {
    assert.throws(() => checkInstallFreshness(...fixture(t, invalid)));
    assert.throws(() => checkInstallFreshness(...fixture(t, project, invalid)));
  }
  assert.throws(() => checkInstallFreshness(...fixture(t, "[broken\n---\n" + project)));
});

test("ambiguous or unsupported document layouts fail", (t) => {
  for (const wanted of [environment, `${project}---\n${project}`, `${project}---\n${environment}`, `${environment}---\n${project}---\n${project}`,
    `${environment.replace("pnpm: 12.27.0", "pnpm: 12.27.0\n    dependencies: {}")}---\n${project}`,
    `${environment.replace("      pnpm: 12.27.0", "      - invalid")}---\n${project}`]) {
    assert.throws(() => checkInstallFreshness(...fixture(t, wanted)), /layout/);
  }
  assert.throws(() => checkInstallFreshness(...fixture(t, project, `${environment}---\n${project}`)), /layout/);
});

test("CLI reports failure without attempting installation", (t) => {
  const paths = fixture(t, project, project.replace("version: 1.0.0", "version: 1.0.1"));
  const script = new URL("./check-install-freshness.mjs", import.meta.url);
  const result = spawnSync(process.execPath, [script.pathname, ...paths], { encoding: "utf8" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /Install freshness failed:.*differs/);
  writeFileSync(paths[1], project);
  const success = spawnSync(process.execPath, [script.pathname, ...paths], { encoding: "utf8" });
  assert.equal(success.status, 0);
  assert.match(success.stdout, /matches/);
});

test("repository lockfile parses with the supported pnpm document layout", (t) => {
  const wanted = readFileSync(new URL("../pnpm-lock.yaml", import.meta.url), "utf8");
  // Extract by YAML document markers, never by a fixed line offset.
  const projectDocument = wanted.split(/^---[^\S\r\n]*(?:#.*)?\r?\n/mu).at(-1);
  checkInstallFreshness(...fixture(t, wanted, projectDocument));
});

test("fresh checkout without installed parser reports the missing lock first", (t) => {
  const paths = fixture(t, project, null);
  const root = join(paths[0], "..");
  const script = join(root, "scripts", "check-install-freshness.mjs");
  mkdirSync(join(root, "scripts"));
  // A nearest package with a missing entry point deterministically prevents
  // fallback to any YAML parser in temp ancestors or Node's global folders.
  const parser = join(root, "packages", "protocol", "node_modules", "yaml");
  mkdirSync(parser, { recursive: true });
  writeFileSync(join(parser, "package.json"), JSON.stringify({ name: "yaml", exports: "./missing-parser.cjs" }));
  copyFileSync(new URL("./check-install-freshness.mjs", import.meta.url), script);
  const run = () => spawnSync(process.execPath, [script, ...paths], {
    encoding: "utf8", env: { ...process.env, NODE_PATH: "" },
  });
  const missingLock = run();
  assert.equal(missingLock.status, 1);
  assert.match(missingLock.stderr, /Install freshness failed: ENOENT/);
  assert.doesNotMatch(missingLock.stderr, /Cannot find module/);
  writeFileSync(paths[1], project);
  const missingParser = run();
  assert.equal(missingParser.status, 1);
  assert.match(missingParser.stderr, /Install freshness failed: Cannot find module .*missing-parser\.cjs/);
});
