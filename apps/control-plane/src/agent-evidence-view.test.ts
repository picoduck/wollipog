import assert from "node:assert/strict";
import { test } from "node:test";
import { withoutSignedEvidenceLinks } from "./agent-evidence-view.js";

// Made-up links; nothing fetches them (#1329).
const SIGNED = "https://evidence.example/a.png?X-Amz-Date=20260102T110000Z&X-Amz-Expires=60&X-Amz-Signature=made-up-secret";
const PLAIN = "https://evidence.example/b.png?v=2";

function card(sessionId: string, signed = SIGNED) {
  const resourceSnapshot = { category: "ui_evidence_approval", evidence: [
    { evidenceId: "signed", uri: signed, sha256: "a".repeat(64) },
    { evidenceId: "plain", uri: PLAIN, sha256: "b".repeat(64) },
    { evidenceId: "artifact", artifactId: "art_1", mediaType: "image/png", sha256: "c".repeat(64) },
  ] };
  const workflowDecision = { occurrenceId: "occ", sessionId, resourceDigest: "d".repeat(64), resourceSnapshot };
  return { requestId: "occ", kind: "workflow_decision", workflowDecision,
    context: { toolName: "Typed Workflow Decision", input: JSON.stringify(resourceSnapshot, null, 2) } };
}

test("another session's signed evidence link reaches an agent without its query, marked as redacted (#1329)", () => {
  const payload = { requests: [card("s_child")], session: { id: "s_child", pendingApproval: card("s_child") } };
  const before = structuredClone(payload);
  for (const viewer of ["s_parent", null]) {
    const seen = withoutSignedEvidenceLinks(payload, viewer);
    assert.doesNotMatch(JSON.stringify(seen), /made-up-secret|X-Amz/u);
    for (const request of [seen.requests[0]!, seen.session.pendingApproval]) {
      const { resourceDigest, resourceSnapshot } = request.workflowDecision;
      assert.equal(resourceDigest, "d".repeat(64), "the digest stays the stored one");
      assert.deepEqual(resourceSnapshot.evidence[0],
        { evidenceId: "signed", uri: "https://evidence.example/a.png?[redacted]", uriRedacted: true, sha256: "a".repeat(64) });
      assert.deepEqual(resourceSnapshot.evidence.slice(1), before.requests[0]!.workflowDecision.resourceSnapshot.evidence.slice(1));
      assert.equal((JSON.parse(request.context.input) as typeof resourceSnapshot).evidence[0]!.uri,
        "https://evidence.example/a.png?[redacted]");
    }
  }
  assert.deepEqual(payload, before, "the shared view a person reads is never changed");
});

test("the card's text copy is redacted whenever its snapshot is, however the link is written (#1329)", () => {
  for (const uri of ["https://evidence.example/a b.png?sig=made-up-secret", "https:evidence.example/a.png?sig=made-up-secret",
    "https:\\\\evidence.example\\a.png?sig=made-up-secret", "https://evidence.example/a.png?x=\"&sig=made-up-secret",
    "https://storage.googleapis.com/b/a.png?access_token=made-up-secret"]) {
    const seen = withoutSignedEvidenceLinks(card("s_child", uri), "s_parent");
    assert.doesNotMatch(JSON.stringify(seen), /made-up-secret/u, uri);
    assert.deepEqual(JSON.parse(seen.context.input), seen.workflowDecision.resourceSnapshot);
  }
});

test("a requester reads its own exact snapshot, whatever else is in the response (#1329)", () => {
  const payload = { requests: [card("s_child"), card("s_other")] };
  const seen = withoutSignedEvidenceLinks(payload, "s_child");
  assert.equal(seen.requests[0], payload.requests[0], "the same object, so nothing about it changed");
  assert.doesNotMatch(JSON.stringify(seen.requests[1]), /made-up-secret/u);
});

test("a bare snapshot is redacted, and a response without one is returned as it is (#1329)", () => {
  const { resourceSnapshot } = card("s_child").workflowDecision;
  assert.doesNotMatch(JSON.stringify(withoutSignedEvidenceLinks({ resource: resourceSnapshot }, "s_child")), /made-up-secret/u);
  const unrelated = { events: [{ text: SIGNED }], workflowDecision: { sessionId: "s_x", resourceSnapshot: { category: "pr_merge" } },
    context: { input: SIGNED }, buffer: Buffer.from("x") };
  assert.equal(withoutSignedEvidenceLinks(unrelated, null), unrelated);
});
