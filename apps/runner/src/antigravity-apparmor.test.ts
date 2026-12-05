import assert from "node:assert/strict";
import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync,
  symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { spawnSync } from "@wollipog/test-support/bounded-child-process";
import { antigravityAppArmorFix, ANTIGRAVITY_ROOT_OWNED_COPY } from "./antigravity-apparmor.js";

const PROFILE_BODY = [
  "  userns,",
  "}",
  "EOF",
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
    ...PROFILE_BODY,
    "sudo apparmor_parser -r /etc/apparmor.d/wollipog-antigravity",
  ].join("\n"));
});

test("an agy the user can replace is first installed as a root-owned copy, and only that copy is granted", () => {
  // A profile on a user-writable path would let any program running as the user gain user
  // namespaces by writing itself there, which is what the AppArmor restriction prevents.
  assert.equal(antigravityAppArmorFix("/home/user/.local/bin/agy", host(["/home", "/"])), [
    "test -f '/home/user/.local/bin/agy' && test ! -L '/home/user/.local/bin/agy' &&",
    "sudo mkdir -p -m 0755 /usr/local/lib/wollipog-antigravity && sudo chown root:root /usr/local/lib/wollipog-antigravity && sudo chmod 0755 /usr/local/lib/wollipog-antigravity &&",
    "wollipog_agy_stage=$(sudo mktemp /usr/local/lib/wollipog-antigravity/agy.XXXXXX) &&",
    "sudo tee \"$wollipog_agy_stage\" < '/home/user/.local/bin/agy' > /dev/null &&",
    "sudo chmod 0755 \"$wollipog_agy_stage\" &&",
    "cmp '/home/user/.local/bin/agy' \"$wollipog_agy_stage\" &&",
    "sudo mv -fT \"$wollipog_agy_stage\" /usr/local/lib/wollipog-antigravity/agy &&",
    "sudo tee /etc/apparmor.d/wollipog-antigravity > /dev/null <<'EOF' &&",
    "abi <abi/4.0>,",
    "include <tunables/global>",
    'profile wollipog-antigravity "/usr/local/lib/wollipog-antigravity/agy" flags=(unconfined) {',
    ...PROFILE_BODY,
    "sudo apparmor_parser -r /etc/apparmor.d/wollipog-antigravity &&",
    "ln -sfn /usr/local/lib/wollipog-antigravity/agy '/home/user/.local/bin/agy'",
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
 * `chown` (an unprivileged test cannot give files to root; calls are recorded), `apparmor_parser`
 * and any `overrides` as stub commands ahead of the real ones on PATH. */
function scratchHost(overrides: Record<string, string> = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "wollipog-apparmor-fix-")));
  const bin = join(root, "bin");
  for (const dir of [bin, join(root, "home"), join(root, "etc")]) mkdirSync(dir);
  const agy = join(root, "home", "agy");
  writeFileSync(agy, AGY_BYTES, { mode: 0o755 });
  const stubs: Record<string, string> = {
    // Records every argument list root would receive, one per line.
    sudo: `printf '%s\\n' "$*" >> '${root}/sudo-argv'\nexec "$@"`,
    chown: `echo "$@" >> '${root}/chowned'`,
    apparmor_parser: `echo "$@" >> '${root}/parsed'`,
    ...overrides,
  };
  for (const [name, body] of Object.entries(stubs)) writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  const command = antigravityAppArmorFix(agy, host([]));
  assert.ok(command);
  const copyDir = ANTIGRAVITY_ROOT_OWNED_COPY.slice(0, -"/agy".length);
  const script = command.replaceAll(copyDir, join(root, "lib")).replaceAll("/etc/apparmor.d/", `${root}/etc/`);
  const read = (name: string) => existsSync(join(root, name)) ? readFileSync(join(root, name), "utf8") : "";
  return {
    root, agy, lib: join(root, "lib"), copy: join(root, "lib", "agy"), profile: join(root, "etc", "wollipog-antigravity"),
    parsed: () => read("parsed"),
    chowned: () => read("chowned"),
    sudoArgv: () => read("sudo-argv").split("\n").filter(Boolean),
    run: (shell: string, umask = "022") => spawnSync(shell, ["-c", `umask ${umask}\n${script}`], {
      encoding: "utf8", env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` },
    }),
  };
}

// People paste the command into their own shell; zsh runs where installed. The command is only
// offered on Linux (AppArmor) and uses Linux `mv -T`, which macOS's BSD utilities lack, so the
// shell runs (and the stubs' `stat -c`) are Linux-only.
const SHELLS = process.platform !== "linux"
  ? []
  : ["sh", "bash", ...(spawnSync("zsh", ["-c", "true"]).status === 0 ? ["zsh"] : [])];
if (SHELLS.length === 0) {
  test("the command runs under sh, bash and zsh", { skip: "the command and its utilities are Linux-only" }, () => {});
}

for (const shell of SHELLS) {
  test(`${shell}: the command copies agy, points the old path at the copy and grants only the copy`, () => {
    const scratch = scratchHost();
    try {
      const result = scratch.run(shell);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(readFileSync(scratch.copy, "utf8"), AGY_BYTES);
      assert.equal(statSync(scratch.copy).mode & 0o777, 0o755);
      assert.deepEqual(readdirSync(scratch.lib), ["agy"], "no staging file is left behind");
      assert.equal(scratch.chowned(), `root:root ${scratch.lib}\n`);
      assert.ok(lstatSync(scratch.agy).isSymbolicLink());
      assert.equal(readlinkSync(scratch.agy), scratch.copy);
      assert.match(readFileSync(scratch.profile, "utf8"), /^abi <abi\/4\.0>,\n[\s\S]*\{\n {2}userns,\n\}\n$/u);
      assert.equal(scratch.parsed(), `-r ${scratch.profile}\n`);
      // Root never opens the path the user controls: a program running as the user could swap it
      // for a symlink to a root-only file after `test` checks it. The user's shell reads it instead.
      const sudoArgv = scratch.sudoArgv();
      assert.ok(sudoArgv.some((argv) => argv.startsWith("tee ")), "the staged copy is written through sudo tee");
      for (const argv of sudoArgv) assert.ok(!argv.includes(scratch.agy), `sudo was given the user's path: ${argv}`);
    } finally {
      rmSync(scratch.root, { recursive: true, force: true });
    }
  });

  test(`${shell}: a failed copy stops the command before it touches the user's agy`, () => {
    // On dev-mini-1 (Ubuntu 26.04, uutils coreutils) the copy step failed, the symlink still
    // replaced agy, and agy was gone. Each step must stop everything after it.
    for (const tee of ['echo "tee: simulated failure" >&2; exit 1', 'echo corrupted > "$1"']) {
      const scratch = scratchHost({ tee });
      try {
        const result = scratch.run(shell);
        assert.notEqual(result.status, 0);
        assert.ok(lstatSync(scratch.agy).isFile(), tee);
        assert.equal(readFileSync(scratch.agy, "utf8"), AGY_BYTES);
        assert.equal(existsSync(scratch.profile), false);
        assert.equal(scratch.parsed(), "");
      } finally {
        rmSync(scratch.root, { recursive: true, force: true });
      }
    }
  });

  test(`${shell}: a bad copy never replaces a copy another user's agy already runs from`, () => {
    // The root-owned copy is shared by the whole host. The staged bytes are compared before the
    // rename, so a mismatch stops with the existing copy untouched.
    const scratch = scratchHost({ tee: 'echo corrupted > "$1"' });
    try {
      mkdirSync(scratch.lib);
      writeFileSync(scratch.copy, "other user's agy\n", { mode: 0o755 });
      const other = join(scratch.root, "home", "other-agy");
      symlinkSync(scratch.copy, other);
      assert.notEqual(scratch.run(shell).status, 0);
      assert.equal(readFileSync(other, "utf8"), "other user's agy\n");
      assert.equal(readFileSync(scratch.agy, "utf8"), AGY_BYTES);
      assert.ok(lstatSync(scratch.agy).isFile());
    } finally {
      rmSync(scratch.root, { recursive: true, force: true });
    }
  });

  test(`${shell}: the copy's directory is traversable and not writable whatever the caller's umask`, () => {
    // sudo can apply the caller's umask: 077 would leave a 0700 directory that hides the copy from
    // its own user, and 000 one that others could write into.
    for (const umask of ["077", "000"]) {
      const scratch = scratchHost();
      try {
        const result = scratch.run(shell, umask);
        assert.equal(result.status, 0, result.stderr);
        assert.equal(statSync(scratch.lib).mode & 0o777, 0o755, umask);
        assert.equal(statSync(scratch.copy).mode & 0o777, 0o755, umask);
      } finally {
        rmSync(scratch.root, { recursive: true, force: true });
      }
    }
  });

  test(`${shell}: an existing copy directory with the wrong mode is corrected`, () => {
    for (const mode of [0o700, 0o777]) {
      const scratch = scratchHost();
      try {
        mkdirSync(scratch.lib);
        chmodSync(scratch.lib, mode);
        const result = scratch.run(shell);
        assert.equal(result.status, 0, result.stderr);
        assert.equal(statSync(scratch.lib).mode & 0o777, 0o755, mode.toString(8));
      } finally {
        rmSync(scratch.root, { recursive: true, force: true });
      }
    }
  });

  test(`${shell}: the copy's directory is never writable by others, even before its mode is corrected`, () => {
    // Under umask 000 a plain `mkdir` would leave the directory world-writable until the `chmod`
    // after it, long enough for another program to plant a file there. The stub records the mode
    // the directory has right after it is created.
    const scratch = scratchHost();
    try {
      writeFileSync(join(scratch.root, "bin", "mkdir"),
        `#!/bin/sh\nPATH='${process.env.PATH ?? ""}' mkdir "$@" || exit\nfor last; do :; done\nstat -c %a "$last" >> '${scratch.root}/created-mode'\n`,
        { mode: 0o755 });
      const result = scratch.run(shell, "000");
      assert.equal(result.status, 0, result.stderr);
      assert.equal(readFileSync(join(scratch.root, "created-mode"), "utf8"), "755\n");
    } finally {
      rmSync(scratch.root, { recursive: true, force: true });
    }
  });

  test(`${shell}: a directory where the copy belongs stops the command before it touches the user's agy`, () => {
    // `mv` would move the staged copy into such a directory and the old path would then be linked
    // to a directory.
    const scratch = scratchHost();
    try {
      mkdirSync(scratch.copy, { recursive: true });
      assert.notEqual(scratch.run(shell).status, 0);
      assert.deepEqual(readdirSync(scratch.copy), []);
      assert.ok(lstatSync(scratch.agy).isFile());
      assert.equal(readFileSync(scratch.agy, "utf8"), AGY_BYTES);
      assert.equal(existsSync(scratch.profile), false);
      assert.equal(scratch.parsed(), "");
    } finally {
      rmSync(scratch.root, { recursive: true, force: true });
    }
  });

  test(`${shell}: after a failed profile load, the same command can be run again`, () => {
    // The old path is replaced last, so a stop before it leaves agy a regular file and the retry
    // is not refused as an already finished run.
    const scratch = scratchHost();
    try {
      writeFileSync(join(scratch.root, "bin", "apparmor_parser"),
        `#!/bin/sh\nif [ ! -e '${scratch.root}/failed-once' ]; then : > '${scratch.root}/failed-once'; exit 1; fi\necho "$@" >> '${scratch.root}/parsed'\n`,
        { mode: 0o755 });
      assert.notEqual(scratch.run(shell).status, 0);
      assert.ok(lstatSync(scratch.agy).isFile());
      assert.equal(readFileSync(scratch.agy, "utf8"), AGY_BYTES);
      const retry = scratch.run(shell);
      assert.equal(retry.status, 0, retry.stderr);
      assert.equal(scratch.parsed(), `-r ${scratch.profile}\n`);
      assert.equal(readlinkSync(scratch.agy), scratch.copy);
      assert.equal(readFileSync(scratch.agy, "utf8"), AGY_BYTES);
    } finally {
      rmSync(scratch.root, { recursive: true, force: true });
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
