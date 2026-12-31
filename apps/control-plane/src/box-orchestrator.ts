/**
 * Box orchestrator: bootstraps and supervises a runner on a remote machine over SSH.
 *
 * For each box the control plane:
 *   1. detects the remote platform (`ssh … uname -s -m`),
 *   2. ensures the matching runner binary is deployed (`scp` if missing),
 *   3. launches it config-less through a reverse tunnel:
 *        ssh -R <port>:127.0.0.1:<cpPort> <target> '<runner> --runner-id … --control-plane-url ws://127.0.0.1:<port>/runner …'
 * The runner dials the tunnel and registers via the normal `/runner` path, so a box is just a
 * runner with a persisted SSH config. The orchestrator only owns the SSH process + box status.
 *
 * On eligible Linux machines the SSH child owns only the tunnel to a user service. Other
 * machines retain supervised launch until explicitly moved. See docs/ssh-runner-lifecycle.md.
 */

import { spawn, execFile, type ChildProcess } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  createWriteStream,
  createReadStream,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createHash, randomInt, randomUUID } from "node:crypto";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pipeline } from "node:stream/promises";
import { get as httpsGet } from "node:https";
import { decideScopedBoxLifecycleForRunners } from "./box-lifecycle.js";
import { runnerSupportsProtocol, type BoxStatus, type BoxView, type RunnerCredentialSecret } from "@wollipog/protocol";
import type { BoxConfig, ControlPlaneDb } from "./db.js";
import { readCompatibleEnv, type Environment } from "./env-compat.js";
import type { Hub } from "./hub.js";
import { localSshSupportsStdinNull, SSH_BASE_OPTS, SSH_TEARDOWN_TIMEOUT_MS, sshLaunchDiagnostic, supervisedSshCommand } from "./ssh-runner-launch.js";
import { backgroundTunnel, checkInstalledService, checkServiceBinary, checkServiceSupport, CredentialRejected, serviceCommand, serviceState, ServiceTransportError, ServiceUnavailable } from "./background-ssh.js";
import { privateTunnelFailure } from "./ssh-runner-launch.js";
import { runnerHarnessReadiness } from "./host-admin-route.js";

/** Home-relative path the runner binary is deployed to on the box (cwd is $HOME over SSH). */
const REMOTE_RUNNER_PATH = ".agent-manager/agent-manager-runner";

const INITIAL_BACKOFF_MS = 2_000;
const MAX_BACKOFF_MS = 60_000;
const LEGACY_RUNNER_ASSET_WARNING =
  "Wollipog used a legacy runner asset because the canonical asset was absent; update the release producer before compatibility is removed.";
const LEGACY_STAGED_RUNNER_ASSET_WARNING_MARKER = ".legacy-staged-runner-asset-warning";
const LEGACY_RELEASE_RUNNER_ASSET_WARNING_MARKER = ".legacy-release-runner-asset-warning";

/* ----------------------------- pure helpers (unit-tested) ----------------------------- */

/** POSIX single-quote a value for safe embedding in the remote shell command. */
export function posixQuote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/** Map `uname -s -m` output to the runner-binary target triple, or null if unsupported. */
export function tripleFromUname(unameSM: string): string | null {
  const [sys, machRaw] = unameSM.trim().split(/\s+/);
  const mach = machRaw ?? "";
  const arch = /^(aarch64|arm64)/.test(mach) ? "aarch64" : /^(x86_64|amd64)/.test(mach) ? "x86_64" : null;
  if (!arch) return null;
  if (sys === "Linux") return `${arch}-unknown-linux-gnu`;
  if (sys === "Darwin") return `${arch}-apple-darwin`;
  return null;
}

/** The remote command that launches the runner config-less (run by the remote shell). The token
 * is passed as a FILE path (not the secret) so it never appears in any process's argv. */
export function buildRemoteCommand(o: {
  runnerPath: string;
  runnerId: string;
  controlPlaneUrl: string;
  tokenFile: string;
  dataDir?: string | null;
  adoptLegacyDataDir?: boolean;
  workspaces: { id: string; path: string }[];
}): string {
  const parts = [
    posixQuote(o.runnerPath),
    "--runner-id", posixQuote(o.runnerId),
    "--control-plane-url", posixQuote(o.controlPlaneUrl),
    "--token-file", posixQuote(o.tokenFile),
  ];
  if (o.dataDir) parts.push("--data-dir", posixQuote(o.dataDir));
  if (o.adoptLegacyDataDir) parts.push("--adopt-legacy-data-dir");
  for (const w of o.workspaces) parts.push("--workspace", posixQuote(`${w.id}:${w.path}`));
  return parts.join(" ");
}

/** New managed boxes never share the historical home-level runner root. */
export function managedBoxRunnerDataDir(boxId: string): string {
  if (!/^box-[a-f0-9]{8}$/u.test(boxId)) throw new Error("invalid box id");
  return `.agent-manager/runner-data/${boxId}`;
}

/** Adoption authority is attempt-scoped: stale persisted/runtime epochs never gain the flag. */
export function managedAdoptionEpochIsCurrent(
  currentRuntimeEpoch: number,
  attemptRuntimeEpoch: number,
  pendingAdoptionEpoch: string | null,
  attemptAdoptionEpoch: string | null,
): boolean {
  return currentRuntimeEpoch === attemptRuntimeEpoch &&
    attemptAdoptionEpoch !== null &&
    pendingAdoptionEpoch === attemptAdoptionEpoch;
}

/** ssh argv (spawn with shell:false) opening a reverse tunnel and running the remote command.
 * `--` terminates option parsing so an SSH target can never be read as an option. */
export function buildSshArgs(o: {
  sshTarget: string;
  sshPort: number;
  remotePort: number;
  cpPort: number;
  remoteCommand: string;
  stdinNullSupported?: boolean;
}): string[] {
  return [
    "-p", String(o.sshPort),
    ...SSH_BASE_OPTS,
    "-T",
    // Only emit the newer override when this local client proved it accepts the option.
    ...(o.stdinNullSupported ? ["-o", "StdinNull=no"] : []),
    "-o", "ControlMaster=no",
    "-o", "ControlPath=none",
    "-o", "ServerAliveInterval=15",
    "-o", "ServerAliveCountMax=3",
    "-o", "ExitOnForwardFailure=yes",
    "-R", `${o.remotePort}:127.0.0.1:${o.cpPort}`,
    "--",
    o.sshTarget,
    o.remoteCommand,
  ];
}

/** Remote loopback range for reverse-tunnel listeners. Several control planes may share one SSH
 * account, and none of them can see which ports the others hold, so selection is random within the
 * range and an occupied port is detected from ssh's forward failure rather than predicted. */
export const REMOTE_TUNNEL_PORT_MIN = 47100;
export const REMOTE_TUNNEL_PORT_MAX = 47999;
/** Consecutive occupied ports tried quickly before the box is reported failed. Reconnects after
 * that keep picking fresh ports at the normal backoff. */
export const MAX_TUNNEL_PORT_ATTEMPTS = 8;
const TUNNEL_PORT_RETRY_DELAY_MS = 250;
/** Bound on waiting for stderr after ssh exits: a ControlPersist master can inherit and hold it. */
const STDERR_DRAIN_TIMEOUT_MS = 1_000;

/** Resolves once `child`'s stderr has ended or closed, or after `timeoutMs`, whichever is first. */
export function stderrDrained(child: ChildProcess, timeoutMs: number): Promise<void> {
  const stderr = child.stderr;
  if (!stderr || stderr.readableEnded || stderr.destroyed) return Promise.resolve();
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      stderr.off("end", finish);
      stderr.off("close", finish);
      resolve();
    };
    const timer = setTimeout(finish, timeoutMs);
    stderr.once("end", finish);
    stderr.once("close", finish);
  });
}

/** Pick a remote tunnel port not in `exclude`, or null when the range is exhausted. */
export function pickRemoteTunnelPort(
  exclude: ReadonlySet<number>,
  randomIndex: (span: number) => number,
): number | null {
  const span = REMOTE_TUNNEL_PORT_MAX - REMOTE_TUNNEL_PORT_MIN + 1;
  const start = randomIndex(span);
  for (let offset = 0; offset < span; offset++) {
    const port = REMOTE_TUNNEL_PORT_MIN + ((start + offset) % span);
    if (!exclude.has(port)) return port;
  }
  return null;
}

/** The listen port named by ssh's ExitOnForwardFailure error, or null for any other failure. */
export function remoteForwardFailurePort(stderr: string): number | null {
  const match = /remote port forwarding failed for listen port (\d+)/u.exec(stderr);
  return match ? Number(match[1]) : null;
}

export function tunnelPortExhaustedMessage(o: {
  remotePort: number;
  sshPort: number;
  attempts: number;
}): string {
  return `Tunnel establishment failed after the runner was installed: remote tunnel port ${o.remotePort} ` +
    `was already in use on the machine (${o.attempts} ports tried). The SSH connection on port ${o.sshPort} ` +
    "succeeded; another control plane or process is holding the tunnel ports. Wollipog keeps retrying with other ports.";
}

export function bootstrapFailureMessage(stage: "connect" | "install" | "credential", message: string): string {
  if (stage === "install") return `Runner installation failed: ${message}`;
  if (stage === "credential") return `Runner credential deployment failed: ${message}`;
  // An unsupported platform is reported after a successful SSH round trip.
  return message.startsWith("unsupported remote platform") ? message : `SSH connection failed: ${message}`;
}

/** Is the binary identified by `localHash` already the one deployed to this box? Compared by
 * CONTENT, not remote `--version`: the runner version string doesn't change across launch-contract
 * changes (e.g. adding --token-file), so a stale remote binary must still be detected + replaced. */
export function binaryIsCurrent(deployedVersion: string | null, localHash: string): boolean {
  return deployedVersion === localHash;
}

const REMOTE_RUNNER_CONTENT_ROOT = ".agent-manager/runners";

function checkedRunnerDigest(sha256: string): string {
  if (!/^[0-9a-f]{64}$/u.test(sha256)) throw new Error("invalid runner SHA-256 digest");
  return sha256;
}

/** Immutable remote location for one exact runner artifact. Mutable deployment metadata and the
 * legacy shared filename are never accepted as proof for launch-contract-dependent flags. */
export function contentAddressedRunnerPath(sha256: string): string {
  const digest = checkedRunnerDigest(sha256);
  return `${REMOTE_RUNNER_CONTENT_ROOT}/${digest}/wollipog-runner`;
}

export function stagedContentAddressedRunnerPath(sha256: string, attemptId: string): string {
  const live = contentAddressedRunnerPath(sha256);
  if (!/^[a-f0-9-]{16,64}$/u.test(attemptId)) throw new Error("invalid runner deployment attempt id");
  return `${live}.new-${attemptId}`;
}

function remoteSha256(path: string): string {
  return (
    `if command -v sha256sum >/dev/null 2>&1; then sha256sum ${path} | awk '{print $1}'; ` +
    `elif command -v shasum >/dev/null 2>&1; then shasum -a 256 ${path} | awk '{print $1}'; ` +
    `else exit 127; fi`
  );
}

export function buildContentAddressedAttestationCommand(sha256: string): string {
  const digest = checkedRunnerDigest(sha256);
  const live = contentAddressedRunnerPath(digest);
  return `test -f ${live} && actual=$(${remoteSha256(live)}) && test "$actual" = '${digest}'`;
}

export function buildContentAddressedStageCommand(sha256: string): string {
  const digest = checkedRunnerDigest(sha256);
  return (
    // Staging runs before credential/profile setup and can create their shared parent.
    // Set the mask before mkdir: later restrictive mkdir calls leave existing modes alone.
    `umask 077; mkdir -p ${REMOTE_RUNNER_CONTENT_ROOT}/${digest} && ` +
    `find ${REMOTE_RUNNER_CONTENT_ROOT}/${digest} -maxdepth 1 -name 'wollipog-runner.new-*' -mmin +60 -delete`
  );
}

export function buildContentAddressedPromoteCommand(sha256: string, attemptId: string): string {
  const digest = checkedRunnerDigest(sha256);
  const staged = stagedContentAddressedRunnerPath(digest, attemptId);
  const live = contentAddressedRunnerPath(digest);
  return (
    `actual=$(${remoteSha256(staged)}) && test "$actual" = '${digest}' && ` +
    `chmod +x ${staged} && mv -f ${staged} ${live}`
  );
}

/** Attempt-specific credential paths prevent a superseded deploy from overwriting the token used
 * by a newer launch. Only generated credential ids are accepted in remote paths. */
export function remoteCredentialPath(credentialId: string): string {
  if (!/^rcred_[a-f0-9]{32}$/u.test(credentialId)) throw new Error("invalid runner credential id");
  return `.agent-manager/credentials/${credentialId}`;
}

/** Token bytes arrive on stdin; umask makes the newly-created file owner-readable only. */
export function buildTokenDeployCommand(credentialId: string): string {
  const live = remoteCredentialPath(credentialId);
  const staged = `${live}.new-$$`;
  return (
    `umask 077; mkdir -p .agent-manager/credentials; ` +
    `find .agent-manager/credentials -maxdepth 1 -type f -mmin +10080 -delete; ` +
    `trap 'rm -f ${staged}' EXIT HUP INT TERM; ` +
    `cat > ${staged} && chmod 600 ${staged} && mv -f ${staged} ${live}`
  );
}

/** Shared reconnect/update race guard. Any epoch change, removal, or shutdown supersedes all async
 * work captured by the older attempt before it may promote bytes or start a runner. */
export function deploymentAttemptIsCurrent(
  currentEpoch: number,
  attemptEpoch: number,
  removed: boolean,
  stopping: boolean,
): boolean {
  return currentEpoch === attemptEpoch && !removed && !stopping;
}

/** Short sha256 of a file's contents (streamed — the runner binary is ~120 MB). */
function fileDigest(path: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const h = createHash("sha256");
    const s = createReadStream(path);
    s.on("data", (c) => h.update(c));
    s.on("end", () => resolve(h.digest("hex")));
    s.on("error", reject);
  });
}

/* ----------------------------- binary resolver ----------------------------- */

export interface ResolvedRunnerBinary {
  path: string;
  /** Full verified digest; deployment persists the first 16 hex chars as its content identity. */
  sha256: string;
  source: "staged" | "release-cache";
}

export type BinaryResolver = (triple: string, o?: { refresh?: boolean; automatic?: boolean }) => Promise<ResolvedRunnerBinary>;

export function binaryDeployIdentity(binary: ResolvedRunnerBinary): string {
  if (!/^[0-9a-f]{64}$/.test(binary.sha256)) throw new Error("resolved runner binary has an invalid SHA-256 digest");
  return binary.sha256.slice(0, 16);
}

/** Current-first release/staging names. The legacy alias remains accepted throughout migration. */
export function runnerAssetNames(triple: string): readonly [string, string] {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(triple)) {
    throw new Error(`invalid runner target triple: ${triple}`);
  }
  const executable = triple.includes("-pc-windows-") ? ".exe" : "";
  return [`wollipog-runner-${triple}${executable}`, `agent-manager-runner-${triple}${executable}`];
}

