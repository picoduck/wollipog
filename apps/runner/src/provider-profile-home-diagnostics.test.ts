import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { execFileSync } from "@wollipog/test-support/bounded-child-process";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { createManagedProviderProfileHome, managedProviderProfileRoot } from "./provider-profile-home.js";
import { runManagedProfileCreationHelper, runProfileRootMetadataHelper } from "./provider-home-lease-io.js";

// Exercise the real creation helper independently of the packaging resolver (covered by the
// helper installation suite), including in namespaces that correctly refuse shared cache roots.
let fixture: string, binary: string;
before(() => {
  if (process.platform !== "linux" && process.platform !== "darwin") return;
  fixture = realpathSync(mkdtempSync(join(tmpdir(), "wollipog-diagnostic-helper-"))); binary = join(fixture, "helper");
  execFileSync(process.platform === "darwin" ? "/usr/bin/clang" : "/usr/bin/cc", ["-Os", "-std=c11", "-Wall", "-Wextra", "-Werror", ...(process.platform === "linux" ? ["-static"] : []),
    fileURLToPath(new URL("../native/provider-home-lease-io.c", import.meta.url)), "-o", binary]);
});
after(() => { if (fixture) rmSync(fixture, { recursive: true, force: true }); });
const create = (root: string, profileId: string) => createManagedProviderProfileHome(root, profileId, "linux",
  { create: (home, identity) => runManagedProfileCreationHelper(home, identity, () => binary) });

const id = "6f1c2d3e-4a5b-4c6d-8e7f-001122334455";
for (const component of ["manager_root", "profiles_root"] as const) {
  for (const reason of ["symlink", "not_directory", "group_or_other_write"] as const) {
    test(`managed profile creation identifies ${component}/${reason} without exposing paths`, { skip: process.platform === "win32" }, (t) => {
      const home = mkdtempSync(join(tmpdir(), "wollipog-root-diagnostic-"));
      t.after(() => rmSync(home, { force: true, recursive: true }));
      const manager = join(home, ".agent-manager");
      if (component === "profiles_root") mkdirSync(manager, { mode: 0o700 });
      const target = component === "manager_root" ? manager : managedProviderProfileRoot(home);
      const sentinel = join(home, "preserved");
      writeFileSync(sentinel, "private-data");
      if (reason === "not_directory") writeFileSync(target, "private-data");
      else if (reason === "symlink") symlinkSync(home, target);
      else { mkdirSync(target); chmodSync(target, 0o775); }
      assert.throws(() => create(managedProviderProfileRoot(home), id), (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.deepEqual(JSON.parse(JSON.stringify(error)), { code: "managed_profile_directory", component, reason });
        assert.ok(!error.message.includes(home));
        assert.ok(!JSON.stringify(error).includes("private-data"));
        return true;
      });
      assert.equal(readFileSync(sentinel, "utf8"), "private-data");
      assert.equal(existsSync(join(managedProviderProfileRoot(home), id)), false);
    });
  }
}

for (const mode of [0o750, 0o755]) {
  test(`diagnostics preserve admission of an existing ${mode.toString(8)} root`, { skip: process.platform === "win32" }, (t) => {
    const home = mkdtempSync(join(tmpdir(), "wollipog-root-admission-"));
    t.after(() => rmSync(home, { force: true, recursive: true }));
    const manager = join(home, ".agent-manager"); mkdirSync(manager); chmodSync(manager, mode);
    const profile = create(managedProviderProfileRoot(home), id);
    assert.equal(statSync(manager).mode & 0o777, mode);
    assert.equal(statSync(profile).mode & 0o777, 0o700);
  });
}

test("an unavailable OS home reports its safe component without retaining the raw filesystem cause", { skip: process.platform === "win32" }, (t) => {
  const base = mkdtempSync(join(tmpdir(), "wollipog-root-unavailable-"));
  t.after(() => rmSync(base, { force: true, recursive: true }));
  const home = join(base, "missing-home");
  assert.throws(() => create(managedProviderProfileRoot(home), id), (error: unknown) => {
    assert.ok(error instanceof Error);
    assert.deepEqual(JSON.parse(JSON.stringify(error)), { code: "managed_profile_directory", component: "os_home", reason: "unavailable" });
    assert.equal(error.cause, undefined);
    assert.ok(!error.message.includes(base));
    return true;
  });
});

// Trusted group-write tightening (#4654) runs through the helper's pinned inspect/repair mode.
const rootMetadata: typeof runProfileRootMetadataHelper = (operation, home, component, identity) =>
  runProfileRootMetadataHelper(operation, home, component, identity, () => binary);
const createTrusting = (root: string, platform: NodeJS.Platform, groupWriteRepair: (uid: number, gid: number) => boolean,
  metadata = rootMetadata) => createManagedProviderProfileHome(root, id, platform, {
  groupWriteRepair, rootMetadata: metadata, create: (home, identity) => runManagedProfileCreationHelper(home, identity, () => binary),
});

