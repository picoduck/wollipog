import { posix, win32 } from "node:path";

/** Remove the runner's package-manager launch context before applying project/provider overrides.
 * Config names alone do not establish a script launch: npm_config_registry, for example, may be
 * a deliberate global setting. Within a lifecycle launch npm_* values belong to the parent
 * script; projects can opt back in through their explicit launch environment.
 */
export function scrubPackageManagerEnvironment(
  environment: Readonly<NodeJS.ProcessEnv>,
  platform: NodeJS.Platform = process.platform,
): NodeJS.ProcessEnv {
  const result = { ...environment };
  const entries = new Map(Object.entries(environment).map(([key, value]) => [key.toLowerCase(), value]));
  const lifecycle = Boolean(entries.get("npm_lifecycle_event") || entries.get("npm_lifecycle_script") || entries.get("pnpm_script_src_dir"));
  const paths = platform === "win32" ? win32 : posix;
  const normalize = (value: string) => {
    const normalized = paths.normalize(value).replace(/[\\/]+$/u, "");
    return platform === "win32" || platform === "darwin" ? normalized.toLowerCase() : normalized;
  };
  const injected = new Set<string>();
  if (lifecycle) {
    const source = entries.get("pnpm_script_src_dir");
    const manifest = entries.get("npm_package_json");
    for (const directory of [source, manifest ? paths.dirname(manifest) : undefined]) {
      if (directory && paths.isAbsolute(directory)) injected.add(normalize(paths.join(directory, "node_modules", ".bin")));
    }
    const execpath = entries.get("npm_execpath");
    if (execpath && paths.isAbsolute(execpath) && /^pnpm\.(?:mjs|cjs|js)$/iu.test(paths.basename(execpath))) {
      injected.add(normalize(paths.join(paths.dirname(execpath), "..", "dist", "node-gyp-bin")));
    }
  }
  for (const [key, value] of Object.entries(result)) {
    const name = key.toLowerCase();
    if ((lifecycle && (name.startsWith("npm_") || name.startsWith("pnpm_config_"))) ||
        /^(?:corepack_root|pnpm_script_src_dir|npm_execpath|npm_node_execpath|npm_config_user_agent|npm_lifecycle_.+)$/u.test(name)) {
      delete result[key];
    } else if (name === "path" && value !== undefined && injected.size > 0) {
      // Exact evidence-derived matches only. Keep other projects' bins, ordinary entries, empty
      // entries and ordering; never delete every node_modules/.bin or Corepack-looking path.
      result[key] = value.split(platform === "win32" ? ";" : ":")
        .filter((entry) => !injected.has(normalize(entry))).join(platform === "win32" ? ";" : ":");
    }
  }
  return result;
}
