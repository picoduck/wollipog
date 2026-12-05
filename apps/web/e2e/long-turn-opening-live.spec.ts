import { expect, test, type Page, type TestInfo } from "@playwright/test";
import { createHash, randomInt } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, rmSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { arch, availableParallelism, loadavg, platform, release, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  CONTROL_PLANE_ENTRYPOINT,
  startControlPlaneProcess,
  stopControlPlaneProcess,
  type StartedControlPlaneProcess,
} from "@wollipog/test-support/control-plane-process";
import { defaultLocalDeviceTokenPath, loadOrCreateLocalDeviceToken } from "../../control-plane/src/local-device-credential.js";
import { COLD_SESSION_ID, COLD_NAV_SESSION_ID, COLD_NAV_PROMPT, seedColdHistoryPreview, connectColdHistoryRunner } from "./fixtures/cold-history-preview.js";
import { viewPath } from "../src/navigation.js";
import { LONG_TURN_SESSION_ID, LONG_TURN_START_SEQ, LONG_TURN_PROMPT, seedLongTurnOpening } from "./fixtures/long-turn-opening-seed.js";

// Reproduce: pnpm exec playwright test apps/web/e2e/long-turn-opening-live.spec.ts
// Optional evidence/metrics: LONG_TURN_OPENING_EVIDENCE_DIR=/absolute/private/path
// Opt-in paced interaction video: LONG_TURN_OPENING_RECORD_VIDEO=1 (requires evidence directory).
// Serves a separate CP and production bundle. Never connects to or signals the hosting stack.
const root = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const referenceRoot = process.env.LONG_TURN_OPENING_REFERENCE_ROOT || root;
const evidenceDir = process.env.LONG_TURN_OPENING_EVIDENCE_DIR;
let scratch: string;
let base: string;
let token: string;
let controlPlane: Pick<StartedControlPlaneProcess, "origin" | "stop"> | undefined;
let coldRunner: Awaited<ReturnType<typeof connectColdHistoryRunner>> | undefined;

function isolatedEnv() {
  return Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !key.startsWith("WOLLIPOG_") && !key.startsWith("VITE_CONTROL_PLANE_") &&
    !key.startsWith("CONTROL_PLANE_") && !key.startsWith("CODEX_") && !key.startsWith("CLAUDE_")));
}

function isLegacyReadyLine(line: string, origin: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) return false;
  try {
    const parsed = JSON.parse(trimmed) as { msg?: unknown };
    return parsed?.msg === `control plane listening on ${origin}`;
  } catch {
    return false;
  }
}

/**
 * Starts a historical pre-#5093 reference control plane that rejects `CONTROL_PLANE_PORT=0`
 * (via `localPairingUrl(0, ...)`). Waits for the child itself to log post-settlement readiness
 * for the selected port before probing `/healthz`, retrying on `EADDRINUSE` across random
 * ephemeral ports without a reserve-then-release listener.
 */
