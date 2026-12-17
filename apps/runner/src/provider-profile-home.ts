import { lstatSync, realpathSync, type BigIntStats, type Stats } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { isProviderProfileId } from "./provider-profile.js";
import { runManagedProfileCreationHelper, runProfileRootMetadataHelper, withLeaseIoOptions, type ProfileCreationComponent, type ProfileCreationReason } from "./provider-home-lease-io.js";

/**
 * Managed provider profile HOMEs (#3239). An account created through Add Account for a control
 * plane that negotiates provider profiles gets its HOME at `~/.agent-manager/profiles/<profileId>`:
 * one root per SSH account, outside any runner's owner-namespaced data directory, so a replacement
 * runner (a new runner id, hence a new data directory) finds, uses and may retire the same HOME.
 * Existing account homes keep their paths.
 */
export function managedProviderProfileRoot(home = homedir()): string {
  // Keep the configured spelling: persisted accounts and substitution/retirement guards use it.
  return join(home, ".agent-manager", "profiles");
}

export type ManagedProfileDirectoryComponent = ProfileCreationComponent;
export type ManagedProfileDirectoryReason = Exclude<ProfileCreationReason, "created">;

/** Safe metadata for account setup diagnostics. Never retain a filesystem error as its cause:
 * those errors carry paths. Callers may serialize only this fixed vocabulary. */
export class ManagedProfileDirectoryError extends Error {
  readonly code = "managed_profile_directory";
  constructor(readonly component: ManagedProfileDirectoryComponent, readonly reason: ManagedProfileDirectoryReason,
    readonly failureReason?: ProfileCreationReason) {
    super(reason === "already_exists" ? "A managed provider profile with this identity already exists."
      : reason === "may_have_changed" ? "Managed profile directories may have been created. Preserve them and request operator guidance; do not retry automatically."
      : reason.startsWith("unsupported_") ? "Managed provider profile creation could not be verified on this Machine. Preserve the directories and request operator guidance."
      : reason === "unavailable" ? "The managed provider profile directory could not be created."
      : "The managed provider profile directory is not a private directory.");
  }
  toJSON(): { code: string; component: ManagedProfileDirectoryComponent; reason: ManagedProfileDirectoryReason; failureReason?: ProfileCreationReason } {
    return { code: this.code, component: this.component, reason: this.reason, ...(this.failureReason ? { failureReason: this.failureReason } : {}) };
  }
}

function privateDirectoryReason(stat: Stats): ManagedProfileDirectoryReason | undefined {
  if (stat.isSymbolicLink()) return "symlink";
  if (!stat.isDirectory()) return "not_directory";
  if (typeof process.getuid === "function" && stat.uid !== process.getuid()) return "wrong_owner";
  if ((stat.mode & 0o022) !== 0) return "group_or_other_write";
  return undefined;
}

/** A directory this runner may treat as private: a real directory (never a link) owned by this OS
 * account and not writable by group or others. */
function privateDirectory(stat: Stats): boolean {
  return privateDirectoryReason(stat) === undefined;
}

/** The two components Wollipog owns, `.agent-manager` and `profiles`, are private real
 * directories; the SSH account's home above them is the operator's. */
function verifiedRoot(root: string): boolean {
  try {
    return privateDirectory(lstatSync(dirname(root))) && privateDirectory(lstatSync(root));
  } catch {
    return false;
  }
}

/** How managed profile creation may treat Wollipog's own roots when they are group-writable. */
export interface ManagedProfileRootOptions {
  /**
   * Whether a root owned by `uid` whose group `gid` may write it can be tightened in place
   * (group and other write removed) instead of refused. Return true only when that group grants
   * no one the runner does not already trust: a proven user-private group, or a Machine whose
   * owner chose Personal Machine. A throw counts as false. Absent, such roots are refused.
   */
  groupWriteRepair?: (uid: number, gid: number) => boolean;
}

