# Historical UI Evidence

`read_historical_ui_evidence` is a read-only MCP tool for an ordinary session or a campaign
participant. The original silent read needs protocol 432. On-demand access needs protocol
433 or later on the control plane, requesting runner and owner's web client. Upgrading
creates no access. Ordinary sessions default to **Ask Every Time**.

## Asking the Owner

First try a silent read with the target below. When a task needs owner permission, add an
explicit `access` object to the same tool call. Use a new request ID for a new operation.
Keep the purpose concise and free of secrets.

```json
{"target":{"kind":"issue","repository":"example/project","number":5199},"access":{"requestId":"audit-5199","purpose":"Check the archived layout review."}}
```

The current session owner opens **Historical Evidence** in the Sessions Inbox. If multiple
requests are waiting, select one and review the requester, purpose, source, recipient,
audience, expiry and **Requested Records**. Only the authorized human owner can decide,
including in Full Control. No grant gives more access than that person has.

- **Allow Once** permits the waiting read once, within 15 minutes of the original request.
- **Allow for This Session** also permits silent reads of that same selection until the
  session ends or 24 hours from the original request, whichever comes first. Open its active
  entry and use **Revoke Access** to stop further reads. Session grants do not pass to children.
- **Deny** suppresses further requests for that selection from the session, even with a new ID.
- **Never Allow** blocks all historical evidence reads and requests from that session and
  revokes its other live permissions. It applies to that session ID even across restarts.

The tool waits in place for up to 45 seconds per call. If it returns `pending`, repeat the
identical arguments promptly. A decision can arrive between calls. The request expires after
15 minutes without a decision. No task restart is needed. A lost response after disclosure
cannot be replayed. Do not change the ID or purpose to retry. A refusal is deliberately
generic. A pending result does not establish that the requested records exist.
The Inbox supports up to 64 live entries per owner in an organization, including up to 16
pending entries per session. When full, new requests fail closed.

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

1. Parse with `parseHistoricalEvidenceRead`. Only explicit requests pass through
   `requestHistoricalAccess`. The authenticated agent and the owner preview share
   `historicalRequester` and `historicalPlanForRequester` with `planHistoricalEvidence`.
   Keep the plan private. It contains the actual recipient, audiences,
   projects, source assignments, decision revisions and exact request. The active operating
   owner must have access and the entire receiving audience must fit both source audiences.
   Unresolved models and unsupported recipients fail closed. Image reads additionally require
   the audited image tool transport and compliance with applicable campaign disclosures.
2. Only the human routes at `/api/historical-evidence-access` and `/:id` list, preview and
   resolve these requests. They do not use the delegated workflow decision system. The
   server rebuilds the plan before granting access and compares the preview digest inside
   the transaction. Only the original session's exact retry can use a one-time grant.
   Stop, archive, termination and recipient or credential replacement retire live access.
3. For #5303, join the effective standing policy to `historicalEvidenceBlocked` and the
   request and read admission paths. Keep the explicit session veto. Evaluate standing
   policy again before delivery in `readHistoricalEvidence`. Restrict eligible sources before
   resolving ambiguity and building the plan. Recheck effective policy on every read. Never
   infer permission from ancestry, an automation run, a past approval or Full Control.
   Preserve the pending read's grant ID across retries. Never let a standing permission
   substitute for a consumed or denied request.
4. The server rebuilds the plan before delivery and consumes a one-time grant with a conditional
   update. A lost response after consumption does not authorize replay. A refusal cannot tell
   an agent whether a private source exists. Keep prior approval, integrity and independent
   inspection separate in any tracker checkpoint.
