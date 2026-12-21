/** Only the native Claude launcher and npm's global Codex shim have a write path here.
 * The operator selects an opaque offer. All paths, URLs and process arguments come from
 * runner-side layout checks and fixed vendor origins. Never run a vendor installer. */
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readFileSync,
  readlinkSync, realpathSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import type { AgentDefinition, HarnessUpdateAssessment, HarnessUpdateResultMessage } from "@wollipog/protocol";
import { CLAUDE_CONTROL_CONTRACT_MIN_VERSION, claudeVersionAtLeast } from "./claude-code.js";
import { versionAtLeast } from "./codex-app-server.js";
import { detectAntigravityMusl } from "../antigravity-install.js";
import { executableTargetIdentity, launchTargetStillMatches, type ResolvedLaunch } from "./resolve.js";

const CLAUDE = "https://downloads.claude.ai/claude-code-releases";
const NPM = "https://registry.npmjs.org/@openai%2fcodex/";
const DOWNLOAD_MS = 240_000;
const stable = (x: unknown): x is string => typeof x === "string" && /^(?:0|[1-9]\d{0,7})(?:\.(?:0|[1-9]\d{0,7})){2}$/.test(x);
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
type Manager = NonNullable<HarnessUpdateAssessment["releaseManager"]>;
type Runtime = { home: string; fetch: typeof fetch };
const runtime = (): Runtime => ({ home: homedir(), fetch: globalThis.fetch });
type Installation = { path: string; launch: ResolvedLaunch; version: string; manager: Manager };

function owned(path: string, directory = false) {
  const stat = lstatSync(path);
  if (stat.uid !== process.getuid?.() || (stat.mode & 0o6022) ||
      (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1)) throw new Error("Unsafe installation");
  return stat;
}

function directories(home: string, path: string) {
  if (!path.startsWith(home + "/") || realpathSync(path) !== path) throw new Error("Untrusted directory");
  for (let dir = path; ; dir = dirname(dir)) {
    owned(dir, true);
    if (dir === home) break;
  }
}

function packageInfo(root: string) {
  const path = join(root, "package.json");
  if (owned(path).size > 256_000) throw new Error("Unexpected package");
  return JSON.parse(readFileSync(path, "utf8"));
}

function codexBinary(home: string, native: string) {
  const triple = (process.arch === "arm64" ? "aarch64" : "x86_64") +
    (process.platform === "darwin" ? "-apple-darwin" : "-unknown-linux-musl");
  const root = join(native, "vendor", triple);
  const binary = join(root, existsSync(join(root, "bin/codex")) ? "bin" : "codex", "codex");
  directories(home, dirname(binary));
  if (!(owned(binary).mode & 0o100)) throw new Error("Missing Codex executable");
  return binary;
}

function identify(input: Installation, home: string) {
  const { path, launch, version, manager } = input;
  if (!process.getuid?.() || !stable(version) || !["linux", "darwin"].includes(process.platform) ||
      !["arm64", "x64"].includes(process.arch) || !lstatSync(path).isSymbolicLink() ||
      lstatSync(path).uid !== process.getuid()) return;
  const bin = dirname(path);
  directories(home, bin);
  const target = realpathSync(path);
  directories(home, dirname(target));
  owned(target);
  const identity = executableTargetIdentity(target);
  if (!identity) return;
  const platform = process.platform + "-" + process.arch;
  if (manager === "claude_native") {
    if (path !== join(home, ".local/bin/claude") || launch.command !== path || launch.args.length ||
        target !== join(home, ".local/share/claude/versions", version) ||
        readlinkSync(path) !== target || process.env.CLAUDE_CODE_MAX_VERSION || process.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC ||
        process.env.DISABLE_AUTOUPDATER || process.env.CLAUDE_CODE_DISABLE_AUTO_UPDATE) return;
    const suffix = process.platform === "linux" && detectAntigravityMusl() ? "-musl" : "";
    return { manager, path, target, identity, platform: platform + suffix, version, root: dirname(target) } as const;
  }
  const prefix = dirname(bin);
  if (!/^\/(?:\.nvm\/versions\/node\/v\d+\.\d+\.\d+|\.local\/share\/fnm\/node-versions\/v\d+\.\d+\.\d+\/installation)$/.test(prefix.slice(home.length))) return;
  const root = join(prefix, "lib/node_modules/@openai/codex");
  const node = join(bin, "node");
  const npm = join(prefix, "lib/node_modules/npm/bin/npm-cli.js");
  if (path !== join(bin, "codex") || launch.command !== node || launch.args.length !== 1 || launch.args[0] !== path ||
      target !== join(root, "bin/codex.js") || ![target, "../lib/node_modules/@openai/codex/bin/codex.js"].includes(readlinkSync(path)) ||
      realpathSync(join(bin, "npm")) !== npm ||
      existsSync(join(home, ".npmrc")) || existsSync(join(prefix, "etc/npmrc")) ||
      Object.keys(process.env).some(key => /^npm_config_(registry|userconfig|globalconfig)$/i.test(key))) return;
  directories(home, dirname(npm));
  owned(node);
  owned(npm);
  const pkg = packageInfo(root);
  const alias = "@openai/codex-" + platform;
  const native = join(root, "node_modules", alias);
  directories(home, native);
  const arch = packageInfo(native);
  if (pkg.name !== "@openai/codex" || pkg.version !== version || pkg.bin?.codex !== "bin/codex.js" ||
      pkg.optionalDependencies?.[alias] !== "npm:@openai/codex@" + version + "-" + platform ||
      arch.name !== pkg.name || arch.version !== version + "-" + platform) return;
  const binary = codexBinary(home, native);
  return { manager, path, target, identity, version, platform, root, node, npm, alias,
    runtime: [executableTargetIdentity(node), executableTargetIdentity(npm), executableTargetIdentity(binary), hash(pkg), hash(arch)] } as const;
}

