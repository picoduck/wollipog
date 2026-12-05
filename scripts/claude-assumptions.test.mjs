import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "@wollipog/test-support/bounded-child-process";
import { test } from "node:test";
import { collectResult, EXCLUSIONS, floorResults, markdown, parseVersion, PROBES, reportExit, reportFresh, resolveBinary, reviewerPinResult, withVersionSilence } from "./claude-assumptions.mjs";
import { CouldNotRun, DUMMY_API_KEY, finalResult, foreignTraceAttempts, isolatedClaudeEnv, isolatedHome, startMessagesStub, straceAvailable } from "../apps/runner/scripts/claude-probe-support.ts";
import { PROBE_IDS, REVIEWER_PIN, silenceVerdict } from "../apps/runner/scripts/claude-assumption-probes.ts";

const probe = { id: "fixture", documentation: "old-measurement.md" };
const line = (status, extra = {}) => JSON.stringify({ event: "claude_assumption", assumption: "fixture contract", status, observed: "fixture observation", documentation: "old-measurement.md", ...extra });
const execution = (status = "unchanged", extra = {}) => ({ code: status === "changed" ? 1 : status === "could not run" ? 2 : 0, unavailable: false, stdout: line(status, extra) });

test("changed and could-not-run stay distinct; nothing short of a complete, clean probe is a pass", () => {
  assert.equal(collectResult(probe, execution()).status, "unchanged");
  const changed = collectResult(probe, execution("changed"));
  assert.equal(changed.status, "changed"); assert.equal(reportExit([changed]), 1);
  for (const run of [
    { code: 0, stdout: "", unavailable: false }, // no measurement at all
    { code: 2, stdout: line("could not run"), unavailable: false },
    { ...execution(), unavailable: true }, // timed out or failed to spawn after printing a pass
    { ...execution(), code: null }, { ...execution(), code: 137 }, { ...execution(), code: 2 }, { ...execution(), code: 1 },
    { code: 0, stdout: line("optional drift", { optional: true }), unavailable: false }, // not a Claude status
    { code: 0, stdout: line("unchanged", { observed: 42 }), unavailable: false },
    { code: 0, stdout: [line("unchanged"), line("could not run")].join("\n"), unavailable: false },
    { code: 0, stdout: JSON.stringify({ event: "codex_assumption", assumption: "x", status: "unchanged", observed: "y", documentation: "z" }), unavailable: false },
  ]) {
    const result = collectResult(probe, run);
    assert.equal(result.status, "could not run", JSON.stringify(run)); assert.equal(reportExit([result]), 2);
  }
  assert.equal(collectResult({ ...probe, minimum: 2 }, execution()).status, "could not run", "too few measurements is incomplete");
  assert.equal(collectResult({ ...probe, minimum: 2 }, execution("changed")).status, "changed", "a change is reported even when incomplete");
  assert.equal(reportExit([collectResult(probe, execution()), changed, collectResult(probe, { code: 2, stdout: "", unavailable: false })]), 1);
});

test("a changed measurement survives the same probe's other failures (changed wins)", () => {
  const stdout = [line("changed"), line("could not run")].join("\n");
  for (const run of [{ stdout, code: 1, unavailable: false }, { stdout, code: 2, unavailable: false }, { stdout, code: null, unavailable: true }]) {
    const result = collectResult({ ...probe, minimum: 2 }, run);
    assert.equal(result.status, "changed", JSON.stringify(run));
    assert.deepEqual(result.assumptions.map(a => a.status), ["changed", "could not run"], "both facts are kept");
    assert.equal(reportExit([result, collectResult(probe, execution())]), 1);
  }
  assert.equal(collectResult(probe, { stdout: line("changed", { observed: 7 }), code: 1, unavailable: false }).status, "could not run", "malformed events are not evidence");
  assert.equal(reviewerPinResult("2.1.314", collectResult({ ...probe, minimum: 2 }, { stdout, code: 2, unavailable: false })).status, "differs from the pinned behaviour");
});

