/**
 * `wollipog browser preflight` (#3367): can a browser started like this command reach a local app?
 *
 * A capture that fails with a socket error has two very different causes: nothing is listening, or
 * the command may not open sockets at all. Only a probe inside the same command boundary can tell
 * them apart. The runner and its MCP servers run outside that boundary, so this runs in the CLI,
 * which the agent starts exactly as it would start the browser.
 *
 * It opens loopback TCP connections to the ports it is given, sends nothing, and changes nothing.
 * It reports what it observed plus what the runner and control plane already know. Whatever they do
 * not say stays "unknown": a missing fact is never read as permission.
 */

import { readlinkSync } from "node:fs";
import net from "node:net";
import { ORCHESTRATOR_PRESET_PERMISSION_MODE, usesOrchestratorPresetPermissions } from "@wollipog/protocol";
import type { SessionMeta } from "./session-store.js";

/** The runner's own network namespace, so a command can tell whether it shares the network. */
export const RUNNER_NETWORK_NAMESPACE_ENV = "WOLLIPOG_RUNNER_NETWORK_NAMESPACE";
/** Whether the runner's own boundary around the provider process allows the network. Absent when
 * the session's recorded permission mode does not govern its commands, as in a native Agent TUI. */
export const SESSION_NETWORK_ENV = "WOLLIPOG_SESSION_NETWORK";

export const BROWSER_PREFLIGHT_MAX_PORTS = 8;
const CONNECT_TIMEOUT_MS = 2_000;
const LOOPBACK_ADDRESSES = ["127.0.0.1", "::1"] as const;
const NETWORK_NAMESPACE = /^net:\[\d+\]$/u;

/** What the runner tells a session's commands about their network at launch. */
export interface CommandNetworkFacts {
  namespace?: string;
  sessionNetwork?: "inherit" | "deny";
}

export function currentNetworkNamespace(platform: NodeJS.Platform = process.platform): string | undefined {
  if (platform !== "linux") return undefined;
  try {
    const namespace = readlinkSync("/proc/self/ns/net");
    return NETWORK_NAMESPACE.test(namespace) ? namespace : undefined;
  } catch {
    return undefined;
  }
}

export function commandNetworkEnvironment(facts: CommandNetworkFacts | undefined): Record<string, string> {
  return {
    ...(facts?.namespace ? { [RUNNER_NETWORK_NAMESPACE_ENV]: facts.namespace } : {}),
    ...(facts?.sessionNetwork ? { [SESSION_NETWORK_ENV]: facts.sessionNetwork } : {}),
  };
}

type AddressResult = "connected" | "refused" | "denied" | "unavailable" | "timeout" | "error";
export interface AddressProbe { address: string; result: AddressResult; code?: string }

export type BrowserPreflightOutcome =
  /** Something accepted a connection from this command. */
  | "listening"
  /** This command may open sockets on the runner's network, and nothing is listening. */
  | "no_listener"
  /** The execution boundary refused the connection itself. Says nothing about the app. */
  | "socket_denied"
  /** Refused, in a network separate from the runner's: an app outside it is invisible here. */
  | "network_isolated"
  /** Refused, and nothing says whether this command shares the runner's network. */
  | "no_listener_or_isolated"
  | "inconclusive";

/** Most limiting first: the report leads with the first one any port shows. */
const OUTCOME_ORDER: readonly BrowserPreflightOutcome[] = [
  "socket_denied", "network_isolated", "no_listener_or_isolated", "inconclusive", "no_listener", "listening",
];

/** `runner`: the runner's own network. `isolated`: a different one. */
export type CommandNetwork = "runner" | "isolated" | "unknown";

export interface PreflightSession { driver: string; permissionMode: string | null }

export interface ApprovalRoute { status: "available" | "unavailable" | "unknown"; reason: string }

export interface BrowserPreflightReport {
  outcome: BrowserPreflightOutcome;
  summary: string;
  nextStep: string;
  commandNetwork: CommandNetwork;
  /** Present only when this command's own boundary is what stands in the way. */
  approvalRoute?: ApprovalRoute;
  ports: Array<{ port: number; outcome: BrowserPreflightOutcome; allocated: boolean | null; addresses: AddressProbe[] }>;
  portBlock: { start: number; end: number } | null;
  notes: string[];
}

export interface BrowserPreflightHost {
  platform: NodeJS.Platform;
  /** This command's own network namespace, read inside its boundary. */
  networkNamespace(): string | undefined;
  connect(address: string, port: number): Promise<{ connected: true } | { connected: false; code: string }>;
  /** The control plane's current record of this session, or null when it cannot be read. */
  readSession(): Promise<PreflightSession | null>;
}

