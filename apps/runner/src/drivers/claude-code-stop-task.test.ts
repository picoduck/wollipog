import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { PassThrough, Writable } from "node:stream";
import { test } from "node:test";
import {
  CLAUDE_PERSISTENT_FLAG,
  CLAUDE_STOP_TASK_CONFIRM_MS,
  CLAUDE_STOP_TASK_RESPONSE_MS,
  ClaudeCodeDriver,
} from "./claude-code.js";
import type { DriverBackgroundWorkUpdate, DriverCallbacks, DriverOptions } from "./driver.js";

// #1780: stopping one Claude background task by id, through the `stop_task` control request, keeps
// the provider process, its conversation, and every other task. The frame order below is the one
// Claude Code 2.1.283 produced in a live probe: `task_updated` (killed), then `task_notification`
// (stopped), then the control response. Claude answers `stop_task` with success even for a task
// it does not know, so only its own report proves a task ended.

const baseOpts: DriverOptions = {
  command: "claude",
  args: [],
  cwd: "/tmp/stop-task",
  env: {},
  config: { permissionMode: "acceptEdits" },
  context: { kind: "native" },
};

function recordingStdin(): { stdin: Writable; frames: any[] } {
  const frames: any[] = [];
  let buffer = "";
  const stdin = new Writable({
    write(chunk, _encoding, callback) {
      buffer += String(chunk);
      let index: number;
      while ((index = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        if (line.trim()) frames.push(JSON.parse(line));
      }
      callback();
    },
  });
  return { stdin, frames };
}

function fakeProcess(stdin: Writable) {
  const child = new EventEmitter() as any;
  child.pid = 123;
  child.stdin = stdin;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = () => true;
  return child;
}

function nextTask(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

const frame = (child: any, value: unknown) => child.stdout.write(JSON.stringify(value) + "\n");
const taskStarted = (child: any, taskId: string, toolUseId: string) =>
  frame(child, { type: "system", subtype: "task_started", task_id: taskId, tool_use_id: toolUseId });
const killedReport = (child: any, taskId: string, toolUseId: string) => {
  frame(child, { type: "system", subtype: "task_updated", task_id: taskId, patch: { status: "killed", end_time: 1 } });
  frame(child, { type: "system", subtype: "task_notification", task_id: taskId, tool_use_id: toolUseId, status: "stopped" });
};
const controlResponse = (child: any, requestId: string, subtype: "success" | "error" = "success") =>
  frame(child, subtype === "success"
    ? { type: "control_response", response: { subtype, request_id: requestId, response: {} } }
    : { type: "control_response", response: { subtype, request_id: requestId, error: "no" } });

interface Harness {
  driver: ClaudeCodeDriver;
  spawned: any[];
  frames: any[];
  background: DriverBackgroundWorkUpdate[];
  events: unknown[];
  stderr: string[];
  timers: Array<{ callback: () => void; delay: number; cleared: boolean }>;
  killed: any[];
}

function harness(opts: Partial<DriverOptions> = {}): Harness {
  const spawned: any[] = [];
  const background: DriverBackgroundWorkUpdate[] = [];
  const events: unknown[] = [];
  const stderr: string[] = [];
  const timers: Harness["timers"] = [];
  const killed: any[] = [];
  const recorded = recordingStdin();
  const cb: DriverCallbacks = {
    onEvent: (event) => events.push(event),
    onStderr: (text) => stderr.push(text),
    onExit: () => {},
    onBackgroundWork: (update) => background.push(update),
  };
  const driver = new ClaudeCodeDriver({ ...baseOpts, ...opts }, cb, {
    spawn: () => {
      const child = fakeProcess(recorded.stdin);
      spawned.push(child);
      return child;
    },
    kill: (process: any) => killed.push(process),
    setTimer: (callback: () => void, delay: number) => {
      const timer = { callback, delay, cleared: false, unref() {} };
      timers.push(timer);
      return timer as any;
    },
    clearTimer: (timer: any) => { if (timer) timer.cleared = true; },
  } as any);
  return { driver, spawned, frames: recorded.frames, background, events, stderr, timers, killed };
}

/** One turn that launches a monitor and a shell task, then settles with both still running. */
async function launchTwoTasks(h: Harness): Promise<any> {
  const turn = h.driver.prompt("watch CI and run the suite");
  await nextTask();
  const child = h.spawned[0];
  taskStarted(child, "monitor-1", "toolu_monitor");
  taskStarted(child, "shell-2", "toolu_shell");
  frame(child, { type: "result", subtype: "success" });
  assert.equal(await turn, "end_turn");
  assert.deepEqual(h.background.at(-1)?.pendingTaskIds, ["monitor-1", "shell-2"]);
  return child;
}

function stopRequest(h: Harness, taskId: string): any {
  const request = h.frames.find((value) => value.type === "control_request" &&
    value.request?.subtype === "stop_task" && value.request?.task_id === taskId);
  assert.ok(request, `no stop_task control request for ${taskId}`);
  return request;
}

test("stopping one job ends only that task, keeps the process and the other job, and reports it killed by the runner (#1780)", async () => {
  const h = harness();
  const child = await launchTwoTasks(h);

  const stopping = h.driver.stopBackgroundJob("monitor-1");
  await nextTask();
  const request = stopRequest(h, "monitor-1");
  assert.match(request.request_id, /^wollipog_stop_task_/);
  killedReport(child, "monitor-1", "toolu_monitor");
  controlResponse(child, request.request_id);
  const result = await stopping;

  assert.equal(result.status, "stopped");
  const job = result.status === "stopped" ? result.job : undefined;
  assert.deepEqual(job && { id: job.id, status: job.status, continuationRequired: job.continuationRequired,
    endedByRunner: job.endedByRunner, toolUseId: job.toolUseId },
  { id: "monitor-1", status: "killed", continuationRequired: false, endedByRunner: true, toolUseId: "toolu_monitor" });
  const report = h.background.at(-1)!;
  assert.equal(report.state, "running", "the other job keeps running");
  assert.deepEqual(report.pendingTaskIds, ["shell-2"]);
  assert.deepEqual(report.terminalJobs?.map((terminal) => [terminal.id, terminal.status]), [["monitor-1", "killed"]]);
  assert.equal(h.background.filter((update) => update.terminalJobs?.length).length, 1, "the kill is reported once");
  assert.equal(h.background.some((update) => update.state === "orphaned"), false);
  assert.equal(child.stdin.writableEnded, false, "the provider process is kept");
  assert.deepEqual(h.killed, []);
  assert.equal(h.stderr.some((text) => text.includes("control_response")), false, "the answer is consumed, not ignored");

  // Claude may repeat its report of the stopped task; the ended job is not revived.
  frame(child, { type: "system", subtype: "task_notification", task_id: "monitor-1", status: "stopped" });
  await nextTask();
  assert.deepEqual(h.background.at(-1)?.pendingTaskIds, ["shell-2"]);

  // The conversation continues in the same process.
  const next = h.driver.prompt("next");
  await nextTask();
  frame(child, { type: "result", subtype: "success" });
  assert.equal(await next, "end_turn");
  assert.equal(h.spawned.length, 1);
  h.driver.dispose();
});

test("a job can be stopped while a turn is running, and the turn is unaffected (#1780)", async () => {
  const h = harness();
  const child = await launchTwoTasks(h);
  const turn = h.driver.prompt("keep working");
  await nextTask();
  const stopping = h.driver.stopBackgroundJob("shell-2");
  await nextTask();
  const request = stopRequest(h, "shell-2");
  killedReport(child, "shell-2", "toolu_shell");
  controlResponse(child, request.request_id);
  const result = await stopping;
  assert.equal(result.status, "stopped");
  assert.equal(result.status === "stopped" && result.job.continuationRequired, false);
  assert.deepEqual(h.background.at(-1)?.pendingTaskIds, ["monitor-1"]);
  frame(child, { type: "assistant", message: { content: [{ type: "text", text: "still here" }] } });
  frame(child, { type: "result", subtype: "success" });
  assert.equal(await turn, "end_turn");
  h.driver.dispose();
});

test("an answer without Claude's report leaves the job as it was (#1780)", async () => {
  const h = harness();
  const child = await launchTwoTasks(h);
  const stopping = h.driver.stopBackgroundJob("monitor-1");
  await nextTask();
  controlResponse(child, stopRequest(h, "monitor-1").request_id);
  await nextTask();
  const confirm = h.timers.find((timer) => timer.delay === CLAUDE_STOP_TASK_CONFIRM_MS && !timer.cleared);
  assert.ok(confirm, "the runner waits briefly for the report");
  confirm.callback();
  assert.deepEqual(await stopping, { status: "refused", reason: "unconfirmed" });
  assert.deepEqual(h.background.at(-1)?.pendingTaskIds, ["monitor-1", "shell-2"]);

  // A report that arrives only after the window still ends the job, on the ordinary killed path,
  // so a slow stop cannot leave it blocking a sibling or a handoff forever. It is marked as the
  // late confirmation of the stop, so the runner keeps who asked (#1849). Its trailing
  // notification does not revive it.
  killedReport(child, "monitor-1", "toolu_monitor");
  await nextTask();
  const late = h.background.at(-1)!;
  assert.deepEqual(late.pendingTaskIds, ["shell-2"]);
  assert.deepEqual(late.terminalJobs?.map((job) => [job.id, job.status, job.endedByRunner, job.stopConfirmedLate, job.stoppedByModel]),
    [["monitor-1", "killed", undefined, true, undefined]]);
  assert.equal(late.terminalJobs?.[0]?.continuationRequired, true, "outside a turn, the provider is told the job ended");
  frame(child, { type: "system", subtype: "task_notification", task_id: "monitor-1", status: "stopped" });
  await nextTask();
  assert.deepEqual(h.background.at(-1)?.pendingTaskIds, ["shell-2"]);
  h.driver.dispose();
});

test("a report that trails the answer within the confirmation window still counts (#1780)", async () => {
  const h = harness();
  const child = await launchTwoTasks(h);
  const stopping = h.driver.stopBackgroundJob("monitor-1");
  await nextTask();
  controlResponse(child, stopRequest(h, "monitor-1").request_id);
  await nextTask();
  killedReport(child, "monitor-1", "toolu_monitor");
  const result = await stopping;
  assert.equal(result.status, "stopped");
  assert.ok(h.timers.find((timer) => timer.delay === CLAUDE_STOP_TASK_CONFIRM_MS)?.cleared);
  h.driver.dispose();
});

test("a refused, unanswered, or interrupted stop leaves the job running (#1780)", async () => {
  const rejected = harness();
  const rejectedChild = await launchTwoTasks(rejected);
  const refusing = rejected.driver.stopBackgroundJob("monitor-1");
  await nextTask();
  controlResponse(rejectedChild, stopRequest(rejected, "monitor-1").request_id, "error");
  assert.deepEqual(await refusing, { status: "refused", reason: "provider_rejected" });
  assert.deepEqual(rejected.background.at(-1)?.pendingTaskIds, ["monitor-1", "shell-2"]);
  // A refused stop is not remembered: a later `stopped` report keeps its previous meaning.
  frame(rejectedChild, { type: "system", subtype: "task_notification", task_id: "monitor-1", status: "stopped" });
  await nextTask();
  assert.deepEqual(rejected.background.at(-1)?.pendingTaskIds, ["monitor-1", "shell-2"]);
  rejected.driver.dispose();

  const silent = harness();
  await launchTwoTasks(silent);
  const waiting = silent.driver.stopBackgroundJob("monitor-1");
  await nextTask();
  silent.timers.find((timer) => timer.delay === CLAUDE_STOP_TASK_RESPONSE_MS)!.callback();
  assert.deepEqual(await waiting, { status: "refused", reason: "unconfirmed" });
  // An unanswered stop that Claude carries out later still ends the job, as that stop (#1849).
  frame(silent.spawned[0], { type: "system", subtype: "task_notification", task_id: "monitor-1", status: "stopped" });
  await nextTask();
  assert.deepEqual(silent.background.at(-1)?.pendingTaskIds, ["shell-2"]);
  assert.deepEqual(silent.background.at(-1)?.terminalJobs?.map((job) => [job.id, job.stopConfirmedLate]), [["monitor-1", true]]);
  // A job nobody asked to stop is never marked as a late stop.
  frame(silent.spawned[0], { type: "system", subtype: "task_notification", task_id: "shell-2", status: "killed" });
  await nextTask();
  assert.deepEqual(silent.background.at(-1)?.terminalJobs?.map((job) => [job.id, job.status, job.stopConfirmedLate]),
    [["shell-2", "killed", undefined]]);
  silent.driver.dispose();

  const exiting = harness();
  const exitingChild = await launchTwoTasks(exiting);
  const interrupted = exiting.driver.stopBackgroundJob("monitor-1");
  await nextTask();
  exitingChild.emit("close", 1);
  assert.deepEqual(await interrupted, { status: "refused", reason: "no_live_process" });
  exiting.driver.dispose();
});

test("a job that finishes on its own while being stopped is reported as finished, not stopped (#1780)", async () => {
  const h = harness();
  const child = await launchTwoTasks(h);
  const stopping = h.driver.stopBackgroundJob("shell-2");
  await nextTask();
  frame(child, { type: "system", subtype: "task_notification", task_id: "shell-2", tool_use_id: "toolu_shell", status: "completed" });
  controlResponse(child, stopRequest(h, "shell-2").request_id);
  const result = await stopping;
  assert.equal(result.status, "finished");
  const job = result.status === "finished" ? result.job : undefined;
  assert.equal(job?.status, "completed");
  assert.equal(job?.endedByRunner, undefined);
  assert.equal(job?.continuationRequired, true, "its result is still delivered");
  h.driver.dispose();
});

test("a launch result that trails a stop cannot register the stopped task again (#1780)", async () => {
  const h = harness();
  const child = await launchTwoTasks(h);
  const turn = h.driver.prompt("launch a monitor");
  await nextTask();
  // Claude reports the task started; the stop lands before its async-launch tool result.
  taskStarted(child, "monitor-late", "toolu_late");
  await nextTask();
  const stopping = h.driver.stopBackgroundJob("monitor-late");
  await nextTask();
  killedReport(child, "monitor-late", "toolu_late");
  controlResponse(child, stopRequest(h, "monitor-late").request_id);
  assert.equal((await stopping).status, "stopped");
  frame(child, { type: "user", message: { content: [{
    type: "tool_result", tool_use_id: "toolu_late",
    content: JSON.stringify({ status: "async_launched", taskId: "monitor-late", outputFile: "/tmp/monitor-late.output" }),
  }] } });
  frame(child, { type: "result", subtype: "success" });
  assert.equal(await turn, "end_turn");
  assert.deepEqual(h.background.at(-1)?.pendingTaskIds, ["monitor-1", "shell-2"],
    "the stopped task is not pending again, so it cannot hold a handoff it can no longer be stopped from");
  h.driver.dispose();
});

test("only a task the live process launched can be stopped (#1780)", async () => {
  const h = harness();
  assert.deepEqual(await h.driver.stopBackgroundJob("nothing"), { status: "not_running" });
  const child = await launchTwoTasks(h);
  assert.deepEqual(await h.driver.stopBackgroundJob("unknown"), { status: "not_running" });

  // A launch Claude has not yet confirmed as a task has no task id to stop.
  const turn = h.driver.prompt("launch another");
  await nextTask();
  frame(child, { type: "assistant", message: { content: [
    { type: "tool_use", id: "toolu_pending", name: "Bash", input: { command: "sleep 9", run_in_background: true } },
  ] } });
  await nextTask();
  assert.deepEqual(await h.driver.stopBackgroundJob("tool:toolu_pending"), { status: "refused", reason: "not_owned" });
  frame(child, { type: "result", subtype: "success" });
  await turn;
  assert.equal(h.frames.some((value) => value.type === "control_request"), false, "nothing was sent to Claude");
  h.driver.dispose();

  // A task remembered from before a restart belongs to no live process until it is re-observed.
  const seeded = harness({ initialBackgroundTaskIds: ["old-monitor"] });
  assert.deepEqual(await seeded.driver.stopBackgroundJob("old-monitor"), { status: "refused", reason: "no_live_process" });
  const seededTurn = seeded.driver.prompt("resume");
  await nextTask();
  assert.deepEqual(await seeded.driver.stopBackgroundJob("old-monitor"), { status: "refused", reason: "not_owned" });
  frame(seeded.spawned[0], { type: "result", subtype: "success" });
  await seededTurn;
  seeded.driver.dispose();

  // A one-shot process has already exited; its work belongs to orphan recovery.
  const oneShot = harness({ env: { [CLAUDE_PERSISTENT_FLAG]: "0" } });
  const oneShotTurn = oneShot.driver.prompt("delegate once");
  await nextTask();
  taskStarted(oneShot.spawned[0], "one-shot-task", "toolu_one");
  frame(oneShot.spawned[0], { type: "result", subtype: "success" });
  oneShot.spawned[0].emit("close", 0);
  await oneShotTurn;
  assert.deepEqual(await oneShot.driver.stopBackgroundJob("one-shot-task"), { status: "refused", reason: "no_live_process" });
  oneShot.driver.dispose();
});

test("a job Claude stops on its own ends as killed and no longer holds its sibling's barrier", async () => {
  const h = harness();
  const child = await launchTwoTasks(h);

  // The frame order Claude Code 2.1.283 produced when the model called its own TaskStop tool: the
  // same `killed` patch and `stopped` notification as a runner stop, with no Wollipog request.
  const turn = h.driver.prompt("stop the monitor");
  await nextTask();
  frame(child, { type: "assistant", message: { content: [
    { type: "tool_use", id: "toolu_stop", name: "TaskStop", input: { task_id: "monitor-1" } },
  ] } });
  killedReport(child, "monitor-1", "toolu_monitor");
  frame(child, { type: "user", message: { content: [{
    type: "tool_result", tool_use_id: "toolu_stop",
    content: JSON.stringify({ message: "Successfully stopped task: monitor-1", task_id: "monitor-1" }),
  }] } });
  frame(child, { type: "result", subtype: "success" });
  assert.equal(await turn, "end_turn");

  assert.equal(h.background.at(-1)?.state, "running");
  assert.deepEqual(h.background.at(-1)?.pendingTaskIds, ["shell-2"], "the stopped job is no longer running");
  const ended = h.background.flatMap((update) => update.terminalJobs ?? []);
  // The model stopped it inside its own turn, so no continuation is needed to tell it, although an
  // earlier turn launched the job (#1855).
  assert.deepEqual(ended.map((job) => [job.id, job.status, job.endedByRunner, job.continuationRequired, job.stoppedByModel]),
    [["monitor-1", "killed", undefined, false, true]]);
  assert.equal(h.frames.some((value) => value.type === "control_request"), false, "Wollipog asked for nothing");

  // Claude may repeat its report; the ended job is not revived, and its sibling still completes.
  frame(child, { type: "system", subtype: "task_notification", task_id: "monitor-1", status: "stopped" });
  frame(child, { type: "system", subtype: "task_notification", task_id: "shell-2", tool_use_id: "toolu_shell", status: "completed" });
  await nextTask();
  assert.equal(h.background.at(-1)?.state, null);
  assert.deepEqual(h.background.at(-1)?.pendingTaskIds, []);
  const all = h.background.flatMap((update) => update.terminalJobs ?? []);
  assert.equal(all.length, 2, "each job ends once");
  assert.deepEqual(all.map((job) => [job.id, job.continuationRequired, job.stoppedByModel]),
    [["monitor-1", false, true], ["shell-2", true, undefined]], "the sibling's result is still delivered");
  h.driver.dispose();
});

test("a job the model stops in the turn that launched it is marked as the model's stop (#1855)", async () => {
  const h = harness();
  const turn = h.driver.prompt("start a monitor, then stop it");
  await nextTask();
  const child = h.spawned[0];
  taskStarted(child, "monitor-1", "toolu_monitor");
  frame(child, { type: "assistant", message: { content: [
    { type: "tool_use", id: "toolu_stop", name: "TaskStop", input: { task_id: "monitor-1" } },
  ] } });
  killedReport(child, "monitor-1", "toolu_monitor");
  frame(child, { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "toolu_stop", content: "ok" }] } });
  frame(child, { type: "result", subtype: "success" });
  assert.equal(await turn, "end_turn");
  assert.deepEqual(h.background.flatMap((update) => update.terminalJobs ?? [])
    .map((job) => [job.id, job.status, job.continuationRequired, job.stoppedByModel]),
  [["monitor-1", "killed", false, true]]);
  assert.deepEqual(h.background.at(-1)?.pendingTaskIds, []);
  h.driver.dispose();
});

