import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import type { DictationKeySource } from "@wollipog/protocol";

const MAX_KEY_BYTES = 512;

export type DictationKeyOwner = { kind: "personal"; userId: string } | { kind: "organization"; organizationId: string };

/** The value is not one OpenRouter could have issued. The message never repeats it. */
export class DictationKeyInputError extends Error {}

/**
 * The OpenRouter keys for voice dictation: one file per person and per organization, readable only
 * by the account that runs the control plane. They stay out of SQLite, so a database backup holds
 * no key, and a key is only ever read for the request that uses it.
 */
export class DictationKeys {
  constructor(private readonly directory: string) {}

  /**
   * The key a person's dictation uses: their own, else their organization's. An own key that is
   * there but cannot be read counts as none at all, so the organization never pays in its place.
   */
  resolve(person: { userId: string; organizationId: string }): { key: string; source: DictationKeySource } | null {
    const own = this.read({ kind: "personal", userId: person.userId });
    if (own) return { key: own, source: "personal" };
    if (this.present({ kind: "personal", userId: person.userId })) return null;
    const shared = this.read({ kind: "organization", organizationId: person.organizationId });
    return shared ? { key: shared, source: "organization" } : null;
  }

  private present(owner: DictationKeyOwner): boolean {
    try { return lstatSync(this.file(owner), { throwIfNoEntry: false }) !== undefined; } catch { return true; }
  }

  /** Null when there is no key, or its file or folder is not one this class wrote. */
  read(owner: DictationKeyOwner): string | null {
    let fd: number | undefined;
    try {
      this.assertSafeDirectory();
      const file = this.file(owner);
      if (lstatSync(file).isSymbolicLink()) return null;
      fd = openSync(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_KEY_BYTES) return null;
      return validKey(readFileSync(fd, "utf8"));
    } catch {
      return null;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  }

  write(owner: DictationKeyOwner, value: string): void {
    const key = validKey(value.trim());
    if (!key) throw new DictationKeyInputError("Enter a valid OpenRouter API key.");
    mkdirSync(this.directory, { recursive: true, mode: 0o700 });
    this.assertSafeDirectory();
    try { chmodSync(this.directory, 0o700); } catch { /* Windows ACLs are owned by the service account. */ }
    const file = this.file(owner);
    if (existsSync(file) && lstatSync(file).isSymbolicLink()) {
      throw new Error("refusing to replace a symlinked dictation key file");
    }
    const temp = join(this.directory, `.${basename(file)}.${process.pid}.${randomUUID()}.tmp`);
    try {
      const fd = openSync(temp, "wx", 0o600);
      try {
        writeFileSync(fd, key, "utf8");
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(temp, file);
    } finally {
      rmSync(temp, { force: true });
    }
  }

  delete(owner: DictationKeyOwner): void {
    if (!existsSync(this.directory)) return;
    this.assertSafeDirectory();
    rmSync(this.file(owner), { force: true });
  }

  /** Named by a digest, so an id never has to be a safe file name. */
  private file(owner: DictationKeyOwner): string {
    const id = owner.kind === "personal" ? owner.userId : owner.organizationId;
    return join(this.directory, `${owner.kind}-${createHash("sha256").update(id).digest("hex")}.key`);
  }

  private assertSafeDirectory(): void {
    const stat = lstatSync(this.directory);
    if (stat.isSymbolicLink() || !stat.isDirectory()) throw new Error("unsafe dictation key directory");
  }
}

function validKey(value: string): string | null {
  return Buffer.byteLength(value, "utf8") <= MAX_KEY_BYTES && /^[\x21-\x7e]+$/u.test(value) ? value : null;
}