async function startLegacyReferenceControlPlane(
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeoutMs: number,
  logLimit: number,
): Promise<Pick<StartedControlPlaneProcess, "origin" | "stop">> {
  const maxAttempts = 8;
  const triedPorts = new Set<number>();
  let lastError: Error | undefined;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    let port = randomInt(32_768, 61_000);
    while (triedPorts.has(port)) port = randomInt(32_768, 61_000);
    triedPorts.add(port);
    const origin = `http://127.0.0.1:${port}`;
    let logs = "";
    const child = spawn(process.execPath, ["--import", "tsx", CONTROL_PLANE_ENTRYPOINT], {
      cwd,
      env: { ...env, CONTROL_PLANE_HOST: "127.0.0.1", CONTROL_PLANE_PORT: String(port) },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    child.on("error", () => {});
    const capture = (chunk: Buffer | string) => { logs = (logs + String(chunk)).slice(-logLimit); };
    child.stdout?.on("data", capture);
    child.stderr?.on("data", capture);
    try {
      const deadline = Date.now() + timeoutMs;
      const stdout = child.stdout;
      if (!stdout) throw new Error("legacy reference control plane child must pipe stdout");
      await new Promise<void>((resolveReady, rejectReady) => {
        let buffer = "";
        let settled = false;
        const cleanup = () => {
          clearTimeout(timer);
          stdout.off("data", onData);
          stdout.off("end", onEnd);
          child.off("error", onError);
          child.off("close", onClose);
        };
        const finish = () => {
          if (settled) return;
          settled = true;
          cleanup();
          resolveReady();
        };
        const fail = (error: Error) => {
          if (settled) return;
          settled = true;
          cleanup();
          rejectReady(error);
        };
        const onData = (chunk: Buffer | string) => {
          buffer += String(chunk);
          for (;;) {
            const newline = buffer.indexOf("\n");
            if (newline === -1) break;
            const line = buffer.slice(0, newline);
            buffer = buffer.slice(newline + 1);
            if (isLegacyReadyLine(line, origin)) {
              finish();
              return;
            }
          }
        };
        const onEnd = () => {
          if (buffer.length > 0) {
            const tail = buffer;
            buffer = "";
            if (isLegacyReadyLine(tail, origin)) finish();
          }
        };
        const onError = (error: Error) =>
          fail(new Error(`legacy reference control plane failed to spawn: ${error.message}\n${logs}`));
        const onClose = (code: number | null, signal: NodeJS.Signals | null) =>
          fail(new Error(`legacy reference control plane exited early (${code ?? signal}):\n${logs}`));
        const timer = setTimeout(
          () => fail(new Error(`legacy reference control plane did not log readiness on ${origin} within ${timeoutMs}ms:\n${logs}`)),
          timeoutMs,
        );
        stdout.on("data", onData);
        stdout.on("end", onEnd);
        child.once("error", onError);
        child.once("close", onClose);
      });
      for (;;) {
        if (child.exitCode !== null || child.signalCode !== null) {
          throw new Error(`legacy reference control plane exited early (${child.exitCode ?? child.signalCode}):\n${logs}`);
        }
        try {
          const response = await fetch(`${origin}/healthz`, {
            signal: AbortSignal.timeout(Math.max(100, Math.min(2_000, deadline - Date.now()))),
          });
          if (response.ok) {
            return {
              origin,
              stop: (stopTimeoutMs?: number) => stopControlPlaneProcess(child, stopTimeoutMs),
            };
          }
        } catch { /* starting */ }
        if (Date.now() > deadline) {
          throw new Error(`legacy reference control plane did not become healthy on 127.0.0.1:${port}:\n${logs}`);
        }
        await delay(50);
      }
    } catch (error) {
      await stopControlPlaneProcess(child);
      lastError = error instanceof Error ? error : new Error(String(error));
      if (logs.includes("EADDRINUSE") && attempt < maxAttempts) continue;
      throw lastError;
    }
  }
  throw lastError ?? new Error("legacy reference control plane failed to bind a loopback port");
}

/**
 * Starts the control plane in `cwd` on an OS-assigned ephemeral port (`CONTROL_PLANE_PORT=0`).
 * Only when `LONG_TURN_OPENING_REFERENCE_ROOT` explicitly points at a different historical
 * checkout that predates #5093 (rejecting port `0`), falls back to `startLegacyReferenceControlPlane`.
 */
async function startBenchmarkControlPlane(
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<Pick<StartedControlPlaneProcess, "origin" | "stop">> {
  const timeoutMs = 20_000;
  const logLimit = 8_192;
  try {
    return await startControlPlaneProcess({ cwd, env, timeoutMs, logLimit });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (resolve(cwd) !== root && message.includes("invalid control-plane port: 0")) {
      return await startLegacyReferenceControlPlane(cwd, env, timeoutMs, logLimit);
    }
    throw error;
  }
}

test.describe.configure({ mode: "serial" });
test.beforeAll(async ({}, info) => {
  info.setTimeout(180_000);
  scratch = mkdtempSync(join(tmpdir(), "wollipog-long-turn-opening-"));
  const databasePath = join(scratch, "control-plane.db");
  const dist = join(scratch, "web-dist");
  seedLongTurnOpening(databasePath);
  const coldFixture = seedColdHistoryPreview(databasePath, join(scratch, "runner-store"));
  token = loadOrCreateLocalDeviceToken(defaultLocalDeviceTokenPath(databasePath));
  const built = spawnSync("pnpm", ["--dir", "apps/web", "exec", "vite", "build", "--outDir", dist], {
    cwd: referenceRoot, encoding: "utf8", timeout: 120_000, env: isolatedEnv(),
  });
  if (built.status !== 0 || !existsSync(join(dist, "index.html"))) {
    throw new Error(`production build failed: ${built.stderr?.slice(-2_000)} ${built.stdout?.slice(-2_000)}`);
  }
  controlPlane = await startBenchmarkControlPlane(referenceRoot, {
    ...isolatedEnv(),
    CONTROL_PLANE_DB: databasePath,
    CONTROL_PLANE_USAGE_PRICING_URL: "off",
    WOLLIPOG_WEB_DIST: dist,
  });
  base = controlPlane.origin;
  coldRunner = await connectColdHistoryRunner(base, coldFixture);
});

test.afterAll(async () => {
  coldRunner?.stop();
  if (controlPlane) await controlPlane.stop(5_000);
  if (scratch) rmSync(scratch, { recursive: true, force: true });
});

async function signIn(page: Page) {
  // Warm a fixed different session. The Inbox can select and fetch the measured session's
  // preview before navigation, turning a cold-opening measurement into a cached one.
  await page.goto(`${base}${viewPath({ name: "session", id: "opening-welcome" })}#pair=${token}`);
  await expect(page.getByText("Opening Benchmark Ready").first()).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText("Warm the application before measuring navigation.", { exact: true })).toBeVisible();
}

// Diagnostics run outside the existing browser measurement window. Keep an explicit
// allowlist: no request bodies, tokens, DOM text, raw URLs, stacks or trace bytes.
// Function identifiers come only from the isolated production bundle.
function diagnosticNumbers(value: unknown, keys: readonly string[]) {
  const result: Record<string, number> = {};
  if (!value || typeof value !== "object") return result;
  const source = value as Record<string, unknown>;
  for (const key of keys) {
    if (typeof source[key] === "number" && Number.isFinite(source[key])) result[key] = source[key];
  }
  return result;
}

function coldOpeningEnvironment(page: Page, info: TestInfo, rate: number) {
  const checkout = process.env.GITHUB_SHA;
  const imageOS = process.env.ImageOS;
  const imageVersion = process.env.ImageVersion;
  return {
    attempt: { rate, retry: info.retry, repeatEachIndex: info.repeatEachIndex, workerIndex: info.workerIndex },
    environment: { node: process.version, platform: platform(), release: release().slice(0, 64), arch: arch(),
      availableCPUs: availableParallelism(), loadAverage: loadavg(), browserVersion: page.context().browser()?.version() ?? null,
      checkoutSha: checkout && /^[a-f0-9]{40}$/u.test(checkout) ? checkout : null,
      imageOS: imageOS && /^ubuntu\d{2}$/u.test(imageOS) ? imageOS : null,
      imageVersion: imageVersion && /^[0-9.]{1,32}$/u.test(imageVersion) ? imageVersion : null },
  };
}

function openingOffset(value: unknown, started: unknown) {
  return typeof value === "number" && typeof started === "number" ? value - started : null;
}

function coldOpeningDiagnostic(value: Record<string, unknown>, context: ReturnType<typeof coldOpeningEnvironment>, phase: "window" | "result") {
  const assets = new Map<string, string | null>();
  const frames = (Array.isArray(value.longAnimationFrames) ? value.longAnimationFrames : []).slice(0, 8).map(frame => {
    const source = frame && typeof frame === "object" ? frame as Record<string, unknown> : {};
    const scripts = (Array.isArray(source.scripts) ? source.scripts : []).slice(0, 16).map(script => {
      const source = script && typeof script === "object" ? script as Record<string, unknown> : {};
      let asset: string | null = null;
      if (typeof source.sourceURL === "string") {
        try {
          const url = new URL(source.sourceURL);
          if (url.origin === new URL(base).origin && /^\/assets\/[A-Za-z0-9_-]{1,160}\.js$/u.test(url.pathname)) {
            asset = url.pathname.slice("/assets/".length);
            if (!assets.has(asset) && assets.size < 8) {
              const path = join(scratch, "web-dist", "assets", asset);
              let digest: string | null = null;
              try {
                if (statSync(path).size <= 2 * 1024 * 1024) digest = createHash("sha256").update(readFileSync(path)).digest("hex");
              } catch { /* Unavailable metadata does not change the opening verdict. */ }
              assets.set(asset, digest);
            }
          }
        } catch { /* Ignore malformed or foreign source URLs. */ }
      }
      const invoker = ["Response.json.then", "requestAnimationFrame", "setTimeout", "setInterval"]
        .includes(String(source.invoker)) ? source.invoker : "other";
      const sourceFunctionName = asset && typeof source.sourceFunctionName === "string" &&
        /^[A-Za-z0-9_$ .<>-]{0,160}$/u.test(source.sourceFunctionName) ? source.sourceFunctionName : null;
      const windowStart = typeof value.started === "number" ? value.started : 0;
      return { ...diagnosticNumbers(source, ["startTime", "duration", "executionStart", "forcedStyleAndLayoutDuration", "pauseDuration", "sourceCharPosition"]),
        openingOffsetMs: openingOffset(source.startTime, windowStart), asset, sourceFunctionName, invoker,
        phase: ["classic-script", "module-script", "event-listener", "user-callback", "resolve-promise", "reject-promise"]
          .includes(String(source.invokerType)) ? source.invokerType : "unknown" };
    });
    return { ...diagnosticNumbers(source, ["startTime", "duration", "blockingDuration", "renderStart", "styleAndLayoutStart", "paintTime", "presentationTime"]),
      openingOffsetMs: openingOffset(source.startTime, value.started), scripts };
  });
  const tasks = (Array.isArray(value.longTaskDetails) ? value.longTaskDetails : []).slice(0, 8)
    .map(task => {
      const numbers = diagnosticNumbers(task, ["startTime", "duration"]);
      return { ...numbers, openingOffsetMs: openingOffset(numbers.startTime, value.started),
        overlappingFrameIndexes: frames.flatMap((frame, index) =>
          typeof frame.startTime === "number" && typeof frame.duration === "number" &&
          frame.startTime < numbers.startTime + numbers.duration &&
          frame.startTime + frame.duration > numbers.startTime ? [index] : []) };
    });
  const record = { schema: 2, phase, ...context,
    attributionLimits: "Overlapping frames are correlation, not proof of task ownership. No GC or OS scheduling trace is collected; unattributed time cannot establish runner noise.",
    animationFrameSupported: value.animationFrameSupported === true,
    ...diagnosticNumbers(value, ["rate", "started", "interactiveMs", "longestTaskMs", "requestCount", "previewEvents"]),
    firstVisibleKey: typeof value.firstVisibleKey === "string" && /^item:user_message:[0-9]{1,16}$/u.test(value.firstVisibleKey) ? value.firstVisibleKey : null,
    cacheComplete: typeof value.cacheComplete === "boolean" ? value.cacheComplete : null,
    longTaskCount: Array.isArray(value.longTasks) ? value.longTasks.length : 0,
    longTaskDetails: tasks,
    longAnimationFrames: frames, assets: [...assets].map(([name, sha256]) => ({ name, sha256 })), omittedFrames: 0 };
  while (Buffer.byteLength(JSON.stringify(record)) > 64 * 1024 && record.longAnimationFrames.length) {
    record.longAnimationFrames.pop();
    record.omittedFrames++;
  }
  for (const task of record.longTaskDetails) {
    task.overlappingFrameIndexes = task.overlappingFrameIndexes.filter(index => index < record.longAnimationFrames.length);
  }
  return record;
}


for (const rate of [1, 4]) test(`a 10,503-event production opening starts at the current turn at ${rate}x CPU`, async ({ page }, info) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  const requests: string[] = [];
  page.on("request", request => {
    if (new URL(request.url()).pathname === `/api/sessions/${LONG_TURN_SESSION_ID}/events`) requests.push(request.url());
  });
  await signIn(page);
  expect(requests).toHaveLength(0);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Emulation.setCPUThrottlingRate", { rate });
  await page.evaluate((path) => {
    const state = { started: performance.now(), interactiveMs: 0, firstVisibleKey: "", frames: [] as string[], longTasks: [] as number[] };
    (window as unknown as { __openingMeasurement: typeof state }).__openingMeasurement = state;
    const observer = new PerformanceObserver(list => {
      for (const entry of list.getEntries()) if (entry.startTime >= state.started) state.longTasks.push(entry.duration);
    });
    observer.observe({ type: "longtask", buffered: true });
    const frame = () => {
      const reader = document.querySelector<HTMLElement>(".detail-scroll");
      const ready = reader?.querySelector('[data-virtual-measurements="ready"]');
      if (reader && ready) {
        const bounds = reader.getBoundingClientRect();
        const row = [...ready.querySelectorAll<HTMLElement>("[data-virtual-row]")].find(candidate => {
          const rect = candidate.getBoundingClientRect();
          return rect.bottom > bounds.top && rect.top < bounds.bottom;
        });
        if (row) {
          const key = row.dataset.virtualKey!;
          state.firstVisibleKey ||= key;
          state.frames.push(key);
          const control = document.querySelector<HTMLButtonElement>("[data-later-activity-gap] button, .tl-earlier button");
          if (control && !control.disabled && reader.getAttribute("aria-busy") !== "true") {
            state.interactiveMs = performance.now() - state.started;
            requestAnimationFrame(() => observer.disconnect());
            return;
          }
        }
      }
      requestAnimationFrame(frame);
    };
    requestAnimationFrame(frame);
    window.history.pushState(null, "", path);
    window.dispatchEvent(new PopStateEvent("popstate"));
  }, viewPath({ name: "session", id: LONG_TURN_SESSION_ID }));
  await expect.poll(() => page.evaluate(() =>
    (window as unknown as { __openingMeasurement: { interactiveMs: number } }).__openingMeasurement.interactiveMs,
  ), { timeout: 15_000 }).toBeGreaterThan(0);
  const measured = await page.evaluate(() =>
    (window as unknown as { __openingMeasurement: { interactiveMs: number; firstVisibleKey: string; frames: string[]; longTasks: number[] } }).__openingMeasurement);
  const openingRequests = requests.filter(url => new URL(url).searchParams.get("opening") === "current-turn");
  const report = { rate, events: 10_503, toolSteps: 1_500, ...measured,
    requestCount: requests.length, openingRequestCount: openingRequests.length,
    longestTaskMs: Math.max(0, ...measured.longTasks) };
  await info.attach(`opening-${rate}x.json`, { body: JSON.stringify(report, null, 2), contentType: "application/json" });
  // Save before asserting so running against a reference checkout retains its failing baseline.
  if (evidenceDir) {
    mkdirSync(evidenceDir, { recursive: true });
    writeFileSync(join(evidenceDir, `opening-${rate}x.json`), JSON.stringify(report, null, 2));
    await page.screenshot({ path: join(evidenceDir, `opening-${rate}x-desktop.png`) });
  }
  expect(report.firstVisibleKey).toBe(`item:user_message:${LONG_TURN_START_SEQ}`);
  expect(report.interactiveMs).toBeLessThan(1_000);
  expect(report.longestTaskMs).toBeLessThanOrEqual(200);
  expect(report.requestCount).toBeLessThanOrEqual(2);
  expect(report.openingRequestCount).toBe(1);
  await expect(page.getByText(LONG_TURN_PROMPT, { exact: true })).toBeInViewport();
  await expect(page.locator(".detail-scroll")).toHaveAttribute("data-follow-tail-state", "paused");
  await expect(page.getByRole("button", { name: "Load Later Activity", exact: true })).toBeVisible();
  await page.getByRole("button", { name: "Load Later Activity", exact: true }).click();
  await expect.poll(() => requests.filter(url => new URL(url).searchParams.has("after")).length).toBe(1);
  await expect(page.getByText(LONG_TURN_PROMPT, { exact: true })).toBeInViewport();
  await cdp.send("Emulation.setCPUThrottlingRate", { rate: 1 });
});