type Layout = NonNullable<ReturnType<typeof identify>>;

async function* read(runtime: Runtime, url: string, limit: number, timeout: number) {
  const response = await runtime.fetch(url, { redirect: "error", signal: AbortSignal.timeout(timeout), credentials: "omit" });
  if (!response.ok || !response.body || response.redirected) throw new Error("Release unavailable");
  const reader = response.body.getReader();
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      limit -= value.length;
      if (limit < 0) throw new Error("Release too large");
      yield value;
    }
  } finally { await reader.cancel().catch(() => {}); }
}

async function metadata(runtime: Runtime, url: string) {
  const chunks: Uint8Array[] = [];
  for await (const chunk of read(runtime, url, 256_000, 6_000)) chunks.push(chunk);
  return Buffer.concat(chunks).toString("utf8").trim();
}

async function manifest(runtime: Runtime, version: string, platform: string) {
  const data = JSON.parse(await metadata(runtime, CLAUDE + "/" + version + "/manifest.json"));
  const file = data.platforms?.[platform];
  if (data.version !== version || file?.binary !== "claude" || typeof file.checksum !== "string" ||
      !/^[a-f0-9]{64}$/.test(file.checksum)) throw new Error("Unknown Claude release");
  return file.checksum as string;
}

function npmAsset(pkg: any, version: string) {
  const url = "https://registry.npmjs.org/@openai/codex/-/codex-" + version + ".tgz";
  if (pkg.name !== "@openai/codex" || pkg.version !== version || pkg.dist?.tarball !== url ||
      typeof pkg.dist.integrity !== "string" || !/^sha512-[A-Za-z0-9+/]{86}==$/.test(pkg.dist.integrity)) throw new Error("Unknown npm release");
  return { version, url, integrity: pkg.dist.integrity as string };
}

async function resolve(layout: Layout, runtime: Runtime) {
  if (layout.manager === "claude_native") {
    const to = await metadata(runtime, CLAUDE + "/stable");
    if (!stable(to) || !claudeVersionAtLeast(to, CLAUDE_CONTROL_CONTRACT_MIN_VERSION)) throw new Error("Unknown channel");
    const [fromDigest, digest] = await Promise.all([manifest(runtime, layout.version, layout.platform), manifest(runtime, to, layout.platform)]);
    return { manager: layout.manager, to, fromDigest, digest, url: CLAUDE + "/" + to + "/" + layout.platform + "/claude" };
  }
  const pkg = JSON.parse(await metadata(runtime, NPM + "latest"));
  const to: unknown = pkg.version;
  if (!stable(to)) throw new Error("Invalid release");
  const native = to + "-" + layout.platform;
  if (!versionAtLeast(to) || pkg.bin?.codex !== "bin/codex.js" ||
      pkg.optionalDependencies?.[layout.alias] !== "npm:@openai/codex@" + native) throw new Error("Unknown platform package");
  const arch = JSON.parse(await metadata(runtime, NPM + native));
  if (arch.os?.[0] !== process.platform || arch.cpu?.[0] !== process.arch) throw new Error("Wrong platform");
  return { manager: layout.manager, to, main: npmAsset(pkg, to), arch: npmAsset(arch, native) };
}