export interface ReleaseArtifactRequest {
  repo: string;
  releaseTag: string;
  assetName: string;
  /** Used only for GitHub API requests; never persisted or logged. */
  token?: string;
}

export interface ReleaseArtifactDownload {
  /** Publisher-provided GitHub release-asset digest, when metadata exposes one. */
  sha256?: string;
}

export interface ReleaseArtifactSelectionRequest {
  repo: string;
  releaseTag: string;
  assetNames: readonly string[];
  /** Used only for GitHub API requests; never persisted or logged. */
  token?: string;
}

export interface ReleaseArtifactSelection {
  assetName: string;
  sha256?: string;
  download(dest: string): Promise<ReleaseArtifactDownload>;
}

interface RunnerCacheManifest {
  schemaVersion: 1 | 2;
  repo: string;
  releaseTag: string;
  assetName: string;
  sha256: string;
  size: number;
  digestProvenance?: "github-release-asset";
}

const CACHE_MANIFEST_SCHEMA = 2;

function parseCacheManifest(path: string): RunnerCacheManifest | null {
  try {
    const value: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (!value || typeof value !== "object") return null;
    const m = value as Partial<RunnerCacheManifest>;
    if (
      (m.schemaVersion !== 1 && m.schemaVersion !== CACHE_MANIFEST_SCHEMA) ||
      typeof m.repo !== "string" ||
      typeof m.releaseTag !== "string" ||
      typeof m.assetName !== "string" ||
      typeof m.sha256 !== "string" ||
      !/^[0-9a-f]{64}$/.test(m.sha256) ||
      typeof m.size !== "number" ||
      !Number.isSafeInteger(m.size) ||
      m.size < 1
    ) {
      return null;
    }
    if (m.schemaVersion === CACHE_MANIFEST_SCHEMA && m.digestProvenance !== "github-release-asset") return null;
    return m as RunnerCacheManifest;
  } catch {
    return null;
  }
}

async function cacheEntryIsCurrent(
  binaryPath: string,
  manifestPath: string,
  identity: Pick<RunnerCacheManifest, "repo" | "releaseTag" | "assetName">,
  digest: (path: string) => Promise<string>,
): Promise<{ current: boolean; sha256?: string; reason?: string }> {
  if (!existsSync(binaryPath)) return { current: false };
  const manifest = parseCacheManifest(manifestPath);
  if (!manifest) return { current: false, reason: "missing or malformed cache manifest" };
  if (
    manifest.repo !== identity.repo ||
    manifest.releaseTag !== identity.releaseTag ||
    manifest.assetName !== identity.assetName
  ) {
    return { current: false, reason: "cache manifest release identity mismatch" };
  }
  try {
    const stat = lstatSync(binaryPath);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      return { current: false, reason: "cached binary is not a regular file" };
    }
    if (stat.size !== manifest.size) return { current: false, reason: "cached binary size mismatch" };
    // File timestamps are only cache hints, not integrity evidence. Some filesystems preserve the
    // observed timestamp across an immediate same-size overwrite, so trusting a prior digest here
    // can accept tampered bytes. Release artifacts must always be checked against their manifest.
    const sha256 = await digest(binaryPath);
    if (sha256 !== manifest.sha256) {
      return { current: false, reason: "cached binary content hash mismatch" };
    }
  } catch {
    return { current: false, reason: "cached binary could not be read" };
  }
  return { current: true, sha256: manifest.sha256 };
}

/** Keep the current release plus one previous known-good release for rollback. Best-effort only:
 * cache cleanup must never make an otherwise valid resolution fail. Symlinks are never followed. */
function pruneReleaseCache(cacheDir: string, currentRelease: string, warn?: (message: string) => void): void {
  try {
    const previous = readdirSync(cacheDir, { withFileTypes: true })
      .filter(
        (entry) =>
          entry.isDirectory() &&
          entry.name !== currentRelease &&
          /^v[A-Za-z0-9][A-Za-z0-9._-]*$/.test(entry.name),
      )
      .map((entry) => {
        const path = join(cacheDir, entry.name);
        const stat = lstatSync(path);
        return { path, name: entry.name, mtimeMs: stat.isSymbolicLink() ? Number.POSITIVE_INFINITY : stat.mtimeMs };
      })
      .filter((entry) => Number.isFinite(entry.mtimeMs))
      .sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));
    for (const stale of previous.slice(1)) {
      rmSync(stale.path, { recursive: true, force: true });
      warn?.(`pruned stale runner release cache ${stale.name}; kept ${currentRelease} plus one rollback release`);
    }
  } catch (err) {
    warn?.(`runner cache retention cleanup skipped: ${(err as Error).message}`);
  }
}

function ensureReleaseCacheDir(cacheDir: string, releaseDir: string): void {
  mkdirSync(cacheDir, { recursive: true });
  if (!existsSync(releaseDir)) {
    mkdirSync(releaseDir);
    return;
  }
  const stat = lstatSync(releaseDir);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error(`runner release cache must be a real directory, not a symlink: ${releaseDir}`);
  }
}

function cachePathExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    // Only proven absence permits the legacy generation. Permission/I/O failures are ambiguous
    // canonical state and therefore pin resolution to canonical repair rather than downgrade.
    return code !== "ENOENT" && code !== "ENOTDIR";
  }
}

/** A verified canonical download supersedes the same release/triple's legacy cache. Remove only
 * ordinary files inside the already-validated release directory; never follow or recursively
 * remove a substituted entry. Cleanup is best-effort because the canonical result is complete. */
function removeSupersededLegacyCache(
  releaseDir: string,
  legacyName: string,
  warn?: (message: string) => void,
): void {
  for (const path of [join(releaseDir, legacyName), join(releaseDir, `${legacyName}.manifest.json`)]) {
    try {
      if (!cachePathExists(path)) continue;
      const stat = lstatSync(path);
      if (!stat.isFile() || stat.isSymbolicLink()) {
        warn?.("superseded legacy runner cache cleanup skipped because an entry was not a regular file");
        continue;
      }
      rmSync(path, { force: true });
    } catch (error) {
      warn?.(`superseded legacy runner cache cleanup skipped: ${(error as Error).message}`);
    }
  }
}

/** Resolve a local path to the runner binary for a target triple (the `scp` source).
 * Order: $WOLLIPOG_RUNNER_BIN_DIR → dist-bin (explicit operator overrides) → a release-identified,
 * full-hash-validated cache → the exact release embedded in the packaged control plane.
 * `refresh: true` bypasses a valid cache but never bypasses an explicit staged build. */
