import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, type Readable, type Writable } from "node:stream";
import { pathToFileURL } from "node:url";
import type { GhRunner } from "./campaign-forge-status.js";
import type { GlabRunner } from "./campaign-gitlab-status.js";
import { CLAUDE_WOLLIPOG_MCP_TIMEOUT_MS } from "./claude-wollipog-mcp.js";
import {
  attachWslAgentControlBroker,
  validateWslAgentControlCliArgs,
  WSL_AGENT_CONTROL_HELPER_SOURCE,
  type WslAgentControlLaunch,
} from "./wsl-agent-control.js";

test("Direct WSL CLI bridge accepts only the Agent Control command families and no auth override", () => {
  assert.deepEqual(validateWslAgentControlCliArgs(["session", "list", "--json"]), ["session", "list", "--json"]);
  assert.deepEqual(validateWslAgentControlCliArgs(["worktree", "discard", "--path", "/tmp/w"]), ["worktree", "discard", "--path", "/tmp/w"]);
  for (const args of [
    ["admin", "status"], ["service", "restart"], ["session", "list", "--url=http://other"],
    ["session", "list", "--token-file", "/tmp/other"], ["session", "list\nadmin"],
  ]) assert.throws(() => validateWslAgentControlCliArgs(args), /allowlist|override|invalid/u);
});

