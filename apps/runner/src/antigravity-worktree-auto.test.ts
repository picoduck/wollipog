import assert from "node:assert/strict";
import { linkSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { skillVersionDigest } from "@wollipog/protocol/skills-digest";
import { assignedAntigravitySkillReader } from "./antigravity-skill-read.js";
import { reconcileSkills } from "./skills.js";
import { antigravityPermissionContext } from "./antigravity-tool-operation.js";
import { antigravityWorktreeAgentControlCall, antigravityWorktreeAutoAllows } from "./antigravity-worktree-auto.js";

test("Worktree Auto binds a native skill read to one current managed copy in a read-only mount", {
  skip: process.platform !== "linux",
}, async (t) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "auto-skills-")));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const home = join(base, "home");
  const dataDir = join(base, "data");
  const root = join(base, "worktrees", "selected");
  mkdirSync(root, { recursive: true });
  mkdirSync(home);
  const name = "alpha";
  const files = [{ path: "SKILL.md", encoding: "utf8" as const, content: "---\nname: alpha\ndescription: Test\n---\n" }];
  const versionDigest = skillVersionDigest(files);
  await reconcileSkills({ home, dataDir, agents: [], desired: [{ name, files, versionDigest, targets: [] }] });
  const Path = join(home, ".agents", "skills", name, "SKILL.md");
  const stored = realpathSync(Path);
  let current: string | undefined = versionDigest;
  const reader = (readOnlyBinds: string[]) => assignedAntigravitySkillReader({
    home, dataDir, digest: key => key === name ? current : undefined,
  }, { backend: "bwrap", command: "bwrap", args: [], network: "inherit", readOnlyBinds,
    writableBinds: [home, dataDir].map(target => ({ source: target, target })),
    protectedWorktree: { parent: dirname(root), path: root, gitWritableRoots: [] } });
  const check = reader([home, dataDir]);
  assert.equal(reader([home])(Path), false);
  assert.equal(reader([dataDir])(Path), false);
  const allows = (extra = {}) => antigravityWorktreeAutoAllows(root, {
    name: "read_file", kind: "read", toolCallId: "1", rawInput: { Path }, ...extra,
  }, root, check);
  assert.equal(allows({ locations: [{ path: Path }] }), true);
  for (const extra of [
    { toolCallId: "" }, { args: { Path: stored } }, { locations: [{ path: stored }] },
    { rawInput: { Path, Content: "write" } }, { rawInput: { Path, TargetFile: Path } },
    { rawInput: { Path, ByteOffset: -1 } }, { rawInput: { Path: stored } },
    { rawInput: { Path: Path.replace("/alpha/", "/other/../alpha/") } },
    { rawInput: { Path: join(dirname(Path), "other.md") } },
    { name: "run_command", kind: "execute", rawInput: { CommandLine: `cat ${Path}`, Cwd: root } },
  ]) assert.equal(allows(extra), false, JSON.stringify(extra));
  current = undefined;
  assert.equal(allows(), false);
  current = "0".repeat(64);
  assert.equal(allows(), false);
  current = versionDigest;
  writeFileSync(stored, "substituted");
  assert.equal(allows(), false);
  writeFileSync(stored, files[0]!.content);
  assert.equal(allows(), true);
  const other = join(base, "other");
  renameSync(stored, other);
  linkSync(other, stored);
  assert.equal(allows(), false);
  rmSync(stored);
  symlinkSync(other, stored);
  assert.equal(allows(), false);
  rmSync(stored);
  renameSync(other, stored);
  rmSync(dirname(Path));
  symlinkSync(root, dirname(Path));
  writeFileSync(join(root, "SKILL.md"), files[0]!.content);
  assert.equal(allows(), false);
});