test("the turn-start reader preserves its opening position across viewport and theme variants", async ({ page }) => {
  for (const width of [1280, 390]) for (const theme of ["light", "dark"]) {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 900 });
    await signIn(page);
    await page.evaluate(theme => localStorage.setItem("wollipog.theme", theme), theme);
    await page.reload();
    await expect(page.getByText("Opening Benchmark Ready").first()).toBeVisible();
    await page.evaluate(path => {
      window.history.pushState(null, "", path);
      window.dispatchEvent(new PopStateEvent("popstate"));
    }, viewPath({ name: "session", id: LONG_TURN_SESSION_ID }));
    await expect(page.getByText(LONG_TURN_PROMPT, { exact: true })).toBeInViewport();
    await expect(page.locator(".detail-scroll")).toHaveAttribute("data-follow-tail-state", "paused");
    if (evidenceDir) await page.screenshot({ path: join(evidenceDir, `after-${width}-${theme}.png`) });
    await page.getByRole("button", { name: "Load Later Activity", exact: true }).click();
    await expect(page.getByText(LONG_TURN_PROMPT, { exact: true })).toBeInViewport();
    if (evidenceDir) await page.screenshot({ path: join(evidenceDir, `later-${width}-${theme}.png`) });
  }
});

test("paced evidence of opening and loading later activity", async ({ browser }) => {
  test.skip(process.env.LONG_TURN_OPENING_RECORD_VIDEO !== "1" || !evidenceDir, "opt-in private evidence capture");
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 },
    recordVideo: { dir: join(scratch, "video"), size: { width: 1280, height: 900 } } });
  const page = await context.newPage();
  try {
    await signIn(page);
    await delay(2_000);
    await page.evaluate(path => {
      window.history.pushState(null, "", path);
      window.dispatchEvent(new PopStateEvent("popstate"));
    }, viewPath({ name: "session", id: LONG_TURN_SESSION_ID }));
    await expect(page.getByText(LONG_TURN_PROMPT, { exact: true })).toBeInViewport();
    await expect(page.locator(".detail-scroll")).toHaveAttribute("data-follow-tail-state", "paused");
    await delay(3_000);
    const later = page.getByRole("button", { name: "Load Later Activity", exact: true });
    await later.focus();
    await delay(1_500);
    const response = page.waitForResponse(response => new URL(response.url()).pathname ===
      `/api/sessions/${LONG_TURN_SESSION_ID}/events` && new URL(response.url()).searchParams.has("after"));
    await later.click();
    await response;
    await expect(later).toBeEnabled();
    await expect(page.getByText(LONG_TURN_PROMPT, { exact: true })).toBeInViewport();
    await delay(4_000);
    const jump = page.getByRole("button", { name: "Jump to Latest", exact: true });
    await jump.focus();
    await delay(1_500);
    await jump.click();
    await expect(page.locator("[data-later-activity-gap]")).toHaveCount(0);
    await expect(page.locator(".detail-scroll")).toHaveAttribute("data-follow-tail-state", "following");
    await delay(4_000);
  } finally {
    await context.close();
  }
  mkdirSync(evidenceDir!, { recursive: true });
  copyFileSync(await page.video()!.path(), join(evidenceDir!, "opening-and-load-later.webm"));
});


