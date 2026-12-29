import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { AgentDefinition } from "@wollipog/protocol";
import { launchSupportsPromptSuggestions } from "./prompt-suggestion-launch.js";
import { resolvedLaunchIdentity } from "./resolve.js";

test("only the exact Claude executable discovery inspected takes prompt suggestions", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-suggestion-launch-"));
  try {
    const node = join(root, "node");
    const script = join(root, "claude");
    writeFileSync(node, "node");
    writeFileSync(script, "a release with the flag");
    const discover = (supported: boolean): AgentDefinition => ({
      id: "claude-code", name: "Claude Code", command: node, args: [script], env: {}, driver: "claude-code",
      context: { kind: "native" }, available: true,
      capabilities: { models: [], effortLevels: [], slashCommands: [], supportsImages: true, supportsApprovals: true,
        ...(supported ? { supportsPromptSuggestions: true } : {}) },
      installation: { id: "one", path: script, via: "path",
        targetIdentity: resolvedLaunchIdentity({ path: script, via: "path", launch: { command: node, args: [script] } }) },
    });
    const agent = discover(true);
    const launch = { agentId: "claude-code", driver: "claude-code" as const, context: { kind: "native" as const },
      command: node, args: [script, "--settings", "hooks.json"], executionTarget: undefined };
    const target = (adapter: string) => ({ ...launch, executionTarget: { id: adapter, adapter } }) as unknown as typeof launch;

    assert.equal(launchSupportsPromptSuggestions(launch, [agent]), true);
    assert.equal(launchSupportsPromptSuggestions(target("host"), [agent]), true);
    for (const [name, refused, agents] of [
      ["a container's own executable", target("container"), [agent]],
      ["a cloud target's own executable", target("cloud"), [agent]],
      ["another command", { ...launch, command: join(root, "other") }, [agent]],
      ["another script", { ...launch, args: [join(root, "other")] }, [agent]],
      ["another context", { ...launch, context: { kind: "wsl" as const, distro: "Ubuntu" } }, [agent]],
      ["another driver", { ...launch, driver: "acp" as const }, [agent]],
      ["no selected agent", { ...launch, agentId: null }, [agent]],
      ["an agent that is gone", launch, []],
      ["a release without the flag", launch, [discover(false)]],
      ["no identity to check", launch, [{ ...agent, installation: undefined }]],
    ] as Array<[string, typeof launch, AgentDefinition[]]>) {
      assert.equal(launchSupportsPromptSuggestions(refused, agents), false, name);
    }

    const context = { kind: "wsl" as const, distro: "Ubuntu" };
    const wsl: AgentDefinition = { ...agent, context, command: "/usr/bin/claude", args: [],
      installation: { ...agent.installation!, targetIdentity: JSON.stringify(["/usr/bin/claude"]) } };
    assert.equal(launchSupportsPromptSuggestions({ ...launch, context, command: "/usr/bin/claude", args: [] }, [wsl]), true, "WSL compares the path");
    assert.equal(launchSupportsPromptSuggestions({ ...launch, context, command: "/opt/claude", args: [] }, [wsl]), false, "another WSL path");

    let changed = 0;
    writeFileSync(script, "an older release, installed in place");
    assert.equal(launchSupportsPromptSuggestions(launch, [agent], () => { changed++; }), false, "before rediscovery");
    assert.equal(changed, 1, "the replaced file asks for rediscovery");
    assert.equal(launchSupportsPromptSuggestions(launch, [discover(false)]), false, "after rediscovery");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
