import { createHash, randomUUID } from "node:crypto";
import { createReadStream, lstatSync, readlinkSync, realpathSync, renameSync, symlinkSync, unlinkSync } from "node:fs";
import { basename, dirname, isAbsolute, join } from "node:path";
import type { AgentDefinition, HarnessUpdateAssessment, HarnessUpdateResultMessage, UpdateHarnessMessage } from "@wollipog/protocol";
import { CLAUDE_CONTROL_CONTRACT_MIN_VERSION, claudeVersionAtLeast } from "./claude-code.js";
import { versionAtLeast } from "./codex-app-server.js";
import { launchTargetStillMatches } from "./resolve.js";
import { applyOrdinary } from "./ordinary-releases.js";
import type { NpmRecovery } from "./npm-recovery.js";

interface Release {
  path: string;
  platform: string;
  arch: string;
  from: string;
  to: string;
  currentSha256: string;
  nextSha256: string;
}

function stable(version: unknown): version is string {
  return typeof version === "string" && /^(?:0|[1-9]\d{0,7})(?:\.(?:0|[1-9]\d{0,7})){2}$/.test(version);
}

function fingerprint(path: string) {
  const s = lstatSync(path, { bigint: true });
  if (!s.isFile() || s.nlink !== 1n || s.size > 1_073_741_824n || (s.mode & 0o6022n) ||
      !(s.mode & 0o100n) || s.uid !== BigInt(process.getuid!())) throw new Error("Unsafe release");
  return [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join("/");
}

/** Only runner configuration grants ownership. Never infer it from a package name,
 * nearby file or command advertised by the executable. */
function inspect(path: string, version: string | undefined) {
  const entries: Release[] = JSON.parse(process.env.WOLLIPOG_HARNESS_RELEASES ?? "[]");
  const matches = entries.filter(entry => entry?.path === path);
  if (!matches.length) return;
  const r = matches[0]!;
  const dir = dirname(path);
  const name = basename(path);
  const owner = process.getuid?.();
  if (matches.length !== 1 || !owner || !isAbsolute(path) || realpathSync(dir) !== dir ||
      join(dir, name) !== path || !["claude", "codex"].includes(name) ||
      r.platform !== process.platform || r.arch !== process.arch ||
      !stable(r.from) || !stable(r.to) || versionAtLeast(r.from, r.to) ||
      !(name === "codex" ? versionAtLeast(r.to) : claudeVersionAtLeast(r.to, CLAUDE_CONTROL_CONTRACT_MIN_VERSION)) ||
      ![r.currentSha256, r.nextSha256].every(x => typeof x === "string" && /^[a-f0-9]{64}$/.test(x)) ||
      r.currentSha256 === r.nextSha256 || (version !== r.from && version !== r.to)) throw new Error("Invalid release");
  const folder = lstatSync(dir);
  if (folder.uid !== owner || (folder.mode & 0o077) || !folder.isDirectory()) throw new Error("Unsafe directory");
  const target = name + "-" + version;
  if (readlinkSync(path) !== target || lstatSync(path).uid !== owner) throw new Error("Different installation");
  const current = join(dir, target);
  const next = join(dir, name + "-" + r.to);
  const offerId = createHash("sha256").update(JSON.stringify([r, fingerprint(current), fingerprint(next)])).digest("hex");
  return { r, current, next, offerId };
}

export async function managedAssessment(path: string, version: string | undefined, compatible: boolean): Promise<HarnessUpdateAssessment | undefined> {
  if (!process.env.WOLLIPOG_HARNESS_RELEASES) return;
  const base = { installedVersion: version, checkedAt: Date.now(), evidenceSource: "Machine operator’s approved release",
    managedExternally: false, channel: "stable" as const };
  try {
    const plan = inspect(path, version);
    if (!plan) return;
    const { r, offerId } = plan;
    if (version === r.to && !compatible) throw new Error("Rediscovery failed");
    if (await digest(plan.next) !== r.nextSha256 ||
        (version === r.from && await digest(plan.current) !== r.currentSha256) ||
        inspect(path, version)?.offerId !== offerId) throw new Error("Release changed");
    return { ...base, operatorApproved: true, latestKnownCompatibleVersion: r.to,
      ...(version === r.to ? { status: "up_to_date", guidance: "Rediscovery confirmed the approved version." } :
        { status: "update_available", offerId,
          guidance: "Finish all sessions on this Machine. Update verifies both files and activates the approved release for new sessions, then checks the installation again." }) };
  } catch {
    return { ...base, channel: "unknown", status: "check_failed",
      guidance: "The managed release could not be confirmed. Check the Machine’s release configuration and files, then rediscover." };
  }
}

async function digest(path: string) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path, { signal: AbortSignal.timeout(30_000) })) hash.update(chunk);
  return hash.digest("hex");
}

