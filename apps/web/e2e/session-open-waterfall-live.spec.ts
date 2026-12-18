import { expect, test, type Browser, type BrowserContext, type Page, type Request } from "@playwright/test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism, loadavg, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { startControlPlaneProcess, type StartedControlPlaneProcess } from "@wollipog/test-support/control-plane-process";
import { defaultLocalDeviceTokenPath, loadOrCreateLocalDeviceToken } from "../../control-plane/src/local-device-credential.js";
import { viewPath } from "../src/navigation.js";
import {
  WATERFALL_FINISHED_ID, WATERFALL_FINISHED_TITLE, WATERFALL_RUNNING_ID, WATERFALL_RUNNING_TITLE, WATERFALL_WARMUP_TITLE,
  WATERFALL_WELCOME_ID, WATERFALL_WELCOME_TITLE, connectWaterfallRunner, seedSessionOpenWaterfall, waterfallTailText,
} from "./fixtures/session-open-waterfall-seed.js";

// #5222: opening a session from the Inbox against a real, isolated control plane and production
// bundle, with a fixed round-trip latency added to every HTTP request and WebSocket frame.
// Reproduce: pnpm exec playwright test apps/web/e2e/session-open-waterfall-live.spec.ts
// Optional: SESSION_OPEN_WATERFALL_ITERATIONS=5 SESSION_OPEN_WATERFALL_LATENCY_MS=100
//   SESSION_OPEN_WATERFALL_EVIDENCE_DIR=/absolute/private/path (reports are written before asserting,
//   so a reference checkout's failing baseline is kept) SESSION_OPEN_WATERFALL_REFERENCE_ROOT=<checkout>.
// Never connects to or signals the hosting stack.
const root = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const referenceRoot = process.env.SESSION_OPEN_WATERFALL_REFERENCE_ROOT || root;
const evidenceDir = process.env.SESSION_OPEN_WATERFALL_EVIDENCE_DIR;
const iterations = Math.max(1, Number(process.env.SESSION_OPEN_WATERFALL_ITERATIONS) || 1);
const latencyMs = Math.max(0, Number(process.env.SESSION_OPEN_WATERFALL_LATENCY_MS ?? 100));
// Measuring a reference checkout reports every scenario rather than stopping at its first failure.
const reportOnly = process.env.SESSION_OPEN_WATERFALL_REPORT_ONLY === "1";
// A local status read is fast; a summary also waits on the forge.
const runnerDelays = { statusMs: 40, summaryMs: 400 };

let scratch: string;
let base: string;
let token: string;
let controlPlane: Pick<StartedControlPlaneProcess, "origin" | "stop" | "logs"> | undefined;
let runner: Awaited<ReturnType<typeof connectWaterfallRunner>> | undefined;

function isolatedEnv() {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !key.startsWith("WOLLIPOG_") && !key.startsWith("VITE_CONTROL_PLANE_") &&
    !key.startsWith("CONTROL_PLANE_") && !key.startsWith("CODEX_") && !key.startsWith("CLAUDE_")));
}

test.describe.configure({ mode: "serial" });
test.beforeAll(async ({}, info) => {
  info.setTimeout(240_000);
  scratch = mkdtempSync(join(tmpdir(), "wollipog-session-open-waterfall-"));
  const databasePath = join(scratch, "control-plane.db");
  const dist = join(scratch, "web-dist");
  const runnerMetadata = seedSessionOpenWaterfall(databasePath);
  token = loadOrCreateLocalDeviceToken(defaultLocalDeviceTokenPath(databasePath));
  const built = spawnSync("pnpm", ["--dir", "apps/web", "exec", "vite", "build", "--outDir", dist], {
    cwd: referenceRoot, encoding: "utf8", timeout: 180_000, env: isolatedEnv(),
  });
  if (built.status !== 0 || !existsSync(join(dist, "index.html"))) {
    throw new Error(`production build failed: ${built.stderr?.slice(-2_000)} ${built.stdout?.slice(-2_000)}`);
  }
  controlPlane = await startControlPlaneProcess({ cwd: referenceRoot, timeoutMs: 20_000, logLimit: 8_192, env: {
    ...isolatedEnv(), CONTROL_PLANE_DB: databasePath, CONTROL_PLANE_USAGE_PRICING_URL: "off", WOLLIPOG_WEB_DIST: dist,
  } });
  base = controlPlane.origin;
  runner = await connectWaterfallRunner(base, runnerMetadata, runnerDelays);
});

