import { spawn } from "node:child_process";
import { stripVTControlCharacters } from "node:util";
import { fileURLToPath } from "node:url";

const OUTPUT_LIMIT = 16 * 1024;

// Redact complete lines before retaining a tail; cutting raw output could sever a secret's label.
// Discard oversize lines rather than printing a fragment whose context has been lost.
export function diagnosticOutput(env = process.env) {
  let tail = "";
  let pending = "";
  let dropping = false;
  const secrets = Object.entries(env)
    .filter(([key, value]) => /token|password|secret|credential|auth|api.?key/iu.test(key) && value?.length >= 4)
    .map(([, value]) => value).sort((a, b) => b.length - a.length);
  function line(raw) {
    let safe = stripVTControlCharacters(raw).replace(/[\x00-\x08\x0b-\x1f\x7f]/gu, "");
    for (const secret of secrets) safe = safe.split(secret).join("[REDACTED]");
    safe = safe.replace(/(https?:\/\/)[^\s/@]+:[^\s/@]+@/giu, "$1[REDACTED]@")
      .replace(/\b(Bearer\s+)\S+/giu, "$1[REDACTED]")
      .replace(/((?:token|password|secret|credential|api[_-]?key)\s*[=:]\s*)\S+/giu, "$1[REDACTED]");
    // Prevent output from injecting a GitHub Actions workflow command.
    tail += `[output] ${safe}\n`;
    while (tail.length > OUTPUT_LIMIT) tail = tail.slice(tail.indexOf("\n") + 1);
  }
  return {
    append(chunk) {
      for (const part of String(chunk).split(/(\n)/u)) {
        if (part === "\n") {
          line(dropping ? "[oversize line omitted]" : pending);
          pending = "";
          dropping = false;
        } else if (!dropping) {
          pending += part;
          if (pending.length > OUTPUT_LIMIT / 2) { pending = ""; dropping = true; }
        }
      }
    },
    finish() {
      if (dropping || pending) line(dropping ? "[oversize line omitted]" : pending);
      pending = "";
      dropping = false;
      return tail;
    },
  };
}

export async function runPhase(name, command, args, { env = process.env, report = (line) => process.stderr.write(line) } = {}) {
  const stdout = diagnosticOutput(env);
  const stderr = diagnosticOutput(env);
  const started = Date.now();
  report(`[production-webServer] ${name} starting\n`);
  const result = await new Promise((resolve) => {
    const child = spawn(command, args, { env, stdio: ["ignore", "pipe", "pipe"] });
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (data) => stdout.append(data));
    child.stderr.on("data", (data) => stderr.append(data));
    child.on("error", (error) => stderr.append(`spawn failed: ${error.code}\n`));
    child.on("close", (code, signal) => resolve({ code, signal }));
  });
  report(`[production-webServer] ${name} exited: code=${result.code} signal=${result.signal ?? "none"} elapsedMs=${Date.now() - started}\n`);
  if (result.code !== 0) report(`[stdout tail]\n${stdout.finish()}[stderr tail]\n${stderr.finish()}`);
  return result.code !== null && result.code >= 0 ? result.code : 1;
}

export async function startProductionServer(previewArgs, { phase = runPhase, ...options } = {}) {
  // Windows' node_modules/.bin contains a .cmd shim; spawn the installed native binary directly.
  const pnpm = process.platform === "win32" ? fileURLToPath(new URL("../node_modules/pnpm/pnpm.exe", import.meta.url)) : "pnpm";
  const buildCode = await phase("build:e2e", pnpm, ["--filter", "@wollipog/web", "build:e2e"], options);
  if (buildCode !== 0) return buildCode;
  return phase("vite preview", pnpm, ["--filter", "@wollipog/web", "exec", "vite", "preview", "--mode", "production-e2e", ...previewArgs], options);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  process.exitCode = await startProductionServer(process.argv.slice(2));
}
