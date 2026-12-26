import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import type { AgentDefinition } from "@wollipog/protocol";
import { fakeTarGz } from "../fixtures/antigravity/fake-release.js";
import { installationId, resolvedLaunchIdentity } from "./resolve.js";
import { NpmRecovery } from "./npm-recovery.js";
import { applyOrdinary, ordinaryAssessment } from "./ordinary-releases.js";
import { HarnessUpdater } from "./managed-harness.js";
import { discoverAgents } from "./discover.js";
import { detectAntigravityMusl } from "../antigravity-install.js";

const skip = !process.getuid?.() || !["darwin", "linux"].includes(process.platform)
  ? "Ordinary updates require an unprivileged Linux or macOS owner" : false;
const platform = process.platform + "-" + process.arch;
const claudePlatform = platform + (process.platform === "linux" && detectAntigravityMusl() ? "-musl" : "");
function cleanPolicy(t: TestContext) {
  for (const key of ["HOME", "WOLLIPOG_TEST_PROVIDER_BIN", "WOLLIPOG_HARNESS_RELEASES", "WOLLIPOG_HARNESS_UPDATE_PINNED",
    "WOLLIPOG_HARNESS_UPDATE_CHECKS", "CLAUDE_CODE_MAX_VERSION", "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC",
    "DISABLE_AUTOUPDATER", "CLAUDE_CODE_DISABLE_AUTO_UPDATE",
    ...Object.keys(process.env).filter(name => /^npm_config_(registry|userconfig|globalconfig)$/i.test(name))]) {
    const old = process.env[key];
    if (key !== "HOME") delete process.env[key];
    t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
  }
}
const sha = (data: string) => createHash("sha256").update(data).digest("hex");
const response = (body: unknown) => new Response(typeof body === "string" ? body : JSON.stringify(body));
function write(path: string, data: string) {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, data, { mode: 0o700 });
}

