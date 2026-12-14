import { spawn, spawnSync } from "node:child_process";
import { lstatSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, join, relative } from "node:path";
import { isSea } from "node:sea";
import type { AntigravityCampaignBrokerHost, CampaignCommandInput, LocalCampaignCommandResult } from "@wollipog/protocol";
import { campaignCredentialMount, mountPointsWithin } from "./campaign-operation-evidence.js";
import { resolveTrustedExecutable } from "./codex-sandbox-probe-command.js";
import type { BwrapSpawnIsolation } from "./spawn.js";

const REFUSAL = "A confined command requires a protected native Linux worktree and a usable runner sandbox.";
const PNPM_STORE = "node_modules/.wollipog-pnpm-store";
const PNPM_CACHE = "node_modules/.wollipog-pnpm-cache";

export function campaignBrokerNodeSupported(version: string): boolean {
  const match = /^v?(\d+)\.(\d+)\.\d+$/u.exec(version.trim());
  if (!match) return false;
  const major = Number(match[1]);
  return major > 22 || (major === 22 && Number(match[2]) >= 13);
}

function systemCampaignNode(): string | undefined {
  for (const path of ["/usr/bin/node", "/bin/node"]) {
    const node = resolveTrustedExecutable(path)?.target;
    if (!node) continue;
    try {
      if (!mountSourceRefusal(node, false)) return node;
    } catch {
      // The file disappeared or became unreadable after resolution.
    }
  }
  return undefined;
}

export function campaignBrokerHostReadiness(network: "inherit" | "deny"): AntigravityCampaignBrokerHost {
  if (process.platform !== "linux" || !process.getuid?.()) return "unsupported_host";
  if (network !== "inherit") return "network_denied";
  if (!resolveTrustedExecutable("/usr/bin/bwrap") || !resolveTrustedExecutable("/usr/bin/git")) return "system_tools_missing";
  if (!isSea()) return "ready";
  const node = systemCampaignNode();
  if (!node) return "system_node_unsupported";
  const probe = spawnSync(node, ["--version"], {
    cwd: "/", env: {}, stdio: ["ignore", "pipe", "ignore"], encoding: "utf8", timeout: 3_000, maxBuffer: 1024,
  });
  return probe.status === 0 && campaignBrokerNodeSupported(probe.stdout) ? "ready" : "system_node_unsupported";
}

export function campaignPackageStore(worktree: string): string {
  return join(worktree, PNPM_STORE);
}

/** pnpm's cache directory for the approved setup install. pnpm records there that it verified the
 * lockfile against registry metadata (including `minimumReleaseAge`). The offline install reuses
 * that record because it cannot fetch the metadata needed to repeat the check. */
export function campaignPackageCache(worktree: string): string {
  return join(worktree, PNPM_CACHE);
}

export function antigravityCampaignBrokerGuidance(server: string): string {
  return `Use the ${server} MCP server in your assigned managed worktree. ` +
    "Use run_campaign_command with a command and optional relative directory for local scripts, tests, and Git staging or commits. " +
    "Set Git user.name and user.email explicitly when committing. Commands run offline without provider or forge credentials. " +
    "Use install_campaign_packages with no arguments to install locked pnpm dependencies from the store seeded by approved worktree setup. " +
    "Use run_campaign_forge for fetch, push, open_pull_request, view_pull_request, and check_pull_request on your generated branch. " +
    "Push before opening the pull request. Supply its title and body with non-closing issue references such as Refs #123. " +
    "Use Wollipog's review and typed workflow tools for review, merge, and branch deletion. " +
    "If a broker call refuses or reports an uncertain write, inspect the named state and report a blocker when needed. " +
    "Keep native Antigravity operations within campaign approval rules.";
}

const OFFLINE_INSTALL = ["./node_modules/.bin/pnpm", "install", "--offline", "--frozen-lockfile",
  "--ignore-scripts", "--ignore-pnpmfile"];

class CommandPreparationRefusal extends Error {}

function refusePreparation(predicate: string): never {
  throw new CommandPreparationRefusal(`${REFUSAL} Check: ${predicate}.`);
}

function mountSourceRefusal(path: string, directory: boolean): string | undefined {
  const info = lstatSync(path);
  if (!isAbsolute(path) || realpathSync.native(path) !== path) return "canonical_mount_source";
  if (directory ? !info.isDirectory() || mountPointsWithin(path)?.length !== 0 : !info.isFile() || info.nlink !== 1) {
    return "unaliased_mount_source";
  }
  if (campaignCredentialMount(path)) return "credential_free_mount_source";
  return undefined;
}

function contained(root: string, path: string): boolean {
  const rel = relative(root, path);
  return rel !== ".." && !rel.startsWith("../") && !isAbsolute(rel);
}

// Start a sibling namespace from the runner, without the host root, provider binds,
// or ambient Git configuration. The worktree's registration files stay read-only.
export function prepareCampaignCommand(input: CampaignCommandInput, isolation: BwrapSpawnIsolation) {
  return prepareCampaignNamespace(isolation, "directory" in input ? input.directory : undefined,
    "operation" in input ? { install: true } : { argv: ["/bin/sh", "-c", input.command], reportLaunch: true });
}