for (const component of ["manager_root", "profiles_root", "both"] as const) {
  test(`a trusted group-writable ${component} owned by this account is tightened, not refused`, { skip: process.platform !== "linux" }, (t) => {
    const home = mkdtempSync(join(tmpdir(), "wollipog-root-tighten-"));
    t.after(() => rmSync(home, { force: true, recursive: true }));
    const manager = join(home, ".agent-manager");
    const targets = component === "manager_root" ? [manager] : component === "profiles_root" ? [managedProviderProfileRoot(home)]
      : [manager, managedProviderProfileRoot(home)];
    if (component === "profiles_root") mkdirSync(manager, { mode: 0o700 });
    for (const target of targets) { mkdirSync(target); chmodSync(target, 0o775); writeFileSync(join(target, "preserved"), "private-data"); }
    const asked: Array<[number, number]> = [];
    const profile = createTrusting(managedProviderProfileRoot(home), "linux", (uid, gid) => { asked.push([uid, gid]); return true; });
    assert.deepEqual(asked, targets.map((target) => [process.getuid!(), statSync(target).gid]));
    for (const target of targets) {
      assert.equal(statSync(target).mode & 0o777, 0o755);
      assert.equal(readFileSync(join(target, "preserved"), "utf8"), "private-data");
    }
    assert.equal(statSync(profile).mode & 0o777, 0o700);
  });
}

test("a root that changes after its trusted inspection is not repaired, and creation still refuses it", { skip: process.platform !== "linux" }, (t) => {
  const home = mkdtempSync(join(tmpdir(), "wollipog-root-snapshot-"));
  t.after(() => rmSync(home, { force: true, recursive: true }));
  const manager = join(home, ".agent-manager"); mkdirSync(manager); chmodSync(manager, 0o775);
  const outcomes: unknown[] = [];
  const racing: typeof runProfileRootMetadataHelper = (operation, osHome, component, identity) => {
    // The mode the caller trusted is no longer the directory's: the repair must not apply to it.
    if (operation === "repair") chmodSync(manager, 0o770);
    const result = rootMetadata(operation, osHome, component, identity);
    if (operation === "repair") outcomes.push(result);
    return result;
  };
  assert.throws(() => createTrusting(managedProviderProfileRoot(home), "linux", () => true, racing), (error: unknown) => {
    assert.deepEqual(JSON.parse(JSON.stringify(error)), { code: "managed_profile_directory", component: "manager_root", reason: "group_or_other_write" });
    return true;
  });
  assert.deepEqual(outcomes, [{ ok: false, component: "manager_root", reason: "identity_changed", repairable: false }]);
  assert.equal(statSync(manager).mode & 0o777, 0o770);
  assert.equal(existsSync(managedProviderProfileRoot(home)), false);
});

const unverifiedReplies: Record<string, unknown> = {
  malformed: { ok: "yes" },
  "a refusal without a component": { ok: false, reason: "identity_changed", repairable: false },
  "a refusal naming another root": { ok: false, component: "profiles_root", reason: "identity_changed", repairable: false },
  "a contradictory refusal": { ok: false, component: "manager_root", reason: "identity_changed", repairable: true },
  "a repaired reply still repairable": { ok: true, component: "manager_root", reason: "repaired", repairable: true },
};
for (const outcome of ["uncertain", "lost", ...Object.keys(unverifiedReplies)]) {
  test(`a repair whose result is ${outcome} after it changed the root stops Add Account with uncertainty`, { skip: process.platform !== "linux" }, (t) => {
    const home = mkdtempSync(join(tmpdir(), "wollipog-root-uncertain-"));
    t.after(() => rmSync(home, { force: true, recursive: true }));
    const manager = join(home, ".agent-manager"); mkdirSync(manager); chmodSync(manager, 0o775);
    writeFileSync(join(manager, "preserved"), "private-data");
    const unsure: typeof runProfileRootMetadataHelper = (operation, osHome, component, identity) => {
      const result = rootMetadata(operation, osHome, component, identity);
      if (operation !== "repair") return result;
      assert.deepEqual(result, { ok: true, component: "manager_root", reason: "repaired", repairable: false });
      if (outcome === "lost") throw new Error("Profile root metadata could not be verified");
      return outcome === "uncertain" ? { ok: false, component, reason: "may_have_changed", repairable: false } : unverifiedReplies[outcome];
    };
    assert.throws(() => createTrusting(managedProviderProfileRoot(home), "linux", () => true, unsure), (error: unknown) => {
      assert.deepEqual(JSON.parse(JSON.stringify(error)), { code: "managed_profile_directory", component: "manager_root", reason: "may_have_changed" });
      return true;
    });
    assert.equal(statSync(manager).mode & 0o777, 0o755, "the change is kept, never rolled back");
    assert.equal(readFileSync(join(manager, "preserved"), "utf8"), "private-data");
    assert.equal(existsSync(managedProviderProfileRoot(home)), false, "creation does not proceed after an unverified repair");
  });
}

