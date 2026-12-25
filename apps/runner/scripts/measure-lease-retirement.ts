/** TEMPORARY MEASUREMENT for #4189. Remove before review: this must never reach main.
 *
 * Runs the real Windows lease helper with stopwatches added to its source in memory, so the cost of
 * retiring a legacy journal can be split between flushes, opens, renames, the manifest scan and
 * start-up. Each letter in a variant changes one thing in the retirement loop:
 *   f  flush once after the last retirement, not after each one
 *   w  open each retired record without FILE_FLAG_WRITE_THROUGH
 *   s  compute the alias identity once, not once per manifest entry scanned
 *   o  skip pinned-identity checks that repeat one made immediately before
 * It prints every sample as it finishes, and never fails. */
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { interceptSpawnSyncForTest } from "@wollipog/test-support/bounded-child-process";
import { observeLeaseIoRunsForTest } from "../src/provider-home-lease-io.js";
import { WINDOWS_LEASE_IO_TYPES } from "../src/provider-home-lease-windows-io.js";
import { ProviderHomeLeaseRegistry } from "../src/provider-home-lease.js";

const owner = "a".repeat(64);
const say = (value: unknown) => { process.stdout.write(`MEASURE ${JSON.stringify(value)}\n`); };

function instrumented(): string {
  let source = WINDOWS_LEASE_IO_TYPES;
  const swap = (from: string, to: string) => {
    if (source.split(from).length !== 2) throw new Error(`measurement seam matched ${source.split(from).length - 1} times: ${from.slice(0, 80)}`);
    source = source.replace(from, () => to);
  };
  swap("  static void Need(bool value,", `  static readonly string variant=Environment.GetEnvironmentVariable("WOLLIPOG_MEASURE_VARIANT")??"";
  static readonly string[] kinds={"openRead","openWrite","metadata","flush","rename","scan","closeRead","closeWrite","readBytes"};
  static long[] ticks=new long[9],counts=new long[9]; static bool retiring,plainWrite; static long startupMs,retireStart; static string log="";
  static bool V(char c){return variant.IndexOf(c)>=0;}
  static long Now(){return Stopwatch.GetTimestamp();}
  static double Ms(long value){return Math.Round(value*1000.0/Stopwatch.Frequency,1);}
  static void Add(int kind,long since){ticks[kind]+=Now()-since;counts[kind]++;}
  static void Shut(SafeFileHandle handle,int kind){long mark=Now();handle.Dispose();Add(kind,mark);}
  static string Num(double value){return value.ToString(System.Globalization.CultureInfo.InvariantCulture);}
  static void Section(string name,long since){double total=Ms(Now()-since),known=0;log+=",\\""+name+"\\":{\\"ms\\":"+Num(total);for(int i=0;i<9;i++){double part=Ms(ticks[i]);known+=part;log+=",\\""+kinds[i]+"\\":["+counts[i]+","+Num(part)+"]";ticks[i]=0;counts[i]=0;}log+=",\\"other\\":"+Num(Math.Round(total-known,1))+"}";}
  static void Need(bool value,`);
  swap("for(;;){handle=CreateFileW(path,access,sharing,IntPtr.Zero,3,REPARSE|(directory?BACKUP:0)|(write?WRITE_THROUGH:0),IntPtr.Zero);",
    "for(;;){long mark=Now();handle=CreateFileW(path,access,sharing,IntPtr.Zero,3,REPARSE|(directory?BACKUP:0)|(write&&!plainWrite?WRITE_THROUGH:0),IntPtr.Zero);int code=handle.IsInvalid?Marshal.GetLastWin32Error():0;Add(write?1:0,mark);");
  swap("if(!handle.IsInvalid)break;int error=Marshal.GetLastWin32Error();handle.Dispose();", "if(!handle.IsInvalid)break;int error=code;handle.Dispose();");
  swap('INFO info;Need(GetFileInformationByHandle(handle,out info),"lease file identity unavailable");', 'INFO info;long mark=Now();bool known=GetFileInformationByHandle(handle,out info);Add(2,mark);Need(known,"lease file identity unavailable");');
  swap('BASIC basic;Need(GetFileInformationByHandleEx(handle,0,out basic,(uint)Marshal.SizeOf(typeof(BASIC))),', 'BASIC basic;long mark=Now();bool known=GetFileInformationByHandleEx(handle,0,out basic,(uint)Marshal.SizeOf(typeof(BASIC)));Add(2,mark);Need(known,');
  swap("static void Flush(SafeFileHandle handle){Alive();Need(FlushFileBuffers(handle),", "static void Flush(SafeFileHandle handle){Alive();long mark=Now();bool flushed=FlushFileBuffers(handle);Add(3,mark);Need(flushed,");
  swap("int result=NtSetInformationFile(source,out status,buffer,(uint)size,65);", "long mark=Now();int result=NtSetInformationFile(source,out status,buffer,(uint)size,65);Add(4,mark);");
  swap("byte[] raw=new byte[(int)size];\n    using(var borrowed", "byte[] raw=new byte[(int)size];long mark=Now();\n    using(var borrowed");
  swap('Need(Fingerprint(handle)==stamp,"lease record changed during read");return raw;', 'Add(8,mark);Need(Fingerprint(handle)==stamp,"lease record changed during read");return raw;');
  swap("try{using(var handle=Open(PathFor(dir,name),false,false,false,true))return true;}", "try{Shut(Open(PathFor(dir,name),false,false,false,true),6);return true;}");
  swap("{using(var named=Open(path,(Info(handle).Attributes&DIRECTORY)!=0,false,false,true)){INFO info=Info(named);Need(Dev(info)==dev&&Ino(info)==ino&&(stamp==null||Fingerprint(named)==stamp),\"pinned lease identity changed\");}}",
    "{var named=Open(path,(Info(handle).Attributes&DIRECTORY)!=0,false,false,true);try{INFO info=Info(named);Need(Dev(info)==dev&&Ino(info)==ino&&(stamp==null||Fingerprint(named)==stamp),\"pinned lease identity changed\");}finally{Shut(named,6);}}");
  swap("static void Barrier(string stage){Pinned();", "static void Barrier(string stage){if(retiring&&V('o')&&stage!=barrierStage)return;Pinned();");
  // The retirement of one record.
  swap("using(var source=Open(PathFor(expected.Dir,expected.Name),false,true,true,false)){\n      INFO info=Info(source);Need(Dev(info)==expected.Dev",
    "plainWrite=V('w');var source=Open(PathFor(expected.Dir,expected.Name),false,true,true,false);plainWrite=false;try{\n      INFO info=Info(source);Need(Dev(info)==expected.Dev");
  swap("bool valid=false;foreach(var entry in manifest)if(entry.Dev==Dev(prior)&&entry.Ino==Ino(prior)&&BytesEqual(entry.Raw,raw)){valid=true;break;}",
    "bool valid=false;long scan=Now();if(V('s')){string dev=Dev(prior),ino=Ino(prior);foreach(var entry in manifest)if(entry.Ino==ino&&entry.Dev==dev&&BytesEqual(entry.Raw,raw)){valid=true;break;}}else foreach(var entry in manifest)if(entry.Dev==Dev(prior)&&entry.Ino==Ino(prior)&&BytesEqual(entry.Raw,raw)){valid=true;break;}Add(5,scan);");
  swap("Pinned();Move(source,ALIAS,", "if(!V('o'))Pinned();Move(source,ALIAS,");
  swap('Barrier("retirement-moved");using(var named', 'Barrier("retirement-moved");if(!V(\'o\'))using(var named');
  swap("Flush(source);using(var named=Open(PathFor(0,ALIAS)", "if(!V('f'))Flush(source);using(var named=Open(PathFor(0,ALIAS)");
  swap("}finally{if(oldAlias!=null)oldAlias.Dispose();}\n    }", "}finally{if(oldAlias!=null)Shut(oldAlias,6);}\n    }finally{Shut(source,7);}");
  // The loop, and a report of what it cost.
  swap("var manifest=new List<Entry>();foreach(uint index in job.Retire)", "Section(\"beforeRetirement\",retireStart);retireStart=Now();retiring=true;var manifest=new List<Entry>();foreach(uint index in job.Retire)");
  swap('Owned(tip,future,copiedOwner);Barrier("before-retire");Owned(tip,future,copiedOwner);', 'if(!V(\'o\')||barrierStage=="before-retire"){Owned(tip,future,copiedOwner);Barrier("before-retire");}Owned(tip,future,copiedOwner);');
  swap('Barrier("after-retire");}Barrier("retirement-durable");', 'Barrier("after-retire");}retiring=false;if(V(\'f\')&&Exists(0,ALIAS))using(var last=Open(PathFor(0,ALIAS),false,true,false,true))Flush(last);Section("retirement",retireStart);log+=",\\"retired\\":"+manifest.Count;retireStart=Now();Barrier("retirement-durable");');
  swap("  public static void Run(){\n", "  public static void Run(){\n    startupMs=(long)(DateTime.Now-Process.GetCurrentProcess().StartTime).TotalMilliseconds;retireStart=Now();\n");
  swap("    finally{if(anchorHandle!=null)anchorHandle.Dispose();if(guardHandle", "    finally{try{string path=Environment.GetEnvironmentVariable(\"WOLLIPOG_MEASURE_LOG\");if(!String.IsNullOrEmpty(path))File.WriteAllText(path,\"{\\\"startupMs\\\":\"+startupMs+log+\"}\");}catch{}if(anchorHandle!=null)anchorHandle.Dispose();if(guardHandle");
  return source;
}