for (const rate of [1, 4]) test(`an incomplete cache opens its real authoritative turn at ${rate}x CPU`, async ({ page }, info) => {
  await page.setViewportSize({ width: 1280, height: 900 });
  await signIn(page);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Emulation.setCPUThrottlingRate", { rate });
  const diagnosticContext = coldOpeningEnvironment(page, info, rate);
  console.info(`Cold Opening Environment Diagnostic: ${JSON.stringify(diagnosticContext)}`);
  try {
    const requests: string[] = [];
    page.on("request", request => {
      const path = new URL(request.url()).pathname;
      if (path === `/api/sessions/${COLD_SESSION_ID}/events`) requests.push(request.url());
    });
    await page.evaluate(path => {
      const state = { started: performance.now(), interactiveMs: 0, firstVisibleKey: "", longTasks: [] as number[],
        longTaskDetails: [] as Array<{ startTime: number; duration: number }>, longAnimationFrames: [] as Record<string, unknown>[],
        animationFrameSupported: PerformanceObserver.supportedEntryTypes.includes("long-animation-frame") };
      (window as unknown as { __coldOpening: typeof state }).__coldOpening = state;
      const observer = new PerformanceObserver(list => {
        for (const entry of list.getEntries()) if (entry.startTime >= state.started) {
          state.longTasks.push(entry.duration);
          // Retain the worst tasks, not just the first eight: never lose the failing task.
          state.longTaskDetails.push({ startTime: entry.startTime, duration: entry.duration });
          state.longTaskDetails.sort((a, b) => b.duration - a.duration);
          state.longTaskDetails.length = Math.min(8, state.longTaskDetails.length);
        }
      });
      observer.observe({ type: "longtask", buffered: true });
      // Keep the existing budget intact; retain the task's frame/script attribution when available
      // so a CI-only miss can be investigated without losing the diagnostic attachment with the VM.
      const recordFrames = (entries: PerformanceEntry[]) => {
        // A frame can start before navigation and still contain the entire slow task.
        for (const entry of entries) if (entry.startTime + entry.duration > state.started &&
          (!state.interactiveMs || entry.startTime <= state.started + state.interactiveMs)) {
          const frame = entry.toJSON();
          if (Array.isArray(frame.scripts)) frame.scripts = frame.scripts.sort((a: { duration: number }, b: { duration: number }) => b.duration - a.duration).slice(0, 16);
          state.longAnimationFrames.push(frame);
          state.longAnimationFrames.sort((a, b) => Number(b.duration) - Number(a.duration));
          state.longAnimationFrames.length = Math.min(8, state.longAnimationFrames.length);
        }
      };
      const animationObserver = new PerformanceObserver(list => recordFrames(list.getEntries()));
      (window as unknown as { __stopColdOpeningFrames: () => void }).__stopColdOpeningFrames = () => {
        recordFrames(animationObserver.takeRecords());
        animationObserver.disconnect();
      };
      if (PerformanceObserver.supportedEntryTypes.includes("long-animation-frame")) {
        animationObserver.observe({ type: "long-animation-frame", buffered: true });
      }
      const frame = () => {
        const reader = document.querySelector<HTMLElement>(".detail-scroll");
        const ready = reader?.querySelector('[data-virtual-measurements="ready"]');
        const bounds = reader?.getBoundingClientRect();
        const row = ready && bounds ? [...ready.querySelectorAll<HTMLElement>("[data-virtual-row]")].find(row => {
          const rect = row.getBoundingClientRect();
          return rect.height > 0 && rect.bottom > bounds.top && rect.top < bounds.bottom;
        }) : undefined;
        if (row) state.firstVisibleKey ||= row.dataset.virtualKey!;
        const control = document.querySelector<HTMLButtonElement>("[data-later-activity-gap] button");
        if (row && control && !control.disabled && reader?.getAttribute("aria-busy") !== "true") {
          state.interactiveMs = performance.now() - state.started;
          // Preserve the task cutoff. Frame attribution arrives after rendering; collect
          // it until the result is read, filtering frames to the opening interval above.
          requestAnimationFrame(() => observer.disconnect());
          return;
        }
        requestAnimationFrame(frame);
      };
      requestAnimationFrame(frame);
      history.pushState(null, "", path);
      dispatchEvent(new PopStateEvent("popstate"));
    }, viewPath({ name: "session", id: COLD_SESSION_ID }));
    if (process.env.LONG_TURN_OPENING_BASELINE === "1") {
      await delay(2_000);
      if (evidenceDir) await page.screenshot({ path: join(evidenceDir, `cold-before-${rate}x.png`) });
    }
    await expect.poll(() => page.evaluate(() => (window as unknown as { __coldOpening: { interactiveMs: number } }).__coldOpening.interactiveMs),
      { timeout: 15_000 }).toBeGreaterThan(0);
    const measured = await page.evaluate(() => {
      (window as unknown as { __stopColdOpeningFrames: () => void }).__stopColdOpeningFrames();
      return (window as unknown as { __coldOpening: {
        interactiveMs: number; firstVisibleKey: string; longTasks: number[] } }).__coldOpening;
    });
    console.info(`Cold Opening Window Diagnostic: ${JSON.stringify(coldOpeningDiagnostic({ ...measured, longestTaskMs: Math.max(0, ...measured.longTasks), requestCount: requests.length }, diagnosticContext, "window"))}`);
    const opening = await page.request.get(`${base}/api/sessions/${COLD_SESSION_ID}/events?opening=current-turn&limit=200&eventEpoch=0`, { headers: { authorization: `Bearer ${token}` } });
    const body = await opening.json();
    const report = { rate, ...measured, longestTaskMs: Math.max(0, ...measured.longTasks),
      requestCount: requests.length, cacheComplete: body.cacheComplete, previewEvents: body.preview?.events.length ?? 0 };
    const diagnostic = coldOpeningDiagnostic(report, diagnosticContext, "result");
    console.info(`Cold Opening Diagnostic: ${JSON.stringify(diagnostic)}`);
    await info.attach(`cold-opening-${rate}x.json`, { body: JSON.stringify(diagnostic, null, 2), contentType: "application/json" });
    if (evidenceDir) {
      mkdirSync(evidenceDir, { recursive: true });
      writeFileSync(join(evidenceDir, `cold-opening-${rate}x.json`), JSON.stringify(diagnostic, null, 2));
      await page.screenshot({ path: join(evidenceDir, `cold-after-${rate}x.png`) });
    }
    expect(body.cacheComplete).toBe(false);
    expect(body.preview.events).toHaveLength(200);
    expect(report.firstVisibleKey).toBe(`item:user_message:${LONG_TURN_START_SEQ}`);
    expect(report.interactiveMs).toBeLessThan(1_000);
    expect(report.longestTaskMs,
      `Opening long-task budget exceeded (200 ms); CPU throttle ${rate}x; openingOffsetMs is relative to navigation. Attribution: ${JSON.stringify(diagnostic)}`,
    ).toBeLessThanOrEqual(200);
    expect(report.requestCount).toBeLessThanOrEqual(2);
    await expect(page.getByText(LONG_TURN_PROMPT, { exact: true })).toBeInViewport();
    await page.getByRole("button", { name: "Load Later Activity", exact: true }).click();
    await expect(page.getByRole("button", { name: "Load Later Activity", exact: true })).toBeEnabled();
    await expect(page.getByText(LONG_TURN_PROMPT, { exact: true })).toBeInViewport();
  } finally {
    await cdp.send("Emulation.setCPUThrottlingRate", { rate: 1 }).catch(() => {});
    await cdp.detach().catch(() => {});
  }
});