/**
 * Before creation, remove group/other write from `.agent-manager` and then `profiles` when each is
 * group-writable (never world-writable) and `trust` accepts its owner and group. The native helper
 * inspects each root through pinned no-follow descriptors and repairs only the exact snapshot it
 * reported, which binds the owner, group and mode trusted here. A state that does not qualify, an
 * untrusted group, or a repair refused before any change leaves the root as it is: creation then
 * judges every component as it is now and keeps its refusal. Once a repair was requested, only a
 * verified `repaired` result continues; an uncertain, lost or malformed result throws
 * `may_have_changed` for that root, so Add Account stops and the change stays visible.
 * Linux only, like operator repair; Darwin roots are never changed.
 */
function tightenTrustedGroupWrite(osHome: string, trust: (uid: number, gid: number) => boolean,
  metadata: typeof runProfileRootMetadataHelper): void {
  // The helper refuses any root this account does not own, so the trusted owner is this account.
  const uid = process.getuid?.();
  if (uid === undefined) return;
  for (const component of ["manager_root", "profiles_root"] as const) {
    let row: Record<string, unknown> | null;
    try {
      // While `.agent-manager` stays group-writable, a profiles_root inspection reports it instead.
      row = metadata("inspect", osHome, component) as Record<string, unknown> | null;
      if (!row || row.ok !== false || row.component !== component || row.reason !== "group_or_other_write" ||
          row.repairable !== true || typeof row.identity !== "string" || !Number.isSafeInteger(row.gid) ||
          !Number.isSafeInteger(row.mode) || ((row.mode as number) & 0o002) !== 0 || ((row.mode as number) & 0o020) === 0) continue;
      if (!trust(uid, row.gid as number)) continue;
    } catch { continue; /* nothing was changed; creation reports the root's current state */ }
    let repaired: Record<string, unknown> | null;
    try { repaired = metadata("repair", osHome, component, row.identity) as Record<string, unknown> | null; }
    catch { throw new ManagedProfileDirectoryError(component, "may_have_changed"); }
    if (repaired?.ok === true && repaired.component === component && repaired.reason === "repaired" && repaired.repairable === false) continue;
    // The helper reports these only before it changes anything, about this root or an ancestor it
    // checks first. Any other answer, including a malformed one, may follow a change.
    if (repaired?.ok === false && repaired.repairable === false && typeof repaired.reason === "string" &&
        REPAIR_REFUSALS.has(repaired.reason) && typeof repaired.component === "string" &&
        (repaired.component === component || repaired.component === "os_home" ||
         (component === "profiles_root" && repaired.component === "manager_root"))) continue;
    throw new ManagedProfileDirectoryError(component, "may_have_changed");
  }
}
const REPAIR_REFUSALS = new Set(["symlink", "not_directory", "wrong_owner", "group_or_other_write", "unavailable", "unsafe_ancestry",
  "unsupported_acl", "unsupported_layout", "identity_changed"]);

/**
 * Create the HOME of a new managed profile: `.agent-manager` and `profiles` are created 0700 when
 * missing and must be private real directories, and `<profileId>` itself must not exist yet. POSIX
 * only after a capability-checked, descriptor-relative Linux/Darwin helper operation.
 * `root` is trusted runner context (production constructs it from homedir),
 * never a wire/CLI path: even in synthetic contexts it must have the exact fixed layout.
 * Options carry the trusted runner staging directory and group-write trust; `create` and
 * `rootMetadata` are in-process test seams.
 */
