# Managed Profile Directory Diagnostic Transport

This is the merged #4437 diagnostic transport contract, including the native creation integration
from PR #5145 and the delivered [account directory failure UI](managed-profile-directory-ui.md).
The backend transport, creation and UI work were originally delivered as separate slices; those
boundaries are historical, not outstanding integration work.

## Wire Contract

Protocol 362 adds optional `directoryDiagnostic?: ManagedProfileDirectoryDiagnostic` to
`ProviderLoginResultMessage`. The shared
[diagnostic module](../packages/protocol/src/managed-profile-directory-diagnostic.ts) exports the DTO,
`ManagedProfileDiagnosticComponent`, `ManagedProfileDiagnosticFailureReason`,
`normalizeManagedProfileDirectoryDiagnostic`, the fixed failure/uncertainty sentences and
`safeProviderLoginStartError` (an exact allowlist of existing business-validation sentences).
Older peers may omit or ignore the optional field. Its presence grants no authority.

The normalized DTO has only these properties:

| Property | Accepted Values |
| --- | --- |
| `code` | `managed_profile_directory` |
| `component` | `os_home`, `manager_root`, `profiles_root`, `profile_home` |
| `reason` | `symlink`, `not_directory`, `wrong_owner`, `group_or_other_write`, `unavailable`, `unsupported_layout`, `unsupported_acl`, `unsupported_platform`, `unsupported_helper`, `already_exists`, `identity_changed`, `may_have_changed` |
| `failureReason` | Optional only when `reason` is `may_have_changed`; any accepted failure reason except `may_have_changed` |

`already_exists`, `unsupported_platform` and `unsupported_helper` require `profile_home`, including
when used as an uncertainty's `failureReason`. Unknown variants and inconsistent combinations are
rejected, including `failureReason` on a non-uncertain observation. Success/repair variants are
never diagnostics. Paths, error messages, raw causes, credentials and arbitrary extra fields are
discarded. Accessors and inherited properties cannot supply the fixed fields.

## Current Producer Limits

Only a genuine `ManagedProfileDirectoryError` instance supplies an observation to
[`providerLoginStartFailure`](../apps/runner/src/provider-login-start-failure.ts). The projector
rebuilds fixed fields and applies the shared normalizer. It accepts all four components and all
twelve reasons in the wire contract above, including `os_home` and `may_have_changed`; the newer
creation vocabulary is no longer reserved for a future producer. It never invokes exception
serialization, follows causes, recognizes lookalike objects or infers diagnostics from message
strings. Source `message`, `path`, `cause` and arbitrary extra fields are omitted.

For `may_have_changed`, the projector includes `failureReason` only if the shared normalizer
accepts its value and component combination. If that optional field is invalid, it retries
normalization without it, preserving the uncertainty observation. Non-uncertain observations
never carry `failureReason`. An unknown or inconsistent base variant produces no DTO; the runner
still selects uncertainty guidance if the source reason was `may_have_changed`.

[`createManagedProviderProfileHome`](../apps/runner/src/provider-profile-home.ts) now uses the
capability-checked, descriptor-relative native Linux/Darwin creation helper. It validates the fixed
layout and profile identity, pins the canonical OS-home identity, and rechecks that identity after
successful creation. Before creation, OS-home lookup failures produce `os_home` / `unavailable`,
and a canonical home that is not a real directory produces `os_home` / `identity_changed`. Changes
after creation produce `os_home` / `may_have_changed` with `unavailable` or `identity_changed` as the
failure reason. Helper failures are projected through `ManagedProfileDirectoryError`, including
uncertainty after a lost or malformed mutation response. On Linux, an explicitly supplied
group-write trust callback can permit root tightening before creation; an unverified repair
result stops creation with `may_have_changed`. A diagnostic alone establishes neither repair
success, unchanged directories nor retry safety.

## HTTP and UI Handoff

Authorized `POST /api/runners/:id/provider-logins` failures keep HTTP 409 and return:

```json
{
  "error": "Provider sign-in could not be started. Preserve any existing profile directories and ask the Machine operator for guidance.",
  "directoryDiagnostic": {
    "code": "managed_profile_directory",
    "component": "profiles_root",
    "reason": "group_or_other_write"
  }
}
```

The control plane validates the observation again at its trust boundary. A valid uncertain
observation instead receives the fixed sentence: “Managed profile directories may have changed.
Preserve them and ask the Machine operator for guidance. Do not retry automatically.” Only its
allowlisted optional `failureReason` survives.

Malformed, unknown or missing diagnostics receive the generic fixed guidance above and no DTO.
Exact existing business-validation sentences (label conflict, account limit, unavailable agent,
fixed launcher/plugin-inheritance guidance, managed-profile identity/path/platform refusals,
and other enumerated start errors) remain useful through a narrow explicit mapping. Unknown
runner text, appended text and raw filesystem messages never pass through. Receiving diagnostics
does not authorize login or repair and must never trigger automatic retry. The
[web presenter](../apps/web/src/provider-login-start-failure.ts) validates the DTO again and renders fixed local component/reason copy, with safe business-error or generic
guidance on omission or rejection. For uncertainty it displays the fixed preservation/no-retry
sentence and affected component, without displaying `failureReason` or offering inspection/repair
commands. It never displays peer error causes or synthesizes an “already repaired” state.

Owner/admin authorization, 403/404/offline/capability behavior, request shape, profile-grant
dispatch/settlement and 201 success behavior are unchanged by diagnostic transport. Historically,
the initial transport slice covered only the runner start-result catch and control-plane
start-409 projection, with protocol tests; it excluded web API/dialog integration. That integration
is now delivered in Add Account and the shared provider sign-in restart, and #4437 is closed.
Submit-code/cancel/import responses, readiness and persistence are not diagnostic start-failure
surfaces.

## Verification

Focused protocol/property tests check closed values, component/reason consistency, uncertainty,
serialization and arbitrary extra-field removal. Runner tests distinguish genuine errors from
lookalikes/wrapped causes and omit source fields; control-plane tests cover old/malformed peers.
The real route integration sends secret-bearing stub runner responses through authorized HTTP
requests, checks exact sanitized 409 bodies and confirms an unauthorized request dispatches no
runner command. All fixtures are inert; no provider sign-in or real credential/permission change
is used.
