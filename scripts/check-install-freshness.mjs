import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { isDeepStrictEqual } from "node:util";
import { pathToFileURL } from "node:url";

const mapping = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

function documents(source, path, parseAllDocuments) {
  const docs = parseAllDocuments(source);
  if (!docs.length || docs.some((doc) => doc.errors.length || doc.warnings.length)) {
    throw new Error(`Invalid YAML lockfile: ${path}`);
  }
  return docs.map((doc) => {
    const value = doc.toJS({ maxAliasCount: 100 });
    if (!mapping(value) || !["string", "number"].includes(typeof value.lockfileVersion) ||
        !mapping(value.importers) || !Object.keys(value.importers).length ||
        !Object.values(value.importers).every(mapping)) {
      throw new Error(`Invalid lockfile document: ${path}`);
    }
    return value;
  });
}

function environment(doc) {
  return Object.values(doc.importers).some((importer) => "packageManagerDependencies" in importer);
}

function validEnvironment(doc) {
  return environment(doc) && !("settings" in doc) && Object.values(doc.importers).every((importer) =>
    mapping(importer.packageManagerDependencies) && Object.keys(importer).every((key) =>
      key === "packageManagerDependencies" || key === "configDependencies"));
}

export function checkInstallFreshness(wantedPath = "pnpm-lock.yaml", installedPath = "node_modules/.pnpm/lock.yaml") {
  // Read both inputs before loading installed code: a new analysis checkout has
  // neither the installed lock nor the parser, and must report the missing lock.
  const decode = (path) => new TextDecoder("utf-8", { fatal: true }).decode(readFileSync(path));
  const installedSource = decode(installedPath);
  const wantedSource = decode(wantedPath);
  // Reuse the workspace's declared parser with pnpm's isolated dependency layout.
  const { parseAllDocuments } = createRequire(new URL("../packages/protocol/package.json", import.meta.url))("yaml");
  const wanted = documents(wantedSource, wantedPath, parseAllDocuments);
  const installed = documents(installedSource, installedPath, parseAllDocuments);
  // pnpm 12 prefixes the project lock with its package-manager environment lock.
  // Fail closed on unknown/ambiguous layouts instead of guessing which document wins.
  if (wanted.length > 2 || installed.length !== 1 || environment(installed[0]) ||
      (wanted.length === 2 && (!validEnvironment(wanted[0]) || environment(wanted[1]))) ||
      (wanted.length === 1 && environment(wanted[0]))) {
    throw new Error("Unsupported lockfile document layout");
  }
  if (!isDeepStrictEqual(wanted.at(-1), installed[0])) {
    throw new Error("Installed project lockfile differs from the wanted project lockfile");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    checkInstallFreshness(...process.argv.slice(2));
    console.log("Installed project lockfile matches");
  } catch (error) {
    console.error(`Install freshness failed: ${error.message}`);
    process.exitCode = 1;
  }
}
