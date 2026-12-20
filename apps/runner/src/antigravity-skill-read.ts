import { lstatSync, readlinkSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { validSkillName } from "@wollipog/protocol";
import type { DriverOptions } from "./drivers/driver.js";
import { canonicalSkillsDir, skillsStoreRoot } from "./skills.js";
import { cleanAgentCopyFiles } from "./skill-store-copy.js";
import { buildBwrapArgs, bwrapPathMayBeWritable, type BwrapSpawnIsolation } from "./spawn.js";

/** Only the runner's canonical link may cross into the store. Recheck the current
 * assignment, link and content on every request, including after resume or upgrade. */
export function assignedAntigravitySkillReader(
  skills: NonNullable<DriverOptions["antigravitySkills"]>, isolation: BwrapSpawnIsolation,
): (path: string) => boolean {
  const cwd = isolation.protectedWorktree?.path;
  if (!cwd) return () => false;
  const mounts = buildBwrapArgs({ cwd, command: "", args: [] }, isolation);
  const canonical = canonicalSkillsDir(skills.home);
  return (path) => {
    const link = dirname(path);
    const name = basename(link);
    if (!validSkillName(name) || path !== join(canonical, name, "SKILL.md")) return false;
    const digest = skills.digest(name);
    if (typeof digest !== "string" || !/^[a-f0-9]{64}$/u.test(digest)) return false;
    try {
      const store = skillsStoreRoot(realpathSync.native(skills.dataDir));
      const version = join(store, name, digest);
      const file = join(version, "SKILL.md");
      const matches = () => realpathSync.native(canonical) === canonical && readlinkSync(link) === version &&
        realpathSync.native(file) === file && realpathSync.native(path) === file;
      if ([link, path, file].some(target => bwrapPathMayBeWritable(mounts, target)) || !matches()) return false;
      const before = lstatSync(file, { bigint: true });
      if (!before.isFile() || before.nlink !== 1n || !cleanAgentCopyFiles(store, name, digest)) return false;
      const after = lstatSync(file, { bigint: true });
      return before.dev === after.dev && before.ino === after.ino && before.ctimeNs === after.ctimeNs && matches();
    } catch {
      return false;
    }
  };
}
