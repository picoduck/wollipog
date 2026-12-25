import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readlinkSync, rmdirSync, rmSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { AgentDefinition } from "@wollipog/protocol";
import { absent, digest, entryId, fingerprint, inventory, mover, readReceipt, writeReceipt } from "./npm-activation-fs.js";
import { directories, npmPrefix, owned } from "./npm-layout.js";
import { executableTargetIdentity, installationId, launchTargetStillMatches } from "./resolve.js";

type Package = Awaited<ReturnType<typeof fingerprint>>;
type Machine = {
  dataDir: string;
  ownerHash: string;
  runnerId: string;
  log: (message: string) => void;
};
interface Receipt {
  operation: string;
  machine: string;
  path: string;
  installation: string;
  prefix: string;
  platform: string;
  manager: string;
  parent: string;
  stage: string;
  stageId: string;
  previous: Package;
  replacement: Package;
}

function permitted() {
  return process.env.WOLLIPOG_HARNESS_UPDATE_CHECKS !== "off" &&
    !process.env.WOLLIPOG_HARNESS_UPDATE_PINNED?.split(",").some(name => name.trim() === "codex");
}

function layout(home: string, path: string) {
  const prefix = npmPrefix(home, path);
  if (!prefix) throw new Error("Unsupported prefix");
  const { node, npm, root, platform } = prefix;
  const manager = digest([entryId(prefix.prefix), entryId(path), readlinkSync(path),
    entryId(join(dirname(node), "npm")), executableTargetIdentity(node), executableTargetIdentity(npm)]);
  return { prefix: prefix.prefix, platform, manager, parent: entryId(dirname(root)) };
}

function same(path: string, pkg: Package) {
  return entryId(path) === pkg.id && inventory(path).metadata === pkg.metadata;
}

type Checkpoint = "prepared" | "backed-up" | "activated" | "restored" | "unlocked";
type Verification = (agents: readonly AgentDefinition[]) => void;

/** Only an authorized update writes a receipt inside the leased Machine data directory.
 * The second, exclusive file interlocks runners sharing an npm prefix. Neither a prefix
 * marker nor a backup name can initiate recovery. */
export class NpmRecovery {
  private readonly journal: string;
  private readonly owner: string;
  private recovering = false;
  get running() { return this.recovering; }

  constructor(private readonly machine: Machine, private readonly home = homedir(),
    private readonly checkpoint?: (point: Checkpoint) => void) {
    this.journal = join(machine.dataDir, "codex-npm-recovery-v1");
    this.owner = digest([machine.ownerHash, machine.runnerId]);
  }

  private entries() {
    try {
      if (absent(this.journal)) return [];
      directories(this.machine.dataDir, this.journal);
      if (owned(this.journal, true).mode & 0o077) throw new Error("Unsafe journal");
      return readdirSync(this.journal).filter(name => /^[a-f0-9]{16}\.(json|retired)$/.test(name));
    } catch {
      this.machine.log("Codex recovery cannot read its private journal. Inspect runner data directory permissions.");
      return [];
    }
  }

  get pending() { return this.entries().length > 0; }

  reportRetained(installation: string, backup: string) {
    this.machine.log(`Codex recovery [${installation}] completed the switch but the installation remains unverified. ` +
      `After verifying or repairing this prefix, inspect and archive ${basename(backup)} manually.`);
  }

  blocked(installation: string, root: string) {
    return this.entries().some(name => name.split(".")[0] === installation) ||
      !absent(join(dirname(root), ".wollipog-codex-pending"));
  }

  holdsStage(installation: string, directory: string) {
    if (!this.entries().includes(installation + ".json")) return false;
    try {
      const receipt: Receipt = JSON.parse(readReceipt(join(this.journal, installation + ".json")));
      return receipt.stage === basename(directory);
    } catch { return true; }
  }

