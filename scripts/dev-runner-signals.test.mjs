import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { developmentCommands } from "./dev-all.mjs";

const bootstrap = new URL("./dev-runner-bootstrap.mjs", import.meta.url).href;
const launcher = new URL("./dev-all.mjs", import.meta.url).href;
const cwd = fileURLToPath(new URL("..", import.meta.url));

test("development launcher preserves command names, colors, and watch selection", () => {
  const watched = developmentCommands(true);
  assert.deepEqual(watched.map(({ name, prefixColor }) => [name, prefixColor]), [
    ["cp", "blue"], ["runner", "magenta"], ["web", "green"], ["web-dist", "cyan"],
  ]);
  assert.deepEqual(watched.map(({ command }) => command), [
    "pnpm --filter @wollipog/control-plane dev", "node scripts/dev-runner-bootstrap.mjs",
    "pnpm --filter @wollipog/web dev", "pnpm --filter @wollipog/web dev:same-origin",
  ]);
  const unwatched = developmentCommands(false);
  assert.equal(unwatched[0].command, "pnpm --filter @wollipog/control-plane start");
  assert.equal(unwatched[1].command, "node scripts/dev-runner-bootstrap.mjs --no-watch");
  assert.deepEqual(unwatched.slice(2), watched.slice(2));
});

function stat(pid) {
  try { return readFileSync(`/proc/${pid}/stat`, "utf8").split(") ").at(-1).split(" "); }
  catch (error) { if (error.code === "ENOENT") return undefined; throw error; }
}

// Poll observable state with a generous deadline; no shutdown timing assumptions.
async function waitFor(predicate, output) {
  const deadline = performance.now() + 20_000;
  while (!predicate()) {
    assert.ok(performance.now() < deadline, `fixture stalled: ${output()}`);
    await delay(20);
  }
}

// These files carry content across processes. Rename only after the write completes;
// existence-only markers (draining, release, drained) need no publication helper.
const publishFixtureFile = `
  function publishFile(path, content) {
    writeFileSync(path + '.tmp', content);
    renameSync(path + '.tmp', path);
  }
`;

async function observeDaemon(child, ready, output) {
  let observed;
  await waitFor(() => {
    assert.ok(child.exitCode === null && child.signalCode === null,
      `fixture supervisor exited before daemon readiness (code ${child.exitCode}, signal ${child.signalCode}): ${output()}`);
    if (!existsSync(ready)) return false;
    const content = readFileSync(ready, "utf8");
    assert.match(content, /^[1-9][0-9]*$/u, `invalid fixture daemon PID: ${JSON.stringify(content)}: ${output()}`);
    const pid = Number(content);
    assert.ok(Number.isSafeInteger(pid), `invalid fixture daemon PID: ${content}: ${output()}`);
    const state = stat(pid);
    assert.ok(state && state[0] !== "Z" && state[0] !== "X",
      `fixture daemon ${pid} exited before readiness observation: ${output()}`);
    observed = { pid, start: state[19], group: Number(state[2]) };
    return true;
  }, output);
  return observed;
}

test("fixture content publication hides an empty file until its write completes", { timeout: 30_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-signal-publication-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [name, content, previous] of [
    ["ready", "12345", undefined],
    ["identities", JSON.stringify({ bootstrap: 12345, launch: 23456 }), undefined],
    ["hangups", "2", "1"],
  ]) {
    const path = join(root, name);
    if (previous !== undefined) writeFileSync(path, previous);
    const child = spawn(process.execPath, ["--input-type=module", "-e", `
      import * as fs from 'node:fs';
      const { renameSync } = fs;
      function writeFileSync(path, content) {
        fs.writeFileSync(path, '');
        process.stdout.write('opened');
        // Block at the open/write boundary until the parent has inspected it.
        fs.readSync(0, Buffer.alloc(1), 0, 1, null);
        fs.writeFileSync(path, content);
      }
      ${publishFixtureFile}
      publishFile(${JSON.stringify(path)}, ${JSON.stringify(content)});
    `], { stdio: ["pipe", "pipe", "pipe"] });
    t.after(() => { if (child.exitCode === null) child.kill("SIGKILL"); });
    let output = "";
    child.stderr.on("data", (chunk) => { output += chunk; });
    const closed = new Promise((resolve) => child.once("close", resolve));
    await new Promise((resolve, reject) => {
      child.stdout.once("data", resolve);
      child.once("error", reject);
      child.once("exit", () => reject(new Error(`writer exited before opening: ${output}`)));
    });
    assert.equal(existsSync(path), previous !== undefined);
    if (previous !== undefined) assert.equal(readFileSync(path, "utf8"), previous);
    child.stdin.end("continue");
    await closed;
    assert.equal(child.exitCode, 0, output);
    assert.equal(readFileSync(path, "utf8"), content);
  }
});

