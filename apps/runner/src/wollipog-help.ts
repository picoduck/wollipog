import { hostAdminUsage } from "./host-admin-cli.js";
import { serviceUsage } from "./service-cli.js";
import { profileRootUsage } from "./provider-profile-root-cli.js";
import { browserPreflightHelp } from "./browser-preflight.js";

export interface HelpResponse {
  ok: boolean;
  text: string;
}

export function rootHelp(): string {
  return [
    "Wollipog CLI",
    "",
    "Usage: wollipog <command> [options]",
    "       wollipog help [topic]",
    "",
    "Common Workflows:",
    "  init                Generate .wollipog.json for the current repository without running tools",
    "  doctor              Check service and host health (alias for admin doctor)",
    "  update              Safely update services with verification and rollback (alias for service upgrade)",
    "  pair <command>      Create, list, revoke, or recover pairing credentials (aliases for admin commands)",
    "  service <command>   Install, inspect, restart, update, view logs for, or uninstall Linux services",
    "",
    "Command Groups:",
    "  session             Manage agent sessions",
    "  worktree            Create, attach, select, and discard session worktrees",
    "  branch create-temporary --request-id <id> --branch <name> --head <sha> [--json]",
    "  artifact            Attach an image file to a session without passing its bytes through the model",
    "  browser preflight   Check whether this command can reach a local app before a browser capture",
    "  automation          Propose, inspect, and create an automation with human approval",
    "  location-switch     Ask your person to continue a task in its repository's Project Location",
    "  decision            Request, read, consume, execute, reconcile, and withdraw typed workflow decisions",
    "  issue-closure       Request human approval and execute one campaign issue closure",
    "  campaign            Record and read an Orchestrator campaign's work ledger",
    "  pr                  Wait for a pull request's required checks or merge-queue outcome",
    "  review              Start or inspect a review session for your own pushed pull request",
    "  admin               Administer a control plane from its host",
    "  service             Manage a headless Linux systemd deployment",
    "  profile-root        Inspect managed profile roots; local human-confirmed Linux repair",
    "  help [topic]        Show root or topic-specific help",
    "",
    "Global Option: --version",
    "Root Help Options: --help, -h",
    "",
    "Examples:",
    "  wollipog service install",
    "  wollipog service status",
    "  wollipog doctor",
    "  wollipog init",
    "  wollipog issue-closure request --proposal '<json>' --json",
    "  wollipog issue-closure execute <occurrence-id> --digest <resource-digest> --json",
    "  wollipog update",
    "  wollipog pair create --name laptop --output ./laptop.pairing-url",
    "  wollipog pair list",
    "  wollipog pair revoke DEVICE_ID",
    "  wollipog service logs control-plane --follow",
    "  wollipog service restart runner",
    "  wollipog admin runner-credential rotate --runner RUNNER_ID --output ./runner.token",
    "  wollipog service uninstall  # preserves data by default",
    "",
    "Topics: init, doctor, update, pair, service, profile-root, admin, session, worktree, artifact, browser, automation, decision, campaign, pr, review",
    "Run `wollipog help <topic>` for complete commands and options. Help is always text; operational commands use --json for stable machine-readable output.",
  ].join("\n");
}

export function initHelp(): string {
  return [
    "Usage: wollipog init [--json]",
    "Generate .wollipog.json at the root of the current Git checkout.",
    "Detection reads bounded repository metadata only. It does not run detected tools, execute setup, stage files, or commit.",
    "An existing file, directory, or symbolic link is never overwritten.",
  ].join("\n");
}

