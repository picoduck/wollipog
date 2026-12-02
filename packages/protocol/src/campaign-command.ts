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

export type CampaignCommandResult =
  | { outcome: "refused"; reason: string }
  | { outcome: "finished"; exitCode: number | null; signal: string | null; output: string; truncated: boolean };

export interface RunCampaignCommandMessage {
  type: "run_campaign_command";
  requestId: string;
  sessionId: string;
  worktreePath: string;
  input: CampaignCommandInput;
}

export interface CampaignCommandResultMessage {
  type: "campaign_command_result";
  requestId: string;
  sessionId: string;
  result: CampaignCommandResult;
}
