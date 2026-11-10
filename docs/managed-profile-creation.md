# Managed Profile Directory Creation

New managed account directories use the existing verified native lease helper in a separate
`--profile-create` mode. This does not change WPLL4 or `--probe`. The runner checks the creation
capability before requesting any directory creation; an older helper fails closed, without a
path-based fallback. Resolver, asset verification and distribution remain shared with leases.
Add Account supplies the runner's existing data directory as the same staging fallback used by
leases; refusing temporary-directory execution alone must not disable account creation.

The runner supplies its trusted OS-home context and a generated lowercase UUID v4, never a
remote or CLI path. The only possible layout is `.agent-manager/profiles/<profileId>`. The trusted
OS-home context is canonicalized for the helper before owned components are appended; configured
account paths keep their spelling so existing managed identity and substitution guards remain
unchanged. The original OS-home alias is rechecked before returning success; a changed or lost
binding reports uncertainty while preserving creations and any primary helper failure. Aliases
among owned components are still refused. Each component is opened relative to its pinned parent with no
symlink following, checked for expected
UID, directory type, group/other write bits and unsupported ACLs, and rechecked before the next
mkdir and before success. Existing `0750` and `0755` roots remain accepted; `0775` roots remain
refused unless tightened first as described below. Fresh directories use `0700` subject to the
process umask. Existing payloads are never read, moved, removed or modified. The creation
operation itself never chmods, chowns or repairs anything.

Trusted group-write tightening (#4654) runs before creation, on Linux only, through the helper's
separate `--profile-root` inspect/repair mode, which is the same pinned operation the local operator
repair uses. For `.agent-manager` and then `profiles`, the helper inspects the root through
no-follow descriptors and reports its group and mode with a snapshot identity that binds them.
When the root is owned by this account, group-writable, not world-writable, free of POSIX ACLs and
special bits beneath an OS home (and, for `profiles`, a manager root) without special bits, and the
runner trusts its group (Personal Machine, or a proven user-private group), the runner asks the
helper to remove group/other write from that exact snapshot. Contents are untouched. An untrusted
or unprovable group, an inspection error, or a repair the helper refuses before changing anything
(such as a changed snapshot) leaves the root as it is. Creation then judges every component as it
is now, so those cases keep the `0775` refusal. Once a repair was requested, only a verified
`repaired` result continues to creation. An uncertain, lost or malformed result reports
`may_have_changed` for that root and stops Add Account, keeping the change, like any other uncertain
creation step. Darwin roots are never tightened, because Darwin repair remains unsupported.
Unlike the old pathname mkdir sequence, the OS home itself must also be expected-owner,
non-writable by group/others and free of special mode bits and unverified ACL grants.
This conservative ancestry requirement can refuse operator-managed ACL layouts even when the
owned roots were acceptable previously; it offers guidance, never changes the OS home.

Linux creation requires absence of POSIX access/default ACLs. Darwin creation uses successful
descriptor metadata retrieval and an explicit ACL-property query on APFS/HFS. It accepts absent
or empty ACLs and known deny-only entries (including known inheritance flags). A deny entry adds
no write/delete permission to any principal. Allow entries, deferred/unknown flags or permissions,
and metadata/retrieval errors receive `unsupported_acl` guidance; ACLs are never removed or edited.
This preserves ordinary non-granting deny-only homes without pretending every operator ACL is
supported. The native checks and complete Add Account/import/admission paths are exercised on the
hosted macOS job, including the actual packaged native and lease-worker assets. Darwin repair
remains unsupported. Windows/other unvalidated platforms refuse before creation. Existing
account directories do not pass through this new-account path.

Failures use the existing `managed_profile_directory` error with a fixed `component`:
`os_home`, `manager_root`, `profiles_root` or `profile_home`. Fixed reasons include `symlink`,
`not_directory`, `wrong_owner`, `group_or_other_write`, `unsupported_acl`, `unsupported_layout`,
`unsupported_platform`, `unsupported_helper`, `unavailable`, `already_exists` and
`identity_changed`. Paths, filesystem values and raw subprocess errors are excluded.

After any successful mkdir, a subsequent failure reports `may_have_changed`, preserving its
original fixed reason as `failureReason` when known. A lost or malformed response also reports
`may_have_changed`; it cannot establish whether a directory was created. There is no automatic
retry, rollback or cleanup. The directories and any ownership evidence must be preserved for
operator inspection. This is diagnostic data, never repair authorization.
Definite first-mkdir admission/resource errors are clean `unavailable` refusals; ambiguous I/O
failures remain uncertain even if no successful mkdir was observed.

This is race-aware validation, not exclusion of all same-UID writers. Linux `mkdirat` does not
return a descriptor. The helper observes and opens the new directory immediately, then verifies
the observed inode against its named binding; a same-UID writer can replace it before that first
observation. Likewise a same-UID process can rename a directory after the helper's last check.
Private parents exclude other OS users, descriptor-relative operations never follow replacement
links, and observed substitutions refuse success while preserving possible creations. Provider
marker/lease validation remains independently required before sign-in. This slice changes no
provider launcher, transport, readiness projection, consent or remote authorization protocol.

Synthetic regression tests exercise actual compiled native code and the runner adapter, ACL
refusals, stale bindings, partial creation, substitutions before and after the final mkdir, mixed
helper versions and response loss. Compile-time barriers are absent from packaged helpers.
Fresh SSH bootstrap under ambient `0002` is a separate required fix (PR #5144); apart from trusted
group-write tightening, this slice retains the `0775` refusal and does not make an unsafe bootstrap
succeed.
