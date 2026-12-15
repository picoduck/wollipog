import assert from "node:assert/strict";
import { test } from "node:test";
import { PROTOCOL_VERSION, RUNNER_CAPABILITY_MIN_PROTOCOL, type AgentDriverKind, type AgentQuestionPreference } from "@wollipog/protocol";
import { questionGuidance, structuredQuestionTool } from "./question-guidance.js";
import type { SessionMeta } from "./session-store.js";

const SUPPORTED = RUNNER_CAPABILITY_MIN_PROTOCOL.agentQuestionGuidance;
const PI_CONTROL = { WOLLIPOG_PI_AGENT_CONTROL_COMMAND: "/runner-private/agent-control" };

type Meta = Parameters<typeof questionGuidance>[0];
const meta = (driver: AgentDriverKind, agentQuestions: AgentQuestionPreference | undefined, extra: Partial<Meta> = {}): Meta =>
  ({ driver, env: { SECRET: "never-print-me" }, agentQuestions, ...extra });

/** Each harness Wollipog launches, with the question tool the block must name or null for chat. */
const HARNESSES: Array<{ name: string; driver: AgentDriverKind; env?: Record<string, string>; acpProfile?: string; tool: string | null }> = [
  { name: "Claude Code", driver: "claude-code", tool: "AskUserQuestion" },
  { name: "Codex App Server", driver: "codex-app-server", tool: "request_user_input" },
  { name: "Google Antigravity", driver: "acp", acpProfile: "antigravity", tool: "ask_question" },
  { name: "another ACP agent", driver: "acp", tool: null },
  { name: "Pi with Wollipog's extension", driver: "pi", env: PI_CONTROL, tool: "request_user_input" },
  { name: "Pi without it", driver: "pi", tool: null },
];

test("the question tool follows the session's harness", () => {
  for (const harness of HARNESSES) {
    assert.equal(structuredQuestionTool({ driver: harness.driver, env: harness.env ?? {} }, harness.acpProfile), harness.tool, harness.name);
  }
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
      assert.match(block, new RegExp(`If ${harness.tool} is unavailable in this session, ask in chat and end your turn`), harness.name);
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
    assert.doesNotMatch(block, /AskUserQuestion|request_user_input|ask_question/, harness.name);
  }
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