export function makeBinaryResolver(opts: {
  repo: string;
  releaseTag: string;
  cacheDir: string;
  distBinDir: string;
  log?: (m: string) => void;
  warn?: (m: string) => void;
  env?: Environment;
  token?: string | null;
  /** Injectable for tests — defaults to the authenticated GitHub artifact downloader. */
  download?: (request: ReleaseArtifactRequest, dest: string) => Promise<ReleaseArtifactDownload | void>;
  /** Injectable release-level resolver. Production fetches metadata once, then downloads one selected asset. */
  release?: (request: ReleaseArtifactSelectionRequest) => Promise<ReleaseArtifactSelection>;
  /** Injectable for deterministic hash-count coverage. */
  digest?: (path: string) => Promise<string>;
}): BinaryResolver {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(opts.repo)) {
    throw new Error(`invalid GitHub repository: ${opts.repo}`);
  }
  if (!/^v[A-Za-z0-9][A-Za-z0-9._-]*$/.test(opts.releaseTag)) {
    throw new Error(`invalid runner release tag: ${opts.releaseTag}`);
  }
  const configuredToken =
    opts.token === undefined ? process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN : opts.token;
  const token = configuredToken?.trim() || undefined;
  const download = opts.download;
  const resolveRelease = opts.release ?? (download ? undefined : resolveReleaseArtifact);
  const digest = opts.digest ?? fileDigest;
  const runnerBinDir = readCompatibleEnv(
    opts.env ?? process.env,
    "WOLLIPOG_RUNNER_BIN_DIR",
    "MAM_RUNNER_BIN_DIR",
    opts.warn,
  );
  const validated = new Map<string, { size: number; mtimeMs: number; ctimeMs: number; sha256: string }>();
  const legacyWarningHandled = { staged: false, release: false };
  const warnLegacyAssetOnce = (source: "staged" | "release") => {
    if (!opts.warn || legacyWarningHandled[source]) return;
    legacyWarningHandled[source] = true;
    const releaseDir = join(opts.cacheDir, opts.releaseTag);
    const marker = source === "staged"
      ? LEGACY_STAGED_RUNNER_ASSET_WARNING_MARKER
      : LEGACY_RELEASE_RUNNER_ASSET_WARNING_MARKER;
    try {
      ensureReleaseCacheDir(opts.cacheDir, releaseDir);
      writeFileSync(join(releaseDir, marker), "", { flag: "wx", mode: 0o600 });
    } catch (err) {
      // Another process or an earlier invocation already claimed the durable warning. Other
      // persistence failures still warn once for this resolver instead of hiding the fallback.
      if ((err as NodeJS.ErrnoException).code === "EEXIST") return;
    }
    opts.warn(LEGACY_RUNNER_ASSET_WARNING);
  };
  // One in-flight download per release/triple: concurrent resolutions (two boxes on the same
  // platform, or update-spam on one box) share it instead of interleaving writes to one path.
  const inflight = new Map<string, Promise<ResolvedRunnerBinary>>();
  const prefetched = new Map<string, string>();
  return async (triple, o = {}) => {
    const names = runnerAssetNames(triple);
    const dirs = [runnerBinDir, opts.distBinDir].filter(Boolean) as string[];
    for (const dir of dirs) {
      for (const name of names) {
        const p = join(dir, name);
        if (!existsSync(p)) continue;
        if (o.automatic) throw new Error("Staged runners require manual review");
        opts.warn?.(
          `using explicitly staged ${name} from ${dir}; its release identity cannot be verified ` +
            "before cross-platform deployment and is operator-managed",
        );
        const stat = lstatSync(p);
        if (!stat.isFile() || stat.isSymbolicLink()) throw new Error(`staged runner binary is not a regular file: ${p}`);
        const prior = validated.get(p);
        const sha256 =
          prior?.size === stat.size && prior.mtimeMs === stat.mtimeMs && prior.ctimeMs === stat.ctimeMs
            ? prior.sha256
            : await digest(p);
        validated.set(p, { size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, sha256 });
        if (name === names[1]) warnLegacyAssetOnce("staged");
        return { path: p, sha256, source: "staged" };
      }
    }

    const releaseDir = join(opts.cacheDir, opts.releaseTag);
    ensureReleaseCacheDir(opts.cacheDir, releaseDir);
    const canonicalDest = join(releaseDir, names[0]);
    // Either half of an exact canonical cache entry proves this release/triple had crossed the
    // generation boundary. A damaged or interrupted canonical cache must be repaired canonically,
    // never silently downgraded to an otherwise-valid legacy cache.
    const canonicalCacheStateExists =
      cachePathExists(canonicalDest) || cachePathExists(`${canonicalDest}.manifest.json`);
    const compatibleCacheNames = canonicalCacheStateExists ? names.slice(0, 1) : names;
    if (!o.refresh && !(o.automatic && resolveRelease)) {
      for (const name of compatibleCacheNames) {
        const dest = join(releaseDir, name);
        const identity = { repo: opts.repo, releaseTag: opts.releaseTag, assetName: name };
        const cached = await cacheEntryIsCurrent(dest, `${dest}.manifest.json`, identity, digest);
        if (cached.current) {
          if (o.automatic && parseCacheManifest(dest + ".manifest.json")?.schemaVersion !== CACHE_MANIFEST_SCHEMA) {
            throw new Error("Unverified cache requires manual review");
          }
          pruneReleaseCache(opts.cacheDir, opts.releaseTag, opts.warn);
          if (name === names[1]) warnLegacyAssetOnce("release");
          return { path: dest, sha256: cached.sha256!, source: "release-cache" };
        }
        if (cached.reason) {
          opts.warn?.(`ignoring ${name} cache for ${opts.releaseTag}: ${cached.reason}; downloading again`);
        }
        const unversioned = join(opts.cacheDir, name);
        if (existsSync(unversioned)) {
          opts.warn?.(`ignoring unversioned legacy runner cache ${unversioned}; expected release ${opts.releaseTag}`);
        }
      }
    }

    const key = `${opts.releaseTag}/${triple}`;
    // A manual download may accept a legacy release without a publisher digest.
    // Do not join that operation when preparing an automatic download.
    let job = inflight.get(key);
    if (job && o.automatic) throw new Error("A runner download is already in progress");
    if (!job) {
      job = (async () => {
        ensureReleaseCacheDir(opts.cacheDir, releaseDir);
        const resolutionNames = canonicalCacheStateExists ? names.slice(0, 1) : names;
        const attempts: Array<{
          name: string;
          sha256?: string;
          download: (dest: string) => Promise<ReleaseArtifactDownload | void>;
        }> = resolveRelease
          ? [await resolveRelease({
              repo: opts.repo,
              releaseTag: opts.releaseTag,
              assetNames: resolutionNames,
              token,
            }).then((selection) => {
              if (!resolutionNames.includes(selection.assetName)) {
                throw new Error(`release resolver selected unexpected runner asset ${selection.assetName}`);
              }
              return { name: selection.assetName, sha256: selection.sha256, download: selection.download };
            })]
          : resolutionNames.map((name) => ({
              name,
              download: (dest) => download!({
                repo: opts.repo,
                releaseTag: opts.releaseTag,
                assetName: name,
                token,
              }, dest),
            }));
        for (const attempt of attempts) {
          const name = attempt.name;
          const dest = join(releaseDir, name);
          const manifestPath = `${dest}.manifest.json`;
          const identity = { repo: opts.repo, releaseTag: opts.releaseTag, assetName: name };
          // Even a prepared build needs fresh publisher metadata and a new hash at review.
          // A changed release or changed bytes take the ordinary full download path.
          if (attempt.sha256 && (o.automatic || prefetched.get(dest) === attempt.sha256)) {
            const cached = await cacheEntryIsCurrent(dest, manifestPath, identity, digest);
            if (cached.current && cached.sha256 === attempt.sha256 &&
                parseCacheManifest(manifestPath)?.schemaVersion === CACHE_MANIFEST_SCHEMA) {
              prefetched.set(dest, attempt.sha256);
              if (name === names[1]) warnLegacyAssetOnce("release");
              return { path: dest, sha256: attempt.sha256, source: "release-cache" as const };
            }
          }
          const suffix = `${process.pid}-${randomUUID()}`;
          const tmp = `${dest}.partial-${suffix}`;
          const manifestTmp = `${manifestPath}.partial-${suffix}`;
          opts.log?.(
            `downloading ${name} from exact release ${opts.releaseTag}${token ? " with GitHub authentication" : ""}`,
          );
          try {
            const downloaded = await attempt.download(tmp);
            const downloadedSize = statSync(tmp).size;
            if (downloadedSize < 1) throw new Error(`downloaded ${name} was empty`);
            const sha256 = await digest(tmp);
            const releaseSha256 = downloaded?.sha256;
            if (o.automatic && !releaseSha256) throw new Error("Missing release asset digest");
            if (releaseSha256 !== undefined && !/^[0-9a-f]{64}$/.test(releaseSha256)) {
              throw new Error(`release metadata for ${name} had an invalid SHA-256 digest`);
            }
            if (releaseSha256 !== undefined && sha256 !== releaseSha256) {
              throw new Error(`downloaded ${name} did not match its GitHub release SHA-256 digest`);
            }
            const manifest: RunnerCacheManifest = {
              schemaVersion: releaseSha256 ? CACHE_MANIFEST_SCHEMA : 1,
              ...identity,
              sha256,
              size: downloadedSize,
              ...(releaseSha256 ? { digestProvenance: "github-release-asset" as const } : {}),
            };
            writeFileSync(manifestTmp, `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600 });
            renameSync(tmp, dest);
            renameSync(manifestTmp, manifestPath);
            const stat = lstatSync(dest);
            validated.set(dest, { size: stat.size, mtimeMs: stat.mtimeMs, ctimeMs: stat.ctimeMs, sha256 });
            const persisted = parseCacheManifest(manifestPath);
            if (!persisted) throw new Error(`downloaded ${name} cache manifest could not be re-read`);
            if (o.automatic) prefetched.set(dest, sha256);
            else prefetched.delete(dest);
            if (name === names[0]) removeSupersededLegacyCache(releaseDir, names[1], opts.warn);
            pruneReleaseCache(opts.cacheDir, opts.releaseTag, opts.warn);
            for (const candidate of names) {
              const unversioned = join(opts.cacheDir, candidate);
              if (!existsSync(unversioned)) continue;
              try {
                const candidateStat = lstatSync(unversioned);
                if (candidateStat.isFile() && !candidateStat.isSymbolicLink()) rmSync(unversioned, { force: true });
              } catch (err) {
                opts.warn?.(`legacy runner cache cleanup skipped for ${unversioned}: ${(err as Error).message}`);
              }
            }
            if (name === names[1]) warnLegacyAssetOnce("release");
            return { path: dest, sha256: persisted.sha256, source: "release-cache" as const };
          } catch (err) {
            rmSync(tmp, { force: true });
            rmSync(manifestTmp, { force: true });
            if (!resolveRelease && err instanceof ReleaseAssetNotFoundError && name !== names.at(-1)) continue;
            throw err;
          }
        }
        throw new Error(`release ${opts.releaseTag} has no compatible runner asset for ${triple}`);
      })().finally(() => inflight.delete(key));
      inflight.set(key, job);
    }
    return job!;
  };
}

export interface GithubReleaseAsset {
  name?: unknown;
  url?: unknown;
  browser_download_url?: unknown;
  digest?: unknown;
}

export interface GithubRelease {
  assets?: unknown;
}

export class ReleaseAssetNotFoundError extends Error {}

function githubAssetSha256(asset: GithubReleaseAsset): string {
  const match = /^sha256:([0-9a-f]{64})$/.exec(typeof asset.digest === "string" ? asset.digest : "");
  if (!match) throw new Error(`GitHub release metadata for ${String(asset.name)} has no valid SHA-256 digest`);
  return match[1]!;
}

export function githubRequestHeaders(token?: string, accept = "application/vnd.github+json"): Record<string, string> {
  return {
    Accept: accept,
    "User-Agent": "wollipog-control-plane",
    "X-GitHub-Api-Version": "2022-11-28",
    ...(token ? { Authorization: `Bearer ${token}` } : {}),
  };
}

export function redirectedRequestHeaders(
  requestHeaders: Record<string, string>,
  nextUrl: string,
): Record<string, string> {
  const nextHeaders = { ...requestHeaders };
  if (new URL(nextUrl).hostname !== "api.github.com") delete nextHeaders.Authorization;
  return nextHeaders;
}

type GithubResponseHeaders = Record<string, string | string[] | undefined>;

function firstHeader(headers: GithubResponseHeaders, name: string): string | undefined {
  const value = headers[name];
  return Array.isArray(value) ? value[0] : value;
}

/** Keep rate-limit failures actionable without relying on (or echoing) GitHub's response body. */
export function githubMetadataRequestError(statusCode: number, headers: GithubResponseHeaders): string {
  const remaining = firstHeader(headers, "x-ratelimit-remaining");
  const retryAfter = firstHeader(headers, "retry-after");
  const rateLimited = statusCode === 429 || remaining === "0";
  if (!rateLimited) return `GitHub release metadata request failed (${statusCode})`;
  const reset = Number(firstHeader(headers, "x-ratelimit-reset"));
  const resetDate = new Date(reset * 1_000);
  const resetContext = Number.isSafeInteger(reset) && reset > 0 && Number.isFinite(resetDate.getTime())
    ? `; rate limit resets at ${resetDate.toISOString()}`
    : "";
  const retryContext = retryAfter && /^\d+$/.test(retryAfter) ? `; retry after ${retryAfter} seconds` : "";
  return `GitHub release metadata request was rate limited (${statusCode})${resetContext}${retryContext}`;
}

function readJson(url: string, headers: Record<string, string>): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const req = httpsGet(url, { headers }, (res) => {
      const { statusCode = 0 } = res;
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > 5 * 1024 * 1024) req.destroy(new Error("GitHub release metadata exceeded 5 MiB"));
        else chunks.push(chunk);
      });
      res.on("end", () => {
        if (statusCode !== 200) {
          reject(new Error(githubMetadataRequestError(statusCode, res.headers)));
          return;
        }
        try {
          resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown);
        } catch {
          reject(new Error("GitHub release metadata was not valid JSON"));
        }
      });
      res.on("error", reject);
    });
    req.setTimeout(30_000, () => req.destroy(new Error("GitHub release metadata request timed out")));
    req.on("error", reject);
  });
}

export interface ReleaseArtifactSelectionFallbackDeps {
  directMetadata(): Promise<unknown>;
  ghMetadata(): Promise<unknown>;
  directDownload(asset: GithubReleaseAsset, dest: string): Promise<void>;
  ghDownload(request: ReleaseArtifactRequest, dest: string): Promise<void>;
}

/** Resolve canonical/legacy candidates from one release metadata document, then download only the
 * selected asset. The fallback metadata is the raw REST representation so its publisher digest is
 * available even when authentication comes from the user's GitHub CLI session. */
export async function resolveReleaseArtifactWithFallback(
  request: ReleaseArtifactSelectionRequest,
  deps: ReleaseArtifactSelectionFallbackDeps,
): Promise<ReleaseArtifactSelection> {
  let metadata: unknown;
  let source: "direct" | "gh" = "direct";
  let directMetadataError: unknown;
  try {
    metadata = await deps.directMetadata();
  } catch (error) {
    directMetadataError = error;
    if (request.token) {
      throw artifactDownloadError({ ...request, assetName: request.assetNames[0] ?? "runner" }, error);
    }
    source = "gh";
    try {
      metadata = await deps.ghMetadata();
    } catch (ghError) {
      throw artifactDownloadError(
        { ...request, assetName: request.assetNames[0] ?? "runner" },
        error,
        ghError,
      );
    }
  }

  const release = metadata && typeof metadata === "object" ? metadata as GithubRelease : {};
  const assets = Array.isArray(release.assets) ? release.assets as GithubReleaseAsset[] : [];
  const asset = request.assetNames
    .map((name) => assets.find((candidate) => candidate.name === name))
    .find((candidate): candidate is GithubReleaseAsset => candidate !== undefined);
  if (!asset || typeof asset.name !== "string") {
    throw new ReleaseAssetNotFoundError(
      `release ${request.releaseTag} has none of the compatible assets: ${request.assetNames.join(", ")}`,
    );
  }
  const assetName = asset.name;
  const sha256 = githubAssetSha256(asset);
  const selectedRequest: ReleaseArtifactRequest = {
    repo: request.repo,
    releaseTag: request.releaseTag,
    assetName,
    token: request.token,
  };
  return {
    assetName,
    sha256,
    download: async (dest) => {
      if (source === "gh") {
        try {
          await deps.ghDownload(selectedRequest, dest);
        } catch (ghError) {
          throw artifactDownloadError(selectedRequest, directMetadataError, ghError);
        }
        return { sha256 };
      }
      try {
        await deps.directDownload(asset, dest);
      } catch (directError) {
        if (request.token) throw artifactDownloadError(selectedRequest, directError);
        try {
          await deps.ghDownload(selectedRequest, dest);
        } catch (ghError) {
          throw artifactDownloadError(selectedRequest, directError, ghError);
        }
      }
      return { sha256 };
    },
  };
}

export function githubAssetDownloadUrl(
  asset: GithubReleaseAsset,
  request: Pick<ReleaseArtifactRequest, "repo" | "releaseTag" | "token">,
): string {
  const authenticated = Boolean(request.token);
  const candidate = authenticated ? asset.url : asset.browser_download_url;
  let assetUrl: URL | null = null;
  try {
    assetUrl = typeof candidate === "string" ? new URL(candidate) : null;
  } catch {
    assetUrl = null;
  }
  const assetName = typeof asset.name === "string" ? asset.name : "";
  const repoPath = request.repo.split("/").map(encodeURIComponent).join("/");
  const apiPathPrefix = `/repos/${repoPath}/releases/assets/`;
  const expectedBrowserPath =
    `/${repoPath}/releases/download/${encodeURIComponent(request.releaseTag)}/${encodeURIComponent(assetName)}`;
  const validPath = authenticated
    ? assetUrl?.pathname.startsWith(apiPathPrefix)
      && /^[0-9]+$/.test(assetUrl.pathname.slice(apiPathPrefix.length))
    : assetUrl?.pathname === expectedBrowserPath;
  const expectedHost = authenticated ? "api.github.com" : "github.com";
  if (
    !assetUrl
    || assetUrl.protocol !== "https:"
    || assetUrl.hostname !== expectedHost
    || !validPath
  ) {
    throw new Error(`release ${request.releaseTag} has no valid ${String(asset.name)} asset URL`);
  }
  return assetUrl.toString();
}

async function resolveReleaseArtifact(request: ReleaseArtifactSelectionRequest): Promise<ReleaseArtifactSelection> {
  const repoPath = request.repo.split("/").map(encodeURIComponent).join("/");
  const tag = encodeURIComponent(request.releaseTag);
  return resolveReleaseArtifactWithFallback(request, {
    directMetadata: () => readJson(
      `https://api.github.com/repos/${repoPath}/releases/tags/${tag}`,
      githubRequestHeaders(request.token),
    ),
    ghMetadata: () => readReleaseMetadataWithGh(request),
    directDownload: (asset, dest) => downloadFollowingRedirects(
      githubAssetDownloadUrl(asset, request),
      dest,
      githubRequestHeaders(request.token, "application/octet-stream"),
    ),
    ghDownload: (selected, dest) => downloadReleaseAssetWithGh(selected, dest),
  });
}

export function githubCliDownloadArgs(request: ReleaseArtifactRequest, dest: string): string[] {
  return [
    "release", "download", request.releaseTag,
    "--repo", request.repo,
    "--pattern", request.assetName,
    "--output", dest,
    "--clobber",
  ];
}

export function githubCliReleaseMetadataArgs(
  request: Pick<ReleaseArtifactRequest, "repo" | "releaseTag">,
): string[] {
  const repoPath = request.repo.split("/").map(encodeURIComponent).join("/");
  return ["api", `repos/${repoPath}/releases/tags/${encodeURIComponent(request.releaseTag)}`];
}

function readReleaseMetadataWithGh(
  request: Pick<ReleaseArtifactRequest, "repo" | "releaseTag">,
): Promise<unknown> {
  return new Promise((resolveMetadata, rejectMetadata) => {
    execFile(
      "gh",
      githubCliReleaseMetadataArgs(request),
      { windowsHide: true, timeout: 30_000, maxBuffer: 5 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) {
          rejectMetadata(new Error((stderr.trim() || error.message).slice(0, 2_000)));
          return;
        }
        try {
          resolveMetadata(JSON.parse(stdout) as unknown);
        } catch {
          rejectMetadata(new Error("authenticated gh REST release metadata was not valid JSON"));
        }
      },
    );
  });
}

function downloadReleaseAssetWithGh(request: ReleaseArtifactRequest, dest: string): Promise<void> {
  return new Promise((resolveDownload, rejectDownload) => {
    execFile(
      "gh",
      githubCliDownloadArgs(request, dest),
      { windowsHide: true, timeout: 60_000, maxBuffer: 1024 * 1024 },
      (error, _stdout, stderr) => {
        if (!error) {
          resolveDownload();
          return;
        }
        rejectDownload(new Error((stderr.trim() || error.message).slice(0, 2_000)));
      },
    );
  });
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function artifactDownloadError(request: ReleaseArtifactRequest, directError: unknown, ghError?: unknown): Error {
  const attempts = request.token
    ? `authenticated GitHub API download failed: ${errorText(directError)}`
    : ghError
      ? `unauthenticated download failed: ${errorText(directError)}; authenticated gh fallback failed: ${errorText(ghError)}`
      : `download failed: ${errorText(directError)}`;
  return new Error(
    `${attempts}. Could not fetch ${request.assetName} from exact release ${request.releaseTag}. ` +
      "Verify that the exact release and asset exist; for a private repository set GH_TOKEN/GITHUB_TOKEN " +
      "with Contents: read or run gh auth login. Otherwise stage a matching local build in WOLLIPOG_RUNNER_BIN_DIR.",
  );
}

function downloadFollowingRedirects(
  url: string,
  dest: string,
  requestHeaders: Record<string, string>,
  hops = 0,
): Promise<void> {
  return new Promise((resolve, reject) => {
    if (hops > 5) return reject(new Error("too many redirects"));
    const req = httpsGet(url, { headers: requestHeaders }, (res) => {
      const { statusCode = 0, headers: responseHeaders } = res;
      if (statusCode >= 300 && statusCode < 400 && responseHeaders.location) {
        res.resume();
        const next = new URL(responseHeaders.location, url).toString();
        const nextHeaders = redirectedRequestHeaders(requestHeaders, next);
        return resolve(downloadFollowingRedirects(next, dest, nextHeaders, hops + 1));
      }
      if (statusCode !== 200) {
        res.resume();
        return reject(
          new Error(
            `download failed (${statusCode}). The release may be unpublished — stage the binary ` +
              `in WOLLIPOG_RUNNER_BIN_DIR or publish a release.`,
          ),
        );
      }
      const file = createWriteStream(dest, { mode: 0o755 });
      // pipeline (not .pipe) so premature close / response errors REJECT: a stalled or aborted
      // body must settle this promise, or the resolver's shared in-flight job (and its .partial
      // temp file) would stay wedged until the control plane restarts.
      pipeline(res, file).then(resolve, reject);
    });
    // Inactivity timeout for the same reason — a 200 whose body stops flowing never fires any
    // stream event on its own.
    req.setTimeout(60_000, () => req.destroy(new Error("download stalled (no socket activity for 60s)")));
    req.on("error", reject);
  });
}

/* ----------------------------- orchestrator ----------------------------- */

interface BoxRuntime {
  restoredBaseline?: ReturnType<typeof runnerHarnessReadiness>;
  serviceNotice?: string;
  trial?: { digest: string; timer: ReturnType<typeof setTimeout> };
  privateTunnel?: boolean;
  disconnectedTimer?: ReturnType<typeof setTimeout>;
  installingService?: boolean;
  serviceOperation?: boolean;
  fallback?: string;
  child: ChildProcess | null;
  remotePort: number;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  backoffMs: number;
  removed: boolean;
  /** Bumped on every (re)start and stop; in-flight async attempts capture it and bail once
   * superseded, so reconnect spam can't leave two bootstraps/ssh children racing for one box. */
  epoch: number;
  /** Exact durable authorization carried by this launch/reconnect chain, if any. */
  activeAdoptionEpoch: string | null;
  /** Credential minted for this exact launch; registration must prove it before adoption settles. */
  activeCredentialId: string | null;
  /** True only when this launch used the exact resolved/staged artifact, never remote fallback. */
  activeBinaryVerified: boolean;
  /** Full digest remotely attested for this exact launch. */
  activeBinarySha256: string | null;
  reviewed?: PreparedRunnerUpdate;
  /** Ports another listener held during the current run of occupied-port failures. Cleared once a
   * runner registers, so a later conflict starts a fresh bounded recovery. */
  occupiedRemotePorts: Set<number>;
  readiness?: {
    baseline: ReturnType<typeof runnerHarnessReadiness> | null;
    registered: boolean;
    regression?: { timer: NodeJS.Timeout; reason: string };
    timer: ReturnType<typeof setTimeout>;
  };
}

interface BinaryReadiness {
  kind: "verified" | "fallback";
  runnerPath: string;
  sha256: string | null;
}

export interface OrchestratorDeps {
  backgroundSsh?: boolean;
  db: ControlPlaneDb;
  hub: Hub;
  cpPort: number;
  issueCredential: (runnerId: string) => RunnerCredentialSecret;
  resolveBinary: BinaryResolver;
  stopManagedChild?: (child: ChildProcess) => Promise<void>;
  /** Spawns the long-lived tunnel+runner ssh process; tests substitute a fake child. */
  spawnTunnel?: (args: string[]) => ChildProcess;
  /** Uniform integer in [0, span); defaults to crypto.randomInt. */
  randomIndex?: (span: number) => number;
  log?: (msg: string) => void;
}

export type LegacyDataAdoptionStartResult =
  | "started"
  | "not_found"
  | "not_legacy"
  | "already_authorized"
  | "account_already_adopted"
  | "in_progress"
  | "stop_failed"
  | "superseded";

export type ManagedBoxReconnectResult =
  | "started"
  | "not_found"
  | "in_progress"
  | "stop_failed"
  | "superseded";

/** Exact persisted SSH connection identity for boxes that share the legacy home-level data root.
 * SSH aliases are intentionally not resolved: the stored target+port is the connection contract
 * used by every orchestrated command, while display labels must never affect safety grouping. */
export function managedBoxSshAccountKey(cfg: Pick<BoxConfig, "sshTarget" | "sshPort">): string {
  return `${cfg.sshPort}\0${cfg.sshTarget.trim()}`;
}

export function legacySshAccountBoxes(
  configs: readonly BoxConfig[],
  target: Pick<BoxConfig, "sshTarget" | "sshPort">,
): BoxConfig[] {
  const key = managedBoxSshAccountKey(target);
  return configs.filter((cfg) => cfg.runnerDataDir === null && managedBoxSshAccountKey(cfg) === key);
}

export function stopAndWaitForManagedChild(child: ChildProcess, timeoutMs = 35_000, tunnelOnly = false): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout>;
    const finish = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.off("exit", onExit);
      child.off("error", onError);
      error ? reject(error) : resolve();
    };
    const onExit = (code: number | null) => finish(
      !tunnelOnly && child.stdin && code !== 0 ? new Error("SSH runner shutdown was not acknowledged; inspect remote cleanup before reconnecting") : undefined,
    );
    const onError = (error: Error) => finish(error);
    child.once("exit", onExit);
    child.once("error", onError);
    timer = setTimeout(() => {
      // Terminate only our local transport. This cannot prove remote provider cleanup, so a
      // replacement is still refused; any later attempt must pass the normal ownership proof.
      try { child.kill("SIGKILL"); } catch { /* retain the unacknowledged outcome */ }
      finish(new Error("managed runner did not acknowledge shutdown before the timeout; the local SSH transport was terminated"));
    }, timeoutMs);
    try {
      // OpenSSH keeps forwarding existing channels after its remote reader exits. Only
      // connection-tied runners need EOF acknowledgement before a replacement launch.
      if (tunnelOnly) child.kill("SIGKILL");
      else if (child.stdin && !child.stdin.destroyed) child.stdin.end();
      else if (!child.killed && !child.kill()) finish(new Error("managed runner refused the stop signal"));
    } catch (error) {
      finish(error as Error);
    }
  });
}