async function verifyColdBackgroundTurn(page: Page, paced = false) {
  await signIn(page);
  const before: number[] = [];
  page.on("request", request => {
    const url = new URL(request.url());
    if (url.pathname === `/api/sessions/${COLD_NAV_SESSION_ID}/history-preview` && url.searchParams.has("beforeSeq")) {
      before.push(Number(url.searchParams.get("beforeSeq")));
    }
  });
  await page.goto(`${base}${viewPath({ name: "session", id: COLD_NAV_SESSION_ID })}`);
  await expect(page.getByText("Synthetic navigation turn 3.", { exact: true })).toBeInViewport();
  if (paced) await delay(2_500);
  const pinned = page.getByRole("complementary", { name: "Pinned Summary" });
  if (!await pinned.isVisible()) await page.getByRole("button", { name: "Pinned Summary", exact: true }).click();
  const background = page.getByTitle("Open Background Work", { exact: true }).filter({ visible: true });
  if (paced) { await background.focus(); await delay(1_500); }
  await background.click();
  const viewTurn = page.getByRole("button", { name: "View Turn", exact: true });
  await expect(viewTurn).toBeVisible();
  if (paced) {
    mkdirSync(evidenceDir!, { recursive: true });
    await page.screenshot({ path: join(evidenceDir!, "navigation-before.png") });
    await delay(2_500);
    await viewTurn.focus();
    await delay(1_500);
  }
  await viewTurn.click();
  await expect(page.getByText(COLD_NAV_PROMPT, { exact: true })).toBeInViewport();
  await expect(page.locator('[data-virtual-key="item:user_message:1"]')).toHaveAttribute("data-virtual-target", "true");
  await expect(page.locator('[data-virtual-key="item:user_message:1"]')).toBeFocused();
  expect(before.length).toBeGreaterThan(1);
  expect(before[0]).toBe(803);
  expect(before.at(-1)).toBeLessThanOrEqual(203);
  expect(new Set(before).size).toBe(before.length);
  await expect(page.getByRole("button", { name: "Refresh Recent Activity", exact: true })).toBeVisible();
  const response = await page.request.get(`${base}/api/sessions/${COLD_NAV_SESSION_ID}/events?opening=current-turn&limit=200&eventEpoch=0`,
    { headers: { authorization: `Bearer ${token}` } });
  expect((await response.json()).cacheComplete).toBe(false);
  if (paced) {
    await page.screenshot({ path: join(evidenceDir!, "navigation-after.png") });
    await delay(4_500);
  }
}

