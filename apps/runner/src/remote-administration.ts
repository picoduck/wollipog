import childProcess from "node:child_process";
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { administrationCommand, administrationPlan, administrationReport, sshTarget,
  type AdministrationReply, type AdministrationRequest, type SshEndpoint } from "@wollipog/protocol";

function host(alias: string, endpoint: SshEndpoint) {
  return [
    "Host " + alias,
    "  HostName " + endpoint.host,
    "  Port " + endpoint.port,
    "  User " + endpoint.account,
    "  HostKeyAlias " + alias,
  ].join("\n");
}

// Only the runner operator can offer an agent to this owner and repository.
// Both SSH processes use the same private config. No session environment or user config.
export async function runAdministration(message: AdministrationRequest, runnerId: string,
  authorization: string | undefined): Promise<AdministrationReply> {
  const { requestId, sessionId, target, plan, expiresAt } = message;
  const reply: AdministrationReply = { type: "owner_administration_result", requestId, sessionId, notStarted: true };
  let dir: string | undefined;
  try {
    if (!authorization || process.platform !== "linux" || !sshTarget(target) || !administrationPlan(plan) ||
        target.runnerId !== runnerId || !Number.isSafeInteger(expiresAt) || Date.now() >= expiresAt ||
        (plan.mode === "script" && (target.access === "inspect" || plan.sudo !== (target.access === "sudo")))) return reply;
    const grant = JSON.parse(authorization);
    if (!grant.ownerId || grant.ownerId !== message.ownerId || !grant.repository || grant.repository !== message.repository ||
        grant.identityKey !== target.identityKey || typeof grant.socket !== "string" ||
        !/^\/[a-zA-Z0-9_./-]+$/u.test(grant.socket) || !statSync(grant.socket).isSocket()) return reply;
    dir = mkdtempSync("/tmp/wollipog-administration-");
    writeFileSync(dir + "/identity.pub", "ssh-ed25519 " + target.identityKey + "\n", { mode: 0o600 });
    writeFileSync(dir + "/hosts", "destination ssh-ed25519 " + target.hostKey + "\n" +
      (target.jump ? "controller ssh-ed25519 " + target.jump.hostKey + "\n" : ""), { mode: 0o600 });
    writeFileSync(dir + "/config", [
      host("destination", target),
      ...(target.jump ? ["  ProxyJump controller", host("controller", target.jump)] : []),
      "Host *", "  BatchMode yes", "  StrictHostKeyChecking yes", "  UpdateHostKeys no",
      "  GlobalKnownHostsFile /dev/null", "  UserKnownHostsFile " + dir + "/hosts",
      "  HostKeyAlgorithms ssh-ed25519", "  IdentitiesOnly yes", "  IdentityAgent " + grant.socket,
      "  IdentityFile " + dir + "/identity.pub", "  PreferredAuthentications publickey",
      "  ClearAllForwardings yes", "  ForwardAgent no", "  RequestTTY no", "  ConnectTimeout 10", "",
    ].join("\n"), { mode: 0o600 });
    if (Date.now() >= expiresAt) return reply;
    // From this point on a missing exit status must hold the target for reconciliation.
    delete reply.notStarted;
    const child = childProcess.spawn("/usr/bin/ssh", ["-F", dir + "/config", "-T", "destination", administrationCommand(target, plan)],
      { cwd: dir, env: { PATH: "/usr/bin:/bin" }, stdio: "pipe", timeout: 45_000, killSignal: "SIGKILL" });
    // Keep draining after the bound. Drop the final partial line.
    function collect(stream: NodeJS.ReadableStream) {
      let data = "";
      stream.on("data", (chunk: Buffer) => {
        if (data.length < 4096) data += chunk.toString("latin1", 0, 4096 - data.length);
      });
      return () => data.split("\n").slice(0, -1);
    }
    const stdout = collect(child.stdout);
    const stderr = collect(child.stderr);
    let incomplete = false;
    child.stdin.on("error", () => { incomplete = true; });
    const exitStatus = await new Promise<number | null>(resolve => {
      child.once("error", () => resolve(null));
      child.once("close", resolve);
      child.stdin.end(plan.mode === "script" ? plan.script + "\n" : "");
    });
    if (!incomplete) reply.report = administrationReport({ exitStatus, stdout: stdout(), stderr: stderr() });
  } catch {
    // No host errors, paths, configuration or SSH output in runner logs or replies.
  } finally {
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
  return reply;
}