export function sessionHelp(): string {
  return [
    "Usage: wollipog session <command> [options]",
    "  session list [--archived] [--json]",
    "  session get <session-id> [--json]",
    "  session events <session-id> [--after <seq> [--event-epoch <epoch>]] [--limit <count>] [--json]",
    "  session capabilities --runner <runner-id> --agent <agent-id> [--offset <count>] [--limit <count>] [--include-hidden] [--json]",
    "  session capabilities --runner <runner-id> --agent <agent-id> --model <exact-model-id> [--json]",
    "  session create --runner <runner-id> --agent <agent-id> [--workspace <workspace-id> | --path <path>]",
    "                 [--prompt <text>] [--title <title>] [--model <model>] [--effort <effort>] [--permission-mode <mode>] [--worktree]",
    "                 [--cost-budget <usd>] [--max-tool-calls <count>] [--max-child-sessions <count>]",
    "                 [--work-item <campaign-work-item-id>] [--provider-account <account-ref>] [--json]",
    "  session accounts --runner <runner-id> --agent <agent-id> [--workspace <workspace-id>] [--model <model>] [--json]",
    "  session prompt <session-id> <text> [--json]",
    "  session steering <session-id> [--json]",
    "  session steering-get <session-id> <submission-id> [--json]",
    "  session resolve-steering <session-id> <submission-id> <queue_again|dismiss> [--json]",
    "  session handoff-result <session-id> --revision <result-revision> [--json]",
    "  session wait <session-id> [--for <state,...>] [--timeout <ms>] [--interval <ms>] [--full] [--json]",
    "  session stop <session-id> [--json]",
    "  session stop-job <session-id> <job-id> [--json]",
    "  session release-hold <session-id> <hold-id> [--json]",
    "  session restart <session-id> [--json]",
    "  session archive <session-id> [--json]",
    "  session guardrails <session-id> [--cost-budget <usd>] [--max-tool-calls <count>]",
    "                     [--max-child-sessions <count>] [--json]",
    "Options: --url <control-plane-origin>, --token-file <credential-file>.",
    "session wait --for defaults to input_required,completed,failed,stopped and accepts queued, starting, running, input_required, idle, completed, failed, and stopped; any other state is refused at once. --timeout defaults to 60000, up to 3600000. It prints outcome \"reached\" or, when the timeout elapses first, outcome \"timeout\" with a compact last-read status (id, status, attentionRevision, pendingRequestCount, lastActivityAt); --full returns the full metadata instead. Exit status: 0 reached; 124 timeout; 1 unknown state, missing session, or control-plane failure.",
    "session events without --after returns the newest events. With --after it pages forward from that seq; pass the returned lastSeq as the next --after, and eventEpoch as --event-epoch, while hasMore is true.",
    "For uncertain steering delivery, inspect the exact submission before resolving it. A pending resolution is not confirmed; read it before retrying the identical action. These commands use the same descendant scope as session prompt.",
  ].join("\n");
}

export function worktreeHelp(): string {
  return [
    "Usage: wollipog worktree <command> [options]",
    "  worktree create [--session <session-id>] --branch <name> [--base <ref> | --base-ref <ref>] [--json]",
    "  worktree attach [--session <session-id>] --path <absolute-path> [--json]",
    "  worktree select [--session <session-id>] --path <absolute-path> [--json]",
    "  worktree discard [--session <session-id>] --path <absolute-path> [--json]",
    "  worktree delete-refs [--path <absolute-path>] --ref <ref>=<expected-object-id> [--ref ...] [--json]",
    "Options: --url <control-plane-origin>, --token-file <credential-file>.",
    "An injected agent session defaults --session to itself. Use discard, not raw Git removal, for runner-owned worktrees; active retirement is durably deferred until provider exit and then replays on its own.",
    "delete-refs asks the runner to delete refs an isolated session cannot delete itself, because Git cannot take packed-refs.lock in its read-only shared Git directory: the worktree's CHERRY_PICK_HEAD, REVERT_HEAD and AUTO_MERGE, and refs/heads/<branch> or refs/remotes/<remote>/<branch> for a branch recorded for this session's worktrees. It acts only on the injected session and its selected worktree unless --path names another of its worktrees. Each --ref names the object id the ref holds now; a changed value deletes nothing. Only Linux runners with bubblewrap support it.",
  ].join("\n");
}

