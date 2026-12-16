# Contributing to Wollipog

Thank you for helping improve Wollipog.

## Before You Start

- Search existing issues and pull requests before opening a duplicate.
- Use a focused issue for substantial features or architectural changes so the design can be discussed first.
- Never include credentials, private transcripts, proprietary code, personal data, or internal repository material in an issue, test fixture, or pull request.
- Keep documentation factual and focused on Wollipog and its supported integrations. Do not add competitor comparisons, private review reports, or internal research notes.

## Development Setup

Wollipog requires Node.js 22.13+ within 22.x, or 23.4+ (24 recommended; 23.0–23.3 are unsupported), pnpm, and Git. Rust and the platform C toolchain are required for desktop work.

```bash
pnpm install --frozen-lockfile
pnpm typecheck
pnpm test
pnpm build
```

Run `pnpm check:rust` when changing the Tauri application. Run the relevant Playwright coverage for user-interface changes.

Integration tests that start a runner should use `transportRunnerEnvironment` from
`apps/runner/src/fixtures/transport-runner-environment.ts`. It sets the test-only
`WOLLIPOG_TEST_PROVIDER_BIN` to an empty string to disable installed provider discovery and
its model probes, including WSL. To exercise discovery, set it on the child to an absolute
directory containing only test-owned fake providers. Explicitly configured agents still run,
so use fixture commands for those too. Leave the variable unset on real runners.

## Pull Requests

- Keep each pull request scoped to one coherent change.
- Add or update tests for behavioral changes.
- Update public documentation when commands, configuration, security boundaries, or user-visible behavior change.
- Use Title Case for non-prose visible control labels and normal sentence case for descriptions, warnings, validation messages, and helper text.
- Explain security implications and compatibility behavior when a change crosses a process, network, credential, shell, Git, or filesystem boundary.
- Confirm that generated files, snapshots, and fixtures contain no credentials or private data.

## Supporting a Harness

Wollipog relies on behaviour of the Codex, Claude Code and Pi CLIs that those CLIs do not promise to
keep. Supporting a new harness includes adding its probe set: a credential-free suite that
re-measures that behaviour against a scripted local model server, registered in the scheduled
Harness Assumption Probes workflow. Follow [Harness Assumption Probes](docs/harness-assumption-probes.md)
for the report contract and the steps.

## Commit and License Terms

Use clear commit messages that describe the change. By submitting a contribution, you represent that you have the right to submit it and agree that it will be licensed under the Apache License 2.0.

## Reporting Security Issues

Do not open a public issue for a vulnerability. Follow the private reporting instructions in [SECURITY.md](SECURITY.md).
