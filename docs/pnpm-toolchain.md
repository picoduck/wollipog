# pnpm Toolchain

The root `packageManager` and `devDependencies.pnpm` pin pnpm 12.29.0 together.
GitHub workflows use the pinned `pnpm/action-setup`, which reads `packageManager`;
the engine-boundary job separately provisions that same release with npm and calls
its Corepack-compatible `bin/pnpm.mjs`. The pnpm 10 compatibility probe deliberately
keeps `bin/pnpm.cjs` and `.npmrc`.

## Version Selection

The npm registry published 12.29.0 on December 10, 2026 at 00:47 UTC, clearing
both the updater's 72-hour selection window and the install guard by December 16.
This update includes upstream fixes from [12.28](https://pnpm.io/blog/releases/12.28.0)
and [12.29](https://pnpm.io/blog/releases/12.29.0).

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
- `pnpm@12.29.0: true`: the published `install.js` links the installed optional
  `@pnpm/exe` host binary over the CLI placeholders. On Windows it also creates
  `.exe` entries and repairs npm shims during npm postinstall. It does not download
  an unpinned executable; `native-binary.mjs` resolves the versioned optional package.
  Compared the published 12.27.0 and 12.29.0 tarballs: `install.js` changes only
  a comment, and its sole local import, `native-binary.mjs`, is byte-identical.
  The resolver searches only the wrapper's own optional dependency directories;
  setup atomically links or copies that binary. Windows npm shim repair retains
  its project-containment check and invokes `npm rebuild --ignore-scripts`.
  Reinspect these files when changing pnpm versions.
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
