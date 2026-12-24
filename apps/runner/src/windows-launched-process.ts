import { execFile } from "node:child_process";

/** A Windows process and the clock readings (ms) just before and after the call that created it. */
export interface WindowsLaunch { pid: number; from: number; to: number }

/** Node's clock and the one Windows stamps processes with can differ slightly. */
const CLOCK_TOLERANCE_MS = 100;
const END_TIMEOUT_MS = 20_000;

/** Opening a handle comes first: while it is open, Windows cannot give the ID to another process.
 * Only then is the creation time compared, and the process ended through that same handle. */
export function endWindowsLaunchesScript(launches: readonly WindowsLaunch[]): string {
  return [
    "$script:Unproven = $false",
    "function End-Launch([int] $Id, [long] $From, [long] $To) {",
    "  $Process = Get-Process -Id $Id -ErrorAction SilentlyContinue",
    "  if ($null -eq $Process) { return }",
    "  try {",
    "    $Handle = $Process.Handle",
    "    $Created = $Process.StartTime",
    "    if ($null -eq $Handle -or $null -eq $Created) { throw 'not readable' }",
    "    $At = ($Created.ToUniversalTime() - [DateTime]::new(1970, 1, 1)).TotalMilliseconds",
    "    if ($At -lt $From -or $At -gt $To) { $script:Unproven = $true; return }",
    "    $Process.Kill()",
    "    if (-not $Process.WaitForExit(5000)) { $script:Unproven = $true }",
    "  } catch { if ($Process.HasExited -ne $true) { $script:Unproven = $true } }",
    "}",
    ...launches.map(({ pid, from, to }) => `End-Launch ${Math.trunc(pid)} ${Math.floor(from) - CLOCK_TOLERANCE_MS} ${Math.ceil(to) + CLOCK_TOLERANCE_MS}`),
    "if ($script:Unproven) { exit 1 }",
    "exit 0",
  ].join("\n");
}

/** End processes this runner launched, for a thread that does not hold their handles itself. A
 * process with the same ID but another creation time is left alone. False: not all are proven gone. */
export function endWindowsLaunches(launches: readonly WindowsLaunch[]): Promise<boolean> {
  if (launches.length === 0) return Promise.resolve(true);
  return new Promise((resolve) => {
    execFile("powershell.exe", ["-NoLogo", "-NoProfile", "-NonInteractive", "-Command", endWindowsLaunchesScript(launches)],
      { windowsHide: true, timeout: END_TIMEOUT_MS }, (error) => resolve(!error));
  });
}