export interface PreparedRunnerUpdate {
  status: "ready";
  boxId: string;
  triple: string;
  expectedVersion: string;
  source: ResolvedRunnerBinary["source"];
  sha256: string;
  /** Internal supersession fence captured before artifact resolution. */
  startEpoch: number;
}

export interface CurrentRunnerUpdate {
  status: "already_current";
  boxId: string;
  triple: string;
  expectedVersion: string;
  source: ResolvedRunnerBinary["source"];
}

export type RunnerUpdatePreparation = PreparedRunnerUpdate | CurrentRunnerUpdate;

export function classifyRunnerUpdate(input: {
  boxId: string;
  triple: string;
  deployedVersion: string | null;
  candidate: ResolvedRunnerBinary;
  startEpoch: number;
}): RunnerUpdatePreparation {
  const expectedVersion = binaryDeployIdentity(input.candidate);
  const common = {
    boxId: input.boxId,
    triple: input.triple,
    expectedVersion,
    source: input.candidate.source,
  };
  return binaryIsCurrent(input.deployedVersion, expectedVersion)
    ? { status: "already_current", ...common }
    : { status: "ready", ...common, sha256: input.candidate.sha256, startEpoch: input.startEpoch };
}

export class BoxOrchestrator {
  private readonly runtimes = new Map<string, BoxRuntime>();
  private readonly lifecycleOperations = new Map<string, Promise<unknown>>();
  private readonly pendingStops = new Map<string, Promise<void>>();
  private readonly legacyAccountOperations = new Map<string, Promise<unknown>>();
  private stopping = false;
  private shutdownOperation: Promise<void> | null = null;
  private readonly teardownStops = new Set<Promise<void>>();
  private readonly stopManagedChild: (child: ChildProcess) => Promise<void>;
  private readonly spawnTunnel: (args: string[]) => ChildProcess;
  private readonly randomIndex: (span: number) => number;
  constructor(private readonly deps: OrchestratorDeps) {
    this.stopManagedChild = deps.stopManagedChild ?? stopAndWaitForManagedChild;
    this.spawnTunnel = deps.spawnTunnel
      ?? ((args) => spawn("ssh", args, { stdio: ["pipe", "pipe", "pipe"], windowsHide: true }));
    this.randomIndex = deps.randomIndex ?? ((span) => randomInt(span));
  }

  // High loopback port for the reverse tunnel's REMOTE listener, distinct from every other box of
  // this control plane. Must not be cpPort: under mirrored-networking WSL, the box's loopback
  // already maps to the host's CP, so binding cpPort on the box collides. Other control planes on
  // the same SSH account are invisible here, so a random start keeps them from all choosing the
  // same first port, and launch() moves to another port when ssh reports one occupied.
  private allocRemotePort(occupied: ReadonlySet<number> = new Set()): number {
    const exclude = new Set(occupied);
    for (const runtime of this.runtimes.values()) exclude.add(runtime.remotePort);
    return pickRemoteTunnelPort(exclude, this.randomIndex)
      ?? pickRemoteTunnelPort(occupied, this.randomIndex)
      ?? REMOTE_TUNNEL_PORT_MIN + this.randomIndex(REMOTE_TUNNEL_PORT_MAX - REMOTE_TUNNEL_PORT_MIN + 1);
  }

  private log(msg: string): void {
    this.deps.log?.(`[box] ${msg}`);
  }

  /** A desktop upgrade must not silently deploy its new runner to every SSH Machine
   * at rehydrate. Save only full digests attested on this launch. A hold survives
   * subsequent reconnects until the operator explicitly updates or reconnects. */
  prepareDesktopRestart(): boolean {
    const { db } = this.deps;
    // Background services own their build across desktop restarts, even after a rejoin.
    const boxes = db.listBoxConfigs().filter(box => !box.service);
    const idle = decideScopedBoxLifecycleForRunners(db.listSessions({ includeArchived: true }),
      boxes.map(box => box.runnerId), false, "update", () => false);
    if (!idle.ok || this.lifecycleOperations.size || this.legacyAccountOperations.size) return false;
    const holds = new Map<string, string>();
    for (const box of boxes) {
      if (!box.autoReconnect) continue;
      const rt = this.runtimes.get(box.boxId);
      const digest = rt?.activeBinarySha256 ?? db.desktopRunnerHold(box.boxId);
      if (!digest || digest.slice(0, 16) !== box.deployedVersion || rt?.reviewed ||
          box.pendingLegacyDataAdoptionEpoch || db.getRunner(box.runnerId)?.antigravitySetup?.managedInstall?.operation?.status === "running") {
        return false;
      }
      holds.set(box.boxId, digest);
    }
    for (const [id, digest] of holds) db.holdDesktopRunner(id, digest);
    return true;
  }

  /** Re-bootstrap persisted boxes on control-plane startup. */
  rehydrate(): void {
    for (const cfg of this.deps.db.listBoxConfigs()) {
      if (cfg.service?.transition) this.deps.hub.fenceSshLaunches(cfg.runnerId, true);
      if (cfg.autoReconnect) this.start(cfg);
      const ticket = this.deps.db.sshChange(cfg.boxId);
      if (ticket) this.watchIdle(cfg.boxId, ticket);
    }
  }

  /** Begin bootstrapping an already-persisted box (called by POST /api/boxes). */
  add(boxId: string): void {
    const cfg = this.deps.db.getBoxConfig(boxId);
    if (!cfg) return;
    if (this.deps.backgroundSsh && !cfg.service && cfg.runnerDataDir && !cfg.deployedVersion) {
      const rt = this.runtimeFor(boxId);
      rt.installingService = true;
    }
    this.start(cfg);
  }

  reconnect(boxId: string, reviewed?: PreparedRunnerUpdate): Promise<ManagedBoxReconnectResult> {
    const cfg = this.deps.db.getBoxConfig(boxId);
    if (!cfg) return Promise.resolve("not_found");
    if (cfg.service?.transition || this.runtimes.get(boxId)?.serviceOperation || this.runtimes.get(boxId)?.trial ||
        (reviewed && cfg.service)) return Promise.resolve("in_progress");
    const accountKey = managedBoxSshAccountKey(cfg);
    const pendingAdoption = this.pendingLegacyAccountAdoption(cfg);
    if (this.legacyAccountOperations.has(accountKey) || (pendingAdoption && pendingAdoption.boxId !== boxId)) {
      return Promise.resolve("in_progress");
    }
    if (this.lifecycleOperations.has(boxId)) return Promise.resolve("in_progress");
    const operation = this.reconnectOnce(boxId, reviewed);
    this.lifecycleOperations.set(boxId, operation);
    return operation.finally(() => {
      if (this.lifecycleOperations.get(boxId) === operation) this.lifecycleOperations.delete(boxId);
    });
  }

  private async reconnectOnce(boxId: string, reviewed?: PreparedRunnerUpdate): Promise<ManagedBoxReconnectResult> {
    const cfg = this.deps.db.getBoxConfig(boxId);
    if (!cfg) return "not_found";
    const rt = this.runtimes.get(boxId);
    if (rt?.child) {
      const lifecycleEpoch = ++rt.epoch;
      if (rt.reconnectTimer) {
        clearTimeout(rt.reconnectTimer);
        rt.reconnectTimer = null;
      }
      rt.activeAdoptionEpoch = null;
      rt.activeCredentialId = null;
      rt.activeBinaryVerified = false;
      rt.activeBinarySha256 = null;
      const child = rt.child;
      const stop = rt.privateTunnel ? stopAndWaitForManagedChild(child, SSH_TEARDOWN_TIMEOUT_MS, true) : this.stopManagedChild(child);
      this.pendingStops.set(boxId, stop);
      try {
        await stop;
      } catch (error) {
        if (rt.epoch === lifecycleEpoch && !rt.removed && !this.stopping) {
          if (rt.child === null) rt.child = child;
          this.setStatus(boxId, "failed", (error as Error).message);
        }
        return "stop_failed";
      } finally {
        if (this.pendingStops.get(boxId) === stop) this.pendingStops.delete(boxId);
      }
      if (rt.child === child) rt.child = null;
      if (rt.epoch !== lifecycleEpoch || rt.removed || this.stopping) return "superseded";
    } else {
      this.stopRuntime(boxId);
    }
    const current = this.runtimes.get(boxId);
    if (current) current.backoffMs = INITIAL_BACKOFF_MS;
    const fresh = this.deps.db.getBoxConfig(boxId);
    if (!fresh || this.stopping) return "superseded";
    if (!reviewed) this.deps.db.clearDesktopRunnerHold(boxId);
    this.start(fresh, reviewed);
    return "started";
  }

  /** Stop the old managed process before durably authorizing one exact legacy-root adoption. */
  authorizeLegacyDataAdoption(
    boxId: string,
    actor: { userId: string; role: "owner" | "admin" },
  ): Promise<LegacyDataAdoptionStartResult> {
    const cfg = this.deps.db.getBoxConfig(boxId);
    if (!cfg) return Promise.resolve("not_found");
    const accountKey = managedBoxSshAccountKey(cfg);
    if (this.legacyAccountOperations.has(accountKey)) return Promise.resolve("in_progress");
    if (this.lifecycleOperations.has(boxId)) return Promise.resolve("in_progress");
    const operation = this.authorizeLegacyDataAdoptionOnce(boxId, actor);
    this.legacyAccountOperations.set(accountKey, operation);
    this.lifecycleOperations.set(boxId, operation);
    return operation.finally(() => {
      if (this.legacyAccountOperations.get(accountKey) === operation) this.legacyAccountOperations.delete(accountKey);
      if (this.lifecycleOperations.get(boxId) === operation) this.lifecycleOperations.delete(boxId);
    });
  }