export function createManagedProviderProfileHome(root: string, profileId: string, platform: NodeJS.Platform = process.platform,
  options: ManagedProfileRootOptions & { helperDataDir?: string; create?: typeof runManagedProfileCreationHelper;
    rootMetadata?: typeof runProfileRootMetadataHelper } = {}): string {
  if (platform !== "linux" && platform !== "darwin") throw new ManagedProfileDirectoryError("profile_home", "unsupported_platform");
  const osHome = dirname(dirname(root));
  if (!isAbsolute(root) || root !== resolve(root) || root !== managedProviderProfileRoot(osHome) || !isProviderProfileId(profileId))
    throw new ManagedProfileDirectoryError("profile_home", "unsupported_layout");
  // Canonicalize ONLY the trusted OS-home context for native no-follow traversal. Never resolve
  // owned components or rewrite persisted account paths, which would change their classification.
  let canonicalOsHome: string;
  let homeIdentity: BigIntStats;
  try { canonicalOsHome = realpathSync(osHome); homeIdentity = lstatSync(canonicalOsHome, { bigint: true }); }
  catch { throw new ManagedProfileDirectoryError("os_home", "unavailable"); }
  if (!homeIdentity.isDirectory() || homeIdentity.isSymbolicLink()) throw new ManagedProfileDirectoryError("os_home", "identity_changed");
  const result = withLeaseIoOptions({ ...(options.helperDataDir === undefined ? {} : { helperDataDir: options.helperDataDir }),
    providerHome: join(managedProviderProfileRoot(canonicalOsHome), profileId) },
  () => {
    if (platform === "linux" && options.groupWriteRepair)
      tightenTrustedGroupWrite(canonicalOsHome, options.groupWriteRepair, options.rootMetadata ?? runProfileRootMetadataHelper);
    return (options.create ?? runManagedProfileCreationHelper)(canonicalOsHome, profileId);
  });
  if (!result.ok) throw new ManagedProfileDirectoryError(result.component, result.reason === "created" ? "may_have_changed" : result.reason, result.failureReason);
  // A concurrent alias rename cannot claim a clean refusal: the canonical target may now hold
  // new directories. Keep the primary helper failure above if one was reported.
  let currentOsHome: string;
  let currentIdentity: BigIntStats;
  try { currentOsHome = realpathSync(osHome); currentIdentity = lstatSync(currentOsHome, { bigint: true }); }
  catch { throw new ManagedProfileDirectoryError("os_home", "may_have_changed", "unavailable"); }
  if (currentOsHome !== canonicalOsHome || !currentIdentity.isDirectory() || currentIdentity.isSymbolicLink() ||
      currentIdentity.dev !== homeIdentity.dev || currentIdentity.ino !== homeIdentity.ino ||
      currentIdentity.uid !== homeIdentity.uid || currentIdentity.mode !== homeIdentity.mode)
    throw new ManagedProfileDirectoryError("os_home", "may_have_changed", "identity_changed");
  return join(root, profileId);
}

/**
 * The identity a managed profile HOME must hold: the account's recorded `profileId` when its
 * directory is exactly `<root>/<profileId>`. Undefined for every other account HOME, including
 * existing (legacy-path) HOMEs that adopted a profile, whose removal is unchanged.
 */
export function managedProviderProfileIdFor(root: string | undefined, account: { directory: string; profileId?: string | undefined }): string | undefined {
  if (root === undefined || !account.profileId || !isProviderProfileId(account.profileId)) return undefined;
  return resolve(account.directory) === join(resolve(root), account.profileId) ? account.profileId : undefined;
}

/**
 * Whether `directory` is exactly the managed profile HOME `<root>/<profileId>` of the account that
 * recorded `profileId`: the path names it, its ancestry is private and link-free, and it resolves
 * to itself. Only such a HOME may be deleted from this root; anything else, including an
 * operator-configured account pointing into the root, is left alone.
 */
export function isManagedProviderProfileHome(root: string, directory: string, profileId: string | undefined): boolean {
  if (!profileId || !isProviderProfileId(profileId)) return false;
  const path = resolve(directory);
  if (dirname(path) !== resolve(root) || basename(path) !== profileId) return false;
  if (!verifiedRoot(resolve(root))) return false;
  try {
    const stat = lstatSync(path);
    if (!stat.isDirectory() || stat.isSymbolicLink()) return false;
    return realpathSync(path) === join(realpathSync(resolve(root)), profileId);
  } catch {
    return false;
  }
}
