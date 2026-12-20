# Managed Owner Operations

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