test("cold Background Work View Turn pages to its private prompt and reveals it", async ({ page }) => {
  await verifyColdBackgroundTurn(page);
});

test("paced evidence of cold Background Work navigation across private pages", async ({ browser }) => {
  test.skip(!evidenceDir || process.env.LONG_TURN_OPENING_NAV_RECORD_VIDEO !== "1", "Opt-in paced evidence capture only.");
  const viewport = { width: Number(process.env.LONG_TURN_OPENING_NAV_WIDTH ?? 1280), height: 900 };
  const context = await browser.newContext({ viewport, colorScheme: process.env.LONG_TURN_OPENING_NAV_DARK === "1" ? "dark" : "light",
    recordVideo: { dir: join(evidenceDir!, "navigation-recordings"), size: viewport } });
  const page = await context.newPage();
  try { await verifyColdBackgroundTurn(page, true); } finally { await context.close(); }
  copyFileSync(await page.video()!.path(), join(evidenceDir!, "cold-background-navigation.webm"));
});

test("cold preview retries interrupted hydration and retains loaded pages without moving its visible prompt", async ({ page }) => {
  await signIn(page);
  await page.goto(`${base}${viewPath({ name: "session", id: COLD_SESSION_ID })}`);
  await expect(page.getByText(LONG_TURN_PROMPT, { exact: true })).toBeInViewport();
  await page.getByRole("button", { name: "Load Later Activity", exact: true }).click();
  await expect(page.getByRole("button", { name: "Load Later Activity", exact: true })).toBeEnabled();
  await expect(page.getByText(LONG_TURN_PROMPT, { exact: true })).toBeInViewport();
  const before = coldRunner!.ordinaryReadCount();
  expect(coldRunner!.interruptHydration()).toBeGreaterThan(0);
  // Observe a new ordinary request caused by preview polling, before any explicit opening HTTP
  // poll can mask a missing retry. Existing service admission joins and cursor-gates that work.
  await expect.poll(() => coldRunner!.ordinaryReadCount()).toBeGreaterThan(before);
  coldRunner!.releaseHydration();
  await expect.poll(async () => {
    const response = await page.request.get(`${base}/api/sessions/${COLD_SESSION_ID}/events?opening=current-turn&limit=200&eventEpoch=0`, { headers: { authorization: `Bearer ${token}` } });
    return (await response.json()).cacheComplete;
  }).toBe(true);
  await expect(page.getByText(LONG_TURN_PROMPT, { exact: true })).toBeInViewport();
  await expect(page.locator(".detail-scroll")).toHaveAttribute("data-follow-tail-state", "paused");
  await expect(page.getByText("Recent activity is readable as a snapshot while full history loads. Refresh to check for new activity.", { exact: true })).toHaveCount(0);
  await expect(page.locator('[data-virtual-key="item:user_message:1504"]')).toBeInViewport();
  if (evidenceDir) await page.screenshot({ path: join(evidenceDir, "cold-hydrated-handoff.png") });
});

