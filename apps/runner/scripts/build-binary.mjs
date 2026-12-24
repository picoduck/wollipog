/**
 * Build the runner into a standalone single-executable (Node SEA) so it installs and runs
 * with no Node/pnpm on the host. Mirrors apps/desktop/scripts/build-sidecar.mjs.
 *
 * esbuild apps/runner -> one CJS file -> Node SEA blob -> copy the node binary + inject the
 * blob with postject -> dist-bin/wollipog-runner-<target-triple>[.exe], then publish a
 * byte-identical dist-bin/agent-manager-runner-* compatibility alias.
 *
 * The SEA embeds THIS host's Node runtime, so it must be built on the target architecture
 * (per-target CI). TARGET_TRIPLE must be one of the exact six RUNNER_TARGET_TRIPLES values;
 * otherwise the host triple (via rustc) is used and must still be in that closed release set.
 *
 * Run: `node apps/runner/scripts/build-binary.mjs`  (or `pnpm --filter @wollipog/runner build:binary`)
 */
import { build } from "esbuild";
import { inject } from "./inject-sea.mjs";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { assertRunnerTargetHost, publishLegacyRunnerAlias, runnerArtifactNames } from "./runner-artifacts.mjs";
import { removeWindowsSignature, signWindowsBinary } from "./windows-authenticode.mjs";
import { prepareWindowsAccountConfig } from "./build-account-config-windows-helper.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const runner = join(here, ".."); // apps/runner
const buildDir = join(runner, ".bin-build");
const outDir = join(runner, "dist-bin");
mkdirSync(buildDir, { recursive: true });
mkdirSync(outDir, { recursive: true });
// Compile/reuse the exact Windows account-config engine before main bundling and bundle-only exit.
const windowsAccountConfig = await prepareWindowsAccountConfig();

// 1) Bundle the runner into a single CJS file. node: builtins stay external — provided by
// the Node runtime the SEA is built on.
const bundle = join(buildDir, "runner.cjs");
await build({
  // cli.ts dispatches the internal sidecar modes (see runner-entry.ts), else the daemon.
  entryPoints: [join(runner, "src", "cli.ts")],
  bundle: true,
  platform: "node",
  format: "cjs",
  target: "node24",
  // The bundle is CJS, where __filename is always available. This removes esbuild's otherwise
  // noisy import.meta fallback warning while preserving the source ESM path under tsx.
  define: { "import.meta.url": "undefined", __WACW_ENGINE_SHA__: JSON.stringify(windowsAccountConfig?.engine.sha256 ?? "") },
  outfile: bundle,
  legalComments: "none",
  logLevel: "info",
});
console.log("bundled runner ->", bundle);

// One fixed, private worker owns the complete synchronous lease engine. SEA workers cannot
// resolve sibling modules from disk, so embed the exact self-contained worker as an asset.
const leaseWorker = join(buildDir, "provider-home-lease-worker.cjs");
await build({
  entryPoints: [join(runner, "src", "provider-home-lease-worker.ts")],
  bundle: true, platform: "node", format: "cjs", target: "node24",
  define: { "import.meta.url": "undefined" },
  outfile: leaseWorker, legalComments: "none", logLevel: "info",
});

// The guard owns its listener as well as classification off the daemon's main event loop.
const guardWorker = join(buildDir, "managed-worktree-guard-worker.cjs");
await build({
  entryPoints: [join(runner, "src", "managed-worktree-guard-worker.ts")],
  bundle: true, platform: "node", format: "cjs", target: "node24",
  define: { "import.meta.url": "undefined" },
  outfile: guardWorker, legalComments: "none", logLevel: "info",
});

// Discovery probes run off the daemon's main event loop, so its congestion cannot time them out.
const probeWorker = join(buildDir, "discovery-probe-worker.cjs");
await build({
  entryPoints: [join(runner, "src", "discovery", "probe-worker.ts")],
  bundle: true, platform: "node", format: "cjs", target: "node24",
  define: { "import.meta.url": "undefined", __WACW_ENGINE_SHA__: JSON.stringify(windowsAccountConfig?.engine.sha256 ?? "") },
  outfile: probeWorker, legalComments: "none", logLevel: "info",
});