export function artifactHelp(): string {
  return [
    "Usage: wollipog artifact <command> [options]",
    "  artifact attach --file <path> [--name <display-name>] [--session <session-id>] [--json]",
    "Options: --url <control-plane-origin>, --token-file <credential-file>.",
    "Reads an image (PNG, JPEG, GIF, or WebP, up to 8 MiB) or video (MP4 or WebM, up to 32 MiB) and attaches it to the session. The media type is taken from the file's content, not its name.",
    "Prints only the artifactId, mediaType, sizeBytes, and sha256 — never the file's bytes. Images may be cited in ui_evidence_approval for Orchestrator review; video evidence is reviewed by a human.",
    "An injected agent session attaches to itself and cannot name another session. A relative --file is resolved against the current directory.",
  ].join("\n");
}

export function issueClosureHelp(): string {
  return `Usage: wollipog issue-closure <command>

Commands:
  request --proposal '<json>'                  Request exact human approval
  execute <occurrence-id> --digest <sha256>     Execute the approved action once

The proposal requires requestId, issue, reason (completed or not_planned), explanation,
evidence, and an optional exact comment. Repository and current work conflicts are derived
by the runner and control plane. Only an injected root Orchestrator with protocol v194+
may close a campaign-scoped issue. Approval expires after 30 minutes; changed evidence
requires renewed human review. Read issueClosureResult to verify completion. A refused
result wrote nothing; its refusal.reason and refusal.summary say why, and a new request is
needed. If the result is uncertain, inspect GitHub and never replay the action or substitute
a shell command.

Issue scope: issue-scope get [--epic <number> [--repository <owner/name>]]; issue-scope request --proposal <json>.
The scope is grouped by repository; a proposal may name issues in any of the campaign's
repositories, and one outside them is refused with repository_outside_boundary.
Tools: get_campaign_issue_scope, request_campaign_issue_scope_change, request_github_issue_closure, close_github_issue; recover with decision get.
`;
}

export function campaignHelp(): string {
  return `Usage: wollipog campaign <command> [--json]

Commands:
  plan --input '<json>'                          Upsert work items by key: {items[], planComplete}
  update-item <work-item-id> --input '<json>'    Update fields, commitment, stage, blocker, handoff, or endAttempt
  deliver <work-item-id> --input '<json>'        Record delivery from checked evidence (protocol v275+):
                                                 {pullRequests?, report?: {childSessionId,
                                                 reportEventSeq}, note?}
  assign <work-item-id> <child-session-id>       Record that a descendant now works on the item
  adjudicate <recommendation-id> --input '<json>'
                                                 Record {disposition, reason, resultingWorkItemKey?,
                                                 resultingIssue?, publicationRequired?}
  allocate --input '<json>'                      Reserve a managed worker's allowance (protocol v218+)
  work-items [--item <id>] [--state <state>] [--origin original|follow_up]
             [--sort queue|activity|elapsed|cost] [--limit <n>] [--cursor <cursor>]
             [--recommendations]                 Read the summary and one page or one item
  repository-addition request --input '<json>'  Ask the owner to add a Project Location's repository
                                                 (protocol v317+): {requestId, locationId, reason,
                                                 work: {kind: follow_up|work_item, id}}
  repository-addition get <occurrence-id>        Read the request and the owner's answer
  repository-addition execute <occurrence-id> --digest <resource-digest>
                                                 Carry out the exact Location the owner approved

Only an injected Orchestrator session with control plane protocol v196+ may use these. Every
record lands in the root campaign's ledger. Records grant no authority: they never dispatch,
publish, merge, or resolve a decision. Record delivery with verify_campaign_child and its
workItem, or with deliver when merged pull requests or an earlier exact report prove it; a
reported merged stage does not mark an item delivered. Hand an item whose next step belongs to a
person to them with update-item's handoff.

Tools: record_campaign_plan, update_campaign_work_item, assign_campaign_work_item,
record_campaign_work_item_delivery, adjudicate_campaign_recommendation, get_campaign_work_items,
request_campaign_repository_addition, get_campaign_repository_addition, execute_campaign_repository_addition.
A repository addition is always the campaign owner's decision; records and reasons never add one.
`;
}

