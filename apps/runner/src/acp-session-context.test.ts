import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import type { AcpMcpServerConfig } from "@wollipog/protocol";
import type { AcpNegotiation } from "./acp-contract.js";
import { materializeAcpMcpServers, resolveAcpSessionContext } from "./acp-session-context.js";

const negotiation = (overrides: Partial<AcpNegotiation["stable"]> = {}): AcpNegotiation => ({
  protocolVersion: 1,
  schemaAuthority: { package: "@agentclientprotocol/sdk", version: "1.2.1" },
  agentInfo: null,
  authMethods: [],
  stable: {
    loadSession: true,
    promptImage: false,
    promptAudio: false,
    promptEmbeddedContext: false,
    mcpHttp: true,
    mcpSse: true,
    sessionList: false,
    sessionDelete: false,
    sessionAdditionalDirectories: true,
    sessionResume: true,
    sessionClose: true,
    logout: false,
    ...overrides,
  },
  experimentalAdvertised: [],
});

test("MCP scopes merge runner < workspace < agent < session without retaining disabled entries", () => {
  const result = resolveAcpSessionContext({
    runner: [{ type: "http", name: "shared", url: "https://runner.example/mcp" }],
    workspace: [{ type: "http", name: "shared", url: "https://workspace.example/mcp" }],
    agent: [{ type: "sse", name: "agent", url: "https://agent.example/sse" }],
    session: { mcpServers: [
      { type: "http", name: "shared", url: "https://session.example/mcp" },
      { type: "sse", name: "agent", url: "https://disabled.example/sse", disabled: true },
    ] },
  });
  assert.deepEqual(result.mcpServers, [{ type: "http", name: "shared", url: "https://session.example/mcp" }]);
});

test("additional directories require both preview flag and an exact workspace grant", () => {
  assert.throws(() => resolveAcpSessionContext({
    session: { additionalDirectories: ["C:\\outside"] },
    additionalDirectoryGrants: ["C:\\outside"],
  }), /preview feature flag/);
  assert.throws(() => resolveAcpSessionContext({
    session: { additionalDirectories: ["C:\\outside"] },
    additionalDirectoryGrants: ["C:\\other"],
    additionalDirectoriesEnabled: true,
  }), /not granted/);
  assert.deepEqual(resolveAcpSessionContext({
    session: { additionalDirectories: ["/srv/shared"] },
    additionalDirectoryGrants: ["/srv/shared/"],
    additionalDirectoriesEnabled: true,
    context: { kind: "wsl", distro: "Ubuntu" },
  }).additionalDirectories, ["/srv/shared"]);
});

test("an unused grant from another execution context cannot break an ordinary ACP session", () => {
  assert.deepEqual(resolveAcpSessionContext({
    additionalDirectoryGrants: ["C:\\native-only"],
    additionalDirectoriesEnabled: true,
    context: { kind: "wsl", distro: "Ubuntu" },
  }), {});
});

test("MCP materialization resolves secret references only from runner env", () => {
  const wire = materializeAcpMcpServers([
    { type: "stdio", name: "local", command: "C:\\tools\\mcp.exe", env: { TOKEN: { fromEnv: "MCP_TOKEN" } } },
    { type: "http", name: "remote", url: "https://mcp.example/rpc", headers: { Authorization: { fromEnv: "MCP_AUTH" } } },
  ], negotiation(), { MCP_TOKEN: "stdio-secret", MCP_AUTH: "header-secret" });
  assert.deepEqual(wire[0], { name: "local", command: "C:\\tools\\mcp.exe", args: [], env: [{ name: "TOKEN", value: "stdio-secret" }] });
  assert.deepEqual(wire[1], { type: "http", name: "remote", url: "https://mcp.example/rpc", headers: [{ name: "Authorization", value: "header-secret" }] });
  assert.throws(() => materializeAcpMcpServers([
    { type: "http", name: "remote", url: "https://mcp.example/rpc", headers: { Authorization: { fromEnv: "MISSING" } } },
  ], negotiation(), {}), /requires runner environment variable 'MISSING'/);
});

test("reporting unsupported MCP servers preserves a remote transport the agent advertises", () => {
  const omitted: Array<{ name: string; transport: string }> = [];
  const wire = materializeAcpMcpServers([
    { type: "sse", name: "activity", url: "https://mcp.example/events", headers: { Authorization: { fromEnv: "SSE_AUTH" } } },
    { type: "http", name: "docs", url: "https://mcp.example/rpc", headers: { Authorization: { fromEnv: "HTTP_AUTH" } } },
  ], negotiation({ mcpHttp: true, mcpSse: false }), { HTTP_AUTH: "Bearer fixture" }, (name, transport) => {
    omitted.push({ name, transport });
  });
  assert.deepEqual(omitted, [{ name: "activity", transport: "SSE" }]);
  assert.deepEqual(wire, [{
    type: "http", name: "docs", url: "https://mcp.example/rpc", headers: [{ name: "Authorization", value: "Bearer fixture" }],
  }]);
});