  private async authorizeLegacyDataAdoptionOnce(
    boxId: string,
    actor: { userId: string; role: "owner" | "admin" },
  ): Promise<LegacyDataAdoptionStartResult> {
    const cfg = this.deps.db.getBoxConfig(boxId);
    if (!cfg) return "not_found";
    if (cfg.runnerDataDir !== null) return "not_legacy";
    if (cfg.legacyDataAdoptionEpoch !== null) return "already_authorized";
    if (cfg.legacyDataAccountStatus !== "unclaimed") return "account_already_adopted";

    const siblings = legacySshAccountBoxes(this.deps.db.listBoxConfigs(), cfg);
    const stopped = await this.stopLegacyAccountRuntimes(siblings);
    if (!stopped) return "stop_failed";
    const rt = this.runtimeFor(boxId);
    if (rt.removed || this.stopping) return "superseded";

    const adoptionEpoch = `adopt-${randomUUID()}`;
    if (!this.deps.db.authorizeBoxLegacyDataAdoption({
      boxId,
      epoch: adoptionEpoch,
      authorizedBy: actor.userId,
      authorizedRole: actor.role,
      now: Date.now(),
    })) {
      const latest = this.deps.db.getBoxConfig(boxId);
      if (latest?.legacyDataAdoptionEpoch) return "already_authorized";
      return latest && latest.legacyDataAccountStatus !== "unclaimed"
        ? "account_already_adopted"
        : "not_legacy";
    }
    this.deps.hub.boxChanged(boxId);
    const authorized = this.deps.db.getBoxConfig(boxId);
    if (!authorized || authorized.pendingLegacyDataAdoptionEpoch !== adoptionEpoch) return "superseded";
    rt.backoffMs = INITIAL_BACKOFF_MS;
    this.start(authorized);
    return "started";
  }

  /** Cache only. No SSH, target detection, deployment or reconnect. */
  async downloadRunnerRelease(triple: string): Promise<string> {
    const binary = await this.deps.resolveBinary(triple, { automatic: true });
    if (binary.source !== "release-cache") throw new Error("Runner must be release-managed");
    return binary.sha256;
  }

  /** Resolve the exact candidate before asking permission to interrupt work. An identical artifact
   * is a successful no-op: it must not restart a healthy runner or force the user through an
   * active-session warning merely to prove that the box is current. */
  async prepareRunnerUpdate(boxId: string): Promise<RunnerUpdatePreparation | null> {
    const cfg = this.deps.db.getBoxConfig(boxId);
    if (!cfg) return null;
    const startEpoch = this.runtimes.get(boxId)?.epoch ?? -1;
    const triple = await this.detectTriple(cfg);
    if (cfg.triple !== triple) {
      this.deps.db.setBoxTriple(boxId, triple, Date.now());
      this.deps.hub.boxChanged(boxId);
    }
    const candidate = await this.deps.resolveBinary(triple, { refresh: true });
    return classifyRunnerUpdate({
      boxId,
      triple,
      deployedVersion: cfg.deployedVersion,
      candidate,
      startEpoch,
    });
  }

  /** Start a prepared update only if no newer lifecycle operation superseded its artifact check. */
  async startPreparedRunnerUpdate(
    prepared: PreparedRunnerUpdate,
    force = false,
  ): Promise<"started" | "superseded" | "in_progress" | "stop_failed" | "active" | "work_unknown"> {
    if ((this.runtimes.get(prepared.boxId)?.epoch ?? -1) !== prepared.startEpoch) {
      this.log(`${prepared.boxId} update superseded by a newer reconnect/update — skipping its reconnect`);
      return "superseded";
    }
    if (this.deps.db.getBoxConfig(prepared.boxId)?.service) {
      return this.replaceService(prepared.boxId, force, prepared);
    }
    const result = await this.reconnect(prepared.boxId, prepared);
    return result === "not_found" ? "superseded" : result;
  }

  private readonly idleTimers = new Map<string, NodeJS.Timeout>();

  private watchIdle(id: string, ticket: string) {
    const { db } = this.deps;
    if (this.stopping || db.sshChange(id) !== ticket) return;
    const timer = setTimeout(async () => {
      this.idleTimers.delete(id);
      if (this.stopping || db.sshChange(id) !== ticket) return;
      await this.changeMode(id, !db.getBoxConfig(id)?.service, "now", ticket);
      this.watchIdle(id, ticket);
    }, 5000);
    timer.unref();
    this.idleTimers.set(id, timer);
  }

  async changeMode(id: string, background: boolean, when: "now" | "idle" | "cancel", ticket?: string, upgrade = false) {
    const { db, hub } = this.deps;
    const cfg = db.getBoxConfig(id);
    if (!cfg || this.stopping || cfg.service?.transition ||
        (upgrade ? !cfg.service?.detached || !background || when !== "now" : !!cfg.service === background)) return "Machine state changed.";
    const queued = db.sshChange(id);
    if (when === "cancel" && queued) {
      clearTimeout(this.idleTimers.get(id));
      this.idleTimers.delete(id);
      db.queueSshChange(id, null);
      hub.boxChanged(id);
      return;
    }
    if (when === "cancel" || queued !== (ticket ?? null) || !this.canRemoveService(id) ||
        cfg.service?.candidate || cfg.service?.replacing || this.legacyAccountOperations.has(managedBoxSshAccountKey(cfg))) {
      return "Another machine change is in progress.";
    }
    if (cfg.pendingLegacyDataAdoptionEpoch || (cfg.runnerDataDir === null
        ? cfg.legacyDataAccountStatus !== "adopted" : cfg.runnerDataDir !== managedBoxRunnerDataDir(id))) {
      return "Adopt the shared runner data before changing this machine.";
    }
    if (!cfg.triple?.includes("-linux-")) return "A Linux machine is required.";
    if (when === "idle") {
      const key = randomUUID();
      db.queueSshChange(id, key);
      hub.boxChanged(id);
      this.watchIdle(id, key);
      return;
    }
    const rt = this.runtimes.get(id);
    if (!rt?.child || !rt.activeBinarySha256 || !runnerSupportsProtocol(hub.runnerProtocolVersion(cfg.runnerId), "sshModeChange")) {
      return "Connect and update the runner before changing this machine.";
    }
    const operation = this.moveIdle(cfg, rt, rt.activeBinarySha256, ticket ?? null, upgrade);
    this.lifecycleOperations.set(id, operation);
    try { return await operation; }
    catch (error) {
      const reason = (error as Error).message;
      if (db.sshChange(id) === (ticket ?? null)) {
        if (!(error instanceof ServiceTransportError)) db.queueSshChange(id, null);
        db.setSshReason(id, reason);
        hub.boxChanged(id);
      }
      return reason;
    } finally { this.lifecycleOperations.delete(id); }
  }

  private async moveIdle(cfg: BoxConfig, rt: BoxRuntime, sha256: string, ticket: string | null, upgrade: boolean) {
    const { db, hub } = this.deps;
    const { boxId, runnerId, service } = cfg;
    const epoch = rt.epoch;
    const socket = hub.runnerConnection(runnerId);
    const busy = () => db.listSessions({ includeArchived: true }).some(s => s.runnerId === runnerId &&
      (s.pendingApproval || s.queued?.length || s.pendingPrompts?.some(p => p.state !== "failed") || s.backgroundWorkState === "running" ||
        s.backgroundWorkState === "continuation_pending" || !["idle", "completed", "failed", "stopped"].includes(s.status)));
    const wait = upgrade ? "Wait for work to finish before switching to a user service." :
      "Wait for work to finish or choose When Idle.";
    const runnerIdle = async () => {
      const requestId = randomUUID();
      const result = await hub.requestFromRunner(runnerId, requestId, { type: "ssh_work_probe", requestId, modeChange: true }, 5000)
        .catch(() => null);
      return result?.type === "ssh_work_result" && result.active === false;
    };
    // Long-running terminals and unresumable conversations must not cause a new
    // forwarding probe every five seconds. Recheck after the SSH round trips.
    if (busy() || !await runnerIdle() || db.sshChange(boxId) !== ticket) return wait;
    const path = contentAddressedRunnerPath(sha256);
    if (!await this.remoteRunnerMatches(cfg, sha256)) throw new ServiceTransportError("Cannot verify the running binary.");
    if (service) await checkInstalledService(cfg, path);
    const allowDetached = !service && await checkServiceSupport(cfg, path, this.deps.cpPort);
    if (upgrade) {
      const checked = await serviceState(cfg, path, "check", service!.credentialId);
      if (!checked.detached || !checked.running || checked.sha256 !== sha256) throw new Error("Detached runner changed.");
    }
    const stamp = hub.dispatchStamp(runnerId);
    if (!await runnerIdle()) return wait;
    const runner = db.getRunner(runnerId);
    const changed = () => !socket || hub.runnerConnection(runnerId) !== socket || !this.live(rt, epoch) ||
      !rt.child || rt.activeBinarySha256 !== sha256 || db.sshChange(boxId) !== ticket ||
      stamp !== hub.dispatchStamp(runnerId) || busy();
    if (!runner?.agentsRefreshed || runner.status !== "online" || changed()) return wait;

    // Fence dispatch in the same turn as the idle decision. The durable service binding
    // then owns recovery, even if the control plane dies before the SSH command returns.
    hub.fenceSshLaunches(runnerId, true);
    try {
      if (service) {
        let switchCredential: string | undefined;
        if (upgrade) {
          const secret = this.deps.issueCredential(runnerId);
          await this.deployTokenFile(cfg, secret);
          if (changed()) return wait;
          switchCredential = secret.credential.credentialId;
        }
        db.bindBackgroundService(boxId, { ...service, transition: "remove", switchCredential,
          ...(upgrade ? { baseline: runnerHarnessReadiness(runner) } : {}) });
      } else {
        const baseline = runnerHarnessReadiness(runner);
        const secret = this.deps.issueCredential(runnerId);
        await this.deployTokenFile(cfg, secret);
        if (changed()) return wait;
        db.bindBackgroundService(boxId, { lifecycle: true, allowDetached, port: cfg.sshPort, sha256,
          credentialId: secret.credential.credentialId, baseline, transition: "verify" });
      }
      rt.fallback = undefined;
      this.setStatus(boxId, "deploying");
      const result = await this.reconnectOnce(boxId);
      if (result === "stop_failed") {
        // No service command was issued. Retain the exact old launch until a
        // successful drain, even if the transport's exit was ambiguous.
        if (service) db.bindBackgroundService(boxId, service);
        else db.clearBackgroundService(boxId, cfg.sshPort);
        hub.boxChanged(boxId);
        return "The runner did not confirm shutdown. Reconnect before retrying.";
      }
    } finally {
      if (!db.getBoxConfig(boxId)?.service?.transition) hub.fenceSshLaunches(runnerId, false);
    }
  }

  private restoreSupervised(boxId: string, reason: string) {
    const { db } = this.deps;
    const cfg = db.getBoxConfig(boxId);
    if (cfg?.service?.transition !== "verify" || this.stopping) return;
    db.bindBackgroundService(boxId, { ...cfg.service, transition: "remove", reason });
    this.setStatus(boxId, "deploying");
    void this.stopRuntime(boxId).then(() => {
      const fresh = db.getBoxConfig(boxId);
      if (fresh) this.start(fresh);
    });
  }

  /** Missing, stale and malformed answers all require explicit interruption consent. */
  private async backgroundWork(runnerId: string): Promise<"idle" | "active" | "work_unknown"> {
    const { db, hub } = this.deps;
    if (!runnerSupportsProtocol(hub.runnerProtocolVersion(runnerId), "backgroundSshLifecycle")) return "work_unknown";
    const requestId = randomUUID();
    const result = await hub.requestFromRunner(runnerId, requestId, { type: "ssh_work_probe", requestId }, 5_000)
      .catch(() => null);
    if (result?.type !== "ssh_work_result" || typeof result.active !== "boolean") return "work_unknown";
    if (result.active) return "active";
    return decideScopedBoxLifecycleForRunners(db.listSessions({ includeArchived: true }), [runnerId], false, "update", () => false).ok
      ? "idle" : "active";
  }

  async replaceService(boxId: string, force: boolean, update?: PreparedRunnerUpdate) {
    const cfg = this.deps.db.getBoxConfig(boxId);
    if (!cfg?.service || this.stopping) return "superseded";
    const rt = this.runtimeFor(boxId);
    if (this.lifecycleOperations.has(boxId) || rt.serviceOperation || rt.trial || cfg.service.transition || cfg.service.candidate ||
        cfg.service.replacing || this.legacyAccountOperations.has(managedBoxSshAccountKey(cfg))) return "in_progress";
    const operation = this.replaceServiceOnce(cfg, rt, force, update);
    this.lifecycleOperations.set(boxId, operation);
    try { return await operation; }
    finally { this.lifecycleOperations.delete(boxId); }
  }

  private async replaceServiceOnce(cfg: BoxConfig, rt: BoxRuntime, force: boolean, update?: PreparedRunnerUpdate) {
    const { boxId, runnerId } = cfg;
    const binding = cfg.service!;
    let epoch = rt.epoch;
    let interrupted = false;
    try {
      if (!force && !this.deps.hub.isRunnerOnline(runnerId)) return "work_unknown";
      const path = contentAddressedRunnerPath(binding.sha256);
      if (!await this.remoteRunnerMatches(cfg, binding.sha256)) throw new Error("Cannot verify the previous SSH runner.");
      const state = await serviceState(cfg, path, "status");
      if (!state.installed || state.sha256 !== binding.sha256) throw new Error("The installed service build changed.");
      await checkInstalledService(cfg, path);
      if (update) {
        const candidate = await this.ensureBinary(cfg, update.triple, rt, epoch, update);
        await checkServiceBinary(cfg, candidate.runnerPath);
      }
      if (!this.live(rt, epoch)) return "superseded";
      if (!force) {
        const work = await this.backgroundWork(runnerId);
        if (work !== "idle") return work;
      }
      if (!this.live(rt, epoch) || rt.serviceOperation) return "superseded";
      const { db } = this.deps;
      if (!db.serviceCredentialAccepted(runnerId, binding.credentialId)) {
        if (update) throw new Error("Restart Runner to refresh the credential before updating.");
        const secret = this.deps.issueCredential(runnerId);
        await this.deployTokenFile(cfg, secret);
        if (!this.live(rt, epoch)) return "superseded";
        db.bindBackgroundService(boxId, { ...binding, replacing: binding.credentialId, credentialId: secret.credential.credentialId });
      } else if (update) {
        const previous = db.getRunner(runnerId);
        const baseline = rt.readiness?.baseline ?? (previous ? runnerHarnessReadiness(previous) : undefined);
        db.bindBackgroundService(boxId, { ...binding, candidate: update.sha256, baseline });
      }
      interrupted = true;
      rt.serviceNotice = undefined;
      this.setStatus(boxId, "deploying");
      const drain = this.stopRuntime(boxId);
      this.deps.hub.closeRunner(runnerId, "SSH service restarting");
      epoch = rt.epoch;
      await drain;
      if (!this.live(rt, epoch)) return "superseded";
      await serviceState(cfg, path, "stop", binding.credentialId);
      if (!this.live(rt, epoch)) return "superseded";
      const fresh = db.getBoxConfig(boxId)!;
      const target = update ? { ...fresh, service: { ...binding, lifecycle: true, sha256: update.sha256, baseline: fresh.service?.baseline } } : fresh;
      const targetPath = contentAddressedRunnerPath(target.service!.sha256);
      const installed = await serviceState(target, targetPath, "install", binding.credentialId);
      if (installed.sha256 !== target.service!.sha256) throw new Error("Unexpected installed runner build.");
      if (!this.live(rt, epoch)) return "superseded";
      if (update) {
        // Independent deadline: disconnects cancel the ordinary discovery timer.
        const timer = setTimeout(() => this.rollbackService(boxId, rt, "readiness timeout"), 90_000);
        timer.unref();
        rt.trial = { digest: update.sha256, timer };
      }
      await this.joinService(target, rt, epoch);
      return this.live(rt, epoch) ? "started" : "superseded";
    } catch (error) {
      if (!this.live(rt, epoch)) return "superseded";
      if (interrupted && update) this.rollbackService(boxId, rt, "replacement failed");
      else {
        this.setStatus(boxId, !interrupted && this.deps.hub.isRunnerOnline(runnerId) ? "online" : "failed", (error as Error).message);
        if (interrupted) this.start(this.deps.db.getBoxConfig(boxId)!);
      }
      return "stop_failed";
    }
  }