export function decisionHelp(): string {
  return [
    "Usage: wollipog decision <command> [options]",
    "  decision request --request-id <id> --resource-key <key> --snapshot <json> [--body-file <path>] [--owner-rule-source <path> --owner-rule-quote <text>] [--json]",
    "  decision get <occurrence-id> [--session <id>] [--json]",
    "  decision list [--session <id>] [--limit <1-100>] [--cursor <occurrence-id>] [--json]",
    "  decision consume <occurrence-id> --snapshot <json> [--body-file <path>] [--action <json>] [--json]",
    "  decision reconcile <occurrence-id> --snapshot <json> [--external-merge] [--json]",
    "  decision execute <occurrence-id> --resource-digest <sha256> [--json]",
    "  decision owner-operation --slot <number> --nonce <number> [--plan <json> [--delegate <child-id>]] [--reconcile] [--json]",
    "Full Control roots on v440+ can relay an operator-configured slot to the owner. Use a fresh nonce. After approval use decision execute once. An uncertain result requires --reconcile with a fresh nonce after one minute. Reconciliation runs no command.",
    "  decision retire <occurrence-id> --reason <text> [--session <id>] [--json]",
    "  decision withdraw <occurrence-id> --reason <text> [--session <id>] [--json]",
    "  decision ask-owner --request-id <id> --resource-key <key> --question <text> [--kind question|approval] --options <json-array> [--recommended <option-id>] [--material <text>] [--json]",
    "  decision hand-to-owner <occurrence-id> --reason <text> [--session <id>] [--json]",
    "Options: --url <control-plane-origin>, --token-file <credential-file>.",
    "Reads may target an accessible descendant with --session for an Orchestrator, and so may a withdrawal of a decision that Orchestrator owns; request, consume, execute, and reconcile remain self-scoped and refuse --session. Armed merges ejected from the queue can be retired with decision retire <occurrence> --reason <reason> [--session <child>], protocol v369; the server proves the approved head is open and not queued. Retirement removes authority and preserves later merge reconciliation. Tools: retire_workflow_decision, request_workflow_decision, get_workflow_decision, list_workflow_decisions, consume_workflow_decision, execute_workflow_decision, reconcile_workflow_decision, withdraw_workflow_decision.",
    "Execute has Wollipog perform one approved forge action itself through this session's forge login: a merged_branch_deletion naming pullRequest and headSha (compare-and-delete pinned to that head), or an armed GitHub pr_merge (the canonical pinned enqueue). Use it when your provider refuses the approved command; never retry that command another way. Read forgeAction for the outcome. Requires control plane protocol v284.",
    "For a CI rerun (control plane and runner v399+), request category ci_rerun with the GitHub repository, runId, headSha, attempt and optionally jobId, and resource key ci_rerun:<owner/repo lowercase>:<runId>:<attempt>. After approval, execute with the occurrence and resource digest. An uncertain rerun is never replayed.",
    "Release tag and publication decisions (v401+) bind a stable GitHub tag, exact commit and payload digest. Use release_tag or release_publish and the canonical key <category>:<owner/repo lowercase>:<tag>. Execute an approved occurrence with its resource digest. Never replay an uncertain release write.",
    "Descendant reads and lists require control plane v214. Follow nextCursor until absent. Older runners can use an updated CLI or GET /api/sessions/:id/workflow-decisions[/<occurrence-id>] against v214 where a session token is provisioned. Provider-isolated sessions have only a relay key: upgrade the runner/CLI instead of seeking a bearer token. Older control planes expose pending requests only through list_descendant_requests. A 404 or missing list entry never proves consumption.",
    "Pass the exact typed resourceSnapshot as a JSON object in --snapshot. For a pr_merge consume, pass the exact WorkflowDecisionAction JSON object in --action; other categories omit it. A pr_merge --action carries the canonical enqueue command byte-for-byte: GitHub is gh pr merge https://github.com/<owner>/<repo>/pull/<number> --squash --match-head-commit <approved-head>; a GitLab train merge is glab api --method POST projects/<percent-encoded-project-path>/merge_trains/merge_requests/<iid> --hostname <host> -f sha=<approved-head> -F squash=<bool>, and a direct merge is glab api --method PUT projects/<percent-encoded-project-path>/merge_requests/<iid>/merge --hostname <host> -f sha=<approved-head> -F squash=<bool> -F should_remove_source_branch=<bool>. A refused enqueue names the approved command in its error.",
    "For a follow_up_issue_publication, --body-file reads sanitizedBody from a UTF-8 file as its exact text, trailing newline included; leave sanitizedBody out of --snapshot. The request and get results carry storedBody {sha256, sizeBytes} of the body the control plane stored, to compare with sha256sum of your draft. A request whose stored body differs from its file exits 1 and names the decision to withdraw. storedBody is information only; execute still takes the occurrence id and the decision's resourceDigest.",
    "Reconcile only an already-successful, exactly armed pr_merge action after the approved head has merged. Use its original snapshot; reconciliation never runs the merge command and requires control plane protocol v153.",
    "Withdraw a pending or approved decision that was never consumed or armed when it is no longer needed. It approves and consumes nothing, records you and the reason, and the decision then reads revoked with withdrawal provenance. Withdrawal requires control plane protocol v269.",
    "When an installed skill or user-authored instruction keeps the gate for a person (for example, consent to a disputed scope change), request the exact typed decision anyway and name the rule with --owner-rule-source (the file) and --owner-rule-quote (the requirement, on one line). The decision stays the owner's unless the authenticated owner confirmed this exact personal instruction through request_owner_decision with ruleDelegation (v364). That campaign-scoped approval binds the exact source/quote and delegated categories; it excludes repository, installed-skill and Human Required rules. Report each rule set aside and its approval occurrence. Custom and unknown sources retain owner_kept. Requires control plane protocol v296. Never end a turn with such a gate only in prose.",
    "ask-owner is for a standalone session or a root Orchestrator (tool request_owner_decision; control plane protocol v281 for Full Control roots, v303 for Owner Questions, v412 for standalone sessions and Custom roots, v439 for one-action approvals). ask-owner gives the owner a decision with options as a JSON array of {optionId, label, description?}; only the owner can answer it, and their answer comes back to you. Use --kind question (an Owner Question) whenever the owner chooses between options, and for a design choice, clarification or preference: --options becomes optional suggestions, the owner may answer in their own words, the answer carries no action authority, and no scope or policy change revokes it. The default --kind approval is for one exact action with no typed category, answered Approve or Do Not Proceed: --options holds exactly one option naming that action, and two or more are refused; dedicated actions (PR merge, merged-branch deletion, issue publication, UI evidence, issue closure) continue to use their exact typed approvals. hand-to-owner is for a Full Control campaign's root Orchestrator (tool hand_workflow_decision_to_owner; control plane protocol v281) and gives the owner one pending Orchestrator-owned decision (pass --session for a child's); that is one way, and you can never resolve it afterwards.",
    "The control plane remains authoritative: it validates the category, policy owner, current resource snapshot, and one-shot consumption. This command cannot resolve its own decision.",
  ].join("\n");
}