  private paths(r: Receipt) {
    if (r.machine !== this.owner || typeof r.path !== "string" ||
        installationId({ kind: "native" }, r) !== r.installation ||
        typeof r.operation !== "string" || !/^[a-f0-9-]{36}$/.test(r.operation) ||
        typeof r.stage !== "string" || !/^\.wollipog-release-[a-zA-Z0-9]{6}$/.test(r.stage) ||
        ![r.previous.version, r.replacement.version].every(v => typeof v === "string" && /^\d+\.\d+\.\d+$/.test(v))) {
      throw new Error("Invalid receipt");
    }
    const current = layout(this.home, r.path);
    if (current.prefix !== r.prefix || current.platform !== r.platform ||
        current.manager !== r.manager || current.parent !== r.parent) throw new Error("Manager changed");
    const parent = join(current.prefix, "lib/node_modules/@openai");
    return {
      file: join(this.journal, r.installation + ".json"),
      retired: join(this.journal, r.installation + ".retired"),
      lock: join(parent, ".wollipog-codex-pending"),
      root: join(parent, "codex"),
      backup: join(parent, ".codex-backup-" + r.operation),
      staged: join(parent, r.stage, "codex"),
    };
  }

  private confirm(r: Receipt) {
    const paths = this.paths(r);
    directories(this.machine.dataDir, this.journal);
    if (readReceipt(paths.file) !== JSON.stringify(r) || readReceipt(paths.lock) !== digest(r)) {
      throw new Error("Operation changed");
    }
    return paths;
  }

  private retire(r: Receipt) {
    const { file, retired } = this.confirm(r);
    // Once retired, the record can release only its own lock, never move a package.
    mover(this.machine.dataDir, entryId(this.journal))(file, retired, entryId(file));
    this.finishRetirement(r);
  }

  private finishRetirement(r: Receipt) {
    const { retired, lock } = this.paths(r);
    if (readReceipt(retired) !== JSON.stringify(r)) throw new Error("Retired receipt changed");
    if (!absent(lock) && readReceipt(lock) === digest(r)) unlinkSync(lock);
    this.checkpoint?.("unlocked");
    unlinkSync(retired);
  }

  private cleanVerified(r: Receipt, expected: Package) {
    const { backup, staged } = this.paths(r);
    // Discard only the exact obsolete package. Leave unexpected files in place.
    if (expected === r.replacement && same(backup, r.previous)) rmSync(backup, { recursive: true });
    const dir = dirname(staged);
    if (absent(dir) || entryId(dir) !== r.stageId) return;
    directories(this.home, dir);
    if (expected === r.previous && !absent(staged) && same(staged, r.replacement)) rmSync(staged, { recursive: true });
    if (readdirSync(dir).length === 0) rmdirSync(dir);
  }

  async activate(path: string, installation: string, from: string, to: string, staged: string, valid: () => boolean) {
    const facts = layout(this.home, path);
    const stage = basename(dirname(staged));
    const stageId = entryId(dirname(staged));
    const root = join(facts.prefix, "lib/node_modules/@openai/codex");
    const move = mover(this.machine.dataDir, facts.parent);
    const previous = await fingerprint(this.home, root, from, facts.platform);
    const replacement = await fingerprint(this.home, staged, to, facts.platform);
    const r = { ...facts, operation: randomUUID(), machine: this.owner, path, installation, stage, stageId, previous, replacement };
    const paths = this.paths(r);
    if (paths.staged !== staged || !permitted() || !valid()) return;
    if (absent(this.journal)) mkdirSync(this.journal, { mode: 0o700 });
    directories(this.machine.dataDir, this.journal);
    if (owned(this.journal, true).mode & 0o077) throw new Error("Unsafe journal");
    writeReceipt(paths.file, JSON.stringify(r));
    try { writeReceipt(paths.lock, digest(r)); }
    catch (error) {
      if (readReceipt(paths.file) === JSON.stringify(r)) unlinkSync(paths.file);
      throw error;
    }
    this.checkpoint?.("prepared");
    this.confirm(r);
    directories(this.home, staged);
    if (entryId(dirname(staged)) !== stageId) throw new Error("Stage changed");
    if (!same(root, previous) || !same(staged, replacement) || !absent(paths.backup) || !permitted() || !valid()) {
      this.retire(r);
      return;
    }
    move(root, paths.backup, previous.id);
    this.checkpoint?.("backed-up");
    try {
      move(staged, root, replacement.id, stageId);
    } catch (error) {
      // No await since the final idle check. Never replace a competing destination.
      this.confirm(r);
      if (absent(root) && same(paths.backup, previous) && same(staged, replacement)) {
        move(paths.backup, root, previous.id);
      }
      throw error;
    }
    this.checkpoint?.("activated");
    return () => {
      this.confirm(r);
      if (!same(root, replacement) || !same(paths.backup, previous)) throw new Error("Activation changed");
      this.retire(r);
      return paths.backup;
    };
  }

