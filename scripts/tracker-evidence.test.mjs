import assert from "node:assert/strict";
import test from "node:test";
import { appendEvidenceCheck } from "./tracker-evidence.mjs";

test("tracker history preserves approval and integrity separately across runs, without treating delivery as inspection", () => {
  const target = { kind: "issue", repository: "example/project", number: 5199 };
  const image = { occurrenceId: "first", evidenceId: "view", artifactId: "a", sha256: "0".repeat(64) };
  const summary = { kind: "summary", linkage: "recorded", scoped: true, freshInspection: "not_performed",
    revisions: [{ occurrenceId: "first", priorApproval: false, evidence: [{ ...image, integrity: "verified" }] },
      { occurrenceId: "later", priorApproval: true, evidence: [{ ...image, artifactId: "b", integrity: "bytes_unavailable" }] }] };
  const criterion = appendEvidenceCheck({ status: "pending" }, target, summary);
  const first = criterion.historicalEvidence[0];
  assert.equal(first.revisions[0].priorApproval, false);
  assert.equal(first.revisions[1].priorApproval, true);
  assert.equal(first.revisions[1].evidence[0].integrity, "bytes_unavailable");
  assert.equal(first.independentInspection.status, "not_performed");
  const delivery = { kind: "image", image, data: "private" };
  assert.throws(() => appendEvidenceCheck(criterion, target, summary, delivery));
  const finding = { ...image, finding: "The action is visible." };
  assert.throws(() => appendEvidenceCheck(criterion, target, summary, { ...finding, occurrenceId: "later" }));
  const inspected = appendEvidenceCheck(criterion, target, summary, finding);
  assert.equal(inspected.historicalEvidence[1].independentInspection.status, "inspected");
  const missing = appendEvidenceCheck(inspected, target, delivery);
  const latest = appendEvidenceCheck(missing, target, { ...summary, linkage: "ambiguous", revisions: [] });
  assert.deepEqual(latest.historicalEvidence.map(c => c.linkage), ["recorded", "recorded", "unavailable", "ambiguous"]);
  assert.equal(latest.historicalEvidence.at(-1).independentInspection.status, "not_performed");
  assert.doesNotMatch(JSON.stringify(latest), /private/);
  assert.equal(latest.status, "pending");
  assert.equal(criterion.historicalEvidence.length, 1);
});