  private rollbackService(boxId: string, rt: BoxRuntime, reason: string) {
    const cfg = this.deps.db.getBoxConfig(boxId);
    if (!cfg?.service?.candidate || this.stopping || rt.removed) return;
    rt.serviceNotice = "Update failed (" + reason + "). Restored the previous runner build.";
    void this.stopRuntime(boxId);
    this.start(cfg);
  }

  canRemoveService(boxId: string) {
    const rt = this.runtimes.get(boxId);
    // A persisted removal may be waiting for a permanently unreachable host.
    // Permit confirmed deletion between attempts, once no SSH command is in flight.
    return this.deps.db.getBoxConfig(boxId)?.service?.transition !== "verify" && !this.lifecycleOperations.has(boxId) && !rt?.trial && !rt?.serviceOperation && !this.stopping;
  }

  async uninstallService(cfg: BoxConfig) {
    if (!this.canRemoveService(cfg.boxId)) return "busy";
    const binding = cfg.service!;
    const path = contentAddressedRunnerPath(binding.sha256);
    const instance = this.deps.db.instanceId();
    const command = serviceCommand(cfg, path, "uninstall", binding.credentialId, instance);
    const operation = this.remoteRunnerMatches(cfg, binding.sha256);
    this.lifecycleOperations.set(cfg.boxId, operation);
    try {
      if (!await operation) return command;
      await serviceState(cfg, path, "uninstall", binding.credentialId, instance);
      return null;
    } catch { return command; }
    finally { this.lifecycleOperations.delete(cfg.boxId); }
  }

  remove(boxId: string): void {
    const rt = this.runtimes.get(boxId);
    if (rt) rt.removed = true;
    this.stopRuntime(boxId);
    this.runtimes.delete(boxId);
  }

  /** Called from the /runner register handler: flip the matching box → online. */
  onRunnerRegistered(runnerId: string, credentialId: string): void {
    const boxId = this.deps.db.boxIdForRunner(runnerId);
    if (!boxId) return;
    const rt = this.runtimes.get(boxId);
    if ((rt?.readiness || rt?.reviewed) && rt.activeCredentialId !== credentialId) return;
    if (rt) {
      if (rt.reviewed) this.deps.db.clearDesktopRunnerHold(boxId);
      rt.reviewed = undefined;
      clearTimeout(rt.disconnectedTimer);
      rt.backoffMs = INITIAL_BACKOFF_MS; // a healthy connection resets backoff
      rt.occupiedRemotePorts.clear(); // and ends any occupied-port recovery
    }
    const completedAdoption = Boolean(rt?.activeAdoptionEpoch && rt.activeBinaryVerified && rt.activeBinarySha256
      && rt.activeCredentialId === credentialId && this.deps.db.completeBoxLegacyDataAdoption(
      boxId,
      rt.activeAdoptionEpoch,
      Date.now(),
      credentialId,
      rt.activeBinarySha256,
    ));
    if (completedAdoption && rt) {
      rt.activeAdoptionEpoch = null;
      this.deps.hub.boxChanged(boxId);
      const completed = this.deps.db.getBoxConfig(boxId);
      if (completed) {
        for (const sibling of legacySshAccountBoxes(this.deps.db.listBoxConfigs(), completed)) {
          if (sibling.boxId !== boxId && sibling.autoReconnect) this.start(sibling);
        }
      }
    }
    if (rt?.readiness) {
      rt.readiness.registered = true;
      this.setStatus(boxId, "online");
      this.onRunnerAgentsUpdated(runnerId);
    } else this.setStatus(boxId, "online");
  }

  /** Registration establishes transport; only a fresh discovery inventory establishes readiness.
   * A failed inventory remains connected for diagnostics and can recover on later rediscovery. */
  onRunnerAgentsUpdated(runnerId: string): void {
    const boxId = this.deps.db.boxIdForRunner(runnerId);
    const rt = boxId ? this.runtimes.get(boxId) : undefined;
    const pending = rt?.readiness;
    const runner = this.deps.db.getRunner(runnerId);
    if (!boxId || !rt || !pending?.registered || !runner?.agentsRefreshed) return;
    const current = runnerHarnessReadiness(runner);
    const readyBefore = pending.baseline?.agents.filter(agent => agent.installationAvailable ?? agent.available) ?? [];
    const authenticatedBefore = pending.baseline?.accounts?.filter(account => account.authStatus === "authenticated") ?? [];
    const previouslyBlocked = new Set(pending.baseline?.agents.filter(agent => agent.ownershipBlocked).map(agent => agent.id));
    const problem: NonNullable<BoxView["harnessReadiness"]>["reason"] = current.agents.some(agent => agent.ownershipBlocked && !previouslyBlocked.has(agent.id))
      ? "ownership_blocked"
      : readyBefore.some(agent => !current.agents.some(next => next.id === agent.id && (next.installationAvailable ?? next.available)))
        ? "installation_regressed"
        : authenticatedBefore.some(account => !current.accounts?.some(next => next.id === account.id && next.authStatus === "authenticated"))
          ? "authentication_regressed"
          : undefined;
    this.log(JSON.stringify({ event: "ssh_runner_readiness", boxId, epoch: rt.epoch, outcome: problem ? "failed" : "ready", reason: problem ?? null, transport: "online" }));
    this.deps.db.setBoxHarnessReadiness(boxId, { state: problem ? "failed" : "ready", checkedAt: Date.now(), ...(problem ? { reason: problem } : {}) });
    this.deps.hub.boxChanged(boxId);
    const moving = this.deps.db.getBoxConfig(boxId)?.service;
    if (moving?.transition === "verify") {
      const agent = readyBefore.find(a => !current.agents.some(n => n.id === a.id &&
        (n.installationAvailable ?? n.available) && (!a.available || n.available)));
      const account = authenticatedBefore.find(a => !current.accounts?.some(n => n.id === a.id && n.authStatus === "authenticated"));
      const blocked = current.agents.find(a => a.ownershipBlocked && !previouslyBlocked.has(a.id));
      if (account || agent || blocked) {
        // Discovery can publish an incomplete inventory during startup. Give a
        // subsequent snapshot time to recover, without extending the outer deadline.
        const reason = account ? "Sign-in missing for " + account.id + "." : "Agent unavailable: " + (agent ?? blocked)!.id + ".";
        if (pending.regression) pending.regression.reason = reason;
        else {
          const timer = setTimeout(() => {
            if (rt.readiness === pending && pending.regression) this.restoreSupervised(boxId, pending.regression.reason);
          }, 10_000);
          timer.unref();
          pending.regression = { timer, reason };
        }
        return;
      }
      this.deps.db.bindBackgroundService(boxId, { ...moving, transition: undefined, baseline: undefined });
      this.deps.hub.fenceSshLaunches(runnerId, false);
      this.deps.hub.boxChanged(boxId);
    }
    clearTimeout(pending.regression?.timer);
    clearTimeout(pending.timer);
    if (rt.trial) {
      if (problem) {
        this.rollbackService(boxId, rt, problem);
        return;
      }
      const binding = this.deps.db.getBoxConfig(boxId)?.service;
      if (binding?.candidate !== rt.trial.digest) return;
      this.deps.db.bindBackgroundService(boxId, { ...binding, lifecycle: true, sha256: rt.trial.digest, candidate: undefined, baseline: undefined });
      clearTimeout(rt.trial.timer);
      rt.trial = undefined;
      this.deps.hub.boxChanged(boxId);
    }
    if (!problem) rt.readiness = undefined;
  }

  /** Called when a box's runner websocket drops — mark it offline even if the SSH child lingers. */
  onRunnerDisconnected(runnerId: string): void {
    const boxId = this.deps.db.boxIdForRunner(runnerId);
    if (!boxId) return;
    const rt = this.runtimes.get(boxId);
    if (rt?.privateTunnel && rt.activeCredentialId &&
        !this.deps.db.serviceCredentialAccepted(runnerId, rt.activeCredentialId)) {
      if (rt.trial) {
        this.rollbackService(boxId, rt, "credential rejected");
        return;
      }
      if (this.deps.db.getBoxConfig(boxId)?.service?.transition === "verify") {
        this.restoreSupervised(boxId, "Runner credential rejected.");
        return;
      }
      void this.stopRuntime(boxId);
      this.setStatus(boxId, "failed", "Runner credential rejected. Restart the service with a new credential.");
      return;
    }
    const pending = rt?.readiness;
    if (pending) {
      pending.registered = false;
      // Migration has one absolute deadline even across repeated socket churn.
      if (this.deps.db.getBoxConfig(boxId)?.service?.transition !== "verify") clearTimeout(pending.timer);
    }
    if (rt?.privateTunnel && rt.child && this.deps.db.getBoxConfig(boxId)?.service?.detached) {
      // A detached process can die without closing the independent SSH reader.
      // Allow a transient WebSocket drop to heal before retiring only the tunnel.
      const { epoch, child } = rt;
      clearTimeout(rt.disconnectedTimer);
      rt.disconnectedTimer = setTimeout(() => {
        if (this.live(rt, epoch) && rt.child === child) this.retryDetached(boxId, rt);
      }, 5000);
      rt.disconnectedTimer.unref();
    }
    // Only downgrade from online; a bootstrapping/deploying/failed status is already accurate.
    if (this.deps.db.getBox(boxId)?.status === "online") this.setStatus(boxId, "offline");
  }

  private retryDetached(boxId: string, rt: BoxRuntime) {
    const cfg = this.deps.db.getBoxConfig(boxId);
    if (!cfg?.autoReconnect || !cfg.service?.detached || cfg.service.transition || rt.trial ||
        this.deps.hub.isRunnerOnline(cfg.runnerId)) return;
    // EOF closes the remote cat. The ordinary exit/backoff path rechecks the
    // current binding and rejoins a live runner or starts a missing one.
    rt.child?.stdin?.end();
  }

  /** Graceful shutdown: stop reconnecting, kill all SSH children. Wired to signals + Fastify close. */
  shutdown(): Promise<void> {
    if (this.shutdownOperation) return this.shutdownOperation;
    this.stopping = true;
    for (const timer of this.idleTimers.values()) clearTimeout(timer);
    this.idleTimers.clear();
    const stops = [...this.runtimes.keys()].map(id => this.stopRuntime(id));
    // Remove can already have retired a runtime while its transport is still draining.
    this.shutdownOperation = Promise.all([...stops, ...this.teardownStops]).then(() => {});
    return this.shutdownOperation;
  }

  private runtimeFor(boxId: string): BoxRuntime {
    const existing = this.runtimes.get(boxId);
    if (existing) return existing;
    const created: BoxRuntime = {
      child: null,
      remotePort: this.allocRemotePort(),
      reconnectTimer: null,
      backoffMs: INITIAL_BACKOFF_MS,
      removed: false,
      epoch: 0,
      activeAdoptionEpoch: null,
      activeCredentialId: null,
      activeBinaryVerified: false,
      activeBinarySha256: null,
      occupiedRemotePorts: new Set(),
    };
    this.runtimes.set(boxId, created);
    return created;
  }

  private pendingLegacyAccountAdoption(cfg: Pick<BoxConfig, "sshTarget" | "sshPort">): BoxConfig | null {
    return legacySshAccountBoxes(this.deps.db.listBoxConfigs(), cfg)
      .find((candidate) => candidate.pendingLegacyDataAdoptionEpoch !== null) ?? null;
  }

  /** Fence one legacy SSH account as a unit. Epochs/timers are superseded synchronously before
   * any stop is awaited. Authorization is persisted only after every known child exits; failures
   * retain the exact failed child and leave successfully stopped siblings parked for retry. */
  private async stopLegacyAccountRuntimes(configs: readonly BoxConfig[]): Promise<boolean> {
    const candidates = configs.map((cfg) => {
      const runtime = this.runtimeFor(cfg.boxId);
      runtime.epoch++;
      if (runtime.reconnectTimer) {
        clearTimeout(runtime.reconnectTimer);
        runtime.reconnectTimer = null;
      }
      runtime.activeAdoptionEpoch = null;
      runtime.activeCredentialId = null;
      runtime.activeBinaryVerified = false;
      runtime.activeBinarySha256 = null;
      return { cfg, runtime, epoch: runtime.epoch, child: runtime.child };
    });
    const results = await Promise.all(candidates.map(async (candidate) => {
      if (!candidate.child) return { candidate, error: null as Error | null };
      const stop = this.stopManagedChild(candidate.child);
      this.pendingStops.set(candidate.cfg.boxId, stop);
      try {
        await stop;
        return { candidate, error: null as Error | null };
      } catch (error) {
        return { candidate, error: error as Error };
      } finally {
        if (this.pendingStops.get(candidate.cfg.boxId) === stop) this.pendingStops.delete(candidate.cfg.boxId);
      }
    }));
    let ok = true;
    for (const { candidate, error } of results) {
      const { cfg, runtime, epoch, child } = candidate;
      if (runtime.epoch !== epoch || runtime.removed || this.stopping) {
        ok = false;
        continue;
      }
      if (error) {
        ok = false;
        if (runtime.child === null) runtime.child = child;
        this.setStatus(cfg.boxId, "failed", error.message);
      } else if (runtime.child === child) {
        runtime.child = null;
      }
    }
    return ok;
  }

