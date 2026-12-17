# Explicit Recovery Baseline Transition (#4450)

## Baseline and Authority Review

The starting point is main at `307cbc99f59aaa5372b4d5e1893eb6af4d01b036`
(PR #4449). Its complete validated Codex bootstrap distinguishes installations that
an older scope collapsed. A mismatched persisted block is therefore incomparable,
not proof that an account changed. Never reinterpret it or use it to launch.

The lifecycle is preview, explicit owner confirmation, durable transition,
then the existing target-only recovery path. Preview runs existing launch preparation
and profile/lease checks without starting sign-in or a provider turn. Unsupported
bootstrap grammar, placement, account/HOME bindings or denied profile access refuse
preview. The old block and identity remain authoritative until commit.

Confirmation must name an opaque preview occurrence and match the same session,
recovery occurrence, validated installation, execution placement, selected account,
credential context and authenticated observation. Current access and consent are
checked again at dispatch; runner preparation and bindings are checked again after
asynchronous work and immediately before commit. Changed inputs require a fresh
preview and confirmation. The typed answer `workflow_0e259ba6794049c8a969ea74bb2ed424`
requires the current individual session owner. An authorized viewer, agent, parent
controller, anonymous human or organization-owned session cannot replace this baseline.
This answer grants no credential or sign-in authority. Both dispatch and a fresh
control-plane round trip immediately before commit check current ownership and
session access. Revoked access, changed cards and missing replies refuse commit.

## Durability and Delivery Review

The commit must retain original scope/identity evidence in runner-local metadata,
record the confirming person and preview occurrence, and establish the new baseline
in the same durable write. No credential values, launch paths or reusable identity
material enter diagnostics or browser snapshots. Duplicate or lost replies must
observe that one transition, not create another authorization.

Confirmation never authorizes a later changed launcher or account. Cancellation,
dismissal, stop, card replacement and revoked grants invalidate pending work. A
restart retains an unaccepted preview only as a proposal; it must pass fresh checks.
A committed transition survives restart, while the established durable command journal
and retry tombstones continue to own delivery. Uncertain original input stays
unreplayed. Acceptance affects only the selected session and does not fan out to
sessions sharing old evidence. Native, WSL and remote contexts remain distinct;
Claude and direct-launch compatibility retain their current behavior.

## Compatibility and Verification Review

Older runners cannot execute the new action and retain conservative refusal. A new
control plane must reject transition dispatch to an unsupported runner. Rollback
must never treat a pending preview as acceptance; old code may safely refuse it.
Malformed or unsupported evidence remains blocked with update/restore guidance.
Tests must distinguish emulated old-scope evidence from execution of an old binary.

Protocol 425 gates the new owner stamp and commit authorization round trip. A newer
runner refuses baseline actions without that stamp. The ordinary recovery options
remain compatible. Because persisted environments are scrubbed, startup never infers
a scope mismatch from the stored environment: Review Recovery Baseline is available
on Codex cards, and only prepared runtime context can establish incompatibility.
The Codex provider-home status observation has no stable account identifier; consent
accepts the authenticated state at commit, without asserting account continuity.
Prepared bindings include stable launch/account/profile coordinates and the credential
scope, plus the authenticated observation. They exclude transient relay secrets that
preparation legitimately rotates; stored user-supplied environment changes still
invalidate the preview. Both the previous and selected scopes are locked against
concurrent recovery during validation. Retry remains available on the migration card;
restoring the recorded installation clears the proposal and returns to ordinary
recovery without replacing any baseline. Claude never acquires a Codex migration flag.
Startup reconciliation runs before protocol negotiation. Unknown negotiation retains
the review/confirmation proposal rather than falsely calling the peer unsupported;
using either action requires confirmed capability before preparation or probes begin.
The restart regression exercises real reconciliation with an unknown version, a
refused pre-registration confirmation, then successful confirmation after negotiation.

Synthetic production-seam tests should cover package, env and flagged-Node scopes;
direct controls; persistence/restart; owner/access rejection; wrong session, card,
installation, account and context; observation changes; cancellation and asynchronous
replacement; duplicate/lost replies; unsupported grammar and mixed versions. UI
captures must use synthetic sessions and pass the campaign's exact evidence gate.
