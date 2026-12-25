import { DEFAULT_ORCHESTRATOR_DEFAULTS, type OrchestratorBehaviorDefaults, type OrchestratorSettingsCapabilities } from "@wollipog/protocol";

/**
 * Saved child choices no connected machine offers any more (#3267), with the longest names a person
 * is likely to have saved: an ACP agent in a WSL distribution and a routed model id. Codex App Server
 * stays available beside them. Shared by the Settings, New Session and Change Session Role fixtures.
 */
const SAVED_HARNESS = { agentId: "qwen-code", driver: "acp", context: { kind: "wsl", distro: "Ubuntu-24.04-LTS" } } as const;

export const UNAVAILABLE_CHILD_BEHAVIOR: OrchestratorBehaviorDefaults = {
  ...DEFAULT_ORCHESTRATOR_DEFAULTS.behavior,
  childHarness: SAVED_HARNESS,
  childModel: "qwen/qwen3-coder-480b-a35b-instruct-preview",
  childEffort: "max",
};

const models = [{ id: "gpt-6.1-sol", displayName: "GPT-6.1 Sol", efforts: ["medium", "high"] }];
const supportedPairs = [{ modelId: "gpt-6.1-sol", effortLevels: ["medium", "high"] }];

export const UNAVAILABLE_CHILD_CAPABILITIES: OrchestratorSettingsCapabilities = {
  harnesses: [
    { agentId: "codex-app-server", driver: "codex-app-server", context: { kind: "native" }, name: "Codex App Server",
      models, effortLevels: ["medium", "high"], supportedPairs, installations: 2, machines: 2 },
    { ...SAVED_HARNESS, name: "Qwen Code Enterprise Preview", models: [], effortLevels: [], supportedPairs: [], installations: 0, machines: 0 },
  ],
  models, effortLevels: ["medium", "high"], supportedPairs,
  installations: 2, compatibleInstallations: 0, status: "unavailable",
  reason: "No connected machine supports this Child Harness, Child Model and Child Effort together. Choose Automatic or another combination.",
};
