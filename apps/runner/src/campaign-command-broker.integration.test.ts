import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { spawnSync } from "@wollipog/test-support/bounded-child-process";
import { prepareCampaignCommand, runCampaignCommand } from "./campaign-command-broker.js";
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
});

test("an unproved command namespace never falls back to the runner shell", async () => {
  const result = await runCampaignCommand({ command: "printf unconfined" }, {
    backend: "bwrap", command: "/bin/sh", args: [], network: "deny",
  });
  assert.equal(result.outcome, "refused");
  assert.equal("output" in result, false);
});
