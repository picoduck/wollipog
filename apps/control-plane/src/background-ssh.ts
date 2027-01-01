import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import type { BoxConfig } from "./db.js";
import { preparePrivateTunnelCommand, privateTunnelArgs, privateTunnelFailure, SSH_BASE_OPTS } from "./ssh-runner-launch.js";

export class ServiceTransportError extends Error {}
export class ServiceUnavailable extends Error {}
export class CredentialRejected extends Error {}

function remote(cfg: BoxConfig, command: string): Promise<string> {
  return runSsh(["-p", String(cfg.sshPort), ...SSH_BASE_OPTS, "-o", "ControlMaster=no", "-o", "ControlPath=none", "--", cfg.sshTarget, command]);
}

function runSsh(args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile("ssh", args,
      { timeout: 120_000, maxBuffer: 64 * 1024 }, (error, stdout, stderr) => {
        if (!error) return resolve(stdout.trim());
        const failure = privateTunnelFailure(stderr);
        if (failure) return reject(new ServiceUnavailable(failure));
        let reason: unknown;
        try { reason = JSON.parse(stdout).reason; } catch { /* transport error */ }
        if (error.code === 1 && typeof reason === "string" && /^[a-z-]{1,64}$/u.test(reason)) {
          const message = "SSH user service reported " + reason;
          const causes = new Map([
            ["user-manager-unavailable", "The systemd user manager is unavailable. Try connecting with a regular login account."],
            ["cgroup-delegation-unavailable", "This account cannot manage its own group of runner processes."],
            ["linger-refused", "This machine does not allow the user service to run after logout."],
            ["unsupported-host", "Background operation requires a supported Linux runner and a regular login account."],
            ["unsafe-path", "Check that the runner directories belong to your account and only you can write to them."],
          ]);
          const cause = causes.get(reason);
          if (cause) return reject(new ServiceUnavailable(cause));
          return reject(new Error(message));
        }
        reject(new ServiceTransportError("SSH service command failed. Check the connection and deployed runner."));
      });
  });
}

export async function checkServiceBinary(cfg: BoxConfig, path: string) {
  // Older runners recognize --version and safely ignore the second argument.
  if (cfg.service?.detached && await remote(cfg, path + " --version --background-ssh --automatic") !== "ssh-auto-v2") {
    throw new ServiceUnavailable("This build cannot manage a detached runner.");
  }
  if (await remote(cfg, path + " --version --background-ssh") !== "ssh-tunnel-v2") {
    throw new ServiceUnavailable("This runner lacks background SSH support.");
  }
}

export async function checkServiceSupport(cfg: BoxConfig, path: string, cpPort: number) {
  // Builds with only the earlier opt-in service lack automatic migration and catch-up.
  const support = await remote(cfg, path + " --version --background-ssh --automatic");
  if (support !== "ssh-auto-v1" && support !== "ssh-auto-v2") {
    throw new ServiceUnavailable("This runner lacks background SSH support. Update the runner first.");
  }
  if ((await serviceState(cfg, path, "status")).installed) throw new Error("An existing SSH service already owns this machine ID.");
  // Exercise the real forwarding policy before binding the machine or enabling lingering.
  if (process.platform !== "linux" && process.platform !== "darwin") {
    throw new ServiceUnavailable("This control plane cannot forward private SSH sockets.");
  }
  const probe = await backgroundTunnel(cfg, cpPort, false);
  probe[probe.length - 1] = "true";
  await runSsh(probe);
  return support === "ssh-auto-v2";
}

type ServiceAction = "check" | "start" | "status" | "install" | "stop" | "uninstall";

// A v1 install (including rollback) always reads the staged token, which can expire.
// Recreate that private copy before interrupting the runner. Never transfer its bytes.
export async function checkInstalledService(cfg: BoxConfig, path: string) {
  const binding = cfg.service!;
  if (binding.lifecycle) return checkServiceBinary(cfg, path);
  if (await remote(cfg, path + " --version --background-ssh") !== "ssh-tunnel-v1" ||
      !/^box-[a-f0-9]{8}$/u.test(cfg.boxId) || !/^rcred_[a-f0-9]{32}$/u.test(binding.credentialId)) {
    throw new Error("Unknown SSH service version or owner.");
  }
  const token = ".agent-manager/ssh-services/" + cfg.boxId + "/token";
  const staged = ".agent-manager/credentials/" + binding.credentialId;
  await remote(cfg, [
    'test "$(realpath ' + token + ')" = "$PWD/' + token + '"',
    'test "$(realpath ' + staged + ')" = "$PWD/' + staged + '"',
    '(umask 077; set -C; test -f ' + staged + ' || cat ' + token + ' > ' + staged + ')',
    'cmp -s ' + token + ' ' + staged,
  ].join(" && "));
}

