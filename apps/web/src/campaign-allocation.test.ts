import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { SessionView } from "@wollipog/protocol";
import { allocationLimits, allocationRequest, campaignLimits, draftText, increaseTotals, needsIncrease, rangeText, restartOfThisRun, type AllocationSession } from "./campaign-allocation.js";

/** An Orchestrator that used `used` with `free` unreserved, as the server projects it: settled, or
 * still reserving an allocation of `held`. */
function usedUp(free: number, own: number | null, used = 30, held?: number): AllocationSession {
  const maximum = Math.min(own ?? Infinity, used + free + (held === undefined ? 0 : held - used));
  return { id: "root", campaignAllocation: { rootSessionId: "root", generation: "gen-1", revision: 1, cost: "allocated", toolCalls: "independent", reserved: held !== undefined, exhausted: ["cost"] },
    orchestratorCampaign: { policyRevision: 1, budget: { state: "active", rootUsage: { costUsd: used, toolCalls: 0 }, rootAllocation: { sessionId: "root", costUsd: held ?? used },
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
  const offered = (free: number, own: number | null = null, used?: number) => allocationLimits(usedUp(free, own, used))[0]!.range?.to ?? null;
  assert.equal(offered(29.129), 59.12, "whole cents while they leave a choice");
  assert.equal(offered(30 - 1e-13), 60, "float error in a sum doesn't cost a cent");
  assert.equal(offered(90 - 30 - 25.000000001), 64.99, "a real difference does, however small");
  assert.equal(offered(60, 30.009995), 30.009995, "never the cent above the session's own limit");
  for (const own of [30.0000005, 30.0000000014, 30.000000000002]) assert.equal(offered(60, own), own, "the exact limit where nothing rounder fits");
  assert.equal(offered(60, 60 - 1e-13), 59.99, "that limit has no tolerance");
  assert.equal(offered(60, 30), null);
  assert.equal(offered(90 - 50.1 - 39.9), null, "float error is not capacity");
  // Around every step the amount is rounded to, by differences on both sides of the server's tolerance.
  const basis = { generation: "gen-1", revision: 1, policyRevision: 1 };
  for (const used of [30, 12.345678, 0.1 + 0.2, 90 / 7]) {
    for (const step of [0, 1e-6, 0.004999, 0.005, 0.01, 1, 35, 59.7]) {
      for (const nudge of [0, 1e-12, 1e-11, 1.4e-9, 1e-9, 9.99e-10, 5e-10, 1e-7, 4.9e-7]) {
        for (const free of [step + nudge, step - nudge].filter((amount) => amount >= 0)) {
          for (const own of [null, used + free, used + free / 2]) {
            const session = usedUp(free, own, used), limits = allocationLimits(session), range = limits[0]!.range;
            const most = Math.min(own ?? Infinity, used + free), name = `${free} free, ${own} own, ${used} used`;
            if (!range) { assert.ok(most <= used + (own === most ? 0 : 1e-11), `${name}: a choice is hidden`); continue; }
            // The amount as shown is the one sent, and passes what `CampaignBudgetLedger.admit` compares.
            const shown = /up to \$([\d.]+\d)\.$/u.exec(rangeText(limits[0]!))![1]!;
            assert.deepEqual(allocationRequest(limits, { cost: shown }, basis), { ok: true, request: { costUsd: range.to, basis } }, name);
            assert.ok(range.to > used && (own === null || range.to <= own) && range.to - used <= free + 1e-9, `${name}: ${range.to} is refused`);
          }
        }
      }
    }
  }
});

test("the form opens with, shows and sends exact amounts, so an offered change is never dropped", () => {
  const basis = { generation: "gen-1", revision: 1, policyRevision: 1 };
  const send = (session: AllocationSession, cost?: string) => {
    const limits = allocationLimits(session);
    return allocationRequest(limits, { cost: cost ?? draftText(limits[0]!) }, basis);
  };
  for (const held of [30.0099999997, 30.01 - 5e-12, 90 / 7]) {
    const own = held === 90 / 7 ? 12.86 : 30.01, reserved = usedUp(60, own, 10, held), [limit] = allocationLimits(reserved);
    assert.equal(rangeText(limit!), `From $${held} to $${own}. It can't go lower while the Orchestrator's reservation is held.`);
    assert.deepEqual(send(reserved, String(own)), { ok: true, request: { costUsd: own, basis } });
    assert.deepEqual(send(reserved), { ok: true, request: null }, "the opening amount is the current one");
    assert.deepEqual(send(reserved, `${held}0`), { ok: true, request: null }, "however it is written");
    assert.equal(rangeText(allocationLimits(usedUp(60, own, held))[0]!), `More than the $${held} already used, up to $${own}.`);
  }
  assert.equal(rangeText(allocationLimits(usedUp(30, null, 0.1 + 0.2))[0]!), "More than the $0.30 already used, up to $30.30.",
    "a sum is shown without float error");
});

/** A settled, stopped Orchestrator that used $10 of $20 and 5 of 50 calls, in a campaign of `limitUsd`
 * and 100 calls whose other sessions used $30 and 10 calls and reserve `reservedUsd`. */
function campaign(limitUsd: number, reservedUsd: number, usedUsd = 30): AllocationSession {
  const actual = { costUsd: 10 + usedUsd, toolCalls: 15 };
  return { id: "root", campaignAllocation: { rootSessionId: "root", generation: "gen-1", revision: 1, cost: "allocated", toolCalls: "allocated", reserved: false, exhausted: [] },
    orchestratorCampaign: { policyRevision: 1, budget: { state: "active", authority: { costUsd: limitUsd, toolCalls: 100 }, actual, outstanding: { costUsd: reservedUsd, toolCalls: 0 },
      remaining: { costUsd: limitUsd - actual.costUsd - reservedUsd, toolCalls: 85 }, rootUsage: { costUsd: 10, toolCalls: 5 }, rootAllocation: { sessionId: "root", costUsd: 20, toolCalls: 50 },
      ceilingRevision: 0 } } } as unknown as AllocationSession;
}

test("the proposed campaign totals are the least that cover the allocation, in whole cents and never less than exact", () => {
  const cost = (session: AllocationSession, costUsd: number) => campaignLimits(session, { costUsd })[0]!;
  assert.equal(cost(campaign(60, 5), 200).proposed, 235);
  assert.equal(cost(campaign(60, 5, 30.001), 200).proposed, 235.01, "rounded up, never down");
  assert.equal(cost(campaign(60, 0.1, 0.2), 200).proposed, 200.3, "float error doesn't cost a cent");
  assert.equal(cost(campaign(60, 5), 25).proposed, 60, "a limit that already covers it stays");
  assert.equal(campaignLimits(campaign(60, 5), { toolCalls: 91 })[1]!.proposed, 101);
  const limits = campaignLimits(campaign(60, 5), { costUsd: 200 });
  assert.deepEqual(Object.values(increaseTotals(limits, { cost: "235", tool_calls: "100" })).map((entry) => entry.ok), [true, true]);
  for (const [text, error] of [["234.99", /at least \$235\.00/u], ["59", /at least the current \$60\.00/u], ["", /like 235/u], ["lots", /like 235/u]] as const) {
    const total = increaseTotals(limits, { cost: text, tool_calls: "100" }).cost!;
    assert.match(total.ok ? "" : total.error, error);
  }
});

test("an allocation the Orchestrator only keeps can need higher limits too, once others took its capacity", () => {
  assert.equal(needsIncrease(campaign(60, 5), { toolCalls: 60 }), false);
  assert.equal(needsIncrease(campaign(60, 15), { toolCalls: 60 }), true, "$20 no longer fits, so the server refuses the calls alone");
  assert.equal(needsIncrease(campaign(60, 15), { costUsd: 15, toolCalls: 60 }), false, "lowering it instead still works");
});
