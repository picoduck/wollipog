/** Protected runner credential rotation. */
import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { scopedRunnerCredentialFile, type RunnerDataDirIdentity } from "./runner-data-dir.js";
export { deriveControlPlaneHttpUrl as deriveCpHttpUrl } from "./control-plane-transport.js";

export interface StagedRunnerCredentialFile {
  activePath: string;
  promote(): string;
  discard(): void;
}

/** Stage a replacement beside the protected active credential without changing what runner
 * consumers read. The WebSocket `registered` acknowledgement is the cutover boundary: only then
 * does promote atomically replace the active file. Rejection/disconnect can leave the old active
 * credential untouched. */
export function stageRunnerCredentialFile(
  dataDir: string,
  token: string,
  identity?: RunnerDataDirIdentity,
): StagedRunnerCredentialFile {
  const activePath = identity
    ? scopedRunnerCredentialFile(dataDir, identity)
    : join(dataDir, "credentials", "active-runner-token");
  const dir = dirname(activePath);
  const stagedPath = join(dir, `.pending-runner-token-${process.pid}-${randomUUID()}`);
  // A user manager can inherit umask 0002. Group-writable parents would make
  // owner-checked SSH service cleanup unsafe, even when the token is private.
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  writeFileSync(stagedPath, token, { mode: 0o600, flag: "wx" });
  try { chmodSync(stagedPath, 0o600); } catch { /* Windows ACLs are managed by the owning account */ }
  let staged = true;
  return {
    activePath,
    promote() {
      if (!staged) return activePath;
      renameSync(stagedPath, activePath);
      try { chmodSync(activePath, 0o600); } catch { /* Windows ACLs are managed by the owning account */ }
      staged = false;
      return activePath;
    },
    discard() {
      if (!staged) return;
      rmSync(stagedPath, { force: true });
      staged = false;
    },
  };
}