test("a job Claude kills because its stdin closed is left for orphan recovery, not ended", async () => {
  // Claude Code 2.1.283 kills every running task when its stdin closes and reports each one with
  // the same `killed` patch and `stopped` notification. A one-shot turn always closes stdin.
  const h = harness({ env: { [CLAUDE_PERSISTENT_FLAG]: "0" } });
  const turn = h.driver.prompt("launch and finish");
  await nextTask();
  const child = h.spawned[0];
  taskStarted(child, "shell-1", "toolu_shell");
  frame(child, { type: "result", subtype: "success" });
  killedReport(child, "shell-1", "toolu_shell");
  await nextTask();
  child.emit("close", 0);
  await turn;

  assert.equal(h.background.some((update) => update.terminalJobs?.length), false, "no job was reported ended");
  assert.equal(h.background.at(-1)?.state, "orphaned");
  assert.deepEqual(h.background.at(-1)?.pendingTaskIds, ["shell-1"]);
  h.driver.dispose();
});

for (const explicitLaunch of [false, true]) {
  test(`an unrequested kill ends ${explicitLaunch ? "a shell" : "an unknown"} job once while the provider remains open (#3204)`, async () => {
    const h = harness();
    try {
      const turn = h.driver.prompt("wait for CI");
      await nextTask();
      const child = h.spawned[0];
      if (explicitLaunch) frame(child, { type: "assistant", message: { content: [{
        type: "tool_use", id: "toolu_wait", name: "Bash", input: { command: "sleep 100", run_in_background: true },
      }] } });
      taskStarted(child, "wait", "toolu_wait");
      frame(child, { type: "result", subtype: "success" });
      assert.equal(await turn, "end_turn");
      assert.equal(child.stdin.writableEnded, false);
      killedReport(child, "wait", "toolu_wait");
      killedReport(child, "wait", "toolu_wait");
      taskStarted(child, "wait", "toolu_wait");
      (h.driver as any).applyBackgroundInspection({
        incompleteArtifacts: [{ id: "wait", outputFile: "/tmp/wait.output" }], terminalTaskIds: new Set(),
      });
      assert.deepEqual(h.background.at(-1)?.pendingTaskIds, []);
      assert.equal(h.background.at(-1)?.state, null, "idle session must no longer claim external work is running");
      const terminal = h.background.flatMap(update => update.terminalJobs ?? []);
      assert.deepEqual(terminal.map(job => [job.id, job.status, job.launchType, job.continuationRequired, job.endedByRunner]),
        [["wait", "killed", explicitLaunch ? "shell" : "unknown", true, undefined]]);
      assert.deepEqual(await h.driver.stopBackgroundJob("wait"), { status: "not_running" });
      assert.equal(child.stdin.writableEnded, false, "ending one job retains the conversation");
    } finally { h.driver.dispose({ forceImmediate: true }); }
  });
}

