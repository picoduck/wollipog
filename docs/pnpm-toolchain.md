# pnpm Toolchain

The root `packageManager` and `devDependencies.pnpm` pin pnpm 12.27.0 together.
GitHub workflows use the pinned `pnpm/action-setup`, which reads `packageManager`;
the engine-boundary job separately provisions that same release with npm and calls
its Corepack-compatible `bin/pnpm.mjs`. The pnpm 10 compatibility probe deliberately
keeps `bin/pnpm.cjs` and `.npmrc`.

## Version Selection

The npm registry records 12.27.0 at 2026-12-04T13:22:18.802Z. It clears the
dependency updater's 72-hour selection window as of December 10. At selection time,
12.28.0 (December 7 at 21:14 UTC) and 12.29.0 (December 10 at 00:47 UTC) do not.
[12.27 release notes](https://pnpm.io/blog/releases/12.27.0) include the bundled
node-gyp tar security update and native Windows executable support.

The install guard is separate from updater selection: `minimumReleaseAge: 1440`
preserves pnpm's existing 24-hour install default. Do not relax it or add release-age
exclusions to make an update install. The updater continues to select after 72 hours.
The exact source defaults are `24 * 60` in
[pnpm 11.29.0](https://github.com/pnpm/pnpm/blob/v11.29.0/pnpm11/config/reader/src/getConfig/defaultOptions.ts#L76)
and `Some(24 * 60)` in
[pnpm 12.27.0](https://github.com/pnpm/pnpm/blob/v12.27.0/pnpm/crates/config/src/settings.rs#L1649-L1659).
Both are 1440 minutes. Adopting a higher install window is a separate decision.

## Script Decisions

`strictDepBuilds` fails installation on unreviewed dependency scripts. Each build
decision belongs in `allowBuilds`; do not enable all dependency builds.

- `esbuild: true`: its postinstall selects and validates the native binary required
  by tsx, Vite and the sidecar bundler.
- `pnpm@12.27.0: true`: the published `install.js` links the installed optional
  `@pnpm/exe` host binary over the CLI placeholders. On Windows it also creates
  `.exe` entries and repairs npm shims during npm postinstall. It does not download
  an unpinned executable; `native-binary.mjs` resolves the versioned optional package.
  Reinspect this script when changing pnpm versions.
- `node-pty: false`: the runner consumes its signed, published prebuilds directly;
  compiling replacement binaries is unnecessary.

## pnpm 12 Semantics

[Upstream migration differences](https://pnpm.io/blog/whats-different-in-pnpm-12)
were checked against this workspace. Keep `engineStrict` in the workspace config
and the legacy engine setting in `.npmrc`. Unknown workspace keys now fail with a
matching version pin. The existing shell-quote override stays in place.

The workspace declares no downloaded runtimes, other package-manager tools or Git
dependencies, so the new runtime shims, tool-name resolution and Git transport
normalization require no configuration. Frozen installs already use the supported
flag syntax. pnpm 12 may normalize cyclic peer resolutions when regenerating the
lockfile; always regenerate with the pinned tool instead of merging lockfile text.

## Validation Boundary

PR CI exercises frozen installs, Node engine boundaries, unit/browser tests,
sidecar bundles, Windows native checks and Linux release compatibility on x64 and
ARM64. The secret-bearing `release.yml` is not a migration validation command.
Signed/notarized production release packaging, macOS release targets and Windows
ARM64 release packaging require the separately authorized release operator.