test("a CLI turn that failed after the measured step is could not run", () => {
  const ok = { type: "result", subtype: "success", is_error: false };
  const run = (extra, events = [ok]) => ({ code: 0, signal: null, timedOut: false, stdout: "", events, trace: "", ...extra });
  assert.equal(finalResult(run({})), ok);
  for (const failed of [run({ code: 1 }), run({ signal: "SIGKILL", code: null }), run({ timedOut: true }), run({ spawnError: "ENOENT" }),
    run({}, [{ ...ok, is_error: true }]), run({}, [{ ...ok, subtype: "error_during_execution" }]), run({}, [{ ...ok, subtype: "error_max_turns" }]),
    run({}, [ok, { type: "result", subtype: "error_during_execution", is_error: true }]), run({}, [])]) {
    assert.throws(() => finalResult(failed), CouldNotRun, JSON.stringify(failed));
  }
});

test("the suite's own --version runs are part of the silence measurement", () => {
  const isolation = collectResult(PROBES[0], { code: 0, unavailable: false, stdout: Array(PROBES[0].minimum).fill(line("unchanged")).join("\n") });
  assert.equal(isolation.status, "unchanged");
  assert.equal(withVersionSilence(isolation, { status: "unchanged", observed: "2 traced runs" }).status, "unchanged");
  const loud = withVersionSilence(isolation, { status: "changed", observed: "traced destinations: AF_INET 1.2.3.4:443" });
  assert.equal(loud.status, "changed"); assert.equal(loud.assumptions.at(-1).status, "changed");
  assert.equal(withVersionSilence(isolation, { status: "could not run", observed: "blind" }).status, "could not run");
  assert.equal(withVersionSilence({ ...isolation, status: "could not run" }, { status: "changed", observed: "x" }).status, "changed");
});

/** Start the suite against a fake CLI that blocks (recording its PID) at `blockOn`, cancel the suite
 * once the CLI is blocked, and return what was left behind. */
async function cancelledSuite(blockOn, seedReport) {
  const dir = mkdtempSync(join(tmpdir(), "claude-cancel-test-"));
  const pidFile = join(dir, "cli.pid");
  const binary = join(dir, "claude");
  writeFileSync(binary, `#!${process.execPath}
const block = ${JSON.stringify(blockOn)} === "version" ? process.argv.includes("--version") : !process.argv.includes("--version");
if (!block) { console.log("2.1.314 (Claude Code)"); process.exit(0); }
require("node:fs").writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
setInterval(() => {}, 1000);
`, { mode: 0o755 });
  if (seedReport) writeFileSync(join(dir, "latest.json"), JSON.stringify(seedReport));
  const suite = spawn(process.execPath, ["--import", "tsx", "scripts/claude-assumptions.mjs", "--report-dir", dir], {
    env: { PATH: process.env.PATH, HOME: dir, TMPDIR: tmpdir(), CLAUDE_BIN: binary }, stdio: "ignore" });
  const exited = new Promise(resolve => suite.on("close", (code, signal) => resolve({ code, signal })));
  const deadline = Date.now() + 90_000;
  while (!existsSync(pidFile) && Date.now() < deadline) await new Promise(r => setTimeout(r, 100));
  const cliPid = Number(readFileSync(pidFile, "utf8"));
  suite.kill("SIGTERM");
  const outcome = await Promise.race([exited, new Promise(r => setTimeout(() => r({ hung: true }), 60_000))]);
  if (outcome.hung) suite.kill("SIGKILL");
  await new Promise(r => setTimeout(r, 500));
  let cliAlive = true; try { process.kill(cliPid, 0); } catch { cliAlive = false; }
  if (cliAlive) try { process.kill(cliPid, "SIGKILL"); } catch {}
  const fresh = spawnSync(process.execPath, ["--import", "tsx", "scripts/claude-assumptions.mjs", "--check-fresh", "--report-dir", dir], { encoding: "utf8", timeout: 30000 });
  let report = null; try { report = JSON.parse(readFileSync(join(dir, "latest.json"), "utf8")); } catch {}
  rmSync(dir, { recursive: true, force: true });
  return { outcome, cliAlive, fresh: fresh.status, report };
}