test("an unconfirmed stop reconciles a forgotten job's terminal receipt after its confirmation window (#3204)", async () => {
  const h = harness();
  try {
    const child = await launchTwoTasks(h);
    (h.driver as any).deps.inspectBackgroundWork = async () => ({
      incompleteArtifacts: [], terminalTaskIds: new Set(["shell-2"]),
      terminalTaskStatuses: new Map([["shell-2", "killed"]]),
    });
    const stopping = h.driver.stopBackgroundJob("shell-2");
    await nextTask();
    controlResponse(child, stopRequest(h, "shell-2").request_id);
    await nextTask();
    h.timers.find(timer => timer.delay === CLAUDE_STOP_TASK_CONFIRM_MS && !timer.cleared)!.callback();
    const result = await stopping;
    assert.equal(result.status, "finished");
    assert.equal(result.status === "finished" && result.job.status, "killed");
    assert.deepEqual(h.background.at(-1)?.pendingTaskIds, ["monitor-1"]);
    frame(child, { type: "system", subtype: "task_notification", task_id: "shell-2", status: "stopped" });
    assert.deepEqual(h.background.at(-1)?.pendingTaskIds, ["monitor-1"]);
  } finally { h.driver.dispose({ forceImmediate: true }); }
});

for (const outcome of ["completed", "runner stop"] as const) {
  test(`a late Agent receipt correlates the task that ended by ${outcome}`, async () => {
    const h = harness();
    try {
      const turn = h.driver.prompt("launch an agent");
      await nextTask();
      const child = h.spawned[0];
      frame(child, { type: "assistant", message: { content: [
        { type: "tool_use", id: "toolu_agent", name: "Agent", input: { run_in_background: true } },
      ] } });
      frame(child, { type: "system", subtype: "task_started", task_id: "agent", task_type: "local_agent" });
      if (outcome === "runner stop") {
        const stop = h.driver.stopBackgroundJob("agent");
        await nextTask();
        frame(child, { type: "system", subtype: "task_updated", task_id: "agent", patch: { status: "killed" } });
        controlResponse(child, stopRequest(h, "agent").request_id);
        assert.equal((await stop).status, "stopped");
      } else {
        frame(child, { type: "system", subtype: "task_notification", task_id: "agent", status: "completed" });
      }
      assert.deepEqual(h.background.at(-1)?.pendingTaskIds, ["tool:toolu_agent"]);
      frame(child, { type: "user", message: { content: [{
        type: "tool_result", tool_use_id: "toolu_agent", content: "Async agent launched successfully.",
      }] }, tool_use_result: { status: "async_launched", agentId: "agent" } });
      assert.deepEqual(h.background.at(-1)?.pendingTaskIds, []);
      const terminal = h.background.at(-1)?.terminalJobs?.[0];
      assert.equal(terminal?.id, "agent");
      assert.equal(terminal?.toolUseId, "toolu_agent");
      assert.equal(terminal?.status, outcome === "runner stop" ? "killed" : "completed");
      frame(child, { type: "result", subtype: "success" });
      assert.equal(await turn, "end_turn");
    } finally { h.driver.dispose({ forceImmediate: true }); }
  });
}

