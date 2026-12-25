import assert from "node:assert/strict";
import { createServer, type AddressInfo, type Server } from "node:net";
import { test } from "node:test";
import {
  RUNNER_NETWORK_NAMESPACE_ENV,
  SESSION_NETWORK_ENV,
  approvalRoute,
  browserPreflight,
  browserPreflightGuidance,
  commandNetworkEnvironment,
  currentNetworkNamespace,
  formatBrowserPreflight,
  parseBrowserPreflightArgs,
  type BrowserPreflightHost,
  type BrowserPreflightReport,
} from "./browser-preflight.js";
import type { SessionMeta } from "./session-store.js";
import { runWollipogCli } from "./wollipog-cli.js";

const RUNNER = "net:[4026531840]";
const ELSEWHERE = "net:[4026539999]";
const PORT = 42_000;
const BLOCK = { WOLLIPOG_PORT_BLOCK_START: "42000", WOLLIPOG_PORT_BLOCK_END: "42019", WOLLIPOG_PORT_BLOCK_SIZE: "20" };
/** A session on a current runner whose own boundary allows the network. */
const KNOWN = { [RUNNER_NETWORK_NAMESPACE_ENV]: RUNNER, [SESSION_NETWORK_ENV]: "inherit" };

/** Answers by address, then for every address; `"connected"` or an errno. */
function host(answers: string | Record<string, string>, over: Partial<BrowserPreflightHost> = {}): BrowserPreflightHost {
  return {
    platform: "linux",
    networkNamespace: () => RUNNER,
    connect: async (address) => {
      const answer = typeof answers === "string" ? answers : answers[address]!;
      return answer === "connected" ? { connected: true } : { connected: false, code: answer };
    },
    readCommandApproval: async () => "available",
    ...over,
  };
}
const check = (env: NodeJS.ProcessEnv, probe: BrowserPreflightHost) => browserPreflight([PORT], env, probe);

test("a refused socket is the boundary's doing and never reads as a stopped app", async () => {
  for (const code of ["EPERM", "EACCES"]) {
    const report = await check({ ...KNOWN, ...BLOCK }, host(code));
    assert.equal(report.outcome, "socket_denied", code);
    assert.match(report.summary, /says nothing about whether the app is running/u);
    assert.doesNotMatch(report.nextStep, /start the app/iu);
    assert.equal(report.approvalRoute?.status, "available");
    assert.match(report.nextStep, /require_escalated.*same command.*can be declined/u);
  }
});

test("a missing listener needs no permission change, and the runner is not asked for one", async () => {
  const report = await check(KNOWN, host("ECONNREFUSED", { readCommandApproval: () => assert.fail("nothing to look up") }));
  assert.equal(report.outcome, "no_listener");
  assert.equal(report.commandNetwork, "runner");
  assert.equal(report.approvalRoute, undefined);
  assert.match(report.nextStep, /Start the app.*No permission change is needed/u);
});

test("an approved command that connects reports a listener, not a ready app or a lasting grant", async () => {
  const report = await check({ ...KNOWN, ...BLOCK }, host("connected"));
  assert.equal(report.outcome, "listening");
  assert.equal(report.approvalRoute, undefined);
  assert.match(report.summary, /does not show it is your app/u);
  assert.match(report.nextStep, /later command is not covered/u);
});

test("a refused connection in a separate network is not a missing listener", async () => {
  // `--unshare-net` without the seccomp filter: the host's listener looks refused, not denied.
  const isolated = { networkNamespace: () => ELSEWHERE };
  const report = await check(KNOWN, host("ECONNREFUSED", isolated));
  assert.equal(report.outcome, "network_isolated");
  assert.equal(report.commandNetwork, "isolated");
  assert.match(report.summary, /not visible here, even while it is running/u);
  // Loopback itself can be down in a fresh namespace, which answers "unreachable" instead.
  assert.equal((await check(KNOWN, host("ENETUNREACH", isolated))).outcome, "network_isolated");
  // An approved command stays inside a boundary that wraps the whole session.
  const denied = await check({ ...KNOWN, [SESSION_NETWORK_ENV]: "deny" }, host("ECONNREFUSED", isolated));
  assert.equal(denied.approvalRoute?.status, "unavailable");
  assert.doesNotMatch(denied.nextStep, /require_escalated/u);
  // An app inside the same network is reachable, so a connection still counts.
  assert.equal((await check(KNOWN, host("connected", isolated))).outcome, "listening");
});

