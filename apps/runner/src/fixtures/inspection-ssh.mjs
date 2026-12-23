// Preloaded only in the isolated transport test. Never start SSH or run the received command.
import childProcess from "node:child_process";
import { appendFileSync } from "node:fs";

const { spawn } = childProcess;
childProcess.spawn = (command, args, options) => {
  if (command !== "/usr/bin/ssh") return spawn(command, args, options);
  appendFileSync(process.env.INSPECTION_LAUNCHES, JSON.stringify(args.at(-1)) + "\n");
  return spawn(process.execPath, ["-e", `
    process.stdin.resume();
    // The runner closes stdin normally. Its spawn timeout disappears if it dies before release.
    const deadline = performance.now() + 15_000;
    const timer = setInterval(() => {
      if (process.ppid !== Number(process.argv[2]) || performance.now() >= deadline) process.exit(1);
      if (!require("node:fs").existsSync(process.argv[1])) return;
      clearInterval(timer);
      console.log("os=ubuntu");
      console.error("synthetic_secret=discard");
    }, 20);
  `, process.env.INSPECTION_RELEASE, String(process.pid)], options);
};
