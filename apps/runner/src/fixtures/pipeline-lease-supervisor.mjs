// Isolated development supervisor using the bootstrap's real argv and supervision seams,
// including its detached runner, persistent signal forwarding, and graceful SIGHUP handling.
// No stack discovery, installed services, real credentials, or existing processes are involved.
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { runnerLaunchArgs, spawnDevelopmentRunner } from "../../../../scripts/dev-runner-bootstrap.mjs";

const [configPath, identityPath] = process.argv.slice(2);
const child = spawnDevelopmentRunner(runnerLaunchArgs(fileURLToPath(import.meta.resolve("tsx/cli")), configPath, false), {
  cwd: process.cwd(), env: process.env, stdio: "inherit",
});
// Record the supervisor root so cleanup covers both it and the directly launched daemon.
const stat = readFileSync(`/proc/${process.pid}/stat`, "utf8").split(") ").at(-1).split(" ");
writeFileSync(identityPath, JSON.stringify({ pid: process.pid, startedAt: stat[19] }));
child.on("exit", (code, signal) => { process.exitCode = signal ? 1 : (code ?? 1); });
child.on("error", (error) => { console.error(error.message); process.exitCode = 1; });
