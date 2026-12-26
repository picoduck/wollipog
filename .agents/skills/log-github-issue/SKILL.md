---
name: log-github-issue
description: Investigate, draft, sanitize, approve, create, and verify GitHub issues for the Wollipog repository. Use when an agent is asked to report, log, file, create, or draft a bug report, feature request, regression, usability problem, documentation problem, or other GitHub issue for this repository.
---

# Log GitHub Issue

Create evidence-based issues that follow the repository's shared format. Keep GitHub publication as an explicit, reviewable action.

## Follow the Canonical Policy

1. Resolve the repository root with Git.
2. Read `.github/ISSUE_REPORTING.md` completely before drafting.
3. Treat that file and the matching issue form as the source of truth for content and section order.
4. Classify the finding with that file's Suspected Vulnerabilities section before drafting. If it may be a vulnerability, or you are unsure, do not open a public issue. Under a repository admin's account, file a draft repository advisory as that section describes. Under any other maintainer's account, or whenever a private route refuses you, hand the finding to the owner instead. An outside reporter uses the link in `SECURITY.md`.

## Investigate Before Drafting

1. Establish the reported behavior, desired outcome, and affected component.
2. Inspect relevant code, configuration, logs, tests, or runtime state when available.
3. Separate verified facts from inferences. Do not invent reproduction steps, versions, severity, or root causes.
4. Preserve evidence needed to make the report actionable, but sanitize it before including it.

## Check for Duplicates

1. Search both open and closed issues using distinctive terms from the behavior, component, and error text.
2. Inspect plausible matches rather than relying only on search-result titles.
3. If an existing issue covers the same problem, return that issue and summarize any materially new evidence. Do not create a duplicate unless the user explicitly chooses to do so after seeing the match.
4. Repeat the search immediately before creating, even for a previously approved or recovered draft — approval covers the payload, never the freshness of the tracker. Concurrent sessions publish the same content minutes apart; also scan the newest issues by title, since keyword search can lag just-created issues.

Use repository-resolved GitHub metadata and authenticated tooling such as `gh`; do not assume the owner or repository name from memory.

## Classify and Draft

1. Choose Bug Report for incorrect or regressed behavior and Feature Request for a new capability or intentional behavior change.
2. Write a concise, outcome-oriented title. Do not repeat the issue-form title prefix in the body.
3. Use the required heading order from `.github/ISSUE_REPORTING.md`.
4. Include only relevant, supported details. Prefer a short complete issue over empty boilerplate or speculation.
5. Express completion in testable acceptance criteria.

## Sanitize the Payload

Remove or generalize credentials, tokens, cookies, authorization headers, private prompts or transcripts, proprietary code, customer data, personal data, private repository names, usernames, home-directory paths, hostnames, device names, tailnet names, internal IP addresses, and non-public URLs.

Retain the shape of useful evidence with neutral placeholders such as `<user>`, `<host>`, `<private-path>`, or `<internal-url>`. Never publish a secret merely because the user supplied it in the conversation.

## Require Publication Approval

Before creating the issue, present the exact sanitized title, body, labels, and target repository.
A general request to create an issue establishes intent, not approval of unseen contents.
Choose the approval path defined in `.github/ISSUE_REPORTING.md`:

- **Standalone session created by a human:** that human's explicit approval of the exact unchanged
  draft authorizes publication, subject to applicable tool permissions. A subsequent "Publish the
  issue" approves the draft already presented. No controlling Orchestrator or Orchestrator workflow
  occurrence is required.
- **Session governed by an Orchestrator workflow:** use the required typed publication
  request/get/consume process. Read the exact occurrence's owner and authority; consume the approved
  unchanged snapshot immediately before publication. Ordinary chat cannot replace a required typed
  approval. Full Control delegation requires the canonical policy's server-confirmed authority and
  accepted follow-up lineage; include `recommendationId` in that request. Never approve a human-owned
  occurrence or reinterpret installed skills as changed by this repository policy.

Determine the applicable path from session context and metadata, not merely the availability of
workflow tools or a mode label. Do not create or require an Orchestrator for a standalone session,
or use the standalone path to bypass a gate that applies to a child session. A "no controlling
Orchestrator ancestor" response does not establish that a standalone session lacks human
authorization. Missing delegation authority retains human review within the applicable workflow;
it does not waive required typed gates. See `docs/agent-workflow.md` for campaign preflight and
delivery gates, including unresolved external human requirements.

Follow the Approval Preview Formatting rules in `.github/ISSUE_REPORTING.md`. In particular, never
wrap an issue body that may contain code fences in a fixed three-backtick fence.

Do not request approval again when the authorized reviewer has already approved the exact current
payload under the applicable approval path (and occurrence, when required). If the payload changes
materially after approval, show the changed version and request approval again. When the user asks
only for a draft, stop after providing the draft.

Publish only a draft that exists in your own conversation context. Files found on disk and issues already on the tracker are evidence of other work, not your drafts — a session that has lost its context must say so and stop rather than adopt what it finds. If asked to publish and no draft is present in the conversation, report that the drafting context appears to have been lost instead of reconstructing one silently or claiming the work is already done.

## Create and Verify

1. Create the issue only after approval, using authenticated GitHub tooling.
2. Pass the approved body through a file or structured API input; do not interpolate untrusted issue content into a shell command.
3. Capture the command or API result and confirm the created issue by reading it back from GitHub.
4. Verify the repository, title, body, labels, state, and URL.
5. Return the issue number and link. If creation or verification fails, report the failure accurately and do not claim the issue exists.
