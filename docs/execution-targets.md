# Execution targets

Execution targets answer **where and inside which workspace boundary a session runs**. Agent drivers
answer **which provider protocol controls the agent**. These contracts are intentionally independent:
the same local, SSH, container, or cloud target may run Claude, Codex, or ACP agents.

Protocol v60 describes a target with a stable id, runner id, placement kind, workspace strategy,
adapter, availability, and four explicit boundaries. Boundary descriptors contain no secret values.
`runner_local` means credentials remain on the runner; `agent_account` means provider billing follows
the selected runner-local agent login. A worktree filesystem descriptor identifies the workspace
strategy, not a security sandbox by itself; the runner's separate execution-isolation policy remains
the authoritative enforcement boundary.

Current host projection supplies two targets per runner: in-place and isolated worktree. The control
plane classifies runners backed by its SSH-box records as `ssh`; other host runners are `local`.
Existing clients remain compatible through `runnerId` and `useWorktree`. New clients send the
advertised target id as well, and the control plane plus runner both reject identity, mode, or policy
drift before launch.

A session's workspace strategy is not frozen at creation: an in-place session can later select a
runner-owned session worktree. The runner derives the placement it expects from the strategy the launch
will actually use (`useWorktree`, or a selected worktree it would reattach) and refuses a launch whose
host target disagrees, so the control plane reconciles the two before every relaunch. A refusal starts
no agent, keeps the session's worktree, and reports it so that the next Restart matches. A worktree
selected after a launch is admitted, but before its agent starts, moves the recorded host target to its
worktree form in the same write, and the pair is validated before the agent starts. The one exception is
a worktree launch in a folder proven to hold no Git repository, which runs in place with a visible
notice. Before the agent starts, that fallback records the runner's in-place host target, including
its in-place ID, workspace strategy and `host` filesystem boundary. Its session snapshot reports
`useWorktree: false`; the control plane keeps that placement and restarts it in place, even if the
folder has since become a Git repository. No new protocol field is needed, and older control planes
can consume the same target and snapshot fields. A restart keeps the stored worktree selection,
marked as still being prepared, until its launch
has settled its folder, so a restart that ends early, or a runner that stops meanwhile, leaves the next
Restart the same worktree. A session with a worktree selected relaunches as a worktree session on the
matching host placement. Where no advertised placement can express the session's current strategy —
a container or cloud session that reports no workspace, for instance, since those targets have no
in-place form — the control plane refuses with guidance rather than sending a launch the runner
would reject.

Protocol v61 adds opt-in runner-owned container targets. Each target binds a digest-pinned image,
template revision, deterministic setup-check digest, and exact compatible agent ids into the durable
session reference. The runner checks the native Docker or Podman runtime, reconciles its own orphaned
containers, inspects the already-local image, and runs the configured checks before registration. A
missing runtime/image or failed check remains visible as unavailable; the runner never pulls an image
or silently falls back to a host target.

At launch the runner revalidates the entire reference, mounts only the isolated worktree read/write at
`/workspace`, keeps the image root read-only, supplies a private tmpfs, drops capabilities, enables
`no-new-privileges`, and applies the declared network mode. Container targets inject no manager-held
agent or terminal environment values and expose no provider-state/auth volume, so their secret and
billing boundaries are both `none`. See [Container execution targets](./container-execution-targets.md)
for configuration, lifecycle, and limitations.

Cloud definitions remain reserved contract values, not silently emulated by host or container targets.
Protocol v62 activates runner-owned cloud proxy targets. Each target binds an operator-attested image,
revision, setup-check digest, compatible remote commands, USD budget range, estimate, and cross-process
concurrency limit. A launch snapshots git and workflow-artifact provenance before the adapter accepts
it, stores only a content-safe receipt in the control plane, and keeps the raw reconnect id and
credential references runner-local. There is no bundled provider or implicit paid resource. See
[Cloud execution handoffs](./cloud-execution-handoffs.md) for the adapter protocol, configuration,
cost/admission behavior, lifecycle, and limitations.
