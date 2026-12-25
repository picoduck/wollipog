import { execFile } from "node:child_process";
import { win32 } from "node:path";

/** A process another thread of this runner created, and `Date.now()` just before and after the call
 * that did. A PID alone could by now belong to another program. */
export interface LaunchedProcess { pid: number; from: number; to: number }

/** Windows stamps a process with a clock that can be a tick (16 ms) behind. `Date.now()` can be as far
 * behind too: it reads that clock only once a minute, and counts from there. So a process can seem to
 * have been created a little before or after its launch. */
const CLOCK_TOLERANCE_MS = 100;
const END_TIMEOUT_MS = 20_000;
/** The script's last line. Without it, the script did not get through every process. */
const COMPLETE = "complete";

/** By its fixed place: a search path can have been changed. */
export function windowsPowerShellPath(): string {
  return win32.join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
}

/** Opening a handle comes first: while it is open, Windows cannot give the ID to another process.
 * Only then is the creation time compared, and the process ended through that same handle. */
export function endWindowsLaunchesScript(launches: readonly LaunchedProcess[]): string {
  return [
    "function End-Launch([int] $Id, [long] $From, [long] $To) {",
    "  $Process = Get-Process -Id $Id -ErrorAction SilentlyContinue",
    "  if ($null -eq $Process) { return }",
    "  try {",
    "    $Handle = $Process.Handle",
    "    $Created = $Process.StartTime",
    "    if ($null -eq $Handle -or $null -eq $Created) { throw 'not readable' }",
    "    $At = ($Created.ToUniversalTime() - [DateTime]::new(1970, 1, 1)).TotalMilliseconds",
    "    if ($At -lt $From -or $At -gt $To) { Write-Output $Id; return }",
    "    $Process.Kill()",
    "    if (-not $Process.WaitForExit(5000)) { Write-Output $Id }",
    "  } catch { if ($Process.HasExited -ne $true) { Write-Output $Id } }",
    "}",
    ...launches.map(({ pid, from, to }) => `End-Launch ${Math.trunc(pid)} ${from - CLOCK_TOLERANCE_MS} ${to + CLOCK_TOLERANCE_MS}`),
    `Write-Output ${COMPLETE}`,
  ].join("\n");
}

/** End processes this runner launched, for a thread that does not hold their handles itself. A
 * process with the same ID but another creation time is left alone. Resolves to the IDs that are not
 * proven gone. */
export function endWindowsLaunches(launches: readonly LaunchedProcess[]): Promise<ReadonlySet<number>> {
  if (launches.length === 0) return Promise.resolve(new Set());
  return new Promise((resolve) => {
    execFile(windowsPowerShellPath(), ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", endWindowsLaunchesScript(launches)],
      { windowsHide: true, timeout: END_TIMEOUT_MS }, (_error, stdout) => {
        const lines = String(stdout).split(/\r?\n/u).map((line) => line.trim()).filter(Boolean);
        resolve(new Set(lines.pop() === COMPLETE ? lines.map(Number) : launches.map(({ pid }) => pid)));
      });
  });
}