export function pairHelp(): string {
  return [
    "Usage: wollipog pair <command> [options]",
    "  pair create --name <name> [--user <user-id>] [--origin <public-origin>] [--output <file>] [--json]",
    "  pair list [--json]",
    "  pair revoke <device-id> [--yes] [--json]",
    "  pair url [--json]",
    "Options: --url <loopback-origin>, --token-file <protected-local-credential>.",
    "Aliases: create/list/revoke delegate to admin device create/list/revoke; url delegates to admin pairing-url.",
    "`pair create` mints a new one-time device credential. `pair url` recovers the existing bootstrap pairing URL.",
    "One-time secrets print only to an interactive terminal or a new protected --output file.",
  ].join("\n");
}

export function updateHelp(): string {
  return [
    "Usage: wollipog update [--user | --system] [--release <vX.Y.Z>] [--force] [--yes] [--json]",
    "Alias for `wollipog service upgrade` with identical verification, confirmation, health checks, rollback, output, and exit codes.",
    "When an interrupted earlier attempt blocks staging, `wollipog service staging inspect` explains it and `wollipog service staging recover` preserves it with explicit authorization.",
  ].join("\n");
}

export function pullRequestHelp(): string {
  return [
    "Usage: wollipog pr wait <number|owner/name#number|url> [--repo <owner/name>] [--head <sha>]",
    "                        [--timeout <ms>] [--interval <ms>] [--any-failure] [--json]",
    "       wollipog pr park <owner/repo#number or URL> --head <SHA> [--repo <owner/repo>]",
    "Register a durable branch-CI or merge-queue wait, then end your turn. Requires a current session",
    "and compatible control plane. The outcome wakes you once; no merge authority is granted.",
    "Alias: pr wait <ref> --head <SHA> --park. Without --park, pr wait stays local and blocking.",
    "       wollipog pr closures <number|owner/name#number|url> [--repo <owner/name|gitlab-project>] [--intended <issue>]... [--json]",
    "       wollipog pr closures --file <description.md> [--repo <owner/name|gitlab-project>] [--intended <issue>]... [--json]",
    "Block until the pull request's required checks pass or fail, GitHub marks its merge-queue entry",
    "UNMERGEABLE or it leaves the queue, it merges or closes, its head moves, or the timeout expires.",
    "A failed merge-group check alone does not end the wait: GitHub may rebuild the group and merge it.",
    "queue_ejected also covers an entry GitHub removed before the call started: when the latest",
    "merge-queue event removed the current head and the pull request is still open, mergeQueueRemoval",
    "gives GitHub's reason (for example checks_timed_out, failed_checks, manual) and time. It never re-enqueues.",
    "It then prints one bounded summary: head SHA, each required check, merge-queue position and state,",
    "failed jobs with run links, and whether it merged. Nothing calls a model while it waits.",
    "Required checks come from the base branch's rulesets and branch protection. One GitHub has not",
    "reported yet is pending, never passing; a base with no required checks returns at once.",
    "It runs locally with this machine's `gh` login, reads only, and needs no control plane.",
    "A bare number uses the current directory's GitHub repository unless --repo is given.",
    "--head <sha> returns head_changed when the pull request no longer points at that commit.",
    "--timeout defaults to 240000 (4 minutes), up to 10800000. GitHub reads stop at the deadline.",
    "--interval defaults to 30000, 10000-600000.",
    "--any-failure also returns when a check outside the required set fails on the head.",
    "Transient GitHub errors retry with backoff. The summary reports transientErrorCount and forgeDegraded.",
    "A timeout carries the last complete observation, or observation: null if none was available.",
    "A GitLab merge request (its URL, or <gitlab-host>/group/project!<iid>, or a bare IID with",
    "--repo <gitlab-host>/group/project) is read with this machine's `glab` login instead. It returns when",
    "the head pipeline or merge-train pipeline finishes, it leaves the train, merges, closes, or its head",
    "moves. Only a successful pipeline passes; a skipped or manual one returns checks_blocked.",
    "GitLab reads can use up to 20 seconds beyond the polling deadline.",
    "Exit status: 0 checks_passed, merged, or no_required_checks; 3 checks_failed, checks_blocked,",
    "queue_failed, queue_ejected, closed, or head_changed; 124 timeout; 1 unrecoverable read error;",
    "2 usage.",
    "",
    "pr closures lists every issue merging a GitHub pull request would close: a closing keyword (close,",
    "fix or resolve, in any tense) directly before an issue reference in its description closes it even in",
    "a negated or hyphenated phrase such as \"does not close #N\" or \"auto-close #N\", and so does an issue",
    "linked on GitHub. Code spans, code blocks and HTML comments do not close. --file reads a draft",
    "description instead, before it is published. Pass each issue the merge should close with --intended",
    "(#N, owner/name#N, or an issue URL), and write \"Refs #N\" for one that must stay open. It reads locally",
    "with this machine's `gh` login, like pr wait. A GitHub pr_merge decision makes the same read and is",
    "refused unless its intendedClosures match.",
    "For a GitLab merge request (as for pr wait, or --file with --repo <gitlab-host>/group/project), it reads",
    "with `glab` and reports GitLab's default closing pattern on the description: close, fix, resolve or",
    "implement in any form, including \"closing\" and \"implements\", even negated, closes every reference in a",
    "list such as \"Closes #1, #2 and #3\", in code too. GitLab's own list of issues the merge request closes",
    "(which covers the title, commits and an instance's own closing pattern) is reported as well and decides",
    "where the two differ. --intended takes #N, group/project#N, <host>/group/project#N, or an issue URL.",
    "Exit status: 0 the closures are exactly the intended ones; 3 they differ (see undeclared and unmade);",
    "1 the forge or the file could not be read; 2 usage.",
  ].join("\n");
}

