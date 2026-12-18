import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  createConcurrently, Logger, KillOnSignal, KillOthers, LogError, LogExit, LogOutput,
} from "concurrently";

export function developmentCommands(watch) {
  return [
    { name: "cp", prefixColor: "blue", command: `pnpm --filter @wollipog/control-plane ${watch ? "dev" : "start"}` },
    { name: "runner", prefixColor: "magenta", command: `node scripts/dev-runner-bootstrap.mjs${watch ? "" : " --no-watch"}` },
    { name: "web", prefixColor: "green", command: "pnpm --filter @wollipog/web dev" },
    { name: "web-dist", prefixColor: "cyan", command: "pnpm --filter @wollipog/web dev:same-origin" },
  ];
}

/** Keep concurrently's shell/tree termination for other commands. The runner has its
 * own supervisor: never send the same shutdown to both that supervisor and its daemon. */
export function runDevelopmentCommands(commands, runnerArgs) {
  const logger = new Logger({});
  const abortController = new AbortController();
  let runner;
  let signalCount = 0;
  const forward = (signal) => {
    // KillOnSignal sends the first signal through command.kill below. Subsequent
    // user signals bypass kill-others deduplication and reach the bootstrap again.
    if (++signalCount > 1 && runner?.exitCode === null && runner.signalCode === null) {
      runner.kill(signal);
    }
  };
  const supervision = {
    handle(items) {
      const command = items.find((item) => item.name === "runner");
      command.kill = (signal = "SIGTERM") => {
        if (!command.killed && runner?.exitCode === null && runner.signalCode === null) {
          command.killed = true;
          runner.kill(signal);
        }
      };
      return { commands: items };
    },
  };
  const run = createConcurrently(commands, {
    logger, outputStream: process.stdout, abortSignal: abortController.signal,
    spawn(command, options) {
      if (command === commands.find((item) => item.name === "runner").command) {
        runner = spawn(process.execPath, runnerArgs, {
          ...options, detached: process.platform !== "win32",
        });
        return runner;
      }
      // Match concurrently's default shell selection for the other three commands.
      return spawn(command, {
        ...options, shell: process.env.npm_config_script_shell || (process.platform === "win32" ? true : "/bin/sh"),
      });
    },
    controllers: [
      supervision, new LogError({ logger }), new LogOutput({ logger }), new LogExit({ logger }),
      new KillOnSignal({ process, abortController }),
      new KillOthers({ logger, abortController, conditions: ["success", "failure"] }),
    ],
  });
  process.on("SIGINT", forward);
  process.on("SIGTERM", forward);
  process.on("SIGHUP", forward);
  const cleanup = () => {
    process.off("SIGINT", forward);
    process.off("SIGTERM", forward);
    process.off("SIGHUP", forward);
  };
  run.result.then(cleanup, cleanup);
  return run;
}

if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href === import.meta.url) {
  const watch = !process.argv.includes("--no-watch");
  const entry = fileURLToPath(new URL("./dev-runner-bootstrap.mjs", import.meta.url));
  runDevelopmentCommands(developmentCommands(watch), [entry, ...(watch ? [] : ["--no-watch"])])
    .result.then(() => { process.exitCode = 0; }, () => { process.exitCode = 1; });
}
