import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { DEFAULT_DICTATION_SETTINGS, type DictationSettings } from "@wollipog/protocol";
import { DatabaseSync } from "node:sqlite";
import { ControlPlaneDb } from "./db.js";
import { DictationKeyInputError, DictationKeys } from "./dictation-keys.js";

const ada = { userId: "user_ada", organizationId: "org_one" };
const ben = { userId: "user_ben", organizationId: "org_one" };
const cat = { userId: "user_cat", organizationId: "org_two" };
const POSIX = process.platform !== "win32";

function withKeys(run: (keys: DictationKeys, directory: string, root: string) => void): void {
  const root = mkdtempSync(join(tmpdir(), "dictation-keys-"));
  const directory = join(root, "keys");
  try { run(new DictationKeys(directory), directory, root); } finally { rmSync(root, { recursive: true, force: true }); }
}

test("a person's own key comes before the organization's, and nobody else's is used", () => withKeys((keys) => {
  assert.equal(keys.resolve(ada), null);
  keys.write({ kind: "organization", organizationId: "org_one" }, "sk-or-shared");
  assert.deepEqual(keys.resolve(ada), { key: "sk-or-shared", source: "organization" });
  keys.write({ kind: "personal", userId: ada.userId }, "  sk-or-ada\n");
  assert.deepEqual(keys.resolve(ada), { key: "sk-or-ada", source: "personal" });
  assert.deepEqual(keys.resolve(ben), { key: "sk-or-shared", source: "organization" });
  assert.equal(keys.resolve(cat), null);
  // One id used as a person and as an organization names two different keys.
  assert.equal(keys.resolve({ userId: "org_one", organizationId: ada.userId }), null);
  keys.delete({ kind: "personal", userId: ada.userId });
  assert.deepEqual(keys.resolve(ada), { key: "sk-or-shared", source: "organization" });
  keys.delete({ kind: "organization", organizationId: "org_one" });
  assert.equal(keys.resolve(ada), null);
}));

test("key files are private and a replacement leaves nothing behind", { skip: !POSIX }, () => withKeys((keys, directory) => {
  mkdirSync(directory);
  chmodSync(directory, 0o755);
  keys.write({ kind: "personal", userId: ada.userId }, "sk-or-first");
  keys.write({ kind: "personal", userId: ada.userId }, "sk-or-second");
  const [file, ...others] = readdirSync(directory);
  assert.deepEqual(others, []);
  assert.ok(!file!.includes(ada.userId));
  assert.equal(statSync(join(directory, file!)).mode & 0o777, 0o600);
  assert.equal(statSync(directory).mode & 0o777, 0o700);
  assert.equal(readFileSync(join(directory, file!), "utf8"), "sk-or-second");
}));

test("a symlinked key file or folder is neither read nor written", { skip: !POSIX }, () => withKeys((keys, directory, root) => {
  const owner = { kind: "personal", userId: ada.userId } as const;
  keys.write(owner, "sk-or-first");
  const file = join(directory, readdirSync(directory)[0]!);
  const outside = join(root, "outside");
  writeFileSync(outside, "sk-or-outside");
  rmSync(file);
  symlinkSync(outside, file);
  assert.equal(keys.read(owner), null);
  assert.throws(() => keys.write(owner, "sk-or-new"), /symlinked/);
  assert.equal(readFileSync(outside, "utf8"), "sk-or-outside");

  const linked = join(root, "linked");
  symlinkSync(directory, linked);
  const throughLink = new DictationKeys(linked);
  assert.equal(throughLink.read(owner), null);
  assert.throws(() => throughLink.write(owner, "sk-or-new"), /unsafe/);
  assert.throws(() => throughLink.delete(owner), /unsafe/);
}));

test("an own key that cannot be read never makes the organization pay", { skip: !POSIX }, () => withKeys((keys, directory) => {
  keys.write({ kind: "personal", userId: ada.userId }, "sk-or-ada");
  const file = join(directory, readdirSync(directory)[0]!);
  keys.write({ kind: "organization", organizationId: "org_one" }, "sk-or-shared");
  writeFileSync(file, "");
  assert.equal(keys.resolve(ada), null);
  assert.equal(keys.resolve(ben)?.key, "sk-or-shared");
  keys.write({ kind: "personal", userId: ada.userId }, "sk-or-again");
  assert.equal(keys.resolve(ada)?.key, "sk-or-again", "entering the key again repairs it");
}));

test("a value that cannot be a key is refused without being repeated", () => withKeys((keys) => {
  for (const value of ["", "   ", "two words", "line\nbreak", "naïve", "x".repeat(513)]) {
    assert.throws(() => keys.write({ kind: "personal", userId: ada.userId }, value), (error: unknown) =>
      error instanceof DictationKeyInputError && error.message === "Enter a valid OpenRouter API key.");
  }
  assert.equal(keys.resolve(ada), null);
}));

test("dictation settings default until saved, survive reopening and an upgrade, and hold no key", () => {
  const root = mkdtempSync(join(tmpdir(), "dictation-settings-"));
  const path = join(root, "db.sqlite");
  const chosen: DictationSettings = {
    transcriptionModel: "deepgram/nova-3",
    cleanup: { kind: "off" },
    vocabulary: ["Wollipog", "Tailscale"],
    language: "sv",
  };
  try {
    let db = ControlPlaneDb.open(path);
    const { userId } = db.localIdentityContext();
    db.close();
    const old = new DatabaseSync(path);
    old.exec("DROP TABLE dictation_settings");
    old.close();
    db = ControlPlaneDb.open(path);
    assert.deepEqual(db.dictationSettings(userId), DEFAULT_DICTATION_SETTINGS);
    db.setDictationSettings(userId, chosen);
    db.close();
    db = ControlPlaneDb.open(path);
    assert.deepEqual(db.dictationSettings(userId), chosen);
    assert.deepEqual(db.dictationSettings("user_someone_else"), DEFAULT_DICTATION_SETTINGS);
    for (const bad of [
      { ...chosen, transcriptionModel: "nova" },
      { ...chosen, cleanup: { kind: "off", model: "a/b" } },
      { ...chosen, language: "Swedish" },
      { ...chosen, vocabulary: Array.from({ length: 101 }, (_, index) => `term ${index}`) },
      { ...chosen, vocabulary: ["x".repeat(2_001)] },
      { ...chosen, apiKey: "sk-or-secret" },
    ]) assert.throws(() => db.setDictationSettings(userId, bad as DictationSettings), /invalid dictation settings/);
    assert.deepEqual(db.dictationSettings(userId), chosen);
    db.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