export function reviewHelp(): string {
  return [
    "Usage: wollipog review session <command> [options]",
    "  review session run --repo <owner/name|gitlab-host/group/project> --pr <number> --head <sha> --brief-file <path>",
    "                     [--full-reason <text>] [--recovery-occurrence-id <id>] [--json]",
    "  review session get <review-session-id> [--json]",
    "  review session list [--limit <1-100>] [--cursor <review-session-id>] [--json]",
    "  review session cancel <review-session-id> [--json]",
    "review session run starts a review session: the other model family as its own read-only session, launched by the runner outside this session's sandbox against the runner's checkout of the pull request's pushed head, loading none of the repository's settings, hooks, skills or MCP servers. It takes no session slot; on protocol 335+ each owned linked worktree can be reviewed without selecting it and different pull requests can be reviewed concurrently, with one active review per pull request. Older runners require selection and serial requests. Reviews of a pull request form a run: the first round reviews it in full, later rounds only the changes since the last valid round with its open findings (or in full with --full-reason), and a rebased head starts a new epoch that reviews the range-diff. Each epoch has at most 4 valid rounds and each round 2 counted attempts. Poll review session get until terminal is true; its verdict says whether the report met the review contract, and only a valid report's vote and findings count. Tools: request_review_session, get_review_session, list_review_sessions, cancel_review_session.",
  ].join("\n");
}

