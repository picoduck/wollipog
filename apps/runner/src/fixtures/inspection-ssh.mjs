// Preloaded only in the isolated transport test. Never start SSH or run the received command.
import childProcess from "node:child_process";
import { appendFileSync } from "node:fs";

const { spawn } = childProcess;
childProcess.spawn = (command, args, options) => {
  if (command !== "/usr/bin/ssh") return spawn(command, args, options);
  appendFileSync(process.env.INSPECTION_LAUNCHES, JSON.stringify(args.at(-1)) + "\n");
  return spawn(process.execPath, ["-e", `
    process.stdin.resume();
    const timer = setInterval(() => {
      if (!require("node:fs").existsSync(process.argv[1])) return;
      clearInterval(timer);
      console.log("os=ubuntu");
      console.error("synthetic_secret=discard");
    }, 20);
  `, process.env.INSPECTION_RELEASE], { ...options, timeout: 15_000 });
};