export class HarnessUpdater {
  constructor(private readonly recovery?: NpmRecovery) {}
  private busy = false;
  get running(): boolean { return this.busy; }

  async apply(msg: UpdateHarnessMessage, agents: () => readonly AgentDefinition[], idle: () => boolean,
    rediscover: () => Promise<boolean>, supportsOrdinary = false,
    authorizeIdle?: () => Promise<boolean>): Promise<HarnessUpdateResultMessage["outcome"]> {
    if (this.busy || !idle()) return "busy";
    this.busy = true;
    let activated = false;
    try {
      // Ordinary updates re-resolve the exact release at dispatch. Admit only fresh
      // offers, then bound the transfer separately, leaving time for rediscovery.
      const startedAt = Date.now();
      const selected = () => {
        const agent = agents().find(a => a.id === msg.agentId && a.installation?.id === msg.installationId);
        if (!agent?.installation?.targetIdentity || agent.source !== "discovered" || agent.context?.kind !== "native" ||
            agent.bin !== basename(agent.installation.path) ||
            !agent.update?.offerId || agent.update.offerId !== msg.offerId ||
            agent.update.status !== "update_available" || agent.update.managedExternally ||
            (agent.update.releaseManager ? startedAt : Date.now()) - agent.update.checkedAt > 600_000 ||
            process.env.WOLLIPOG_HARNESS_UPDATE_CHECKS === "off" ||
            process.env.WOLLIPOG_HARNESS_UPDATE_PINNED?.split(",").some(x => x.trim() === agent.bin) ||
            !launchTargetStillMatches(agent, agent.context, agent.installation.targetIdentity)) return;
        return agent;
      };
      const candidate = selected();
      if (candidate?.update?.releaseManager) {
        if (!supportsOrdinary || authorizeIdle) return "stale";
        return await applyOrdinary(candidate,
          () => Date.now() - startedAt < 330_000 && idle() && selected() === candidate, rediscover, agents,
          undefined, this.recovery);
      }
      const resolve = () => {
        const agent = selected();
        if (!agent?.installation || agent.command !== agent.installation.path || agent.args.length || !agent.update) return;
        const plan = inspect(agent.command, agent.version);
        if (plan && plan.offerId === msg.offerId && plan.r.from === agent.version &&
            plan.r.to === agent.update.latestKnownCompatibleVersion) return plan;
      };
      const plan = resolve();
      if (!plan) return "stale";
      const { r, current, next } = plan;
      if (await digest(current) !== r.currentSha256 || await digest(next) !== r.nextSha256) return "stale";
      // The control plane never grants a future installation at dispatch. Ask once,
      // only after both hashes pass, and re-inspect everything on the same connection.
      if (authorizeIdle) {
        if (!idle()) return "busy";
        if (!candidate?.update?.operatorApproved || !resolve()) return "stale";
        if (!await authorizeIdle()) return "busy";
      }
      // No await between final session/connection check and commit. Keep both immutable
      // versions. Only the private manager's relative entry link changes.
      if (!idle()) return "busy";
      if (!resolve()) return "stale";
      const temporary = join(dirname(r.path), ".activate-" + randomUUID());
      symlinkSync(basename(next), temporary);
      try { renameSync(temporary, r.path); } catch (error) { unlinkSync(temporary); throw error; }
      activated = true;
      if (!await rediscover()) return "unverified";
      const fresh = agents().find(a => a.installation?.id === msg.installationId && a.command === r.path);
      return fresh?.version === r.to && fresh.update?.status === "up_to_date" &&
        fresh.update.managedExternally === false && fresh.installation?.targetIdentity &&
        launchTargetStillMatches(fresh, { kind: "native" }, fresh.installation.targetIdentity) &&
        await digest(next) === r.nextSha256 ? "verified" : "unverified";
    } catch {
      return activated ? "unverified" : "failed";
    } finally {
      this.busy = false;
    }
  }
}