export function doctorHelp(): string {
  return [
    "Usage: wollipog doctor [--url <loopback-origin>] [--token-file <protected-local-credential>] [--json]",
    "Alias for `wollipog admin doctor`; it performs the same local safety checks and loopback-only diagnostics.",
  ].join("\n");
}

function helpForTopic(topic: string): string | null {
  switch (topic) {
    case "":
    case "help":
    case "root":
      return rootHelp();
    case "update":
      return updateHelp();
    case "init":
      return initHelp();
    case "pair":
      return pairHelp();
    case "doctor":
      return doctorHelp();
    case "service":
      return serviceUsage();
    case "profile-root":
      return `Usage: wollipog ${profileRootUsage}\nMetadata only; no credential reads. Linux repair requires local interactive confirmation for one fresh snapshot. macOS/Windows and uncertain ACLs require operator guidance. There is no --yes, remote repair or stored consent.`;
    case "admin":
      return hostAdminUsage();
    case "session":
    case "sessions":
      return sessionHelp();
    case "worktree":
    case "worktrees":
      return worktreeHelp();
    case "artifact":
    case "artifacts":
      return artifactHelp();
    case "browser":
      return browserPreflightHelp();
    case "issue-closure":
      return issueClosureHelp();
    case "automation":
      return "Usage: wollipog automation request --proposal '<json>' [--json]\n       wollipog automation get <occurrence-id> [--json]\n       wollipog automation execute <occurrence-id> --digest <resource-digest> [--json]\nNormal and Orchestrator sessions propose exact configurations for human approval. Request returns a pending decision; execute creates only the unchanged approved configuration. Reuse the same request/occurrence after an uncertain response. No automation administration or approval commands are exposed.";
    case "location-switch":
      return "Usage: wollipog location-switch request --request '<json>' [--json]\n       wollipog location-switch get <occurrence-id> [--json]\n       wollipog location-switch execute <occurrence-id> --digest <resource-digest> [--json]\nA regular session whose task belongs to another repository asks its person to continue in a verified Project Location of that repository. The request names requestId, repository, reason, handoff and optionally trigger (early, worktree_attach or review) and recoverBranch (an existing branch to continue on). Only the person approves, choosing Switch and Continue (this session moves, same machine), Start a New Session or Stay Here; execute carries out exactly the Location and action they chose. Orchestrators and child sessions are refused: they dispatch or report instead.";
    case "campaign":
      return campaignHelp();
    case "pr":
    case "pull-request":
      return pullRequestHelp();
    case "review":
    case "reviews":
      return reviewHelp();
    case "decision":
    case "decisions":
    case "workflow-decision":
    case "workflow-decisions":
      return decisionHelp();
    default:
      return null;
  }
}

