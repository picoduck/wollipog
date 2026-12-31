/** The remote shell receives only quoted runner arguments, never a plaintext credential. */
import { execFile } from "node:child_process";
import { devNull } from "node:os";
import { privateTunnelDirectory } from "@wollipog/protocol/ssh-tunnel";

/** SSH options shared by every invocation: never prompt (fail fast), trust-on-first-use host keys. */
export const SSH_BASE_OPTS = [
  "-o", "StrictHostKeyChecking=accept-new",
  "-o", "BatchMode=yes",
  "-o", "ConnectTimeout=10",
] as const;

/** Remove/shutdown must leave time for cleanup within the service's 30s stop budget. */
export const SSH_TEARDOWN_TIMEOUT_MS = 20_000;

let stdinNullSupport: Promise<boolean> | undefined;
export function localSshSupportsStdinNull(): Promise<boolean> {
  // Parse only, without connecting or loading user configuration. IgnoreUnknown is deliberately
  // untouched: overriding its first-value-wins string would mask portable user SSH settings.
  return stdinNullSupport ??= new Promise(resolve => {
    execFile("ssh", ["-G", "-F", devNull, "-o", "StdinNull=no", "localhost"],
      { timeout: 2_000, maxBuffer: 64 * 1024, windowsHide: true }, error => resolve(!error));
  });
}

function quote(value: string): string { return "'" + value.replace(/'/g, "'\\''") + "'"; }

/** Background only. Run over SSH before spawning the dedicated -N child. Serialize these
 * attempts per box. Never let an exiting child's cleanup unlink its successor's listener. */
export function preparePrivateTunnelCommand(boxId: string, platform = process.platform): string {
  if (platform !== "linux" && platform !== "darwin") {
    throw new Error(`Private SSH socket forwarding is unsupported on ${platform === "win32" ? "Windows" : platform} control planes. Use the connection-tied runner.`);
  }
  const script = `set -eu
umask 077
uid=$(id -u)
dir=${privateTunnelDirectory(boxId, "$uid")}
socket=$dir/control
unsafe() { echo wollipog-unsafe-tunnel-path >&2; exit 1; }
[ ! -L /tmp ] && [ -d /tmp ] || unsafe
case "$(stat -c %u:%a /tmp)" in
  0:1777|"$uid":700|"$uid":755) ;;
  *) unsafe ;;
esac
mkdir -m 700 "$dir" 2>/dev/null || [ -d "$dir" ] || unsafe
[ ! -L "$dir" ] && [ "$(stat -c %u:%a "$dir")" = "$uid:700" ] || unsafe
[ ! -L "$socket" ] || unsafe
if [ -e "$socket" ]; then
  [ -S "$socket" ] || unsafe
  case "$(stat -c %u:%a "$socket")" in
    "$uid":600|"$uid":700) rm -- "$socket" ;;
    *) unsafe ;;
  esac
fi
echo "$uid"`;
  return "exec sh -c " + quote(script);
}

export function privateTunnelArgs(options: {
  boxId: string; sshTarget: string; sshPort: number; cpPort: number;
  /** stdout of preparePrivateTunnelCommand on this machine. */
  preparedUid: string;
}): string[] {
  const uid = options.preparedUid.trim();
  if (!/^\d{1,10}$/u.test(uid)) throw new Error("SSH tunnel preparation returned an invalid account id");
  const socket = privateTunnelDirectory(options.boxId, Number(uid)) + "/control";
  return [
    "-p", String(options.sshPort), ...SSH_BASE_OPTS, "-N", "-T",
    "-o", "ControlMaster=no", "-o", "ControlPath=none", "-o", "ExitOnForwardFailure=yes",
    "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3",
    "-R", `${socket}:127.0.0.1:${options.cpPort}`, "--", options.sshTarget,
  ];
}

/** Expose fixed fallback reasons only. OpenSSH cannot distinguish policy refusal from a
 * remote bind failure. Do not mislabel an unrelated SSH/authentication failure. */
export function privateTunnelFailure(stderr: string): string | null {
  if (stderr.includes("wollipog-unsafe-tunnel-path")) return "The private SSH socket path is unsafe or unavailable.";
  if (/remote (?:port )?forwarding failed for listen path/iu.test(stderr)) {
    return "The SSH server refused Unix socket forwarding. Use the connection-tied runner.";
  }
  if (/bad remote forwarding specification/iu.test(stderr)) {
    return "The local SSH client does not support Unix socket forwarding. Use the connection-tied runner.";
  }
  return null;
}

/** Only fixed diagnostic fields cross into control-plane logs; never forward arbitrary stderr. */
export function sshLaunchDiagnostic(line: string): Record<string, string> | null {
  const mode = /^\[runner\] ssh_launch mode=(delegated-scope|process-scan)(?: |$)/u.exec(line);
  if (mode) return { event: "ssh_runner_launch", mode: mode[1]! };
  const containment = /^\[runner\] provider_process_containment proofStandard=(linux-cgroup-v2|marker-parent-links) reason=([a-z-]+)$/u.exec(line);
  if (containment) return { event: "ssh_runner_containment", proofStandard: containment[1]!, reason: containment[2]! };
  if (line.startsWith("[runner] ssh_launch_failed reason=containment-unavailable;")) {
    return { event: "ssh_runner_launch_failed", reason: "containment-unavailable" };
  }
  return null;
}

export function supervisedSshCommand(command: string, unit: string): string {
  if (!/^wollipog-ssh-[a-zA-Z0-9-]+\.scope$/u.test(unit)) throw new Error("invalid SSH runner scope");
  const script = `
unit=$1
shift
export WOLLIPOG_SSH_SUPERVISED=1
unset WOLLIPOG_SSH_REQUIRE_CGROUP
if [ "$(uname -s)" = Linux ]; then
  export XDG_RUNTIME_DIR="\${XDG_RUNTIME_DIR:-/run/user/$(id -u)}"
  if command -v systemd-run >/dev/null 2>&1 && command -v systemctl >/dev/null 2>&1 &&
     systemctl --user show-environment >/dev/null 2>&1; then
    export WOLLIPOG_SSH_REQUIRE_CGROUP=1
    # Before v254 scope commands were not expanded. Later releases allow disabling expansion.
    case "$(systemd-run --help)" in
      *--expand-environment*) set -- --expand-environment=no -- "$@" ;;
      *) set -- -- "$@" ;;
    esac
    echo '[runner] ssh_launch mode=delegated-scope' >&2
    exec systemd-run --user --scope --collect --quiet --description='Wollipog SSH Runner' \\
      --unit="$unit" --property=Delegate=yes "$@"
  fi
  echo '[runner] ssh_launch mode=process-scan reason=user-manager-unavailable; abandoned ownership may require operator recovery or a host reboot' >&2
fi
exec "$@"
`;
  // Always use sh explicitly: the account's login shell may be zsh, bash, or fish.
  return "exec sh -c " + quote(script) + " sh " + quote(unit) + " sh -c " + quote("exec " + command);
}
