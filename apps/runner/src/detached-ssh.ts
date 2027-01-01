import { spawn } from "node:child_process";
import { Console } from "node:console";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { appendFileSync, chmodSync, lstatSync, readFileSync, renameSync, rmSync } from "node:fs";
import { connect, createServer } from "node:net";
import { join } from "node:path";
import { Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import type { ServiceHost } from "./service-cli.js";

export const logLimit = 1024 * 1024;

export function runnerLog(file: string) {
  return new Console(new Writable({
    write(chunk: Buffer, _, done) {
      try {
        const bytes = chunk.subarray(-logLimit);
        const stat = lstatSync(file, { throwIfNoEntry: false });
        if (stat && (!stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid!() || stat.mode & 0o077)) return done();
        if (stat && stat.size + bytes.length > logLimit) renameSync(file, file + ".1");
        appendFileSync(file, bytes, { mode: 0o600 });
      } catch { /* A full log volume must not bring down the runner. */ }
      done();
    },
  }));
}

// The command lock serializes mutations. This second lock belongs to the daemon
// itself, even while it is waiting for attestation. The kernel releases it at exit.
async function lifetime(box: string) {
  const lock = createServer(socket => socket.destroy());
  lock.listen("\0wollipog-detached-" + process.getuid!() + "-" + box);
  await once(lock, "listening");
  return lock;
}

function endpoint(dir: string) {
  const file = join(dir, "runner.sock");
  // Node can silently truncate a long Unix socket pathname.
  if (Buffer.byteLength(file) > 107) throw new Error("SSH service path too long");
  return file;
}

export async function serveDetached(box: string, dir: string, generation: string, stop: () => void) {
  await lifetime(box);
  // A caller killed between spawn and acknowledgement may have been superseded.
  if (readFileSync(join(dir, "launch"), "utf8") !== generation) process.exit(1);
  const file = endpoint(dir);
  rmSync(file, { force: true });
  globalThis.console = runnerLog(join(dir, "runner.log"));
  const server = createServer(socket => {
    socket.on("error", () => {});
    socket.setTimeout(3000, () => socket.destroy());
    socket.once("data", data => {
      socket.end(JSON.stringify({ pid: process.pid, generation }));
      if (data.toString() === "stop") stop();
    });
  });
  server.listen(file);
  await once(server, "listening");
  chmodSync(file, 0o600);
}

async function stopped(box: string) {
  try {
    (await lifetime(box)).close();
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EADDRINUSE") return false;
    throw error;
  }
}

// No PID file or kill(2). Only the listening runner can initiate its own
// graceful shutdown, and a missing reply is never proof of termination.
async function request(dir: string, action: string): Promise<{ pid: number; generation: string }> {
  const socket = connect(endpoint(dir));
  socket.setTimeout(3000, () => socket.destroy(new Error("SSH runner unresponsive")));
  try {
    await once(socket, "connect");
    socket.write(action);
    let reply = "";
    for await (const chunk of socket) reply += chunk;
    const value = JSON.parse(reply);
    if (!Number.isSafeInteger(value.pid) || value.pid <= 0 || typeof value.generation !== "string") throw new Error("Invalid SSH runner");
    return value;
  } finally { socket.destroy(); }
}

export async function detachedProcess(host: ServiceHost, box: string, dir: string, action: string, args: string[]) {
  const launch = join(dir, "launch");
  if (action === "stop" || action === "uninstall") {
    host.removeFile(launch);
    if (!await stopped(box)) {
      await request(dir, "stop");
      const deadline = Date.now() + 30_000;
      while (!await stopped(box)) {
        if (Date.now() >= deadline) throw new Error("SSH runner did not stop");
        await delay(100);
      }
    }
    host.removeFile(endpoint(dir));
    return null;
  }
  if (!await stopped(box)) return request(dir, "status");
  if (action !== "start") return null;
  endpoint(dir);
  const generation = randomUUID();
  host.writeFile(launch, generation, 0o600);
  const env: NodeJS.ProcessEnv = { ...host.env, WOLLIPOG_DETACHED_LAUNCH: generation };
  delete env.WOLLIPOG_SSH_SUPERVISED;
  delete env.WOLLIPOG_SSH_REQUIRE_CGROUP;
  const child = spawn(host.execPath, args, { cwd: dir, env, detached: true, stdio: "ignore" });
  await once(child, "spawn");
  child.unref();
  const deadline = Date.now() + 15_000;
  while (child.exitCode === null && child.signalCode === null && Date.now() < deadline) {
    await delay(50);
    try {
      const reply = await request(dir, "status");
      if (reply.generation === generation) return reply;
    } catch { /* The daemon has not opened its socket yet. */ }
  }
  throw new Error("SSH runner failed to start");
}