test("paced evidence of the cold reader paging and hydration handoff", async ({ browser }) => {
  test.skip(process.env.LONG_TURN_OPENING_COLD_RECORD_VIDEO !== "1" || !evidenceDir, "opt-in private evidence capture");
  const context = await browser.newContext({ viewport: { width: 1280, height: 900 },
    recordVideo: { dir: join(scratch, "cold-video"), size: { width: 1280, height: 900 } } });
  const page = await context.newPage();
  try {
    await signIn(page);
    await delay(2_000);
    await page.evaluate(path => { history.pushState(null, "", path); dispatchEvent(new PopStateEvent("popstate")); },
      viewPath({ name: "session", id: COLD_SESSION_ID }));
    await expect(page.getByText(LONG_TURN_PROMPT, { exact: true })).toBeInViewport();
    await expect(page.getByText("Recent activity is readable as a snapshot while full history loads. Refresh to check for new activity.", { exact: true })).toBeVisible();
    await delay(3_000);
    const later = page.getByRole("button", { name: "Load Later Activity", exact: true });
    await later.focus(); await delay(1_500); await later.click();
    await expect(later).toBeEnabled();
    await expect(page.getByText(LONG_TURN_PROMPT, { exact: true })).toBeInViewport();
    await delay(3_000);
    const jump = page.getByRole("button", { name: "Refresh Recent Activity", exact: true });
    await jump.focus(); await delay(1_500); await jump.click();
    await expect(page.locator("[data-later-activity-gap]")).toBeVisible();
    await expect(page.locator(".detail-scroll")).toHaveAttribute("data-follow-tail-state", "paused");
    await delay(3_000);
    coldRunner!.releaseHydration();
    await expect.poll(async () => {
      const response = await page.request.get(`${base}/api/sessions/${COLD_SESSION_ID}/events?opening=current-turn&limit=200&eventEpoch=0`,
        { headers: { authorization: `Bearer ${token}` } });
      return (await response.json()).cacheComplete;
    }).toBe(true);
    await expect(page.getByText("Recent activity is readable as a snapshot while full history loads. Refresh to check for new activity.", { exact: true })).toHaveCount(0);
    await expect(page.locator(".detail-scroll")).toHaveAttribute("data-follow-tail-state", "paused");
    await delay(4_000);
  } finally { await context.close(); }
  mkdirSync(evidenceDir!, { recursive: true });
  copyFileSync(await page.video()!.path(), join(evidenceDir!, "cold-paging-and-handoff.webm"));
});