test("an OS home that disappears before repair opens it is a clean refusal, and creation judges the current state", { skip: process.platform !== "linux" }, (t) => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-root-vanish-"));
  t.after(() => rmSync(root, { force: true, recursive: true }));
  const home = join(root, "home"), moved = join(root, "moved"); mkdirSync(home, { mode: 0o700 });
  const manager = join(home, ".agent-manager"); mkdirSync(manager); chmodSync(manager, 0o775);
  const outcomes: unknown[] = [];
  const vanishing: typeof runProfileRootMetadataHelper = (operation, osHome, component, identity) => {
    if (operation === "repair") renameSync(home, moved);
    const result = rootMetadata(operation, osHome, component, identity);
    if (operation === "repair") { outcomes.push(result); renameSync(moved, home); }
    return result;
  };
  assert.throws(() => createTrusting(managedProviderProfileRoot(home), "linux", () => true, vanishing), (error: unknown) => {
    assert.deepEqual(JSON.parse(JSON.stringify(error)), { code: "managed_profile_directory", component: "manager_root", reason: "group_or_other_write" });
    return true;
  });
  assert.deepEqual(outcomes, [{ ok: false, component: "os_home", reason: "unavailable", repairable: false }]);
  assert.equal(statSync(manager).mode & 0o777, 0o775);
});

for (const parent of ["os_home", "manager_root"] as const) {
  test(`a trusted root beneath a special-bit ${parent} is never tightened`, { skip: process.platform !== "linux" }, (t) => {
    const home = mkdtempSync(join(tmpdir(), "wollipog-root-special-"));
    t.after(() => rmSync(home, { force: true, recursive: true }));
    const manager = join(home, ".agent-manager"), profiles = managedProviderProfileRoot(home);
    const target = parent === "os_home" ? manager : profiles;
    if (parent === "manager_root") { mkdirSync(manager); chmodSync(manager, 0o2755); }
    else chmodSync(home, 0o2700);
    const special = parent === "os_home" ? home : manager;
    if ((statSync(special).mode & 0o2000) === 0) return t.skip("this filesystem does not keep setgid on directories");
    mkdirSync(target); chmodSync(target, 0o775);
    let asked = 0;
    assert.throws(() => createTrusting(profiles, "linux", () => { asked++; return true; }), (error: unknown) => {
      assert.deepEqual(JSON.parse(JSON.stringify(error)), { code: "managed_profile_directory", component: parent, reason: "unsupported_layout" });
      return true;
    });
    assert.equal(asked, 0, "the parent is refused before the group is even considered");
    assert.equal(statSync(target).mode & 0o777, 0o775);
  });
}

test("Darwin never tightens a group-writable root, even when its group is trusted", { skip: process.platform !== "darwin" && process.platform !== "linux" }, (t) => {
  const home = mkdtempSync(join(tmpdir(), "wollipog-root-darwin-"));
  t.after(() => rmSync(home, { force: true, recursive: true }));
  const manager = join(home, ".agent-manager"); mkdirSync(manager); chmodSync(manager, 0o775);
  let asked = 0, inspected = 0;
  assert.throws(() => createTrusting(managedProviderProfileRoot(home), "darwin", () => { asked++; return true; },
    (...args) => { inspected++; return rootMetadata(...args); }), (error: unknown) => {
    assert.deepEqual(JSON.parse(JSON.stringify(error)), { code: "managed_profile_directory", component: "manager_root", reason: "group_or_other_write" });
    return true;
  });
  assert.equal(asked + inspected, 0);
  assert.equal(statSync(manager).mode & 0o777, 0o775);
});

test("an untrusted group, a world-writable root or a throwing proof keeps the refusal and the mode", { skip: process.platform === "win32" }, (t) => {
  const cases: Array<[number, (uid: number, gid: number) => boolean]> = [
    [0o775, () => false],
    [0o775, () => { throw new Error("cannot prove membership"); }],
    [0o777, () => true],
  ];
  for (const [mode, groupWriteRepair] of cases) {
    const home = mkdtempSync(join(tmpdir(), "wollipog-root-untrusted-"));
    t.after(() => rmSync(home, { force: true, recursive: true }));
    const manager = join(home, ".agent-manager"); mkdirSync(manager); chmodSync(manager, mode);
    assert.throws(() => createTrusting(managedProviderProfileRoot(home), "linux", groupWriteRepair),
      (error: unknown) => {
        assert.deepEqual(JSON.parse(JSON.stringify(error)), { code: "managed_profile_directory", component: "manager_root", reason: "group_or_other_write" });
        return true;
      });
    assert.equal(statSync(manager).mode & 0o777, mode);
    assert.equal(existsSync(managedProviderProfileRoot(home)), false);
  }
});
