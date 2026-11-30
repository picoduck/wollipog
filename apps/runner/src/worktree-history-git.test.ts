import assert from "node:assert/strict";
import { execFileSync } from "@wollipog/test-support/bounded-child-process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { AgentContext } from "@wollipog/protocol";
import { runWorktreeHistoryGit } from "./worktree-history-git.js";

type FixtureGit = (...args: string[]) => string;

async function checkGraftOverride(context: AgentContext, cwd: string, git: FixtureGit,
  writeGrafts: (contents: string) => void): Promise<void> {
  git("init", "--quiet");
  git("config", "user.name", "Test");
  git("config", "user.email", "test@example.com");
  git("config", "core.commitGraph", "true");
  assert.equal(git("config", "--type=bool", "--get", "core.commitGraph"), "true");
  assert.equal((await runWorktreeHistoryGit(context, ["config", "--type=bool", "--get", "core.commitGraph"], { cwd }))
    .stdout.trim(), "false");
  const commit = (message: string) => {
    git("commit", "--quiet", "--allow-empty", "-m", message);
    return git("rev-parse", "HEAD");
  };
  const parent = commit("parent");
  const base = commit("base");
  git("checkout", "--quiet", "--detach", parent);
  const tip = commit("tip");
  const args = ["rev-list", "--count", `${base}..${tip}`];
  assert.equal(git(...args), "1");
  writeGrafts(`${base} ${parent} ${tip}\n`);
  assert.equal(git(...args), "0");
  assert.equal((await runWorktreeHistoryGit(context, args, { cwd })).stdout.trim(), "1");
}

test("native Git retirement reads ignore info/grafts and disable the commit graph", async (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "wollipog-native-grafts-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  await checkGraftOverride({ kind: "native" }, cwd,
    (...args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim(),
    (contents) => writeFileSync(join(cwd, ".git", "info", "grafts"), contents));
});

const distro = process.env.WOLLIPOG_TEST_WSL_DISTRO;
const hasWsl = process.platform === "win32" && !!distro;
test("WSL Git retirement reads ignore info/grafts and disable the commit graph", { skip: !hasWsl }, async (t) => {
  assert.ok(distro);
  const wsl = (args: string[], input?: string) =>
    execFileSync("wsl.exe", ["-d", distro, "--exec", ...args], { encoding: "utf8", input }).trim();
  const cwd = wsl(["mktemp", "-d", "/tmp/wollipog-wsl-grafts-XXXXXX"]);
  t.after(() => { wsl(["rm", "-rf", "--", cwd]); });
  await checkGraftOverride({ kind: "wsl", distro }, cwd, (...args) => wsl(["git", "-C", cwd, ...args]),
    (contents) => { wsl(["tee", `${cwd}/.git/info/grafts`], contents); });
});