test("fixture readiness reports an early supervisor exit with captured output", { timeout: 30_000 }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-signal-early-exit-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const child = spawn(process.execPath, ["-e", "console.error('early-exit diagnostic'); process.exitCode = 7"], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.on("data", (chunk) => { output += chunk; });
  child.stderr.on("data", (chunk) => { output += chunk; });
  await new Promise((resolve) => child.once("close", resolve));
  await assert.rejects(observeDaemon(child, join(root, "ready"), () => output),
    /fixture supervisor exited before daemon readiness .*code 7.*early-exit diagnostic/su);
});

test("fixture readiness reports a departed daemon with captured output", { skip: process.platform !== "linux" }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-signal-departed-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const child = spawn(process.execPath, ["-e", "console.error('departed-daemon diagnostic')"], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stderr.on("data", (chunk) => { output += chunk; });
  await new Promise((resolve) => child.once("close", resolve));
  const ready = join(root, "ready");
  writeFileSync(ready, String(child.pid));
  await assert.rejects(observeDaemon({ exitCode: null, signalCode: null }, ready, () => output),
    /fixture daemon [0-9]+ exited before readiness observation: .*departed-daemon diagnostic/su);
});

for (const watch of [false, true]) {
  for (const trigger of ["terminal", "SIGINT", "SIGTERM", "SIGHUP", "SIGHUP-twice", "second", "launcher-terminal", "launcher-SIGTERM", "launcher-SIGHUP", "launcher-SIGHUP-twice", "launcher-sibling", "launcher-second"]) {
    test(`runner signal supervision: ${watch ? "watch" : "no-watch"} ${trigger}`, {
      skip: process.platform !== "linux", timeout: 30_000,
    }, async (t) => {
      const root = mkdtempSync(join(tmpdir(), "wollipog-signal-group-"));
      const ready = join(root, "ready");
      const draining = join(root, "draining");
      const release = join(root, "release");
      const drained = join(root, "drained");
      const entry = join(root, "daemon.ts");
      const supervisor = join(root, "bootstrap.mjs");
      const identities = join(root, "identities");
      const hangups = join(root, "hangups");
      const second = trigger.endsWith("second");
      const throughLauncher = trigger.startsWith("launcher-");
      writeFileSync(entry, `
        import { existsSync, renameSync, writeFileSync } from 'node:fs';
        ${publishFixtureFile}
        let shuttingDown = false;
        function shutdown(signal) {
          if (shuttingDown) process.exit(1);
          shuttingDown = true;
          writeFileSync(${JSON.stringify(draining)}, signal);
          const drain = setInterval(() => {
            if (existsSync(${JSON.stringify(release)})) {
              writeFileSync(${JSON.stringify(drained)}, 'drained');
              clearInterval(drain);
              process.exit(0);
            }
          }, 20);
        }
        process.on('SIGINT', shutdown);
        process.on('SIGTERM', shutdown);
        publishFile(${JSON.stringify(ready)}, String(process.pid));
        setInterval(() => {}, 1000);
      `);
      writeFileSync(supervisor, `
        import { runnerLaunchArgs, spawnDevelopmentRunner } from ${JSON.stringify(bootstrap)};
        import { renameSync, writeFileSync } from 'node:fs';
        ${publishFixtureFile}
        const args = runnerLaunchArgs(${JSON.stringify(fileURLToPath(import.meta.resolve("tsx/cli")))}, '/unused', ${watch});
        args[args.indexOf('apps/runner/src/cli.ts')] = ${JSON.stringify(entry)};
        const child = spawnDevelopmentRunner(args, { cwd: ${JSON.stringify(cwd)}, stdio: 'inherit' });
        publishFile(${JSON.stringify(identities)}, JSON.stringify({ bootstrap: process.pid, launch: child.pid }));
        ${throughLauncher ? "" : `let count = 0; process.on('SIGHUP', () => publishFile(${JSON.stringify(hangups)}, String(++count)));`}
        child.on('exit', (code, signal) => { process.exitCode = signal ? 1 : code; });
      `);
      const launcherEntry = join(root, "launcher.mjs");
      const siblingEntry = join(root, "sibling.cjs");
      const siblingRelease = join(root, "sibling-release");
      writeFileSync(siblingEntry, `
        const fs = require('node:fs');
        setInterval(() => { if (fs.existsSync(${JSON.stringify(siblingRelease)})) process.exit(0); }, 20);
      `);
      writeFileSync(launcherEntry, `
        import { runDevelopmentCommands } from ${JSON.stringify(launcher)};
        import { renameSync, writeFileSync } from 'node:fs';
        ${publishFixtureFile}
        const run = runDevelopmentCommands([
          {name: 'runner', command: 'synthetic-runner'},
          {name: 'sibling', command: ${JSON.stringify(`${JSON.stringify(process.execPath)} ${JSON.stringify(siblingEntry)}`)}}
        ], [${JSON.stringify(supervisor)}]);
        let count = 0; process.on('SIGHUP', () => publishFile(${JSON.stringify(hangups)}, String(++count)));
        run.result.then(() => {process.exitCode = 0}, () => {process.exitCode = 1});
      `);
      const child = spawn(process.execPath, [throughLauncher ? launcherEntry : supervisor], {
        cwd, detached: true, stdio: ["ignore", "pipe", "pipe"],
      });
      let output = "";
      child.stdout.on("data", (chunk) => { output += chunk; });
      child.stderr.on("data", (chunk) => { output += chunk; });
      let daemon;
      let daemonStart;
      let daemonGroup;
      let suspended;
      let suspendedStart;
      t.after(async () => {
        if (suspended && stat(suspended)?.[19] === suspendedStart) {
          process.kill(suspended, "SIGCONT");
          process.kill(suspended, "SIGKILL");
        }
        if (daemon && stat(daemon)?.[19] === daemonStart) {
          try { process.kill(-daemonGroup, "SIGKILL"); } catch (error) { if (error.code !== "ESRCH") throw error; }
        }
        if (child.exitCode === null && child.signalCode === null) {
          process.kill(-child.pid, "SIGCONT");
          process.kill(-child.pid, "SIGKILL");
          await new Promise((done) => child.once("exit", done));
        }
        rmSync(root, { recursive: true, force: true });
      });
      const observed = await observeDaemon(child, ready, () => output);
      daemon = observed.pid;
      daemonStart = observed.start;
      daemonGroup = observed.group;
      if (trigger === "launcher-sibling") {
        writeFileSync(siblingRelease, "exit sibling and trigger kill-others");
      } else if (trigger === "launcher-terminal" || trigger.startsWith("launcher-SIGHUP")) {
        process.kill(-child.pid, trigger.startsWith("launcher-SIGHUP") ? "SIGHUP" : "SIGINT");
      } else if (trigger === "terminal") {
        // Freeze the bootstrap so direct group delivery is handled before its relay.
        process.kill(child.pid, "SIGSTOP");
        await waitFor(() => stat(child.pid)?.[0] === "T", () => output);
        process.kill(-child.pid, "SIGINT");
        if (daemonGroup === child.pid) {
          await waitFor(() => existsSync(draining), () => output);
        }
        process.kill(child.pid, "SIGCONT");
      } else {
        child.kill(trigger.startsWith("SIGHUP") ? "SIGHUP" : trigger.endsWith("SIGTERM") ? "SIGTERM" : "SIGINT");
      }
      await waitFor(() => {
        assert.equal(child.signalCode, null, output);
        return existsSync(draining);
      }, () => output);
      if (second) child.kill("SIGINT");
      else {
        if (trigger.endsWith("-twice")) {
          await waitFor(() => existsSync(identities), () => output);
          const pids = JSON.parse(readFileSync(identities, "utf8"));
          suspended = throughLauncher ? pids.bootstrap : pids.launch;
          suspendedStart = stat(suspended)[19];
          process.kill(suspended, "SIGSTOP");
          await waitFor(() => stat(suspended)?.[0] === "T", () => output);
          process.kill(-child.pid, "SIGHUP");
          await waitFor(() => existsSync(hangups) && readFileSync(hangups, "utf8") === "2", () => output);
          const status = readFileSync(`/proc/${suspended}/status`, "utf8");
          const signalBit = 1n << BigInt(throughLauncher ? 0 : 14);
          for (const key of ["SigPnd", "ShdPnd"]) {
            const mask = status.match(new RegExp(`^${key}:\\s+([0-9a-f]+)`, "m"))[1];
            assert.equal(BigInt(`0x${mask}`) & signalBit, 0n, "duplicate hang-up must not queue another shutdown");
          }
          process.kill(suspended, "SIGCONT");
          suspended = undefined;
        }
        // A separate process group is what prevents a delayed second delivery.
        assert.notEqual(daemonGroup, child.pid, "daemon must not receive terminal signals directly");
        writeFileSync(release, "finish pending drain");
      }
      await waitFor(() => child.exitCode !== null || child.signalCode !== null, () => output);
      // tsx watch reports 0 after force-killing its daemon on a second signal.
      const expected = trigger === "launcher-SIGTERM" || trigger.startsWith("launcher-SIGHUP") || (second && !watch && !throughLauncher) ? 1 : 0;
      assert.equal(child.exitCode, expected, output);
      if (throughLauncher && !second) assert.match(output, /synthetic-runner exited with code 0/u);
      assert.equal(existsSync(drained), !second, output);
    });
  }
}
