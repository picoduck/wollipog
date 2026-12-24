import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { SessionView } from "@wollipog/protocol";
import { allocationLimits, allocationRequest, rangeText, restartOfThisRun, type AllocationSession } from "./campaign-allocation.js";

/** A used-up $30 allocation whose cost may go up to `maximum`. */
function usedUp(maximum: number, own: number | null, used = 30): AllocationSession {
  return { id: "root", campaignAllocation: { rootSessionId: "root", generation: "gen-1", revision: 1, cost: "allocated", toolCalls: "independent", reserved: true, exhausted: ["cost"] },
    orchestratorCampaign: { policyRevision: 1, budget: { state: "active", rootUsage: { costUsd: used, toolCalls: 0 }, rootAllocation: { sessionId: "root", costUsd: 30 },
      rootAllocationMaximum: { costUsd: maximum, toolCalls: null }, sessionLimits: { costBudgetUsd: own, maxToolCalls: null } } } } as unknown as AllocationSession;
}

test("a restart names the run it was chosen for only where a campaign allowance governs the session", () => {
  const campaignAllocation = { generation: "gen-1" } as SessionView["campaignAllocation"];
  assert.deepEqual(restartOfThisRun({ campaignAllocation }), { expectedCampaignGeneration: "gen-1" });
  assert.deepEqual(restartOfThisRun({ campaignAllocation }, { waitForProviderHome: true }),
    { waitForProviderHome: true, expectedCampaignGeneration: "gen-1" });
  assert.equal(restartOfThisRun({}), undefined, "an ordinary session restarts as before");
  assert.deepEqual(restartOfThisRun({}, { waitForProviderHome: true }), { waitForProviderHome: true });
});

test("every restart in the web app names its run, so none can follow another from the same view", () => {
  // One that omits it restarts whatever runs by then, a second launch in a recovered campaign.
  const src = dirname(fileURLToPath(import.meta.url));
  const calls = readdirSync(src, { recursive: true, encoding: "utf8" })
    .filter((file) => /\.tsx?$/u.test(file) && !/\.test\.tsx?$/u.test(file))
    .flatMap((file) => [...readFileSync(join(src, file), "utf8").matchAll(/\bapi\.restart\([^;]*;/gu)].map((match) => `${file}: ${match[0]}`));
  assert.ok(calls.length >= 6, "the scan finds the app's restart actions");
  assert.deepEqual(calls.filter((call) => !call.includes("restartOfThisRun(")), []);
});

test("the highest cost offered is one the server accepts, and it is offered whenever there is one", () => {
  const offered = (maximum: number, own: number | null, used?: number) => allocationLimits(usedUp(maximum, own, used))[0]!.range?.to ?? null;
  assert.equal(offered(59.129, null), 59.12, "whole cents while they leave a choice");
  assert.equal(offered(0.1 + 0.2 + 59.7 - 1e-14, null), 60, "float noise in a sum doesn't cost a cent");
  assert.equal(offered(30.009995, 30.009995), 30.009995, "never the cent above it");
  assert.equal(offered(30.0000005, 30.0000005), 30.0000005);
  assert.equal(offered(30, 30), null);
  assert.equal(offered(60 - 1e-10, 60 - 1e-10), 59.99, "the session's own limit has no tolerance");
  // Near and far from whole cents and micro-USD, against the server's two comparisons.
  for (let step = 1; step <= 4000; step += 1) {
    const maximum = 30 + step * 0.000_037_3 + (step % 7) * 1e-7;
    for (const own of [null, maximum]) {
      const limits = allocationLimits(usedUp(maximum, own)), to = limits[0]!.range?.to;
      assert.ok(to !== undefined && to > 30 && (own === null ? to <= maximum + 1e-9 : to <= own), `${to} for ${maximum}`);
      // The amount as shown is the amount accepted.
      const shown = /up to \$([\d.]+\d)\.$/u.exec(rangeText(limits[0]!))![1]!;
      assert.deepEqual(allocationRequest(limits, { cost: shown }, { generation: "gen-1", revision: 1, policyRevision: 1 }),
        { ok: true, request: { costUsd: to, basis: { generation: "gen-1", revision: 1, policyRevision: 1 } } });
    }
  }
});
