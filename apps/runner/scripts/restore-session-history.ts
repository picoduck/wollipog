import { createHash } from "node:crypto";
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { acquireRunnerDataDirLease, runnerDataDirOwnerHash } from "../src/runner-data-dir.js";
import { SessionStore } from "../src/session-store.js";

/** Offline only. The digest must come from the trusted operator who verified the original
 * runner records, independently of the file being restored. Never attempt owner migration. */
export function restoreSessionHistory(dataDir: string, id: string, file: string, digest: string): number {
  const root = realpathSync(dataDir);
  if (!/^[a-zA-Z0-9_-]+$/.test(id) || !lstatSync(join(root, "sessions")).isDirectory() ||
      !lstatSync(join(root, "sessions", id)).isDirectory()) throw new Error("Invalid session directory");
  const copy = readFileSync(file);
  if (createHash("sha256").update(copy).digest("hex") !== digest) throw new Error("Recovery digest mismatch");
  const input = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(copy));
  const owner = JSON.parse(readFileSync(join(root, ".wollipog-runner-owner-v2.json"), "utf8"));
  if (input.sessionId !== id || owner.version !== 2 || owner.ownerHash !== runnerDataDirOwnerHash(input)) {
    throw new Error("Recovery runner or session mismatch");
  }
  const lease = acquireRunnerDataDirLease(root, input);
  try {
    if (lease.dataDir !== root) throw new Error("Runner directory mismatch");
    return new SessionStore(join(root, "sessions")).restoreHistoryGap(id, input);
  } finally {
    lease.release();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  if (args.length !== 4) throw new Error("Expected DATA_DIR SESSION_ID VERIFIED_COPY SHA256");
  console.log(`Restored ${restoreSessionHistory(args[0]!, args[1]!, args[2]!, args[3]!)} missing events`);
}
