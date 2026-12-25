import { glob } from "node:fs/promises";
import { readFileSync } from "node:fs";

// Keep the original root command as the independent discovery oracle.
export const NODE_TEST_GLOBS = [
  "apps/**/src/**/*.test.ts", "apps/**/src/**/*.test.tsx",
  "apps/**/scripts/**/*.test.mjs", "packages/**/src/**/*.test.ts",
  "packages/**/src/**/*.test.tsx", "scripts/**/*.test.mjs",
];
export const profile = JSON.parse(readFileSync(new URL("../docs/ci-node-profile-2026-10-23.json", import.meta.url), "utf8"));
// Scheduling costs can be refreshed independently of the fast/remaining membership profile.
export const schedulingProfile = JSON.parse(readFileSync(new URL("../docs/ci-node-profile-shards-2026-12-25.json", import.meta.url), "utf8"));

export async function discoverNodeTests(cwd = process.cwd()) {
  const files = new Set();
  // Node 22.13 supports the single-pattern async glob API (arrays arrived later).
  for (const pattern of NODE_TEST_GLOBS) {
    // Match the native test CLI: dependency trees are never part of discovery.
    for await (const file of glob(pattern, { cwd, exclude: (name) => name === "node_modules" })) files.add(file.replaceAll("\\", "/"));
  }
  return [...files].sort();
}

export function planNodeTests(files, suite = "full") {
  if (!["full", "fast", "remaining"].includes(suite)) throw new Error(`Unknown Node suite: ${suite}`);
  const fast = new Set(profile.fastFiles);
  const costs = new Map(schedulingProfile.slowestFiles.map(({ file, durationMs }) => [file, durationMs]));
  return [...new Set(files)].filter((file) => suite === "full" || (suite === "fast" ? fast.has(file) : !fast.has(file)))
    .sort((a, b) => (costs.get(b) ?? 0) - (costs.get(a) ?? 0) || a.localeCompare(b, "en"));
}

// Balance measured work, not positions in the sorted plan: a single dominant file can outweigh
// several files on another shard. Unmeasured/new files have no trustworthy cost; deal those
// separately so they remain evenly spread as the inventory grows. Filtering the original plan
// preserves its scheduling order within each shard. Every planned file belongs to one shard.
export function shardNodeTests(files, shard) {
  const match = /^([1-9]\d*)\/([1-9]\d*)$/.exec(shard ?? "");
  if (!match || Number(match[1]) > Number(match[2])) throw new Error(`Invalid Node test shard: ${shard}`);
  const [index, total] = [Number(match[1]), Number(match[2])];
  const costs = new Map(schedulingProfile.slowestFiles.map(({ file, durationMs }) => [file, durationMs]));
  const loads = Array(total).fill(0);
  const assignments = new Map();
  const measured = files.filter((file) => costs.has(file))
    .sort((a, b) => costs.get(b) - costs.get(a) || a.localeCompare(b, "en"));
  for (const file of measured) {
    const target = loads.indexOf(Math.min(...loads));
    assignments.set(file, target);
    loads[target] += costs.get(file);
  }
  let unknown = 0;
  for (const file of files) if (!costs.has(file)) assignments.set(file, unknown++ % total);
  return files.filter((file) => assignments.get(file) === index - 1);
}

export function nodeTestInventory(files) {
  const fast = new Set(profile.fastFiles);
  return [...new Set(files)].sort().map((file) => ({ file, full: true, partition: fast.has(file) ? "fast" : "remaining" }));
}