test("Antigravity worktree Auto allows literal local commands and keeps other requests interactive", {
  skip: process.platform !== "linux",
}, (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "wollipog-antigravity-auto-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "notes.txt"), "fixture");
  writeFileSync(join(root, "space name.txt"), "fixture");
  mkdirSync(join(root, "subdir"));
  symlinkSync(dirname(root), join(root, "outside"), "dir");
  const allows = (CommandLine: string, Cwd = root, extra = {}) => antigravityWorktreeAutoAllows(root, {
    name: "run_command", kind: "execute", title: "git status", rawInput: { CommandLine, Cwd, ...extra },
  });
  for (const command of [
    "pwd", "ls -lah", 'cat "space name.txt"', "rg -n 'note|text' notes.txt", "rg --files subdir",
    "grep -r fixture subdir", "git status", "git status --short", "git diff --cached -- notes.txt",
    "git log -3 --oneline", "git show HEAD", "git branch --list", "git rev-parse --show-toplevel",
    "git grep -n 'note|text' -- subdir", 'git grep -F fixture -- "space name.txt"',
    'git show HEAD -- notes.txt "space name.txt"', "git show HEAD -- historical.txt",
    "rg -n -A 2 -B 1 -C 3 --glob '!*.test.ts' fixture subdir",
    "rg fixture --glob '*.txt' -- notes.txt", "rg --context 2 --files --glob '*.txt' subdir",
    "find subdir -name '*.test.ts' | sort", "find . -type f -name 'notes*'",
    "git ls-files --others --exclude-standard", "git add -A", 'git add -- "space name.txt"',
    'git commit -m "Update the notes (Refs #123)"', "git restore --staged notes.txt", "git stash list",
    "git checkout -- notes.txt", "git reset",
    "git reset --mixed -- notes.txt", "git rm --cached notes.txt", "git mv notes.txt new.txt",
  ]) assert.equal(allows(command), true, command);
  for (const command of [
    "git push --dry-run", "git fetch", "git pull", "git clone origin", "git remote -v", "git submodule update",
    "git config core.hooksPath tmp", "git -c core.hooksPath=tmp commit -m test", "git --git-dir=.git status",
    "git --work-tree=/etc status", "git -C subdir status", "git merge main", "git rebase main",
    "git reset --hard", "git reset --mixed HEAD^", "git reset main", "git checkout origin/main",
    "git checkout --no-guess origin/main", "git switch origin/main", "git switch --detach HEAD",
    "git switch --no-guess main", "git checkout --recurse-submodules -- notes.txt", "git branch -D main",
    "git stash", "git stash push -u", "git stash apply", "git stash pop", "git stash drop", "git stash show",
    "git commit --no-verify -m test", "git commit -F /etc/passwd", "git add --pathspec-from-file=notes.txt",
    "git diff --output=../other", "git diff --no-index notes.txt /etc/passwd", "git show --ext-diff HEAD",
    "git grep -f /etc/passwd -- notes.txt", "git grep fixture HEAD -- notes.txt",
    "git grep --recurse-submodules fixture", "git grep fixture -- ../outside", "git grep fixture -- outside/file",
    "git show HEAD -- ../outside", "git show HEAD -- outside/file", "git show HEAD:/etc/passwd",
    "git show HEAD -- ':(glob)*'", "rg -A --pre fixture subdir", "rg -B -1 fixture subdir",
    "rg --glob '../*.txt' fixture .", "rg --glob '!/etc/*' fixture .", "rg --glob *.txt fixture .",
    "rg --glob '*.txt' fixture outside", "rg fixture --follow .",
    "find -L . -name '*.txt'", "find ../ -name '*.txt'", "find outside -name '*.txt'",
    "find notes.txt -type f", "find . -exec cat /etc/passwd ';'", "find . -delete",
    "find . -name '*.ts' -fprint notes.txt", "find . -ok cat '{}' ';'", "find . -print",
    "find . -name '*.ts' -o -type f", "find . -type -exec",
    "git rev-parse --sq", "git add -- .git", "git add -- ../outside", "git add -- ':(glob)*'",
    "git status && git push", "git status; pwd", "pwd | cat", "git status > ../outside",
    "git status\nls", "git status # comment", "GIT_DIR=/tmp git status", "bash -c 'git status'",
    'git commit -m "$(pwd)"', 'git commit -m "`pwd`"', "git add notes*", "git add 'notes*'",
    "git add -- ./subdir/../../outside", "rg --pre=sh test notes.txt", "rg test notes.txt --pre=sh",
    "ls -R", "cat /etc/passwd", "cat ../notes.txt", "cat .git", "curl https://example.invalid",
    "pnpm test", "node script.js", "gh pr view", "wollipog session get",
  ]) assert.equal(allows(command), false, command);
  assert.equal(allows("git grep -n fixture -- notes.txt", root, { Blocking: true, explanation: "Search notes." }), true);
  assert.equal(allows("git status", root, { Blocking: "true" }), false);
  assert.equal(allows("git status", root, { BypassSandbox: true }), false);
  assert.equal(allows("git status", join(root, "subdir")), false, "Git must run at the protected repository root");
  assert.equal(allows("ls", join(root, "subdir")), true);
  assert.equal(allows("git status", dirname(root)), false);
  assert.equal(allows("git status", root, { workingDirectory: "/etc" }), false, "unknown input fields fail closed");
});