// The original opt-in CLI has no scoped arguments. Check its reported credential
// immediately before invoking its older command, including for a copied command.
function legacyCommand(cfg: BoxConfig, path: string, command: string, owner: string, instance?: string) {
  const owners = [owner];
  if (instance && cfg.service?.replacing) owners.push(cfg.service.replacing);
  // A previous uninstall can lose its SSH connection after removing the unit.
  // Only cleanup can proceed on v1's explicit absent response.
  const absent = instance ? " -e '{\"ok\":true,\"installed\":false,\"running\":false}'" : "";
  const guard = path + " --ssh-service status " + cfg.boxId + " | grep -Fq " +
    owners.map(id => "-e '\"credentialId\":\"" + id + "\"'").join(" ") + absent;
  if (!instance) {
    const retire = cfg.service?.replacing === owner && cfg.service.credentialId !== owner
      ? ' && test "$(realpath .agent-manager/credentials)" = "$PWD/.agent-manager/credentials" && rm -f .agent-manager/credentials/' + owner : "";
    return guard + " && " + command + retire;
  }
  const hash = createHash("sha256").update(cfg.boxId + "\0" + instance.toLowerCase()).digest("hex");
  const root = ".agent-manager/runner-data/" + cfg.boxId;
  const cleanup = [guard, command];
  for (const dir of [".agent-manager/credentials", ...[root, root + "/runner-instances/" + hash]
    .map(data => data + "/credentials/instances/" + hash)]) {
    const remove = dir === ".agent-manager/credentials"
      ? "rm -f " + owners.map(id => dir + "/" + id).join(" ")
      : "find " + dir + " -maxdepth 1 -type f \\( -name active-runner-token -o -name '.pending-runner-token-*' \\) -delete";
    cleanup.push('(! test -d ' + dir + ' || (test "$(realpath ' + dir + ')" = "$PWD/' + dir + '" && ' + remove + '))');
  }
  return cleanup.join(" && ");
}

export function serviceCommand(cfg: BoxConfig, path: string, action: ServiceAction, owner?: string, instance?: string) {
  if (!/^box-[a-f0-9]{8}$/u.test(cfg.boxId)) throw new Error("Invalid machine ID");
  const credential = cfg.service?.credentialId;
  if (action === "install" && (!credential || !/^rcred_[a-f0-9]{32}$/u.test(credential))) throw new Error("Invalid credential ID");
  if (owner !== undefined && !/^rcred_[a-f0-9]{32}$/u.test(owner)) throw new Error("Invalid owner ID");
  if (instance !== undefined && !/^[a-f0-9-]{36}$/iu.test(instance)) throw new Error("Invalid instance ID");
  const retiring = instance && cfg.service?.replacing;
  if (retiring && !/^rcred_[a-f0-9]{32}$/u.test(retiring)) throw new Error("Invalid previous owner ID");
  const operation = action === "install" && cfg.service?.allowDetached ? "auto-install" : action;
  const command = path + " --ssh-service " + operation + " " + cfg.boxId +
    (action === "install" ? " " + credential + " ssh-tunnel" : "");
  if (owner && !cfg.service?.lifecycle) return legacyCommand(cfg, path, command, owner, instance);
  // Only launch coordinates cross SSH. Never serialize display names or project metadata.
  const workspaces = action === "install" && owner
    ? cfg.workspaces.map(({ id, path }) => " " + Buffer.from(id + ":" + path).toString("base64url")).join("") : "";
  const adopted = action === "install" && owner && cfg.runnerDataDir === null && cfg.legacyDataAccountStatus === "adopted";
  return command + (owner ? " " + owner : "") + (adopted ? " --adopted" : "") + workspaces + (instance ? " " + instance : "") +
    (retiring ? " " + retiring : "");
}

export async function serviceState(cfg: BoxConfig, path: string, action: ServiceAction, owner?: string, instance?: string) {
  const state = JSON.parse(await remote(cfg, serviceCommand(cfg, path, action, owner, instance)));
  if (state?.ok !== true || typeof state.installed !== "boolean" || typeof state.running !== "boolean" ||
      state.transitioning || (!state.installed && state.running)) throw new Error("SSH service state is unsettled.");
  if (cfg.service && state.installed && state.credentialId !== cfg.service.credentialId) {
    throw new CredentialRejected("The service credential does not match this machine. Check ownership before restarting.");
  }
  if (action === "uninstall" && state.installed ||
      action === "stop" && (state.running || state.pid != null) ||
      action === "install" && (!state.installed || state.running)) throw new Error("SSH service operation was not confirmed.");
  const detached = state.detached === true;
  if (detached && state.running && (!Number.isSafeInteger(state.pid) || typeof state.generation !== "string")) {
    throw new Error("Cannot verify detached SSH runner identity.");
  }
  return { installed: state.installed as boolean, running: state.running as boolean, sha256: state.sha256 as unknown,
    detached, pid: state.pid as unknown, generation: state.generation as unknown,
    reason: state.reason === "linger-refused" ? "The user service cannot stay active after logout." :
      state.reason === "cgroup-delegation-unavailable" ? "The user service cannot manage its own group of processes." :
      "The systemd user manager is unavailable." };
}

export async function backgroundTunnel(cfg: BoxConfig, cpPort: number, stdinNullSupported: boolean) {
  const preparedUid = await remote(cfg, preparePrivateTunnelCommand(cfg.boxId));
  const args = privateTunnelArgs({ ...cfg, cpPort, preparedUid });
  // -N ignores stdin, leaving an orphaned tunnel on SIGKILL of the control plane.
  // Own only a remote reader. Its EOF never reaches the service.
  args.splice(args.indexOf("-N"), 1, ...(stdinNullSupported ? ["-o", "StdinNull=no"] : []));
  return [...args, "exec cat >/dev/null"];
}