test("cancelling the suite mid-probe stops the probe's CLI and leaves an incomplete report", { skip: process.platform === "win32" }, async () => {
  const { outcome, cliAlive, fresh, report } = await cancelledSuite("turn");
  assert.ok(!outcome.hung, "the suite exited after SIGTERM");
  assert.equal(outcome.code, 2);
  assert.equal(cliAlive, false, "the blocked CLI was killed with its probe");
  assert.equal(report.complete, false); assert.equal(report.exitCode, 2);
  assert.equal(fresh, 2);
});

test("cancelling during the first --version run cannot leave an earlier green report looking fresh", { skip: process.platform === "win32" }, async () => {
  const green = { version: "2.1.314", complete: true, completedAt: new Date().toISOString(), exitCode: 0,
    results: PROBES.map(p => collectResult(p, { code: 0, unavailable: false, stdout: Array(p.minimum).fill(line("unchanged")).join("\n") })) };
  const { outcome, cliAlive, fresh, report } = await cancelledSuite("version", green);
  assert.ok(!outcome.hung, "the suite exited after SIGTERM");
  assert.equal(outcome.code, 2);
  assert.equal(cliAlive, false, "the blocked --version run was killed");
  assert.equal(report.complete, false);
  assert.notEqual(fresh, 0);
});