test("missing or malformed network metadata stays unknown", async () => {
  const cases: Array<[string, NodeJS.ProcessEnv, Partial<BrowserPreflightHost>]> = [
    ["an older runner", {}, {}],
    ["a malformed value", { [RUNNER_NETWORK_NAMESPACE_ENV]: "yes" }, {}],
    ["an unreadable namespace", KNOWN, { networkNamespace: () => undefined }],
    ["Windows", {}, { platform: "win32", networkNamespace: () => undefined }],
  ];
  for (const [name, env, over] of cases) {
    const report = await check(env, host("ECONNREFUSED", over));
    assert.equal(report.outcome, "no_listener_or_isolated", name);
    assert.equal(report.commandNetwork, "unknown", name);
    assert.doesNotMatch(report.nextStep, /No permission change is needed/u, name);
  }
  // macOS has no network namespaces to hide a listener in.
  const mac = await check({}, host("ECONNREFUSED", { platform: "darwin", networkNamespace: () => undefined }));
  assert.equal(mac.outcome, "no_listener");
});

test("only a confirmed turn behind a known boundary names an approval route", () => {
  assert.equal(approvalRoute(KNOWN, "available").status, "available");
  assert.equal(approvalRoute(KNOWN, "unavailable").status, "unavailable");
  assert.equal(approvalRoute(KNOWN, "unknown").status, "unknown");
  for (const approval of ["available", "unavailable", "unknown"] as const) {
    // An older runner or a native TUI records no boundary, and a denying one encloses approved commands.
    assert.equal(approvalRoute({}, approval).status, "unknown", approval);
    assert.equal(approvalRoute({ ...KNOWN, [SESSION_NETWORK_ENV]: "deny" }, approval).status, "unavailable", approval);
  }
});

test("a runner that cannot be asked is unknown, never permission, and its error is not repeated", async () => {
  const report = await check(KNOWN, host("EPERM", {
    readCommandApproval: async () => { throw new Error("/private/path secret-value"); },
  }));
  assert.equal(report.outcome, "socket_denied");
  assert.equal(report.approvalRoute?.status, "unknown");
  assert.match(report.nextStep, /Do not assume permission.*Report the blocker/u);
  assert.doesNotMatch(JSON.stringify(report), /private|secret-value|require_escalated/u);
});

test("a port reservation is reported apart from access to the port", async () => {
  const report = await browserPreflight([PORT, 3000], { ...KNOWN, ...BLOCK }, host("EPERM"));
  assert.deepEqual(report.portBlock, { start: 42_000, end: 42_019 });
  assert.deepEqual(report.ports.map(({ port, allocated, outcome }) => [port, allocated, outcome]),
    [[PORT, true, "socket_denied"], [3000, false, "socket_denied"]]);
  assert.match(report.notes.join(" "), /reservation is not permission to connect/u);
  // The runner exports empty strings for a worktree without a block.
  const none = await check({ ...KNOWN, WOLLIPOG_PORT_BLOCK_START: "", WOLLIPOG_PORT_BLOCK_END: "" }, host("connected"));
  assert.equal(none.portBlock, null);
  assert.equal(none.ports[0]!.allocated, null);
});

test("both loopback addresses count, and a disagreement is not guessed away", async () => {
  const outcome = async (v4: string, v6: string) => (await check(KNOWN, host({ "127.0.0.1": v4, "::1": v6 }))).outcome;
  const v6Only = await check(KNOWN, host({ "127.0.0.1": "ECONNREFUSED", "::1": "connected" }));
  assert.equal(v6Only.outcome, "listening");
  assert.match(v6Only.summary, /\[::1\]:42000/u);
  assert.doesNotMatch(v6Only.summary, /127\.0\.0\.1/u);
  assert.equal(await outcome("ECONNREFUSED", "EADDRNOTAVAIL"), "no_listener");
  assert.equal(await outcome("EPERM", "EAFNOSUPPORT"), "socket_denied");
  assert.equal(await outcome("ECONNREFUSED", "EPERM"), "inconclusive");
  assert.equal(await outcome("ETIMEDOUT", "ECONNREFUSED"), "inconclusive");
  assert.equal(await outcome("EADDRNOTAVAIL", "EADDRNOTAVAIL"), "inconclusive");
  assert.equal(await outcome("something /private/path", "ECONNREFUSED"), "inconclusive");
  const odd = await check(KNOWN, host("something /private/path"));
  assert.equal(odd.ports[0]!.addresses[0]!.code, "UNKNOWN");
});