  private start(cfg: BoxConfig, reviewed?: PreparedRunnerUpdate): void {
    if (this.stopping) return;
    const pendingAccountAdoption = cfg.runnerDataDir === null ? this.pendingLegacyAccountAdoption(cfg) : null;
    if (
      (this.legacyAccountOperations.has(managedBoxSshAccountKey(cfg)) && cfg.pendingLegacyDataAdoptionEpoch === null)
      || (pendingAccountAdoption && pendingAccountAdoption.boxId !== cfg.boxId)
    ) return;
    const rt = this.runtimeFor(cfg.boxId);
    const pendingStop = this.pendingStops.get(cfg.boxId);
    if (pendingStop) {
      const waitingEpoch = rt.epoch;
      void pendingStop.then(() => {
        const current = this.runtimes.get(cfg.boxId);
        if (!current || current.epoch !== waitingEpoch || current.removed || this.stopping) return;
        const fresh = this.deps.db.getBoxConfig(cfg.boxId);
        if (fresh) this.start(fresh, reviewed);
      }).catch(() => {
        // The stop owner records the failure and retains the exact child for an explicit retry.
      });
      return;
    }
    rt.removed = false;
    rt.reviewed = reviewed;
    rt.activeAdoptionEpoch = cfg.pendingLegacyDataAdoptionEpoch;
    rt.activeCredentialId = null;
    rt.activeBinaryVerified = false;
    rt.activeBinarySha256 = null;
    const epoch = ++rt.epoch; // this attempt owns the runtime until something supersedes it
    void this.bootstrap(cfg, rt, epoch, rt.activeAdoptionEpoch);
  }

  /** Is `epoch` still the current attempt for `rt` (not superseded/removed/shutting down)? */
  private live(rt: BoxRuntime, epoch: number): boolean {
    return deploymentAttemptIsCurrent(rt.epoch, epoch, rt.removed, this.stopping);
  }

  private async joinService(cfg: BoxConfig, rt: BoxRuntime, epoch: number): Promise<void> {
    const binding = cfg.service!;
    const path = contentAddressedRunnerPath(binding.sha256);
    if (!await this.remoteRunnerMatches(cfg, binding.sha256)) throw new Error("Unable to verify the installed SSH service binary.");
    // A crash may leave either build installed, stopped or already running. Recover
    // the old build before admitting this tunnel. Never launch a second unit.
    let state = await serviceState(cfg, path, "status").catch(async error => {
      if (!(error instanceof CredentialRejected) || !binding.replacing || !this.live(rt, epoch)) throw error;
      const prior = { ...cfg, service: { ...binding, credentialId: binding.replacing } };
      await serviceState(prior, path, "stop", binding.replacing);
      if (!this.live(rt, epoch)) throw error;
      return serviceState(cfg, path, "install", binding.replacing);
    });
    if (!this.live(rt, epoch)) return;
    if (binding.replacing) this.deps.db.bindBackgroundService(cfg.boxId, { ...binding, replacing: undefined });
    if (binding.candidate) {
      if (state.installed && state.sha256 !== binding.sha256) {
        if (state.sha256 !== binding.candidate) throw new Error("Unknown SSH service build.");
        await serviceState(cfg, path, "stop", binding.credentialId);
        if (!this.live(rt, epoch)) return;
        state = await serviceState(cfg, path, "install", binding.credentialId);
        if (state.sha256 !== binding.sha256) throw new Error("Could not restore previous SSH service.");
      }
      if (!this.live(rt, epoch)) return;
      this.deps.db.bindBackgroundService(cfg.boxId, { ...binding, candidate: undefined, baseline: undefined });
      rt.serviceNotice ??= "Update interrupted. Restored the previous runner build.";
    }
    if (!this.deps.db.serviceCredentialAccepted(cfg.runnerId, binding.credentialId)) {
      throw new CredentialRejected("Runner credential rejected. Restart the service with a new credential.");
    }
    if (!state.installed) {
      try {
        state = await serviceState(cfg, path, "install", binding.lifecycle ? binding.credentialId : undefined);
      } catch (error) {
        if (!(error instanceof ServiceUnavailable) || !(binding.installing || binding.transition === "verify") || !this.live(rt, epoch)) throw error;
        // Only a definite refusal before unit creation can go back to the supervised path.
        this.deps.db.clearBackgroundService(cfg.boxId, cfg.sshPort);
        if (binding.transition) {
          this.deps.db.holdDesktopRunner(cfg.boxId, binding.sha256);
          this.deps.hub.fenceSshLaunches(cfg.runnerId, false);
        }
        rt.installingService = false;
        this.deps.db.setSshReason(cfg.boxId, error.message);
        rt.fallback = error.message;
        const tied = this.deps.db.getBoxConfig(cfg.boxId);
        if (tied) await this.bootstrap(tied, rt, epoch, null);
        return;
      }
    }
    rt.installingService = false;
    if (!this.live(rt, epoch)) return;
    if (state.sha256 != null && state.sha256 !== binding.sha256) throw new Error("Unexpected SSH service build.");
    const starting = !state.running;
    if (starting) state = await serviceState(cfg, path, "start", state.detached ? binding.credentialId : undefined);
    if (state.sha256 != null && state.sha256 !== binding.sha256) throw new Error("Unexpected running SSH service build.");
    if (!state.running) throw new Error("SSH service did not start.");
    if (!this.live(rt, epoch)) return;
    if (state.detached && (starting || binding.installing || binding.transition === "verify")) {
      // The start command has exited and its independent SSH login is closed.
      // Leave a gap before opening another login, then verify this exact process.
      await delay(2000);
      if (!this.live(rt, epoch)) return;
      const after = await serviceState(cfg, path, "status");
      if (!this.live(rt, epoch)) return;
      if (!after.running || after.generation !== state.generation || after.pid !== state.pid) {
        if (after.running || !after.installed || !after.detached) throw new Error("The detached SSH runner changed during setup.");
        const reason = "The runner stopped after SSH logout. This machine may end background processes at logout.";
        if (rt.trial) throw new Error(reason);
        this.deps.db.bindBackgroundService(cfg.boxId, { ...binding, transition: "remove", reason });
        return this.bootstrap(this.deps.db.getBoxConfig(cfg.boxId)!, rt, epoch, null);
      }
    }
    if (binding.installing || state.detached !== !!binding.detached || !!binding.allowDetached !== state.detached) {
      // The launch target can be a trial build, or recovery may already have
      // cleared a replacement. Only acknowledge startup on the durable binding.
      const persisted = this.deps.db.getBoxConfig(cfg.boxId)?.service;
      if (!persisted || persisted.credentialId !== binding.credentialId) return;
      this.deps.db.bindBackgroundService(cfg.boxId, { ...persisted, installing: undefined,
        allowDetached: state.detached, detached: state.detached, reason: state.detached ? state.reason : undefined });
      this.deps.hub.boxChanged(cfg.boxId);
    }
    const args = await backgroundTunnel(cfg, this.deps.cpPort, await localSshSupportsStdinNull());
    if (!this.live(rt, epoch)) return;
    rt.activeBinaryVerified = true;
    rt.activeBinarySha256 = binding.sha256;
    rt.activeCredentialId = binding.credentialId;
    this.launch(cfg, rt, epoch, "", null, path, false, args);
  }

  private async bootstrap(
    cfg: BoxConfig,
    rt: BoxRuntime,
    epoch: number,
    adoptionEpoch: string | null,
  ): Promise<void> {
    // Failures name their stage so the Machine view can tell an SSH connection or authentication
    // problem from a failed install, a failed credential write, or (in launch()) a failed tunnel.
    let stage: "connect" | "install" | "credential" = "connect";
    try {
      if (!this.live(rt, epoch)) return;
      rt.serviceOperation = !!(cfg.service || rt.installingService);
      this.setStatus(cfg.boxId, "bootstrapping");
      if (cfg.service?.transition === "remove") {
        const { credentialId, sha256, reason } = cfg.service;
        if (!await this.remoteRunnerMatches(cfg, sha256)) throw new Error("Cannot verify the installed runner.");
        await serviceState(cfg, contentAddressedRunnerPath(sha256), "uninstall", credentialId);
        if (!this.live(rt, epoch)) return;
        if (cfg.service.switchCredential) {
          this.deps.db.bindBackgroundService(cfg.boxId, { lifecycle: true, allowDetached: true, sha256,
            port: cfg.sshPort, credentialId: cfg.service.switchCredential, baseline: cfg.service.baseline, transition: "verify" });
          return this.bootstrap(this.deps.db.getBoxConfig(cfg.boxId)!, rt, epoch, null);
        }
        this.deps.db.holdDesktopRunner(cfg.boxId, sha256);
        this.deps.db.setSshReason(cfg.boxId, reason ?? "Background operation was turned off.");
        this.deps.db.clearBackgroundService(cfg.boxId, cfg.sshPort);
        this.deps.hub.fenceSshLaunches(cfg.runnerId, false);
        rt.restoredBaseline = cfg.service.baseline;
        rt.readiness = undefined;
        await this.bootstrap(this.deps.db.getBoxConfig(cfg.boxId)!, rt, epoch, null);
        return;
      }
      if (cfg.service) {
        await this.joinService(cfg, rt, epoch);
        return;
      }
      const triple = await this.detectTriple(cfg);
      stage = "install";
      // Persist the detected platform: the Runners view shows it, and "Update runner" needs it
      // to name WHICH binary to rebuild when no fresh one can be resolved.
      if (cfg.triple !== triple) this.deps.db.setBoxTriple(cfg.boxId, triple, Date.now());
      if (!this.live(rt, epoch)) return;
      this.setStatus(cfg.boxId, "deploying");
      const binaryReadiness = await this.ensureBinary(cfg, triple, rt, epoch);
      if (!this.live(rt, epoch)) return;
      const legacyAccountOwned = cfg.runnerDataDir === null && cfg.legacyDataAccountStatus !== "unclaimed";
      if (
        binaryReadiness.kind !== "verified"
        && (cfg.runnerDataDir !== null || legacyAccountOwned || adoptionEpoch !== null)
      ) {
        throw new Error(
          "the managed runner requires the current binary before isolated data or legacy adoption can be launched; retry after artifact resolution succeeds",
        );
      }
      rt.activeBinaryVerified = binaryReadiness.kind === "verified";
      rt.activeBinarySha256 = binaryReadiness.sha256;
      let allowDetached = false;
      if (rt.installingService) {
        try {
          if (!triple.includes("-linux-") || !binaryReadiness.sha256) throw new ServiceUnavailable("A verified Linux runner is required.");
          allowDetached = await checkServiceSupport(cfg, binaryReadiness.runnerPath, this.deps.cpPort);
        } catch (error) {
          if (!(error instanceof ServiceUnavailable)) throw error;
          this.deps.db.setSshReason(cfg.boxId, error.message);
          rt.fallback = error.message;
          rt.installingService = false;
        }
        if (!this.live(rt, epoch)) return;
      }
      stage = "credential";
      const secret = this.deps.issueCredential(cfg.runnerId);
      rt.activeCredentialId = secret.credential.credentialId;
      const tokenFile = remoteCredentialPath(secret.credential.credentialId);
      await this.deployTokenFile(cfg, secret);
      if (!this.live(rt, epoch)) return;
      const fresh = this.deps.db.getBoxConfig(cfg.boxId);
      if (!fresh) return;
      if (rt.installingService && binaryReadiness.sha256) {
        stage = "install";
        const service = { installing: true as const, allowDetached, lifecycle: true, sha256: binaryReadiness.sha256, credentialId: secret.credential.credentialId, port: cfg.sshPort };
        this.deps.db.bindBackgroundService(cfg.boxId, service);
        await this.joinService({ ...fresh, service }, rt, epoch);
        return;
      }
      if (adoptionEpoch && !managedAdoptionEpochIsCurrent(
        rt.epoch,
        epoch,
        fresh.pendingLegacyDataAdoptionEpoch,
        adoptionEpoch,
      )) return;
      const stdinNullSupported = await localSshSupportsStdinNull();
      if (!this.live(rt, epoch)) return;
      this.launch(fresh, rt, epoch, tokenFile, adoptionEpoch, binaryReadiness.runnerPath, stdinNullSupported);
    } catch (err) {
      if (!this.live(rt, epoch)) return;
      if (cfg.service?.transition === "verify") {
        this.restoreSupervised(cfg.boxId, (err as Error).message);
        return;
      }
      const msg = bootstrapFailureMessage(stage, (err as Error).message);
      this.log(`${cfg.boxId} bootstrap failed: ${msg}`);
      this.setStatus(cfg.boxId, "failed", msg);
      if (!(err instanceof CredentialRejected)) this.scheduleReconnect(cfg, rt, epoch);
    } finally {
      if (this.live(rt, epoch)) rt.serviceOperation = false;
    }
  }