test("target-local helper has no process or network launcher surface", () => {
  assert.doesNotMatch(WSL_AGENT_CONTROL_HELPER_SOURCE, /child_process|\bspawn\s*\(|\bexec(?:File)?\s*\(|createConnection\([^s]/u);
  assert.match(WSL_AGENT_CONTROL_HELPER_SOURCE, /net\.createConnection\(socketPath\)/u);
  assert.match(WSL_AGENT_CONTROL_HELPER_SOURCE, /server\.listen\(socketPath/u);
  assert.match(WSL_AGENT_CONTROL_HELPER_SOURCE, /output\(\{\.\.\.msg,type:"open",id\}\)/u,
    "relay-assigned frame type and connection id must override untrusted client fields");
});

/** Pauses the relay inside each file write: once with the file created but empty, once half written.
 * It reports the pause on fd 4 and blocks on fd 5, so it also ends when this process goes away. */
const HELD_WRITER_PRELOAD = String.raw`import fs from "node:fs";
fs.writeFileSync = (path, data, options) => {
  const bytes = Buffer.from(data);
  const half = Math.floor(bytes.length / 2);
  const fd = fs.openSync(path, options.flag, options.mode);
  const hold = () => { fs.writeSync(4, "held\n"); if (fs.readSync(5, Buffer.alloc(1)) !== 1) process.exit(70); };
  hold();
  fs.writeSync(fd, bytes.subarray(0, half));
  hold();
  fs.writeSync(fd, bytes.subarray(half));
  fs.closeSync(fd);
};
`;

async function killAndWait(child: ChildProcess): Promise<void> {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
  child.kill("SIGKILL");
  await closed;
}

const shellQuote = (value: string) => `'${value.replaceAll("'", `'"'"'`)}'`;

function startRelay(t: TestContext, options: { heldWriter?: boolean } = {}) {
  const root = mkdtempSync(join(tmpdir(), "wlp-helper-source-"));
  const dir = join(root, "launch");
  mkdirSync(dir);
  // The launcher must quote this path for its shell.
  const helper = join(root, "relay's helper.mjs");
  const socketPath = join(dir, "control.sock");
  const token = "wollipoga_pipe_only";
  const mcp = JSON.stringify({ mcpServers: { wollipog: { command: "/usr/bin/node" } } });
  writeFileSync(helper, WSL_AGENT_CONTROL_HELPER_SOURCE);
  const preload = join(root, "held-writer.mjs");
  if (options.heldWriter) writeFileSync(preload, HELD_WRITER_PRELOAD);
  const helperFd = process.platform === "linux" ? openSync(helper, "r") : undefined;
  const child = spawn(process.execPath, [
    ...(options.heldWriter ? ["--import", pathToFileURL(preload).href] : []),
    helperFd === undefined ? helper : "/proc/self/fd/3", "serve", socketPath,
  ], { stdio: ["pipe", "pipe", "pipe", helperFd ?? "ignore",
    ...(options.heldWriter ? ["pipe", "pipe"] as const : [])] }) as ChildProcessWithoutNullStreams;
  if (helperFd !== undefined) closeSync(helperFd);
  t.after(async () => {
    await killAndWait(child);
    rmSync(root, { recursive: true, force: true });
  });
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => { stderr += chunk; });
  // A relay that refuses its bootstrap can exit before this process finishes writing to it.
  child.stdin.on("error", () => {});
  const { uid } = statSync(root);
  const files: Record<string, { content: string; mode: number; uid: number }> = {
    token: { content: token, mode: 0o600, uid },
    "mcp.json": { content: mcp, mode: 0o600, uid },
    cli: { content: `#!/bin/sh\nexec ${shellQuote(process.execPath)} ${shellQuote(helper)} cli "$@"\n`, mode: 0o700, uid },
  };
  const bootstrap = { type: "bootstrap", runtime: process.execPath, helper,
    token: Buffer.from(token).toString("base64"), mcp: Buffer.from(mcp).toString("base64") };
  /** The bootstrap files visible under their final names, exactly as a provider would read them. */
  const published = () => Object.fromEntries(Object.keys(files).filter((name) => existsSync(join(dir, name)))
    .map((name) => {
      const stat = statSync(join(dir, name));
      return [name, { content: readFileSync(join(dir, name), "utf8"), mode: stat.mode & 0o777, uid: stat.uid }];
    }));
  // Only a held writer has these: it reports each pause on `held` and waits for a byte on `release`.
  const [, , , , held, release] = child.stdio as unknown as [Writable, Readable, Readable, null, Readable, Writable];
  release?.on("error", () => {});
  return { root, dir, socketPath, token, child, files, bootstrap, published, held, release, uid, stderr: () => stderr,
    send: (frame: unknown) => { child.stdin.write(`${JSON.stringify(frame)}\n`); } };
}

test("target-local relay materializes owner-only bootstrap files and owns frame identity", { timeout: 60_000 }, async (t) => {
  const relay = startRelay(t);
  const { child, dir, socketPath, token } = relay;
  relay.send(relay.bootstrap);
  // Existence is the whole readiness contract here, as it is for the provider launch gates: a
  // visible file must already be complete, so its content is read once and never waited for.
  const names = ["control.sock", ...Object.keys(relay.files)];
  const deadline = Date.now() + 5_000;
  while (!names.every((name) => existsSync(join(dir, name))) &&
      Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(names.filter((name) => !existsSync(join(dir, name))), [], relay.stderr());
  assert.deepEqual(relay.published(), relay.files);
  const relayFrame = new Promise<Record<string, unknown>>((resolve, reject) => {
    let pending = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      pending += chunk;
      const at = pending.indexOf("\n");
      if (at >= 0) resolve(JSON.parse(pending.slice(0, at)) as Record<string, unknown>);
    });
    child.once("error", reject);
  });
  const socket = createConnection(socketPath);
  await new Promise<void>((resolve, reject) => { socket.once("connect", resolve); socket.once("error", reject); });
  socket.write(`${JSON.stringify({ type: "data", id: "forged", v: 1, kind: "mcp", sessionId: "s", token })}\n`);
  assert.deepEqual(await relayFrame, { type: "open", id: "1", v: 1, kind: "mcp", sessionId: "s", token });
  socket.destroy();

  const cliFrame = new Promise<Record<string, unknown>>((resolve, reject) => {
    let pending = "";
    child.stdout.on("data", (chunk: string) => {
      pending += chunk;
      for (;;) {
        const at = pending.indexOf("\n");
        if (at < 0) break;
        const frame = JSON.parse(pending.slice(0, at)) as Record<string, unknown>;
        pending = pending.slice(at + 1);
        if (frame.type === "open" && frame.kind === "cli") { resolve(frame); return; }
      }
    });
    child.once("error", reject);
  });
  const cli = spawn(join(dir, "cli"), ["session", "list", "--json"], {
    env: { ...process.env, WOLLIPOG_AGENT_CONTROL_SOCKET: socketPath,
      WOLLIPOG_SESSION_TOKEN_FILE: join(dir, "token"), WOLLIPOG_SESSION_ID: "s_child" },
  });
  t.after(() => killAndWait(cli));
  let cliOutput = "";
  cli.stdout.setEncoding("utf8");
  cli.stdout.on("data", (chunk: string) => { cliOutput += chunk; });
  const request = await cliFrame;
  assert.deepEqual(request.args, ["session", "list", "--json"]);
  assert.equal(request.sessionId, "s_child");
  child.stdin.write(`${JSON.stringify({ id: request.id, accepted: true })}\n`);
  child.stdin.write(`${JSON.stringify({ id: request.id, stream: "stdout",
    data: Buffer.from('{"sessions":[]}\n').toString("base64") })}\n`);
  child.stdin.write(`${JSON.stringify({ id: request.id, exit: 0 })}\n`);
  assert.equal(await new Promise<number | null>((resolve) => cli.once("close", resolve)), 0);
  assert.equal(cliOutput, '{"sessions":[]}\n');
  assert.deepEqual(readdirSync(dir).sort(), [...names].sort(), "no staging name outlives publication");
  for (const name of Object.keys(relay.files)) {
    assert.equal(statSync(join(dir, name)).nlink, 1, "the native launcher accepts only singly linked files");
  }

  child.kill();
  await new Promise<void>((resolve) => child.once("close", () => resolve()));
  assert.equal(existsSync(socketPath), false);
  assert.equal(existsSync(join(dir, "token")), false);
  assert.equal(existsSync(join(dir, "mcp.json")), false);
  assert.equal(existsSync(join(dir, "cli")), false);
  assert.equal(existsSync(dir), true,
    "relay preserves the pinned session directory for a subsequent metadata/provider launch");
});

test("a relay stopped inside a bootstrap write exposes no incomplete file and does not open the launch gate", { timeout: 60_000 }, async (t) => {
  const relay = startRelay(t, { heldWriter: true });
  let pauses = 0;
  let wake = () => {};
  relay.held.on("data", (chunk: Buffer) => { pauses += chunk.toString().split("\n").length - 1; wake(); });
  let closed = false;
  relay.child.once("close", () => { closed = true; wake(); });
  relay.send(relay.bootstrap);

  const writes = Object.keys(relay.files).length;
  for (let pause = 1; pause <= writes * 2; pause++) {
    while (pauses < pause) {
      assert.equal(closed, false, relay.stderr());
      await new Promise<void>((resolve) => { wake = resolve; });
    }
    const visible = relay.published();
    for (const [name, file] of Object.entries(visible)) {
      assert.deepEqual(file, relay.files[name], `${name} is visible before it is complete (pause ${pause})`);
    }
    assert.equal("mcp.json" in visible, false,
      "mcp.json opens the provider launch gate, so it appears only after every other file");
    for (const entry of readdirSync(relay.dir)) {
      const stat = statSync(join(relay.dir, entry));
      if (!stat.isFile()) continue;
      assert.equal(stat.mode & 0o077, 0, `${entry} is owner-only while it is written`);
      assert.equal(stat.uid, relay.uid, `${entry} belongs to the relay's user while it is written`);
    }
    relay.release.write(".");
  }
  const deadline = Date.now() + 5_000;
  while (!existsSync(join(relay.dir, "mcp.json")) &&
      Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(relay.published(), relay.files, relay.stderr());
});

test("target-local relay refuses a malformed bootstrap without writing any file", { timeout: 60_000 }, async (t) => {
  const malformed: Array<Record<string, unknown>> = [
    { type: "open" }, { token: 1 }, { token: undefined }, { mcp: null }, { runtime: "node" },
    { runtime: "/usr/bin/node\nid" }, { helper: "helper.mjs" }, { helper: "/tmp/helper\0" },
  ];
  await Promise.all(malformed.map(async (override) => {
    // The relay removes its files when it exits, so watch for the writes themselves: any write
    // would report a pause here, and ending `release` makes the relay exit from that pause.
    const relay = startRelay(t, { heldWriter: true });
    let writes = 0;
    relay.held.on("data", () => { writes++; });
    relay.release.end();
    const closed = new Promise<number | null>((resolve) => relay.child.once("close", resolve));
    relay.send({ ...relay.bootstrap, ...override });
    const code = await closed;
    assert.equal(writes, 0, `${JSON.stringify(override)} is refused before anything is written`);
    assert.equal(code, 1, relay.stderr());
    assert.match(relay.stderr(), /invalid bridge bootstrap/u);
    assert.deepEqual(readdirSync(relay.dir), []);
  }));
});

test("target-local relay refuses to publish over an existing entry", { timeout: 60_000 }, async (t) => {
  await Promise.all(["token", "mcp.json", "cli", "token.pending"].map(async (name) => {
    const relay = startRelay(t);
    const outside = join(relay.root, "outside");
    writeFileSync(outside, "keep");
    symlinkSync(outside, join(relay.dir, name));
    const closed = new Promise<number | null>((resolve) => relay.child.once("close", resolve));
    relay.send(relay.bootstrap);
    assert.notEqual(await closed, 0, name);
    assert.match(relay.stderr(), /EEXIST/u);
    assert.equal(readFileSync(outside, "utf8"), "keep", "a planted link is never written through");
    assert.deepEqual(readdirSync(relay.dir), [], "a refused bootstrap leaves no credential behind");
  }));
});

function fixture(): { config: WslAgentControlLaunch; fromHelper: PassThrough; toHelper: PassThrough; lines: string[] } {
  const dir = mkdtempSync(join(tmpdir(), "wlp-wsl-control-"));
  const token = "wollipoga_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
  const tokenFile = join(dir, "token");
  const readyFile = join(dir, "ready");
  writeFileSync(tokenFile, token);
  writeFileSync(readyFile, createHash("sha256").update(token).digest("hex"));
  const fromHelper = new PassThrough();
  const toHelper = new PassThrough();
  const lines: string[] = [];
  let pending = "";
  toHelper.setEncoding("utf8");
  toHelper.on("data", (chunk: string) => {
    pending += chunk;
    for (;;) {
      const at = pending.indexOf("\n");
      if (at < 0) break;
      lines.push(pending.slice(0, at));
      pending = pending.slice(at + 1);
    }
  });
  return { config: { protocolVersion: 1, distro: "Ubuntu", nodeRuntime: "/usr/bin/node",
    helperPath: "/usr/local/lib/wollipog/wsl-agent-control-v1.mjs", sessionId: "session-a", token,
    tokenFile, readyFile, cpUrl: "http://127.0.0.1:4317" }, fromHelper, toHelper, lines };
}

async function tick(): Promise<void> { await new Promise((resolve) => setImmediate(resolve)); }

test("broker dispatches a CLI command through the Node argv boundary", async () => {
  const f = fixture();
  const routes: string[] = [];
  const dispose = attachWslAgentControlBroker(f.fromHelper, f.toHelper, f.config, async (url) => {
    routes.push(url);
    return { ok: true, status: 200, text: async () => JSON.stringify(url.endsWith("/api/compatibility")
      ? { protocolVersion: 1000 }
      : { sessions: [] }) };
  });
  f.fromHelper.write(`${JSON.stringify({ type: "open", id: "cli", v: 1, kind: "cli",
    sessionId: f.config.sessionId, token: f.config.token, args: ["session", "list", "--json"] })}\n`);
  for (let attempt = 0; attempt < 50 && !f.lines.some((line) => JSON.parse(line).exit === 0); attempt++) await tick();
  const messages = f.lines.map((line) => JSON.parse(line));
  assert.equal(messages.some((message) => message.exit === 0), true);
  assert.deepEqual(messages.filter((message) => message.data)
    .map((message) => Buffer.from(message.data, "base64").toString()).join(""), `${JSON.stringify({ sessions: [] })}\n`);
  assert.deepEqual(routes, ["http://127.0.0.1:4317/api/compatibility", "http://127.0.0.1:4317/api/sessions"]);
  dispose();
});

test("Direct WSL pull request waits read GitHub with the session's gh, through MCP and the CLI bridge", async () => {
  const head = "44579c6c25235598f1a28f8ccb0449cb8dbbc810";
  const ghCalls: string[][] = [];
  const gh: GhRunner = async (args) => {
    ghCalls.push(args);
    const json = (value: unknown) => ({ stdout: JSON.stringify(value), stderr: "", code: null, timedOut: false });
    if (args.includes("graphql")) {
      return json({ data: { repository: { defaultBranchRef: { name: "main" }, pullRequest: {
        url: "https://github.com/o/r/pull/1", state: "MERGED", isDraft: false, headRefOid: head, baseRefName: "main",
        mergeStateStatus: "UNKNOWN", mergeCommit: { oid: head }, mergeQueueEntry: null,
        commits: { nodes: [{ commit: { oid: head, statusCheckRollup: null } }] },
      } } } });
    }
    return json([]);
  };
  assert.deepEqual(validateWslAgentControlCliArgs(["pr", "wait", "o/r#1", "--json"]), ["pr", "wait", "o/r#1", "--json"]);

  const f = fixture();
  const fetched: string[] = [];
  const dispose = attachWslAgentControlBroker(f.fromHelper, f.toHelper, f.config, async (url) => {
    fetched.push(url);
    throw new Error("a pull request wait never contacts the control plane");
  }, gh);
  f.fromHelper.write(`${JSON.stringify({ type: "open", id: "cli", v: 1, kind: "cli",
    sessionId: f.config.sessionId, token: f.config.token, args: ["pr", "wait", "o/r#1", "--json"] })}\n`);
  for (let attempt = 0; attempt < 50 && !f.lines.some((line) => JSON.parse(line).exit !== undefined); attempt++) await tick();
  const cli = f.lines.map((line) => JSON.parse(line));
  assert.equal(cli.find((message) => message.exit !== undefined)?.exit, 0);
  assert.equal(JSON.parse(cli.filter((message) => message.data)
    .map((message) => Buffer.from(message.data, "base64").toString()).join("")).outcome, "merged");

  f.fromHelper.write(`${JSON.stringify({ type: "open", id: "mcp", v: 1, kind: "mcp", sessionId: f.config.sessionId, token: f.config.token })}\n`);
  await tick();
  const call = `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call",
    params: { name: "wait_pull_request", arguments: { pullRequest: "o/r#1" } } })}\n`;
  const before = f.lines.length;
  f.fromHelper.write(`${JSON.stringify({ type: "data", id: "mcp", data: Buffer.from(call).toString("base64") })}\n`);
  for (let attempt = 0; attempt < 50 && !f.lines.slice(before).some((line) => JSON.parse(line).data); attempt++) await tick();
  const response = JSON.parse(f.lines.slice(before).map((line) => JSON.parse(line)).filter((message) => message.data)
    .map((message) => Buffer.from(message.data, "base64").toString()).join("").trim());
  assert.equal(JSON.parse(response.result.content[0].text).outcome, "merged");
  assert.equal(ghCalls.filter((args) => args.includes("graphql")).length, 2);
  assert.deepEqual(fetched, []);
  dispose();
});

test("a bridged GitLab merge request wait reads with the distro's own glab through both CLI and MCP (#3602)", async () => {
  const project = "gitlab.example.com/group/project";
  const glabCalls: string[][] = [];
  const glab: GlabRunner = async (args) => {
    glabCalls.push(args);
    return { stdout: JSON.stringify({ iid: 1, state: "merged", draft: false, sha: "44579c6c25235598f1a28f8ccb0449cb8dbbc810",
      target_branch: "main", merge_commit_sha: "a".repeat(40), web_url: `https://${project}/-/merge_requests/1` }),
    stderr: "", code: null, timedOut: false };
  };
  const gh: GhRunner = async () => { throw new Error("a GitLab merge request never reaches gh"); };
  const f = fixture();
  const dispose = attachWslAgentControlBroker(f.fromHelper, f.toHelper, f.config, async () => {
    throw new Error("a merge request wait never contacts the control plane");
  }, gh, glab);
  f.fromHelper.write(`${JSON.stringify({ type: "open", id: "cli", v: 1, kind: "cli",
    sessionId: f.config.sessionId, token: f.config.token, args: ["pr", "wait", `${project}!1`, "--json"] })}\n`);
  for (let attempt = 0; attempt < 50 && !f.lines.some((line) => JSON.parse(line).exit !== undefined); attempt++) await tick();
  const cli = f.lines.map((line) => JSON.parse(line));
  assert.equal(cli.find((message) => message.exit !== undefined)?.exit, 0);
  assert.equal(JSON.parse(cli.filter((message) => message.data)
    .map((message) => Buffer.from(message.data, "base64").toString()).join("")).outcome, "merged");

  f.fromHelper.write(`${JSON.stringify({ type: "open", id: "mcp", v: 1, kind: "mcp", sessionId: f.config.sessionId, token: f.config.token })}\n`);
  await tick();
  const call = `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call",
    params: { name: "wait_pull_request", arguments: { pullRequest: `https://${project}/-/merge_requests/1` } } })}\n`;
  const before = f.lines.length;
  f.fromHelper.write(`${JSON.stringify({ type: "data", id: "mcp", data: Buffer.from(call).toString("base64") })}\n`);
  for (let attempt = 0; attempt < 50 && !f.lines.slice(before).some((line) => JSON.parse(line).data); attempt++) await tick();
  const response = JSON.parse(f.lines.slice(before).map((line) => JSON.parse(line)).filter((message) => message.data)
    .map((message) => Buffer.from(message.data, "base64").toString()).join("").trim());
  assert.equal(JSON.parse(response.result.content[0].text).outcome, "merged");
  assert.equal(glabCalls.length, 2, "both routes used the distro's glab");
  dispose();
});

test("closing a bridged pull request wait cancels it before any further GitHub read", async () => {
  let release!: () => void;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const calls: string[][] = [];
  const gh: GhRunner = async (args) => {
    calls.push(args);
    await held;
    return { stdout: JSON.stringify({ data: { repository: { defaultBranchRef: { name: "main" }, pullRequest: {
      url: "https://github.com/o/r/pull/1", state: "OPEN", isDraft: false, headRefOid: "44579c6c25235598f1a28f8ccb0449cb8dbbc810",
      baseRefName: "main", mergeStateStatus: "BLOCKED", mergeCommit: null, mergeQueueEntry: null, commits: { nodes: [] },
    } } } }), stderr: "", code: null, timedOut: false };
  };
  const f = fixture();
  const dispose = attachWslAgentControlBroker(f.fromHelper, f.toHelper, f.config, async () => {
    throw new Error("no control plane");
  }, gh);
  f.fromHelper.write(`${JSON.stringify({ type: "open", id: "cli", v: 1, kind: "cli",
    sessionId: f.config.sessionId, token: f.config.token, args: ["pr", "wait", "o/r#1", "--json"] })}\n`);
  for (let attempt = 0; attempt < 50 && calls.length === 0; attempt++) await tick();
  f.fromHelper.write(`${JSON.stringify({ type: "close", id: "cli" })}\n`);
  await tick();
  release();
  for (let attempt = 0; attempt < 20; attempt++) await tick();
  assert.equal(calls.length, 1, "no rules read after the connection closed");
  dispose();
});

test("broker rejects wrong-session, wrong-token, and stale credentials before opening a route", async () => {
  const f = fixture();
  const dispose = attachWslAgentControlBroker(f.fromHelper, f.toHelper, f.config);
  f.fromHelper.write(`${JSON.stringify({ type: "open", id: "one", v: 1, kind: "mcp", sessionId: "other", token: f.config.token })}\n`);
  f.fromHelper.write(`${JSON.stringify({ type: "open", id: "two", v: 1, kind: "mcp", sessionId: "session-a", token: "wrong" })}\n`);
  writeFileSync(f.config.readyFile, "0".repeat(64));
  f.fromHelper.write(`${JSON.stringify({ type: "open", id: "three", v: 1, kind: "mcp", sessionId: "session-a", token: f.config.token })}\n`);
  await tick();
  assert.equal(f.lines.filter((line) => JSON.parse(line).exit === 1).length, 3);
  assert.equal(f.lines.some((line) => JSON.parse(line).accepted === true), false);
  dispose();
});

test("broken broker output disposes without an unhandled pipe error or follow-up write", async () => {
  const f = fixture();
  const dispose = attachWslAgentControlBroker(f.fromHelper, f.toHelper, f.config);
  f.toHelper.destroy(new Error("simulated EPIPE"));
  await tick();
  assert.doesNotThrow(dispose, "disposal is idempotent after the write pipe fails");
  assert.doesNotThrow(() => f.fromHelper.write(`${JSON.stringify({ type: "open", id: "late", v: 1,
    kind: "mcp", sessionId: f.config.sessionId, token: f.config.token })}\n`));
  await tick();
});

test("broker authenticates exact MCP session and exposes only the Orchestrator tool table", async () => {
  const f = fixture();
  const dispose = attachWslAgentControlBroker(f.fromHelper, f.toHelper, f.config, async () => ({
    ok: true, status: 200, text: async () => "{}",
  }));
  const bootstrap = JSON.parse(f.lines[0]!);
  assert.equal(bootstrap.type, "bootstrap");
  assert.equal(bootstrap.runtime, f.config.nodeRuntime);
  assert.equal(bootstrap.helper, f.config.helperPath);
  assert.equal(Buffer.from(bootstrap.token, "base64").toString(), f.config.token);
  const wslMcp = JSON.parse(Buffer.from(bootstrap.mcp, "base64").toString());
  assert.equal(wslMcp.mcpServers.wollipog.env.WOLLIPOG_AGENT_CONTROL_SOCKET,
    "/tmp/wollipog-agent-control/control.sock");
  // The same per-server limit as a native launch's entry (#4072), and still the only server.
  assert.deepEqual(Object.keys(wslMcp.mcpServers), ["wollipog"]);
  assert.equal(wslMcp.mcpServers.wollipog.timeout, CLAUDE_WOLLIPOG_MCP_TIMEOUT_MS);
  assert.doesNotMatch(f.lines[0]!, /wollipoga_/u, "credential bytes are never sent as plaintext framing");
  f.fromHelper.write(`${JSON.stringify({ type: "open", id: "mcp", v: 1, kind: "mcp", sessionId: f.config.sessionId, token: f.config.token })}\n`);
  await tick();
  assert.equal(f.lines.some((line) => JSON.parse(line).accepted === true), true);
  const request = `${JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" })}\n`;
  f.fromHelper.write(`${JSON.stringify({ type: "data", id: "mcp", data: Buffer.from(request).toString("base64") })}\n`);
  await tick();
  const payloads = f.lines.map((line) => JSON.parse(line)).filter((message) => message.data)
    .map((message) => Buffer.from(message.data, "base64").toString());
  const response = JSON.parse(payloads.join("").trim());
  const names = response.result.tools.map((tool: { name: string }) => tool.name);
  assert.ok(names.includes("create_session"));
  assert.ok(names.includes("set_guardrails"));
  assert.ok(names.includes("restart_session"));
  dispose();
});
