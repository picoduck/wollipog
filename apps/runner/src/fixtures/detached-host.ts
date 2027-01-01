import { defaultServiceHost } from "../service-cli.js";
import { runSshService } from "../ssh-service.js";

// Test-only equivalent of sshServiceMain. Never read the account's real home
// or talk to its service manager, even when systemd is available in CI.
const host = defaultServiceHost();
host.home = process.env.HOME!;
host.execPath = process.argv[2]!;
host.isSea = true;
host.exec = async () => ({ code: 1, stdout: "", stderr: "" });
const result = await runSshService(host, "/bin/sh", process.argv.slice(4));
console.log(JSON.stringify(result));
if (!result.ok) process.exitCode = 1;
