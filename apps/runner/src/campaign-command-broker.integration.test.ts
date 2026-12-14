import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync, existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync,
} from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { spawnSync } from "@wollipog/test-support/bounded-child-process";
import {
  campaignBrokerNodeSupported, campaignPackageCache, campaignPackageStore, prepareCampaignCommand, runCampaignCommand,
} from "./campaign-command-broker.js";
import { executeCampaignForgeGit, runCampaignForge } from "./campaign-forge-broker.js";
import type { GhRunner } from "./campaign-forge-status.js";
import { setCampaignCredentialRoots } from "./campaign-operation-evidence.js";
import { resolveExecutionIsolation } from "./execution-isolation.js";
import { managedWorktreeGitWritableRoots, managedWorktreeReadOnlyPaths } from "./managed-worktree-sandbox.js";

const execFileAsync = promisify(execFile);
const bwrap = "/usr/bin/bwrap";
const namespaceUsable = process.platform === "linux" && spawnSync(bwrap, [
  "--ro-bind", "/", "/", "--unshare-pid", "--", "/bin/true",
], { stdio: "ignore", timeout: 5_000 }).status === 0;

test("the campaign broker checks the pnpm Node version floor", () => {
  assert.equal(campaignBrokerNodeSupported("v22.12.3"), false);
  assert.equal(campaignBrokerNodeSupported("v22.13.0\n"), true);
  assert.equal(campaignBrokerNodeSupported("v24.18.1"), true);
  assert.equal(campaignBrokerNodeSupported("node: command not found"), false);
});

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
  git("-c", "user.email=fixture@example.invalid", "-c", "user.name=Fixture", "commit", "--allow-empty", "-m", "older history");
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
  const nodeVersion = await runCampaignCommand({ command: "exec /command-runtime/node --version" }, isolation);
  assert.ok(nodeVersion.outcome === "finished" && nodeVersion.exitCode === 0 && campaignBrokerNodeSupported(nodeVersion.output),
    JSON.stringify(nodeVersion));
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

  await t.test("forge operations transfer Git objects and pin every write to the selected branch", async () => {
    const repository = "fixture/antigravity";
    const baseCommit = git("rev-parse", "main").trim();
    const earlierCommit = git("rev-parse", "main^").trim();
    const worker = git("rev-parse", "worker").trim();
    const remote = join(root, "fixture-remote");
    const remoteUrl = "https://github.com/fixture/antigravity.git";
    git("init", "--bare", remote);
    git("push", remote, "main:main");
    git("remote", "add", "origin", "git@github.com:fixture/antigravity.git");
    // A shared checkout may have URL rewrites. The authenticated process works in its own
    // empty repository and only receives the pinned endpoint, never this configuration.
    git("config", "url.https://example.invalid/escape.insteadOf", remoteUrl);

    let current = true;
    let pauseAfterAncestry = false;
    const target = { repository, branch: "worker", baseCommit, isolation, current: () => current };
    const cancel = new AbortController();
    const response = (data: unknown) => ({ code: null, timedOut: false, stdout: JSON.stringify(data), stderr: "" });
    const pr = { number: 1, state: "open", html_url: "https://github.com/fixture/antigravity/pull/1",
      base: { ref: "main", repo: { full_name: repository } },
      head: { ref: "worker", repo: { full_name: repository }, sha: worker } };
    let savedPr: object | undefined;
    let posts = 0;
    const gh: GhRunner = async (args, _signal, body) => {
      if (args[0] === "auth") {
        assert.deepEqual(args, ["auth", "token", "--hostname", "github.com"]);
        return { code: null, timedOut: false, stdout: "synthetic-fixture-token", stderr: "" };
      }
      if (args[1] === "graphql") {
        assert.match(args.at(-1)!, /repository\(owner:"fixture",name:"antigravity"\).*\s+defaultBranchRef/u);
        return response({ data: { r0: { defaultBranchRef: { name: "main" }, pullRequest: {
          state: "OPEN", isDraft: false, headRefOid: worker, baseRefName: "main", reviewDecision: null,
          mergeStateStatus: "UNKNOWN", headRefName: "worker", isCrossRepository: false, headRef: { target: { oid: worker } },
          mergeCommit: null, commits: { nodes: [] },
        } } } });
      }
      assert.deepEqual(args.slice(0, 4), ["api", "--hostname", "github.com", "--method"]);
      const endpoint = args[5];
      if (endpoint === "repos/fixture/antigravity") return response({ full_name: repository, default_branch: "main" });
      if (endpoint === "repos/fixture/antigravity/pulls?state=open&per_page=2&head=fixture%3Aworker") {
        return response(savedPr ? [savedPr] : []);
      }
      if (endpoint === "repos/fixture/antigravity/git/ref/heads/worker") {
        return response({ ref: "refs/heads/worker", object: { sha: worker } });
      }
      assert.equal(endpoint, "repos/fixture/antigravity/pulls");
      assert.equal(args[4], "POST");
      assert.deepEqual(JSON.parse(body!), { title: "Change", body: "Refs #123", head: "worker", base: "main" });
      posts++;
      savedPr = pr;
      return response(pr);
    };
    let pushes = 0;
    let olderHistoryFetches = 0;
    let expectedPush = worker;
    const gitProcess: typeof executeCampaignForgeGit = async (file, args, env, signal, stdin) => {
      const unshallow = args.includes("--unshallow");
      const shallowScratch = env.GIT_CONFIG_KEY_0 && args.includes("fetch") && !unshallow ? args[1] : undefined;
      if (file === bwrap) {
        assert.deepEqual(env, {});
        assert.ok(args.includes("--unshare-net"));
        assert.ok(!args.includes("synthetic-fixture-token"));
      }
      if (env.GIT_CONFIG_KEY_0) {
        assert.deepEqual(args.slice(0, 1), ["--git-dir"]);
        assert.match(args[1]!, /^\/tmp\/wollipog-campaign-forge-/u);
        assert.ok(args.includes("http.followRedirects=false"));
        assert.equal(env.GIT_CONFIG_KEY_0, "http." + remoteUrl + ".extraHeader");
        assert.ok(args.includes(remoteUrl));
        if (unshallow) {
          olderHistoryFetches++;
          assert.equal(args.at(-1), baseCommit + ":refs/wollipog/base");
        }
        if (args.includes("push")) {
          assert.ok(args.includes("--no-force"));
          assert.ok(args.includes("--no-follow-tags"));
          assert.equal(args.at(-1), expectedPush + ":refs/heads/worker");
          pushes++;
        }
        // Only the fixture replaces the network transport. It uses a real isolated bare repo.
        args = ["-c", "protocol.file.allow=always", ...args.map((arg) => arg === remoteUrl ? remote : arg)];
        env = { PATH: "/usr/bin:/bin", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
      }
      const result = await executeCampaignForgeGit(file, args, env, signal, stdin);
      if (shallowScratch) {
        const history = spawnSync(file, ["--git-dir", shallowScratch, "cat-file", "-e", earlierCommit], { cwd: "/", env, timeout: 10_000 });
        assert.notEqual(history.status, 0, "The scratch repository should never fetch history before the recorded base.");
      }
      if (pauseAfterAncestry && args.includes("--is-ancestor")) current = false;
      return result;
    };
    const run = (input: Parameters<typeof runCampaignForge>[0]) => runCampaignForge(input, target, gh, cancel.signal, gitProcess);
    const failIfCalled = async () => { assert.fail("the refusal must occur before reaching GitHub"); };
    assert.match((await runCampaignForge({ operation: "push" }, { ...target, isolation: { ...isolation, network: "deny" } },
      failIfCalled, cancel.signal, gitProcess) as { reason: string }).reason, /network policy/u);
    assert.match((await runCampaignForge({ operation: "push" }, { ...target, repository: "outside/repo" },
      failIfCalled, cancel.signal, gitProcess) as { reason: string }).reason, /origin does not match/u);
    assert.match((await runCampaignForge({ operation: "push" }, { ...target, branch: "main" },
      failIfCalled, cancel.signal, gitProcess) as { reason: string }).reason, /registered branch/u);

    pauseAfterAncestry = true;
    const paused = await run({ operation: "push" });
    assert.equal(paused.outcome, "refused");
    assert.match((paused as { reason: string }).reason, /active turn/u);
    assert.equal(pushes, 0);
    pauseAfterAncestry = false;
    current = true;
    assert.deepEqual(await run({ operation: "push" }), { outcome: "forge_completed", operation: "push", branch: "worker", headSha: worker });
    assert.equal(git("--git-dir=" + remote, "rev-parse", "refs/heads/worker").trim(), worker);
    git("-c", "user.email=fixture@example.invalid", "-c", "user.name=Fixture", "commit", "--allow-empty", "-m", "advance main");
    const advanced = git("rev-parse", "main").trim();
    git("push", remote, "main:main");
    assert.deepEqual(await run({ operation: "fetch" }), { outcome: "forge_completed", operation: "fetch", branch: "worker",
      branchHeadSha: worker, defaultBranch: "main", defaultHeadSha: advanced });
    assert.equal(git("rev-parse", "refs/remotes/origin/main").trim(), advanced);

    const open = { operation: "open_pull_request", title: "Change", body: "Refs #123" } as const;
    assert.equal((await run({ ...open, body: "Closes #123" })).outcome, "refused");
    assert.equal((await run(open)).outcome, "forge_completed");
    assert.equal((await run(open)).outcome, "forge_completed");
    assert.equal((await run({ operation: "view_pull_request" })).outcome, "forge_completed");
    assert.equal((await run({ operation: "check_pull_request" })).outcome, "forge_completed");
    assert.equal(posts, 1);
    savedPr = { ...pr, head: { ...pr.head, repo: { full_name: "outside/repo" } } };
    assert.equal((await run({ operation: "view_pull_request" })).outcome, "refused");

    git("--git-dir=" + remote, "update-ref", "refs/heads/worker", advanced);
    assert.match((await run({ operation: "push" }) as { reason: string }).reason, /only pushes fast-forwards/u);
    assert.equal(pushes, 1);
    assert.equal(git("--git-dir=" + remote, "rev-parse", "refs/heads/worker").trim(), advanced);
    assert.equal(olderHistoryFetches, 0);

    git("--git-dir=" + remote, "update-ref", "refs/heads/worker", worker);
    git("switch", "-c", "side", earlierCommit);
    git("-c", "user.email=fixture@example.invalid", "-c", "user.name=Fixture", "commit", "--allow-empty", "-m", "side commit");
    git("switch", "main");
    git("-C", worktreePath, "-c", "user.email=fixture@example.invalid", "-c", "user.name=Fixture",
      "merge", "--no-ff", "-m", "merge earlier side branch", "side");
    expectedPush = git("rev-parse", "worker").trim();
    assert.deepEqual(await run({ operation: "push" }), { outcome: "forge_completed", operation: "push",
      branch: "worker", headSha: expectedPush });
    assert.equal(olderHistoryFetches, 1);
    assert.equal(pushes, 2);
    assert.equal(git("--git-dir=" + remote, "rev-parse", "refs/heads/worker").trim(), expectedPush);
  });

  await t.test("offline package install reuses the approved setup's store and lockfile verification", async (packages) => {
    const install = { operation: "install_packages" as const };
    const missing = await runCampaignCommand(install, isolation);
    assert.equal(missing.outcome, "refused");
    assert.match(missing.reason, /worktree_pnpm_lockfile/u);

    const fixturePackage = join(root, "package");
    mkdirSync(fixturePackage);
    writeFileSync(join(fixturePackage, "package.json"), JSON.stringify({ name: "broker-fixture", version: "1.0.0" }));
    const pack = spawnSync("tar", ["-czf", join(worktreePath, "fixture.tgz"), "-C", root, "package"], { encoding: "utf8", timeout: 10_000 });
    assert.equal(pack.status, 0, pack.stderr);

    // pnpm's release-age policy checks every registry entry in the lockfile against registry
    // metadata, including optional packages for other platforms that this host never installs.
    // A local registry serves one such darwin-only package, published long ago.
    const darwinPackage = join(root, "darwin", "package");
    mkdirSync(darwinPackage, { recursive: true });
    const darwinManifest = { name: "broker-darwin-fixture", version: "1.0.0", os: ["darwin"], cpu: ["arm64"] };
    writeFileSync(join(darwinPackage, "package.json"), JSON.stringify(darwinManifest));
    const darwinTarball = join(root, "darwin.tgz");
    const packDarwin = spawnSync("tar", ["-czf", darwinTarball, "-C", join(root, "darwin"), "package"], { encoding: "utf8", timeout: 10_000 });
    assert.equal(packDarwin.status, 0, packDarwin.stderr);
    const tarball = readFileSync(darwinTarball);
    const published = "2020-01-01T00:00:00.000Z";
    const registry = createHttpServer((request, response) => {
      const origin = `http://${request.headers.host}`;
      if (request.url === "/broker-darwin-fixture") {
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify({ name: darwinManifest.name, "dist-tags": { latest: "1.0.0" }, modified: published,
          time: { created: published, modified: published, "1.0.0": published },
          versions: { "1.0.0": { ...darwinManifest, dist: {
            tarball: `${origin}/broker-darwin-fixture/-/broker-darwin-fixture-1.0.0.tgz`,
            integrity: `sha512-${createHash("sha512").update(tarball).digest("base64")}`,
          } } } }));
      } else if (request.url === "/broker-darwin-fixture/-/broker-darwin-fixture-1.0.0.tgz") {
        response.end(tarball);
      } else {
        response.statusCode = 404;
        response.end();
      }
    });
    await new Promise<void>((resolve) => registry.listen(0, "127.0.0.1", resolve));
    const stopRegistry = () => {
      registry.closeAllConnections();
      registry.close();
    };
    packages.after(stopRegistry);
    const registryAddress = registry.address();
    assert.ok(registryAddress && typeof registryAddress !== "string");

    const packageJson = join(worktreePath, "package.json");
    const manifest = { name: "broker-project", private: true,
      dependencies: { "broker-fixture": "file:fixture.tgz" },
      optionalDependencies: { "broker-darwin-fixture": "1.0.0" },
      scripts: { postinstall: "touch package-script-ran" } };
    writeFileSync(packageJson, JSON.stringify(manifest));
    // The fixture lives under the CI checkout, which is a different pnpm workspace.
    writeFileSync(join(worktreePath, "pnpm-workspace.yaml"), "packages: []\nminimumReleaseAge: 1440\n");
    writeFileSync(join(worktreePath, ".npmrc"), `registry=http://127.0.0.1:${registryAddress.port}/\n`);

    // The CI worktree already has the real pnpm package through the workflow's frozen
    // dependency setup. Asynchronous calls keep the in-process registry responsive.
    const pnpm = dirname(createRequire(import.meta.url).resolve("pnpm/package.json"));
    const store = campaignPackageStore(worktreePath);
    const cache = campaignPackageCache(worktreePath);
    const runPnpm = (args: string[], env: Record<string, string>) =>
      execFileAsync(process.execPath, [join(pnpm, "bin/pnpm.mjs"), ...args], {
        cwd: worktreePath, env: { CI: "true", ...env }, encoding: "utf8", timeout: 60_000,
      });
    // Resolve the synthetic lockfile with a scratch cache, outside the approved setup.
    await runPnpm(["install", "--no-frozen-lockfile", "--ignore-scripts"],
      { PNPM_CONFIG_STORE_DIR: store, PNPM_CONFIG_CACHE_DIR: join(root, "resolution-cache") });
    assert.ok(existsSync(store));
    const lockfile = join(worktreePath, "pnpm-lock.yaml");
    const locked = readFileSync(lockfile, "utf8");
    assert.match(locked, /broker-darwin-fixture@1\.0\.0/u);
    // The approved pnpm 12 install links its native host executable into the package.
    // Use that copied executable: the Corepack launcher would instead need the separate
    // @pnpm/exe optional package, which is outside this synthetic worktree's namespace.
    // pnpm prunes this shim whenever it links the synthetic manifest, which does not declare
    // pnpm; real worktrees keep their declared pnpm dependency and its managed bin link.
    const linkPnpm = () => {
      if (!existsSync(join(worktreePath, "node_modules/fixture-pnpm"))) {
        cpSync(pnpm, join(worktreePath, "node_modules/fixture-pnpm"), { recursive: true });
      }
      mkdirSync(join(worktreePath, "node_modules/.bin"), { recursive: true });
      rmSync(join(worktreePath, "node_modules/.bin/pnpm"), { force: true });
      symlinkSync("../fixture-pnpm/pnpm", join(worktreePath, "node_modules/.bin/pnpm"));
    };
    linkPnpm();

    const uncached = await runCampaignCommand(install, isolation);
    assert.equal(uncached.outcome, "refused");
    assert.match(uncached.reason, /worktree_package_cache/u);
    // Without the approved setup's verification record, offline pnpm would have to repeat the
    // release-age check and cannot fetch the metadata: the failure seen in the live check.
    mkdirSync(cache);
    const unverified = await runCampaignCommand(install, isolation);
    assert.equal(unverified.outcome, "finished", JSON.stringify(unverified));
    assert.notEqual(unverified.exitCode, 0);
    assert.match(unverified.output, /ERR_PNPM_NO_OFFLINE_META/u);
    rmSync(cache, { recursive: true });

    // Model the approved setup step: the exact frozen install with its scoped store and cache.
    // Setup runs trusted project scripts; remove that marker so the broker's suppression is observable.
    await runPnpm(["install", "--frozen-lockfile"], { PNPM_CONFIG_STORE_DIR: store, PNPM_CONFIG_CACHE_DIR: cache });
    rmSync(join(worktreePath, "package-script-ran"), { force: true });
    linkPnpm();
    const cacheEntries = () => readdirSync(cache, { recursive: true, encoding: "utf8" }).sort()
      .map((entry) => [entry, statSync(join(cache, entry)).isFile() ? readFileSync(join(cache, entry), "utf8") : ""]);
    const verified = cacheEntries();
    assert.ok(verified.length > 0);
    stopRegistry();

    const tamper = await runCampaignCommand({ command: [
      "! touch node_modules/.wollipog-pnpm-cache/forged",
      "! rm -rf node_modules/.wollipog-pnpm-cache/*",
    ].join(" && ") }, isolation);
    assert.equal(tamper.outcome, "finished", JSON.stringify(tamper));
    assert.equal(tamper.exitCode, 0, tamper.output);

    rmSync(join(worktreePath, "node_modules/broker-fixture"));
    const restored = await runCampaignCommand(install, isolation);
    assert.equal(restored.outcome, "finished", JSON.stringify(restored));
    assert.equal(restored.exitCode, 0, restored.output);
    assert.ok(existsSync(join(worktreePath, "node_modules/broker-fixture/package.json")));
    assert.equal(existsSync(join(worktreePath, "node_modules/broker-darwin-fixture")), false);
    assert.equal(existsSync(join(worktreePath, "package-script-ran")), false);
    assert.equal(readFileSync(lockfile, "utf8"), locked);
    assert.deepEqual(cacheEntries(), verified);

    // The record covers the versions the approved setup verified. A consistent manifest and
    // lockfile that select a different registry version need a fresh release-age check, which
    // cannot run offline.
    const bumpedLock = locked.replaceAll("broker-darwin-fixture@1.0.0", "broker-darwin-fixture@1.0.1")
      .replace(/(broker-darwin-fixture:\n\s+specifier: )1\.0\.0(\n\s+version: )1\.0\.0/u, "$11.0.1$21.0.1");
    assert.notEqual(bumpedLock, locked);
    assert.doesNotMatch(bumpedLock, /broker-darwin-fixture@1\.0\.0|specifier: 1\.0\.0/u);
    writeFileSync(lockfile, bumpedLock);
    writeFileSync(packageJson, JSON.stringify({ ...manifest, optionalDependencies: { "broker-darwin-fixture": "1.0.1" } }));
    linkPnpm();
    const reverify = await runCampaignCommand(install, isolation);
    assert.equal(reverify.outcome, "finished", JSON.stringify(reverify));
    assert.notEqual(reverify.exitCode, 0);
    assert.match(reverify.output, /ERR_PNPM_NO_OFFLINE_META/u);
    assert.equal(readFileSync(lockfile, "utf8"), bumpedLock);
    assert.deepEqual(cacheEntries(), verified);
    writeFileSync(lockfile, locked);

    writeFileSync(packageJson, JSON.stringify({ ...manifest, dependencies: { "broker-fixture": "9.0.0" } }));
    linkPnpm();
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