export async function ordinaryAssessment(input: Installation, compatible: boolean, rt = runtime()): Promise<HarnessUpdateAssessment | undefined> {
  let layout;
  try { layout = identify(input, rt.home); } catch { return; }
  if (!layout) return;
  const base = { installedVersion: input.version, checkedAt: Date.now(), channel: "stable" as const,
    evidenceSource: input.manager === "claude_native" ? "Anthropic stable manifest" : "npm registry · @openai/codex (latest)",
    managedExternally: false, releaseManager: input.manager };
  try {
    const release = await resolve(layout, rt);
    const newer = !versionAtLeast(input.version, release.to);
    return { ...base, latestPublishedVersion: release.to,
      latestKnownCompatibleVersion: compatible && !newer ? input.version : undefined,
      ...(newer ? { status: "update_available", offerId: hash([layout, release]),
        guidance: "Finish all sessions first. Wollipog verifies the download and checks compatibility through rediscovery." }
        : { status: "up_to_date", guidance: "No newer stable release was found for this installation." }) };
  } catch {
    return { ...base, status: "check_failed", guidance: "Check access to the release source on this Machine, then choose Check Again." };
  }
}

type Release = Awaited<ReturnType<typeof resolve>>;

async function fileSha(path: string) {
  const sha = createHash("sha256");
  for await (const bytes of createReadStream(path)) sha.update(bytes);
  return sha.digest("hex");
}

async function stageNpm(layout: Extract<Layout, {manager: "codex_npm"}>, release: Extract<Release, {manager: "codex_npm"}>, dir: string, rt: Runtime, unchanged: () => boolean) {
  // A private, offline npm project with just the two exact tarballs. Never run a package
  // script or write npm configuration, the user's cache or the live global prefix.
  const dependencies: Record<string, string> = {};
  const deadline = Date.now() + DOWNLOAD_MS;
  const packages: Record<string, unknown> = { "": { dependencies } };
  for (const [name, asset] of [["@openai/codex", release.main], [layout.alias, release.arch]] as const) {
    const filename = "codex-" + asset.version + ".tgz";
    const path = join(dir, filename);
    await pipeline(read(rt, asset.url, 512 * 1024 * 1024, Math.max(1, deadline - Date.now())), createWriteStream(path, { flags: "wx", mode: 0o600 }));
    const sha = createHash("sha512");
    for await (const chunk of createReadStream(path)) sha.update(chunk);
    if ("sha512-" + sha.digest("base64") !== asset.integrity) throw new Error("Package changed");
    dependencies[name] = "file:" + filename;
    packages["node_modules/" + name] = { name: "@openai/codex", version: asset.version, resolved: "file:" + filename, integrity: asset.integrity };
  }
  writeFileSync(join(dir, "package.json"), JSON.stringify({ private: true, dependencies }));
  writeFileSync(join(dir, "package-lock.json"), JSON.stringify({ lockfileVersion: 3, packages }));
  // Restrict only this subprocess's new files. The runner's umask may allow group writes.
  if (!unchanged()) return;
  await promisify(execFile)(layout.node, ["-e", "process.umask(0o077); require(process.argv[1])", layout.npm,
    "ci", "--offline", "--ignore-scripts", "--no-audit",
    "--no-fund", "--no-bin-links", "--prefix", dir, "--cache", join(dir, "cache")], {
    cwd: dir, timeout: 45_000, maxBuffer: 64_000, env: { HOME: dir, PATH: dirname(layout.node), TMPDIR: dir },
  });
  const staged = join(dir, "node_modules/@openai/codex");
  const native = join(dir, "node_modules", layout.alias);
  directories(dir, join(staged, "bin"));
  directories(dir, native);
  const main = packageInfo(staged);
  const arch = packageInfo(native);
  const binary = codexBinary(dir, native);
  if (main.name !== "@openai/codex" || main.version !== release.to || main.bin?.codex !== "bin/codex.js" ||
      main.optionalDependencies?.[layout.alias] !== "npm:@openai/codex@" + release.arch.version ||
      arch.name !== main.name || arch.version !== release.arch.version ||
      !(owned(join(staged, "bin/codex.js")).mode & 0o100)) throw new Error("Invalid npm staging");
  const nested = join(staged, "node_modules", layout.alias);
  mkdirSync(dirname(nested), { recursive: true, mode: 0o700 });
  renameSync(native, nested);
  return { staged, digests: await Promise.all([fileSha(join(staged, "bin/codex.js")), fileSha(nested + binary.slice(native.length))]) };
}

