export const CAMPAIGN_FORGE_OPERATIONS = ["fetch", "push", "open_pull_request", "view_pull_request", "check_pull_request"] as const;

/** Runner-owned host prerequisites for the Antigravity broker. A worktree launch still
 * has to prove its actual namespace. Omission does not prove readiness. */
export type AntigravityCampaignBrokerHost =
  "ready" | "unsupported_host" | "network_denied" | "system_tools_missing" | "system_node_unsupported";

export type CampaignForgeInput =
  | { operation: Exclude<typeof CAMPAIGN_FORGE_OPERATIONS[number], "open_pull_request"> }
  | { operation: "open_pull_request"; title: string; body: string };

export function parseCampaignForge(input: unknown): CampaignForgeInput | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const { operation, title, body } = input as Record<string, unknown>;
  const keys = Object.keys(input);
  if (operation === "open_pull_request") {
    return keys.length === 3 && typeof title === "string" && title.trim().length > 0 &&
      title.length <= 256 && !/[\p{Cc}\p{Cf}]/u.test(title) && typeof body === "string" &&
      body.length <= 16000 && !body.includes("\0") ? { operation, title: title.trim(), body } : null;
  }
  return keys.length === 1 &&
    (operation === "fetch" || operation === "push" || operation === "view_pull_request" || operation === "check_pull_request")
    ? { operation } : null;
}

/** Commands use only the session's selected managed worktree. No caller-supplied environment,
 * network permissions, session identifiers or mount roots are accepted. */
export type CampaignCommandInput = {
  command: string;
  directory?: string;
} | { operation: "install_packages" };

export function parseCampaignCommand(input: unknown): CampaignCommandInput | null {
  if (!input || typeof input !== "object" || Array.isArray(input)) return null;
  const { command, directory } = input as Record<string, unknown>;
  const keys = Object.keys(input);
  if (keys.length === 1 && (input as Record<string, unknown>).operation === "install_packages") {
    return { operation: "install_packages" };
  }
  if (keys.some((key) => key !== "command" && key !== "directory") ||
      typeof command !== "string" || !command.trim() || command.length > 8192 || command.includes("\0") ||
      (directory !== undefined && (typeof directory !== "string" || !directory || directory.length > 1024 ||
        directory.startsWith("/") || /[\\\x00-\x1f\x7f]/u.test(directory) || directory.split("/").includes("..")))) return null;
  return { command, ...(typeof directory === "string" ? { directory } : {}) };
}

export type CampaignForgeResult =
  | { outcome: "refused" | "uncertain"; reason: string }
  | { outcome: "forge_completed"; operation: "fetch"; defaultBranch: string; defaultHeadSha: string; branch: string; branchHeadSha: string | null }
  | { outcome: "forge_completed"; operation: "push"; branch: string; headSha: string }
  | { outcome: "forge_completed"; operation: "open_pull_request" | "view_pull_request" | "check_pull_request";
      pullRequest: { number: number; url: string; headSha: string; branch: string; base: string };
      checks?: import("./campaign-work-ledger.js").CampaignForgeCheckRollup };

export type LocalCampaignCommandResult =
  | { outcome: "refused"; reason: string }
  | { outcome: "finished"; exitCode: number | null; signal: string | null; output: string; truncated: boolean };

export type CampaignCommandResult = LocalCampaignCommandResult | CampaignForgeResult;

export type RunCampaignCommandMessage = {
  type: "run_campaign_command";
  requestId: string;
  sessionId: string;
  worktreePath: string;
} & ({ input: CampaignCommandInput; repository?: never } | { input: CampaignForgeInput; repository: string });

export interface CampaignCommandResultMessage {
  type: "campaign_command_result";
  requestId: string;
  sessionId: string;
  result: CampaignCommandResult;
}