  private launch(
    cfg: BoxConfig,
    rt: BoxRuntime,
    epoch: number,
    tokenFile: string,
    adoptionEpoch: string | null,
    runnerPath: string,
    stdinNullSupported = false,
    privateArgs?: string[],
  ): void {
    const controlPlaneUrl = `ws://127.0.0.1:${rt.remotePort}/runner`;
    const baseline = cfg.service?.baseline ?? rt.restoredBaseline ?? rt.readiness?.baseline;
    rt.restoredBaseline = undefined;
    if (rt.readiness) clearTimeout(rt.readiness.timer);
    const previous = this.deps.db.getRunner(cfg.runnerId);
    this.deps.db.setBoxHarnessReadiness(cfg.boxId, { state: "checking", checkedAt: Date.now() });
    rt.readiness = {
      baseline: baseline ?? (previous ? runnerHarnessReadiness(previous) : null),
      registered: false,
      timer: setTimeout(() => {
        if (!this.live(rt, epoch) || !rt.readiness) return;
        if (cfg.service?.transition === "verify") return this.restoreSupervised(cfg.boxId, "Runner discovery timed out.");
        this.log(JSON.stringify({ event: "ssh_runner_readiness", boxId: cfg.boxId, epoch, outcome: "timeout" }));
        this.deps.db.setBoxHarnessReadiness(cfg.boxId, { state: "failed", reason: "report_timeout", checkedAt: Date.now() });
        if (!rt.readiness.registered) {
          this.setStatus(cfg.boxId, "failed", "The SSH runner did not connect and report fresh harness readiness within 90 seconds.");
          if (privateArgs) this.retryDetached(cfg.boxId, rt);
        } else this.deps.hub.boxChanged(cfg.boxId);
      }, 90_000),
    };
    rt.readiness.timer.unref();
    const args = privateArgs ?? buildSshArgs({
      sshTarget: cfg.sshTarget, sshPort: cfg.sshPort, remotePort: rt.remotePort, cpPort: this.deps.cpPort,
      remoteCommand: supervisedSshCommand(buildRemoteCommand({
        runnerPath,
        runnerId: cfg.runnerId,
        controlPlaneUrl,
        tokenFile,
        dataDir: cfg.runnerDataDir,
        adoptLegacyDataDir: adoptionEpoch !== null,
        workspaces: cfg.workspaces,
      }), `wollipog-ssh-${randomUUID()}.scope`),
      stdinNullSupported,
    });
    if (privateArgs) this.log(`${cfg.boxId} opening private SSH tunnel`);
    else this.log(`${cfg.boxId} launching ssh ${cfg.sshTarget} (tunnel :${rt.remotePort} → CP :${this.deps.cpPort})`);
    const child = this.spawnTunnel(args);
    // EPIPE is expected if the remote launch fails before accepting stdin.
    child.stdin?.on("error", () => {});
    rt.privateTunnel = !!privateArgs;
    rt.child = child;
    let stderrTail = "";
    let diagnosticLine = "";
    child.stderr?.on("data", (b: Buffer) => {
      stderrTail = (stderrTail + b.toString()).slice(-2000);
      const lines = (diagnosticLine + b.toString()).split("\n");
      diagnosticLine = (lines.pop() ?? "").slice(-2000);
      for (const line of lines) {
        const diagnostic = sshLaunchDiagnostic(line.trim());
        if (diagnostic && this.live(rt, epoch)) {
          this.log(JSON.stringify({ ...diagnostic, boxId: cfg.boxId, epoch }));
        }
      }
    });
    child.stdout?.on("data", () => {
      /* drain the runner's stdout so its pipe never blocks */
    });
    child.on("error", (err) => {
      if (rt.child === child) rt.child = null;
      if (!this.live(rt, epoch)) return; // superseded attempt — ignore
      if (rt.readiness) { rt.readiness.registered = false; clearTimeout(rt.readiness.timer); }
      this.setStatus(cfg.boxId, "failed", `ssh spawn error: ${err.message}`);
      this.scheduleReconnect(cfg, rt, epoch);
    });
    child.on("exit", (code, signal) => {
      if (rt.child === child) rt.child = null; // only clear if this child is still the current one
      if (!this.live(rt, epoch)) return; // a newer attempt / removal / shutdown owns the box now
      if (rt.readiness) { rt.readiness.registered = false; clearTimeout(rt.readiness.timer); }
      this.log(`${cfg.boxId} ssh exited (${signal ? `signal ${signal}` : `code ${code}`})`);
      // Node may report exit before the last stderr chunk arrives, and that chunk is the one that
      // names an occupied port, so classify only once stderr has ended.
      void stderrDrained(child, STDERR_DRAIN_TIMEOUT_MS).then(() => {
        if (!this.live(rt, epoch)) return;
        // ExitOnForwardFailure makes ssh exit before the remote command runs, so this runner never
        // dialed the other listener and the tunnel that holds the port is untouched.
        if (privateArgs) {
          this.setStatus(cfg.boxId, "offline", privateTunnelFailure(stderrTail) ?? "The private SSH tunnel closed.");
          this.scheduleReconnect(cfg, rt, epoch);
          return;
        }
        if (remoteForwardFailurePort(stderrTail) === rt.remotePort) {
          this.recoverOccupiedTunnelPort(cfg, rt, epoch);
          return;
        }
        const lastLine = stderrTail.trim().split("\n").pop()?.trim() || null;
        this.setStatus(cfg.boxId, "offline", lastLine);
        if (cfg.autoReconnect) this.scheduleReconnect(cfg, rt, epoch);
      });
    });
  }

  /** Move this box to another remote port after ssh found its listen port occupied. A few quick
   * retries absorb ordinary collisions and allocation races with another control plane; once they
   * are spent the box is reported failed and later reconnects keep trying fresh ports at the
   * normal backoff. Recovery belongs to establishing the connection, so it runs even when automatic
   * reconnect is off. */
  private recoverOccupiedTunnelPort(cfg: BoxConfig, rt: BoxRuntime, epoch: number): void {
    const occupied = rt.remotePort;
    rt.occupiedRemotePorts.add(occupied);
    rt.remotePort = this.allocRemotePort(rt.occupiedRemotePorts);
    const attempts = rt.occupiedRemotePorts.size;
    if (attempts >= MAX_TUNNEL_PORT_ATTEMPTS) {
      this.log(`${cfg.boxId} remote tunnel port ${occupied} is in use; ${attempts} ports tried`);
      this.setStatus(
        cfg.boxId,
        "failed",
        tunnelPortExhaustedMessage({ remotePort: occupied, sshPort: cfg.sshPort, attempts }),
      );
      this.scheduleReconnect(cfg, rt, epoch);
      return;
    }
    this.log(`${cfg.boxId} remote tunnel port ${occupied} is in use; retrying on :${rt.remotePort}`);
    if (rt.reconnectTimer) return;
    rt.reconnectTimer = setTimeout(() => {
      rt.reconnectTimer = null;
      if (!this.live(rt, epoch)) return;
      const fresh = this.deps.db.getBoxConfig(cfg.boxId);
      if (fresh) void this.bootstrap(fresh, rt, epoch, rt.activeAdoptionEpoch);
    }, TUNNEL_PORT_RETRY_DELAY_MS);
  }

  private scheduleReconnect(cfg: BoxConfig, rt: BoxRuntime, epoch: number): void {
    if (rt.trial) return;
    if (cfg.service?.transition === "verify" && this.live(rt, epoch) &&
        this.deps.db.getBoxConfig(cfg.boxId)?.service?.transition === "verify") {
      return this.restoreSupervised(cfg.boxId, "The new SSH tunnel closed before verification.");
    }
    if (!this.live(rt, epoch) || !cfg.autoReconnect || rt.reconnectTimer) return;
    const delay = rt.backoffMs;
    rt.backoffMs = Math.min(rt.backoffMs * 2, MAX_BACKOFF_MS);
    this.log(`${cfg.boxId} reconnecting in ${Math.round(delay / 1000)}s`);
    rt.reconnectTimer = setTimeout(() => {
      rt.reconnectTimer = null;
      if (!this.live(rt, epoch)) return;
      if (cfg.service && this.lifecycleOperations.has(cfg.boxId)) {
        this.scheduleReconnect(cfg, rt, epoch);
        return;
      }
      const fresh = this.deps.db.getBoxConfig(cfg.boxId);
      if (fresh) void this.bootstrap(fresh, rt, epoch, rt.activeAdoptionEpoch); // same epoch — continuation of this attempt chain
    }, delay);
  }

  private setStatus(boxId: string, status: BoxStatus, error: string | null = null): void {
    const fallback = this.runtimes.get(boxId)?.fallback;
    this.deps.db.setBoxStatus(boxId, status, Date.now(), error,
      fallback ? fallback + " Using a connection-tied runner." : this.runtimes.get(boxId)?.serviceNotice);
    this.deps.hub.boxChanged(boxId);
  }

  private stopRuntime(boxId: string): Promise<void> {
    const rt = this.runtimes.get(boxId);
    if (!rt) return Promise.resolve();
    if (rt.trial) clearTimeout(rt.trial.timer);
    rt.trial = undefined;
    clearTimeout(rt.readiness?.regression?.timer);
    if (rt.readiness) clearTimeout(rt.readiness.timer);
    rt.readiness = undefined;
    clearTimeout(rt.disconnectedTimer);
    rt.epoch++; // supersede any in-flight attempt and pending reconnect timers
    rt.activeAdoptionEpoch = null;
    rt.activeCredentialId = null;
    rt.activeBinaryVerified = false;
    rt.activeBinarySha256 = null;
    if (rt.reconnectTimer) {
      clearTimeout(rt.reconnectTimer);
      rt.reconnectTimer = null;
    }
    let stopped = Promise.resolve();
    if (rt.child && !rt.child.killed) {
      try {
        if (rt.child.stdin) {
          // Keep the child and drain timer owned even when Remove drops its Machine runtime.
          stopped = stopAndWaitForManagedChild(rt.child, SSH_TEARDOWN_TIMEOUT_MS, rt.privateTunnel).catch(() => {
            this.log(JSON.stringify({ event: "ssh_runner_stop", boxId, outcome: "unacknowledged" }));
          });
        } else rt.child.kill();
      } catch {
        /* already gone */
      }
    }
    if (!this.pendingStops.has(boxId)) rt.child = null;
    this.teardownStops.add(stopped);
    void stopped.finally(() => this.teardownStops.delete(stopped));
    return stopped;
  }

  /** ssh argv for a one-shot remote command (no tunnel). `--` keeps the target out of options. */
  private sshArgs(cfg: BoxConfig, remoteCommand: string): string[] {
    return ["-p", String(cfg.sshPort), ...SSH_BASE_OPTS, "--", cfg.sshTarget, remoteCommand];
  }

  private detectTriple(cfg: BoxConfig): Promise<string> {
    return new Promise((resolve, reject) => {
      execFile("ssh", this.sshArgs(cfg, "uname -s -m"), { timeout: 20_000 }, (err, stdout, stderr) => {
        if (err) return reject(new Error(`ssh ${cfg.sshTarget}: ${(stderr || "").trim() || err.message}`));
        const triple = tripleFromUname(stdout);
        if (!triple) return reject(new Error(`unsupported remote platform: ${stdout.trim()}`));
        resolve(triple);
      });
    });
  }

  private async ensureBinary(
    cfg: BoxConfig,
    triple: string,
    rt: BoxRuntime,
    epoch: number,
    candidate?: PreparedRunnerUpdate,
  ): Promise<BinaryReadiness> {
    // A desktop restart may bring a different build. Reattach the previously
    // attested binary until the operator reviews that build or reconnects explicitly.
    const held = this.deps.db.desktopRunnerHold(cfg.boxId);
    if (held && !rt.reviewed && !candidate) {
      if (!/^[a-f0-9]{64}$/.test(held) || !binaryIsCurrent(cfg.deployedVersion, held.slice(0, 16)) || !await this.remoteRunnerMatches(cfg, held)) {
        throw new Error("Recheck the previous runner in Connections before reconnecting.");
      }
      return { kind: "verified", runnerPath: contentAddressedRunnerPath(held), sha256: held };
    }
    let local: ResolvedRunnerBinary;
    try {
      local = await this.deps.resolveBinary(triple);
    } catch (err) {
      if (rt.reviewed || candidate) throw err;
      // No local binary to deploy — fall back to whatever is already on the box (best effort; we
      // can't verify its launch-contract compatibility, but it beats failing the box outright).
      const existing = await this.probeRemoteRunner(cfg);
      if (existing) {
        this.log(`${cfg.boxId} no local runner binary; using the one already on the box (${existing})`);
        return { kind: "fallback", runnerPath: REMOTE_RUNNER_PATH, sha256: null };
      }
      throw err;
    }
    const reviewed = candidate ?? rt.reviewed;
    if (reviewed && (reviewed.triple !== triple || reviewed.sha256 !== local.sha256 || reviewed.source !== local.source)) {
      throw new Error("The runner build changed. Review the new update before deploying.");
    }
    const deployIdentity = binaryDeployIdentity(local);
    const runnerPath = contentAddressedRunnerPath(local.sha256);
    const recordDeployment = () => {
      if (candidate || !this.live(rt, epoch)) return;
      if (reviewed) this.deps.db.setReviewedBoxDeployment(cfg.boxId, local.sha256, Date.now());
      else if (!binaryIsCurrent(cfg.deployedVersion, deployIdentity)) {
        this.deps.db.setBoxDeployedVersion(cfg.boxId, deployIdentity, Date.now());
      }
    };
    if (await this.remoteRunnerMatches(cfg, local.sha256)) {
      recordDeployment();
      return { kind: "verified", runnerPath, sha256: local.sha256 };
    }
    if (!this.live(rt, epoch)) return { kind: "verified", runnerPath, sha256: local.sha256 };
    // Each full digest owns a distinct immutable destination. A superseded promotion for another
    // digest cannot overwrite it, while same-digest writers are byte-identical and independently
    // attested. The random staging suffix also prevents separate CPs/boxes sharing one SSH account
    // from interleaving their scp writes.
    const attemptId = randomUUID();
    const staged = stagedContentAddressedRunnerPath(local.sha256, attemptId);
    await this.runCmd("ssh", this.sshArgs(cfg, buildContentAddressedStageCommand(local.sha256)));
    await this.runCmd("scp", ["-P", String(cfg.sshPort), ...SSH_BASE_OPTS, "--", local.path, `${cfg.sshTarget}:${staged}`]);
    if (!this.live(rt, epoch)) return { kind: "verified", runnerPath, sha256: local.sha256 };
    await this.runCmd("ssh", this.sshArgs(cfg, buildContentAddressedPromoteCommand(local.sha256, attemptId)));
    if (!this.live(rt, epoch)) return { kind: "verified", runnerPath, sha256: local.sha256 };
    if (!await this.remoteRunnerMatches(cfg, local.sha256)) {
      throw new Error("the promoted managed runner failed remote SHA-256 attestation");
    }
    recordDeployment();
    return { kind: "verified", runnerPath, sha256: local.sha256 };
  }

  private async remoteRunnerMatches(cfg: BoxConfig, sha256: string): Promise<boolean> {
    try {
      await this.runCmd("ssh", this.sshArgs(cfg, buildContentAddressedAttestationCommand(sha256)));
      return true;
    } catch {
      return false;
    }
  }

  /** Write the registration token to a mode-600 file on the box over SSH stdin, so the secret
   * never appears in argv (the launch command references only the FILE path). */
  private deployTokenFile(cfg: BoxConfig, secret: RunnerCredentialSecret): Promise<void> {
    return this.runWithStdin(
      "ssh",
      this.sshArgs(cfg, buildTokenDeployCommand(secret.credential.credentialId)),
      secret.token,
    );
  }

  private probeRemoteRunner(cfg: BoxConfig): Promise<string | null> {
    return new Promise((resolve) => {
      execFile("ssh", this.sshArgs(cfg, `${REMOTE_RUNNER_PATH} --version`), { timeout: 20_000 }, (err, stdout) =>
        resolve(err ? null : stdout.trim() || "unknown"),
      );
    });
  }

  private runCmd(cmd: string, args: string[]): Promise<void> {
    return new Promise((resolve, reject) => {
      execFile(cmd, args, { timeout: 120_000 }, (err, _out, stderr) => {
        if (err) return reject(new Error(`${cmd} failed: ${(stderr || "").trim() || err.message}`));
        resolve();
      });
    });
  }

  private runWithStdin(cmd: string, args: string[], input: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const child = spawn(cmd, args, { stdio: ["pipe", "ignore", "pipe"], windowsHide: true });
      let stderr = "";
      let settled = false;
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        error ? reject(error) : resolve();
      };
      const timer = setTimeout(() => {
        try { child.kill(); } catch { /* process already exited */ }
        finish(new ServiceTransportError(`${cmd} timed out while deploying the runner credential`));
      }, 120_000);
      child.stderr?.on("data", (b: Buffer) => {
        stderr = (stderr + b.toString()).slice(-1000);
      });
      child.on("error", (e) => finish(new ServiceTransportError(`${cmd} failed: ${e.message}`)));
      child.on("exit", (code) => {
        const Failure = code === 255 || code === null ? ServiceTransportError : Error;
        finish(code === 0 ? undefined : new Failure(`${cmd} exited ${code}: ${stderr.trim()}`));
      });
      // SSH can exit before it reads stdin. Never let a broken pipe crash the
      // control plane, or treat a partial credential write as a successful copy.
      child.stdin?.on("error", () => finish(new ServiceTransportError("SSH closed during credential deployment.")));
      child.stdin?.end(input);
    });
  }
}
