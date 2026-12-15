import { isDeepStrictEqual } from "node:util";
import { antigravityToolRecord } from "./antigravity-tool-operation.js";

const MAX_CALLS = 128;
const MAX_UPDATE_LENGTH = 8192;

export interface AntigravityPermissionCall {
  tool: unknown;
  cwdFromUpdate?: true;
  diagnostic?: string;
  refusal?: string;
  /** An earlier command that can inform a veto, without supplying approval evidence. */
  priorCommand?: Record<string, unknown>;
}

function callId(tool: Record<string, unknown>): string | undefined {
  const id = tool.toolCallId;
  return typeof id === "string" && id.length > 0 && id.length <= 256 ? id : undefined;
}

function reconcileFrames(earlier: Record<string, unknown>, later: Record<string, unknown>,
  source: "update" | "permission") {
  const a = earlier.rawInput ?? {};
  const b = later.rawInput ?? {};
  if (!antigravityToolRecord(a) || !antigravityToolRecord(b)) return null;
  let rawInput = source === "update" ? later.rawInput ?? earlier.rawInput : later.rawInput;
  try {
    if (Object.keys(a).some((key) => Object.hasOwn(b, key) && !isDeepStrictEqual(a[key], b[key]))) return null;
    for (const key of ["name", "kind", "locations"]) {
      if (earlier[key] != null && later[key] != null && !isDeepStrictEqual(earlier[key], later[key])) return null;
    }
    // ACP updates replace rawInput wholesale. A permission frame is a request referencing this
    // call. Recover its one missing selector only if the rest of its supplied arguments agree.
    if (source === "permission" && later.rawInput != null && Object.hasOwn(a, "Cwd") && !Object.hasOwn(b, "Cwd")) {
      const { Cwd: _cwd, ...previousArguments } = a;
      if (!isDeepStrictEqual(previousArguments, b)) return null;
      rawInput = { ...b, Cwd: a.Cwd };
    } else if (source === "permission" && later.rawInput != null && Object.keys(a).some((key) => !Object.hasOwn(b, key))) {
      // Do not silently discard a previously observed argument, especially an unknown selector.
      return null;
    }
  } catch { return null; } // An uncomparable payload cannot supply evidence.
  // Keep unknown keys from the latest update or permission frame for the decoder to reject.
  return { ...later, name: later.name ?? earlier.name, kind: later.kind ?? earlier.kind,
    locations: later.locations ?? earlier.locations, rawInput };
}

function bounded(update: Record<string, unknown>): boolean {
  try { return JSON.stringify(update).length <= MAX_UPDATE_LENGTH; }
  catch { return false; }
}

function hasCwd(tool: Record<string, unknown> | null | undefined): boolean {
  return antigravityToolRecord(tool?.rawInput) && Object.hasOwn(tool.rawInput, "Cwd");
}

/** The ACP client feeds this only live updates from its active conversation and resets it at
 * turn/session boundaries. Nothing here authorizes an operation. */
export class AntigravityCommandCorrelation {
  private readonly updates = new Map<string, Record<string, unknown> | null>();
  private overflow = false;

  clear(): void {
    this.updates.clear();
    this.overflow = false;
  }

  observe(tool: Record<string, unknown>): void {
    const id = callId(tool);
    if (!id) return;
    const earlier = this.updates.get(id);
    const unnamedCommand = tool.name == null && antigravityToolRecord(tool.rawInput) &&
      Object.hasOwn(tool.rawInput, "CommandLine");
    if (earlier === null || (!earlier && tool.name !== "run_command" && !unnamedCommand)) return;
    if (!earlier && this.updates.size >= MAX_CALLS) {
      this.overflow = true;
      return;
    }
    const { name, kind, locations, rawInput } = tool;
    const fields = { name, kind, locations, rawInput };
    const active = tool.status == null || tool.status === "pending" || tool.status === "in_progress";
    const merged = active && !(earlier && tool.sessionUpdate === "tool_call") && bounded(fields) ?
      reconcileFrames(earlier ?? {}, fields, "update") : null;
    // Keep a tombstone for conflicts, completion, or duplicate initial updates until turn end.
    this.updates.set(id, merged && bounded(merged) ? merged : null);
  }

  permission(tool: unknown): AntigravityPermissionCall {
    if (!antigravityToolRecord(tool)) return { tool };
    const id = callId(tool);
    const earlier = id === undefined ? undefined : this.updates.get(id);
    if (id !== undefined && earlier !== undefined) this.updates.set(id, null);
    if (tool.name !== "run_command") return earlier ? { tool, priorCommand: earlier } : { tool };
    const priorUnavailable = earlier === undefined && this.overflow;
    const diagnostic = `Cwd in permission frame: ${hasCwd(tool) ? "present" : "absent"}. ` +
      `Cwd in matched tool update: ${earlier === null || priorUnavailable ? "unverifiable" : hasCwd(earlier) ? "present" : "absent"}.`;
    // A full frame can stand on its own when the correlation cache has reached its limit.
    // An observed conflict still refuses evidence, including when the frame supplies Cwd.
    if (earlier === null || (priorUnavailable && !hasCwd(tool))) {
      return { tool, diagnostic, refusal: "prior tool update is unavailable or ambiguous" };
    }
    if (!earlier) return { tool, diagnostic };

    const { name, kind, locations, rawInput } = tool;
    const fields = { name, kind, locations, rawInput };
    const merged = bounded(fields) ? reconcileFrames(earlier, fields, "permission") : null;
    if (!merged || !bounded(merged)) return { tool, diagnostic, priorCommand: earlier,
      refusal: "permission frame disagrees with the matched tool update or exceeds bounds" };
    // Keep the permission frame's tool identity and kind requirements. Recover only arguments
    // and previously reported locations, which the same attestation checks still validate.
    return { tool: { ...tool, rawInput: merged.rawInput, locations: merged.locations }, diagnostic,
      ...(merged.rawInput == null ? { priorCommand: earlier } : {}),
      ...(!hasCwd(tool) && hasCwd(merged) ? { cwdFromUpdate: true } : {}) };
  }
}
