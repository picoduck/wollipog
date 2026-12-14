import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentDefinition } from "@wollipog/protocol";
import { adoptMachineSkill, type SkillAdoptionOptions } from "./skill-adoption.js";
import { listSkillAdoptionRecoveryWithWsl, restoreSkillAdoptionRecovery, restoreSkillAdoptionRecoveryWithWsl } from "./skill-adoption-recovery.js";
import { MachineSkillSnapshots } from "./skill-snapshots.js";
import { cacheSkillSyncEntry, reconcileSkills } from "./skills.js";

const linux = { skip: process.platform !== "linux" };
const agents: AgentDefinition[] = [
  { id: "codex", name: "Codex", command: "codex", args: [], env: {}, driver: "codex" },
];

function fixture(t: TestContext) {
  const root = fs.mkdtempSync(join(tmpdir(), "skill-adoption-recovery-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  const dataDir = join(root, "data");
  const parent = join(home, ".codex/skills");
  const source = join(parent, "alpha");
  fs.mkdirSync(source, { recursive: true });
  fs.mkdirSync(dataDir);
  fs.writeFileSync(join(source, "SKILL.md"), "---\nname: alpha\n---\nOriginal instructions");
  fs.writeFileSync(join(source, "payload"), "original bytes");
  const snapshots = new MachineSkillSnapshots({ home, agents: () => agents });
  const list = { type: "skill_snapshot" as const, operation: "list" as const,
    runnerId: "runner", requestId: "list" };
  const candidate = snapshots.handle(list).candidates![0]!;
  const snapshot = snapshots.handle({ ...list, operation: "read", candidateId: candidate.id }).snapshot!;
  const entry = { name: "alpha", versionDigest: snapshot.digest, files: snapshot.files,
    targets: [{ agentId: "codex", invocation: "agent" as const }] };
  cacheSkillSyncEntry(dataDir, agents, entry);
  const options: SkillAdoptionOptions = { home, dataDir, agents, candidate, digest: snapshot.digest,
    acquireProviderHomeLease: () => undefined, assertAuthorized: () => undefined };
  const recovery = (operationId: string, checkpoint?: (stage: string) => void) =>
    restoreSkillAdoptionRecovery({ home, dataDir, agents, operationId,
      acquireProviderHomeLease: () => undefined, checkpoint });
  return { home, dataDir, parent, source, options, recovery, entry };
}

async function adoptAndReroute(f: ReturnType<typeof fixture>) {
  const adopted = adoptMachineSkill(f.options);
  if (adopted.status !== "adopted") assert.fail(JSON.stringify(adopted));
  const reconciled = await reconcileSkills({ dataDir: f.dataDir, home: f.home, agents, desired: [f.entry] });
  assert.equal(reconciled.error, undefined, JSON.stringify(reconciled));
  const canonical = join(f.home, ".agents/skills/alpha");
  assert.equal(fs.readlinkSync(f.source), canonical, "reconciliation routes the harness link through the canonical link");
  return { adopted, canonical, canonicalTarget: fs.readlinkSync(canonical) };
}

test("the asynchronous restore waits for ownership and reinspects a replaced source afterward", linux, async t => {
  const f = fixture(t); const { adopted } = await adoptAndReroute(f);
  let releaseWait!: () => void;
  const waiting = new Promise<void>(resolve => { releaseWait = resolve; });
  const restore = restoreSkillAdoptionRecoveryWithWsl({ home: f.home, dataDir: f.dataDir, agents,
    operationId: adopted.operationId, acquireProviderHomeLease: () => waiting }, undefined);
  const originalLink = fs.readlinkSync(f.source);
  assert.equal(fs.readlinkSync(f.source), originalLink, "the source remains untouched during acquisition");
  fs.unlinkSync(f.source); fs.mkdirSync(f.source); fs.writeFileSync(join(f.source, "occupant"), "keep");
  releaseWait(); const result = await restore;
  assert.equal(result.status, "blocked");
  assert.equal(fs.readFileSync(join(f.source, "occupant"), "utf8"), "keep");
});

test("restores an adopted harness skill after reconciliation routes it through the canonical link", linux,
  async (t) => {
    const f = fixture(t);
    const before = fs.statSync(f.source);
    const { adopted, canonical, canonicalTarget } = await adoptAndReroute(f);
    assert.deepEqual((await listSkillAdoptionRecoveryWithWsl(f.home, f.dataDir, agents, [], undefined)), { truncated: false,
      operations: [{ ...(await listSkillAdoptionRecoveryWithWsl(f.home, f.dataDir, agents, [], undefined)).operations[0]!, state: "managed_linked" }] });
    const restored = f.recovery(adopted.operationId);
    assert.equal(restored.status, "restored", JSON.stringify(restored));
    assert.equal(fs.statSync(f.source).ino, before.ino);
    assert.equal(fs.readFileSync(join(f.source, "payload"), "utf8"), "original bytes");
    assert.equal(fs.readlinkSync(join(f.home, adopted.backupDirectory, "managed-link")), canonical);
    assert.equal(fs.readlinkSync(canonical), canonicalTarget, "the canonical link is never touched");
    assert.equal(f.recovery(adopted.operationId).status, "not_needed");
  });

test("a rerouted link stays blocked unless its canonical link names the adopted version", linux, async (t) => {
  const f = fixture(t);
  const { adopted, canonical, canonicalTarget } = await adoptAndReroute(f);
  const states = async () => (await listSkillAdoptionRecoveryWithWsl(f.home, f.dataDir, agents, [], undefined)).operations.map((entry) => entry.state);
  fs.unlinkSync(canonical);
  fs.symlinkSync(join(f.dataDir, "skills/store/alpha", "0".repeat(64)), canonical);
  assert.deepEqual((await states()), ["blocked"], "a canonical link naming another version");
  assert.equal(f.recovery(adopted.operationId).status, "blocked");
  fs.unlinkSync(canonical);
  assert.deepEqual((await states()), ["blocked"], "a dangling harness link");
  assert.equal(f.recovery(adopted.operationId).status, "blocked");
  assert.equal(fs.readlinkSync(f.source), canonical, "a blocked restore moves nothing");
  fs.symlinkSync(canonicalTarget, canonical);
  assert.deepEqual((await states()), ["managed_linked"]);
});

test("an unreadable harness directory, journal, or intent record makes recovery incomplete and blocks restore",
  { skip: linux.skip || process.getuid?.() === 0 }, async (t) => {
    const f = fixture(t);
    const adopted = adoptMachineSkill(f.options);
    if (adopted.status !== "adopted") return assert.fail(JSON.stringify(adopted));
    const journal = join(f.home, adopted.backupDirectory);
    for (const locked of [f.parent, journal, join(journal, "intent.json")]) {
      const mode = fs.statSync(locked).mode & 0o777;
      fs.chmodSync(locked, 0);
      try {
        assert.deepEqual((await listSkillAdoptionRecoveryWithWsl(f.home, f.dataDir, agents, [], undefined)), { operations: [], truncated: true },
          locked);
        const restored = f.recovery(adopted.operationId);
        assert.equal(restored.status, "blocked", JSON.stringify(restored));
        assert.match(restored.error ?? "", /\.codex\/skills could not be inspected/u);
      } finally { fs.chmodSync(locked, mode); }
    }
    assert.deepEqual((await listSkillAdoptionRecoveryWithWsl(f.home, f.dataDir, agents, [], undefined)).operations.map((entry) => entry.state),
      ["managed_linked"]);
  });

test("a missing or symlinked harness directory holds no journals and keeps the list complete", linux, async (t) => {
  const f = fixture(t);
  fs.rmSync(f.parent, { recursive: true });
  assert.deepEqual((await listSkillAdoptionRecoveryWithWsl(f.home, f.dataDir, agents, [], undefined)), { operations: [], truncated: false });
  const elsewhere = join(f.home, "elsewhere");
  fs.mkdirSync(elsewhere);
  fs.symlinkSync(elsewhere, f.parent);
  assert.deepEqual((await listSkillAdoptionRecoveryWithWsl(f.home, f.dataDir, agents, [], undefined)), { operations: [], truncated: false });
  assert.match(f.recovery("123e4567-e89b-42d3-a456-426614174000").error ?? "", /not found uniquely/u);
});

test("lists and restores an adopted source while preserving its managed link in the journal", linux, async (t) => {
  const f = fixture(t);
  const before = fs.statSync(f.source);
  const adopted = adoptMachineSkill(f.options);
  assert.equal(adopted.status, "adopted");
  if (adopted.status !== "adopted") return;
  const listed = (await listSkillAdoptionRecoveryWithWsl(f.home, f.dataDir, agents, [], undefined));
  assert.equal(listed.truncated, false);
  assert.deepEqual(listed.operations.map((entry) => [entry.operationId, entry.state]),
    [[adopted.operationId, "managed_linked"]]);
  const restored = f.recovery(adopted.operationId);
  assert.equal(restored.status, "restored", JSON.stringify(restored));
  assert.equal(fs.lstatSync(f.source).isSymbolicLink(), true);
  assert.equal(fs.statSync(f.source).ino, before.ino);
  assert.equal(fs.readFileSync(join(f.source, "payload"), "utf8"), "original bytes");
  const backup = join(f.home, adopted.backupDirectory);
  assert.equal(fs.lstatSync(join(backup, "managed-link")).isSymbolicLink(), true);
  assert.equal(fs.existsSync(join(backup, "original/SKILL.md")), true);
  assert.equal(fs.existsSync(join(backup, "restored.json")), true);
  assert.equal(f.recovery(adopted.operationId).status, "not_needed");
});

test("duplicate copied operation IDs remain visible as one blocked recovery item", linux, async (t) => {
  const f = fixture(t);
  const adopted = adoptMachineSkill(f.options);
  assert.equal(adopted.status, "adopted");
  if (adopted.status !== "adopted") return;
  const originalJournal = join(f.home, adopted.backupDirectory);
  const canonicalParent = join(f.home, ".agents/skills");
  const copiedJournal = join(canonicalParent, `.wollipog-adoption-${adopted.operationId}`);
  fs.mkdirSync(canonicalParent, { recursive: true });
  fs.cpSync(originalJournal, copiedJournal, { recursive: true, dereference: false });
  const intentPath = join(copiedJournal, "intent.json");
  const intent = JSON.parse(fs.readFileSync(intentPath, "utf8"));
  const parent = fs.statSync(canonicalParent);
  fs.writeFileSync(intentPath, JSON.stringify({
    ...intent,
    sourceDirectory: ".agents/skills",
    parentIdentity: `${parent.dev}:${parent.ino}`,
  }));

  const listed = (await listSkillAdoptionRecoveryWithWsl(f.home, f.dataDir, agents, [], undefined));
  assert.equal(listed.operations.length, 1);
  assert.equal(listed.operations[0]?.operationId, adopted.operationId);
  assert.equal(listed.operations[0]?.state, "blocked");
  assert.match(listed.operations[0]?.detail ?? "", /more than one recovery journal/i);
  assert.equal(f.recovery(adopted.operationId).status, "blocked");
});

test("restores an operation interrupted after preserving the original", linux, (t) => {
  const f = fixture(t);
  f.options.checkpoint = (stage) => { if (stage === "source_preserved") throw new Error("interrupt"); };
  const interrupted = adoptMachineSkill(f.options);
  assert.equal(interrupted.status, "recovery_required");
  if (interrupted.status !== "recovery_required") return;
  assert.equal(fs.existsSync(f.source), false);
  assert.equal(f.recovery(interrupted.operationId).status, "restored");
  assert.equal(fs.lstatSync(f.source).isSymbolicLink(), true);
  assert.equal(fs.readFileSync(join(f.source, "payload"), "utf8"), "original bytes");
});

for (const stage of ["restore_intent_durable", "managed_link_preserved", "recovery_link_created"] as const) {
  test(`restore retries safely after interruption at ${stage}`, linux, (t) => {
    const f = fixture(t);
    const adopted = adoptMachineSkill(f.options);
    assert.equal(adopted.status, "adopted");
    if (adopted.status !== "adopted") return;
    const first = f.recovery(adopted.operationId, (current) => {
      if (current === stage) throw new Error("interrupt");
    });
    assert.equal(first.status, "recovery_required", stage);
    const retry = f.recovery(adopted.operationId);
    assert.ok(retry.status === "restored" || retry.status === "not_needed", JSON.stringify(retry));
    assert.equal(fs.lstatSync(f.source).isSymbolicLink(), true);
    assert.equal(fs.readFileSync(join(f.source, "payload"), "utf8"), "original bytes");
  });
}

test("renaming the journal during restore leaves the managed link at the source path", linux, (t) => {
  const f = fixture(t);
  const adopted = adoptMachineSkill(f.options);
  if (adopted.status !== "adopted") return assert.fail(JSON.stringify(adopted));
  const managed = fs.readlinkSync(f.source);
  const restored = f.recovery(adopted.operationId, (stage) => {
    if (stage === "restore_intent_durable") fs.renameSync(join(f.home, adopted.backupDirectory), join(f.parent, ".moved-journal"));
  });
  assert.equal(restored.status, "recovery_required", JSON.stringify(restored));
  assert.equal(fs.readlinkSync(f.source), managed);
  assert.equal(fs.existsSync(join(f.parent, ".moved-journal", "managed-link")), false);
});

for (const stage of ["managed_link_preserved", "recovery_link_created"] as const) {
  test(`renaming the harness directory at ${stage} never reports restored with a dangling link`, linux, (t) => {
    const f = fixture(t);
    const adopted = adoptMachineSkill(f.options);
    if (adopted.status !== "adopted") return assert.fail(JSON.stringify(adopted));
    const moved = join(f.home, ".codex/moved-skills");
    const restored = f.recovery(adopted.operationId, (current) => {
      if (current === stage) fs.renameSync(f.parent, moved);
    });
    assert.equal(restored.status, "recovery_required", JSON.stringify(restored));
    assert.equal(fs.existsSync(join(moved, "alpha", "payload")), false, "any published link is dangling");
    assert.equal(fs.readFileSync(join(moved, `.wollipog-adoption-${adopted.operationId}`, "original", "payload"), "utf8"),
      "original bytes");
  });
}

test("a runner that cannot refuse to replace blocks restore without changing anything", linux, (t) => {
  const f = fixture(t);
  const adopted = adoptMachineSkill(f.options);
  if (adopted.status !== "adopted") return assert.fail(JSON.stringify(adopted));
  const managed = fs.readlinkSync(f.source);
  const restored = restoreSkillAdoptionRecovery({ home: f.home, dataDir: f.dataDir, agents, operationId: adopted.operationId,
    acquireProviderHomeLease: () => undefined, noReplaceRename: () => { throw new Error("unavailable"); } });
  assert.equal(restored.status, "blocked", JSON.stringify(restored));
  assert.equal(fs.readlinkSync(f.source), managed);
  assert.deepEqual(fs.readdirSync(join(f.home, adopted.backupDirectory)).sort(),
    ["intent.json", "linked.json", "original", "preserved.json"]);
});

test("a preserved original whose bytes changed is never published at the source path", linux, async (t) => {
  const f = fixture(t);
  const adopted = adoptMachineSkill(f.options);
  if (adopted.status !== "adopted") return assert.fail(JSON.stringify(adopted));
  const managed = fs.readlinkSync(f.source);
  const backup = join(f.home, adopted.backupDirectory);
  // Same directory inode, different contents: inspection compares identity only and still lists it.
  fs.writeFileSync(join(backup, "original", "payload"), "changed bytes");
  assert.deepEqual((await listSkillAdoptionRecoveryWithWsl(f.home, f.dataDir, agents, [], undefined)).operations.map((entry) => entry.state),
    ["managed_linked"]);
  const restored = f.recovery(adopted.operationId);
  assert.equal(restored.status, "recovery_required", JSON.stringify(restored));
  assert.equal(fs.readlinkSync(f.source), managed);
  assert.equal(fs.readFileSync(join(f.source, "payload"), "utf8"), "original bytes");
  assert.deepEqual(fs.readdirSync(backup).sort(), ["intent.json", "linked.json", "original", "preserved.json"]);
});

test("bytes changed after the recovery link is published are not reported as restored", linux, (t) => {
  const f = fixture(t);
  const adopted = adoptMachineSkill(f.options);
  if (adopted.status !== "adopted") return assert.fail(JSON.stringify(adopted));
  const backup = join(f.home, adopted.backupDirectory);
  const restored = f.recovery(adopted.operationId, (stage) => {
    if (stage === "recovery_link_created") fs.writeFileSync(join(backup, "original", "payload"), "changed bytes");
  });
  assert.equal(restored.status, "recovery_required", JSON.stringify(restored));
  assert.equal(fs.existsSync(join(backup, "restored.json")), false);
});

test("never overwrites a source occupant and rejects malformed or unsupported requests", linux, (t) => {
  const f = fixture(t);
  f.options.checkpoint = (stage) => {
    if (stage === "source_preserved") {
      fs.mkdirSync(f.source);
      fs.writeFileSync(join(f.source, "new-user-file"), "keep me");
      throw new Error("interrupt");
    }
  };
  const interrupted = adoptMachineSkill(f.options);
  assert.equal(interrupted.status, "recovery_required");
  if (interrupted.status !== "recovery_required") return;
  const result = f.recovery(interrupted.operationId);
  assert.equal(result.status, "blocked");
  assert.equal(fs.readFileSync(join(f.source, "new-user-file"), "utf8"), "keep me");
  assert.equal(f.recovery("../../outside").status, "blocked");
  assert.equal(restoreSkillAdoptionRecovery({ home: "/does-not-exist", dataDir: "/none", agents,
    operationId: interrupted.operationId, platform: "freebsd",
    acquireProviderHomeLease: () => assert.fail("must not lease") }).status, "blocked");
});

test("an intent-only journal is inspectable and does not mutate the original", linux, async (t) => {
  const f = fixture(t);
  f.options.checkpoint = (stage) => { if (stage === "intent_durable") throw new Error("interrupt"); };
  const interrupted = adoptMachineSkill(f.options);
  assert.equal(interrupted.status, "recovery_required");
  if (interrupted.status !== "recovery_required") return;
  const listed = (await listSkillAdoptionRecoveryWithWsl(f.home, f.dataDir, agents, [], undefined));
  assert.deepEqual(listed.operations.map((entry) => entry.state), ["intent_only"]);
  assert.equal(f.recovery(interrupted.operationId).status, "not_needed");
  assert.equal(fs.readFileSync(join(f.source, "payload"), "utf8"), "original bytes");
});