  /** Called only by serialized discovery. Keep the receipt until the *new* inventory confirms
   * the exact native installation. Never finish installing a release on restart. */
  async beforeDiscovery(idle: () => boolean): Promise<Verification> {
    const checks: Verification[] = [];
    if (this.recovering) return () => {};
    this.recovering = true;
    try {
      for (const name of this.entries()) {
        const report = (message: string) => this.machine.log(`Codex recovery [${name.slice(0, 16)}] ${message}`);
        const allowed = () => permitted() && idle();
        if (!allowed()) {
          report("deferred. Check Machine policy, finish sessions and choose Check Again.");
          break;
        }
        let reason = "the Machine record, npm prefix or operation marker could not be confirmed";
        try {
          const r: Receipt = JSON.parse(readReceipt(join(this.journal, name)));
          if (name === r.installation + ".retired") {
            this.finishRetirement(r);
            continue;
          }
          if (name !== r.installation + ".json") throw new Error("Wrong receipt");
          const { root, backup, staged } = this.confirm(r);
          const verify = async (path: string, pkg: Package) => {
            if (digest(await fingerprint(this.home, path, pkg.version, r.platform)) !== digest(pkg)) {
              throw new Error("Package changed");
            }
          };
          let expected = r.previous;
          if (absent(root)) {
            // The staged directory disappears on successful activation. Its continued presence
            // distinguishes a torn switch from a later uninstall of the new release.
            reason = "exclusive rename is unavailable";
            const move = mover(this.machine.dataDir, r.parent);
            reason = "the staged package is missing or changed";
            await verify(staged, r.replacement);
            reason = "the backup is missing or changed";
            await verify(backup, r.previous);
            reason = "the operation changed or the destination could not be claimed exclusively";
            this.confirm(r);
            directories(this.home, staged);
            if (entryId(dirname(staged)) !== r.stageId || !same(backup, r.previous) ||
                !same(staged, r.replacement) || !allowed()) throw new Error("State changed");
            move(backup, root, r.previous.id);
            this.checkpoint?.("restored");
          } else {
            // Crash before the first move, after the second move, or after a restore.
            // Only verify an existing destination. Retire a completed switch even
            // if App Server is unsupported so a later update can repair it.
            reason = "the destination conflicts with the recorded update";
            if (!absent(backup)) {
              if (!absent(staged)) throw new Error("Conflicting destination");
              expected = r.replacement;
              await verify(backup, r.previous);
            }
            await verify(root, expected);
            if (expected === r.replacement) {
              if (!same(backup, r.previous) || !allowed()) throw new Error("State changed");
              this.retire(r);
            }
          }
          checks.push(agents => {
            try {
              const fresh = agents.find(a => a.source === "discovered" && a.context?.kind === "native" &&
                a.bin === "codex" && a.installation?.id === r.installation && a.installation.path === r.path);
              if (!fresh?.installation?.targetIdentity || fresh.version !== expected.version ||
                  fresh.command !== join(r.prefix, "bin/node") || fresh.args.length !== 1 || fresh.args[0] !== r.path ||
                  fresh.codexAppServer?.status !== "supported" || fresh.codexAppServer.revalidation ||
                  !launchTargetStillMatches(fresh, { kind: "native" }, fresh.installation.targetIdentity) ||
                  !same(root, expected) || !allowed()) throw new Error("Rediscovery failed");
              if (expected === r.previous) this.retire(r);
              try { this.cleanVerified(r, expected); }
              catch { report("left recovery files for manual inspection."); }
              report("verified the installed package through rediscovery.");
            } catch {
              if (expected === r.replacement) this.reportRetained(r.installation, backup);
              else report("remains unverified. Inspect the installation and choose Check Again.");
            }
          });
        } catch {
          report(allowed() ? `stopped because ${reason}. Inspect the journal and backup before manual repair.`
            : "deferred. Check Machine policy, finish sessions and choose Check Again.");
        }
      }
    } finally { this.recovering = false; }
    return agents => { for (const check of checks) check(agents); };
  }
}