test("with several ports the report leads with the most limiting result", async () => {
  const report = await browserPreflight([PORT, 42_001], KNOWN, host("", {
    connect: async (_address, port) => port === PORT ? { connected: true } : { connected: false, code: "ECONNREFUSED" },
  }));
  assert.equal(report.outcome, "no_listener");
  assert.match(report.summary, /local port 42001/u);
  assert.match(formatBrowserPreflight(report), /Port 42000: listening[^]*Port 42001: no_listener/u);
});

test("arguments accept only a few loopback ports", () => {
  const parse = (...args: string[]) => parseBrowserPreflightArgs(["browser", "preflight", ...args]);
  assert.deepEqual(parse("--port", "3000", "--port=3001", "--port", "3000", "--json"), { ports: [3000, 3001] });
  for (const args of [[], ["--port"], ["--port", "0"], ["--port", "65536"], ["--port", "1-9"], ["--port", "--json"],
    ["--host", "example.com", "--port", "1"], ["3000"], Array.from({ length: 9 }, (_, i) => `--port=${3000 + i}`)]) {
    assert.ok("error" in parse(...args), args.join(" "));
  }
  assert.ok("error" in parseBrowserPreflightArgs(["browser", "scan", "--port", "1"]));
});

function listen(server: Server): Promise<number> {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as AddressInfo).port)));
}
async function cli(args: string[], env: NodeJS.ProcessEnv, fetchImpl = async () => assert.fail("no request expected")) {
  let stdout = "", stderr = "";
  const code = await runWollipogCli(["node", "cli.js", "--wollipog-cli", "browser", "preflight", ...args], env,
    { stdout: (text) => { stdout += text; }, stderr: (text) => { stderr += text; } }, fetchImpl as never);
  return { code, stdout, stderr };
}

test("the command reports a real listener without sending it anything, then its absence", async () => {
  let received = 0;
  const server = createServer((socket) => { socket.on("data", (data) => { received += data.length; }); socket.on("error", () => {}); });
  const port = await listen(server);
  const env = commandNetworkEnvironment({ namespace: currentNetworkNamespace(), sessionNetwork: "inherit" });
  const up = await cli(["--port", String(port), "--json"], env);
  assert.equal(up.code, 0, up.stdout);
  assert.equal((JSON.parse(up.stdout) as BrowserPreflightReport).outcome, "listening");
  await new Promise<void>((resolve) => server.close(() => resolve()));
  assert.equal(received, 0);
  const down = await cli(["--port", String(port)], env);
  assert.equal(down.code, 3);
  assert.match(down.stdout, process.platform === "win32" ? /^Outcome: no_listener/u : /^Outcome: no_listener$/mu);
  assert.deepEqual(await cli(["--host", "example.com", "--json"], env), { code: 2, stderr: "",
    stdout: `${JSON.stringify({ error: "browser preflight takes only --port <port> and --json; it checks loopback addresses only" })}\n` });
});

test("session guidance names the preflight only where commands can lose the network", () => {
  const meta = (over: Partial<SessionMeta>) => ({ driver: "codex-app-server", env: { WOLLIPOG_CLI: "/private/cli" },
    context: { kind: "native" }, config: {}, ...over }) as SessionMeta;
  const note = browserPreflightGuidance(meta({}), "linux")!;
  assert.match(note, /"\$WOLLIPOG_CLI" browser preflight --port <port>/u);
  assert.match(note, /allocated port is not permission/u);
  assert.doesNotMatch(note, /private/u);
  assert.ok(note.length < 500, "always-on guidance stays short");
  assert.match(browserPreflightGuidance(meta({}), "win32")!, /ConvertFrom-Json/u);
  assert.equal(browserPreflightGuidance(meta({ driver: "claude-code" }), "linux"), undefined);
  assert.ok(browserPreflightGuidance(meta({ driver: "claude-code",
    env: { WOLLIPOG_CLI: "/private/cli", [SESSION_NETWORK_ENV]: "deny" } }), "linux"));
  for (const unsupported of [{ env: {} }, { config: { permissionMode: "orchestrator" } }, { context: { kind: "wsl", distro: "Ubuntu" } },
    { executionTarget: { adapter: "container" } }] as unknown as Array<Partial<SessionMeta>>) {
    assert.equal(browserPreflightGuidance(meta(unsupported), "linux"), undefined, JSON.stringify(unsupported));
  }
});
