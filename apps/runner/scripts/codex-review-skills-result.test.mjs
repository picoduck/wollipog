import assert from "node:assert/strict";
import { test } from "node:test";
import { CANARIES, SKILL_NAMES, reviewSkillsResult } from "./codex-review-skills-probe.mjs";
import { collectResult, markdown } from "../../../scripts/codex-assumptions.mjs";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "@wollipog/test-support/bounded-child-process";

test("a symlink invocation cannot silently succeed without running the probe", { skip: process.platform === "win32" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "review-skills-entry-"));
  try {
    const entry = join(dir, "probe.mjs");
    symlinkSync(fileURLToPath(new URL("./codex-review-skills-probe.mjs", import.meta.url)), entry);
    const result = spawnSync(process.execPath, ["--import", "tsx", entry], {
      env: { PATH: process.env.PATH, CODEX_BIN: join(dir, "missing-codex") },
      encoding: "utf8", timeout: 10000,
    });
    assert.equal(result.error, undefined);
    assert.notEqual(result.status, 0, "a missing CLI must fail even through a symlink");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

function runs(compact = false) {
  const base = { turn: "end_turn", discoveryRequests: 2, skillsListError: null, filesIntact: true, readable: true, noDeveloperCanaries: true };
  return [
    { ...base, skillsList: '{"data":[{"skills":[]}]}', canariesInModelRequest: { agentsSkill: false, codexSkill: false, agentsMd: false }, skillNamesInModelRequest: [] },
    { ...base, skillsList: JSON.stringify(Object.values(CANARIES).slice(0, 2)), canariesInModelRequest: { agentsSkill: !compact, codexSkill: !compact, agentsMd: true }, skillNamesInModelRequest: [...SKILL_NAMES] },
  ];
}

test("full descriptions and compact skill discovery both provide a meaningful positive control", () => {
  assert.equal(reviewSkillsResult(runs()).status, "unchanged");
  assert.equal(reviewSkillsResult(runs(true)).status, "unchanged");
});

test("missing instruction, skill discovery or inventory never passes the control", () => {
  for (const mutate of [
    r => { r.canariesInModelRequest.agentsMd = false; },
    r => { r.skillNamesInModelRequest = [SKILL_NAMES[0]]; },
    r => { r.skillNamesInModelRequest = [SKILL_NAMES[1]]; },
    r => { r.skillsList = '[]'; },
    r => { r.skillsList = JSON.stringify([CANARIES.agentsSkill]); },
    r => { r.skillsList = JSON.stringify([CANARIES.codexSkill]); },
  ]) {
    const pair = runs(true); mutate(pair[1]);
    assert.equal(reviewSkillsResult(pair).detected, false);
    assert.equal(reviewSkillsResult(pair).status, "changed");
  }
});

test("review exclusion remains strict for every canary, skill name and developer injection", () => {
  for (const key of Object.keys(CANARIES)) {
    const pair = runs(); pair[0].canariesInModelRequest[key] = true;
    assert.equal(reviewSkillsResult(pair).status, "changed");
  }
  for (const mutate of [
    r => { r.skillsList = JSON.stringify(Object.values(CANARIES)); },
    r => { r.skillNamesInModelRequest = [SKILL_NAMES[0]]; },
    r => { r.noDeveloperCanaries = false; },
  ]) {
    const pair = runs(); mutate(pair[0]);
    assert.equal(reviewSkillsResult(pair).excluded, false);
    assert.equal(reviewSkillsResult(pair).status, "changed");
  }
});

test("incomplete measurements cannot establish a passing control or changed behavior", () => {
  for (const index of [0, 1]) for (const change of [
    { turn: 'TIMED OUT' }, { discoveryRequests: 1 }, { skillsList: null },
    { skillsListError: 'failed' }, { filesIntact: false }, { readable: false },
  ]) {
    const pair = runs(); Object.assign(pair[index], change);
    assert.equal(reviewSkillsResult(pair).status, "could not run");
  }
});

test("diagnostics retain the changed observation without retaining provider output or paths", () => {
  const pair = runs(true);
  pair[1].skillsList += ' private-path';
  pair[1].stderrTail = 'private diagnostic';
  const result = reviewSkillsResult(pair);
  assert.deepEqual(result.observations[1].canariesInModelRequest, { agentsSkill: false, codexSkill: false, agentsMd: true });
  assert.deepEqual(result.observations[1].canariesInCatalog, { agentsSkill: true, codexSkill: true, agentsMd: false });
  assert.deepEqual(result.observations[1].skillNamesInModelRequest, SKILL_NAMES);
  assert.doesNotMatch(JSON.stringify(result), /private-path|private diagnostic/);
  const { status, ...measurement } = result;
  const collected = collectResult({ id: "review-skills", minimum: 1, documentation: "old.md" }, {
    code: 0, stdout: JSON.stringify({ event: "codex_assumption", assumption: "review skills", status,
      observed: JSON.stringify(measurement), documentation: "old.md" }),
  });
  assert.deepEqual(JSON.parse(collected.assumptions[0].observed), measurement);
  assert.match(markdown({ results: [collected] }), /canariesInModelRequest.*agentsSkill.*false/);
  assert.doesNotMatch(JSON.stringify(collected), /private-path|private diagnostic/);
});