test("an Agent tool-use frame and later-turn progress keep the provider id and launching turn", async () => {
  const h = harness();
  try {
    const turn = h.driver.prompt("launch an agent");
    await nextTask();
    const child = h.spawned[0];
    frame(child, { type: "system", subtype: "task_started", task_id: "agent", tool_use_id: "toolu_agent",
      task_type: "local_agent" });
    frame(child, { type: "assistant", message: { content: [
      { type: "tool_use", id: "toolu_agent", name: "Agent", input: { run_in_background: true } },
    ] } });
    frame(child, { type: "user", message: { content: [{
      type: "tool_result", tool_use_id: "toolu_agent", content: "Async agent launched successfully.",
    }] } });
    assert.deepEqual(h.background.at(-1)?.pendingTaskIds, ["agent"]);
    frame(child, { type: "result", subtype: "success" });
    assert.equal(await turn, "end_turn");

    const nextTurn = h.driver.prompt("an unrelated prompt");
    await nextTask();
    frame(child, { type: "system", subtype: "task_progress", task_id: "agent" });
    frame(child, { type: "system", subtype: "task_notification", task_id: "agent", status: "completed" });
    const terminal = h.background.at(-1)?.terminalJobs?.[0];
    assert.equal(terminal?.id, "agent");
    assert.equal(terminal?.launchType, "agent");
    assert.equal(terminal?.continuationRequired, true);
    frame(child, { type: "result", subtype: "success" });
    assert.equal(await nextTurn, "end_turn");
  } finally { h.driver.dispose({ forceImmediate: true }); }
});

