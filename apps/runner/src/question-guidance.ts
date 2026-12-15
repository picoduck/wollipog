import { runnerSupportsProtocol, type AgentQuestionPreference } from "@wollipog/protocol";
import type { SessionMeta } from "./session-store.js";

/**
 * The structured question tool a session's harness gives its agent, or null when it has none
 * (#5197). Each of these reaches Wollipog as a structured question: a request card with options
 * and free text that notifies the user and continues the same turn.
 *
 * - Claude Code: `AskUserQuestion`.
 * - Codex App Server: `request_user_input`, which Wollipog enables in Default mode.
 * - Google Antigravity (the ACP `antigravity` profile): `ask_question`, answered through form
 *   elicitation (#4946). Other ACP agents have no tool Wollipog presents as a question.
 * - Pi: `request_user_input`, registered by Wollipog's agent-control extension, so only when that
 *   extension is installed for the session.
 *
 * Wollipog's own owner question (`request_owner_decision`) is offered only to a Full Control root
 * Orchestrator, which keeps its campaign's question rules and never receives this guidance, so it
 * is never the structured option named here.
 */
export function structuredQuestionTool(meta: Pick<SessionMeta, "driver" | "env">, acpProfile?: string): string | null {
  switch (meta.driver) {
    case "claude-code": return "AskUserQuestion";
    case "codex-app-server": return "request_user_input";
    case "acp": return acpProfile === "antigravity" ? "ask_question" : null;
    case "pi": return meta.env.WOLLIPOG_PI_AGENT_CONTROL_COMMAND ? "request_user_input" : null;
    default: return null;
  }
}

const OPEN = "[Wollipog Question Guidance]";
const CLOSE = "[/Wollipog Question Guidance]";
const NEED = "When you need the user's answer or decision before you can continue,";
const TAIL = "Explicit task instructions about how to ask take precedence. This guidance grants no authority. " +
  "Preference changes apply at the next session launch or resume.";

/** The block's text for one preference and question tool. Fixed Wollipog text plus the tool name;
 * never a credential, a path or user data. */
export function questionGuidanceText(preference: Exclude<AgentQuestionPreference, "none">, tool: string | null): string {
  if (preference === "text") {
    return `${OPEN} Agent Questions: Text Questions. ${NEED} ask in chat as ordinary text, not with a structured question tool, ` +
      `and end your turn. The user gets no question card or notification for it, so state plainly that you are waiting for their answer. ${TAIL} ${CLOSE}`;
  }
  if (!tool) {
    return `${OPEN} Agent Questions: Structured Questions. This session has no structured question tool that reaches Wollipog. ` +
      `${NEED} ask in chat and end your turn, stating plainly that you are waiting for an answer. ${TAIL} ${CLOSE}`;
  }
  return `${OPEN} Agent Questions: Structured Questions. ${NEED} ask with your structured question tool, ${tool}, ` +
    `instead of writing the question in chat. The user gets a question card and a notification, and their answer continues your turn. ` +
    `Offer clear options when you can. If ${tool} is unavailable in this session, ask in chat and end your turn. ${TAIL} ${CLOSE}`;
}

/**
 * The session's question guidance block, or undefined for none (#5197).
 *
 * Review sessions, delegated image reviewers and Orchestrators keep their existing question and
 * decision rules and never receive a block; the control plane sends `none` for every session in a
 * campaign for the same reason. A control plane older than the preference sends nothing, and a
 * session without a stored preference gets no block, so older peers keep today's prompts.
 */
export function questionGuidance(
  meta: Pick<SessionMeta, "driver" | "env" | "orchestrator" | "review" | "uiEvidenceReviewer" | "agentQuestions">,
  controlPlaneProtocolVersion: number | null,
  acpProfile?: string,
): string | undefined {
  if (meta.review || meta.uiEvidenceReviewer || meta.orchestrator) return undefined;
  if (!runnerSupportsProtocol(controlPlaneProtocolVersion, "agentQuestionGuidance")) return undefined;
  const preference = meta.agentQuestions;
  if (!preference || preference === "none") return undefined;
  return questionGuidanceText(preference, structuredQuestionTool(meta, acpProfile));
}