type Outcome = HarnessUpdateResultMessage["outcome"];

export async function applyOrdinary(agent: AgentDefinition, valid: () => boolean, rediscover: () => Promise<boolean>,
  agents: () => readonly AgentDefinition[], rt = runtime()): Promise<Outcome> {
  const { installation, update, version } = agent;
  if (!installation?.targetIdentity || !update?.releaseManager || !version || !update.offerId) return "stale";
  const input = { path: installation.path, version, launch: agent, manager: update.releaseManager };
  const layout = identify(input, rt.home);
  if (!layout) return "stale";
  const release = await resolve(layout, rt);
  if (update.latestPublishedVersion !== release.to || versionAtLeast(version, release.to) ||
      hash([layout, release]) !== update.offerId || !valid()) return "stale";
  const dir = mkdtempSync(join(dirname(layout.root), ".wollipog-release-"));
  let switched = false;
  const unchanged = () => {
    try { return valid() && hash(identify(input, rt.home)) === hash(layout); }
    catch { return false; }
  };
  let npmDigests: string[] | undefined;
  let backup: { path: string; dev: number; ino: number } | undefined;
  try {
    if (release.manager === "claude_native" && layout.manager === "claude_native") {
      if (await fileSha(layout.target) !== release.fromDigest) return "stale";
      const staged = join(dir, "claude");
      await pipeline(read(rt, release.url, 512 * 1024 * 1024, DOWNLOAD_MS), createWriteStream(staged, { flags: "wx", mode: 0o700 }));
      if (await fileSha(staged) !== release.digest || !unchanged()) return "stale";
      const next = join(layout.root, release.to);
      if (existsSync(next)) {
        if (!(owned(next).mode & 0o100) || await fileSha(next) !== release.digest || !unchanged()) return "stale";
      } else {
        linkSync(staged, next);
        unlinkSync(staged);
      }
      const link = join(dirname(layout.path), ".claude-" + randomUUID());
      symlinkSync(next, link);
      try { renameSync(link, layout.path); } catch (error) { unlinkSync(link); throw error; }
    } else if (release.manager === "codex_npm" && layout.manager === "codex_npm") {
      const result = await stageNpm(layout, release, dir, rt, unchanged);
      if (!result || !unchanged()) return "stale";
      const { staged, digests } = result;
      npmDigests = digests;
      const previous = join(dirname(layout.root), ".codex-backup-" + randomUUID());
      const { dev, ino } = owned(layout.root, true);
      backup = { path: previous, dev, ino };
      renameSync(layout.root, previous);
      try { renameSync(staged, layout.root); }
      catch (error) { renameSync(previous, layout.root); throw error; }
    } else return "stale";
    switched = true;
    const fresh = await rediscover() && agents().find(a => a.installation?.id === installation.id && a.installation.path === layout.path);
    if (!fresh || fresh.version !== release.to || !fresh.installation?.targetIdentity ||
        !launchTargetStillMatches(fresh, { kind: "native" }, fresh.installation.targetIdentity)) return "unverified";
    const after = identify({ ...input, version: release.to, launch: fresh }, rt.home);
    if (after?.manager === "claude_native" && release.manager === "claude_native") {
      return (fresh.claudeCode?.status === "ready" || fresh.claudeCode?.status === "unauthenticated") &&
        await fileSha(after.target) === release.digest ? "verified" : "unverified";
    }
    if (after?.manager !== "codex_npm" || !npmDigests || fresh.codexAppServer?.status !== "supported") return "unverified";
    const binary = codexBinary(rt.home, join(after.root, "node_modules", after.alias));
    if (await fileSha(after.target) !== npmDigests[0] || await fileSha(binary) !== npmDigests[1]) return "unverified";
    // Only retire the directory we moved in this operation, after verified rediscovery.
    // Never sweep by name. Retain interrupted or unverified backups for recovery.
    if (backup) try {
      directories(rt.home, backup.path);
      const stat = lstatSync(backup.path);
      if (stat.dev === backup.dev && stat.ino === backup.ino) await rm(backup.path, { recursive: true });
    } catch { /* A retained backup does not invalidate a verified activation. */ }
    return "verified";
  } catch {
    return switched ? "unverified" : "failed";
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}