test("an unrequested agent kill still belongs to orphan recovery (#3204)", async () => {
  const h = harness();
  try {
    const turn = h.driver.prompt("launch an agent");
    await nextTask();
    const child = h.spawned[0];
    frame(child, { type: "assistant", message: { content: [{ type: "tool_use", id: "toolu_agent", name: "Task", input: { run_in_background: true } }] } });
    taskStarted(child, "agent", "toolu_agent");
    frame(child, { type: "result", subtype: "success" });
    assert.equal(await turn, "end_turn");
    killedReport(child, "agent", "toolu_agent");
    assert.deepEqual(h.background.at(-1)?.pendingTaskIds, ["agent"]);
    assert.equal(h.background.flatMap(update => update.terminalJobs ?? []).length, 0);
  } finally { h.driver.dispose({ forceImmediate: true }); }
});

test("a receipt-settled agent can be resumed under the same provider id (#3204)", async () => {
  const h = harness();
  try {
    const turn = h.driver.prompt("launch an agent");
    await nextTask();
    const child = h.spawned[0];
    frame(child, { type: "assistant", message: { content: [{ type: "tool_use", id: "toolu_agent", name: "Task", input: { run_in_background: true } }] } });
    taskStarted(child, "agent", "toolu_agent");
    frame(child, { type: "result", subtype: "success" });
    assert.equal(await turn, "end_turn");
    (h.driver as any).applyBackgroundInspection({
      incompleteArtifacts: [], terminalTaskIds: new Set(["agent"]), terminalTaskStatuses: new Map([["agent", "completed"]]),
    });
    assert.deepEqual(h.background.at(-1)?.pendingTaskIds, []);
    frame(child, { type: "assistant", message: { content: [{ type: "tool_use", id: "toolu_resume", name: "Task", input: { resume: "agent", run_in_background: true } }] } });
    taskStarted(child, "agent", "toolu_resume");
    assert.deepEqual(h.background.at(-1)?.pendingTaskIds, ["agent"]);
  } finally { h.driver.dispose({ forceImmediate: true }); }
});

