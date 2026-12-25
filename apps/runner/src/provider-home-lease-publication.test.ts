import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { spawnSync } from "@wollipog/test-support/bounded-child-process";
import { ProviderHomeLeaseRegistry } from "./provider-home-lease.js";
import { WSL_SKILLS_HELPER } from "./wsl-skills-helper.js";

const temporary = ".provider-home-lease-11111111-1111-4111-8111-111111111111.tmp";

const compiler = process.platform === "darwin" ? "/usr/bin/clang" : "/usr/bin/cc";
const nativeSource = readFileSync(new URL("../native/provider-home-lease-io.c", import.meta.url), "utf8");
/** A record's bytes have been read; its stamp has not been checked again yet. */
const stampSeam = "    unsigned char extra; require(read(fd, &extra, 1) == 0 && fstat(fd, &after) == 0";

/** The helper follows no symlink, and a temporary directory can sit below one (macOS /tmp and /var). */
function snapshotInput(root: string, records = 131_072): Buffer {
  const path = Buffer.from(realpathSync(root));
  const frame = Buffer.alloc(30 + path.length);
  frame.write("WPLL4");
  frame.writeUInt32LE(process.pid, 6);
  frame.writeUInt32LE(records, 10);
  frame.writeBigUInt64LE(268_435_456n, 14);
  frame.writeUInt32LE(path.length, 26);
  path.copy(frame, 30);
  return frame;
}

/** A runner program that compiles `source` in place of its native reader. Nothing else about it changes. */
function runnerWithReader(source: string, body: string): string {
  const bounded = new URL("../../../packages/test-support/src/bounded-child-process.ts", import.meta.url).href;
  return `
import { interceptSpawnSyncForTest, spawnSync } from ${JSON.stringify(bounded)};
const packaged = (arg) => arg.endsWith("/native/provider-home-lease-io.c");
const restore = interceptSpawnSyncForTest((command, args, options) => command === ${JSON.stringify(compiler)} && args.some(packaged)
  ? spawnSync(command, args.map((arg) => packaged(arg) ? ${JSON.stringify(source)} : arg), options) : undefined);
try {
const { ProviderHomeLeaseRegistry } = await import(${JSON.stringify(new URL("./provider-home-lease.ts", import.meta.url).href)});
${body}} finally { restore(); }
`;
}

