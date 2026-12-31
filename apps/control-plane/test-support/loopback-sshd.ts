/** Disposable unprivileged OpenSSH server. No user keys, agent, ssh config, PAM or system service. */
import { spawn, type ChildProcess } from "node:child_process";
import { execFileSync } from "@wollipog/test-support/bounded-child-process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { userInfo } from "node:os";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";

const sshd = "/usr/sbin/sshd";
export const skipLoopbackSsh = process.platform !== "linux" || process.getuid?.() === 0 || !existsSync(sshd)
  ? "requires an unprivileged Linux account with OpenSSH server" : false;

export async function stopProcess(child: ChildProcess, signal: NodeJS.Signals = "SIGKILL"): Promise<void> {
  if (child.pid && child.exitCode === null && child.signalCode === null) {
    const exited = once(child, "exit");
    child.kill(signal);
    await exited;
  }
}

export async function startLoopbackSsh(t: TestContext, allowForwarding = true) {
  const dir = mkdtempSync("/tmp/wollipog-sshd-");
  const children = new Set<ChildProcess>();
  t.after(async () => {
    for (const child of [...children].reverse()) await stopProcess(child);
    rmSync(dir, { recursive: true, force: true });
  });
  const env = { HOME: dir, PATH: "/usr/bin:/bin", LC_ALL: "C" };
  const host = join(dir, "host");
  const client = join(dir, "client");
  for (const file of [host, client]) {
    execFileSync("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-f", file], { env });
  }
  const reservation = createServer().listen(0, "127.0.0.1");
  await once(reservation, "listening");
  const address = reservation.address();
  if (!address || typeof address === "string") throw new Error("no SSH test port");
  const port = address.port;
  // The key is inside this private mkdtemp. StrictModes would reject /tmp on ordinary
  // shared hosts and the unmapped root of an isolated user namespace.
  const config = join(dir, "sshd_config");
  writeFileSync(config, `ListenAddress 127.0.0.1
Port ${port}
StrictModes no
HostKey ${host}
PidFile ${dir}/pid
AuthorizedKeysFile ${client}.pub
AuthenticationMethods publickey
PasswordAuthentication no
KbdInteractiveAuthentication no
UsePAM no
PermitUserRC no
PermitTTY no
AllowAgentForwarding no
AllowStreamLocalForwarding ${allowForwarding ? "remote" : "no"}
SetEnv HOME=${dir} ZDOTDIR=${dir} XDG_RUNTIME_DIR=${dir} DBUS_SESSION_BUS_ADDRESS=unix:path=${dir}/no-bus
ForceCommand cd ${dir} && exec /bin/sh -c "$SSH_ORIGINAL_COMMAND"
`);
  const knownHosts = join(dir, "known_hosts");
  writeFileSync(knownHosts, `[127.0.0.1]:${port} ${readFileSync(host + ".pub", "utf8")}`);
  await new Promise<void>(resolve => reservation.close(() => resolve()));
  const server = spawn(sshd, ["-D", "-e", "-f", config], { env, cwd: dir, stdio: ["ignore", "ignore", "pipe"] });
  children.add(server);
  let log = "";
  server.stderr.on("data", data => { log = (log + data).slice(-4000); });
  for (let i = 0; !log.includes("Server listening on"); i++) {
    if (server.exitCode !== null || i >= 250) throw new Error("sshd failed to listen: " + log);
    await delay(20);
  }
  const prefix = ["-F", "/dev/null", "-i", client, "-o", "IdentitiesOnly=yes",
    "-o", "StrictHostKeyChecking=yes", "-o", "UserKnownHostsFile=" + knownHosts, "-o", "GlobalKnownHostsFile=/dev/null"];
  return {
    dir, prefix, sshTarget: userInfo().username + "@127.0.0.1", sshPort: port,
    run: (args: string[]) => execFileSync("ssh", [...prefix, ...args], {
      env, cwd: dir, timeout: 10_000, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
    }),
    spawn: (args: string[]) => {
      const child = spawn("ssh", [...prefix, ...args], { env, cwd: dir });
      children.add(child);
      return child;
    },
    diagnostics: () => log,
  };
}