test("a persistent exit after a shell kill orphans only siblings without terminal evidence (#3204)", async () => {
  const h = harness();
  try {
    const child = await launchTwoTasks(h);
    killedReport(child, "shell-2", "toolu_shell");
    child.emit("close", 1);
    assert.deepEqual(h.background.flatMap(update => update.terminalJobs ?? [])
      .map(job => [job.id, job.status, job.continuationRequired]), [["shell-2", "killed", true]]);
    assert.equal(h.background.at(-1)?.state, "orphaned");
    assert.deepEqual(h.background.at(-1)?.pendingTaskIds, ["monitor-1"]);
  } finally { h.driver.dispose({ forceImmediate: true }); }
});

test("a live task report supersedes an in-flight forgotten-task receipt read (#3204)", async () => {
  const h = harness();
  try {
    const child = await launchTwoTasks(h);
    let resolveInspection!: (inspection: any) => void;
    (h.driver as any).deps.inspectBackgroundWork = () => new Promise(resolve => { resolveInspection = resolve; });
    const stopping = h.driver.stopBackgroundJob("shell-2");
    await nextTask();
    controlResponse(child, stopRequest(h, "shell-2").request_id);
    await nextTask();
    h.timers.find(timer => timer.delay === CLAUDE_STOP_TASK_CONFIRM_MS && !timer.cleared)!.callback();
    await nextTask();
    frame(child, { type: "system", subtype: "task_progress", task_id: "shell-2", tool_use_id: "toolu_shell" });
    resolveInspection({ incompleteArtifacts: [], terminalTaskIds: new Set(["shell-2"]), terminalTaskStatuses: new Map([["shell-2", "killed"]]) });
    assert.deepEqual(await stopping, { status: "refused", reason: "unconfirmed" });
    assert.deepEqual(h.background.at(-1)?.pendingTaskIds, ["monitor-1", "shell-2"]);
    assert.equal(h.background.flatMap(update => update.terminalJobs ?? []).length, 0);
  } finally { h.driver.dispose({ forceImmediate: true }); }
});