export function connectLoopback(address: string, port: number, timeoutMs = CONNECT_TIMEOUT_MS):
Promise<{ connected: true } | { connected: false; code: string }> {
  return new Promise((resolve) => {
    const socket = net.connect({ host: address, port });
    const settle = (result: { connected: true } | { connected: false; code: string }) => {
      clearTimeout(timer);
      socket.destroy();
      resolve(result);
    };
    const timer = setTimeout(() => settle({ connected: false, code: "ETIMEDOUT" }), timeoutMs);
    socket.once("connect", () => settle({ connected: true }));
    socket.on("error", (error: NodeJS.ErrnoException) => settle({ connected: false, code: error.code ?? "UNKNOWN" }));
  });
}

async function probeAddress(address: string, port: number, host: BrowserPreflightHost): Promise<AddressProbe> {
  const attempt = await host.connect(address, port);
  if (attempt.connected) return { address, result: "connected" };
  const code = /^[A-Z][A-Z0-9_]{1,31}$/u.test(attempt.code) ? attempt.code : "UNKNOWN";
  const result: AddressResult =
    code === "ECONNREFUSED" ? "refused"
    : code === "EPERM" || code === "EACCES" ? "denied"
    : code === "ETIMEDOUT" ? "timeout"
    : ["EADDRNOTAVAIL", "EAFNOSUPPORT", "ENETUNREACH", "EHOSTUNREACH", "ENETDOWN"].includes(code) ? "unavailable"
    : "error";
  return { address, result, code };
}

function portOutcome(addresses: AddressProbe[], network: CommandNetwork): BrowserPreflightOutcome {
  if (addresses.some(({ result }) => result === "connected")) return "listening";
  // A host without IPv6 has no ::1 to refuse anything, so that address decides nothing.
  const answered = addresses.filter(({ result }) => result !== "unavailable");
  if (answered.length > 0 && answered.every(({ result }) => result === "denied")) return "socket_denied";
  if (!answered.every(({ result }) => result === "refused")) return "inconclusive";
  if (network === "isolated") return "network_isolated";
  if (answered.length === 0) return "inconclusive";
  return network === "runner" ? "no_listener" : "no_listener_or_isolated";
}

function commandNetwork(env: NodeJS.ProcessEnv, host: BrowserPreflightHost): CommandNetwork {
  // macOS has no network namespaces: a sandbox there refuses the call, it never hides a listener.
  if (host.platform === "darwin") return "runner";
  const runner = env[RUNNER_NETWORK_NAMESPACE_ENV];
  const own = host.networkNamespace();
  if (!runner || !own || !NETWORK_NAMESPACE.test(runner) || !NETWORK_NAMESPACE.test(own)) return "unknown";
  return runner === own ? "runner" : "isolated";
}

function portBlock(env: NodeJS.ProcessEnv): { start: number; end: number } | null {
  const bound = (value: string | undefined) => /^\d{1,5}$/u.test(value ?? "") ? Number(value) : NaN;
  const start = bound(env.WOLLIPOG_PORT_BLOCK_START);
  const end = bound(env.WOLLIPOG_PORT_BLOCK_END);
  return start >= 1024 && end >= start && end <= 65_535 ? { start, end } : null;
}

/** Permission modes whose Codex turns the runner sends with the `on-request` approval policy
 * (`buildCodexTurnParams`), the only policy under which Codex accepts an explicit escalation. */
const CODEX_ON_REQUEST_MODES = new Set(["auto-review", "on-request", "workspace-write", "read-only"]);

/**
 * Whether this session has a per-command approval that can lift its command boundary. `available`
 * says a request can be made, never that it will be granted.
 */
export function approvalRoute(env: NodeJS.ProcessEnv, session: PreflightSession | null): ApprovalRoute {
  const sessionNetwork = env[SESSION_NETWORK_ENV];
  if (sessionNetwork === "deny") {
    return { status: "unavailable", reason: "this Machine's execution isolation denies network access to the whole session, so an approved command stays inside it too" };
  }
  if (sessionNetwork !== "inherit") {
    return { status: "unknown", reason: "Wollipog did not record which network boundary encloses this session's commands" };
  }
  if (!session) {
    return { status: "unknown", reason: "Wollipog could not read this session's current permission mode" };
  }
  if (session.driver !== "codex-app-server") {
    return { status: "unknown", reason: "Wollipog knows of no command approval that changes network access in this harness" };
  }
  const mode = session.permissionMode || "auto-review";
  if (mode === ORCHESTRATOR_PRESET_PERMISSION_MODE) {
    return { status: "unavailable", reason: "the Orchestrator preset does not offer command approvals" };
  }
  // The runner narrows full access to on-request while the session owns a managed worktree, and
  // only a runner-owned worktree receives a port block.
  if (CODEX_ON_REQUEST_MODES.has(mode) || mode === "danger-full-access" && portBlock(env)) {
    return { status: "available", reason: "this session's permission mode lets a single command ask to run outside Codex's sandbox" };
  }
  if (mode === "danger-full-access") {
    return { status: "unknown", reason: "full access asks for approvals only while the session owns a managed worktree, which this command's environment does not show" };
  }
  if (mode === "untrusted" || mode === "on-failure") {
    return { status: "unknown", reason: "in this permission mode Codex decides when to ask, and Wollipog cannot confirm that a command may request it" };
  }
  return { status: "unknown", reason: "Wollipog does not recognize this session's permission mode" };
}

