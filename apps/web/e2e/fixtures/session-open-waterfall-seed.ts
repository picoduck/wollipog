import { PROTOCOL_VERSION, type ControlPlaneToRunner, type GitStatusInfo, type GitSummaryInfo, type RunnerMetadata,
  type SessionEventPayload } from "@wollipog/protocol";
import { ControlPlaneDb } from "../../../control-plane/src/db.js";

export const WATERFALL_RUNNER_ID = "waterfall-runner";
export const WATERFALL_WELCOME_ID = "waterfall-welcome";
export const WATERFALL_FINISHED_ID = "waterfall-finished";
export const WATERFALL_RUNNING_ID = "waterfall-running";
export const WATERFALL_WARMUP_ID = "waterfall-warmup";
export const WATERFALL_WELCOME_TITLE = "Waterfall Benchmark Ready";
export const WATERFALL_FINISHED_TITLE = "Synthetic Finished Session";
export const WATERFALL_RUNNING_TITLE = "Synthetic Running Session";
export const WATERFALL_WARMUP_TITLE = "Synthetic Warmup Session";
export const WATERFALL_TURNS = 40;
/** The last row each transcript paints at its tail, once the opening has rendered. */
export const waterfallTailText = (sessionId: string) => `Synthetic ${sessionId} final answer ${WATERFALL_TURNS}.`;
export const WATERFALL_WORKTREE = "/synthetic/waterfall/worktree";

/** Deterministic, private synthetic data: no real prompts, paths, identities or transcript bytes.
 * Each long session holds 40 turns of a prompt, 20 tool calls with an update each and a final
 * answer, so its history spans several opening windows. The running session's last turn is open. */
export function seedSessionOpenWaterfall(databasePath: string) {
  const db = ControlPlaneDb.open(databasePath);
  try {
    const runner: RunnerMetadata = { runnerId: WATERFALL_RUNNER_ID, hostname: "test-host", os: "linux",
      version: "synthetic", workspaces: [], agents: [{ id: "fixture", name: "Codex", command: "fixture",
        args: [], env: {}, driver: "codex-app-server", available: true }] };
    db.registerRunner(runner, Date.now(), PROTOCOL_VERSION);
    const create = (id: string, title: string) => db.createSession({ id, title, runnerId: runner.runnerId,
      workspaceId: null, agentId: "fixture", useWorktree: true, driver: "codex-app-server", config: {}, now: Date.now() - 120_000 });
    const insert = db.raw().prepare("INSERT INTO session_events(session_id, seq, ts, kind, payload) VALUES(?,?,?,?,?)");
    const seedHistory = (id: string, title: string, open: boolean) => {
      create(id, title);
      let seq = 0;
      const append = (payload: SessionEventPayload) => insert.run(id, ++seq, Date.now() - 90_000, payload.kind, JSON.stringify(payload));
      db.raw().exec("BEGIN");
      for (let turn = 1; turn <= WATERFALL_TURNS; turn++) {
        append({ kind: "user_message", text: `Synthetic ${id} prompt ${turn}.`, turnId: `${id}-turn-${turn}` });
        for (let call = 0; call < 20; call++) {
          const toolCallId = `${id}-tool-${turn}-${call}`;
          append({ kind: "tool_call", toolCallId, title: `Check synthetic item ${turn}.${call + 1}`, status: "running",
            toolKind: "read", text: "Synthetic tool input." });
          append({ kind: "tool_call_update", toolCallId, status: "completed", text: "Synthetic tool result." });
        }
        append({ kind: "agent_message", text: turn === WATERFALL_TURNS ? waterfallTailText(id) : `Synthetic ${id} answer ${turn}.`, final: true });
        if (!open || turn < WATERFALL_TURNS) append({ kind: "conversation_checkpoint", turn });
      }
      db.raw().exec("COMMIT");
      db.raw().prepare(`UPDATE sessions SET message_count=?, last_event_at=?, runner_history_epoch=1,
        runner_history_tail_seq=?, hydrated_seq=?, worktree_path=? WHERE id=?`)
        .run(WATERFALL_TURNS * 2, Date.now() - 90_000, seq, seq, WATERFALL_WORKTREE, id);
    };
    // The Inbox selects its first row on load; that row is never a measured session, so opening
    // one is never already prepared by the landing selection.
    create(WATERFALL_WELCOME_ID, WATERFALL_WELCOME_TITLE);
    seedHistory(WATERFALL_FINISHED_ID, WATERFALL_FINISHED_TITLE, false);
    seedHistory(WATERFALL_RUNNING_ID, WATERFALL_RUNNING_TITLE, true);
    seedHistory(WATERFALL_WARMUP_ID, WATERFALL_WARMUP_TITLE, false);
    const welcome = db.appendEvent(WATERFALL_WELCOME_ID, { kind: "user_message", text: "Warm the application before measuring session opening." }, Date.now());
    db.raw().prepare("UPDATE sessions SET runner_history_epoch=1, runner_history_tail_seq=?, hydrated_seq=? WHERE id=?")
      .run(welcome.seq, welcome.seq, WATERFALL_WELCOME_ID);
    for (const id of [WATERFALL_FINISHED_ID, WATERFALL_WARMUP_ID, WATERFALL_WELCOME_ID]) db.updateSessionStatus(id, "idle", Date.now());
    db.updateSessionStatus(WATERFALL_RUNNING_ID, "running", Date.now());
    return runner;
  } finally { db.close(); }
}