test("Antigravity worktree Auto allows contained read-only pipelines and literal search escapes", {
  skip: process.platform !== "linux",
}, (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "wollipog-antigravity-pipeline-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const path of ["notes.txt", String.raw`back\slash.txt`, "=sh"]) writeFileSync(join(root, path), "name(");
  symlinkSync(dirname(root), join(root, "outside"), "dir");
  const allows = (CommandLine: string, Cwd = root) => antigravityWorktreeAutoAllows(root, {
    name: "run_command", kind: "execute", rawInput: { CommandLine, Cwd },
  });
  const search = 'rg -n "name|fixture" notes.txt';
  for (const command of [
    `${search} | head -n 20`, `${search} | wc -l`, `${search}|wc -l`,
    `${search} | tail -n 5 | grep -F name | wc -l`,
    `cat notes.txt | tr a-z A-Z | awk '{print $1}'`,
    String.raw`rg -n 'name\(' notes.txt`, String.raw`rg -n "name\(" notes.txt`,
    String.raw`rg -n "fixture|name\(" notes.txt | head -n 40`,
    String.raw`grep -n -- 'name\(' notes.txt`, String.raw`grep -n 'name\\' notes.txt`,
    String.raw`grep -n 'name\$' notes.txt`, String.raw`grep -n "name\!" notes.txt`,
  ]) assert.equal(allows(command), true, command);

  for (const suffix of [
    "| head -n 20 notes.txt", "| grep -f notes.txt", "| tee notes.txt", "| tail -f",
    "| awk '{system(\"pwd\")}'", "| awk \"{print $1}\"", "| cat", "| wc -l |",
    "| | wc -l", "|& head -n 20", "; pwd", "&& pwd", "|| pwd", "&", "> /dev/null",
    "| wc -l > notes.txt", "| grep $PATTERN", "| grep $(pwd)", "| grep `pwd`",
    "| head -n 20 # comment", "| (wc -l)", "| wc -l \n",
  ]) assert.equal(allows(`${search} ${suffix}`), false, suffix);
  for (const command of [
    "echo name | wc -l", "git add notes.txt | wc -l", "git commit -m note | head -n 20",
    "cat ../notes.txt | wc -l", "rg name /etc/passwd | wc -l", "rg name outside/file | wc -l",
    "rg name =sh | wc -l", "| wc -l", "(rg name notes.txt) | wc -l",
    'rg "name"notes.txt | wc -l', "rg name notes.* | wc -l",
    String.raw`rg "name\$" notes.txt`, 'rg "name\\`" notes.txt',
    String.raw`rg "name\"" notes.txt`, String.raw`rg "name\\" notes.txt`,
    'rg "name\\\n(" notes.txt', String.raw`rg name\( notes.txt`,
    String.raw`rg name 'back\slash.txt'`, String.raw`rg name "back\slash.txt" | wc -l`,
    String.raw`rg --files 'back\slash.txt'`, String.raw`rg '-\n' name notes.txt`,
    String.raw`cat 'back\slash.txt'`, String.raw`git commit -m 'name\('`,
  ]) assert.equal(allows(command), false, command);
  assert.equal(allows(`${search} | wc -l`, dirname(root)), false);
});

test("Antigravity worktree Auto checks tool identity and the physical location of every file", {
  skip: process.platform !== "linux",
}, (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "wollipog-antigravity-files-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const root = join(dir, "worktree");
  mkdirSync(root);
  writeFileSync(join(root, "inside"), "");
  writeFileSync(join(root, "other-inside"), "");
  const outside = join(dir, "outside");
  writeFileSync(outside, "");
  symlinkSync(outside, join(root, "alias"), "file");
  symlinkSync(join(dir, "missing"), join(root, "dangling"), "file");
  // Even with the conversation's proven folder, file targets must be absolute.
  const allowsEdit = (path: string, extra = {}) => antigravityWorktreeAutoAllows(root, {
    name: "write_file", kind: "edit", rawInput: { path }, ...extra,
  }, root);
  const at = (path: string) => `${root}/${path}`;
  assert.equal(allowsEdit(at("inside")), true);
  assert.equal(allowsEdit(at("new")), true);
  assert.equal(allowsEdit(at("new/subdir/file")), true);
  assert.equal(antigravityWorktreeAutoAllows(root, {
    name: "view_file", kind: "read", rawInput: { AbsolutePath: join(root, "inside"), StartLine: 1 },
  }), true);
  for (const [name, rawInput] of [
    ["write_to_file", { TargetFile: join(root, "new"), CodeContent: "notes", Append: true }],
    ["replace_file_content", { target_file: join(root, "inside"), TargetContent: "note", ReplacementContent: "notes" }],
    ["multi_replace_file_content", { TargetFile: join(root, "inside"), ReplacementChunks: [] }],
  ] as const) {
    assert.equal(antigravityWorktreeAutoAllows(root, {
      name, kind: "edit", rawInput: { ...rawInput, explanation: "Update notes." },
    }), true, name);
  }
  for (const path of [".git", "../outside", "alias", "dangling", "dangling/new", "*"]) {
    assert.equal(allowsEdit(at(path)), false, path);
  }
  assert.equal(allowsEdit(outside), false);
  for (const path of ["inside", "new", "./inside", "new/subdir/file"]) {
    assert.equal(allowsEdit(path), false, `relative ${path}: agy's file-tool base is unproven`);
  }
  assert.equal(allowsEdit(at("inside"), { locations: [{ path: at("inside") }] }), true);
  assert.equal(allowsEdit(at("inside"), { locations: [{ path: "inside" }] }), false, "relative location");
  assert.equal(allowsEdit(at("inside"), { locations: [{ path: outside }] }), false);
  assert.equal(allowsEdit(at("inside"), { locations: [{ path: at("other-inside") }] }), false);
  assert.equal(allowsEdit(at("inside"), { rawInput: { path: at("inside"), explanation: { path: outside } } }), false);
  assert.equal(allowsEdit(at("inside"), { name: "write_to_file", rawInput: { path: at("inside"), Append: "true" } }), false);
  assert.equal(allowsEdit(at("inside"), { rawInput: { path: at("inside"), TargetFile: outside } }), false);
  assert.equal(allowsEdit(at("inside"), { rawInput: { path: at("inside"), destination: outside } }), false);
  assert.equal(allowsEdit(at("inside"), { kind: "execute" }), false);
  assert.equal(allowsEdit(at("inside"), { name: "unknown" }), false);
  assert.equal(allowsEdit(at("inside"), { rawInput: undefined, title: "Edit inside" }), false);
  assert.equal(antigravityWorktreeAutoAllows(root, {
    name: "run_command", kind: "execute", rawInput: { CommandLine: "cat alias" },
  }), false);

  // agy 1.5.29's native forms, which always send absolute paths.
  const native = (name: string, kind: string, rawInput: object, conversationCwd?: string) =>
    antigravityWorktreeAutoAllows(root, { name, kind, rawInput }, conversationCwd);
  const edit = { Target: "a", Replacement: "b" };
  for (const [name, kind, rawInput] of [
    ["write_file", "edit", { Content: "ok\n", Path: join(root, "new") }],
    ["edit_file", "edit", { Path: join(root, "inside"), ...edit }],
    ["edit_file", "edit", { Path: join(root, "inside"), Edits: [edit, { ...edit, AllowMultiple: true }] }],
    ["read_file", "read", { Path: join(root, "inside"), ByteOffset: 0 }],
  ] as const) {
    assert.equal(native(name, kind, rawInput), true, name);
  }
  assert.equal(native("edit_file", "edit", { Path: "inside", ...edit }), false, "relative, no conversation folder");
  assert.equal(native("edit_file", "edit", { Path: "inside", ...edit }, root), false, "relative, even with the folder");
  assert.equal(native("write_file", "edit", { Content: "ok\n", Path: "../outside" }, root), false);
  for (const rawInput of [
    { Path: join(root, "inside"), Edits: [{ ...edit, Path: outside }] },
    { Path: join(root, "inside"), Edits: [{ ...edit, AllowMultiple: "true" }] },
    { Path: join(root, "inside"), Edits: [{ Target: "a" }] },
    { Path: join(root, "inside"), Edits: { Target: "a", Replacement: "b" } },
    { Path: join(root, "inside"), Edits: ["a"] },
    { Path: join(root, "inside"), Target: 1, Replacement: "b" },
    { Path: join(root, "inside"), Target: "a", Replacement: { path: outside } },
  ]) assert.equal(native("edit_file", "edit", rawInput, root), false, JSON.stringify(rawInput));
  assert.equal(native("write_file", "edit", { Content: { path: outside }, Path: join(root, "new") }, root), false);
  assert.equal(native("read_file", "read", { Path: join(root, "inside"), ByteOffset: "0" }, root), false);
  // Full Control gets no attested operation for the same malformed edit, and one for the valid form.
  const drops: string[] = [];
  const attest = (rawInput: object) => antigravityPermissionContext(
    { toolCallId: "edit", name: "edit_file", kind: "edit", rawInput }, root, (reason) => drops.push(reason))?.operation;
  assert.equal(attest({ Path: join(root, "inside"), Edits: [{ ...edit, Unknown: true }] }), undefined);
  assert.deepEqual(drops, ["invalid file argument"]);
  assert.equal(attest({ Path: join(root, "inside"), Edits: [edit] })?.filesystem?.containment?.root, root);
});

test("Worktree Auto identifies MCP calls by the registered server prefix, independent of the title", () => {
  const server = "wollipog0123456789abcdef";
  const prefix = `mcp_${server}_`;
  const tool = { name: `${prefix}get_session`, kind: "other", title: "MCP Tool get_session on Wollipog" };
  assert.equal(antigravityWorktreeAgentControlCall({ ...tool, title: "arbitrary title" }, server), true);
  assert.equal(antigravityWorktreeAgentControlCall(tool, undefined), false);
  assert.equal(antigravityWorktreeAgentControlCall({ ...tool, name: "mcp_wollipog_get_session" }, server), false);
  assert.equal(antigravityWorktreeAgentControlCall({ ...tool, name: "mcp_other_get_session" }, server), false);
  assert.equal(antigravityWorktreeAgentControlCall({ ...tool, name: prefix }, server), false);
  assert.equal(antigravityWorktreeAgentControlCall({ ...tool, kind: "execute" }, server), false);
  assert.equal(antigravityWorktreeAgentControlCall({ ...tool, locations: [{ path: "/somewhere" }] }, server), false);
  const rawInput = { ServerName: server, ToolName: "get_session", Arguments: { sessionId: "fixture" } };
  const lazy = { name: "call_mcp_tool", kind: "execute", rawInput };
  assert.equal(antigravityWorktreeAgentControlCall(lazy, server), true);
  assert.equal(antigravityWorktreeAgentControlCall({ ...lazy, rawInput: { ...rawInput, ServerName: "other" } }, server), false);
  assert.equal(antigravityWorktreeAgentControlCall({ ...lazy, rawInput: { ...rawInput, serverName: "other" } }, server), false);
});