test("a CLI that phones home only during --version never yields a passing isolation result", { skip: process.platform === "win32" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "claude-version-net-test-"));
  try {
    const binary = join(dir, "claude");
    writeFileSync(binary, `#!${process.execPath}
if (process.argv.includes("--version")) {
  require("node:net").connect(9, "127.0.0.1").on("error", () => { console.log("2.1.314 (Claude Code)"); process.exit(0); }).on("connect", () => process.exit(0));
} else process.exit(1);
`, { mode: 0o755 });
    const result = spawnSync(process.execPath, ["--import", "tsx", "scripts/claude-assumptions.mjs", "--report-dir", dir], {
      encoding: "utf8", timeout: 240000, env: { PATH: process.env.PATH, HOME: dir, TMPDIR: tmpdir(), CLAUDE_BIN: binary },
    });
    assert.notEqual(result.status, 0, result.stdout + result.stderr);
    const report = JSON.parse(readFileSync(join(dir, "latest.json")));
    assert.equal(report.version, "2.1.314");
    const isolation = report.results.find(r => r.probe === "isolation");
    const versionSilence = isolation.assumptions.find(a => a.assumption.includes("--version invocations"));
    assert.ok(versionSilence, JSON.stringify(isolation));
    assert.notEqual(versionSilence.status, "unchanged");
    if (straceAvailable()) {
      assert.equal(versionSilence.status, "changed"); assert.match(versionSilence.observed, /127\.0\.0\.1:9\b/);
      assert.equal(report.exitCode, 1);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("network silence is a pass only with a working detector that traced every run", () => {
  const clean = { detector: { ok: true, observed: "canary seen" }, runs: 3, untraced: 0, foreign: [], proxied: [], routes: new Set(["POST /v1/messages"]) };
  assert.equal(silenceVerdict(clean).status, "unchanged");
  assert.equal(silenceVerdict({ ...clean, detector: { ok: false, observed: "strace missing" } }).status, "could not run");
  assert.equal(silenceVerdict({ ...clean, untraced: 1 }).status, "could not run");
  assert.equal(silenceVerdict({ ...clean, runs: 0, routes: new Set() }).status, "could not run");
  assert.equal(silenceVerdict({ ...clean, foreign: ["AF_INET 160.79.104.10:443"] }).status, "changed");
  assert.equal(silenceVerdict({ ...clean, detector: { ok: false, observed: "blind" }, proxied: ["CONNECT api.anthropic.com:443"] }).status, "changed", "evidence of traffic beats a blind detector");
  assert.equal(silenceVerdict({ ...clean, routes: new Set(["POST /v1/messages", "POST /v1/messages/count_tokens"]) }).status, "changed");
});

test("the trace parser reports every network destination except the stub, including local DNS", () => {
  const log = [
    `101 connect(12, {sa_family=AF_INET, sin_port=htons(40001), sin_addr=inet_addr("127.0.0.1")}, 16) = -1 EINPROGRESS (Operation now in progress)`,
    `101 connect(13, {sa_family=AF_INET, sin_port=htons(443), sin_addr=inet_addr("160.79.104.10")}, 16) = -1 EINPROGRESS (Operation now in progress)`,
    `102 connect(4, {sa_family=AF_UNIX, sun_path="/var/run/nscd/socket"}, 110) = -1 ENOENT (No such file or directory)`,
    `103 connect(5, {sa_family=AF_INET6, sin6_port=htons(443), sin6_flowinfo=htonl(0), inet_pton(AF_INET6, "2607:6bc0::10", &sin6_addr), sin6_scope_id=0}, 28) = -1 ENETUNREACH`,
    `104 sendto(6, "\\x12\\x34", 2, 0, {sa_family=AF_INET, sin_port=htons(53), sin_addr=inet_addr("127.0.0.53")}, 16) = 2`,
    `105 connect(7, {sa_family=AF_INET, sin_port=htons(9), sin_addr=inet_addr("127.0.0.1")}, 16) = -1 ECONNREFUSED (Connection refused)`,
    `106 connect(8, {sa_family=AF_UNSPEC, sa_data="..."}, 16) = 0`,
    `101 sendto(12, "POST /v1/messages?beta=true HTTP"..., 85483, MSG_DONTWAIT|MSG_NOSIGNAL, NULL, 0) = 85483`,
  ].join("\n");
  const found = foreignTraceAttempts(log, [40001]).map(a => `${a.address}:${a.port}`);
  assert.deepEqual(found, ["160.79.104.10:443", "2607:6bc0::10:443", "127.0.0.53:53", "127.0.0.1:9"]);
  assert.deepEqual(foreignTraceAttempts(log, [40001, 9, 53, 443]).map(a => a.address), ["160.79.104.10", "2607:6bc0::10", "127.0.0.53"], "allowed ports are loopback-only");
});

test("CLI environments carry no real credential, endpoint or provider home", () => {
  const dir = mkdtempSync(join(tmpdir(), "claude-env-test-"));
  const saved = { ...process.env };
  Object.assign(process.env, { ANTHROPIC_API_KEY: "must-not-leak", CLAUDE_CODE_OAUTH_TOKEN: "must-not-leak", CLAUDE_CONFIG_DIR: "/real/claude", ANTHROPIC_AUTH_TOKEN: "must-not-leak", NODE_OPTIONS: "--require evil", WOLLIPOG_SESSION_TOKEN_FILE: "/x" });
  try {
    const paths = isolatedHome(dir);
    const env = isolatedClaudeEnv(paths, "http://127.0.0.1:1", "http://127.0.0.1:2");
    assert.equal(env.ANTHROPIC_API_KEY, DUMMY_API_KEY);
    assert.equal(env.ANTHROPIC_BASE_URL, "http://127.0.0.1:1");
    for (const key of ["CLAUDE_CODE_OAUTH_TOKEN", "ANTHROPIC_AUTH_TOKEN", "NODE_OPTIONS", "WOLLIPOG_SESSION_TOKEN_FILE"]) assert.equal(env[key], undefined, key);
    assert.equal(env.CLAUDE_CONFIG_DIR, paths.configDir); assert.ok(env.CLAUDE_CONFIG_DIR.startsWith(dir));
    assert.notEqual(env.CLAUDE_CONFIG_DIR, join(env.HOME, ".claude"), "a write that ignores CLAUDE_CONFIG_DIR must be visible");
    assert.equal(env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, "1");
    for (const value of Object.values(env)) assert.ok(!String(value).includes("must-not-leak"));
  } finally {
    for (const key of Object.keys(process.env)) if (!(key in saved)) delete process.env[key];
    Object.assign(process.env, saved); rmSync(dir, { recursive: true, force: true });
  }
});

test("the scripted stub streams replies, records unscripted routes and fails loudly on responder errors", async () => {
  const stub = await startMessagesStub(request => {
    if (request.body?.explode) throw new Error("bad script");
    return { content: [{ type: "tool_use", id: "toolu_1", name: "Bash", input: { command: "true" } }] };
  });
  try {
    const streamed = await fetch(`${stub.url}/v1/messages?beta=true`, { method: "POST", body: JSON.stringify({ stream: true, model: "m", messages: [] }) });
    const body = await streamed.text();
    assert.match(body, /event: message_start/); assert.match(body, /"stop_reason":"tool_use"/); assert.match(body, /input_json_delta/);
    assert.equal((await fetch(`${stub.url}/v1/models`)).status, 404);
    assert.equal((await fetch(`${stub.url}/v1/messages`, { method: "POST", body: JSON.stringify({ explode: true }) })).status, 500);
    assert.deepEqual(stub.requests.map(r => `${r.method} ${r.path}`), ["POST /v1/messages?beta=true", "GET /v1/models", "POST /v1/messages"]);
    assert.deepEqual(stub.faults, ["bad script"]);
  } finally { await stub.close(); }
});

test("reviewer pin comparison never moves the pin and never passes an unmeasured release", () => {
  assert.equal(reviewerPinResult(REVIEWER_PIN, { status: "unchanged" }).status, "at the pin");
  const newer = reviewerPinResult("2.1.314", { status: "unchanged" });
  assert.match(newer.status, /^matches the pinned behaviour/); assert.match(newer.action, /deliberately; no automatic code change/);
  assert.equal(reviewerPinResult("2.1.314", { status: "changed" }).status, "differs from the pinned behaviour");
  assert.match(reviewerPinResult("2.1.277", { status: "unchanged" }).status, /^below the pin/);
  assert.match(reviewerPinResult("2.1.296-rc.1", { status: "unchanged" }).status, /^below the pin/, "a prerelease of the pin is not the pin");
  assert.equal(reviewerPinResult("2.1.277", { status: "could not run" }).status, "could not run");
  for (const [version, result] of [["2.1.314", { status: "could not run" }], [null, { status: "unchanged" }], ["2.1.314", undefined]]) {
    assert.equal(reviewerPinResult(version, result).status, "could not run");
  }
});

test("floors come from the runner's own constants and prerelease ordering", () => {
  assert.deepEqual(floorResults("2.1.241").map(f => f.met), [true, true, false]);
  assert.deepEqual(floorResults("2.1.277-rc.1").map(f => f.met), [true, true, false]);
  assert.deepEqual(floorResults(null).map(f => f.met), [null, null, null]);
  assert.equal(parseVersion("2.1.314 (Claude Code)\n"), "2.1.314");
  assert.equal(parseVersion("codex-cli 0.163.0"), null);
});

test("missing, incomplete, future and stale reports cannot look fresh", () => {
  const now = Date.now();
  assert.equal(reportFresh(undefined, now), false);
  for (const hours of [-1, 49]) assert.equal(reportFresh({ complete: true, completedAt: new Date(now - hours * 3600000).toISOString() }, now), false);
  assert.equal(reportFresh({ complete: false, completedAt: new Date(now).toISOString() }, now), false);
  assert.equal(reportFresh({ complete: true, completedAt: new Date(now - 47 * 3600000).toISOString() }, now), true);
  const dir = mkdtempSync(join(tmpdir(), "claude-fresh-test-"));
  try {
    const results = PROBES.map(p => collectResult(p, { code: 0, unavailable: false, stdout: Array(p.minimum).fill(line("unchanged")).join("\n") }));
    const report = { version: "2.1.314", complete: true, completedAt: new Date().toISOString(), exitCode: 0, results };
    writeFileSync(join(dir, "latest.json"), JSON.stringify(report));
    const check = () => spawnSync(process.execPath, ["--import", "tsx", "scripts/claude-assumptions.mjs", "--check-fresh", "--report-dir", dir], { encoding: "utf8", timeout: 30000 });
    assert.equal(check().status, 0);
    writeFileSync(join(dir, "latest.json"), JSON.stringify({ ...report, exitCode: 0, results: [...results.slice(0, -1), { ...results.at(-1), status: "could not run" }] }));
    assert.equal(check().status, 2, "a recorded exit that disagrees with its results is not fresh");
    writeFileSync(join(dir, "latest.json"), JSON.stringify({ ...report, completedAt: new Date(Date.now() - 49 * 3600000).toISOString() }));
    assert.equal(check().status, 2);
    assert.match(markdown(report), /Reviewer pin 2\.1\.296/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("every probe id has a suite entry, and the credentialed probes are excluded with reasons", () => {
  assert.deepEqual(PROBES.map(p => p.id), [...PROBE_IDS]);
  const scripts = JSON.parse(readFileSync(new URL("../package.json", import.meta.url))).scripts;
  for (const name of Object.keys(scripts).filter(name => name.startsWith("probe:claude-") && name !== "probe:claude-assumptions")) {
    assert.ok(EXCLUSIONS.some(e => e.command.startsWith(name)), name);
  }
  assert.equal(scripts["probe:claude-assumptions"], "node --import tsx scripts/claude-assumptions.mjs");
});

test("a missing binary writes a complete failing report rather than passing", () => {
  const dir = mkdtempSync(join(tmpdir(), "claude-missing-test-"));
  try {
    assert.equal(resolveBinary(join(dir, "missing-claude")), null);
    const result = spawnSync(process.execPath, ["--import", "tsx", "scripts/claude-assumptions.mjs", "--report-dir", dir], {
      encoding: "utf8", timeout: 60000, env: { ...process.env, CLAUDE_BIN: join(dir, "missing-claude") },
    });
    assert.equal(result.status, 2, result.stderr);
    const report = JSON.parse(readFileSync(join(dir, "latest.json")));
    assert.equal(report.version, null); assert.equal(report.complete, true); assert.equal(report.exitCode, 2);
    assert.ok(report.results.every(r => r.status === "could not run"));
    assert.equal(report.reviewerPin.status, "could not run");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a CLI that fakes a successful result without doing the work is never measured as unchanged", { skip: process.platform === "win32" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "claude-fake-test-"));
  try {
    const binary = join(dir, "claude");
    // Reports a version and a clean result event for every turn, but never calls the model,
    // runs a hook or a tool: every behavioural measurement must fail as "could not run".
    writeFileSync(binary, `#!${process.execPath}
if (process.argv.includes("--version")) { console.log("2.1.314 (Claude Code)"); process.exit(0); }
console.log(JSON.stringify({ type: "system", subtype: "init", permissionMode: "bypassPermissions", session_id: "s" }));
console.log(JSON.stringify({ type: "result", subtype: "success", is_error: false, result: "done", session_id: "s" }));
`, { mode: 0o755 });
    for (const id of ["settings", "transcript"]) {
      const result = spawnSync(process.execPath, ["--import", "tsx", "apps/runner/scripts/claude-assumption-probes.ts", "--probe", id], {
        encoding: "utf8", timeout: 120000, env: { PATH: process.env.PATH, HOME: dir, CLAUDE_BIN: binary, CLAUDE_PROBE_VERSION: "2.1.314" },
      });
      const events = result.stdout.split("\n").filter(Boolean).map(l => JSON.parse(l));
      assert.ok(events.length >= 2, `${id}: ${result.stdout}${result.stderr}`);
      assert.notEqual(result.status, 0, `${id} passed a fake CLI`);
      const behavioural = events.filter(e => !e.assumption.includes("contact only the loopback"));
      assert.ok(behavioural.every(e => e.status !== "unchanged"), `${id}: ${JSON.stringify(behavioural)}`);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("#5069 dispositions the known timestamp shape across later releases and verifies the remaining stream", async () => {
  const { reviewerStreamDisposition } = await import("../apps/runner/scripts/claude-assumption-probes.ts");
  const sid = "cf08b4b2-74a9-40e6-807d-7520e14f81a7";
  const notice = { type: "system", subtype: "ui_invalidate", event: "ui.render", uuid: sid, session_id: sid };
  const timestamped = { ...notice, written_at: "2026-12-01T12:00:00.000Z" };
  const init = { type: "system", subtype: "init", session_id: sid, model: "claude-sonnet-4-6", claude_code_version: "2.1.333",
    tools: ["mcp__media__review_video_evidence_frame", "mcp__media__submit_video_evidence_verdict"],
    mcp_servers: [{ name: "media", status: "connected" }], permissionMode: "dontAsk", apiKeySource: "ANTHROPIC_API_KEY", slash_commands: [], skills: [], plugins: [] };
  const tool = { type: "assistant", message: { content: [{ type: "tool_use", id: "t", name: init.tools[0] }] } };
  const result = { type: "result", session_id: sid, total_cost_usd: 0.5, is_error: false, result: "{}",
    modelUsage: { "claude-sonnet-4-6": { inputTokens: 10, outputTokens: 2, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0.5 } } };
  for (const version of ["2.1.333", "2.1.334", "2.1.335", "2.1.999", "2.2.0", "3.0.0"]) {
    assert.match(reviewerStreamDisposition(version, [timestamped, { ...init, claude_code_version: version }, tool, result]), /production intentionally refuses/);
  }
  assert.equal(reviewerStreamDisposition(REVIEWER_PIN, [notice, { ...init, claude_code_version: REVIEWER_PIN }, tool, result]), null);
  for (const bad of [
    [{ ...timestamped, extra: true }, init, tool, result],
    [{ ...timestamped, event: "ui.prompt" }, init, tool, result],
    [{ ...timestamped, written_at: "not a timestamp" }, init, tool, result],
    [{ ...timestamped, written_at: 42 }, init, tool, result],
    [{ ...timestamped, subtype: "unknown" }, init, tool, result],
    [timestamped, tool, init, result],
    [timestamped, timestamped, init, tool, result],
    [timestamped, { ...init, session_id: "another-session" }, tool, result],
    [timestamped, { ...init, tools: [...init.tools, "Bash"] }, tool, result],
    [timestamped, init, { ...tool, message: { content: [{ type: "tool_use", id: "t", name: "Bash" }] } }, result],
    [timestamped, init, tool, { ...result, modelUsage: {} }],
    [timestamped, init, result], [timestamped],
  ]) {
    for (const version of ["2.1.333", "2.1.334", "2.1.335", "2.1.999"]) {
      const withVersion = bad.map(e => e.subtype === "init" ? { ...e, claude_code_version: version } : e);
      assert.throws(() => reviewerStreamDisposition(version, withVersion));
    }
  }
  assert.throws(() => reviewerStreamDisposition("2.1.335", [timestamped, init, tool, result]), /another CLI version/);
  for (const version of [REVIEWER_PIN, "2.1.332"]) assert.throws(() => reviewerStreamDisposition(version, [timestamped, { ...init, claude_code_version: version }, tool, result]));
});

test("the known reviewer refusal is advisory without hiding new changes or unavailable measurements", async () => {
  const reviewer = PROBES.find(p => p.id === "reviewer-pin");
  const advisory = line("optional drift", { optional: true });
  const stdout = [advisory, ...Array(reviewer.minimum - 1).fill(line("unchanged"))].join("\n");
  const run = { code: 0, unavailable: false, stdout };
  const result = collectResult(reviewer, run);
  assert.equal(result.status, "optional drift");
  assert.equal(reportExit([result]), 0);
  const { judgeSuite } = await import("./harness-assumptions.mjs");
  assert.equal(judgeSuite({ version: "2.1.333" }, { code: 0 }, {
    complete: true, version: "2.1.333", exitCode: 0, results: [result],
  }).status, "matched", "the scheduled harness accepts the explicit advisory report");
  assert.match(reviewerPinResult("2.1.333", result).status, /production refusal retained/);
  assert.match(markdown({ version: "2.1.333", results: [result], reviewerPin: reviewerPinResult("2.1.333", result) }), /optional drift/);
  assert.equal(collectResult(reviewer, { ...run, stdout: stdout + "\n" + line("changed") }).status, "changed");
  for (const broken of [{ ...run, unavailable: true }, { ...run, code: 2 }, { ...run, stdout: advisory },
    { ...run, stdout: stdout + "\n" + line("could not run") }]) assert.equal(collectResult(reviewer, broken).status, "could not run");
  assert.equal(collectResult(probe, run).status, "could not run", "other probe groups cannot silently become advisory");
});
