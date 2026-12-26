import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { dirname, join } from "node:path";

export function owned(path: string, directory = false) {
  const stat = lstatSync(path);
  if (stat.uid !== process.getuid?.() || (stat.mode & 0o6022) ||
      (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1)) throw new Error("Unsafe installation");
  return stat;
}

export function directories(home: string, path: string) {
  if (!path.startsWith(home + "/") || realpathSync(path) !== path) throw new Error("Untrusted directory");
  for (let dir = path; ; dir = dirname(dir)) {
    owned(dir, true);
    if (dir === home) break;
  }
}

export function packageInfo(root: string) {
  const path = join(root, "package.json");
  if (owned(path).size > 256_000) throw new Error("Unexpected package");
  return JSON.parse(readFileSync(path, "utf8"));
}

export function codexBinary(home: string, native: string) {
  const triple = (process.arch === "arm64" ? "aarch64" : "x86_64") +
    (process.platform === "darwin" ? "-apple-darwin" : "-unknown-linux-musl");
  const root = join(native, "vendor", triple);
  const binary = join(root, existsSync(join(root, "bin/codex")) ? "bin" : "codex", "codex");
  directories(home, dirname(binary));
  if (!(owned(binary).mode & 0o100)) throw new Error("Missing Codex executable");
  return binary;
}

/** Check the prefix even when the shim is dangling between activation renames. */
export function npmPrefix(home: string, path: string) {
  const bin = dirname(path);
  if (!process.getuid?.() || !["linux", "darwin"].includes(process.platform) ||
      !["arm64", "x64"].includes(process.arch) || path !== join(bin, "codex")) return;
  directories(home, bin);
  const shim = lstatSync(path);
  if (!shim.isSymbolicLink() || shim.uid !== process.getuid()) return;
  const prefix = dirname(bin);
  if (!/^\/(?:\.nvm\/versions\/node\/v\d+\.\d+\.\d+|\.local\/share\/fnm\/node-versions\/v\d+\.\d+\.\d+\/installation)$/.test(prefix.slice(home.length))) return;
  const root = join(prefix, "lib/node_modules/@openai/codex");
  const node = join(bin, "node");
  const npm = join(prefix, "lib/node_modules/npm/bin/npm-cli.js");
  const target = join(root, "bin/codex.js");
  if (![target, "../lib/node_modules/@openai/codex/bin/codex.js"].includes(readlinkSync(path)) ||
      realpathSync(join(bin, "npm")) !== npm ||
      existsSync(join(home, ".npmrc")) || existsSync(join(prefix, "etc/npmrc")) ||
      Object.keys(process.env).some(key => /^npm_config_(registry|userconfig|globalconfig)$/i.test(key))) return;
  directories(home, dirname(npm));
  owned(node);
  owned(npm);
  directories(home, dirname(root));
  return { prefix, root, node, npm, target, platform: process.platform + "-" + process.arch };
}

export function npmPackage(home: string, root: string, version: string, platform: string) {
  directories(home, join(root, "bin"));
  if (!(owned(join(root, "bin/codex.js")).mode & 0o100)) return;
  const pkg = packageInfo(root);
  const alias = "@openai/codex-" + platform;
  const native = join(root, "node_modules", alias);
  directories(home, native);
  const arch = packageInfo(native);
  if (pkg.name !== "@openai/codex" || pkg.version !== version || pkg.bin?.codex !== "bin/codex.js" ||
      pkg.optionalDependencies?.[alias] !== "npm:@openai/codex@" + version + "-" + platform ||
      arch.name !== pkg.name || arch.version !== version + "-" + platform) return;
  const binary = codexBinary(home, native);
  return { pkg, arch, alias, binary };
}
