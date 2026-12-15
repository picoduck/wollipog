import { runnerSupportsProtocol, type AgentQuestionPreference } from "@wollipog/protocol";
import { SESSION_CODEX_MCP_MARKER } from "./orchestrator-preset.js";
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

/**
 * Whether the session's provider has Wollipog's session-management MCP server, and with it the
 * Owner Question (`request_owner_decision` with kind "question"). A standalone Normal session may
 * ask its owner that way since v412 (#4894), so it is the structured route when the harness's own
 * tool is unavailable, for example a Codex build that rejects Default-mode questions. Campaign
 * sessions and Orchestrators never receive a block, so the route named here is always the
 * standalone one. Mirrors the MCP availability that Artifact Guidance uses; an ACP session has it
 * only when the runner provisions the server for this launch (`acpSessionMcp`).
 */
export function hasOwnerQuestionRoute(meta: Pick<SessionMeta, "driver" | "env">, acpSessionMcp = false): boolean {
  return meta.driver === "claude-code" || meta.driver === "acp" && acpSessionMcp ||
    meta.driver === "pi" && Boolean(meta.env.WOLLIPOG_PI_AGENT_CONTROL_COMMAND) ||
    meta.driver === "codex-app-server" && meta.env[SESSION_CODEX_MCP_MARKER] === "1";
}

const OPEN = "[Wollipog Question Guidance]";
const CLOSE = "[/Wollipog Question Guidance]";
const NEED = "When you need the user's answer or decision before you can continue,";
const OWNER_QUESTION = "Wollipog's request_owner_decision tool with kind \"question\", which also gives the user a question card";
const TAIL = "It replaces any earlier Wollipog question guidance in this conversation. " +
  "Explicit task instructions about how to ask take precedence. This guidance grants no authority. " +
  "Preference changes apply at the next session launch or resume.";

/** Sent instead of a block when a resumed or handed-off conversation already holds an earlier
 * block but no longer receives one: No Guidance was chosen, or the session became an Orchestrator,
 * a reviewer or part of a campaign, each of which keeps its own question rules. */
export const QUESTION_GUIDANCE_RETRACTION = `${OPEN} Earlier Wollipog question guidance in this conversation no longer applies. ` +
  `Ask questions as your own instructions and the task direct. This guidance grants no authority. ${CLOSE}`;

/** The block's text for one preference, question tool and Owner Question route. Fixed Wollipog
 * text plus tool names; never a credential, a path or user data. */
export function questionGuidanceText(preference: Exclude<AgentQuestionPreference, "none">, tool: string | null, ownerQuestion = false): string {
  if (preference === "text") {
    return `${OPEN} Agent Questions: Text Questions. ${NEED} ask in chat as ordinary text, not with a structured question tool, ` +
      `and end your turn. The user gets no question card or notification for it, so state plainly that you are waiting for their answer. ${TAIL} ${CLOSE}`;
  }
  if (!tool && !ownerQuestion) {
    return `${OPEN} Agent Questions: Structured Questions. This session has no structured question tool that reaches Wollipog. ` +
      `${NEED} ask in chat and end your turn, stating plainly that you are waiting for an answer. ${TAIL} ${CLOSE}`;
  }
  if (!tool) {
    return `${OPEN} Agent Questions: Structured Questions. ${NEED} ask with ${OWNER_QUESTION}, instead of writing the question in chat. ` +
      `Offer clear options when you can. If it is unavailable in this session, ask in chat and end your turn. ${TAIL} ${CLOSE}`;
  }
  const fallback = ownerQuestion
    ? `If ${tool} is unavailable in this session, ask with ${OWNER_QUESTION}. If neither is available, ask in chat and end your turn.`
    : `If ${tool} is unavailable in this session, ask in chat and end your turn.`;
  return `${OPEN} Agent Questions: Structured Questions. ${NEED} ask with your structured question tool, ${tool}, ` +
    `instead of writing the question in chat. The user gets a question card and a notification, and their answer continues your turn. ` +
    `Offer clear options when you can. ${fallback} ${TAIL} ${CLOSE}`;
}

type QuestionGuidanceMeta = Pick<SessionMeta, "driver" | "env" | "orchestrator" | "review" | "uiEvidenceReviewer" | "agentQuestions"> &
  Partial<Pick<SessionMeta, "questionGuidanceDelivered">>;

/** The session's own block, or undefined when it gets none. */
function activeQuestionGuidance(meta: QuestionGuidanceMeta, acpProfile?: string, acpSessionMcp = false): string | undefined {
  if (meta.review || meta.uiEvidenceReviewer || meta.orchestrator) return undefined;
  const preference = meta.agentQuestions;
  if (!preference || preference === "none") return undefined;
  return questionGuidanceText(preference, structuredQuestionTool(meta, acpProfile), hasOwnerQuestionRoute(meta, acpSessionMcp));
}

/**
 * The session's question guidance, or undefined for none (#5197).
 *
 * Review sessions, delegated image reviewers and Orchestrators keep their existing question and
 * decision rules and never receive a block; the control plane sends `none` for every session in a
 * campaign for the same reason. A control plane older than the preference sends nothing, and a
 * session without a stored preference gets no block, so older peers keep today's prompts.
 *
 * `continuesConversation` is true when the provider resumes, or is handed, a conversation that
 * already exists. If an earlier block reached it and none applies now, the retraction is sent so
 * the earlier instruction does not outlive the preference or role that produced it.
 * `acpSessionMcp` is true when the runner adds Wollipog's session MCP server to an ACP launch.
 */
export function questionGuidance(
  meta: QuestionGuidanceMeta,
  controlPlaneProtocolVersion: number | null,
  acpProfile?: string,
  continuesConversation = false,
  acpSessionMcp = false,
): string | undefined {
  if (!runnerSupportsProtocol(controlPlaneProtocolVersion, "agentQuestionGuidance")) return undefined;
  const block = activeQuestionGuidance(meta, acpProfile, acpSessionMcp);
  if (block) return block;
  return continuesConversation && meta.questionGuidanceDelivered ? QUESTION_GUIDANCE_RETRACTION : undefined;
}
