# Historical UI Evidence

`read_historical_ui_evidence` is a read-only MCP tool for an ordinary session or a campaign
participant. The original silent read needs protocol 432. On-demand access needs protocol
433 or later on the control plane, requesting runner and owner's web client. Upgrading
creates no access. Ordinary sessions default to **Ask Every Time**.

## Opting In After Deployment

Standing verification requires version 434 or later on the control plane, owner's web client
and receiving runner. Existing schedules and new sessions start with **Ask Every Time**.
No upgrade, campaign role, old approval or scheduled launch creates permission.

1. For an ordinary session or a campaign, check **Options** before launch. Start the session,
   then open **Attach and Settings → Guardrails → Historical Evidence Access** before sending
   the audit prompt. This lets the owner review the actual recipient. Configure the campaign
   on its root. For a recurring audit, save a create-session or campaign automation with a
   specific supported model, then open **Rules and Limits → Historical Evidence Access**
   on its details page before the first scheduled run. Only the human author can set this.
2. Choose **Allow Within Scope**. Check the provider, exact model, machine, agent and audience.
   Select one source project (**No Project** means only unassigned sources) and enter an exact
   repository such as `example/project`. **Screenshots Only** includes whole revisions consisting
   of attached screenshot references. **All UI Evidence** also reports unsupported records.
   Neither sends images. Include archives explicitly if either the source or its controller
   was archived. Both must belong to the selected project and be visible to the recipient.
3. Leave **Child Access** at **No Children** unless new matching direct children should also
   verify evidence. The same owner, audience, placement, installation, model and account must
   match. Existing children, grandchildren and alternate targets receive no automatic access.
   Choose **Block Requests** to prevent separate on-demand requests under this grant. Otherwise
   the owner can still authorize individual out-of-scope selections or exact images in Inbox.
4. Choose **Save Access**. On a schedule, reopen the settings to check the next run. In
   **Run History → Run Details** compare the scheduled scope with current access. A snapshot
   states what was configured, not proof of a read. Only new scheduled runs can inherit.
   Edits, including pause and resume, require a fresh grant. Signed triggers and automations
   that prompt an existing session do not inherit schedule grants.
5. Use **Revoke Standing Access** to return to asking, or **Never Allow** to block reads and
   requests. Already delivered results cannot be recalled. The Inbox's session-wide **Never
   Allow** veto survives settings changes. A session or schedule change cannot replay a used,
   denied or revoked request. A stopped or replaced recipient needs new authority.

Use a silent issue or pull request read for unattended verification. A response with
`scoped: true` covers only the eligible subset. Session-id lookups cannot prove the repository
and need separate permission. No policy includes transcripts, arbitrary files, approval or
write access. Tracker reconciliation records the decision history, byte checks and a separate
inspection result in each criterion's `historicalEvidence` history. A scheduled audit never
prompts or requests images. See [Tracker Reconciliation](../.agents/skills/codebase-maintenance/jobs/tracker-reconciliation.md).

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
3. Only human GET and POST routes under `/api/historical-evidence-settings/{session|automation}/:id`
   preview and replace a policy. Save compares the preview digest under the write lock.
   The scheduler pins the generation at claim time and the control plane records direct
   inheritance during session creation. `readHistoricalEvidence` checks the live generation,
   recipient, owner and scope at admission and again at delivery. Only eligible sources enter
   the ambiguity and size checks. Explicit requests resume by the original grant ID only.
4. The server rebuilds the plan before delivery and consumes a one-time grant with a conditional
   update. A lost response after consumption does not authorize replay. A refusal cannot tell
   an agent whether a private source exists. Keep prior approval, integrity and independent
   inspection separate in any tracker checkpoint.