function boundaryNextStep(route: ApprovalRoute, blocker: string): string {
  if (route.status === "available") {
    return "Ask for approval of one exact command: set sandbox_permissions to \"require_escalated\" on that command and give a justification. " +
      "Put this preflight and the capture in the same command, because an approval covers only what it names. " +
      "The request can be declined; if it is, report that as the blocker.";
  }
  const lead = route.status === "unavailable"
    ? `No command approval can lift this: ${route.reason}.`
    : `Whether a command approval can lift this is unknown: ${route.reason}. Do not assume permission.`;
  return `${lead} Report the blocker: ${blocker}.`;
}

function explain(outcome: BrowserPreflightOutcome, where: string, route: ApprovalRoute | undefined):
Pick<BrowserPreflightReport, "summary" | "nextStep"> {
  switch (outcome) {
    case "listening":
      return {
        summary: `Something accepts connections on ${where}, and this command could reach it. That does not show it is your app or that a page loads.`,
        nextStep: "Run the browser the same way you ran this check, and confirm the page's own content before capturing. A later command is not covered by this result.",
      };
    case "no_listener":
      return {
        summary: `This command may open local connections, but nothing is listening on ${where}.`,
        nextStep: "Start the app or wait until it is ready, check its host and port, then run this check again. No permission change is needed.",
      };
    case "socket_denied":
      return {
        summary: `The execution boundary around this command refused the connection to ${where}. This says nothing about whether the app is running.`,
        nextStep: boundaryNextStep(route!, "commands run this way may not open local connections"),
      };
    case "network_isolated":
      return {
        summary: `Nothing answered on ${where}, but this command runs in a separate network. An app started outside that network is not visible here, even while it is running.`,
        nextStep: `If the app runs outside this network, this is not an app failure. ${boundaryNextStep(route!, "commands run this way cannot reach an app outside their own network")} ` +
          "An app started by this same command, or by another one in the same network, can still be checked here.",
      };
    case "no_listener_or_isolated":
      return {
        summary: `Nothing answered on ${where}. Wollipog cannot tell whether this command shares the runner's network, so the app may be stopped or only hidden from here.`,
        nextStep: "Check whether the app is running where you started it. If it is, report the blocker as an unconfirmed network boundary, not an app failure.",
      };
    case "inconclusive":
      return {
        summary: `The check of ${where} gave no clear answer.`,
        nextStep: "Read the result for each address, then run this check again. Do not treat this as an app failure or as permission.",
      };
  }
}

export async function browserPreflight(ports: readonly number[], env: NodeJS.ProcessEnv, host: BrowserPreflightHost):
Promise<BrowserPreflightReport> {
  const network = commandNetwork(env, host);
  const block = portBlock(env);
  const checked = await Promise.all(ports.map(async (port) => {
    const addresses = await Promise.all(LOOPBACK_ADDRESSES.map((address) => probeAddress(address, port, host)));
    return {
      port, outcome: portOutcome(addresses, network),
      allocated: block ? port >= block.start && port <= block.end : null, addresses,
    };
  }));
  const outcome = OUTCOME_ORDER.find((candidate) => checked.some((port) => port.outcome === candidate))!;
  const bounded = outcome === "socket_denied" || outcome === "network_isolated";
  // Read the session only when its answer matters, and never let a failed read look like one.
  const route = bounded ? approvalRoute(env, await host.readSession().catch(() => null)) : undefined;
  const where = checked.filter((port) => port.outcome === outcome).flatMap(({ port, addresses }) => {
    const connected = addresses.filter(({ result }) => result === "connected");
    return outcome === "listening"
      ? connected.map(({ address }) => address.includes(":") ? `[${address}]:${port}` : `${address}:${port}`)
      : [`local port ${port}`];
  }).join(", ");
  return {
    outcome, ...explain(outcome, where, route), commandNetwork: network,
    ...(route ? { approvalRoute: route } : {}),
    ports: checked, portBlock: block,
    notes: [
      block
        ? `Ports ${block.start}-${block.end} are reserved for this worktree. A reservation is not permission to connect and does not mean an app is listening.`
        : "No port block is recorded for this worktree. Knowing a port is not permission to connect to it.",
      "This covers only commands run the way this one ran. A browser provided by an MCP server can run under different limits.",
    ],
  };
}

