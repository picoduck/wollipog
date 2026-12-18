/** Project a silent historical read onto one criterion in closed-issue-audit.json.
 * No credentials, URLs, prompts, image bytes or detail from an error enter the checkpoint.
 * A selected-image receipt alone can never supply the auditor's observation. */
export function appendEvidenceCheck(criterion, target, summary, inspection = null, checkedAt = new Date().toISOString()) {
  if (target.kind !== "issue" && target.kind !== "pull_request") throw new Error("Use a repository-qualified target");
  const { kind, repository, number } = target;
  const available = summary?.kind === "summary" && summary.freshInspection === "not_performed" &&
    ["recorded", "ambiguous", "missing_record"].includes(summary.linkage) && Array.isArray(summary.revisions);
  const revisions = (available ? summary.revisions : []).map(revision => ({
    sourceSessionId: revision.sourceSessionId, occurrenceId: revision.occurrenceId,
    seriesDigest: revision.seriesDigest, resourceDigest: revision.resourceDigest,
    policyRevision: revision.policyRevision, decisionStatus: revision.decisionStatus,
    priorApproval: revision.priorApproval, resolvedAt: revision.resolvedAt, consumedAt: revision.consumedAt,
    evidence: revision.evidence.map(({ evidenceId, artifactId, sha256, integrity }) =>
      ({ evidenceId, artifactId, sha256, integrity })),
  }));
  let independentInspection = { status: "not_performed" };
  if (inspection) {
    const { occurrenceId, evidenceId, artifactId, sha256, finding } = inspection;
    if (summary?.linkage !== "recorded" || typeof finding !== "string" || !finding.trim() ||
        !artifactId || !revisions.some(r => r.occurrenceId === occurrenceId && r.evidence.some(item =>
          item.evidenceId === evidenceId && item.artifactId === artifactId && item.sha256 === sha256 && item.integrity === "verified"))) {
      throw new Error("An inspection needs a finding for one verified screenshot in the current summary");
    }
    independentInspection = { status: "inspected", occurrenceId, evidenceId, artifactId, sha256, finding };
  }
  const check = { checkedAt, target: { kind, repository, number }, scoped: available && summary.scoped === true,
    linkage: available ? summary.linkage : "unavailable", revisions, independentInspection };
  return { ...criterion, historicalEvidence: [...(criterion.historicalEvidence ?? []), check] };
}
