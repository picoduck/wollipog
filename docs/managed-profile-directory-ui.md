# Account Directory Failure UI

Add Account and the shared provider sign-in restart show structured start failures from
`ApiError.details.directoryDiagnostic`. The browser revalidates observations with the shared
closed normalizer before mapping components and reasons to fixed local copy. Unknown, malformed
and absent observations use the shared safe business-error allowlist or generic guidance; raw
peer paths, exceptions and extra fields are never rendered by this start-failure presentation.
Status-specific authorization, missing-resource, unavailable and timeout copy is also local.

The current producer accepts `os_home`, `manager_root`, `profiles_root` and `profile_home`, with
all twelve reasons listed in [the transport contract](managed-profile-directory-diagnostic-transport.md).
The native creation integration is delivered, including OS-home observations and uncertainty.
For `may_have_changed`, the runner preserves an allowlisted, component-consistent optional
`failureReason`; an invalid optional value is dropped without losing the uncertainty observation.
The browser normalizer validates that field too, but the
[local presenter](../apps/web/src/provider-login-start-failure.ts) does not display it. Uncertainty
explicitly preserves directories and forbids automatic retry; it offers no inspection/repair
commands or assurance of unchanged state.

Non-uncertain root observations offer a collapsed Local Linux Inspection disclosure. Commands are
verified against the landed `provider-profile-root-cli.ts` and `wollipog-cli.ts`: `wollipog profile-root
inspect --component manager_root|profiles_root`, and, only for a write-permission observation,
the corresponding `repair` command. These run in the affected Linux Machine's own terminal as
the runner's OS user. Repair has its own local interactive confirmation and revalidation; a
diagnostic supplies no authorization. Account directories and OS homes have no command offered.
For SSH Machines the affected host is the remote Machine, not the control-plane host.

The start-failure presentation performs no automatic retry, repair request, arbitrary path input,
permission mutation or provider launch. It preserves Add Account drafts, provider selection, modal
focus and cancellation, existing account/import availability and successful sign-in behavior.
Historically, the UI slice changed no backend, protocol, readiness or native account discovery
behavior and was partial pending independent backend delivery. The backend creation integration
and UI are now merged, and #4437 is closed.

Verification uses inert API/DOM/browser fixtures: the real client 409 seam, all current
component/reason combinations, compatibility uncertainty, malformed/unknown/missing observations,
exact business errors, restart/dismiss, preserved drafts, keyboard cancel/Escape, desktop/mobile
and light/dark layout. No real provider authentication, credentials or repair is exercised.