const STATUS: GitStatusInfo = { branch: "synthetic-branch", files: [{ status: "M", path: "synthetic.txt" }], hasChanges: true,
  ahead: 1, remoteUrl: null, headSha: "0".repeat(40), detached: false, upstreamBranch: null, baseRef: "refs/remotes/origin/main",
  worktreeKind: "linked", stagedCount: 0, modifiedCount: 1, untrackedCount: 0, conflictedCount: 0, operation: null,
  remoteRefsAt: null, addedLines: 1, deletedLines: 0 };
const SUMMARY: GitSummaryInfo = { branch: STATUS.branch, hasChanges: true, ahead: 1, behind: 0, addedLines: 1, deletedLines: 0,
  remoteUrl: null, headSha: STATUS.headSha, detached: false, upstreamBranch: null, baseRef: STATUS.baseRef, worktreeKind: "linked",
  pr: null, checks: null, forge: null };

/** A synthetic runner that keeps the seeded sessions live and answers Git reads after a fixed delay:
 * a local status read is fast, while a summary also waits on the forge. Every other request it
 * receives is counted, so a measurement can show that opening needs nothing else from the runner. */
export async function connectWaterfallRunner(base: string, runner: RunnerMetadata,
  delays: { statusMs: number; summaryMs: number }) {
  const socket = new WebSocket(`${base.replace("http:", "ws:")}/runner`);
  const received: string[] = [];
  // Git reads the runner is answering at once; status and summary overlapping shows as 2.
  let gitInFlight = 0;
  let maxGitInFlight = 0;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  await new Promise<void>((done, reject) => {
    socket.addEventListener("error", () => reject(new Error("synthetic runner connection failed")));
    socket.addEventListener("open", () => socket.send(JSON.stringify({ type: "register", token: "dev-local-token", runner,
      protocolVersion: PROTOCOL_VERSION,
      liveSessions: [WATERFALL_WELCOME_ID, WATERFALL_FINISHED_ID, WATERFALL_RUNNING_ID, WATERFALL_WARMUP_ID] })));
    socket.addEventListener("message", event => {
      const message = JSON.parse(String(event.data)) as ControlPlaneToRunner;
      if (message.type === "registered") {
        heartbeat = setInterval(() => socket.send(JSON.stringify({ type: "heartbeat", runnerId: runner.runnerId, ts: Date.now() })), 5_000);
        // Its provider is mid-turn: the open last turn is still being worked on.
        socket.send(JSON.stringify({ type: "session_status", sessionId: WATERFALL_RUNNING_ID, status: "running" }));
        done();
        return;
      }
      if (message.type === "register_rejected") { reject(new Error(message.reason)); return; }
      if (message.type === "git_action" && (message.action.kind === "status" || message.action.kind === "summary")) {
        received.push(`git:${message.action.kind}`);
        gitInFlight++;
        maxGitInFlight = Math.max(maxGitInFlight, gitInFlight);
        const data = message.action.kind === "status" ? { status: STATUS } : { summary: SUMMARY };
        setTimeout(() => {
          gitInFlight--;
          if (socket.readyState === WebSocket.OPEN) {
            socket.send(JSON.stringify({ type: "git_result", requestId: message.requestId, ok: true, data }));
          }
        }, message.action.kind === "status" ? delays.statusMs : delays.summaryMs);
        return;
      }
      received.push(message.type);
    });
  });
  return {
    received: () => [...received],
    maxGitInFlight: () => maxGitInFlight,
    reset: () => { received.length = 0; maxGitInFlight = gitInFlight; },
    stop() { if (heartbeat) clearInterval(heartbeat); socket.close(); },
  };
}
