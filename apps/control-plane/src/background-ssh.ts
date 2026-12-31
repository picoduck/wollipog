import { execFile } from "node:child_process";
import type { BoxConfig } from "./db.js";
import { preparePrivateTunnelCommand, privateTunnelArgs, privateTunnelFailure, SSH_BASE_OPTS } from "./ssh-runner-launch.js";

export class ServiceUnavailable extends Error {}
export class CredentialRejected extends Error {}

function remote(cfg: BoxConfig, command: string): Promise<string> {
  return runSsh(["-p", String(cfg.sshPort), ...SSH_BASE_OPTS, "--", cfg.sshTarget, command]);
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
          if (["user-manager-unavailable", "cgroup-delegation-unavailable", "linger-refused",
            "unsupported-host", "unsafe-path"].includes(reason)) return reject(new ServiceUnavailable(message));
          return reject(new Error(message));
        }
        reject(new Error("SSH service command failed. Check the connection and deployed runner."));
      });
  });
}

export async function checkServiceSupport(cfg: BoxConfig, path: string, cpPort: number) {
  // Older runners recognize --version and safely ignore the second argument.
  if (await remote(cfg, path + " --version --background-ssh") !== "ssh-tunnel-v1") {
    throw new ServiceUnavailable("This runner lacks background SSH support.");
  }
  if ((await serviceState(cfg, path, "status")).installed) throw new Error("An existing SSH service already owns this machine ID.");
  // Exercise the real forwarding policy before binding the machine or enabling lingering.
  if (process.platform !== "linux" && process.platform !== "darwin") {
    throw new ServiceUnavailable("This control plane cannot forward private SSH sockets.");
  }
  const probe = await backgroundTunnel(cfg, cpPort, false);
  probe[probe.length - 1] = "true";
  await runSsh(probe);
}

export async function serviceState(cfg: BoxConfig, path: string, action: "start" | "status" | "install") {
  if (!/^box-[a-f0-9]{8}$/u.test(cfg.boxId)) throw new Error("Invalid machine ID");
  const credential = cfg.service?.credentialId;
  if (action === "install" && (!credential || !/^rcred_[a-f0-9]{32}$/u.test(credential))) throw new Error("Invalid credential ID");
  const state = JSON.parse(await remote(cfg, path + " --ssh-service " + action + " " + cfg.boxId +
    (action === "install" ? " " + credential + " ssh-tunnel" : "")));
  if (state?.ok !== true || typeof state.installed !== "boolean" || typeof state.running !== "boolean" ||
      state.transitioning || (!state.installed && state.running)) throw new Error("SSH service state is unsettled.");
  if (cfg.service && state.installed && state.credentialId !== credential) {
    throw new CredentialRejected("The service credential does not match this machine. Check ownership before restarting.");
  }
  return { installed: state.installed as boolean, running: state.running as boolean };
}

export async function backgroundTunnel(cfg: BoxConfig, cpPort: number, stdinNullSupported: boolean) {
  const preparedUid = await remote(cfg, preparePrivateTunnelCommand(cfg.boxId));
  const args = privateTunnelArgs({ ...cfg, cpPort, preparedUid });
  // -N ignores stdin, leaving an orphaned tunnel on SIGKILL of the control plane.
  // Own only a remote reader. Its EOF never reaches the service.
  args.splice(args.indexOf("-N"), 1, ...(stdinNullSupported ? ["-o", "StdinNull=no"] : []));
  return [...args, "exec cat >/dev/null"];
}
