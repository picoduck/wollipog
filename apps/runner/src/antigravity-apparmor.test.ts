import assert from "node:assert/strict";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { spawnSync } from "@wollipog/test-support/bounded-child-process";
import { antigravityAppArmorFix, ANTIGRAVITY_ROOT_OWNED_COPY } from "./antigravity-apparmor.js";

const PROFILE_TAIL = [
  "  userns,",
  "}",
  "EOF",
  "sudo apparmor_parser -r /etc/apparmor.d/wollipog-antigravity",
];

/** A host whose AppArmor restricts user namespaces, with `owned` naming the paths root owns
 * without group or other write access (every other path belongs to the user). */
function host(owned: string[]) {
  return {
    platform: "linux" as const,
    readFile: () => "1\n",
    stat: (path: string) => owned.includes(path) ? { uid: 0, mode: 0o40755 } : { uid: 1000, mode: 0o40755 },
  };
}

test("a root-owned agy gets a profile on its own path, which no unprivileged program can replace", () => {
  assert.equal(antigravityAppArmorFix("/usr/local/bin/agy", host(["/usr/local/bin/agy", "/usr/local/bin", "/usr/local", "/usr", "/"])), [
    "sudo tee /etc/apparmor.d/wollipog-antigravity > /dev/null <<'EOF' &&",
    "abi <abi/4.0>,",
    "include <tunables/global>",
    'profile wollipog-antigravity "/usr/local/bin/agy" flags=(unconfined) {',
    ...PROFILE_TAIL,
  ].join("\n"));
});

test("an agy the user can replace is first installed as a root-owned copy, and only that copy is granted", () => {
  // A profile on a user-writable path would let any program running as the user gain user
  // namespaces by writing itself there, which is what the AppArmor restriction prevents.
  assert.equal(antigravityAppArmorFix("/home/user/.local/bin/agy", host(["/home", "/"])), [
    "test -f '/home/user/.local/bin/agy' && test ! -L '/home/user/.local/bin/agy' &&",
    "sudo mkdir -p /usr/local/lib/wollipog-antigravity &&",
    "sudo cp '/home/user/.local/bin/agy' /usr/local/lib/wollipog-antigravity/agy.new &&",
    "sudo chmod 0755 /usr/local/lib/wollipog-antigravity/agy.new &&",
    "sudo mv -f /usr/local/lib/wollipog-antigravity/agy.new /usr/local/lib/wollipog-antigravity/agy &&",
    "cmp '/home/user/.local/bin/agy' /usr/local/lib/wollipog-antigravity/agy &&",
    "ln -sfn /usr/local/lib/wollipog-antigravity/agy '/home/user/.local/bin/agy' &&",
    "sudo tee /etc/apparmor.d/wollipog-antigravity > /dev/null <<'EOF' &&",
    "abi <abi/4.0>,",
    "include <tunables/global>",
    'profile wollipog-antigravity "/usr/local/lib/wollipog-antigravity/agy" flags=(unconfined) {',
    ...PROFILE_TAIL,
  ].join("\n"));
});

test("a group- or world-writable directory on the path counts as user-replaceable", () => {
  const writable = { ...host([]), stat: (path: string) => path === "/opt/shared"
    ? { uid: 0, mode: 0o40775 } : { uid: 0, mode: 0o40755 } };
  assert.match(antigravityAppArmorFix("/opt/shared/agy", writable) ?? "", /^test -f '\/opt\/shared\/agy'/u);
});

test("no command for a Wollipog-managed copy, which updates replace in a user-owned directory", () => {
  assert.equal(antigravityAppArmorFix("/home/user/.wollipog/antigravity/generations/2026-11-21-abc/agy", host(["/home", "/"])),
    undefined);
});

test("no command where the restriction is off, unknown, or not Linux, or the path cannot be named safely", () => {
  const owned = host(["/usr/bin/agy", "/usr/bin", "/usr", "/"]);
  assert.equal(antigravityAppArmorFix("/usr/bin/agy", { ...owned, readFile: () => "0\n" }), undefined);
  assert.equal(antigravityAppArmorFix("/usr/bin/agy", { ...owned, readFile: () => { throw new Error("ENOENT"); } }), undefined);
  assert.equal(antigravityAppArmorFix("/usr/bin/agy", { ...owned, platform: "darwin" }), undefined);
  assert.equal(antigravityAppArmorFix("/usr/bin/agy", { ...owned, stat: () => { throw new Error("EACCES"); } }), undefined);
  assert.equal(antigravityAppArmorFix(undefined, owned), undefined);
  for (const path of ["agy", '/opt/a"b/agy', "/opt/a'b/agy", "/opt/a*b/agy", "/opt/a\nb/agy", "/opt/{a,b}/agy"]) {
    assert.equal(antigravityAppArmorFix(path, owned), undefined, path);
  }
});

