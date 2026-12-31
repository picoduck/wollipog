import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  isTerminal, type BackgroundApprovalSnapshot, type DisconnectedPolicyDecision,
  type PolicyHookEvaluationResponse, type RunnerToControlPlane, type SessionEventPayload,
} from "@wollipog/protocol";
import {
  evaluateApprovalPolicies, evaluateHookApprovalPolicies, parsePolicyHookRequest, policyHookFingerprint,
  policyHookRequestId, type ApprovalPolicyInput,
} from "@wollipog/protocol/approval-policy";
import type { SessionStore } from "./session-store.js";

type Permission = Extract<SessionEventPayload, { kind: "permission_request" }>;
type Receipt = DisconnectedPolicyDecision;
const digest = (value: string) => createHash("sha256").update(value).digest("hex");
const deny = (reason: string): PolicyHookEvaluationResponse => ({ decision: "deny", reason });
const wait = (approvalRequestId: string, expiresAt?: number): PolicyHookEvaluationResponse =>
  ({ decision: "ask", approvalRequestId, expiresAt, retryAfterMs: 500 });

/** Only audit receipts survive provider exit. Snapshots and live waiters stay in memory. */
export class BackgroundPolicies {
  private readonly bindings = new Map<string, BackgroundApprovalSnapshot>();
  private readonly waiting = new Map<string, Receipt>();
  private readonly activeChecks = new Set<string>();
  private readonly directory: string;
  constructor(dataDir: string, private readonly store: Pick<SessionStore, "readMeta" | "toolCallIds">,
    private readonly online: () => boolean) {
    this.directory = join(dataDir, "disconnected-decisions");
  }

  replace(snapshots: BackgroundApprovalSnapshot[] | undefined) {
    this.bindings.clear();
    for (const snapshot of snapshots ?? []) this.update(snapshot);
    this.activeChecks.clear();
    for (const [id, record] of this.waiting) if (!this.bindings.has(record.sessionId)) this.waiting.delete(id);
  }

  update(snapshot: BackgroundApprovalSnapshot) {
    this.bindings.set(snapshot.sessionId, snapshot);
  }

  stop(sessionId: string) {
    this.bindings.delete(sessionId);
    this.activeChecks.delete(sessionId);
    for (const [id, request] of this.waiting) if (request.sessionId === sessionId) this.waiting.delete(id);
  }

  offline(sessionId: string) {
    return this.bindings.has(sessionId) && !this.online();
  }

  has(sessionId: string) {
    return this.bindings.has(sessionId);
  }

  private checkJournal() {
    const dir = lstatSync(this.directory);
    if (!dir.isDirectory() || dir.uid !== process.getuid!() || (dir.mode & 0o077)) {
      throw new Error("Unsafe disconnected policy journal");
    }
  }

  private save(record: Receipt) {
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    this.checkJournal();
    const file = join(this.directory, record.id);
    const tmp = file + "." + randomUUID();
    writeFileSync(tmp, JSON.stringify(record), { mode: 0o600, flag: "wx", flush: true });
    renameSync(tmp, file);
  }

  replay(send: (message: RunnerToControlPlane) => void, log: (message: string) => void = console.warn) {
    if (!existsSync(this.directory)) return;
    let ids: string[];
    try {
      this.checkJournal();
      ids = readdirSync(this.directory);
    } catch {
      log("Cannot read the disconnected policy journal. Retaining it for recovery.");
      return;
    }
    for (const id of ids) {
      if (!/^[a-f0-9]{64}$/.test(id)) continue;
      let decision: Receipt;
      try {
        const file = join(this.directory, id);
        const stat = lstatSync(file);
        if (!stat.isFile() || stat.nlink !== 1 || stat.size > 128 * 1024) throw new Error("Unsafe policy receipt");
        decision = JSON.parse(readFileSync(file, "utf8")) as Receipt;
        if (decision.id !== id) throw new Error("Invalid policy receipt");
      } catch {
        log("Retaining unreadable disconnected policy receipt " + id + " for recovery.");
        continue;
      }
      send({ type: "disconnected_policy_decision", decision,
        ...(this.waiting.has(id) ? { waiting: true } : {}) });
    }
  }

  acknowledge(id: string) {
    if (!/^[a-f0-9]{64}$/.test(id)) return;
    this.waiting.delete(id);
    const file = join(this.directory, id);
    if (existsSync(file)) {
      this.checkJournal();
      unlinkSync(file);
    }
  }