/** Internal, inert Git argv for pack transfers. The authenticated process runs in separate
 * runner-owned storage. No credentials or extra mounts are added to this namespace. */
export function prepareCampaignGit(isolation: BwrapSpawnIsolation, args: readonly string[]) {
  return prepareCampaignNamespace(isolation, undefined, { argv: ["/usr/bin/git", ...args], reportLaunch: false });
}

function prepareCampaignNamespace(
  isolation: BwrapSpawnIsolation,
  directory: string | undefined,
  command: { install: true } | { argv: string[]; reportLaunch: boolean },
) {
  const worktree = isolation.protectedWorktree;
  if (process.platform !== "linux" || !process.getuid?.() || !worktree || isolation.wslAgentControl) {
    refusePreparation("protected_native_linux_worktree");
  }
  // The provider resolver preserves the discovered spelling, which can be /bin/bwrap on
  // merged-/usr systems. Prove both paths select the same trusted system binary and launch it
  // by its fixed name, independent of the provider's PATH.
  const executable = "/usr/bin/bwrap";
  const trusted = resolveTrustedExecutable(executable);
  const selected = resolveTrustedExecutable(isolation.command);
  if (!trusted || selected?.target !== trusted.target || isolation.args.length !== 0) {
    refusePreparation("trusted_system_bubblewrap");
  }

  const source = (path: string, directory: boolean) => {
    const refusal = mountSourceRefusal(path, directory);
    if (refusal) refusePreparation(refusal);
    return path;
  };
  const root = source(worktree.path, true);
  const installing = "install" in command;
  const cwd = realpathSync.native(join(root, directory ?? "."));
  const [admin, objects, refs, logs] = worktree.gitWritableRoots;
  if (!contained(root, cwd) || !lstatSync(cwd).isDirectory() || !admin || !objects || !refs || !logs ||
      !isolation.readOnlyBinds?.includes(join(root, ".git"))) refusePreparation("protected_worktree_layout");
  const common = dirname(objects);
  if (objects !== join(common, "objects") || refs !== join(common, "refs") || logs !== join(common, "logs")) {
    refusePreparation("git_admin_layout");
  }

  if ([root, admin, common].some((path) =>
    ["/usr", "/bin", "/lib", "/lib64", "/etc", "/proc", "/dev", "/command-home", "/command-runtime"]
      .some((reserved) => contained(reserved, path) || contained(path, reserved)))) refusePreparation("disjoint_runtime_and_worktree");
  // Local shell execution cannot expose inherited network to package scripts or Git. A separate
  // typed operation may use network only within the runner's policy and its operation's scope.
  const args = ["--die-with-parent", "--new-session", "--unshare-all", "--unshare-user", "--unshare-net", "--disable-userns",
    "--cap-drop", "ALL", "--clearenv"];
  if (installing || command.reportLaunch) args.push("--info-fd", "3");
  // Git's local commands use /usr/lib/git-core. The broker mounts its exact Node executable,
  // so distro Node packages and Git templates under /usr/share are unnecessary.
  const runtime = ["/usr/bin", "/usr/lib", "/usr/lib64", "/bin", "/lib", "/lib64"];
  for (const path of runtime) {
    if (!lstatSync(path, { throwIfNoEntry: false })) continue;
    const actual = realpathSync.native(path);
    const info = lstatSync(actual);
    if (info.uid !== 0) refusePreparation(`root_owned_runtime(${path})`);
    if ((info.mode & 0o022) !== 0) refusePreparation(`non_owner_readonly_runtime(${path})`);
    if (actual === path) args.push("--ro-bind", source(actual, true), path);
    else if (runtime.includes(actual)) args.push("--symlink", actual, path);
    else refusePreparation(`approved_runtime_alias(${path})`);
  }
  // Reuse the exact Node already executing this runner. Never mount its installation or HOME.
  // A provider-writable executable cannot serve as the workspace's trusted entry point.
  args.push("--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp", "--tmpfs", "/command-home");
  // In a packaged runner process.execPath names the runner itself. Bind only a trusted
  // system Node there. A source launch binds its already-selected Node binary.
  const nodePath = isSea() ? systemCampaignNode() : realpathSync.native(process.execPath);
  if (nodePath) {
    const node = source(nodePath, false);
    if ([root, admin, objects, refs, logs, ...(isolation.writableBinds ?? []).map((bind) => bind.source)]
      .some((path) => contained(path, node))) refusePreparation("node_outside_provider_writable_roots");
    args.push("--ro-bind", node, "/command-runtime/node");
  } else if (installing) {
    refusePreparation("trusted_system_node");
  }
  if (installing) {
    if (!lstatSync(join(root, "pnpm-lock.yaml"), { throwIfNoEntry: false })?.isFile()) {
      refusePreparation("worktree_pnpm_lockfile");
    }
    if (!lstatSync(campaignPackageStore(root), { throwIfNoEntry: false })?.isDirectory()) {
      refusePreparation("worktree_package_store");
    }
    if (!lstatSync(campaignPackageCache(root), { throwIfNoEntry: false })?.isDirectory()) {
      refusePreparation("worktree_package_cache");
    }
    if (!lstatSync(join(root, OFFLINE_INSTALL[0]!), { throwIfNoEntry: false })) {
      refusePreparation("worktree_pnpm");
    }
  }
  args.push("--bind", root, root);
  for (const path of [admin, objects, refs, logs]) args.push("--bind", source(path, true), path);
  for (const path of isolation.readOnlyBinds) {
    if (path === join(root, ".git") || contained(admin, path)) args.push("--ro-bind", source(path, false), path);
  }
  const packedRefs = join(common, "packed-refs");
  if (lstatSync(packedRefs, { throwIfNoEntry: false })) args.push("--ro-bind", source(packedRefs, false), packedRefs);
  // The approved setup install left its lockfile verification record here. Mount it read-only in
  // every namespace, after the writable worktree, so pnpm and confined work in node_modules keep it
  // intact. This is not an authentication boundary: like the store beside it, the record lives in
  // the writable worktree, and a command or the provider could move its parent and plant another.
  // That grants nothing new. The install is offline and links only packages already in that store,
  // and whatever can replace the record can already write node_modules directly. Release age is
  // enforced by the approved networked setup install, the only install that fetches packages.
  const cache = campaignPackageCache(root);
  if (lstatSync(cache, { throwIfNoEntry: false })) args.push("--ro-bind", source(cache, true), cache);
  args.push("--setenv", "HOME", "/command-home", "--setenv", "TMPDIR", "/tmp",
    "--setenv", "PATH", `/command-runtime:/usr/bin:/bin:${join(root, "node_modules/.bin")}`,
    "--setenv", "LANG", "C.UTF-8",
    "--setenv", "PNPM_CONFIG_STORE_DIR", campaignPackageStore(root),
    "--setenv", "PNPM_CONFIG_MANAGE_PACKAGE_MANAGER_VERSIONS", "false",
    "--setenv", "PNPM_CONFIG_OFFLINE", "true",
    "--setenv", "GIT_CONFIG_NOSYSTEM", "1", "--setenv", "GIT_TERMINAL_PROMPT", "0",
    "--setenv", "GIT_ALLOW_PROTOCOL", "", "--setenv", "GIT_CONFIG_COUNT", "3",
    "--setenv", "GIT_CONFIG_KEY_0", "core.hooksPath", "--setenv", "GIT_CONFIG_VALUE_0", "/dev/null",
    "--setenv", "GIT_CONFIG_KEY_1", "filter.lfs.required", "--setenv", "GIT_CONFIG_VALUE_1", "true",
    "--setenv", "GIT_CONFIG_KEY_2", "filter.lfs.clean", "--setenv", "GIT_CONFIG_VALUE_2", "false",
    "--remount-ro", "/", "--chdir", cwd, "--",
    ...(installing ? [...OFFLINE_INSTALL, "--store-dir", campaignPackageStore(root), "--cache-dir", cache] : command.argv));
  return { executable, args };
}

