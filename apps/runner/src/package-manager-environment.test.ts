import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import test from "node:test";
import { scrubPackageManagerEnvironment } from "./package-manager-environment.js";
import { layerLaunchEnvironment, spawnAgent } from "./spawn.js";
import { parseWorktreeSetupConfig, runWorktreeSetup, runWorktreeTeardown } from "./worktree-setup.js";

test("global package-manager config and unrelated PATH entries survive without lifecycle evidence", () => {
  const env = { npm_config_registry: "https://registry.example.invalid", pnpm_config_verify_deps_before_run: "false", PNPM_HOME: "/tools/pnpm",
    PATH: "/runner/node_modules/.bin:/cache/pnpm/dist/node-gyp-bin:/usr/bin" };
  assert.deepEqual(scrubPackageManagerEnvironment(env), env);
});

for (const platform of ["linux", "darwin", "win32"] as const) {
  test(`script environment cleanup uses exact evidence and explicit overrides on ${platform}`, () => {
    const windows = platform === "win32";
    const root = windows ? "C:\\Runner" : "/Runner";
    const execpath = windows ? "C:\\Cache\\bin\\pnpm.mjs" : "/Cache/bin/pnpm.mjs";
    const bin = windows ? "c:\\runner\\node_modules\\.bin\\" : "/Runner/node_modules/.bin/";
    const gyp = windows ? "c:\\cache\\dist\\node-gyp-bin" : "/Cache/dist/node-gyp-bin";
    const separator = windows ? ";" : ":";
    const ordinary = windows ? "C:\\Other\\node_modules\\.bin;C:\\Tools;;C:\\Corepack" : "/Other/node_modules/.bin:/usr/bin::/Corepack";
    const env = { NPM_LIFECYCLE_EVENT: "dev:all:no-watch", NPM_CONFIG_REGISTRY: "parent-registry",
      NPM_PACKAGE_JSON: `${root}${windows ? "\\" : "/"}package.json`, PNPM_SCRIPT_SRC_DIR: root,
      npm_execpath: execpath, COREPACK_ROOT: "/corepack", npm_config_user_agent: "pnpm/11.29.0", pnpm_config_verify_deps_before_run: "false",
      Path: `${bin}${separator}${gyp}${separator}${ordinary}`, KEEP: "yes" };
    const clean = scrubPackageManagerEnvironment(env, platform);
    assert.deepEqual(clean, { Path: ordinary, KEEP: "yes" });
    assert.equal(env.COREPACK_ROOT, "/corepack", "never mutate the daemon environment");
    const merged = layerLaunchEnvironment([clean, { npm_config_registry: "project-registry", Path: "explicit-path" }], platform);
    assert.equal(merged.npm_config_registry, "project-registry");
    assert.equal(merged.Path, "explicit-path");
  });
}

test("macOS PATH comparisons ignore case while Linux preserves distinct paths", () => {
  const env = { PNPM_SCRIPT_SRC_DIR: "/Runner", PATH: "/runner/node_modules/.bin:/usr/bin" };
  assert.equal(scrubPackageManagerEnvironment(env, "darwin").PATH, "/usr/bin");
  assert.equal(scrubPackageManagerEnvironment(env, "linux").PATH, env.PATH);
});

test("setup, teardown and provider launches scrub a differently pinned runner environment", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "wollipog-package-env-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const inherited = { npm_lifecycle_event: "dev:all:no-watch", npm_lifecycle_script: "dev-stack",
    npm_config_registry: "parent-registry", npm_config_user_agent: "pnpm/11.29.0", pnpm_config_verify_deps_before_run: "false",
    npm_execpath: join(root, "cache", "bin", "pnpm.mjs"), npm_package_json: join(root, "runner", "package.json"),
    PNPM_SCRIPT_SRC_DIR: join(root, "runner"), COREPACK_ROOT: join(root, "corepack"),
    PATH: [join(root, "runner", "node_modules", ".bin"), join(root, "cache", "dist", "node-gyp-bin"),
      process.env.PATH ?? ""].join(delimiter) };
  const saved = Object.fromEntries(Object.keys(inherited).map((key) => [key, process.env[key]]));
  Object.assign(process.env, inherited);
  t.after(() => { for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  } });
  const probe = join(root, "probe.cjs");
  const packageManager = JSON.parse(await readFile(new URL("../../../package.json", import.meta.url), "utf8")).packageManager as string;
  const pinnedVersion = packageManager.slice("pnpm@".length).split("+")[0]!;
  // A script file also exercises Windows' shell launcher without inline-code quoting issues.
  await writeFile(probe, `const assert = require('node:assert/strict');
    const expected = JSON.parse(process.env.EXPECTED_ENV);
    for (const [key, value] of Object.entries(expected)) assert.equal(process.env[key] ?? null, value, key);
    assert.equal(require('./package.json').packageManager, ${JSON.stringify(packageManager)});
    console.log('project environment ready');`);
  await writeFile(join(root, "package.json"), JSON.stringify({ packageManager }));
  const expected = Object.fromEntries(Object.keys(inherited).map((key) => [key, key === "PATH" ? saved.PATH ?? "" : null]));
  // Configuration is parsed as .wollipog.json, then merged by the production setup path.
  const environment = { EXPECTED_ENV: JSON.stringify({ ...expected, npm_config_registry: "project-registry" }),
    npm_config_registry: "project-registry" };
  const config = parseWorktreeSetupConfig(JSON.stringify({ version: 1, environment,
    setup: [
      { name: "Check Project Environment", command: [process.execPath, probe], timeoutSeconds: 10 },
      // The repository's test toolchain includes its pinned pnpm. Exercise actual version
      // selection as well as the offline environment probe. Provision the pinned toolchain first.
      { name: "Select Project pnpm", command: ["pnpm", "--version"], timeoutSeconds: 30 },
    ] }));
  let pnpmOutput = "";
  const setup = await runWorktreeSetup({ context: { kind: "native" }, primaryCheckout: root,
    worktreePath: root, branch: "test", config,
    onOutput: (index, output) => { if (index === 1) pnpmOutput += output; } });
  assert.equal(setup.status, "completed", JSON.stringify(setup));
  assert.ok(pnpmOutput.split(/\r?\n/u).some((line) => line.trim() === pinnedVersion), pnpmOutput);
  const teardown = await runWorktreeTeardown({ context: { kind: "native" }, worktreePath: root,
    configHash: "test", environment, steps: config.setup });
  assert.equal(teardown.steps[0]?.status, "completed", JSON.stringify(teardown));
  const overrides = { COREPACK_ROOT: "project-corepack", npm_lifecycle_event: "project-event", PATH: saved.PATH ?? "" };
  const providerEnvironment = { ...environment, ...overrides,
    EXPECTED_ENV: JSON.stringify({ ...expected, npm_config_registry: "project-registry", ...overrides }) };
  const child = spawnAgent({ command: process.execPath, args: [probe], cwd: root, env: providerEnvironment });
  child.stdin.end();
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += String(chunk); });
  const code = await new Promise<number | null>((resolve, reject) => {
    child.once("error", reject); child.once("close", resolve);
  });
  assert.equal(code, 0, stderr);
});