test("native snapshots tolerate publication staging cleanup and writes (#2414)", {
  skip: process.platform === "win32" ? "the POSIX lease helper is required" : false,
  timeout: 30_000,
}, (t) => {
  const home = mkdtempSync(join(tmpdir(), "wollipog-native-publication-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const registry = new ProviderHomeLeaseRegistry("a".repeat(64));
  registry.acquireHome(home);
  registry.releaseAll();
  const root = join(home, ".agent-manager", "provider-home-leases-v1");
  for (const change of ["cleanup", "descriptor-cleanup", "opened-cleanup", "write", "canonical-cleanup"] as const) {
    const enumeration = change === "cleanup" || change === "canonical-cleanup";
    const name = change === "canonical-cleanup" ? "mutable-home.recovery.json" : temporary;
    const seam = enumeration
      ? "    values[offset + count] = read_entry(dir, item->d_name); if (values[offset + count].name) count++; errno = 0;"
      : change === "descriptor-cleanup"
      ? "  require(fstat(fd, &before) == 0 && S_ISREG(before.st_mode) && before.st_size >= 0 && before.st_size <= MAX_FILE &&"
      : "  int named_status = fstatat(directory(dir), name, &named, AT_SYMLINK_NOFOLLOW);";
    assert.ok(nativeSource.includes(seam), "the fixed native publication seam must match");
    const action = enumeration
      ? `    if (!dir && !strcmp(item->d_name, "${name}")) require(unlinkat(root_fd, item->d_name, 0) == 0, "fixture cleanup failed");\n`
      : change === "opened-cleanup" || change === "descriptor-cleanup"
      ? `  if (!dir && !strcmp(name, "${temporary}")) require(unlinkat(root_fd, name, 0) == 0, "fixture cleanup failed");\n`
      : `  if (!dir && !strcmp(name, "${temporary}")) { int writer = openat(root_fd, name, O_WRONLY | O_TRUNC | O_NOFOLLOW); require(writer >= 0 && write(writer, "changed", 7) == 7, "fixture write failed"); close(writer); }\n`;
    const path = join(home, `${change}.c`);
    const executable = join(home, change);
    writeFileSync(path, nativeSource.replace(seam, action + seam));
    const compiled = spawnSync(compiler,
      ["-Os", "-std=c11", "-Wall", "-Wextra", "-Werror", path, "-o", executable],
      { encoding: "utf8", timeout: 20_000 });
    assert.equal(compiled.status, 0, compiled.stderr);
    writeFileSync(join(root, temporary), "unfinished publication", { mode: 0o600 });
    const result = spawnSync(executable, [], { input: snapshotInput(root), timeout: 5_000 });
    assert.equal(result.status, change === "canonical-cleanup" ? 1 : 0, `${change}: ${result.stdout?.subarray(6).toString()}`);
    assert.equal(result.stdout?.[0], change === "canonical-cleanup" ? 69 : 83, `${change}: canonical evidence stays mandatory`);
    if (change === "write") assert.equal(readFileSync(join(root, temporary), "utf8"), "changed", "the concurrent write ran");
    if (change === "canonical-cleanup") continue;
    rmSync(join(root, temporary), { force: true });
    assert.equal(registry.acquireHome(home), true, "the canonical journal remains usable");
    registry.releaseAll();
  }
});

test("a crashed publisher staging alias remains recoverable (#2414)", (t) => {
  const home = mkdtempSync(join(tmpdir(), "wollipog-publication-alias-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const owner = "a".repeat(64);
  const crashed = new ProviderHomeLeaseRegistry(owner, {
    pid: 101, hostname: "synthetic-host",
    afterInitializationPublishForTest: () => { throw new Error("synthetic crash before mkdir"); },
  });
  assert.throws(() => crashed.acquireHome(home), /quarantine the entire/);
  const root = join(home, ".agent-manager", "provider-home-leases-v1");
  const anchor = join(root, "mutable-home.recovery.json");
  // A crash after exclusive publication but before unlinking leaves the immutable inode aliased.
  linkSync(anchor, join(root, temporary));
  const registry = new ProviderHomeLeaseRegistry(owner, {
    pid: 202, hostname: "synthetic-host", isProcessAlive: (pid) => pid === 202,
  });
  assert.equal(registry.acquireHome(home), true, "recovery preserves the published staging witness");
  assert.deepEqual(registry.getDiagnostics(), [], "checkpointing retains canonical mirror preimages");
  const competitor = new ProviderHomeLeaseRegistry(owner, {
    pid: 303, hostname: "synthetic-host", isProcessAlive: (pid) => pid === 202,
  });
  assert.throws(() => competitor.acquireHome(home), /already in use by process 202/);
  assert.equal(registry.releaseAll(), true);
  assert.equal(competitor.acquireHome(home), true);
  assert.equal(competitor.releaseAll(), true);
});

test("native snapshots accept only a stable read while a record's links change (#3255)", {
  skip: process.platform === "win32" ? "the POSIX lease helper is required" : false,
  timeout: 60_000,
}, (t) => {
  const fixture = mkdtempSync(join(tmpdir(), "wollipog-native-links-"));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  assert.equal(nativeSource.split(stampSeam).length, 2, "the fixed native read seam must match");
  // Each case changes the released record after its bytes are read, on the listed attempts.
  const path = join(fixture, "links.c");
  writeFileSync(path, nativeSource.replace(stampSeam, `
    const char *change = getenv("LEASE_CHANGE"); static unsigned reads;
    if (change && !dir && !strcmp(name, getenv("LEASE_RECORD"))) {
      const char *staging = "${temporary}";
      if (write(STDERR_FILENO, "r", 1) != 1) _exit(9);
      reads++;
      unsigned changes = !strcmp(change, "none") ? 0 : !strcmp(change, "endless") ? 100 : !strcmp(change, "seven") ? 7 : 1;
      int link = !strcmp(change, "link") || ((changes > 1) && reads % 2 == 1);
      if (reads <= changes) {
        if (!strcmp(change, "both")) require(unlinkat(root_fd, staging, 0) == 0 && linkat(root_fd, name, lock_fd, name, 0) == 0, "fixture failed");
        else if (link) require(linkat(root_fd, name, lock_fd, name, 0) == 0, "fixture failed");
        else if (changes > 1) require(unlinkat(lock_fd, name, 0) == 0, "fixture failed");
        else if (!strcmp(change, "unlink")) require(unlinkat(root_fd, staging, 0) == 0, "fixture failed");
        else if (!strcmp(change, "mode")) require(fchmod(fd, 0400) == 0, "fixture failed");
        else if (!strcmp(change, "rewrite")) { int writer = openat(root_fd, name, O_WRONLY | O_NOFOLLOW); require(writer >= 0 && write(writer, raw, size) == (ssize_t)size, "fixture failed"); close(writer); }
        else if (!strcmp(change, "replace")) { int writer = openat(root_fd, staging, O_WRONLY | O_CREAT | O_EXCL, 0600);
          require(writer >= 0 && write(writer, raw, size) == (ssize_t)size && renameat(root_fd, staging, root_fd, name) == 0, "fixture failed"); close(writer); }
        // A coarse clock can hide a change that keeps the link count. Touch only ctime until it moves.
        struct timespec tick = {0, 1000000};
        for (;;) { require(fstat(fd, &after) == 0, "fixture failed"); if (!same_stamp(&before, &after)) break;
          nanosleep(&tick, NULL); require(fchmod(fd, after.st_mode & 07777) == 0, "fixture failed"); }
      }
    }
` + stampSeam));
  const executable = join(fixture, "links");
  const compiled = spawnSync(compiler, ["-Os", "-std=c11", "-Wall", "-Wextra", "-Werror", path, "-o", executable], { encoding: "utf8", timeout: 20_000 });
  assert.equal(compiled.status, 0, compiled.stderr);

  const snapshot = (change: string, options: { staging?: boolean; records?: number } = {}) => {
    const home = mkdtempSync(join(fixture, "home-"));
    const registry = new ProviderHomeLeaseRegistry("a".repeat(64));
    registry.acquireHome(home);
    registry.releaseAll();
    const root = join(home, ".agent-manager", "provider-home-leases-v1");
    const name = readdirSync(root).find((entry) => entry.startsWith("next-"))!;
    const record = join(root, name);
    const bytes = readFileSync(record);
    assert.equal(JSON.parse(bytes.toString("utf8")).state, "released");
    // Only an actual write may move the modification time, whatever the clock granularity.
    utimesSync(record, 1_000_000_000, 1_000_000_000);
    unlinkSync(join(root, "mutable-home.lock", name));
    if (options.staging) linkSync(record, join(root, temporary));
    const result = spawnSync(executable, [], {
      input: snapshotInput(root, options.records), timeout: 10_000, env: { ...process.env, LEASE_CHANGE: change, LEASE_RECORD: name },
    });
    const output = result.stdout!;
    assert.equal(result.signal, null, change);
    const accepted = output[0] === 83;
    assert.equal(result.status, accepted ? 0 : 1, change);
    return {
      accepted, attempts: result.stderr!.length, size: bytes.length,
      message: accepted ? "" : output.subarray(6).toString("utf8"),
      holdsRecord: accepted && output.includes(bytes),
      work: accepted ? { records: output.readUInt32LE(output.length - 12), bytes: Number(output.readBigUInt64LE(output.length - 8)) } : undefined,
    };
  };

  const stable = snapshot("none");
  assert.deepEqual([stable.accepted, stable.attempts, stable.holdsRecord], [true, 1, true]);
  for (const [change, staging] of [["link", false], ["unlink", true], ["both", true]] as const) {
    const moved = snapshot(change, { staging });
    assert.deepEqual([moved.message, moved.attempts, moved.holdsRecord], ["", 2, true], `${change}: a second complete read is accepted`);
  }

  // The last permitted attempt may be the stable one. Every attempt is charged, and so is the
  // mirror that the seventh change leaves in the lock directory.
  const settled = snapshot("seven");
  assert.deepEqual([settled.message, settled.attempts, settled.holdsRecord], ["", 8, true]);
  assert.deepEqual(settled.work, { records: stable.work!.records + 8, bytes: stable.work!.bytes + 8 * settled.size });
  const endless = snapshot("endless");
  assert.deepEqual([endless.message, endless.attempts], ["lease record changed during read", 8]);

  for (const change of ["rewrite", "replace", "mode"]) {
    const refused = snapshot(change);
    assert.deepEqual([refused.message, refused.attempts], ["lease record changed during read", 1], `${change}: refused without another read`);
  }

  assert.equal(snapshot("none", { records: stable.work!.records }).accepted, true, "the exact budget covers a stable read");
  assert.equal(snapshot("link", { records: stable.work!.records }).message, "lease verification work limit exceeded");
});

test("a native runner acquires a released HOME while the WSL helper finishes its release mirror (#3255)", {
  skip: process.platform === "linux" ? false : "the WSL helper runs on Linux",
  timeout: 60_000,
}, async (t) => {
  const fixture = mkdtempSync(join(realpathSync(tmpdir()), "wollipog-release-mirror-read-"));
  const children: ReturnType<typeof spawn>[] = [];
  const exits: Promise<unknown>[] = [];
  t.after(async () => {
    for (const child of children) child.kill("SIGKILL");
    await Promise.allSettled(exits);
    rmSync(fixture, { recursive: true, force: true });
  });
  const home = join(fixture, "home");
  const released = join(fixture, "released");
  const reading = join(fixture, "reading");
  const mirrored = join(fixture, "mirrored");
  const owner = "a".repeat(64);
  const launch = (command: string, args: string[]) => {
    const child = spawn(command, args, { env: { ...process.env, HOME: home }, stdio: ["ignore", "pipe", "pipe"] });
    children.push(child);
    let output = "";
    for (const stream of [child.stdout!, child.stderr!]) stream.setEncoding("utf8").on("data", (chunk) => { output += chunk; });
    const exit = new Promise<{ code: number | null; output: string }>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code) => resolve({ code, output }));
    });
    exits.push(exit);
    return exit;
  };

  // The real helper has published its release and stops just before linking the optional mirror.
  const boundary = WSL_SKILLS_HELPER.lastIndexOf("\ntry:\n    main(bounded_json())");
  assert.ok(boundary > 0);
  const helper = launch("python3", ["-c", `${WSL_SKILLS_HELPER.slice(0, boundary)}
link_mirror = mirror_external_lease
releasing = False
def held_mirror(root, lock, name, mirror=None, required=False):
    if releasing:
        with open(${JSON.stringify(`${released}.tmp`)}, "w") as stream: stream.write(name)
        os.rename(${JSON.stringify(`${released}.tmp`)}, ${JSON.stringify(released)})
        while not os.path.exists(${JSON.stringify(reading)}): time.sleep(0.005)
    link_mirror(root, lock, name, mirror, required)
    if releasing: open(${JSON.stringify(mirrored)}, "w").close()
mirror_external_lease = held_mirror
os.makedirs(os.environ["HOME"], 0o700)
home_fd, _ = open_root(os.environ["HOME"])
lease = acquire_lease(home_fd, "${owner}")
releasing = True
release_lease(lease)
`]);
  const deadline = Date.now() + 10_000;
  while (!existsSync(released) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(existsSync(released), "the helper publishes its release");
  const name = readFileSync(released, "utf8");
  const root = join(home, ".agent-manager", "provider-home-leases-v1");
  assert.equal(JSON.parse(readFileSync(join(root, name), "utf8")).state, "released");
  assert.equal(existsSync(join(root, "mutable-home.lock", name)), false, "the release mirror is still missing");

  // The runner's own reader stops once, after reading the release and before checking its stamp.
  const source = join(fixture, "provider-home-lease-io.c");
  writeFileSync(source, nativeSource.replace(stampSeam, `
    if (!dir && !strcmp(name, ${JSON.stringify(name)})) {
      int signal_fd = open(${JSON.stringify(reading)}, O_WRONLY | O_CREAT | O_EXCL, 0600);
      if (signal_fd >= 0) {
        close(signal_fd); struct timespec delay = {0, 5000000};
        for (unsigned i = 0; i < 2000 && access(${JSON.stringify(mirrored)}, F_OK) != 0; i++) nanosleep(&delay, NULL);
        require(access(${JSON.stringify(mirrored)}, F_OK) == 0, "fixture missed the release mirror");
      }
    }
` + stampSeam));
  const program = join(fixture, "contender.mts");
  writeFileSync(program, runnerWithReader(source, `
const registry = new ProviderHomeLeaseRegistry(${JSON.stringify(owner)});
registry.acquireHome(${JSON.stringify(home)});
console.log("acquired", registry.releaseAll());
`));
  const contender = await launch(process.execPath, ["--import", "tsx", program]);
  assert.ok(existsSync(reading), `the reader overlapped the release mirror: ${contender.output}`);
  assert.deepEqual(contender, { code: 0, output: "acquired true\n" });
  assert.deepEqual(await helper, { code: 0, output: "" });
  assert.deepEqual(readFileSync(join(root, "mutable-home.lock", name)), readFileSync(join(root, name)));
});

test("a completed checkpoint candidate whose links change is not selected (#3255)", {
  skip: process.platform === "linux" ? false : "checkpoint recovery fixtures run on Linux",
  timeout: 60_000,
}, async (t) => {
  const fixture = mkdtempSync(join(realpathSync(tmpdir()), "wollipog-candidate-links-"));
  const home = join(fixture, "home");
  mkdirSync(home, { mode: 0o700 });
  const root = join(home, ".agent-manager", "provider-home-leases-v1");
  const owner = "a".repeat(64);
  const pass = () => {
    const registry = new ProviderHomeLeaseRegistry(owner);
    registry.acquireHome(home);
    assert.equal(registry.releaseAll(), true);
    return registry.getDiagnostics();
  };
  for (let i = 0; i < 8; i++) pass();

  // A publisher killed after its candidate became durable leaves it for the next runner to select.
  const marker = join(fixture, "durable");
  const publisher = join(fixture, "publisher.mts");
  writeFileSync(publisher, `
import { ProviderHomeLeaseRegistry } from ${JSON.stringify(new URL("./provider-home-lease.ts", import.meta.url).href)};
new ProviderHomeLeaseRegistry(${JSON.stringify(owner)}, {
  nativeCheckpointBarrierForTest: { boundary: "candidate-durable", marker: ${JSON.stringify(marker)} },
}).acquireHome(${JSON.stringify(home)});
`);
  // A killed process cannot remove its compiled reader, so that file belongs in the fixture too.
  const killed = spawn(process.execPath, ["--import", "tsx", publisher], { env: { ...process.env, TMPDIR: fixture }, stdio: "ignore" });
  const closed = new Promise((resolve) => killed.once("close", resolve));
  t.after(async () => {
    killed.kill("SIGKILL");
    await closed;
    rmSync(fixture, { recursive: true, force: true });
  });
  const deadline = Date.now() + 20_000;
  while (!existsSync(marker) && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.ok(existsSync(marker), "the publisher made its candidate durable");
  killed.kill("SIGKILL");
  await closed;
  const evidence = () => new Map(["", "mutable-home.lock"].flatMap((directory) => readdirSync(join(root, directory), { withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => [join(directory, entry.name), readFileSync(join(root, directory, entry.name), "utf8")] as const)));
  const before = evidence();
  assert.ok(before.has(".mutable-home.checkpoint.pending"));

  // The candidate gains two names outside the journal during the last read before its selection.
  const candidateRead = "Entry candidate = read_entry(0, j->name);";
  const globals = "static struct stat root_identity, lock_identity, guard_identity, anchor_identity;";
  for (const seam of [candidateRead, globals]) assert.equal(nativeSource.split(seam).length, 2, "the fixed native candidate seam must match");
  const alias = join(fixture, "alias");
  const source = join(fixture, "provider-home-lease-io.c");
  writeFileSync(source, nativeSource
    .replace(globals, `static int candidate_read;\n${globals}`)
    .replace(candidateRead, `candidate_read = 1; ${candidateRead}`)
    .replace(stampSeam, `
    if (candidate_read) {
      candidate_read = 0;
      require(linkat(root_fd, name, AT_FDCWD, ${JSON.stringify(`${alias}-1`)}, 0) == 0 &&
        linkat(root_fd, name, AT_FDCWD, ${JSON.stringify(`${alias}-2`)}, 0) == 0, "fixture failed");
    }
` + stampSeam));
  const program = join(fixture, "recovery.mts");
  writeFileSync(program, runnerWithReader(source, `
const registry = new ProviderHomeLeaseRegistry(${JSON.stringify(owner)});
registry.acquireHome(${JSON.stringify(home)});
console.log(JSON.stringify(registry.getDiagnostics()));
`));
  const recovery = spawnSync(process.execPath, ["--import", "tsx", program], { encoding: "utf8", timeout: 30_000 });
  assert.equal(recovery.status, 0, recovery.stderr);
  assert.ok(existsSync(`${alias}-1`) && existsSync(`${alias}-2`), "the candidate's links changed during its last read");
  const after = evidence();
  for (const [name, bytes] of before) assert.equal(after.get(name), bytes, `${name} is preserved: ${recovery.stdout}`);
  assert.match(recovery.stdout, /checkpoint unavailable; preserving the last valid chain/u);

  unlinkSync(`${alias}-1`);
  unlinkSync(`${alias}-2`);
  assert.deepEqual(pass(), [], "the unchanged journal stays recoverable");
  assert.equal(evidence().has(".mutable-home.checkpoint.pending"), false);
});
