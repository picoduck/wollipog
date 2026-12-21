export interface SshEndpoint {
  host: string;
  account: string;
  port: number;
  hostKey: string;
}

export interface SshTarget extends SshEndpoint {
  runnerId: string;
  identityKey: string;
  jump?: SshEndpoint;
  service: string;
  access: "inspect" | "script" | "sudo";
}

export type AdministrationPlan =
  | { mode: "inspect"; uses: number }
  | { mode: "script"; script: string; sudo: boolean; effects: string; risks: string; verification: string; rollback: string; diff?: string };

export interface AdministrationRequest {
  type: "owner_administration";
  requestId: string;
  sessionId: string;
  ownerId: string;
  repository: string;
  expiresAt: number;
  target: SshTarget;
  plan: AdministrationPlan;
}

export interface AdministrationReport {
  exitStatus: number;
  stdout: string[];
  stderr: string[];
}

export interface AdministrationReply {
  type: "owner_administration_result";
  requestId: string;
  sessionId: string;
  /** Present only when the runner can prove it never attempted to start SSH. */
  notStarted?: true;
  report?: AdministrationReport;
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function exactKeys(value: Record<string, unknown>, keys: string[]) {
  return Object.keys(value).every(k => keys.includes(k));
}

function publicKey(value: unknown): boolean {
  return typeof value === "string" && /^AAAAC3NzaC1lZDI1NTE5AAAAI[A-P][A-Za-z0-9+/]{42}$/u.test(value);
}

function endpoint(value: unknown, extra: string[] = []): value is SshEndpoint {
  return record(value) && exactKeys(value, ["host", "port", "account", "hostKey", ...extra]) &&
    typeof value.host === "string" && value.host.length <= 253 &&
    value.host.split(".").every(part => /^[a-z0-9][a-z0-9-]{0,62}$/u.test(part)) &&
    typeof value.account === "string" && /^[a-z_][a-z0-9_-]{0,31}$/u.test(value.account) &&
    typeof value.port === "number" && Number.isInteger(value.port) && value.port > 0 && value.port <= 65535 &&
    publicKey(value.hostKey);
}

export function sshTarget(value: unknown): value is SshTarget {
  return record(value) && typeof value.runnerId === "string" && /^[a-zA-Z0-9_.-]{1,128}$/u.test(value.runnerId) &&
    typeof value.service === "string" && /^[a-z][a-z0-9-]{0,62}$/u.test(value.service) &&
    (value.access === "inspect" || (value.access === "script" && value.account !== "root") || value.access === "sudo") &&
    publicKey(value.identityKey) && value.identityKey !== value.hostKey &&
    (value.jump === undefined || (endpoint(value.jump) && value.jump.hostKey !== value.identityKey &&
      value.jump.hostKey !== value.hostKey)) &&
    endpoint(value, ["runnerId", "service", "access", "identityKey", "jump"]);
}

// Text appears verbatim in fenced blocks. Refuse invisible controls and fence terminators.
function block(value: unknown, limit: number): value is string {
  return typeof value === "string" && !!value.trim() && value.length <= limit &&
    !/[^\x20-\x7e\n]/u.test(value) && !value.includes("```");
}

export function administrationPlan(value: unknown): value is AdministrationPlan {
  if (!record(value)) return false;
  if (value.mode === "inspect") return exactKeys(value, ["mode", "uses"]) &&
    typeof value.uses === "number" && Number.isInteger(value.uses) && value.uses >= 1 && value.uses <= 10;
  return value.mode === "script" && typeof value.sudo === "boolean" &&
    exactKeys(value, ["mode", "script", "sudo", "effects", "risks", "verification", "rollback", "diff"]) &&
    block(value.script, 3000) && (value.diff === undefined || block(value.diff, 1200)) &&
    [value.effects, value.risks, value.verification, value.rollback].every(v => block(v, 300));
}

export function administrationCommand(target: SshTarget, plan: AdministrationPlan): string {
  if (plan.mode === "script") return plan.sudo ? "sudo -n /bin/sh -se" : "/bin/sh -se";
  return [
    "sed -n 's/^ID=/os=/p' /etc/os-release",
    "uname -m",
    "systemctl is-active " + target.service + ".service || true",
    "systemctl is-enabled " + target.service + ".service || true",
  ].join("\n");
}

// Only a closed vocabulary crosses the runner boundary.
const diagnostics = new Set([
  "os=debian", "os=ubuntu", "os=fedora", "os=alpine", "os=arch", "os=rhel", "os=rocky",
  "aarch64", "x86_64", "armv7l", "active", "inactive", "failed", "activating", "deactivating",
  "enabled", "disabled", "masked", "static", "not-found", "valid", "invalid", "installed",
  "started", "stopped", "verified", "rolled-back", "permission-denied", "missing-dependency",
]);

function diagnosticLines(lines: unknown): string[] {
  if (!Array.isArray(lines)) return [];
  return lines.slice(0, 64).filter((line): line is string => typeof line === "string" && diagnostics.has(line)).slice(0, 16);
}

export function administrationReport(value: unknown): AdministrationReport | undefined {
  if (!record(value) || typeof value.exitStatus !== "number" || !Number.isInteger(value.exitStatus) ||
      value.exitStatus < 0 || value.exitStatus >= 255) return;
  return { exitStatus: value.exitStatus, stdout: diagnosticLines(value.stdout), stderr: diagnosticLines(value.stderr) };
}