// Linux adoption moves files with a fixed renameat2(RENAME_NOREPLACE) helper. It is linked
// statically so the SEA runs on any Linux libc, and it is compiled before the bundle-only exit so
// CI's bundle check proves the exact release build.
const linuxRenameHelper = join(buildDir, "linux-skill-rename");
if (process.platform === "linux") {
  execFileSync("/usr/bin/cc", ["-Os", "-std=c11", "-Wall", "-Wextra", "-Werror", "-static",
    join(runner, "native", "linux-skill-rename.c"), "-o", linuxRenameHelper], { stdio: "inherit" });
  console.log("compiled Linux skill rename helper ->", linuxRenameHelper);
}

// The fixed lease-only I/O helper supplies descriptor fences and durable checkpoints on
// native POSIX hosts. Compile the exact SEA asset even for bundle validation.
const leaseIoHelper = join(buildDir, "provider-home-lease-io");
if (process.platform === "linux" || process.platform === "darwin") {
  execFileSync(process.platform === "darwin" ? "/usr/bin/clang" : "/usr/bin/cc",
    ["-Os", "-std=c11", "-Wall", "-Wextra", "-Werror", ...(process.platform === "linux" ? ["-static"] : ["-mmacosx-version-min=14.0"]),
      join(runner, "native", "provider-home-lease-io.c"), "-o", leaseIoHelper], { stdio: "inherit" });
}

// Protected Claude sessions use a fixed Linux pipe owner to report a provider's
// exit after its already-written output, independently of inherited pipe EOF.
const claudePipeHelper = join(buildDir, "claude-provider-pipe");
if (process.platform === "linux") {
  execFileSync("/usr/bin/cc", ["-Os", "-std=c11", "-Wall", "-Wextra", "-Werror", "-static",
    join(runner, "native", "claude-provider-pipe.c"), "-o", claudePipeHelper], { stdio: "inherit" });
  console.log("compiled Claude provider pipe helper ->", claudePipeHelper);
}

// Native Linux providers join their cgroup before any provider code executes.
const cgroupLaunchHelper = join(buildDir, "linux-cgroup-launch");
if (process.platform === "linux") {
  execFileSync("/usr/bin/cc", ["-Os", "-std=c11", "-Wall", "-Wextra", "-Werror", "-static",
    join(runner, "native", "linux-cgroup-launch.c"), "-o", cgroupLaunchHelper], { stdio: "inherit" });
}

// Stop here when only validating the bundle (CI / quick check).
if (process.argv.includes("--bundle-only")) {
  console.log("bundle-only: skipping SEA packaging");
  process.exit(0);
}

