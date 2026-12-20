import childProcess from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import type { OwnerDecisionSnapshot, OwnerOperation } from "@wollipog/protocol";

type Entry = {
  ownerId: string;
  repository: string;
  host: string;
  account: string;
  hostKey: string;
  identityKey: string;
} & ({ kind: "ssh_preflight" } | {
  kind: "install_service" | "apply_policy";
  service: string;
  serviceIdentity: string;
  revision: string;
});

function fingerprint(key: string): string {
  return "SHA256:" + createHash("sha256").update(Buffer.from(key, "base64")).digest("base64").replace(/=+$/, "");
}

// Accept only the canonical wire encoding of an Ed25519 public key. No paths, key
// material supplied by a Session, TOFU, or names resolved through SSH config.
function publicKey(key: unknown): key is string {
  if (typeof key !== "string" || key.length !== 68) return false;
  const wire = Buffer.from(key, "base64");
  return wire.length === 51 && wire.toString("base64") === key &&
    wire.subarray(0, 19).equals(Buffer.from("0000000b7373682d6564323535313900000020", "hex"));
}

function entryAt(config: string | undefined, slot: number): Entry | null {
  if (!config || !Number.isSafeInteger(slot) || slot < 1) return null;
  let entries: unknown;
  try { entries = JSON.parse(config); } catch { return null; }
  if (!Array.isArray(entries)) return null;
  const e = entries[slot - 1];
  if (!e || typeof e !== "object" || typeof e.host !== "string" || e.host.length > 253 ||
      !e.host.split(".").every((part: string) => /^[a-z0-9][a-z0-9-]{0,62}$/u.test(part)) ||
      typeof e.account !== "string" || !/^[a-z_][a-z0-9_-]{0,31}$/u.test(e.account) ||
      !publicKey(e.hostKey) || !publicKey(e.identityKey) || e.hostKey === e.identityKey) return null;
  const fields = ["ownerId", "repository", "host", "account", "hostKey", "identityKey", "kind"];
  if (e.kind !== "ssh_preflight") {
    if (e.kind !== "install_service" && e.kind !== "apply_policy") return null;
    if (![e.service, e.serviceIdentity].every(v => typeof v === "string" && /^[a-z][a-z0-9-]{0,62}$/u.test(v)) ||
        typeof e.revision !== "string" || !/^[a-f0-9]{64}$/u.test(e.revision)) return null;
    fields.push("service", "serviceIdentity", "revision");
  }
  return Object.keys(e).every(k => fields.includes(k)) ? e as Entry : null;
}

export const OWNER_OPERATION_TTL = 10 * 60_000;

export function ownerOperationPlan(scope: { ownerId: string; repository: string; boundaryRevision: number },
  slot: number, expiresAt: number, config = process.env.WOLLIPOG_OWNER_OPERATIONS) {
  const entry = entryAt(config, slot);
  if (!entry || entry.ownerId !== scope.ownerId || entry.repository !== scope.repository) return null;
  const command = entry.kind === "ssh_preflight" ? "true"
    : `wollipog-service ${entry.kind === "install_service" ? "install" : "apply-policy"} ${entry.service} ${entry.serviceIdentity} ${entry.revision}`;
  const operation: OwnerOperation = {
    slot, kind: entry.kind, host: entry.host, account: entry.account,
    hostPin: fingerprint(entry.hostKey), identity: fingerprint(entry.identityKey),
    command, output: "exit_status_only", ownerId: entry.ownerId, boundaryRevision: scope.boundaryRevision, expiresAt,
  };
  // A changed account, pin, catalog slot or revision must not clear an outstanding write.
  const target = entry.host + "/" + (entry.kind === "ssh_preflight" ? "read" : "service/" + entry.service);
  return { operation, target, execute: () => runPinned(entry, operation) };
}

export function operationCard(op: OwnerOperation): OwnerDecisionSnapshot {
  const read = op.kind === "ssh_preflight";
  const install = op.kind === "install_service";
  const label = op.reconcile ? "Confirm Reconciliation" : read ? "Run SSH Preflight" : install ? "Install Service" : "Apply Application Policy";
  const effects = read ? "Read-only login check. The host may log the connection. No persistent change or elevated privileges."
    : install ? "Persistent installation with service-manager privileges. Remove the service or restore the previous revision to roll back."
    : "Persistent access for the existing service identity with application policy administrator privileges. Restore the previous policy to roll back.";
  return {
    category: "owner_decision", operation: op,
    question: op.reconcile ? `Have you verified the final state of ${op.reconcile} on ${op.host}?`
      : `Allow one ${read ? "SSH check" : install ? "persistent service installation" : "persistent application policy change"} on ${op.host}?`,
    options: [{ optionId: "confirm", label }],
    material: [
      ...(op.reconcile ? ["Confirm only after checking the host and logs independently and verifying the prior attempt has stopped. This clears the hold without running a command. Another attempt needs separate approval."] : []),
      `Target \`${op.account}@${op.host}:22\` · Host pin \`${op.hostPin}\``,
      `Existing SSH identity \`${op.identity}\``,
      `${op.reconcile ? "Prior command" : "Command"} \`${op.command}\``,
      effects,
      "Only success or uncertainty returns to the campaign. No host output is shared. If uncertain, check the host and logs before trying again.",
      `Expires ${new Date(op.expiresAt).toISOString()}.`,
    ].join("\n\n"),
  };
}

// No user config, default identities, forwarding, terminal, output or interactive fallback.
// The operator provisions a dedicated agent and a restricted server-side service helper.
async function runPinned(entry: Entry, op: OwnerOperation): Promise<boolean> {
  const dir = mkdtempSync("/tmp/wollipog-owner-");
  try {
    writeFileSync(dir + "/hosts", entry.host + " ssh-ed25519 " + entry.hostKey + "\n", { mode: 0o600 });
    writeFileSync(dir + "/identity.pub", "ssh-ed25519 " + entry.identityKey + "\n", { mode: 0o600 });
    if (Date.now() >= op.expiresAt) return false;
    return await new Promise<boolean>((resolve) => {
      const child = childProcess.spawn("/usr/bin/ssh", [
        "-F", "/dev/null", "-nT", "-oBatchMode=yes", "-oStrictHostKeyChecking=yes", "-oUpdateHostKeys=no",
        "-oGlobalKnownHostsFile=/dev/null", "-oUserKnownHostsFile=" + dir + "/hosts", "-oHostKeyAlgorithms=ssh-ed25519",
        "-oIdentitiesOnly=yes", "-oIdentityAgent=/run/wollipog-owner-agent.sock", "-i", dir + "/identity.pub",
        "-oPreferredAuthentications=publickey", "-oClearAllForwardings=yes", "-oForwardAgent=no",
        "-oConnectTimeout=10", "-p", "22", "-l", entry.account, entry.host, op.command,
      ], { env: {}, stdio: "ignore", timeout: 30_000, killSignal: "SIGKILL" });
      child.once("error", () => resolve(false));
      child.once("close", code => resolve(code === 0));
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
