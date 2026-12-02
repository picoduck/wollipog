import assert from "node:assert/strict";
import { cpSync, existsSync, mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { spawnSync } from "@wollipog/test-support/bounded-child-process";
import { campaignPackageStore, prepareCampaignCommand, runCampaignCommand } from "./campaign-command-broker.js";
import { setCampaignCredentialRoots } from "./campaign-operation-evidence.js";
import { resolveExecutionIsolation } from "./execution-isolation.js";
import { managedWorktreeGitWritableRoots, managedWorktreeReadOnlyPaths } from "./managed-worktree-sandbox.js";

const bwrap = "/usr/bin/bwrap";
const namespaceUsable = process.platform === "linux" && spawnSync(bwrap, [
  "--ro-bind", "/", "/", "--unshare-pid", "--", "/bin/true",
], { stdio: "ignore", timeout: 5_000 }).status === 0;

test("the local broker runs project code and Git without ambient credentials or access to the provider network", {
  skip: namespaceUsable ? false : "bubblewrap cannot create a user namespace on this host",
}, async (t) => {
  const root = realpathSync(mkdtempSync(join(process.cwd(), "campaign-command-test-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repoPath = join(root, "primary");
  const worktreePath = join(root, "managed");
  const credentials = join(root, "private");
  mkdirSync(repoPath);
  mkdirSync(credentials);
  const secret = join(credentials, "synthetic");
  writeFileSync(secret, "synthetic credential");
  setCampaignCredentialRoots(() => ({ roots: [credentials], except: [] }));
  t.after(() => setCampaignCredentialRoots(() => ({ roots: [], except: [] })));
  const git = (...args: string[]) => {
    const result = spawnSync("git", args, { cwd: repoPath, encoding: "utf8", timeout: 10_000 });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  git("init", "-b", "main");
  git("-c", "user.email=fixture@example.invalid", "-c", "user.name=Fixture", "commit", "--allow-empty", "-m", "initial");
  git("worktree", "add", "-b", "worker", worktreePath);
  symlinkSync(secret, join(worktreePath, "credential-link"));
  symlinkSync(credentials, join(worktreePath, "outside"));
  const paths = [{ repoPath, worktreePath }];
  const readOnlyPaths = managedWorktreeReadOnlyPaths(paths, true);
  const isolation = await resolveExecutionIsolation({ mode: "bwrap", network: "inherit" }, { kind: "native" }, {}, {
    driver: "acp", dataDir: join(root, "state"), env: {}, sessionId: "broker-test", cwd: worktreePath,
    readOnlyPaths,
    protectedWorktree: { path: worktreePath, gitWritableRoots: managedWorktreeGitWritableRoots(worktreePath, paths),
      requiredReadOnlyPaths: readOnlyPaths },
  });
  assert.ok(isolation?.backend === "bwrap");
  isolation.writableBinds = [{ source: credentials, target: credentials }];
  // Keep setup diagnostics limited to this synthetic fixture. The production refusal does not
  // expose host paths or launcher stderr to the caller.
  const probe = prepareCampaignCommand({ command: "true" }, isolation);
  const launch = spawnSync(probe.executable, probe.args, {
    env: {}, encoding: "utf8", stdio: ["ignore", "pipe", "pipe", "pipe"], timeout: 10_000,
  });
  assert.equal(launch.status, 0, launch.stderr || launch.error?.message);
  const listener = createServer((socket) => socket.end());
  await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
  t.after(() => listener.close());
  const address = listener.address();
  assert.ok(address && typeof address !== "string");
  const networkProbe = `node -e 'const s=require("net").connect(${address.port}, "127.0.0.1"); s.on("error", () => process.exit(0)); s.on("connect", () => process.exit(1))'`;
  process.env.WOLLIPOG_SYNTHETIC_COMMAND_SECRET = "fixture";
  t.after(() => { delete process.env.WOLLIPOG_SYNTHETIC_COMMAND_SECRET; });

  const result = await runCampaignCommand({ command: [
    'test -z "${WOLLIPOG_SYNTHETIC_COMMAND_SECRET:-}" && test -z "${GH_TOKEN:-}" && test -z "${SSH_AUTH_SOCK:-}"',
    `test ! -e "${secret}" && test ! -e credential-link`,
    `! touch "${join(repoPath, "escaped")}"`,
    `! sh -c 'printf bad > .git'`,
    networkProbe,
    "node -e 'require(\"fs\").writeFileSync(\"local.txt\", \"local\")'",
    "git add local.txt",
    "git -c user.email=fixture@example.invalid -c user.name=Fixture commit -m confined",
    "printf '*.bin filter=lfs\n' > .gitattributes",
    "touch artifact.bin",
    "! git add artifact.bin",
  ].join(" && ") }, isolation);
  assert.equal(result.outcome, "finished", JSON.stringify(result));
  assert.equal(result.exitCode, 0, result.output);
  assert.equal(readFileSync(join(worktreePath, "local.txt"), "utf8"), "local");
  assert.equal(git("log", "-1", "--format=%s", "worker").trim(), "confined");
  assert.equal((await runCampaignCommand({ command: "true", directory: "outside" }, isolation)).outcome, "refused");

  await t.test("offline package install uses the worktree store, suppresses scripts and preserves the lockfile", async () => {
    const install = { operation: "install_packages" as const };
    const missing = await runCampaignCommand(install, isolation);
    assert.equal(missing.outcome, "refused");
    assert.match(missing.reason, /worktree_pnpm_lockfile/u);

    const fixturePackage = join(root, "package");
    mkdirSync(fixturePackage);
    writeFileSync(join(fixturePackage, "package.json"), JSON.stringify({ name: "broker-fixture", version: "1.0.0" }));
    const pack = spawnSync("tar", ["-czf", join(worktreePath, "fixture.tgz"), "-C", root, "package"], { encoding: "utf8", timeout: 10_000 });
    assert.equal(pack.status, 0, pack.stderr);
    const packageJson = join(worktreePath, "package.json");
    const manifest = { name: "broker-project", private: true,
      dependencies: { "broker-fixture": "file:fixture.tgz" }, scripts: { postinstall: "touch package-script-ran" } };
    writeFileSync(packageJson, JSON.stringify(manifest));
    // The fixture lives under the CI checkout, which is a different pnpm workspace.
    writeFileSync(join(worktreePath, "pnpm-workspace.yaml"), "packages: []\n");

    // Model the approved bootstrap using only a synthetic local tarball. The CI worktree
    // already has the real pnpm package through the workflow's frozen dependency setup.
    const pnpm = dirname(createRequire(import.meta.url).resolve("pnpm"));
    const store = campaignPackageStore(worktreePath);
    const seeded = spawnSync(process.execPath, [join(pnpm, "bin/pnpm.mjs"), "install", "--offline",
      "--no-frozen-lockfile", "--ignore-scripts"], {
      cwd: worktreePath, env: { CI: "true", PNPM_CONFIG_STORE_DIR: store }, encoding: "utf8", timeout: 30_000,
    });
    assert.equal(seeded.status, 0, seeded.stdout + seeded.stderr);
    assert.ok(existsSync(store), seeded.stdout + seeded.stderr);
    cpSync(pnpm, join(worktreePath, "node_modules/fixture-pnpm"), { recursive: true });
    mkdirSync(join(worktreePath, "node_modules/.bin"), { recursive: true });
    symlinkSync("../fixture-pnpm/bin/pnpm.mjs", join(worktreePath, "node_modules/.bin/pnpm"));
    const lockfile = join(worktreePath, "pnpm-lock.yaml");
    const locked = readFileSync(lockfile, "utf8");

    rmSync(join(worktreePath, "node_modules/broker-fixture"));
    const restored = await runCampaignCommand(install, isolation);
    assert.equal(restored.outcome, "finished", JSON.stringify(restored));
    assert.equal(restored.exitCode, 0, restored.output);
    assert.ok(existsSync(join(worktreePath, "node_modules/broker-fixture/package.json")));
    assert.equal(existsSync(join(worktreePath, "package-script-ran")), false);
    assert.equal(readFileSync(lockfile, "utf8"), locked);

    writeFileSync(packageJson, JSON.stringify({ ...manifest, dependencies: { "broker-fixture": "9.0.0" } }));
    const drift = await runCampaignCommand(install, isolation);
    assert.equal(drift.outcome, "finished", JSON.stringify(drift));
    assert.notEqual(drift.exitCode, 0);
    assert.match(drift.output, /OUTDATED_LOCKFILE/u);
    assert.equal(readFileSync(lockfile, "utf8"), locked);
  });
});

test("an unproved command namespace never falls back to the runner shell", async () => {
  const result = await runCampaignCommand({ command: "printf unconfined" }, {
    backend: "bwrap", command: "/bin/sh", args: [], network: "deny",
  });
  assert.equal(result.outcome, "refused");
  assert.equal("output" in result, false);
});