  private input(binding: BackgroundApprovalSnapshot, context: Permission["context"], hook: boolean): ApprovalPolicyInput | null {
    const sessionId = binding.sessionId;
    const meta = this.store.readMeta(sessionId);
    if (!meta || isTerminal(meta.status)) return null;
    const count = binding.policies.some(p => p.conditions?.minToolCalls != null || p.conditions?.maxToolCalls != null);
    const { toolName, path, branch, network } = context ?? {};
    return { scope: { sessionId, runnerId: "", toolName, path, branch, network },
      status: hook && meta.status === "input_required" ? "running" : meta.status,
      costUsd: meta.costUsd, toolCallCount: count ? this.store.toolCallIds(sessionId).length : 0,
      escalated: !!context?.escalatedBy };
  }

  permission(sessionId: string, event: Permission) {
    const binding = this.bindings.get(sessionId);
    if (!binding || this.online() || event.purpose === "authentication") return;
    const input = this.input(binding, event.context, false);
    if (!input) return;
    const { effect, policy } = evaluateApprovalPolicies(input, binding.policies);
    // A campaign command may require one-shot admission or be held. Do not guess from the title.
    if (!policy || (effect !== "deny" && (binding.campaign || this.activeChecks.has(sessionId) ||
        [...this.waiting.values()].some(r => r.sessionId === sessionId)))) return { settled: false } as const;
    const option = event.options.find(o => o.kind === (effect === "allow" ? "allow_once" : "reject_once"));
    const settled = effect === "deny" || (effect === "allow" && !!option);
    this.save({ id: digest(randomUUID()), sessionId, kind: "permission", requestId: event.requestId,
      policyId: policy.policyId, outcome: settled ? effect === "allow" ? "allowed" : "denied" : "asked",
      timestamp: Date.now(), toolName: input.scope.toolName });
    return settled ? { settled: true, optionId: option?.optionId ?? null, policyId: policy.policyId } as const
      : { settled: false } as const;
  }

  intercept(sessionId: string) {
    return this.offline(sessionId) || [...this.waiting.values()].some(r => r.sessionId === sessionId);
  }

  hook(sessionId: string, raw: unknown): PolicyHookEvaluationResponse {
    const binding = this.bindings.get(sessionId);
    const parsed = parsePolicyHookRequest(raw);
    if (!binding || !parsed.ok) return deny("Policy check unavailable.");
    const request = parsed.value;
    if (request.hookEventName !== "PreToolUse") return { decision: "defer" };
    const requestId = request.toolUseId ? policyHookRequestId(sessionId, request) : "hook_nondurable_" + randomUUID();
    const fingerprint = policyHookFingerprint(request);
    const id = digest(sessionId + "\0" + requestId);
    const pending = this.waiting.get(id);
    if (pending && pending.fingerprint !== fingerprint || request.approvalRequestId && request.approvalRequestId !== requestId)
      return deny("Hook invocation changed.");
    if (pending) {
      if (pending.expiresAt !== undefined && pending.expiresAt <= Date.now()) {
        this.waiting.delete(id);
        return deny("Manager approval timed out; blocked by policy.");
      }
      return wait(requestId, pending.expiresAt);
    }
    for (const [key, other] of this.waiting) {
      if (other.expiresAt !== undefined && other.expiresAt <= Date.now()) this.waiting.delete(key);
    }
    // A slow probe on a live socket may recover without a new registration.
    if (request.approvalRequestId && !this.online()) this.activeChecks.add(sessionId);
    const input = this.input(binding, request.context, true);
    if (!input) return deny("Session is no longer active.");
    const toolName = input.scope.toolName;
    // Do not reinterpret a control-plane approval or bypass its turn barrier.
    const barrier = this.online() || this.activeChecks.has(sessionId) || this.store.readMeta(sessionId)?.pendingApproval ||
      [...this.waiting.values()].some(r => r.sessionId === sessionId) ||
      (binding.campaign && ["Bash", "PowerShell", "Monitor"].includes(toolName ?? ""));
    if (barrier) return request.toolUseId ? wait(requestId) : deny("Cannot safely resume without an invocation id.");
    const { effect, policy } = evaluateHookApprovalPolicies(input, binding.policies);
    if (!policy || effect === "defer") return { decision: "defer" };
    if (effect === "ask" && ["default", "auto"].includes(request.permissionMode ?? "default")) {
      return { decision: "provider_ask" };
    }
    const timestamp = Date.now();
    const receipt: Receipt = { id, sessionId, requestId, kind: "policy_hook", timestamp, toolName, fingerprint,
      policyId: policy.policyId, outcome: effect === "allow" ? "allowed" : effect === "ask" && request.toolUseId ? "asked" : "denied",
      ...(policy.askTimeout ? { expiresAt: timestamp + policy.askTimeout * 1000 } : {}) };
    this.save(receipt);
    if (receipt.outcome === "asked") {
      this.waiting.set(id, receipt);
      return wait(requestId, receipt.expiresAt);
    }
    return effect === "allow" ? { decision: "allow", reason: "Allowed by manager policy." } : deny("Blocked by manager policy.");
  }
}
