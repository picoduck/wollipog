import assert from "node:assert/strict";
import test from "node:test";
import { diagnosticOutput, runPhase, startProductionServer } from "./playwright-production-server.mjs";

test("failure output keeps a bounded tail, redacts across chunks, and neutralizes workflow commands", () => {
  const output = diagnosticOutput({ GITHUB_TOKEN: "private-value" });
  output.append("old line\n".repeat(10_000));
  output.append("\u001b[31m::warning::private-");
  output.append("value\u001b[0m\npassword=other-secret\nhttps://user:pass@example.com\nBearer abc.def\n");
  output.append("token=" + "s".repeat(20_000));
  output.append("\nlast line");
  const text = output.finish();
  assert.ok(text.length <= 16 * 1024);
  assert.doesNotMatch(text, /private-value|other-secret|user:pass|abc.def|\u001b/u);
  assert.match(text, /\[output\] ::warning::\[REDACTED\]/u);
  assert.match(text, /\[oversize line omitted\]/u);
  assert.ok(text.endsWith("[output] last line\n"));
});

test("a phase preserves its failure code and both output streams", async () => {
  let text = "";
  const code = await runPhase("fixture", process.execPath, ["-e", "console.log('stdout reason'); console.error('stderr reason'); process.exitCode = 7"], {
    report: (line) => { text += line; },
  });
  assert.equal(code, 7);
  assert.match(text, /fixture exited: code=7 signal=none elapsedMs=\d+/u);
  assert.match(text, /stdout reason/u);
  assert.match(text, /stderr reason/u);
});

test("spawn errors fail with a diagnostic instead of hanging", async () => {
  let text = "";
  assert.equal(await runPhase("fixture", "wollipog-nonexistent-test-command", [], {
    report: (line) => { text += line; },
  }), 1);
  assert.match(text, /spawn failed: ENOENT/u);
});

test("successful phases report status without dumping build noise", async () => {
  let text = "";
  assert.equal(await runPhase("fixture", process.execPath, ["-e", "console.log('build noise')"], {
    report: (line) => { text += line; },
  }), 0);
  assert.match(text, /code=0/u);
  assert.doesNotMatch(text, /build noise/u);
});

test("build failure prevents preview; preview failure is returned without retry or port fallback", async () => {
  const previewArgs = ["--host", "127.0.0.1", "--port", "4175", "--strictPort"];
  for (const failure of ["build:e2e", "vite preview"]) {
    const phases = [];
    const code = await startProductionServer(previewArgs, { phase: async (name, _command, args) => {
      phases.push(name);
      if (name === "vite preview") assert.deepEqual(args.slice(-previewArgs.length), previewArgs);
      else assert.deepEqual(args, ["--filter", "@wollipog/web", "build:e2e"]);
      return name === failure ? 9 : 0;
    } });
    assert.equal(code, 9);
    assert.deepEqual(phases, failure === "build:e2e" ? ["build:e2e"] : ["build:e2e", "vite preview"]);
  }
});