test.afterAll(async () => {
  runner?.stop();
  if (controlPlane) await controlPlane.stop(5_000);
  if (scratch) rmSync(scratch, { recursive: true, force: true });
});

type NetworkRecord = { key: string; start: number; end: number | null };
const socketCloses: string[] = [];

/** One page's network log: every HTTP request to the app's origin and every WebSocket subscription
 * replacement with its acknowledgement, each at the browser's side of the added latency. */
async function instrument(page: Page, uncached: boolean) {
  const records: NetworkRecord[] = [];
  const pending = new Map<Request, NetworkRecord>();
  const subscriptions = new Map<number, NetworkRecord>();
  const origin = new URL(base).origin;
  page.on("request", request => {
    const url = new URL(request.url());
    if (url.origin !== origin || !(url.pathname.startsWith("/api/") || url.pathname.startsWith("/assets/"))) return;
    const record = { key: requestKey(request), start: Date.now(), end: null };
    records.push(record);
    pending.set(request, record);
  });
  const finish = (request: Request) => {
    const record = pending.get(request);
    if (record) record.end = Date.now();
    pending.delete(request);
  };
  page.on("requestfinished", finish);
  page.on("requestfailed", finish);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Network.enable");
  await cdp.send("Network.emulateNetworkConditions", { offline: false, latency: latencyMs, downloadThroughput: -1, uploadThroughput: -1 });
  // An immediate opening must not find the session surface's code in the cache from the landing.
  if (uncached) await cdp.send("Network.setCacheDisabled", { cacheDisabled: true });
  // CDP latency covers HTTP only; frames each way take half a round trip.
  await page.routeWebSocket(/\/ui(\?|$)/u, socket => {
    const server = socket.connectToServer();
    socket.onMessage(message => {
      const parsed = parseFrame(message);
      if (parsed?.type === "session_subscriptions" && typeof parsed.revision === "number") {
        const record = { key: "WS session_subscriptions", start: Date.now(), end: null };
        records.push(record);
        subscriptions.set(parsed.revision, record);
      }
      setTimeout(() => server.send(message), latencyMs / 2);
    });
    server.onMessage(message => setTimeout(() => {
      socket.send(message);
      const parsed = parseFrame(message);
      if (parsed?.type === "session_subscriptions_applied" && typeof parsed.revision === "number") {
        const record = subscriptions.get(parsed.revision);
        if (record) record.end = Date.now();
      }
    }, latencyMs / 2));
    // Handling a close replaces Playwright's forwarding, so forward it, and keep why for a failure.
    socket.onClose((code, reason) => {
      socketCloses.push(`page closed ${code ?? "-"} ${reason ?? ""}`);
      server.close({ code, reason });
    });
    server.onClose((code, reason) => {
      socketCloses.push(`server closed ${code ?? "-"} ${reason ?? ""}`);
      socket.close({ code, reason });
    });
  });
  return records;
}

function parseFrame(message: string | Buffer): { type?: unknown; revision?: unknown } | null {
  try { return JSON.parse(String(message)) as { type?: unknown; revision?: unknown }; } catch { return null; }
}

function requestKey(request: Request): string {
  const url = new URL(request.url());
  if (url.pathname.startsWith("/assets/")) return `GET /assets/${url.pathname.slice(8).replace(/-[A-Za-z0-9_-]{8}\.(js|css)$/u, ".$1")}`;
  const path = url.pathname.replace(/^\/api\/sessions\/[^/]+/u, "/api/sessions/:id");
  const query = ["opening", "direction", "align", "before", "after"].filter(name => url.searchParams.has(name))
    .map(name => ["before", "after"].includes(name) ? name : `${name}=${url.searchParams.get(name)}`);
  let action = "";
  if (request.method() === "POST" && path.endsWith("/git")) {
    try { action = ` ${String((JSON.parse(request.postData() ?? "{}") as { action?: unknown }).action ?? "")}`; } catch { /* no body */ }
  }
  return `${request.method()} ${path}${query.length ? `?${query.join("&")}` : ""}${action}`;
}

