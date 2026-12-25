# GitHub Issue Reporting

Use this policy for issues drafted by people or coding agents. The issue forms under
`.github/ISSUE_TEMPLATE` implement the same structure for GitHub's web interface.

## Before Drafting

1. Investigate enough to distinguish observed behavior from assumptions.
2. Search open and closed issues for the same behavior, component, and error text.
3. Use an existing issue when it already covers the problem. Add only genuinely new evidence.
4. Decide whether the finding may be a vulnerability. If it may be, stop drafting and follow
   [Suspected Vulnerabilities](#suspected-vulnerabilities); do not publish vulnerability details in
   a public issue.

## Suspected Vulnerabilities

If you are unsure at any step here, or a security finding fits neither class below, treat it as a
suspected vulnerability. The owner can make a private finding public later, but nobody can take back
a publication.

### Classify the Finding

Ask what the finding lets someone do that they could not already do.

- **Suspected vulnerability:** someone could gain access or control that they were not given, or
  disrupt someone else's Wollipog. For example, they could reach the control plane or a runner
  without authorization, read or use the credentials of another session, device or user, act beyond
  the permissions granted to an agent's process, tamper with an update, or take a control plane
  offline from outside.
- **Hardening gap:** both of these are true, and you can point to the code, documentation or test
  that shows each one:
  1. The finding only weakens a control that Wollipog does not claim is a complete boundary.
     [SECURITY.md](../SECURITY.md) lists worktrees, provider and platform sandboxes, containers and
     process job objects. A control that the documentation calls best effort also counts.
  2. The agent or person involved could already do the same thing with the permissions they were
     given.

The first condition is not enough alone. A way out of a sandbox is a suspected vulnerability when it
reaches something the agent was not already able to reach. Low severity, an easy fix or an unlikely
attack does not turn a suspected vulnerability into a hardening gap.

Report a hardening gap as an ordinary issue, through the same approval gate as any other. When you
ask for that approval, say that the finding is security-related, how it meets both conditions, and
what counts against them, so that the reviewer can still choose to keep it private.

**Worked example:** [#4031](https://github.com/picoduck/wollipog/issues/4031) was handled as a
hardening gap. A guard that checks the text of an agent's commands missed some ways of writing a
protected path. The owner chose a public issue because `SECURITY.md` does not claim that this guard
is a complete boundary, and because earlier gaps in it, such as
[#3322](https://github.com/picoduck/wollipog/issues/3322), were already public. It also meets both
conditions:

1. The guard is a [best-effort text check](../docs/agent-control.md#parameter-operators-in-the-hook-state-veto),
   not a sandbox.
2. The gap mattered mainly in sessions without operating system isolation. An agent there could
   already reach the same directory by running a script, which was a documented limit.

One fact counted the other way: for some sessions, that directory can hold credentials. If the agent
had not already been able to reach them, this would have been a suspected vulnerability. Keep a
similar finding private unless you can show the second condition for that exact case.

### Choose the Private Route

Outside reporters use the private reporting link in [SECURITY.md](../SECURITY.md). An agent working
for an outside reporter gives that person the report to submit.

An agent can tell whose account it is using with
`gh repo view picoduck/wollipog --json viewerPermission`. `ADMIN`, `MAINTAIN` or `WRITE` means a
maintainer's account. If the command fails, assume a maintainer's account.

**Route for an agent under a maintainer's account:** with `ADMIN`, file a draft repository advisory.
This was tried from a repository admin's account on 2026-12-25. It was not tried with `MAINTAIN` or
`WRITE`, so with those, or if you cannot tell, hand the finding to the owner. Do not use the link in
`SECURITY.md`: GitHub answered a private report from a repository admin's account with HTTP 403
([#4685](https://github.com/picoduck/wollipog/issues/4685)).

### File a Draft Advisory

Only the repository's admins and security managers, and people added to the draft, can read it. The
limits of your task and your harness's own approval prompts still apply. If your task rules out
writing to GitHub, such as a draft-only review, hand the finding to the owner instead.

1. **Write the details down** as step 1 of
   [Hand the Finding to the Owner](#hand-the-finding-to-the-owner) describes, in a file with this
   shape. If that step does not let you save a file, hand the finding to the owner instead.

   ```json
   {
     "summary": "<title>",
     "description": "<details>",
     "severity": "<low, medium, high or critical>",
     "vulnerabilities": [{ "package": { "ecosystem": "other", "name": "wollipog" } }]
   }
   ```

2. **Create the draft.** First look through the repository's advisories: if one already covers this
   finding, leave it unchanged and go to step 4. Otherwise send the file, and never put the details
   on the command line.

   ```bash
   gh api --method POST repos/picoduck/wollipog/security-advisories \
     --input <private-file> --jq '.ghsa_id, .state'
   ```

3. **Read it back** with
   `gh api repos/picoduck/wollipog/security-advisories/<ghsa-id> --jq .state` and confirm that it
   says `draft`. After an unclear response, look through the advisories again before another
   attempt, so that there is only one draft.
4. **Tell the owner.** Follow steps 2 to 4 of
   [Hand the Finding to the Owner](#hand-the-finding-to-the-owner), with the same neutral request.
5. **Leave it as a draft.** Publishing it, requesting a CVE, adding people and closing it are the
   owner's decisions.

### Hand the Finding to the Owner

Do this also whenever GitHub or your harness's permission check refuses a private route. Do not try
another account, token or endpoint, or ask for wider access. The owner is the person whose account
you are using. If they cannot decide for the repository, they take the finding to the repository
owner.

1. **Write the details down privately.** Include what `SECURITY.md` asks for and your reasons for the
   classification, but never the value of a credential. Save them in a file that only the current
   user can read, outside every Git checkout and every temporary directory, where it survives a
   restart. If that is impossible, write them as a message in the session, but never in its first
   answer, which session naming may send to another provider. The details stay there until the owner
   acts.

   Whatever you write or save also appears in the session's history. If people other than the owner
   may read the session, or you cannot tell, never write the report in it. Ask the owner to have it
   written from a session that only they can read.
2. **File an open request.** Say only that a private finding needs the owner's decision and which
   session holds it, because notifications and other models can receive the text.
   - Standalone Wollipog session or root Orchestrator: `request_owner_decision` with
     `kind: "question"`.
   - Child of an Orchestrator: `request_workflow_decision` with category `implementation_question`
     and `kind: "question"`. The Orchestrator files its own owner request before it answers.
   - Outside Wollipog: the harness's structured question tool.
3. **Keep a request open.** Stopping, restarting or archiving a session cancels the requests it filed.
   If a request is cancelled or cannot be filed, use the same neutral sentence to end your turn and in
   any handoff your workflow requires. File a new request, with a new request ID, when the session
   next runs. For a child, its Orchestrator files it. The owner may not be notified while no request
   is open.
4. **Keep the finding private until the owner decides.** Leave it, and any hint of it, out of issues,
   pull requests, commits, branch names, comments, review briefs and follow-up recommendations. Do
   not share, export or archive the session. The owner's answer does not approve an issue; publishing
   one still needs the [Agent Publication Gate](#agent-publication-gate).

## Public-Content Rules

An issue is public. Remove or generalize:

- Credentials, tokens, cookies, authorization headers, and secrets.
- Private prompts, transcripts, proprietary source code, private repository names, and customer data.
- Names, email addresses, usernames, and other personal information.
- Home-directory paths, hostnames, device names, tailnet names, internal IP addresses, and
  non-public URLs.

Use neutral placeholders such as `<user>`, `<host>`, `<private-path>`, and `<internal-url>` when the
shape of the evidence matters. Include only the smallest useful log or screenshot excerpt.

## Bug Report Format

Use these headings in order:

```markdown
## Problem

Summarize the user-visible failure and its impact.

## Reproduction Steps

1. Provide the smallest reliable sequence.

## Actual Behavior

Describe what was observed, including sanitized error text.

## Expected Behavior

Describe the intended outcome.

## Environment

Include the Wollipog version or commit and only relevant, sanitized platform details.

## Sanitized Evidence

Include minimal logs, screenshots, or code references. Omit this section when there is no evidence
beyond the reproduction.

## Acceptance Criteria

- State the externally verifiable conditions that demonstrate the problem is fixed.
```

Do not assert a root cause unless it has been verified. Mark a suspected cause as an inference and
include the evidence supporting it.

## Feature Request Format

Use these headings in order:

```markdown
## Problem

Describe the user or operator need and why the current behavior is insufficient.

## Proposed Behavior

Describe the desired outcome without prematurely constraining the implementation.

## Acceptance Criteria

- State the externally verifiable behavior required for completion.

## Alternatives Considered

Summarize meaningful alternatives and tradeoffs. Omit this section when none were evaluated.

## Security and Compatibility

Describe effects on credentials, authentication, networks, shells, filesystems, Git, providers,
stored data, upgrades, or mixed-version deployments. Write `None` when no boundary changes.
```

## Approval Preview Formatting

When an agent presents the exact issue payload for approval, it must preserve both the body text and
its Markdown structure:

- Do not enclose the body in a fixed-length fenced code block. Prefer presenting it as rendered
  Markdown under a clearly labeled **Body** section.
- When a literal-source fence is useful, choose an outer fence delimiter longer than every
  consecutive run of that delimiter character in the body. For example, use four backticks around
  a body containing triple-backtick code fences. Use the same delimiter for the opening and closing
  fence.
- Verify before requesting approval that headings, lists, and embedded code fences remain within
  the body preview. Presentation fencing must not escape, rewrite, or otherwise change the payload
  that will be published.

## Agent Publication Gate

Before an agent publishes an issue, it must show the exact sanitized repository, title, body, and
labels for approval. A general request to create an issue establishes intent, not approval of
unseen contents. Choose the approval path that applies to the session:

- **Standalone session created by a human:** present the exact public payload to that human.
  Their explicit approval of the unchanged draft authorizes publication, subject to applicable tool
  permissions. A subsequent "Publish the issue" approves the draft already presented. No
  controlling Orchestrator or Orchestrator workflow occurrence is required.
- **Session governed by an Orchestrator workflow:** use the required typed publication
  request/get/consume process. Respect the occurrence's actual owner and authority; ordinary chat
  cannot replace a required typed approval. Consume an approved unchanged payload immediately
  before publication. The Orchestrator must inspect the entire title, body, labels and repository
  before resolving. It cannot approve a human-owned occurrence.

Determine which path applies from session context and metadata, not merely the availability of
workflow tools or a mode label. Do not create or require an Orchestrator for a standalone session.
Conversely, do not use the standalone path to bypass a gate that applies to a child session.
A "no controlling Orchestrator ancestor" response does not establish that a standalone session
lacks human authorization.

Within an Orchestrator workflow, Custom retains the existing user approval requirement.
Full Control permits the authorized Orchestrator to review the exact public payload only when the
current server occurrence confirms eligible human-established issue authority for this repository and accepted,
deduplicated follow-up lineage. Include the recommendation identity in the typed publication
request. Read the effective owner and authority evaluation; a mode label, general intent, ledger
acceptance, or ordinary prompt is not approval. Missing authority, unsupported hosting versions,
Human Required rules, and unresolved external mandatory human instructions retain human review.
They do not waive required typed gates.

Delegation changes the eligible reviewer only. Under both approval paths, investigation, duplicate
checks immediately before creation, sanitization, public-content rules, preview formatting and
verification remain mandatory. Do not request approval again for an unchanged draft already
approved under the applicable path and, when required, the current occurrence.

Approval of an earlier draft does not cover material changes. After creation,
the agent must read the issue back, verify its contents, and return the issue link. It must never
claim that an issue was created when publication or verification failed.
