import { isAbsolute } from "node:path";
import { antigravityFileOperationKind, type ApprovalContext } from "@wollipog/protocol";
import { campaignOperationEvidence } from "./campaign-operation-evidence.js";

const FILE_TARGET_KEYS = ["TargetFile", "target_file", "file_path", "path"];
// agy 1.5.x's CLI harness sends `Path` with `Content`/`Overwrite`/`Append` (write_file),
// `Target`/`Replacement` or `Edits` (edit_file), and `ByteOffset` (read_file). Edits items carry
// only replacement text; the one `Path` stays the sole file target.
const FILE_ARGUMENT_KEYS = new Set([
  ...FILE_TARGET_KEYS, "toolSummary", "StartLine", "EndLine", "start_line", "end_line",
  "content", "CodeContent", "Overwrite", "old_string", "new_string", "replace_all",
  "TargetContent", "ReplacementContent", "ReplacementChunks", "AllowMultiple",
  "Content", "Target", "Replacement", "Edits", "ByteOffset",
]);
const NATIVE_TARGET_KEYS = new Map([
  ["view_file", "AbsolutePath"], ["read_file", "Path"], ["write_file", "Path"], ["edit_file", "Path"],
]);
const COMMAND_ARGUMENT_KEYS = new Set(["CommandLine", "Cwd", "WaitMsBeforeAsync", "toolSummary", "SafeToAutoRun"]);
/** agy 1.5.x's CLI harness run_command (oneharness `RunCommandTool`) has no Cwd parameter. The tool is
 * built with one fixed working directory, the folder its conversation was created in, and keeps no
 * shell between calls, so an earlier `cd` cannot move a later command. Only this exact argument set
 * (its schema requires WaitMsBeforeAsync) is that tool. Other Cwd-less frames stay partial. */
const SESSION_CWD_COMMAND_KEYS = new Set(["CommandLine", "WaitMsBeforeAsync", "NotificationTimeoutSeconds", "toolSummary"]);
// These are schema terms, so they can be reported without copying provider-supplied field names.
const EXECUTION_SELECTORS = ["RunPersistent", "RequestedTerminalID", "BypassSandbox", "IsDaemon"];

export function antigravityToolRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Identifies command-shaped frames for correlation or a veto. An approval still needs the
 * permission frame's explicit tool identity and kind. */
export function isAntigravityCommandFrame(tool: Record<string, unknown>): boolean {
  return tool.name === "run_command" || (tool.name == null && antigravityToolRecord(tool.rawInput) &&
    Object.hasOwn(tool.rawInput, "CommandLine"));
}

/** Decode the effect selectors in agy's ACP extension. The permission request's toolCall is
 * itself the correlated ToolCallUpdate. Titles, rendered content and partial updates cannot
 * supply missing selectors. Keep content arguments out of the normalized operation.
 * `conversationCwd` is the folder agy created this conversation in, passed only when the runner
 * created or verified it there. A Cwd-less 1.5.x command runs there and nowhere else. */
export function antigravityToolOperation(tool: Record<string, unknown>,
  attestation?: { reportDrop?: (reason: string) => void; conversationCwd?: string }): ApprovalContext["operation"] {
  const drop = (reason: string) => { attestation?.reportDrop?.(reason); return undefined; };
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
        !(key === "Blocking" && typeof raw.Blocking === "boolean") &&
        // Only when agy reminds the model that a command is still running. It selects no effect.
        !(key === "NotificationTimeoutSeconds" && Number.isFinite(raw.NotificationTimeoutSeconds)))) {
      const selectors = EXECUTION_SELECTORS.filter((key) => Object.hasOwn(raw, key));
      return drop(selectors.length ? `unsupported execution selector (${selectors.join(", ")})` :
        "unexpected command argument or invalid metadata");
    }
    if (cwd !== undefined) return { kind: "command", input, cwd };
    const conversationCwd = attestation?.conversationCwd;
    return conversationCwd && typeof raw.WaitMsBeforeAsync === "number" &&
      Object.keys(raw).every((key) => SESSION_CWD_COMMAND_KEYS.has(key))
      ? { kind: "command", input, cwd: conversationCwd, cwdSource: "acp_session" }
      : { kind: "command", input };
  }
  const kind = antigravityFileOperationKind(typeof tool.name === "string" ? tool.name : undefined);
  if (!kind) return drop("unsupported native tool");
  if (tool.kind !== kind) return drop("unexpected file tool kind");
  const nativeTargetKey = NATIVE_TARGET_KEYS.get(tool.name as string);
  if (Object.keys(raw).some((key) => !FILE_ARGUMENT_KEYS.has(key) && !explanation(key) && key !== nativeTargetKey &&
      !(key === "Append" && (tool.name === "write_to_file" || tool.name === "write_file") && typeof raw.Append === "boolean"))) {
    return drop("unexpected file argument");
  }
  // The 1.5.x payload fields are dropped from the normalized operation, so prove their schema first:
  // anything else (an unknown field inside an edit, say) could name another effect.
  const text = (value: unknown) => typeof value === "string";
  const edit = (value: unknown) => antigravityToolRecord(value) && text(value.Target) && text(value.Replacement) &&
    Object.keys(value).every((key) => key === "Target" || key === "Replacement" ||
      (key === "AllowMultiple" && typeof value.AllowMultiple === "boolean"));
  if ((Object.hasOwn(raw, "Content") && !text(raw.Content)) || (Object.hasOwn(raw, "Target") && !text(raw.Target)) ||
      (Object.hasOwn(raw, "Replacement") && !text(raw.Replacement)) ||
      (Object.hasOwn(raw, "ByteOffset") && !Number.isSafeInteger(raw.ByteOffset)) ||
      (Object.hasOwn(raw, "Edits") && !(Array.isArray(raw.Edits) && raw.Edits.length <= 256 && raw.Edits.every(edit)))) {
    return drop("invalid file argument");
  }
  const targetKeys = nativeTargetKey ? [...FILE_TARGET_KEYS, nativeTargetKey] : FILE_TARGET_KEYS;
  const targets = targetKeys.map((key) => raw[key]).filter((path) => path !== undefined);
  return targets.length === 1 && typeof targets[0] === "string" ? { kind: "file", path: targets[0] } :
    drop("missing or ambiguous file target");
}

/** Only explicit absolute file paths and working directories can be attested on this ACP path, or a
 * Cwd-less agy 1.5.x command's `conversationCwd` (see antigravityToolOperation). */
export function antigravityPermissionContext(tool: unknown, sessionRoot: string,
  reportDrop: (reason: string) => void, conversationCwd?: string): ApprovalContext | undefined {
  if (!antigravityToolRecord(tool) || typeof tool.toolCallId !== "string" || !tool.toolCallId ||
      typeof tool.name !== "string" || !/^[a-z][a-z0-9_]{0,63}$/u.test(tool.name)) {
    reportDrop("missing or invalid tool identity");
    return undefined;
  }
  const toolName = tool.name;
  const operation = antigravityToolOperation(tool, { reportDrop, ...(conversationCwd ? { conversationCwd } : {}) });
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