export async function runCampaignCommand(input: CampaignCommandInput, isolation: BwrapSpawnIsolation, signal?: AbortSignal): Promise<LocalCampaignCommandResult> {
  try {
    if (signal?.aborted) return { outcome: "refused", reason: REFUSAL };
    const plan = prepareCampaignCommand(input, isolation);
    return await new Promise((resolve) => {
      const child = spawn(plan.executable, plan.args, { env: {}, stdio: ["ignore", "pipe", "pipe", "pipe"] });
      let started = false;
      child.stdio[3]!.on("data", () => { started = true; });
      const buffers: Buffer[] = [];
      let size = 0;
      let truncated = false;
      const capture = (data: Buffer) => {
        const remaining = 64 * 1024 - size;
        if (data.length > remaining) truncated = true;
        if (remaining <= 0) return;
        const retained = data.subarray(0, remaining);
        buffers.push(retained);
        size += retained.length;
      };
      child.stdio[1]!.on("data", capture);
      child.stdio[2]!.on("data", capture);
      const terminate = () => { child.kill("SIGKILL"); };
      const timer = setTimeout(terminate, 120_000);
      signal?.addEventListener("abort", terminate, { once: true });
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", terminate);
      };
      child.once("error", () => {
        cleanup();
        resolve({ outcome: "refused", reason: REFUSAL });
      });
      child.once("close", (exitCode, signal) => {
        cleanup();
        if (!started) return resolve({ outcome: "refused", reason: REFUSAL });
        resolve({ outcome: "finished", exitCode, signal, output: Buffer.concat(buffers).toString("utf8"), truncated });
      });
    });
  } catch (error) {
    return { outcome: "refused", reason: error instanceof CommandPreparationRefusal
      ? error.message : `${REFUSAL} Check: mount_metadata_available.` };
  }
}