// 2) Node SEA blob.
const seaConfig = join(buildDir, "sea-config.json");
const blob = join(buildDir, "runner.blob");
const assets = {
  "wollipog/provider-home-lease-worker-hrtime-ns-v1": leaseWorker,
  "wollipog/managed-worktree-guard-worker-v1": guardWorker,
  "wollipog/discovery-probe-worker-v1": probeWorker,
};
if (process.platform === "linux" || process.platform === "darwin") assets["wollipog/provider-home-lease-io"] = leaseIoHelper;
if (process.platform === "linux") assets["wollipog/claude-provider-pipe"] = claudePipeHelper;
if (process.platform === "linux") assets["wollipog/linux-cgroup-launch"] = cgroupLaunchHelper;
if (process.platform === "darwin") {
  const helper = join(buildDir, "macos-skill-snapshots");
  execFileSync("/usr/bin/clang", ["-Os", "-std=c11", "-Wall", "-Wextra", "-Werror",
    "-Wno-deprecated-declarations", "-mmacosx-version-min=14.0", join(runner, "native", "macos-skill-snapshots.c"), "-o", helper],
  { stdio: "inherit" });
  // Preserve the macOS 14 helper baseline when the native build host/SDK advances.
  // Check the actual Mach-O load commands before embedding either helper in the SEA.
  for (const binary of [leaseIoHelper, helper]) {
    const info = execFileSync("/usr/bin/xcrun", ["vtool", "-show-build", binary], { encoding: "utf8" });
    const minimums = [...info.matchAll(/^\s*minos\s+(\S+)/gm)].map((match) => match[1]);
    if (minimums.length !== 1 || !/^14\.0(?:\.0)?$/.test(minimums[0])) {
      throw new Error(`macOS helper must target 14.0: ${binary}\n${info}`);
    }
    console.log(`verified macOS helper deployment target 14.0: ${binary}`);
  }
  assets["wollipog/macos-skill-snapshots"] = helper;
}
if (process.platform === "linux") assets["wollipog/linux-skill-rename"] = linuxRenameHelper;
if (process.platform === "win32") {
  if (!windowsAccountConfig) throw new Error("native Windows account-config build identity missing");
  assets["wollipog/account-config-windows-engine-wacw1"] = join(buildDir, windowsAccountConfig.engine.name);
  assets["wollipog/account-config-windows-ntfs-v1"] = join(buildDir, "provider-account-config-windows-v1.dll");
  assets["wollipog/account-config-windows-ntfs-v1.identity"] = join(buildDir, "provider-account-config-windows-v1.identity.json");
  const require = createRequire(import.meta.url);
  const packageJson = require.resolve("node-pty/package.json");
  assets["node-pty/conpty.node"] = join(dirname(packageJson), "prebuilds", `win32-${process.arch}`, "conpty.node");
  assets["wollipog/wsl-bwrap-launcher.c"] = join(runner, "native", "wsl-bwrap-launcher.c");
}
writeFileSync(seaConfig, JSON.stringify({
  main: bundle,
  output: blob,
  disableExperimentalSEAWarning: true,
  ...(Object.keys(assets).length ? { assets } : {}),
}, null, 2));
execFileSync(process.execPath, ["--experimental-sea-config", seaConfig], { stdio: "inherit" });

// 3) Determine the target triple. The SEA embeds THIS host's Node runtime, so refuse a
// target whose architecture differs from the host (cross-target needs a per-target CI build).
const triple = process.env.TARGET_TRIPLE || hostTriple();
assertRunnerTargetHost(triple, process.platform, process.arch);
const names = runnerArtifactNames(triple);
const out = join(outDir, names.canonical);
copyFileSync(process.execPath, out);

// 4) Inject the SEA blob. On macOS, SEA injection requires removing the copied binary's
// signature first and ad-hoc re-signing after, or Gatekeeper kills the modified binary. Release CI
// on Windows likewise strips node.exe's signature here and Authenticode-signs after injection.
if (process.platform === "darwin") tryExec("codesign", ["--remove-signature", out]);
if (process.platform === "win32") removeWindowsSignature(out);
await inject(out, readFileSync(blob));
if (process.platform === "darwin") execFileSync("codesign", ["--sign", "-", out], { stdio: "inherit" });
// Sign before the alias copy so both release names carry the same signed bytes.
if (process.platform === "win32" && signWindowsBinary(out)) console.log("Authenticode signed ->", out);

console.log("runner binary built ->", out);
const legacyOut = join(outDir, names.legacy);
publishLegacyRunnerAlias(out, legacyOut);
console.log("legacy runner alias ->", legacyOut);

/** The Rust host target triple (e.g. aarch64-pc-windows-msvc). */
function hostTriple() {
  const t = /host:\s*(\S+)/.exec(execFileSync("rustc", ["-Vv"]).toString())?.[1];
  if (!t) throw new Error("could not determine the target triple (set TARGET_TRIPLE or install rustc)");
  return t;
}

/** Run a command, ignoring failures (e.g. codesign absent in odd environments). */
function tryExec(cmd, args) {
  try {
    execFileSync(cmd, args, { stdio: "inherit" });
  } catch {
    /* best effort */
  }
}