/** Waves of the opening: a request is in the wave after the latest one that finished before it
 * started. With a fixed added latency, each wave is one serialized round trip. */
function stages(records: NetworkRecord[]) {
  const ordered = [...records].sort((a, b) => a.start - b.start);
  const stage = new Map<NetworkRecord, number>();
  for (const record of ordered) {
    let wave = 1;
    for (const earlier of ordered) {
      if (earlier === record || earlier.end === null || !stage.has(earlier)) continue;
      // Allow scheduling jitter: a request issued within 5 ms of a response was not waiting on it.
      if (earlier.end <= record.start - 5) wave = Math.max(wave, stage.get(earlier)! + 1);
    }
    stage.set(record, wave);
  }
  return ordered.map(record => ({ ...record, stage: stage.get(record)! }));
}

const CRITICAL = /^(GET \/assets\/SessionDetail\.js|GET \/api\/sessions\/:id(\/events.*)?|WS session_subscriptions)$/u;
// The reads #5222 deduplicates: the session's detail, the viewer's identity, its events, its Git
// status and summary, and its subscription. Every duplicate is still reported.
const SESSION_OPEN_READS = /^(GET \/api\/sessions\/:id(\/by-id|\/events.*)?|GET \/api\/identity|POST \/api\/sessions\/:id\/git .*|WS session_subscriptions)$/u;

async function waitForQuiet(records: NetworkRecord[], quietMs = 1_500, limitMs = 15_000) {
  const deadline = Date.now() + limitMs;
  for (;;) {
    const last = Math.max(0, ...records.map(record => Math.max(record.start, record.end ?? Date.now())));
    if (Date.now() - last >= quietMs && records.every(record => record.end !== null)) return;
    if (Date.now() > deadline) return;
    await delay(100);
  }
}

type Flow = "desktop-preview" | "desktop-expand" | "phone";
// cold: the first opening after the Inbox settles; immediate: the first opening as soon as the
// Inbox shows its rows, with the HTTP cache off, so idle-time loading cannot have finished;
// warm: after another session was opened; reopen: the same session again, with its rows cached.
type Temperature = "cold" | "immediate" | "warm" | "reopen";

async function openInbox(context: BrowserContext, flow: Flow, temperature: Temperature) {
  const immediate = temperature === "immediate";
  const page = await context.newPage();
  await page.setViewportSize(flow === "phone" ? { width: 390, height: 844 } : { width: 1280, height: 800 });
  const records = await instrument(page, immediate);
  await page.goto(`${base}${viewPath({ name: "inbox" })}#pair=${token}`);
  await expect(page.getByRole("button", { name: new RegExp(WATERFALL_RUNNING_TITLE) }).first()).toBeVisible({ timeout: 30_000 });
  // The Inbox selects, subscribes to and (on a desktop) previews its first row. Which row is first
  // depends on attention state, so select the unmeasured welcome session and land again: a measured
  // session is then never prepared by the landing selection.
  // A phone persists no selection until a row is chosen, so the key is built from the instance scope
  // any other instance-scoped key carries (`wollipog.instance.v1:<len>:<scope><len>:<logical key>`).
  await expect.poll(() => page.evaluate(() => Object.keys(localStorage).some(key => key.startsWith("wollipog.instance.v1:")))).toBe(true);
  await page.evaluate(id => {
    const prefix = "wollipog.instance.v1:";
    const scoped = Object.keys(localStorage).find(key => key.startsWith(prefix))!.slice(prefix.length);
    const length = Number(scoped.slice(0, scoped.indexOf(":")));
    const scope = scoped.slice(scoped.indexOf(":") + 1, scoped.indexOf(":") + 1 + length);
    const logical = "wollipog.inbox.selection";
    const key = `${prefix}${scope.length}:${scope}${logical.length}:${logical}`;
    const saved = JSON.parse(localStorage.getItem(key) ?? "{}") as { splitKey?: string | null };
    const splitKey = saved.splitKey ?? null;
    localStorage.setItem(key, JSON.stringify({ selectedSessionId: id, splitKey, selectedBySplit: [[splitKey, id]] }));
  }, WATERFALL_WELCOME_ID);
  await page.reload();
  await expect(page.getByRole("button", { name: new RegExp(WATERFALL_RUNNING_TITLE) }).first()).toBeVisible({ timeout: 30_000 });
  await expect(page.getByRole("row", { name: new RegExp(WATERFALL_WELCOME_TITLE) })).toHaveAttribute("aria-selected", "true");
  if (immediate) return { page, records };
  if (flow !== "phone") {
    await expect(page.locator(".detail-scroll").getByText("Warm the application before measuring session opening.", { exact: true }))
      .toBeVisible({ timeout: 30_000 });
    // The desktop Inbox previews its selection as soon as it loads. Settle that first.
    await expect(page.locator(".detail-scroll").first()).toBeVisible({ timeout: 30_000 });
  }
  await waitForQuiet(records);
  return { page, records };
}

