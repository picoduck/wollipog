import assert from "node:assert/strict";
import { test } from "node:test";
import { PROTOCOL_VERSION, RUNNER_CAPABILITY_MIN_PROTOCOL, type AgentDriverKind, type AgentQuestionPreference } from "@wollipog/protocol";
import { hasOwnerQuestionRoute, QUESTION_GUIDANCE_RETRACTION, questionGuidance, questionGuidanceText, structuredQuestionTool } from "./question-guidance.js";
import type { SessionMeta } from "./session-store.js";

const SUPPORTED = RUNNER_CAPABILITY_MIN_PROTOCOL.agentQuestionGuidance;
const PI_CONTROL = { WOLLIPOG_PI_AGENT_CONTROL_COMMAND: "/runner-private/agent-control" };
const CODEX_MCP = { WOLLIPOG_SESSION_MCP: "1" };

type Meta = Parameters<typeof questionGuidance>[0];
const meta = (driver: AgentDriverKind, agentQuestions: AgentQuestionPreference | undefined, extra: Partial<Meta> = {}): Meta =>
  ({ driver, env: { SECRET: "never-print-me" }, agentQuestions, ...extra });

/** Each harness Wollipog launches, with the question tool the block must name or null for chat,
 * and whether Wollipog's MCP server offers the standalone Owner Question as a further route. */
const HARNESSES: Array<{ name: string; driver: AgentDriverKind; env?: Record<string, string>; acpProfile?: string; tool: string | null; owner: boolean }> = [
  { name: "Claude Code", driver: "claude-code", tool: "AskUserQuestion", owner: true },
  { name: "Codex App Server with Wollipog's MCP server", driver: "codex-app-server", env: CODEX_MCP, tool: "request_user_input", owner: true },
  { name: "Codex App Server without it", driver: "codex-app-server", tool: "request_user_input", owner: false },
  { name: "Google Antigravity", driver: "acp", acpProfile: "antigravity", tool: "ask_question", owner: false },
  { name: "another ACP agent", driver: "acp", tool: null, owner: false },
  { name: "Pi with Wollipog's extension", driver: "pi", env: PI_CONTROL, tool: "request_user_input", owner: true },
  { name: "Pi without it", driver: "pi", tool: null, owner: false },
];

test("the question tool follows the session's harness", () => {
  for (const harness of HARNESSES) {
    assert.equal(structuredQuestionTool({ driver: harness.driver, env: harness.env ?? {} }, harness.acpProfile), harness.tool, harness.name);
    assert.equal(hasOwnerQuestionRoute({ driver: harness.driver, env: harness.env ?? {} }), harness.owner, harness.name);
  }
  // An ACP launch has the Owner Question only when the runner provisions Wollipog's MCP server for it.
  assert.equal(hasOwnerQuestionRoute({ driver: "acp", env: {} }, true), true);
  assert.equal(hasOwnerQuestionRoute({ driver: "acp", env: {} }, false), false);
  const provisioned = questionGuidance(meta("acp", "structured", { env: {} }), SUPPORTED, "antigravity", false, true)!;
  assert.ok(provisioned.includes("If ask_question is unavailable in this session, ask with Wollipog's request_owner_decision tool"));
  // The retired Codex exec driver never launches; it is never offered a tool either.
  assert.equal(structuredQuestionTool({ driver: "codex", env: {} }), null);
});

test("Structured Questions names each harness's tool, or chat where there is none", () => {
  for (const harness of HARNESSES) {
    const block = questionGuidance(meta(harness.driver, "structured", { env: harness.env ?? {} }), SUPPORTED, harness.acpProfile);
    assert.ok(block, harness.name);
    assert.match(block, /^\[Wollipog Question Guidance\] Agent Questions: Structured Questions\. /, harness.name);
    assert.match(block, /\[\/Wollipog Question Guidance\]$/, harness.name);
    if (harness.tool) {
      assert.match(block, new RegExp(`ask with your structured question tool, ${harness.tool}, instead of writing the question in chat`), harness.name);
      assert.match(block, /The user gets a question card and a notification/, harness.name);
      if (harness.owner) {
        // A Codex build that rejects Default-mode questions still has the standalone Owner Question.
        assert.ok(block.includes(`If ${harness.tool} is unavailable in this session, ask with Wollipog's request_owner_decision tool ` +
          `with kind "question", which also gives the user a question card. If neither is available, ask in chat and end your turn.`), harness.name);
      } else {
        assert.ok(block.includes(`If ${harness.tool} is unavailable in this session, ask in chat and end your turn.`), harness.name);
        assert.doesNotMatch(block, /request_owner_decision/, harness.name);
      }
      for (const other of ["AskUserQuestion", "request_user_input", "ask_question"].filter((name) => name !== harness.tool)) {
        assert.ok(!block.includes(other), `${harness.name} names only its own tool, not ${other}`);
      }
    } else {
      assert.match(block, /has no structured question tool that reaches Wollipog/, harness.name);
      assert.match(block, /ask in chat and end your turn/, harness.name);
      assert.doesNotMatch(block, /AskUserQuestion|request_user_input|ask_question/, harness.name);
    }
  }
});