test("native Claude binds the source and existing file, rejects drift and validates rediscovery", { skip }, async t => {
  cleanPolicy(t);
  const home = realpathSync(mkdtempSync(join(tmpdir(), "vendor fixture ")));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const path = join(home, ".local/bin/claude");
  const versions = join(home, ".local/share/claude/versions");
  const version = "2.1.310", next = "2.1.311";
  write(join(versions, version), "old");
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  symlinkSync(join(versions, version), path);
  const launch = { command: path, args: [] };
  const input = { path, launch, manager: "claude_native" as const, version };
  let changed = false, corrupt = false;
  const rt = { home, fetch: async (url: string | URL | Request) => {
    assert.match(String(url), /^https:\/\/downloads\.claude\.ai\//);
    if (String(url).endsWith("/stable")) return response(next);
    if (String(url).endsWith("/claude")) return response(corrupt ? "bad" : "new");
    const current = String(url).includes(version);
    return response({ version: current ? version : next, platforms: { [claudePlatform]:
      { binary: "claude", checksum: sha(current ? "old" : changed ? "other" : "new") } } });
  } };
  const update = await ordinaryAssessment(input, true, rt);
  assert.ok(update?.offerId);
  assert.equal(update.latestKnownCompatibleVersion, undefined);
  assert.equal((await ordinaryAssessment(input, true, { home, fetch: async () => new Response(null, { status: 429 }) }))?.status, "check_failed");
  const agent = (): AgentDefinition => ({ ...launch, version, id: "claude-code", bin: "claude", name: "Claude", env: {},
    source: "discovered", context: { kind: "native" }, update,
    installation: { id: "fixture", path, via: "path", targetIdentity: resolvedLaunchIdentity({ path, launch, via: "path" }) } });
  const old = agent();
  const run = (allowed = true) => applyOrdinary(old, () => allowed, async () => true, () => [
    { ...agent(), version: next, claudeCode: { status: "unauthenticated" } as AgentDefinition["claudeCode"] },
  ], rt);
  changed = true;
  assert.equal(await run(), "stale");
  changed = false;
  corrupt = true;
  assert.equal(await run(), "stale");
  corrupt = false;
  assert.equal(await run(false), "stale");
  assert.equal(readFileSync(path, "utf8"), "old");
  assert.equal(await run(), "verified");
  assert.equal(readFileSync(path, "utf8"), "new");
  assert.equal(readFileSync(join(versions, version), "utf8"), "old");
  assert.equal(await ordinaryAssessment(input, true, rt), undefined);
});

test("native discovery and the update handler verify an ordinary signed-out Claude release on a connected runner", { skip }, async t => {
  cleanPolicy(t);
  const home = realpathSync(mkdtempSync(join(tmpdir(), "ordinary runner ")));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const bin = join(home, ".local/bin");
  const path = join(bin, "claude");
  const from = "2.9.0", to = "2.10.0";
  const script = (version: string) => `#!/bin/sh
case "$1" in
  --version) echo '${version} (Claude Code)' ;;
  --help) echo '  --input-format stream-json
  --output-format stream-json
  --permission-mode acceptEdits' ;;
  auth) echo '{"loggedIn":false}' ;;
esac
`;
  const original = join(home, ".local/share/claude/versions", from);
  write(original, script(from));
  mkdirSync(bin, { mode: 0o700 });
  symlinkSync(original, path);
  process.env.HOME = home;
  process.env.WOLLIPOG_TEST_PROVIDER_BIN = bin;
  let downloads = 0;
  const realNow = Date.now;
  let elapsed = 0;
  t.mock.method(Date, "now", () => realNow() + elapsed);
  t.mock.method(globalThis, "fetch", async (url: string) => {
    assert.ok(url.startsWith("https://downloads.claude.ai/claude-code-releases/"));
    if (url.endsWith("/stable")) return response(to);
    if (url.endsWith("/claude")) {
      downloads++;
      elapsed += downloads === 1 ? 331_000 : 230_000;
      return response(script(to));
    }
    const version = url.includes(from) ? from : to;
    return response({ version, platforms: { [claudePlatform]: { binary: "claude", checksum: sha(script(version)) } } });
  });
  const authorize = async (agent: AgentDefinition) => {
    assert.equal(agent.command, path);
    return { env: { HOME: home }, settle: async (proofs: Promise<boolean>[]) => { await Promise.all(proofs); } };
  };
  const discover = () => discoverAgents({ authorize, authorizeLaunchHome: authorize });
  let agents = await discover();
  const current = agents.find(a => a.command === path)!;
  assert.equal(current.update?.releaseManager, "claude_native");
  assert.ok(current.update?.offerId);
  const msg = { type: "update_harness" as const, runnerId: "ssh-fixture", requestId: "activate", agentId: current.id,
    installationId: current.installation!.id, offerId: current.update.offerId };
  const updater = new HarnessUpdater();
  const run = (supported: boolean) => updater.apply(msg, () => agents, () => true,
    async () => { agents = await discover(); return true; }, supported);
  assert.equal(await run(false), "stale");
  elapsed = 601_000;
  assert.equal(await run(true), "stale", "reject an old offer before downloading");
  assert.equal(downloads, 0);
  elapsed = 0;
  assert.equal(await run(true), "stale", "a fresh offer cannot authorize an unbounded transfer");
  assert.equal(readFileSync(path, "utf8"), script(from));
  elapsed = 400_000;
  const first = run(true);
  assert.equal(await run(true), "busy");
  assert.equal(await first, "verified");
  assert.equal(downloads, 2, "a fresh offer can cross its original freshness window while downloading");
  assert.equal(agents.find(a => a.command === path)?.version, to);
  assert.equal(await run(true), "stale");
});

test("Codex uses only the selected npm prefix, locks both offline packages and never runs lifecycle scripts", { skip }, async t => {
  cleanPolicy(t);
  const home = realpathSync(mkdtempSync(join(tmpdir(), "npm fixture ")));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const prefix = join(home, ".nvm/versions/node/v24.0.0");
  const path = join(prefix, "bin/codex");
  const root = join(prefix, "lib/node_modules/@openai/codex");
  const version = "0.170.0", next = "0.171.0";
  const alias = "@openai/codex-" + platform;
  const binary = "vendor/" + (process.arch === "arm64" ? "aarch64" : "x86_64") +
    (process.platform === "darwin" ? "-apple-darwin" : "-unknown-linux-musl") + "/bin/codex";
  const pkg = (v: string) => ({ name: "@openai/codex", version: v, bin: { codex: "bin/codex.js" },
    optionalDependencies: { [alias]: "npm:@openai/codex@" + v + "-" + platform }, scripts: { postinstall: "exit 1" } });
  const native = (v: string) => ({ name: "@openai/codex", version: v + "-" + platform, os: [process.platform], cpu: [process.arch] });
  write(join(root, "bin/codex.js"), "old");
  write(join(root, "package.json"), JSON.stringify(pkg(version)));
  write(join(root, "node_modules", alias, "package.json"), JSON.stringify(native(version)));
  write(join(root, "node_modules", alias, binary), "old binary");
  const node = join(prefix, "bin/node");
  // Use the toolchain's npm on synthetic, offline tarballs in a disposable HOME.
  const cli = join(dirname(process.execPath), "../lib/node_modules/npm/bin/npm-cli.js");
  if (!existsSync(cli)) return t.skip("No adjacent npm distribution");
  write(node, "#!/bin/sh\nexec " + JSON.stringify(process.execPath) + ' "$@"\n');
  const npm = join(prefix, "lib/node_modules/npm/bin/npm-cli.js");
  write(npm, "require(" + JSON.stringify(cli) + ")");
  symlinkSync(npm, join(prefix, "bin/npm"));
  symlinkSync("../lib/node_modules/@openai/codex/bin/codex.js", path);
  const launch = { command: node, args: [path] };
  const input = { path, launch, version, manager: "codex_npm" as const };
  const registry = new Map<string, () => Response>();
  const offer = (release: string) => [pkg(release), native(release)].forEach(data => {
    const archive = fakeTarGz([{ name: "package/package.json", content: JSON.stringify(data) },
      { name: "package/bin/codex.js", content: "new" }, { name: "package/" + binary, content: "new binary" }]);
    const dist = { tarball: "https://registry.npmjs.org/@openai/codex/-/codex-" + data.version + ".tgz",
      integrity: "sha512-" + createHash("sha512").update(archive).digest("base64") };
    registry.set("https://registry.npmjs.org/@openai%2fcodex/" + (data.version === release ? "latest" : data.version),
      () => response({ ...data, dist }));
    registry.set(dist.tarball, () => new Response(new Uint8Array(archive)));
  });
  offer(next);
  const rt = { home, fetch: async (url: string | URL | Request) => registry.get(String(url))!() };
  const update = await ordinaryAssessment(input, true, rt);
  assert.ok(update?.offerId);
  const agent = (): AgentDefinition => ({ ...launch, version, id: "remote-codex", bin: "codex", name: "Codex", env: {},
    source: "discovered", context: { kind: "native" }, update, installation: { id: installationId({ kind: "native" }, input), path, via: "version-manager",
      targetIdentity: resolvedLaunchIdentity({ path, launch, via: "version-manager" }) } });
  const old = agent();
  const competing = join(home, ".nvm/versions/node/v22.0.0/bin/codex");
  write(competing, "competing");
  const unrelated = join(dirname(root), ".codex-backup-other");
  write(join(unrelated, "preserve"), "independent");
  const machine = { dataDir: home, runnerId: "remote", ownerHash: "owner", log: () => {} };
  const recovery = new NpmRecovery(machine, home);
  let idle = true;
  const busy = await applyOrdinary(old, () => idle, async () => false, () => [], {
    home, fetch: async url => {
      if (String(url).endsWith(".tgz")) idle = false;
      return rt.fetch(url);
    },
  }, recovery);
  assert.equal(busy, "stale");
  assert.equal(readFileSync(path, "utf8"), "old");
  const interrupted = new NpmRecovery(machine, home, point => {
    if (point === "backed-up") throw new Error("interrupted");
  });
  assert.equal(await applyOrdinary(old, () => true, async () => false, () => [], rt, interrupted), "failed");
  assert.equal(existsSync(path), false);
  const verify = await recovery.beforeDiscovery(() => true);
  assert.equal(readFileSync(path, "utf8"), "old");
  verify([{ ...agent(), codexAppServer: { status: "supported" } as AgentDefinition["codexAppServer"] }]);
  assert.equal(recovery.pending, false);
  const result = await applyOrdinary(old, () => true, async () => true, () => [
    { ...agent(), version: next, codexAppServer: { status: "supported" } as AgentDefinition["codexAppServer"] },
  ], rt, recovery);
  assert.equal(result, "verified");
  assert.deepEqual(readdirSync(dirname(root)).filter(name => name.startsWith(".codex-backup-")), [".codex-backup-other"]);
  assert.equal(readFileSync(competing, "utf8"), "competing");
  assert.equal(readFileSync(join(root, "node_modules", alias, binary), "utf8"), "new binary");
  assert.equal(readFileSync(path, "utf8"), "new");
  assert.equal(await ordinaryAssessment(input, true, rt), undefined);

  offer("0.172.0");
  const incompatible = await ordinaryAssessment({ ...input, version: next }, true, rt);
  assert.equal(await applyOrdinary({ ...agent(), version: next, update: incompatible }, () => true, async () => true,
    () => [{ ...agent(), version: "0.172.0", codexAppServer: { status: "unsupported" } as AgentDefinition["codexAppServer"] }],
    rt, recovery), "unverified");
  assert.equal(recovery.pending, false);
  const backups = () => readdirSync(dirname(root)).filter(name => name.startsWith(".codex-backup-"));
  const preserved = backups();
  assert.equal(preserved.length, 2);
  offer("0.173.0");
  const repair = await ordinaryAssessment({ ...input, version: "0.172.0" }, false, rt);
  assert.equal(await applyOrdinary({ ...agent(), version: "0.172.0", update: repair }, () => true, async () => true,
    () => [{ ...agent(), version: "0.173.0", codexAppServer: { status: "supported" } as AgentDefinition["codexAppServer"] }],
    rt, recovery), "verified");
  assert.deepEqual(backups(), preserved);
});
