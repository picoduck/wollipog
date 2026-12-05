import { isAbsolute } from "node:path";
import { antigravityFileOperationKind, type ApprovalContext } from "@wollipog/protocol";
import { campaignOperationEvidence } from "./campaign-operation-evidence.js";

const FILE_TARGET_KEYS = ["TargetFile", "target_file", "file_path", "path"];
const FILE_ARGUMENT_KEYS = new Set([
  ...FILE_TARGET_KEYS, "toolSummary", "StartLine", "EndLine", "start_line", "end_line",
  "content", "CodeContent", "Overwrite", "old_string", "new_string", "replace_all",
  "TargetContent", "ReplacementContent", "ReplacementChunks", "AllowMultiple",
]);
const COMMAND_ARGUMENT_KEYS = new Set(["CommandLine", "Cwd", "WaitMsBeforeAsync", "toolSummary", "SafeToAutoRun"]);
// These are schema terms, so they can be reported without copying provider-supplied field names.
const EXECUTION_SELECTORS = ["RunPersistent", "RequestedTerminalID", "BypassSandbox", "IsDaemon"];

export function antigravityToolRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Decode the effect selectors in agy's ACP extension. The permission request's toolCall is
 * itself the correlated ToolCallUpdate. Titles, rendered content and partial updates cannot
 * supply missing selectors. Keep content arguments out of the normalized operation. */
export function antigravityToolOperation(tool: Record<string, unknown>,
  attestation?: { reportDrop: (reason: string) => void }): ApprovalContext["operation"] {
  const drop = (reason: string) => { attestation?.reportDrop(reason); return undefined; };
  if (!antigravityToolRecord(tool.rawInput)) return drop("missing or invalid raw input");
  const raw = tool.rawInput;
  // agy 1.5.x includes descriptive metadata on both commands and file writes. Check its
  // type separately from effect selectors, which still require exact known keys.
  const explanation = (key: string) => key === "explanation" && typeof raw.explanation === "string";
  if (tool.name === "run_command") {
    const { CommandLine: input, Cwd: cwd } = raw;
    if (tool.kind !== "execute") return drop("unexpected command tool kind");
    if (typeof input !== "string") return drop("missing or invalid CommandLine");
    if (cwd !== undefined && typeof cwd !== "string") return drop("invalid Cwd");
    if (Object.keys(raw).some((key) => !COMMAND_ARGUMENT_KEYS.has(key) && !explanation(key) &&
        !(key === "Blocking" && typeof raw.Blocking === "boolean"))) {
      const selectors = EXECUTION_SELECTORS.filter((key) => Object.hasOwn(raw, key));
      return drop(selectors.length ? `unsupported execution selector (${selectors.join(", ")})` :
        "unexpected command argument or invalid metadata");
    }
    return { kind: "command", input, ...(cwd !== undefined ? { cwd } : {}) };
  }
  const kind = antigravityFileOperationKind(typeof tool.name === "string" ? tool.name : undefined);
  if (!kind) return drop("unsupported native tool");
  if (tool.kind !== kind) return drop("unexpected file tool kind");
  const nativeTargetKey = tool.name === "view_file" ? "AbsolutePath" : tool.name === "read_file" ? "Path" : undefined;
  if (Object.keys(raw).some((key) => !FILE_ARGUMENT_KEYS.has(key) && !explanation(key) && key !== nativeTargetKey &&
      !(key === "Append" && tool.name === "write_to_file" && typeof raw.Append === "boolean"))) {
    return drop("unexpected file argument");
  }
  const targetKeys = nativeTargetKey ? [...FILE_TARGET_KEYS, nativeTargetKey] : FILE_TARGET_KEYS;
  const targets = targetKeys.map((key) => raw[key]).filter((path) => path !== undefined);
  return targets.length === 1 && typeof targets[0] === "string" ? { kind: "file", path: targets[0] } :
    drop("missing or ambiguous file target");
}

/** Only explicit absolute file paths and working directories can be attested on this ACP path. */
export function antigravityPermissionContext(tool: unknown, sessionRoot: string,
  reportDrop: (reason: string) => void): ApprovalContext | undefined {
  if (!antigravityToolRecord(tool) || typeof tool.toolCallId !== "string" || !tool.toolCallId ||
      typeof tool.name !== "string" || !/^[a-z][a-z0-9_]{0,63}$/u.test(tool.name)) {
    reportDrop("missing or invalid tool identity");
    return undefined;
  }
  const toolName = tool.name;
  const operation = antigravityToolOperation(tool, { reportDrop });
  if (!operation) return { toolName };
  const boundedAbsolutePath = (path: string) =>
    isAbsolute(path) && path.length <= 1024 && !/[\x00-\x1f\x7f]/u.test(path);
  if (operation.kind === "file") {
    if (!boundedAbsolutePath(operation.path)) {
      reportDrop("file target must be a bounded absolute path");
      return { toolName };
    }
    if (tool.locations != null && !(Array.isArray(tool.locations) && tool.locations.every((location) =>
      antigravityToolRecord(location) && location.path === operation.path))) {
      reportDrop("locations disagree with the file target");
      return { toolName };
    }
  }
  if (operation.kind === "command") {
    if (!operation.input.trim() || operation.input.length > 2000) {
      reportDrop("missing or oversized CommandLine");
      return { toolName };
    }
    if (operation.cwd !== undefined && !boundedAbsolutePath(operation.cwd)) {
      reportDrop("Cwd must be a bounded absolute path");
      return { toolName };
    }
    if (tool.locations != null && !(Array.isArray(tool.locations) && tool.locations.length === 0)) {
      reportDrop("command has unexpected file locations");
      return { toolName };
    }
    if (operation.cwd === undefined) {
      reportDrop("missing Cwd");
      return { toolName, operation };
    }
  }
  const attested = campaignOperationEvidence(toolName, operation, sessionRoot);
  if (!attested.filesystem) reportDrop("operation has no resolved filesystem evidence");
  else if (!attested.filesystem.containment) reportDrop("operation is not proven inside the worktree");
  return { toolName, operation: attested };
}