/** Resolve explicit help without entering credential, control-plane, or service code. */
export function resolveHelp(args: string[]): HelpResponse | null {
  const helpCommand = args[0] === "help";
  const rootHelpFlag = args[0] === "--help" || args[0] === "-h";
  const helpAt = (index: number) => args[index] === "--help" || args[index] === "-h";
  const aliasHelpFlag = (["init", "update", "doctor"].includes(args[0] ?? "") && helpAt(1))
    || (args[0] === "pair" && (helpAt(1) || (["create", "list", "revoke", "url"].includes(args[1] ?? "") && helpAt(2))))
    || (args[0] === "browser" && args.slice(1).some((arg) => arg === "--help" || arg === "-h"))
    || (args[0] === "pr" && (helpAt(1) || (["wait", "closures"].includes(args[1] ?? "") && args.slice(2).some((arg) => arg === "--help" || arg === "-h"))));
  if (!helpCommand && !rootHelpFlag && !aliasHelpFlag) return null;

  const topic = helpCommand
    ? (args[1] && !args[1]!.startsWith("-") ? args[1]! : "")
    : (rootHelpFlag ? "" : args[0] ?? "");
  const text = helpForTopic(topic);
  return text
    ? { ok: true, text }
    : { ok: false, text: `Unknown help topic \`${topic}\`.\n\n${rootHelp()}` };
}

/**
 * Rewrite only the human-facing alias prefix. Every option and positional value after it remains
 * byte-for-byte identical and is parsed by the canonical implementation.
 */
export function expandCommandAlias(args: string[]): string[] {
  switch (args[0]) {
    case "update":
      return ["service", "upgrade", ...args.slice(1)];
    case "doctor":
      return ["admin", "doctor", ...args.slice(1)];
    case "pair":
      switch (args[1]) {
        case "create": return ["admin", "device", "create", ...args.slice(2)];
        case "list": return ["admin", "device", "list", ...args.slice(2)];
        case "revoke": return ["admin", "device", "revoke", ...args.slice(2)];
        case "url": return ["admin", "pairing-url", ...args.slice(2)];
        default: return args;
      }
    default:
      return args;
  }
}