function legacyJournal(transitions: number): string {
  const home = mkdtempSync(join(tmpdir(), "wollipog-lease-measure-"));
  const lock = join(home, ".agent-manager", "provider-home-leases-v1", "mutable-home.lock");
  mkdirSync(lock, { recursive: true, mode: 0o700 });
  let record = { version: 2, state: "active", ownerHash: owner, leaseId: randomUUID(), previousLeaseId: null as string | null,
    previousRecordHash: null as string | null, pid: 2_147_483_647, hostname: hostname(), provider: "claude", createdAt: "2026-10-01T00:00:00.000Z" };
  let raw = `${JSON.stringify(record)}\n`;
  writeFileSync(join(lock, `lease-${record.leaseId}.json`), raw, { mode: 0o600 });
  for (let index = 0; index < transitions; index++) {
    const next = { ...record, state: index % 2 === 0 ? "released" : "active", leaseId: randomUUID(),
      previousLeaseId: record.leaseId, previousRecordHash: createHash("sha256").update(raw).digest("hex") };
    raw = `${JSON.stringify(next)}\n`;
    writeFileSync(join(lock, `next-${record.leaseId}.json`), raw, { mode: 0o600 });
    record = next;
  }
  return home;
}

function sample(index: number, transitions: number, variant: string, log: string): void {
  const created = performance.now(), home = legacyJournal(transitions), fixtureMs = Math.round(performance.now() - created);
  const operations = ["snapshot", "checkpoint", "successor", "mirror"], calls: Array<[string, number]> = [], startup: number[] = [], detail: unknown[] = [];
  let operation = "", error: string | undefined;
  const restore = interceptSpawnSyncForTest((_file, _args, options) => {
    if (options.input === WINDOWS_LEASE_IO_TYPES) options.input = instrumented();
    if (Buffer.isBuffer(options.input)) operation = operations[options.input[5]!] ?? "unknown";
    return undefined;
  });
  observeLeaseIoRunsForTest(run => {
    calls.push([operation, Math.round(run.durationMs)]);
    if (run.error) error = `${operation}: ${run.error}`;
    try {
      const value = JSON.parse(readFileSync(log, "utf8")) as { startupMs: number; retired?: number };
      startup.push(value.startupMs); if (value.retired) detail.push(value);
    } catch { /* A killed helper, or a host without instrumentation, writes no log. */ }
    rmSync(log, { force: true });
  });
  process.env.WOLLIPOG_MEASURE_VARIANT = variant; process.env.WOLLIPOG_MEASURE_LOG = log;
  const started = performance.now(); let left = -1;
  try {
    new ProviderHomeLeaseRegistry(owner, { onCheckpointFailureForTest: failure => { throw failure; } }).acquireHome(home);
    left = readdirSync(join(home, ".agent-manager", "provider-home-leases-v1", "mutable-home.lock")).length;
  } catch (failure) { error ??= failure instanceof Error ? failure.message : "unknown"; }
  finally { observeLeaseIoRunsForTest(); restore(); }
  say({ index, transitions, variant: variant || "as-is", fixtureMs, acquireMs: Math.round(performance.now() - started), left, ...(error && { error }), calls, startup, detail });
  rmSync(home, { recursive: true, force: true });
}

const variants = ["", "f", "fw", "o", "fwso"];
const plan: Array<[number, string]> = process.argv[2] === "smoke" ? [[8, ""], [64, "fwso"]] : [
  [4096, ""], [4096, "fwso"],
  ...[...variants, ...variants.toReversed()].map((variant): [number, string] => [1024, variant]),
  [4096, "fwso"], [4096, ""],
  ...[...variants, ...variants.toReversed()].map((variant): [number, string] => [512, variant]),
  [4096, "f"], [4096, "fw"], [4096, "o"],
];
if (process.argv[2] === "source") process.stdout.write(instrumented());
else {
  const scratch = mkdtempSync(join(tmpdir(), "wollipog-lease-measure-log-"));
  const startBefore = performance.now() + 9 * 60_000;
  for (const [index, [transitions, variant]] of plan.entries()) {
    if (performance.now() >= startBefore) { say({ stopped: "time budget", samples: index, planned: plan.length }); break; }
    try { sample(index, transitions, variant, join(scratch, "helper.json")); }
    catch (error) { say({ index, transitions, variant, error: error instanceof Error ? error.message : "unknown" }); }
  }
  rmSync(scratch, { recursive: true, force: true });
}
