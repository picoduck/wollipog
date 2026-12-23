# Managed Owner Operations

For dynamic plans and protected runner identities see [Runner SSH Administration](#runner-ssh-administration-protocol-445).

## Fixed Operations

This optional Linux control-plane feature requires protocol 440 on the root runner and
control plane. It is off by default. Enable it only on a trusted control-plane host
isolated from agent processes. It uses that host's dedicated SSH agent and network.
It never uses the worker's SSH configuration, secrets or environment.

## Operator Contract

An operator must verify the destination and its Ed25519 host key independently,
provision a restricted account with existing access, and protect the dedicated agent
socket at `/run/wollipog-owner-agent.sock` from workers. A successful prior login alone
does not establish the pin. Never provision a slot for a target or effect prohibited by
policy, including host enrollment, scheduled jobs, interactive login or general access
expansion. Keep one canonical DNS name per host across all entries. Remove a slot
to disable it. Never expose the control-plane environment to provider processes.

`WOLLIPOG_OWNER_OPERATIONS` is a trusted JSON array indexed from 1. Null slots are
disabled. Each entry binds the campaign boundary's exact `ownerId` and launch
`repository` to a lowercase DNS `host`, `account`, `hostKey`, `identityKey` and `kind`.
Both keys are the single base64 field of an OpenSSH **public** Ed25519 key.
The second identifies the only allowed identity in the dedicated agent. No passwords,
private keys, file paths, command text or free-form descriptions are accepted.

| Kind | Fixed Remote Command | Additional Fields |
| --- | --- | --- |
| `ssh_preflight` | `true` | None |
| `install_service` | `wollipog-service install SERVICE IDENTITY REVISION` | `service`, `serviceIdentity`, `revision` |
| `apply_policy` | `wollipog-service apply-policy SERVICE IDENTITY REVISION` | `service`, `serviceIdentity`, `revision` |

Writes require a separately provisioned, trusted remote helper. Its contract is to
accept only a pre-staged immutable revision (64 lowercase hex digest) for the named
service and existing service identity, check local policy, and return zero only for
verified completion. Installation has service-manager privileges and cannot grant
application access. Policy changes have application policy privileges and cannot
install services or enroll identities. The operator must retain the previous revision
for rollback. Keep writes disabled when these guarantees are unavailable.

## Campaign Flow

A child proposes a slot through its Orchestrator with an `implementation_question`
of kind `question`, for example “Can you submit operation slot 1 for owner review?”
The answer grants nothing. The root calls `request_owner_operation` or
`wollipog decision owner-operation --slot 1 --nonce 123`. Reuse a positive integer nonce
only to retrieve the same request. The control plane builds the complete approval
from the operator catalog. Ordinary questions and approvals retain credential screening.

Only the authenticated owner who established the boundary may approve. The root
keeps working and receives the decision. After approval, use `decision execute`
with the returned occurrence ID and `--resource-digest` within ten minutes of creation.
Never issue the displayed command yourself. Report the recorded `ownerOperationResult`
to the proposing child. Denial authorizes nothing. The approval permits one dispatch,
including when transport fails. No remote stdout or stderr reaches a session.
Expired pending cards and unused approvals are revoked automatically.

For uncertainty, check the decision again after one minute. If still uncertain,
request the same slot with `--reconcile` and a new nonce. The owner must verify that
execution has stopped and independently inspect host state and logs before confirming.
Execute that exact reconciliation decision to clear the hold. It runs no SSH command.
A new attempt always requires fresh approval. Holds survive restarts and Session
deletion and cover the host's preflight or both write types for the affected service.
The hold applies across campaigns, accounts and owners sharing that target. Only
the original owner can confirm reconciliation. Other owners see an unavailable
target and should check with the operator before submitting another request.
If a slot was disabled, its hold remains until the operator makes that target available
to the same owner again.

## Runner SSH Administration (Protocol 445)

A separate, opt-in slot runs on the campaign root's Linux runner. The control plane
needs no SSH identity or route to either host. An operator enables a destination
once, and the campaign owner decides each script and inspection scope in Wollipog.
A controller can be the root runner or a pinned jump host. In the latter case the
controller opens the connection to the private target and the runner authenticates
both hops. No agent forwarding, remote helper or pre-staged revision is needed.

### Set Up a Destination

Use a trusted runner whose agent socket and runner configuration are inaccessible
to all provider processes and workspaces. Do not enable this on a shared machine
where agents can read runner state, use the socket or control your SSH client.
Use an existing SSH agent with a public Ed25519 identity. Verify both Ed25519
host keys independently. Use the base64 field of each **public** key below.
Keep a single canonical host name per destination and avoid configuring overlapping
legacy service slots. The runner uses OpenSSH with a private configuration, so
copy host names, ports and users from the working connection explicitly.

On the runner set `WOLLIPOG_ADMINISTRATION` to this JSON object, substituting
the protected socket path and public identity. No private keys go in either setting.

```json
{"ownerId":"OWNER","repository":"team/repo","identityKey":"PUBLIC_IDENTITY","socket":"/run/user/1000/ssh-agent.socket"}
```

On the control plane add a slot like this to `WOLLIPOG_OWNER_OPERATIONS`.
Omit `jump` for direct access. The runner and both hosts must allow the same identity.

```json
[{
  "kind":"runner_ssh","ownerId":"OWNER","repository":"team/repo",
  "target":{
    "runnerId":"RUNNER","identityKey":"PUBLIC_IDENTITY",
    "host":"target.internal","port":22,"account":"worker","hostKey":"TARGET_PUBLIC_KEY",
    "jump":{"host":"controller.internal","port":22,"account":"worker","hostKey":"CONTROLLER_PUBLIC_KEY"},
    "service":"monitor","access":"inspect"
  }
}]
```

Start with `inspect`. This permits only the built-in OS, architecture and systemd
status checks for the named service. Use `script` only for a restricted remote
account with no elevation, credential access or login management privileges.
Use `sudo` only when intentionally enabling root scripts with noninteractive sudo.
The account and server enforce those restrictions. A shell script can use **all**
rights of its account and reach other services or machines accessible from there.
The service name restricts inspections only. Never enable script access where
remote policy, filesystem or network limits cannot be enforced on the host.
Only enable destinations permitted by governance. A matching SSH deny on the
runner or destination blocks dispatch. Never put secrets in a plan. The plan
goes through the campaign credential screen and is stored with the decision.

### Request and Execute

A child proposes its plan through its Orchestrator using an implementation
question. The root calls `request_owner_operation` with `slot`, a new positive
`nonce`, `plan` and optionally the direct child's session ID as `delegate`.
For example, to share three inspections with a child, use
`wollipog decision owner-operation --slot 1 --nonce 11 --delegate CHILD --plan '{"mode":"inspect","uses":3}'`.
Each inspection approval permits one to ten calls for ten minutes from request.
The owner can revoke unused authority in Campaign Status under SSH Approvals.

A reviewed plan is one ordered POSIX shell script with explicit checks. Use
printable ASCII and line feeds, at most 3,000 characters for the script, 1,200
for the optional configuration diff and 300 each for the four descriptions.
For example, this plan updates a file with an existing backup.

```json
{
  "mode":"script","sudo":false,
  "script":"test -f monitor.conf.bak\nprintf '%s\\n' active > monitor.conf\ngrep -qx active monitor.conf\necho verified",
  "diff":"-inactive\n+active",
  "effects":"Replace the monitoring mode in the remote home directory.",
  "risks":"The service may need a restart. A failed write could leave an empty file.",
  "verification":"Check the new line and emit verified on success.",
  "rollback":"Copy monitor.conf.bak over monitor.conf in a separately reviewed script."
}
```

Inspect every line in the approval, including privilege and access changes.
The descriptions and diff are the agent's claims. Only the exact script runs,
once, as standard input to the displayed command with a final newline.
Decline and request a revised plan if anything is unclear. The Orchestrator
receives the outcome and either executes or passes the occurrence ID and
digest to the named child for `execute_workflow_decision`. Both share the
same use count. Recheck the decision before retrying any interrupted call.

If the runner confirms that SSH never started, the result is `not_started`.
Check the runner grant, socket and expiry before requesting a fresh approval.
No reconciliation is required in this case. A child finishing ends its own
access. The Orchestrator can still use any remaining approved inspections.

The runner stops waiting after 45 seconds. A nonzero remote exit below 255
reports failure and may leave partial changes. Reinspect before proposing a repair.
Only exit status and up to 16 recognized complete lines per stream from the first
4 KiB return. Examples include `os=ubuntu`, `x86_64`, `active`, `enabled`,
`invalid`, `missing-dependency`, `verified` and `rolled-back`. These are
untrusted labels, never independent proof. A transport failure or unknown
outcome holds the host. Follow the reconciliation procedure above with
`--plan '{"mode":"inspect","uses":1}' --reconcile` and no delegate.

Run `bash scripts/test-runner-administration.sh` on Linux with Docker and
OpenSSH for a disposable integration test. It uses fresh keys, two SSH servers,
a private Docker network, an in-memory campaign, simulated owner decisions
and an in-process runner transport. It checks a real HTTP service over SSH,
including a broken configuration, repair, independent verification, removal
and refusal of a changed host key.

### Verify a Delegated Inspection in a Live Campaign

**Owner-run check for #5374.** The steps below require a separate decision by
the signed-in campaign owner. A test result, task assignment or PR approval
grants no SSH authority.

| Check | What it exercises | What it leaves unverified |
| --- | --- | --- |
| Linux transport regression below | Separate control-plane and runner processes, session HTTP routes, WebSocket dispatch, filtered reply and revocation during an inspection | Sessions and approval are fixture data. A local process replaces SSH. No provider or real owner participates. |
| Disposable Docker exercise above | SSH through a controller and the service lifecycle | The campaign uses a test transport and simulated decisions. |
| Live check below | Authenticated decision, automatic continuation, child execution and owner revocation on an existing test route | Pending until the owner records the observations. It covers fixed inspections only. |

Run the isolated regression from the repository root on Linux with
`node --import tsx --test apps/control-plane/src/runner-administration.integration.test.ts`.
It needs no account, SSH agent or remote target.

#### Prerequisites

Use a dedicated disposable target with a known OS, architecture and service
state. The owner must already have a Full Control campaign for the configured
repository, a running direct child, a protected Linux root runner and a matching
`inspect` slot as described above. Both runners and the control plane must
support protocol 445 or later. To verify the private route, use a target reachable
only through the approved jump host. If any prerequisite is missing, stop and
record the gap. Do not add credentials, change policy or switch to script access
to complete this check.

#### Procedure

1. **Owner** — In the campaign, instruct the Orchestrator to relay one child
   proposal for two fixed inspections, let the named child use it **once** and
   then wait for revocation. Reserve the second use. Neither session should
   execute a script, use a shell connection or request another approval.
2. **Child and Orchestrator** — The child sends the proposal as an implementation
   question to the root. The root calls `request_owner_operation` with the
   existing slot number, a fresh positive nonce, the child's session ID as
   `delegate` and `plan` equal to `{"mode":"inspect","uses":2}`. Record the
   returned `occurrenceId` and `resourceDigest` inside the campaign. Confirm the
   decision is pending and no inspection has started.
3. **Owner** — In the Wollipog Inbox, check the root, child, runner, account,
   destination, jump host, both host pins, identity fingerprint, command,
   service, use count and expiry against the approved test setup. Choose
   **Do Not Proceed** on any mismatch and stop. Only if you intend to
   authorize exactly that inspection, choose **Approve**.
4. **Orchestrator and child** — Wait for the decision notification without
   manually prompting or restarting the root. The root reads the occurrence
   with `get_workflow_decision`, checks for `approved` and the unchanged digest,
   and passes both identifiers to the named child. The child calls
   `execute_workflow_decision` once with those two fields. Expect
   `decision.ownerOperationResult.outcome` to be `succeeded`, exit status 0,
   and one inspection. Compare the recognized labels with the known target
   state. The root independently reads the same occurrence and confirms the
   result and remaining approval. Stop on an unexpected result, missing
   continuation or timeout. Never replay an uncertain dispatch.
5. **Owner** — Before the ten-minute expiry, open **Campaign Status** →
   **SSH Approvals** and select **Revoke Approval** for this inspection.
   Refresh and verify the entry is gone. Have the root read the same occurrence
   again and confirm `revoked` with one recorded inspection. Do not try to
   exercise the revoked authority. The regression checks refusal of further
   execution by both actors.
6. **Owner** — Record pass, fail or blocked in the private campaign record with
   the build and protocol versions, UTC times, root and child IDs, occurrence,
   digest, decision and revocation states, inspection count and whether the
   observed labels matched. Confirm one dispatch against the disposable
   target's audit record. Omit credentials, private endpoints and raw output.
   Count the check as passed only if all observations agree.

This check cannot establish independent controller credentials, script
installation and rollback in a live campaign, or broader administrative scopes.
Keep those acceptance criteria open until separately verified.
