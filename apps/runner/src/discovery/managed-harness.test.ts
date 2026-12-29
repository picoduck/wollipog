import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { AgentDefinition, UpdateHarnessMessage } from "@wollipog/protocol";
import { resolvedLaunchIdentity } from "./resolve.js";
import { discoverAgents } from "./discover.js";
import { HarnessUpdater } from "./managed-harness.js";
import { checkHarnessUpdate } from "./harness-updates.js";

const sha = (value: string) => createHash("sha256").update(value).digest("hex");
for (const harness of ["codex", "claude"]) test("activate only the exact approved " + harness + " release", {
  skip: !process.getuid?.(),
}, async t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "managed harness-")));
  const old = process.env.WOLLIPOG_HARNESS_RELEASES;
  const pins = process.env.WOLLIPOG_HARNESS_UPDATE_PINNED;
  t.after(() => {
    rmSync(dir, { recursive: true, force: true });
    if (old === undefined) delete process.env.WOLLIPOG_HARNESS_RELEASES;
    else process.env.WOLLIPOG_HARNESS_RELEASES = old;
    if (pins === undefined) delete process.env.WOLLIPOG_HARNESS_UPDATE_PINNED;
    else process.env.WOLLIPOG_HARNESS_UPDATE_PINNED = pins;
  });
  delete process.env.WOLLIPOG_HARNESS_UPDATE_PINNED;
  const path = join(dir, harness);
  const from = "2.9.0", to = "2.10.0";
  const policy = { path, platform: process.platform, arch: process.arch, from, to,
    currentSha256: sha(from), nextSha256: sha(to) };
  process.env.WOLLIPOG_HARNESS_RELEASES = JSON.stringify([policy]);
  for (const version of [from, to]) writeFileSync(path + "-" + version, version, { mode: 0o700 });
  symlinkSync(harness + "-" + from, path);
  const binary = { path, via: "path" as const, launch: { command: path, args: [] } };
  async function discover(): Promise<AgentDefinition> {
    const version = readFileSync(path, "utf8");
    return { id: harness, name: harness, bin: harness, ...binary.launch, env: {}, source: "discovered",
      context: { kind: "native" }, version,
      installation: { id: "first", path, via: "path", targetIdentity: resolvedLaunchIdentity(binary) },
      update: await checkHarnessUpdate(harness as "codex" | "claude", binary, { kind: "native" }, version, true) };
  }
  process.env.WOLLIPOG_HARNESS_RELEASES = JSON.stringify([{ ...policy, nextSha256: sha("different") }]);
  assert.equal((await discover()).update?.status, "check_failed");
  process.env.WOLLIPOG_HARNESS_RELEASES = JSON.stringify([policy]);
  let agent = await discover();
  const updater = new HarnessUpdater();
  const msg: UpdateHarnessMessage = { type: "update_harness", runnerId: "remote", requestId: "fixture",
    agentId: harness, installationId: "first", offerId: agent.update!.offerId! };
  assert.ok(msg.offerId);
  const agents = () => [{ ...agent, id: "other", installation: { ...agent.installation!, id: "second" } }, agent];
  const refresh = async () => { agent = await discover(); return true; };
  const idle = () => true;
  assert.equal(await updater.apply({ ...msg, installationId: "second" }, agents, idle, refresh), "stale");
  assert.equal(await updater.apply(msg, agents, () => false, refresh), "busy");
  let checks = 0;
  assert.equal(await updater.apply(msg, agents, () => ++checks === 1, refresh), "busy");
  process.env.WOLLIPOG_HARNESS_UPDATE_PINNED = harness;
  assert.equal(await updater.apply(msg, agents, idle, refresh), "stale");
  delete process.env.WOLLIPOG_HARNESS_UPDATE_PINNED;
  assert.equal(await updater.apply(msg, agents, idle, refresh, true, async () => false), "busy");
  let busy = false;
  assert.equal(await updater.apply(msg, agents, () => !busy, refresh, true, async () => {
    busy = true;
    return true;
  }), "busy");
  assert.equal(await updater.apply(msg, agents, idle, refresh, true, async () => {
    process.env.WOLLIPOG_HARNESS_UPDATE_PINNED = harness;
    return true;
  }), "stale");
  delete process.env.WOLLIPOG_HARNESS_UPDATE_PINNED;
  assert.equal(await updater.apply(msg, agents, idle, refresh, true, async () => {
    process.env.WOLLIPOG_HARNESS_RELEASES = "[]";
    return true;
  }), "stale");
  process.env.WOLLIPOG_HARNESS_RELEASES = JSON.stringify([policy]);
  assert.equal(readFileSync(path, "utf8"), from);
  const first = updater.apply(msg, agents, idle, harness === "claude" ? async () => false : refresh,
    true, async () => true);
  assert.equal(await updater.apply(msg, agents, idle, refresh), "busy");
  assert.equal(await first, harness === "claude" ? "unverified" : "verified");
  const unsupported = await checkHarnessUpdate(harness as "codex" | "claude", binary, { kind: "native" }, to, false);
  assert.equal(unsupported.status, "check_failed");
  assert.equal(readFileSync(path, "utf8"), to);
  assert.equal(readFileSync(path + "-" + from, "utf8"), from);
  assert.equal(await updater.apply(msg, agents, idle, refresh), "stale");
});

test("signed-out Claude verifies through native discovery without becoming launchable", {
  skip: !process.getuid?.(),
}, async t => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "signed-out claude-")));
  const path = join(dir, "claude");
  const from = "2.9.0", to = "2.10.0";
  const stage = (version: string) => {
    const script = `#!/bin/sh
case "$1" in
  --version) echo '${version} (Claude Code)' ;;
  --help) echo '  --input-format stream-json
  --output-format stream-json
  --permission-mode acceptEdits' ;;
  auth) echo '{"loggedIn":false}' ;;
esac
`;
    writeFileSync(path + "-" + version, script, { mode: 0o700 });
    return sha(script);
  };
  const original = process.env;
  t.after(() => {
    process.env = original;
    rmSync(dir, { recursive: true, force: true });
  });
  process.env = { ...original, WOLLIPOG_TEST_PROVIDER_BIN: dir,
    WOLLIPOG_HARNESS_RELEASES: JSON.stringify([{ path, from, to, platform: process.platform, arch: process.arch,
      currentSha256: stage(from), nextSha256: stage(to) }]) };
  delete process.env.WOLLIPOG_HARNESS_UPDATE_PINNED;
  delete process.env.WOLLIPOG_HARNESS_UPDATE_CHECKS;
  symlinkSync("claude-" + from, path);
  const authorize = async (agent: AgentDefinition) => {
    assert.equal(agent.command, path);
    return { env: { HOME: dir }, settle: async (proofs: Promise<boolean>[]) => { await Promise.all(proofs); } };
  };
  const discover = () => discoverAgents({ authorize, authorizeLaunchHome: authorize });
  let agents = await discover();
  const current = agents.find(a => a.command === path)!;
  assert.equal(current.claudeCode?.status, "unauthenticated");
  assert.ok(current.update?.offerId);
  const result = await new HarnessUpdater().apply({
    type: "update_harness", runnerId: "fixture", requestId: "activate", agentId: current.id,
    installationId: current.installation!.id, offerId: current.update.offerId,
  }, () => agents, () => true, async () => { agents = await discover(); return true; });
  assert.equal(result, "verified");
  const fresh = agents.find(a => a.command === path)!;
  assert.equal(fresh.version, to);
  assert.equal(fresh.update?.status, "up_to_date");
  assert.equal(fresh.claudeCode?.status, "unauthenticated");
  assert.equal(fresh.available, false);
});