/** Opens one session from the Inbox and waits for its transcript to paint, unmeasured. */
async function openUnmeasured(page: Page, flow: Flow, title: string, sessionId: string) {
  await activate(page, flow, title);
  await expect(page.locator(".detail-scroll").getByText(waterfallTailText(sessionId), { exact: true }).last()).toBeVisible({ timeout: 30_000 });
}

async function activate(page: Page, flow: Flow, title: string) {
  const row = page.getByRole("button", { name: new RegExp(title) }).first();
  if (flow === "desktop-expand") {
    await row.click();
    await page.getByRole("button", { name: "Open Session", exact: true }).click();
  } else {
    await row.click();
  }
}

async function backToInbox(page: Page, flow: Flow) {
  if (flow === "desktop-preview") return;
  await page.getByRole("button", { name: "Back to Sessions", exact: true }).click();
  await expect(page.getByRole("button", { name: new RegExp(WATERFALL_RUNNING_TITLE) }).first()).toBeVisible();
}

async function measureOpening(page: Page, records: NetworkRecord[], flow: Flow, title: string, sessionId: string,
  includeInFlight = false) {
  if (flow === "desktop-expand") {
    // The person previews the row first; the measured step is Open Session.
    await page.getByRole("button", { name: new RegExp(title) }).first().click();
    await expect(page.locator(".detail-scroll").getByText(waterfallTailText(sessionId), { exact: true }).last()).toBeVisible({ timeout: 30_000 });
    await waitForQuiet(records);
  }
  runner!.reset();
  const before = records.length;
  const tail = waterfallTailText(sessionId);
  // Opening from a preview counts only once the expanded surface shows the tail, never the preview
  // that was already on screen.
  await page.evaluate(({ text, expanded }) => {
    const state = { readyAt: 0 };
    (window as unknown as { __waterfall: typeof state }).__waterfall = state;
    const frame = () => {
      const reader = [...document.querySelectorAll<HTMLElement>(expanded
        ? ".session-detail.expanded .detail-scroll" : ".detail-scroll")].at(-1);
      if (reader && reader.getAttribute("aria-busy") !== "true" &&
          (!expanded || document.querySelector("header.session-bar"))) {
        const bounds = reader.getBoundingClientRect();
        const row = [...reader.querySelectorAll<HTMLElement>("[data-virtual-row]")].find(candidate =>
          candidate.textContent?.includes(text));
        const rect = row?.getBoundingClientRect();
        if (rect && rect.bottom > bounds.top && rect.top < bounds.bottom) {
          state.readyAt = performance.timeOrigin + performance.now();
          return;
        }
      }
      requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
  }, { text: tail, expanded: flow === "desktop-expand" });
  const started = Date.now();
  if (flow === "desktop-expand") await page.getByRole("button", { name: "Open Session", exact: true }).click();
  else await page.getByRole("button", { name: new RegExp(title) }).first().click();
  await expect.poll(() => page.evaluate(() => (window as unknown as { __waterfall: { readyAt: number } }).__waterfall.readyAt),
    { timeout: 30_000 }).toBeGreaterThan(0);
  const readyAt = await page.evaluate(() => (window as unknown as { __waterfall: { readyAt: number } }).__waterfall.readyAt);
  await waitForQuiet(records);
  // An immediate opening also waits on what the landing still has in flight, such as this code.
  const measured = records.filter((record, index) => index >= before ||
    (includeInFlight && (record.end === null || record.end > started)));
  const window = stages(measured.map(record => ({ ...record, start: record.start - started,
    end: record.end === null ? null : record.end - started })));
  // Counts cover what the opening itself requested; the landing's own requests still in flight
  // only lengthen its waves and time.
  const counts: Record<string, number> = {};
  for (const record of window) if (record.start >= 0) counts[record.key] = (counts[record.key] ?? 0) + 1;
  const critical = window.filter(record => CRITICAL.test(record.key));
  return {
    timeToTranscriptMs: Math.round(readyAt - started),
    requestCount: window.filter(record => record.start >= 0 && !record.key.startsWith("WS ")).length,
    inFlightAtOpen: window.filter(record => record.start < 0 && !record.key.startsWith("WS ")).length,
    criticalStages: Math.max(0, ...critical.filter(record => record.start <= readyAt - started).map(record => record.stage)),
    allStages: Math.max(0, ...window.map(record => record.stage)),
    counts,
    duplicates: Object.fromEntries(Object.entries(counts).filter(([key, count]) => count > 1 && !key.startsWith("GET /assets/"))),
    runnerRequests: runner!.received(),
    gitConcurrency: runner!.maxGitInFlight(),
    // Reads beyond the opening: a forward gap read or a backward viewport backfill.
    followUpReads: window.filter(record => /\/events\?(after|direction=backward)/u.test(record.key)).map(record => record.key),
    timeline: window.map(record => ({ key: record.key, stage: record.stage, start: record.start, end: record.end })),
  };
}

type Measurement = Awaited<ReturnType<typeof measureOpening>>;

async function scenario(browser: Browser, flow: Flow, temperature: Temperature, sessionId: string, title: string,
  screenshotPath?: string) {
  const context = await browser.newContext();
  try {
    const { page, records } = await openInbox(context, flow, temperature);
    if (temperature === "warm" || temperature === "reopen") {
      await openUnmeasured(page, flow, WATERFALL_WARMUP_TITLE, "waterfall-warmup");
      await waitForQuiet(records);
      await backToInbox(page, flow);
    }
    if (temperature === "reopen") {
      await openUnmeasured(page, flow, title, sessionId);
      await waitForQuiet(records);
      await backToInbox(page, flow);
      await openUnmeasured(page, flow, WATERFALL_WARMUP_TITLE, "waterfall-warmup");
      await waitForQuiet(records);
      await backToInbox(page, flow);
    }
    const measurement = await measureOpening(page, records, flow, title, sessionId, temperature === "immediate");
    if (screenshotPath) await page.screenshot({ path: screenshotPath });
    return measurement;
  } finally {
    // Leave the app first so its socket closes through the proxy. A context closed under an open
    // socket can leave the control plane's side open until it times out, and a run of iterations
    // then reaches its per-client connection limit.
    for (const page of context.pages()) await page.goto("about:blank").catch(() => undefined);
    await context.close();
  }
}

function summarize(runs: Measurement[]) {
  const times = runs.map(run => run.timeToTranscriptMs).sort((a, b) => a - b);
  return { iterations: runs.length, latencyMs, runnerDelays,
    timeToTranscriptMs: { median: times[Math.floor(times.length / 2)], min: times[0], max: times.at(-1) },
    criticalStages: [...new Set(runs.map(run => run.criticalStages))],
    allStages: [...new Set(runs.map(run => run.allStages))],
    requestCount: [...new Set(runs.map(run => run.requestCount))],
    inFlightAtOpen: [...new Set(runs.map(run => run.inFlightAtOpen))],
    duplicates: runs[0].duplicates, counts: runs[0].counts, runnerRequests: runs[0].runnerRequests,
    gitConcurrency: Math.max(...runs.map(run => run.gitConcurrency)),
    followUpReads: [...new Set(runs.flatMap(run => run.followUpReads))],
    environment: { node: process.version, availableCPUs: availableParallelism(), loadAverage: loadavg() },
    timeline: runs[0].timeline };
}

const SESSIONS = [
  { kind: "finished", id: WATERFALL_FINISHED_ID, title: WATERFALL_FINISHED_TITLE },
  { kind: "running", id: WATERFALL_RUNNING_ID, title: WATERFALL_RUNNING_TITLE },
] as const;

// The default run keeps one long running session per path, which bounds the suite's time in CI;
// SESSION_OPEN_WATERFALL_MATRIX=full measures every flow, temperature and session kind.
const fullMatrix = process.env.SESSION_OPEN_WATERFALL_MATRIX === "full";
const DEFAULT_SCENARIOS = new Set(["desktop-preview cold running", "desktop-preview reopen running",
  "desktop-expand cold running", "phone cold running", "phone immediate running", "phone reopen running"]);

for (const flow of ["desktop-preview", "desktop-expand", "phone"] as const) {
  // A desktop Inbox previews a row as soon as it lands, so only a phone can open before idle time.
  for (const temperature of (flow === "phone" ? ["cold", "immediate", "warm", "reopen"] : ["cold", "warm", "reopen"]) as Temperature[]) {
    for (const session of SESSIONS) {
      if (!fullMatrix && !DEFAULT_SCENARIOS.has(`${flow} ${temperature} ${session.kind}`)) continue;
      test(`${flow} ${temperature} opening of a long ${session.kind} session (#5222)`, async ({ browser }, info) => {
        // An expanded session keeps polling, so its settle waits run to their limit: allow for that.
        info.setTimeout(150_000 * iterations + 60_000);
        const runs: Measurement[] = [];
        socketCloses.length = 0;
        try {
          for (let index = 0; index < iterations; index++) {
            // The first iteration's settled screen, for review alongside the numbers.
            const screenshot = evidenceDir && index === 0 ? join(evidenceDir, `${flow}-${temperature}-${session.kind}.png`) : undefined;
            if (screenshot) mkdirSync(evidenceDir!, { recursive: true });
            runs.push(await scenario(browser, flow, temperature, session.id, session.title, screenshot));
          }
        } catch (error) {
          await info.attach("diagnostics", { contentType: "text/plain", body:
            `socket closes:\n${socketCloses.join("\n")}\n\ncontrol plane:\n${controlPlane?.logs().slice(-6_000) ?? ""}` });
          throw error;
        }
        const report = summarize(runs);
        const name = `${flow}-${temperature}-${session.kind}.json`;
        await info.attach(name, { body: JSON.stringify(report, null, 2), contentType: "application/json" });
        if (evidenceDir) {
          mkdirSync(evidenceDir, { recursive: true });
          writeFileSync(join(evidenceDir, name), JSON.stringify(report, null, 2));
        }
        console.log(`${name}: ${JSON.stringify({ ttt: report.timeToTranscriptMs, criticalStages: report.criticalStages,
          allStages: report.allStages, requests: report.requestCount, duplicates: report.duplicates, runner: report.runnerRequests,
          gitConcurrency: report.gitConcurrency, followUpReads: report.followUpReads })}`);
        for (const run of reportOnly ? [] : runs) {
          expect(Object.keys(run.duplicates).filter(key => SESSION_OPEN_READS.test(key)),
            "no session-open read is requested twice while a session opens").toEqual([]);
          expect(run.criticalStages, "chunk, detail, opening events and subscription take at most two waves").toBeLessThanOrEqual(2);
          expect(run.gitConcurrency, "initial Git status and summary never overlap").toBeLessThanOrEqual(1);
          expect(run.followUpReads, "a covered opening needs no gap read or viewport backfill").toEqual([]);
        }
      });
    }
  }
}



