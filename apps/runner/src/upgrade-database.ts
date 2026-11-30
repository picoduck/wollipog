import {
  closeSync, constants, copyFileSync, fchmodSync, fchownSync, fstatSync, fsyncSync, lstatSync,
  mkdtempSync, openSync, renameSync, rmSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { backup, DatabaseSync } from "node:sqlite";

const SIDECARS = ["-wal", "-shm", "-journal"];

function fileAt(path: string) {
  try {
    const stat = lstatSync(path);
    if (!stat.isFile()) throw new Error(`not a regular file: ${path}`);
    return stat;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function sync(path: string, mode?: number, owner?: { uid: number; gid: number }) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    if (owner) {
      const current = fstatSync(fd);
      if (current.uid !== owner.uid || current.gid !== owner.gid) fchownSync(fd, owner.uid, owner.gid);
    }
    if (mode !== undefined) fchmodSync(fd, mode);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

/** Both operations require the control plane to be stopped. Never copy a live SQLite main file. */
export async function snapshotUpgradeDatabase(path: string) {
  const original = fileAt(path);
  const sidecars = SIDECARS.map(suffix => path + suffix);
  if (sidecars.map(fileAt).some(Boolean) && !original) throw new Error("SQLite sidecars exist without a database");
  const directory = mkdtempSync(`${path}.upgrade-`);
  const snapshot = join(directory, "pre-upgrade.db");
  try {
    if (original) {
      const db = new DatabaseSync(path, { readOnly: true });
      try { await backup(db, snapshot); } finally { db.close(); }
      sync(snapshot, 0o600);
    }
    sync(directory);
    sync(dirname(path));
  } catch (error) {
    rmSync(directory, { recursive: true, force: true });
    throw error;
  }

  return {
    snapshot: original ? snapshot : null,
    directory,
    discard: () => rmSync(directory, { recursive: true, force: true }),
    restore() {
      const replacement = join(directory, "restore.db");
      if (original) {
        copyFileSync(snapshot, replacement, constants.COPYFILE_EXCL);
        sync(replacement, original.mode & 0o777, original);
      }
      // Keep the attempted generation and its journals together for manual recovery. Sidecars
      // must leave the live path before an older SQLite reader opens the restored snapshot.
      const files = [path, ...sidecars].filter(candidate => fileAt(candidate));
      for (const file of files) renameSync(file, join(directory, `attempted.db${file.slice(path.length)}`));
      if (original) renameSync(replacement, path);
      sync(directory);
      sync(dirname(path));
    },
  };
}
