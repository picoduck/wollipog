/** The host fix for Antigravity's Auto Mode on AppArmor-restricted Linux (Ubuntu 23.10+ default).
 *
 * agy 1.5.14 offers ACP mode `auto` only where its OS terminal sandbox can create unprivileged user
 * namespaces. With `kernel.apparmor_restrict_unprivileged_userns = 1` it logs "Terminal sandbox
 * unavailable: AppArmor restricts unprivileged user namespaces" and withholds `auto`. Ubuntu's
 * answer for a program that needs user namespaces is a profile granting `userns` to that program
 * alone. Setting the sysctl to 0 instead would lift the restriction for everything.
 *
 * A profile attaches to the file the kernel executes. The granted file must be one no unprivileged
 * program can replace: on a user-writable path, any program running as the user could write itself
 * there and gain user namespaces. An agy the user can replace is therefore first installed as a
 * root-owned copy. Its old path becomes a symlink to that copy, so the same launch reaches it, and
 * only the copy is granted. `flags=(unconfined)` keeps agy's own behaviour unchanged, as Ubuntu's
 * profiles for programs that need user namespaces do.
 *
 * Replacing the old path deletes the user's only agy, so the command is one `&&` chain: no step
 * runs after one fails. A failed copy once ran on regardless and left `~/.local/bin/agy` pointing
 * at nothing. The order keeps every stop recoverable by pasting the same command again:
 * - It refuses a source that is already a symlink. The copy never goes through `install`: given a
 *   source that is a symlink to its destination, uutils `install` (Ubuntu 26.04's default) deletes
 *   the destination.
 * - It sets the directory's owner and mode itself. sudo can apply the caller's umask, and a
 *   `0700` directory would hide the copy from its own user, while a writable one would let others
 *   replace the granted path. A new directory gets its mode at creation (`mkdir -m`), so it is
 *   never writable by others even briefly, and an existing one is corrected.
 * - The rename refuses a directory at the copy's path (`mv -T`), which `mv` would otherwise move
 *   the copy into, leaving the old path linked to a directory.
 * - The user's own shell opens the source and root only writes what it is given
 *   (`sudo tee stage < source`). Root never opens a path the user controls, so a program that swaps
 *   the source for a symlink to a root-only file after the `test` gets nothing it couldn't read.
 * - It copies into a staging file of its own (`mktemp`), so two runs never share one, and compares
 *   that with the source before renaming it over the shared copy. Another user's agy may already
 *   point at that copy, so a bad copy must never replace it. The rename also works while the old
 *   copy runs.
 * - It loads the profile before it replaces the old path, which is last. A failed profile load
 *   leaves the old path a regular file, so the same command can simply be run again. */

import { readFileSync, statSync } from "node:fs";
import { dirname, isAbsolute } from "node:path";

export const ANTIGRAVITY_APPARMOR_PROFILE = "wollipog-antigravity";
/** Where a user-replaceable agy is installed root-owned before it is granted. */
export const ANTIGRAVITY_ROOT_OWNED_COPY = "/usr/local/lib/wollipog-antigravity/agy";
const USERNS_RESTRICTION = "/proc/sys/kernel/apparmor_restrict_unprivileged_userns";
/** Characters that AppArmor would read as glob syntax or that would end a quoted path, in the
 * profile's double quotes or the shell's single quotes. */
const UNSAFE_PATH = /["'*?[\]{}^\n\r\\]/u;
/** A Wollipog-managed copy (`<install root>/generations/<id>/agy`): updates replace it in a
 * user-owned directory, so neither granting it nor swapping it for a root-owned copy is safe. */
const MANAGED_GENERATION = /\/generations\/[^/]+\/agy$/u;

interface HostDeps {
  platform?: NodeJS.Platform;
  readFile?: (path: string) => string;
  stat?: (path: string) => { uid: number; mode: number };
}

export function antigravityAppArmorRestrictsUserNamespaces(deps: HostDeps = {}): boolean {
  if ((deps.platform ?? process.platform) !== "linux") return false;
  try {
    return (deps.readFile ?? ((path) => readFileSync(path, "utf8")))(USERNS_RESTRICTION).trim() === "1";
  } catch {
    return false;
  }
}

/** Whether only root can replace `path`: root owns it and every directory above it, and none is
 * group- or world-writable. */
function rootOwned(path: string, stat: NonNullable<HostDeps["stat"]>): boolean {
  for (let current = path; ; current = dirname(current)) {
    const status = stat(current);
    if (status.uid !== 0 || (status.mode & 0o022) !== 0) return false;
    if (current === dirname(current)) return true;
  }
}

/** The exact shell command that gives `executable` (the agy this session launched) user
 * namespaces without letting another program claim them, or undefined where that is not this
 * host's problem or cannot be done safely. */
export function antigravityAppArmorFix(executable: string | undefined, deps: HostDeps = {}): string | undefined {
  if (!executable || !antigravityAppArmorRestrictsUserNamespaces(deps)) return undefined;
  if (!isAbsolute(executable) || UNSAFE_PATH.test(executable)) return undefined;
  try {
    const granted = rootOwned(executable, deps.stat ?? ((path) => statSync(path)));
    if (!granted && MANAGED_GENERATION.test(executable)) return undefined;
    const target = granted ? executable : ANTIGRAVITY_ROOT_OWNED_COPY;
    const profile = `/etc/apparmor.d/${ANTIGRAVITY_APPARMOR_PROFILE}`;
    const source = `'${executable}'`;
    const directory = dirname(ANTIGRAVITY_ROOT_OWNED_COPY);
    return [
      ...(granted ? [] : [
        `test -f ${source} && test ! -L ${source} &&`,
        `sudo mkdir -p -m 0755 ${directory} && sudo chown root:root ${directory} && sudo chmod 0755 ${directory} &&`,
        `wollipog_agy_stage=$(sudo mktemp ${ANTIGRAVITY_ROOT_OWNED_COPY}.XXXXXX) &&`,
        `sudo tee "$wollipog_agy_stage" < ${source} > /dev/null &&`,
        `sudo chmod 0755 "$wollipog_agy_stage" &&`,
        `cmp ${source} "$wollipog_agy_stage" &&`,
        `sudo mv -fT "$wollipog_agy_stage" ${ANTIGRAVITY_ROOT_OWNED_COPY} &&`,
      ]),
      `sudo tee ${profile} > /dev/null <<'EOF' &&`,
      "abi <abi/4.0>,",
      "include <tunables/global>",
      `profile ${ANTIGRAVITY_APPARMOR_PROFILE} "${target}" flags=(unconfined) {`,
      "  userns,",
      "}",
      "EOF",
      `sudo apparmor_parser -r ${profile}${granted ? "" : " &&"}`,
      ...(granted ? [] : [`ln -sfn ${ANTIGRAVITY_ROOT_OWNED_COPY} ${source}`]),
    ].join("\n");
  } catch {
    return undefined;
  }
}