export function browserPreflightHelp(): string {
  return [
    `Usage: wollipog browser preflight --port <port> [--port <port>]... [--json]`,
    "Before a browser capture of a local app, tell a missing listener from a command that may not open",
    "sockets. Run it exactly the way you will run the browser: the same sandbox, and the same approval.",
    `It opens a loopback TCP connection to each port (up to ${BROWSER_PREFLIGHT_MAX_PORTS}) and sends nothing. It accepts no other`,
    "host and changes no permission, setting or network.",
    "Outcomes:",
    "  listening                Something accepts connections here. Confirm that it is your app.",
    "  no_listener              Connections are allowed, but nothing is listening. Start the app.",
    "  socket_denied            This command's boundary refused the connection. The app's state is unknown.",
    "  network_isolated         This command has its own network, so an app outside it is not visible.",
    "  no_listener_or_isolated  Nothing answered, and which network this command uses is unknown.",
    "  inconclusive             The addresses disagree, or a connection timed out.",
    "approvalRoute says whether this session can ask to run one command outside its sandbox: available,",
    "unavailable, or unknown. available means you may ask, not that it is granted.",
    "Exit status: 0 listening; 3 any other outcome; 2 usage.",
  ].join("\n");
}

export function parseBrowserPreflightArgs(args: readonly string[]): { ports: number[] } | { error: string } {
  if (args[0] !== "browser" || args[1] !== "preflight") return { error: browserPreflightHelp() };
  const ports: number[] = [];
  for (let i = 2; i < args.length; i++) {
    const arg = args[i]!;
    if (arg === "--json") continue;
    const value = arg === "--port" ? args[++i] : arg.startsWith("--port=") ? arg.slice("--port=".length) : undefined;
    if (value === undefined && arg !== "--port") {
      return { error: "browser preflight takes only --port <port> and --json; it checks loopback addresses only" };
    }
    if (!/^\d{1,5}$/u.test(value ?? "") || Number(value) < 1 || Number(value) > 65_535) {
      return { error: "--port takes a port number from 1 through 65535" };
    }
    if (!ports.includes(Number(value))) ports.push(Number(value));
  }
  if (ports.length === 0) return { error: "browser preflight needs the app's port: pass --port <port>" };
  if (ports.length > BROWSER_PREFLIGHT_MAX_PORTS) {
    return { error: `browser preflight checks at most ${BROWSER_PREFLIGHT_MAX_PORTS} ports` };
  }
  return { ports };
}

export function formatBrowserPreflight(report: BrowserPreflightReport): string {
  return [
    `Outcome: ${report.outcome}`,
    report.summary,
    `Next step: ${report.nextStep}`,
    ...report.ports.map(({ port, outcome, addresses }) =>
      `Port ${port}: ${outcome} (${addresses.map(({ address, result, code }) => `${address} ${result}${code ? ` ${code}` : ""}`).join(", ")})`),
    ...report.notes,
  ].join("\n");
}

/**
 * Per-turn pointer to the preflight, only for native sessions whose commands Wollipog knows can be
 * refused the network: Codex workers, and any session behind a runner boundary that denies it.
 */
export function browserPreflightGuidance(
  meta: Pick<SessionMeta, "driver" | "env" | "context" | "executionTarget"> & Partial<Pick<SessionMeta, "config">>,
  platform: NodeJS.Platform = process.platform,
): string | undefined {
  if (meta.context.kind !== "native" || meta.executionTarget && meta.executionTarget.adapter !== "host" || !meta.env.WOLLIPOG_CLI) return undefined;
  const codexWorker = meta.driver === "codex-app-server" && !usesOrchestratorPresetPermissions(meta.config);
  if (!codexWorker && meta.env[SESSION_NETWORK_ENV] !== "deny") return undefined;
  const cli = platform === "win32"
    ? "$launcherArgs = @($env:WOLLIPOG_CLI_ARGS | ConvertFrom-Json); & $env:WOLLIPOG_CLI @launcherArgs"
    : "\"$WOLLIPOG_CLI\"";
  return "[Wollipog Browser Guidance] Shell commands here may be refused local connections. " +
    `Before a browser capture of a local app, run ${cli} browser preflight --port <port> the same way you will run the browser. ` +
    "It tells a missing listener from a refused connection and names the supported next step. " +
    "An allocated port is not permission to connect. [/Wollipog Browser Guidance]";
}