test("Text Questions directs every harness to chat and says nothing will alert the user", () => {
  for (const harness of HARNESSES) {
    const block = questionGuidance(meta(harness.driver, "text", { env: harness.env ?? {} }), SUPPORTED, harness.acpProfile)!;
    assert.match(block, /^\[Wollipog Question Guidance\] Agent Questions: Text Questions\. /, harness.name);
    assert.match(block, /ask in chat as ordinary text, not with a structured question tool, and end your turn/, harness.name);
    assert.match(block, /The user gets no question card or notification for it/, harness.name);
    assert.doesNotMatch(block, /AskUserQuestion|request_user_input|ask_question|request_owner_decision/, harness.name);
  }
});

test("without a harness tool, the Owner Question is the structured route before chat", () => {
  const block = questionGuidanceText("structured", null, true);
  assert.ok(block.includes("ask with Wollipog's request_owner_decision tool with kind \"question\", which also gives the user a question card, " +
    "instead of writing the question in chat."));
  assert.ok(block.includes("If it is unavailable in this session, ask in chat and end your turn."));
  assert.doesNotMatch(block, /no structured question tool/);
});

test("No Guidance sends no block for any harness", () => {
  for (const harness of HARNESSES) {
    assert.equal(questionGuidance(meta(harness.driver, "none", { env: harness.env ?? {} }), SUPPORTED, harness.acpProfile), undefined, harness.name);
  }
});

test("every block is fixed text that grants nothing and carries no session data", () => {
  for (const harness of HARNESSES) {
    for (const preference of ["structured", "text"] as const) {
      const block = questionGuidance(meta(harness.driver, preference, { env: { ...harness.env, SECRET: "never-print-me" } }), SUPPORTED, harness.acpProfile)!;
      assert.match(block, /This guidance grants no authority\./);
      assert.match(block, /It replaces any earlier Wollipog question guidance in this conversation\./);
      assert.match(block, /Preference changes apply at the next session launch or resume\./);
      assert.doesNotMatch(block, /never-print-me|runner-private/);
    }
  }
});

test("review sessions, image reviewers and Orchestrators keep their own question rules", () => {
  const review = { harness: "claude-code" } as unknown as SessionMeta["review"];
  for (const preference of ["structured", "text"] as const) {
    for (const role of [
      { review },
      { uiEvidenceReviewer: { reviewId: "review" } },
      { orchestrator: { strictProjectIsolation: true } },
      { orchestrator: { strictProjectIsolation: false, control: { mode: "full_control" } } as unknown as SessionMeta["orchestrator"] },
    ]) {
      for (const harness of HARNESSES) {
        assert.equal(questionGuidance(meta(harness.driver, preference, { env: harness.env ?? {}, ...role }), SUPPORTED, harness.acpProfile),
          undefined, `${harness.name} ${Object.keys(role)[0]} ${preference}`);
      }
    }
  }
});

test("an older control plane, or none, leaves today's prompts unchanged", () => {
  assert.equal(questionGuidance(meta("claude-code", "structured"), SUPPORTED - 1), undefined);
  assert.equal(questionGuidance(meta("claude-code", "structured"), null), undefined);
  assert.equal(questionGuidance(meta("claude-code", undefined), PROTOCOL_VERSION), undefined, "no preference was ever sent");
  assert.ok(questionGuidance(meta("claude-code", "structured"), PROTOCOL_VERSION));
});

test("a continued conversation that held a block is told it no longer applies when none is sent now", () => {
  const delivered = { questionGuidanceDelivered: true };
  const review = { harness: "claude-code" } as unknown as SessionMeta["review"];
  for (const harness of HARNESSES) {
    const env = { env: harness.env ?? {} };
    for (const now of [
      meta(harness.driver, "none", { ...env, ...delivered }),
      meta(harness.driver, "structured", { ...env, ...delivered, orchestrator: { strictProjectIsolation: true } }),
      meta(harness.driver, "text", { ...env, ...delivered, review }),
      meta(harness.driver, "structured", { ...env, ...delivered, uiEvidenceReviewer: { reviewId: "review" } }),
    ]) {
      assert.equal(questionGuidance(now, SUPPORTED, harness.acpProfile, true), QUESTION_GUIDANCE_RETRACTION, harness.name);
      // A fresh conversation holds no earlier block, so it needs no retraction.
      assert.equal(questionGuidance(now, SUPPORTED, harness.acpProfile, false), undefined, harness.name);
    }
    // Nothing was ever delivered: nothing to retract.
    assert.equal(questionGuidance(meta(harness.driver, "none", env), SUPPORTED, harness.acpProfile, true), undefined, harness.name);
    // A block that still applies replaces the earlier one itself.
    assert.match(questionGuidance(meta(harness.driver, "text", { ...env, ...delivered }), SUPPORTED, harness.acpProfile, true)!, /Text Questions/);
  }
  assert.equal(questionGuidance(meta("claude-code", "none", delivered), SUPPORTED - 1, undefined, true), undefined, "older control plane");
  assert.ok(QUESTION_GUIDANCE_RETRACTION.startsWith("[Wollipog Question Guidance] Earlier Wollipog question guidance in this conversation no longer applies. "));
  assert.ok(QUESTION_GUIDANCE_RETRACTION.endsWith("This guidance grants no authority. [/Wollipog Question Guidance]"));
});
