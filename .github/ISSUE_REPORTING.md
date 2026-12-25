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

**Route for an agent under a maintainer's account:** hand the finding to the owner, as described
below. Do not use the link in `SECURITY.md`: GitHub answered a private report from a repository
admin's account with HTTP 403 ([#4685](https://github.com/picoduck/wollipog/issues/4685)).

### Hand the Finding to the Owner

Do this also whenever a private route refuses you or cannot be reached. Do not try again through
another account, token or endpoint, and do not ask for wider access.

The owner is the person whose account you are using. If they cannot decide for the repository, they
take the finding to the repository owner.

1. **Check who can read your session.** Everything you write goes into its history, including the
   contents of a file you save. If people other than the owner can read the session, for example
   because a team owns it, or if you cannot tell, never write the report from this session, even
   after the owner answers. Go to step 3 and ask the owner to have it written from a session that
   only they can read.
2. **Write the details down.** Include what `SECURITY.md` asks for and your reasons for the
   classification. Describe any credential you came across, but never include its value. Save them in
   a file that only the current user can read, outside every Git checkout, and give its path in the
   session. If an isolated session cannot save a lasting file there, write them as a message in the
   session, but not in its first answer, which session naming may send to another provider. In a
   first answer, go to step 3 and write them once the request is answered.
3. **File an open request.** Say that a private finding needs the owner's decision and which session
   holds it. Name the session that files the request too, and say that stopping, restarting or
   archiving that one cancels the request but not the finding. Leave out what was found: a request's
   text can appear in a notification, and under Full Control it is also sent to the
   [Decision Model](../docs/decision-model.md), which may run on another provider.

The file or message is where the details are kept until the owner acts. Until a report can be written,
the only record is the work already in the session's history. Do not share or export the session.

How to file the request depends on the session:

- **Standalone Wollipog session, or a root Orchestrator:** use `request_owner_decision` with
  `kind: "question"`.
- **Child of an Orchestrator:** use `request_workflow_decision` with category
  `implementation_question` and `kind: "question"`. If the Orchestrator receives it, the Orchestrator
  files its own owner request before it answers the child. If a person receives it instead, it has
  already reached the owner. Leave the finding out of follow-up recommendations, which are written to
  be published.
- **Outside Wollipog:** use the harness's structured question tool.
- **When the request is refused or there is no such tool:** end your turn by saying only that a
  private finding needs the owner's decision. A child's Orchestrator sees that and files the owner
  request. A Full Control root Orchestrator also records a handoff to a person on a new, unfinished
  work item, in the same neutral words plus a random reference. Campaign Status then shows it, but it
  may not send the owner a notice. So a standalone session or a root files the request again each time
  it runs, until one is accepted.

If a request is cancelled before the owner answers, the session that filed it files a new one, with a
new request ID, as soon as it runs again. If a child has ended, its Orchestrator files it. Do not
archive a session that holds an undecided finding, because an organization can choose to delete
archived history.

Until the owner decides, keep the finding out of issues, pull requests, commits, branch names,
comments and review briefs. That includes any hint that something was found. The owner's answer
decides how to handle the finding; it does not approve an issue. Publishing one still needs the
[Agent Publication Gate](#agent-publication-gate).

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
