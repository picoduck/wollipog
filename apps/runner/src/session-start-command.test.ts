import assert from "node:assert/strict";
import test from "node:test";
import type { StartSessionMessage } from "@wollipog/protocol";
import { SessionStartFence } from "./session-start-fence.js";
import { startSessionWithMaterializationFence } from "./session-start-command.js";

const command: StartSessionMessage = {
  type: "start_session",
  spec: {
    sessionId: "queued-session",
    agentId: "codex-native",
    workspaceId: "workspace",
    workspacePath: "/repo",
    command: "codex",
    args: [],
    env: {},
    useWorktree: false,
    driver: "codex-app-server",
  },
};

test("ordinary start_session exposes materialization before admission and provider completion", async () => {
  const fence = new SessionStartFence();
  let releaseAdmission!: () => void;
  const admission = new Promise<void>((resolve) => { releaseAdmission = resolve; });
  let providerConstructed = false;

  startSessionWithMaterializationFence(command, undefined, {
    track: (sessionId, materialized) => {
      fence.track(sessionId, materialized);
    },
    start: async (_command, _lifecycle, onMaterialized) => {
      // Models SessionManager after worktreePending=false and its synchronous admit-or-queue
      // decision: materialization is published before the capacity promise is awaited.
      onMaterialized(true);
      await admission;
      providerConstructed = true;
      return true;
    },
    failed: (error) => {
      throw error;
    },
  });

  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(fence.busy, false, "a start waiting for capacity has already materialized its root");
  assert.equal(providerConstructed, false);

  releaseAdmission();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(providerConstructed, true);
});