const AGY_BYTES = "agy binary\n";

/** A scratch host for running the generated command for real: the user's agy at `home/agy`, the
 * root-owned copy's directory and `/etc/apparmor.d/` moved under the scratch root, and `sudo`,
 * `apparmor_parser` and any `overrides` as stub commands ahead of the real ones on PATH. */
function scratchHost(overrides: Record<string, string> = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "wollipog-apparmor-fix-")));
  const bin = join(root, "bin");
  for (const dir of [bin, join(root, "home"), join(root, "etc")]) mkdirSync(dir);
  const agy = join(root, "home", "agy");
  writeFileSync(agy, AGY_BYTES, { mode: 0o755 });
  const stubs: Record<string, string> = {
    sudo: 'exec "$@"',
    apparmor_parser: `echo "$@" >> '${root}/parsed'`,
    ...overrides,
  };
  for (const [name, body] of Object.entries(stubs)) writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  const command = antigravityAppArmorFix(agy, host([]));
  assert.ok(command);
  const copyDir = ANTIGRAVITY_ROOT_OWNED_COPY.slice(0, -"/agy".length);
  const script = command.replaceAll(copyDir, join(root, "lib")).replaceAll("/etc/apparmor.d/", `${root}/etc/`);
  return {
    root, agy, copy: join(root, "lib", "agy"), profile: join(root, "etc", "wollipog-antigravity"),
    parsed: () => existsSync(join(root, "parsed")) ? readFileSync(join(root, "parsed"), "utf8") : "",
    run: (shell: string) => spawnSync(shell, ["-c", script], {
      encoding: "utf8", env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` },
    }),
  };
}

for (const shell of ["sh", "bash"]) {
  test(`${shell}: the command copies agy, points the old path at the copy and grants only the copy`, () => {
    const scratch = scratchHost();
    try {
      const result = scratch.run(shell);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(readFileSync(scratch.copy, "utf8"), AGY_BYTES);
      assert.equal(statSync(scratch.copy).mode & 0o777, 0o755);
      assert.equal(existsSync(`${scratch.copy}.new`), false);
      assert.ok(lstatSync(scratch.agy).isSymbolicLink());
      assert.equal(readlinkSync(scratch.agy), scratch.copy);
      assert.match(readFileSync(scratch.profile, "utf8"), /^abi <abi\/4\.0>,\n[\s\S]*\{\n {2}userns,\n\}\n$/u);
      assert.equal(scratch.parsed(), `-r ${scratch.profile}\n`);
    } finally {
      rmSync(scratch.root, { recursive: true, force: true });
    }
  });

  test(`${shell}: a failed copy stops the command before it touches the user's agy`, () => {
    // On dev-mini-1 (Ubuntu 26.04, uutils coreutils) the copy step failed, the symlink still
    // replaced agy, and agy was gone. Each step must stop everything after it.
    for (const cp of ['echo "cp: simulated failure" >&2; exit 1', 'echo corrupted > "$2"']) {
      const scratch = scratchHost({ cp });
      try {
        const result = scratch.run(shell);
        assert.notEqual(result.status, 0);
        assert.ok(lstatSync(scratch.agy).isFile(), cp);
        assert.equal(readFileSync(scratch.agy, "utf8"), AGY_BYTES);
        assert.equal(existsSync(scratch.profile), false);
        assert.equal(scratch.parsed(), "");
      } finally {
        rmSync(scratch.root, { recursive: true, force: true });
      }
    }
  });

  test(`${shell}: running the command again stops without removing the copy agy now runs from`, () => {
    // uutils `install` deletes a destination its source symlinks to, so a second run of a command
    // that copied through that symlink would delete the only agy.
    const scratch = scratchHost();
    try {
      assert.equal(scratch.run(shell).status, 0);
      assert.notEqual(scratch.run(shell).status, 0);
      assert.equal(readFileSync(scratch.agy, "utf8"), AGY_BYTES);
      assert.equal(readlinkSync(scratch.agy), scratch.copy);
    } finally {
      rmSync(scratch.root, { recursive: true, force: true });
    }
  });
}
