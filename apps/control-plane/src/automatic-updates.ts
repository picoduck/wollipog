import { createHash, randomUUID } from "node:crypto";
import {
  PROTOCOL_VERSION, runnerSupportsProtocol, type AutomaticUpdateActivity as Activity,
  type AutomaticUpdateChange, type AutomaticUpdateTarget as Target, type MachineUpdates, type RunnerView,
} from "@wollipog/protocol";
import type { FastifyInstance, FastifyRequest } from "fastify";
import type { BoxOrchestrator } from "./box-orchestrator.js";
import type { ControlPlaneDb } from "./db.js";
import type { Hub } from "./hub.js";
import { humanGlobalResourceAuthorizationError, type HumanPrincipal } from "./identity.js";
import { RUNNER_RELEASE_TAG } from "./release-version.js";

const route = "/api/automatic-updates";
const hour = 3_600_000;
const attempts = 3;
const uncertain = "Verify the installed version in Machines. Review the update manually.";
const hash = (parts: unknown[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex");

type Consent = Pick<HumanPrincipal, "userId" | "organizationId" | "deviceId"> &
  Omit<Target, "supported"> & {
    generation: string;
    offer?: string;
    since: number;
    failures: number;
    retryAt?: number;
    done?: boolean;
    preparing?: Activity;
    awaitingGrant?: boolean;
  };
interface State {
  revision: string;
  excluded: boolean;
  consents: Consent[];
  activity: Activity[];
}
interface Candidate {
  target: Pick<Target, "id" | "name" | "source" | "supported">;
  from: string;
  to: string;
  offer?: string;
  install?: { agentId: string; installationId: string; offerId: string };
  triple?: string;
}

function record(state: State, item: Activity) {
  if (item.outcome === "Deferred") {
    const index = state.activity.findIndex(a => a.name === item.name);
    const last = state.activity[index];
    // Reasons can alternate every tick. Keep one current delay per installation.
    if (last?.outcome === "Deferred") {
      if (last.detail === item.detail && last.to === item.to && last.from === item.from) return false;
      state.activity.splice(index, 1);
    }
  }
  state.activity.unshift(item);
  state.activity.length = Math.min(50, state.activity.length);
  return true;
}

/** The dashboard edits one policy at a time with an optimistic revision.
 * Only the server schedules work and supplies the actual release identity. */
export class AutomaticUpdates {
  private readonly grants = new Map<string, { runnerId: string; check: () => boolean }>();
  private readonly running = new Set<string>();

  constructor(
    private db: ControlPlaneDb,
    private hub: Pick<Hub, "isRunnerOnline" | "requestFromRunner">,
    private boxes: Pick<BoxOrchestrator, "downloadRunnerRelease">,
    private installations: Set<string>,
    private now = Date.now,
  ) {}

  private read(id: string): State {
    const raw = this.db.automaticUpdateState(id);
    return raw ? JSON.parse(raw) : { revision: "0", excluded: false, consents: [], activity: [] };
  }

  private save(id: string, state: State) {
    this.db.saveAutomaticUpdateState(id, JSON.stringify(state));
  }

  private candidates(runner: RunnerView): Candidate[] {
    const { runnerId, protocolVersion } = runner;
    const boxId = this.db.boxIdForRunner(runnerId);
    const box = boxId ? this.db.getBox(boxId) : null;
    const scope = this.db.runnerScope(runnerId);
    const identity = [runnerId, scope, runner.hostname, runner.os, box && [boxId, box.createdAt, box.sshTarget]];
    const ready = !!scope && runner.status === "online" && this.hub.isRunnerOnline(runnerId) &&
      (!boxId || (box?.status === "online" && !this.db.boxHasPendingLegacyDataAdoption(boxId))) &&
      protocolVersion != null && protocolVersion <= PROTOCOL_VERSION;
    const result: Candidate[] = [];
    if (box?.triple && box.deployedVersion && runner.version) {
      result.push({
        target: { id: hash([...identity, "runner", box.triple]), name: "Managed SSH Runner",
          source: "Wollipog release cache · " + box.triple, supported: ready ? "download" : null },
        from: runner.version, to: RUNNER_RELEASE_TAG, triple: box.triple,
        offer: hash([box.triple, box.deployedVersion, RUNNER_RELEASE_TAG]),
      });
    }
    // The runner separately checks the age of its assessment on its own clock.
    const received = this.db.runnerAgentsRefreshedAt(runnerId);
    const age = received == null ? Infinity : this.now() - received;
    for (const agent of runner.agents) {
      const { installation, update, version } = agent;
      if (!installation?.targetIdentity || !version || update?.operatorApproved !== true || update.releaseManager ||
          update.managedExternally !== false || update.channel !== "stable" || agent.source !== "discovered" ||
          agent.context?.kind !== "native" || update.installedVersion !== version ||
          !update.latestKnownCompatibleVersion || !["up_to_date", "update_available"].includes(update.status)) continue;
      const available = update.status === "update_available";
      const offerId = update.offerId;
      if (available && (!offerId || !/^[a-f0-9]{64}$/.test(offerId))) continue;
      const supported = ready && runner.agentsRefreshed && age >= 0 && age <= 600_000 &&
        runnerSupportsProtocol(protocolVersion, "automaticHarnessUpdates");
      result.push({
        target: { id: hash([...identity, "operator", installation.id, installation.path, agent.id]),
          name: agent.name, source: "Machine-approved release · " + installation.path,
          supported: supported ? "idle" : null },
        from: version, to: update.latestKnownCompatibleVersion,
        ...(available && offerId ? { offer: hash([version, update.latestKnownCompatibleVersion, offerId]),
          install: { agentId: agent.id, installationId: installation.id, offerId } } : {}),
      });
    }
    return result;
  }

  private allowed(principal: HumanPrincipal | null, id: string) {
    return !!principal && !humanGlobalResourceAuthorizationError("PUT", route, principal) &&
      this.db.canManageRunner(principal, id);
  }

  list(principal: HumanPrincipal): MachineUpdates[] {
    const runners = this.db.listRunners().filter(runner => this.allowed(principal, runner.runnerId));
    const names = runners.map(runner => runner.displayName || runner.hostname);
    return runners.map((runner, index) => {
      const { runnerId } = runner;
      const { revision, excluded, consents, activity } = this.read(runnerId);
      const targets = this.candidates(runner).map(({ target }): Target => {
        const saved = consents.find(c => c.id === target.id);
        return { ...target, hours: saved?.hours ?? 24, policy: saved?.policy ?? "notify" };
      });
      // Keep revocation available after a pin, disconnect or removal.
      for (const { id, name, source, hours, policy } of consents) {
        if (!targets.some(t => t.id === id)) targets.push({ id, name, source, hours, policy, supported: null });
      }
      const name = names[index]!;
      return { runnerId, name: names.indexOf(name) === names.lastIndexOf(name) ? name : name + " · " + runnerId, revision, excluded, targets,
        activity: [...consents.flatMap(c => c.preparing ?? []), ...activity] };
    });
  }

  change(principal: HumanPrincipal, input: AutomaticUpdateChange): boolean {
    if (!input || typeof input.runnerId !== "string" || !this.allowed(principal, input.runnerId)) return false;
    const id = input.runnerId;
    const runner = this.db.getRunner(id);
    const state = this.read(id);
    if (!runner || input.revision !== state.revision) return false;
    if ("excluded" in input) {
      if (typeof input.excluded !== "boolean") return false;
      state.excluded = input.excluded;
      if (input.excluded) state.consents = [];
    } else {
      const previous = state.consents.find(c => c.id === input.id);
      state.consents = state.consents.filter(c => c !== previous);
      if (input.policy === "notify") {
        if (!previous) return false;
      } else {
        const target = this.candidates(runner).find(c => c.target.id === input.id)?.target;
        if (state.excluded || !target?.supported || target.supported !== input.policy ||
            !Number.isInteger(input.hours) || input.hours < 0 || input.hours > 720) return false;
        const { userId, deviceId, organizationId } = principal;
        state.consents.push({ userId, deviceId, organizationId, id: target.id, name: target.name, source: target.source,
          generation: randomUUID(), hours: input.hours, policy: input.policy, since: this.now(), failures: 0 });
      }
    }
    state.revision = randomUUID();
    this.save(id, state);
    return true;
  }

  private authorized(id: string, consent: Consent) {
    const { userId, organizationId, deviceId } = consent;
    const principal = this.db.operatingHumanPrincipal(userId, organizationId);
    return this.allowed(principal, id) && (!deviceId || this.db.listDevices().some(device =>
      device.deviceId === deviceId && device.userId === userId && device.organizationId === organizationId));
  }

  private idle(runner: RunnerView) {
    return runner.antigravitySetup?.managedInstall?.operation?.status !== "running" &&
      !runner.providerLogins?.some(login => ["starting", "awaiting_code", "waiting_for_provider"].includes(login.status)) &&
      !this.db.hasAutomaticUpdateWork(runner.runnerId);
  }

  /** Consume exactly once in the authenticated runner frame handler. The reply
   * goes out synchronously ahead of later launches on this connection. */
  authorize(id: string, requestId: string) {
    const grant = this.grants.get(requestId);
    if (!grant || grant.runnerId !== id) return false;
    this.grants.delete(requestId);
    return grant.check();
  }

  async tick() {
    for (const id of this.db.automaticUpdateMachines()) {
      if (this.running.has(id)) continue;
      this.running.add(id);
      try {
        for (const { generation } of this.read(id).consents) {
          await this.consider(id, generation);
        }
      } finally { this.running.delete(id); }
    }
  }

  private async consider(id: string, generation: string) {
    const state = this.read(id);
    const consent = state.consents.find(c => c.generation === generation);
    if (!consent || state.excluded) return;
    if (consent.preparing) {
      // Only a transfer or provably ungranted preparation is safe to retry after a crash.
      const retryable = consent.policy === "download" || consent.awaitingGrant;
      this.finish(id, state, consent, consent.preparing, retryable ? "Failed" : "Unverified");
      return;
    }
    const runner = this.db.getRunner(id);
    if (!runner) return;
    const item = this.candidates(runner).find(c => c.target.id === consent.id);
    const at = this.now();
    const entry = { name: consent.name + " · " + consent.source, at, from: item?.from ?? "", to: item?.to ?? "" };
    const defer = (detail: string) => {
      if (record(state, { ...entry, outcome: "Deferred", detail })) this.save(id, state);
    };
    if (!this.authorized(id, consent)) {
      state.revision = randomUUID();
      state.consents = state.consents.filter(c => c !== consent);
      record(state, { ...entry, outcome: "Deferred", detail: "Access changed. An administrator must opt in again." });
      this.save(id, state);
      return;
    }
    if (!item || item.target.supported !== consent.policy) return defer("Check the Machine connection, pins and release source.");
    if (!item.offer) return;
    if (consent.offer !== item.offer) {
      consent.offer = item.offer;
      consent.since = at;
      consent.failures = 0;
      consent.done = false;
      delete consent.retryAt;
      this.save(id, state);
    }
    if (consent.done || consent.failures >= attempts || (consent.retryAt ?? 0) > at) return;
    if (item.install && at - consent.since < consent.hours * hour) {
      return defer("Waiting for the " + consent.hours + "-hour stabilization period.");
    }
    if (item.install && (this.installations.has(id) || !this.idle(runner))) {
      return defer("Waiting for work and pending decisions to finish.");
    }
    consent.preparing = { ...entry, outcome: "Preparing", detail: "Checking the release." };
    consent.awaitingGrant = !!item.install;
    this.save(id, state);
    let outcome: Activity["outcome"] = "Failed";
    try {
      if (item.triple) {
        const digest = await this.boxes.downloadRunnerRelease(item.triple);
        const boxId = this.db.boxIdForRunner(id);
        outcome = boxId && this.db.getBox(boxId)?.deployedVersion === digest.slice(0, 16) ? "Current" : "Downloaded";
      } else if (item.install) {
        this.installations.add(id);
        try {
          outcome = await this.install(runner, consent, item, item.install);
        } finally { this.installations.delete(id); }
      }
    } catch {
      outcome = item.install ? "Unverified" : "Failed";
    }

    // Never restore an old policy over a concurrent edit, even for a different installation.
    if (this.db.getRunner(id)) this.finish(id, this.read(id), consent, entry, outcome);
  }

  private finish(id: string, latest: State, consent: Consent, entry: Pick<Activity, "name" | "from" | "to">,
    outcome: Activity["outcome"]) {
    const current = latest.consents.find(c => c.generation === consent.generation);
    const failures = consent.failures + 1;
    if (current) {
      delete current.preparing;
      delete current.awaitingGrant;
      if (outcome === "Failed") {
        current.failures = failures;
        current.retryAt = this.now() + failures * hour;
      } else if (outcome !== "Deferred") current.done = true;
    }
    const detail = outcome === "Installed" ? "Rediscovery verified the installed version."
      : outcome === "Current" ? "The deployed build matches the release."
      : outcome === "Downloaded" ? "Review the cached build in Choose Updates before restarting."
      : outcome === "Deferred" ? "Waiting for an idle Machine and current approval."
      : outcome === "Unverified" ? uncertain
      : failures < attempts && current ? "Check the release source. Automatic retry in " + failures + (failures === 1 ? " hour." : " hours.")
      : "Check the source and file permissions, then review manually.";
    record(latest, { ...entry, at: this.now(), outcome, detail });
    this.save(id, latest);
  }

  private async install(runner: RunnerView, consent: Consent, item: Candidate, install: NonNullable<Candidate["install"]>): Promise<Activity["outcome"]> {
    const { runnerId } = runner;
    const requestId = randomUUID();
    let granted = false;
    this.grants.set(requestId, { runnerId, check: () => {
      const state = this.read(runnerId);
      const fresh = this.db.getRunner(runnerId);
      const active = state.consents.find(c => c.generation === consent.generation);
      if (!fresh || fresh.connectedAt !== runner.connectedAt || state.excluded || !active?.preparing ||
          !this.authorized(runnerId, active) || !this.idle(fresh) ||
          this.now() - active.since < active.hours * hour) return false;
      if (!active.awaitingGrant || !this.candidates(fresh).some(c => c.target.id === active.id &&
          c.target.supported === "idle" && c.offer === item.offer && c.install?.offerId === install.offerId)) return false;
      // Persist the commitment before the grant can leave the server. If we crash
      // after this write, a replacement scheduler must not assume the link is unchanged.
      delete active.awaitingGrant;
      this.save(runnerId, state);
      granted = true;
      return true;
    } });
    try {
      const result = await this.hub.requestFromRunner(runnerId, requestId, {
        type: "prepare_idle_harness_update", runnerId, requestId, ...install,
      }, 120_000);
      if (result.type !== "harness_update_result") return "Unverified";
      switch (result.outcome) {
        case "verified": return granted ? "Installed" : "Unverified";
        case "busy": return "Deferred";
        case "stale":
        case "failed": return "Failed";
        default: return "Unverified";
      }
    } catch {
      return granted ? "Unverified" : "Failed";
    } finally { this.grants.delete(requestId); }
  }
}

export function registerAutomaticUpdates(app: FastifyInstance, updates: AutomaticUpdates,
  requestHuman: (req: FastifyRequest) => HumanPrincipal | null) {
  app.get(route, (req, reply) => {
    const user = requestHuman(req);
    if (!user || humanGlobalResourceAuthorizationError("GET", route, user)) return reply.code(403).send();
    return updates.list(user);
  });
  app.put(route, (req, reply) => {
    const user = requestHuman(req);
    if (!user || humanGlobalResourceAuthorizationError("PUT", route, user)) return reply.code(403).send();
    if (!updates.change(user, req.body as AutomaticUpdateChange)) return reply.code(409).send({ error: "Review current Machine settings." });
    return updates.list(user);
  });
  const timer = setInterval(() => {
    void updates.tick().catch(() => app.log.warn("Automatic update check failed"));
  }, 60_000);
  timer.unref();
  app.addHook("onClose", async () => { clearInterval(timer); });
}
