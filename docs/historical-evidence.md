# Historical UI Evidence

`read_historical_ui_evidence` is a read-only MCP tool for an ordinary session or a campaign
participant. Both the control plane and the requesting runner need protocol 432 or later.
Upgrading creates no access. The foundation in #5301 has no grant writer or owner setting.
Until the permission flow or standing policy supplies a grant, requests are refused.

## Verification

Start with a summary. Use one repository-qualified issue, pull request or source session.

```json
{"target":{"kind":"issue","repository":"example/project","number":5199}}
```

For a pull request, use `"kind":"pull_request"` with its repository and number. To read
the session that submitted the decisions, use `{"target":{"kind":"session","sessionId":"s_example"}}`.
The server matches recorded campaign work item history with the assigned session, controller
and attempt interval at decision creation. A session lookup uses the submitting session directly.
Archive and worktree cleanup do not erase those links. Pending decisions stay on the live path.

- `linkage` reports `recorded`, `missing_record` or `ambiguous`. Only visible, unambiguous
  matches contribute revisions. An item with competing references of the requested kind,
  overlapping assignments, incomplete historical attribution or a damaged decision cannot
  establish coverage. A missing result makes no claim about private sources. Queries beyond
  128 visible decisions or 256 evidence references are refused without partial results.
- Each revision carries the source, occurrence, resource digest, decision status, authority,
  policy revision, times and `priorApproval`. Approved and consumed decisions count as prior
  approvals. `seriesDigest` groups a source's repeated resource key. The immutable revision
  is the approval snapshot. Historical evidence decisions do not pin a Git head, so do not
  infer a commit from ordering, the current PR head, a repeated filename or an evidence ID.
- Each evidence reference carries its recorded SHA-256 and an independent `integrity` result.
  The server reads retained Session screenshots and compares actual bytes to that digest.
  Missing or unrelated attachments give `missing_record`, expired or unreadable content gives
  `bytes_unavailable`, inconsistent hashes give `digest_mismatch`, and external links, video
  and unsupported formats cannot verify as screenshots. Older screenshots matching the source,
  artifact ID, digest and media type without an attachment purpose give `unsupported`. Their
  bytes stay closed because the attachment retention marker is absent. No URL is fetched.
  A verified image says nothing about what it shows.

## Selected Image

Keep the same target and add one `image` with the exact `occurrenceId`, `evidenceId`,
`artifactId` and `sha256` from a revision. This requires separate permission. The runner checks
the selection, length and digest again and returns the screenshot as MCP image content.
Both operations return `freshInspection: "not_performed"`. Record an independent finding only
after inspecting the actual image against the criterion. Neither result creates a live review
receipt, changes a workflow decision, renews retention or constitutes approval.

## Permission and Reconciliation Integration

The session credential targets itself at `POST /api/sessions/:id/historical-evidence/verify`
or `.../image`. The two audited routes keep target details in the request body. The existing
mutation audit records the caller, operation, time and outcome without storing that body or
any bytes. Owner credentials cannot act as the receiving runtime.

1. Parse with `parseHistoricalEvidenceRequest`. Use `planHistoricalEvidence` on the server
   for the owner preview. Keep the plan private. It contains the actual recipient, audiences,
   projects, source assignments, decision revisions and exact request. The active operating
   owner must have access and the entire receiving audience must fit both source audiences.
   Unresolved models and unsupported recipients fail closed. Image reads additionally require
   the audited image tool transport and compliance with applicable campaign disclosures.
2. #5302 can persist an exact authenticated owner decision in `historical_evidence_grants`
   after rebuilding and comparing the plan. Bind the requester, owner, canonical request
   digest, scope digest, expiry and one-time flag. The request digest only screens requests
   before lookup. The scope digest binds the complete plan. No client-supplied digest grants
   access. Revocation and lifecycle handling must invalidate outstanding grants.
3. #5303 should evaluate standing policy at the same admission and final authorization points
   in `readHistoricalEvidence`, including the pre-lookup screen. Restrict eligible sources before
   resolving ambiguity and building the plan. Recheck effective policy on every read. Never
   infer permission from ancestry, an automation run, a past approval or Full Control.
4. The server rebuilds the plan before delivery and consumes a one-time grant with a conditional
   update. A lost response after consumption does not authorize replay. A refusal cannot tell
   an agent whether a private source exists. Keep prior approval, integrity and independent
   inspection separate in any tracker checkpoint.