test("recovery settles unseen seeds durably while preserving re-observed work (#3204)", async () => {
  const h = harness({ initialBackgroundTaskIds: ["forgotten", "live"] });
  try {
    const turn = h.driver.prompt("reconcile background work");
    await nextTask();
    const child = h.spawned[0];
    taskStarted(child, "live", "toolu_live");
    frame(child, { type: "result", subtype: "success" });
    assert.equal(await turn, "end_turn");
    assert.deepEqual(h.background.at(-1)?.pendingTaskIds, ["live"]);
    assert.deepEqual(h.background.flatMap(update => update.terminalJobs ?? [])
      .map(job => [job.id, job.status, job.continuationRequired]), [["forgotten", "killed", false]]);
  } finally { h.driver.dispose({ forceImmediate: true }); }
});

test("unrequested provider kills are not attributed to an unrelated or already-returned model stop", async () => {
  const h = harness();
  const child = await launchTwoTasks(h);
  const turn = h.driver.prompt("stop the monitor");
  await nextTask();
  frame(child, { type: "assistant", message: { content: [
    { type: "tool_use", id: "toolu_stop", name: "TaskStop", input: { task_id: "monitor-1" } },
  ] } });
  // The provider ends this job independently, not through the model's unrelated stop call.
  killedReport(child, "shell-2", "toolu_shell");
  await nextTask();
  assert.deepEqual(h.background.at(-1)?.pendingTaskIds, ["monitor-1"]);
  // A kill after the model's call returned also has no model-stop provenance.
  frame(child, { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "toolu_stop", content: "No task found", is_error: true }] } });
  killedReport(child, "monitor-1", "toolu_monitor");
  frame(child, { type: "result", subtype: "success" });
  assert.equal(await turn, "end_turn");
  assert.deepEqual(h.background.at(-1)?.pendingTaskIds, []);
  assert.deepEqual(h.background.flatMap(update => update.terminalJobs ?? [])
    .map(job => [job.id, job.status, job.stoppedByModel, job.endedByRunner]),
  [["shell-2", "killed", undefined, undefined], ["monitor-1", "killed", undefined, undefined]]);
  h.driver.dispose();
});