test("unsupported remote transports fail closed and draft MCP-over-ACP is rejected", () => {
  assert.throws(() => materializeAcpMcpServers([
    { type: "sse", name: "remote", url: "https://mcp.example/sse" },
  ], negotiation({ mcpSse: false })), /does not advertise SSE MCP support/);
  assert.throws(() => resolveAcpSessionContext({
    session: { mcpServers: [{ type: "acp", name: "draft", serverId: "x" } as never] },
  }), /unsupported (transport|fields)/);
  assert.throws(() => resolveAcpSessionContext({
    session: { mcpServers: [{ type: "http", name: "cleartext", url: "http:\/\/example.com" }] },
  }), /must use HTTPS/);
  assert.throws(() => resolveAcpSessionContext({
    session: { mcpServers: [{ type: "http", name: "hidden", url: "https:\/\/example.com", password: "must-not-persist" } as never] },
  }), /unsupported fields/);
});

test("the example config's MCP servers stay documentation and never activate or read a secret", () => {
  // scripts/dev-runner-bootstrap.mjs falls back to runner.config.example.json when no local config
  // exists. An agent that advertises remote MCP (agy 1.5.25+) must not receive its placeholder.
  const example = JSON.parse(readFileSync(new URL("../../../runner.config.example.json", import.meta.url), "utf8")) as {
    mcpServers?: AcpMcpServerConfig[];
    workspaces?: Array<{ mcpServers?: AcpMcpServerConfig[] }>;
    agents?: Array<{ mcpServers?: AcpMcpServerConfig[] }>;
  };
  assert.ok(
    example.mcpServers?.some((server) => server.type !== "stdio" && Object.keys(server.headers ?? {}).length > 0),
    "the example still documents a remote MCP server with a header secret reference",
  );
  const lookups: string[] = [];
  const env = new Proxy({} as NodeJS.ProcessEnv, {
    get: (_target, key) => { lookups.push(String(key)); return undefined; },
  });
  const omitted: string[] = [];
  const scopes = [
    { runner: example.mcpServers },
    ...(example.workspaces ?? []).map((workspace) => ({ runner: example.mcpServers, workspace: workspace.mcpServers })),
    ...(example.agents ?? []).map((agent) => ({ runner: example.mcpServers, agent: agent.mcpServers })),
  ];
  for (const scope of scopes) {
    const resolved = resolveAcpSessionContext(scope);
    assert.equal(resolved.mcpServers, undefined);
    assert.deepEqual(materializeAcpMcpServers(resolved.mcpServers, negotiation(), env, (name) => omitted.push(name)), []);
  }
  // A caller that materializes the configured list directly also skips the disabled entries.
  assert.deepEqual(materializeAcpMcpServers(example.mcpServers, negotiation(), env, (name) => omitted.push(name)), []);
  assert.deepEqual(materializeAcpMcpServers(example.mcpServers, negotiation(), env), []);
  assert.deepEqual(lookups, []);
  assert.deepEqual(omitted, []);
});

test("the enabled-server ceiling applies to a merged inventory unless a narrowing caller lifts it", () => {
  const runner = Array.from({ length: 33 }, (_, index): AcpMcpServerConfig =>
    ({ type: "stdio", name: `server-${index}`, command: `/usr/bin/server-${index}` }));
  assert.throws(() => resolveAcpSessionContext({ runner }), /exceeds 32 enabled servers/);
  assert.equal(resolveAcpSessionContext({ runner, uncappedServerInventory: true }).mcpServers?.length, 33);
});

test("a disabled server is skipped before transport support or secrets are checked", () => {
  assert.deepEqual(materializeAcpMcpServers([
    { type: "sse", name: "off-sse", url: "https://mcp.example/sse", disabled: true },
    { type: "http", name: "off-http", url: "https://mcp.example/rpc", headers: { Authorization: { fromEnv: "MISSING" } }, disabled: true },
    { type: "stdio", name: "off-stdio", command: "/usr/bin/mcp", env: { TOKEN: { fromEnv: "MISSING" } }, disabled: true },
  ], negotiation({ mcpHttp: false, mcpSse: false }), {}), []);
  // An enabled server with a missing secret still fails the launch exactly as before.
  assert.throws(() => materializeAcpMcpServers([
    { type: "http", name: "on-http", url: "https://mcp.example/rpc", headers: { Authorization: { fromEnv: "MISSING" } }, disabled: false },
  ], negotiation(), {}), /ACP MCP server 'on-http' requires runner environment variable 'MISSING'/);
});
