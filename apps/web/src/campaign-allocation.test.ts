import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import type { SessionView } from "@wollipog/protocol";
import { restartOfThisRun } from "./campaign-allocation.js";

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