test("a stop call left outstanding by a cancelled turn proves nothing in a later turn (#1855)", async () => {
  // Cancelling retires the process, so each spawn gets its own stdin.
  const spawned: any[] = [];
  const background: DriverBackgroundWorkUpdate[] = [];
  const driver = new ClaudeCodeDriver(baseOpts, {
    onEvent: () => {},
    onStderr: () => {},
    onExit: () => {},
    onBackgroundWork: (update) => background.push(update),
  }, {
    spawn: () => {
      const child = fakeProcess(new PassThrough());
      spawned.push(child);
      return child;
    },
    kill: () => {},
    setTimer: () => ({ unref() {} }) as any,
    clearTimer: () => {},
  } as any);
  const first = driver.prompt("watch CI");
  await nextTask();
  taskStarted(spawned[0], "monitor-1", "toolu_monitor");
  frame(spawned[0], { type: "result", subtype: "success" });
  assert.equal(await first, "end_turn");

  const cancelled = driver.prompt("stop the monitor");
  await nextTask();
  frame(spawned[0], { type: "assistant", message: { content: [
    { type: "tool_use", id: "toolu_stop", name: "TaskStop", input: { task_id: "monitor-1" } },
  ] } });
  await nextTask();
  // The turn ends without the call's tool result or the turn's own result.
  driver.cancel();
  assert.equal(await cancelled, "cancelled");
  spawned[0].emit("close", 0);

  const later = driver.prompt("carry on");
  await nextTask();
  await nextTask();
  const child = spawned.at(-1);
  assert.notEqual(child, spawned[0]);
  killedReport(child, "monitor-1", "toolu_monitor");
  await nextTask();
  // The leftover call still ends the job as #1847 does, but it is not the model's stop in this turn,
  // so the job keeps its continuation.
  assert.deepEqual(background.flatMap((update) => update.terminalJobs ?? [])
    .map((job) => [job.id, job.status, job.continuationRequired, job.stoppedByModel]),
  [["monitor-1", "killed", true, undefined]]);
  frame(child, { type: "result", subtype: "success" });
  assert.equal(await later, "end_turn");
  driver.dispose();
});

test("a subagent's result does not close the model's stop call", async () => {
  const h = harness();
  const child = await launchTwoTasks(h);
  h.driver.prompt("stop the monitor");
  await nextTask();
  frame(child, { type: "assistant", message: { content: [
    { type: "tool_use", id: "toolu_stop", name: "TaskStop", input: { task_id: "monitor-1" } },
  ] } });
  frame(child, { type: "result", subtype: "success", parent_tool_use_id: "toolu_agent" });
  killedReport(child, "monitor-1", "toolu_monitor");
  await nextTask();
  assert.deepEqual(h.background.at(-1)?.pendingTaskIds, ["shell-2"]);
  h.driver.dispose();
});

test("a model stop outstanding for the task outranks an earlier unconfirmed runner stop (#1849)", async () => {
  const h = harness();
  const child = await launchTwoTasks(h);
  const waiting = h.driver.stopBackgroundJob("monitor-1");
  await nextTask();
  h.timers.find((timer) => timer.delay === CLAUDE_STOP_TASK_RESPONSE_MS)!.callback();
  assert.deepEqual(await waiting, { status: "refused", reason: "unconfirmed" });

  // The model then stops the same task with its own tool, and Claude reports it inside that call.
  // Either stop could be the cause; the model's call is the evident one, so the job is not marked
  // as the runner's late stop and nobody is named for it.
  const turn = h.driver.prompt("stop the monitor");
  await nextTask();
  frame(child, { type: "assistant", message: { content: [
    { type: "tool_use", id: "toolu_stop", name: "TaskStop", input: { task_id: "monitor-1" } },
  ] } });
  killedReport(child, "monitor-1", "toolu_monitor");
  frame(child, { type: "user", message: { content: [{ type: "tool_result", tool_use_id: "toolu_stop", content: "ok" }] } });
  frame(child, { type: "result", subtype: "success" });
  assert.equal(await turn, "end_turn");
  const ended = h.background.flatMap((update) => update.terminalJobs ?? []);
  assert.deepEqual(ended.map((job) => [job.id, job.status, job.stopConfirmedLate, job.stoppedByModel, job.continuationRequired]),
    [["monitor-1", "killed", undefined, true, false]]);
  h.driver.dispose();
});
