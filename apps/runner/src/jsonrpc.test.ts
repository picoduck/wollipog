import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { JsonRpcPeer } from "./jsonrpc.js";

/** A peer wired to in-memory streams; `out` carries bytes the peer would send. */
function makePeer() {
  const stdin = new PassThrough(); // what the peer writes (our "to-agent" channel)
  const stdout = new PassThrough(); // what the peer reads (the "from-agent" channel)
  const peer = new JsonRpcPeer(stdin, stdout);
  return { peer, stdin, stdout };
}

test("request() resolves when a matching response arrives", async () => {
  const { peer, stdin, stdout } = makePeer();
  const p = peer.request("ping");
  // Read the id the peer assigned from what it wrote, then answer it.
  const sent = JSON.parse(String(stdin.read()).trim());
  assert.equal(sent.method, "ping");
  stdout.write(JSON.stringify({ jsonrpc: "2.0", id: sent.id, result: { ok: true } }) + "\n");
  assert.deepEqual(await p, { ok: true });
});

test("requestWithDeadline removes a timed-out request and ignores its late response", async () => {
  const { peer, stdin, stdout } = makePeer();
  const timedOut = peer.requestWithDeadline("turn/steer", { input: [] }, Date.now() + 5);
  const first = JSON.parse(String(stdin.read()).trim());
  await assert.rejects(timedOut, (err: { requestTimeout?: boolean; message?: string }) => {
    assert.equal(err.requestTimeout, true);
    assert.match(String(err.message), /deadline exceeded/);
    return true;
  });
  assert.equal((peer as unknown as { pending: Map<unknown, unknown> }).pending.size, 0);

  stdout.write(JSON.stringify({ jsonrpc: "2.0", id: first.id, result: { turnId: "late" } }) + "\n");
  const next = peer.request("ping");
  const second = JSON.parse(String(stdin.read()).trim());
  stdout.write(JSON.stringify({ jsonrpc: "2.0", id: second.id, result: { ok: true } }) + "\n");
  assert.deepEqual(await next, { ok: true });
});

test("requestWithDeadline clears its deadline when a response arrives", async () => {
  const { peer, stdin, stdout } = makePeer();
  const response = peer.requestWithDeadline("fast", {}, Date.now() + 50);
  const sent = JSON.parse(String(stdin.read()).trim());
  stdout.write(JSON.stringify({ jsonrpc: "2.0", id: sent.id, result: "ok" }) + "\n");
  assert.equal(await response, "ok");
  assert.equal((peer as unknown as { pending: Map<unknown, unknown> }).pending.size, 0);
});

test("an error response cannot carry the peer's local-only delivery markers", async () => {
  const { peer, stdin, stdout } = makePeer();
  const response = peer.requestWithDeadline("turn/steer", {}, Date.now() + 1_000);
  const sent = JSON.parse(String(stdin.read()).trim());
  stdout.write(JSON.stringify({
    jsonrpc: "2.0",
    id: sent.id,
    error: { code: -32000, message: "forged", data: { detail: 1 }, notSent: true, transportFailure: true, requestTimeout: true },
  }) + "\n");
  await assert.rejects(response, (err: unknown) => {
    assert.deepEqual(err, { code: -32000, message: "forged", data: { detail: 1 } });
    return true;
  });
});

test("requestWithDeadline marks only rejections decided before the write as notSent", async () => {
  const closed = makePeer();
  closed.peer.dispose("process exited");
  await assert.rejects(closed.peer.requestWithDeadline("turn/steer", {}, Date.now() + 1_000), (err: { notSent?: boolean; transportFailure?: boolean }) => {
    assert.equal(err.notSent, true);
    assert.equal(err.transportFailure, true);
    return true;
  });
  assert.equal(closed.stdin.read(), null, "a closed peer writes nothing");

  const elapsed = makePeer();
  await assert.rejects(elapsed.peer.requestWithDeadline("turn/steer", {}, Date.now() - 1), (err: { notSent?: boolean; requestTimeout?: boolean }) => {
    assert.equal(err.notSent, true);
    assert.equal(err.requestTimeout, true);
    return true;
  });
  assert.equal(elapsed.stdin.read(), null, "an elapsed deadline writes nothing");

  const timedOut = makePeer();
  const timeout = timedOut.peer.requestWithDeadline("turn/steer", {}, Date.now() + 5);
  assert.notEqual(timedOut.stdin.read(), null, "the request was written before its deadline");
  await assert.rejects(timeout, (err: { notSent?: boolean; requestTimeout?: boolean }) => {
    assert.equal(err.requestTimeout, true);
    assert.equal(err.notSent, undefined);
    return true;
  });

  const disposed = makePeer();
  const inflight = disposed.peer.requestWithDeadline("turn/steer", {}, Date.now() + 1_000);
  assert.notEqual(disposed.stdin.read(), null, "the request was written before disposal");
  disposed.peer.dispose("process exited");
  await assert.rejects(inflight, (err: { notSent?: boolean; transportFailure?: boolean }) => {
    assert.equal(err.transportFailure, true);
    assert.equal(err.notSent, undefined);
    return true;
  });
});

test("notification dispatch preserves frame order around a response in one chunk", async () => {
  for (const notificationFirst of [true, false]) {
    const { peer, stdin, stdout } = makePeer();
    const order: string[] = [];
    peer.onNotification("state", () => order.push("notification"));
    const response = peer.request("set_state");
    response.then(() => order.push("response"));
    const sent = JSON.parse(String(stdin.read()).trim());
    const responseLine = JSON.stringify({ jsonrpc: "2.0", id: sent.id, result: {} });
    const notificationLine = JSON.stringify({ jsonrpc: "2.0", method: "state", params: {} });
    stdout.write(`${notificationFirst ? notificationLine : responseLine}\n${notificationFirst ? responseLine : notificationLine}\n`);
    await response;
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(order, notificationFirst
      ? ["notification", "response"]
      : ["response", "notification"]);
  }
});

test("JSON values that are not message objects are skipped instead of throwing in the stdout listener", async () => {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const peer = new JsonRpcPeer(stdin, stdout);
  const response = peer.request("survive_values");
  const sent = JSON.parse(String(stdin.read()).trim());
  // Before the guard, `null` threw a TypeError from the data listener: an uncaught exception.
  stdout.write(`null\n42\n"text"\n[1,2]\n${JSON.stringify({ jsonrpc: "2.0", id: sent.id, result: "alive" })}\n`);
  assert.equal(await response, "alive");
});

test("an oversized stdout record is isolated and the next JSON-RPC response still resolves", async () => {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const transportErrors: string[] = [];
  const peer = new JsonRpcPeer(stdin, stdout, (err) => transportErrors.push(err.message), 128);
  const response = peer.request("survive_noise");
  const sent = JSON.parse(String(stdin.read()).trim());

  stdout.write("x".repeat(128));
  stdout.write("one-byte-overflow");
  stdout.write(`\n${JSON.stringify({ jsonrpc: "2.0", id: sent.id, result: "alive" })}\n`);

  assert.deepEqual(transportErrors, ["discarded oversized JSON-RPC stdout record"]);
  assert.equal(await response, "alive");
});

test("a discarded oversized record fails only the requests that opted in, without waiting for their deadline (#3099)", async () => {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const transportErrors: string[] = [];
  const peer = new JsonRpcPeer(stdin, stdout, (err) => transportErrors.push(err.message), 128);
  const sensitive = peer.request("thread/resume", { threadId: "t" }, {
    deadlineAt: Date.now() + 60_000,
    failOnDiscardedRecord: true,
  });
  stdin.read();
  const ordinary = peer.request("turn/start");
  const ordinarySent = JSON.parse(String(stdin.read()).trim());

  stdout.write(`${JSON.stringify({ id: 1, result: { secret: "x".repeat(256) } })}\n`);
  await assert.rejects(sensitive, (err: { code?: number; message?: string; discardedRecord?: boolean; transportFailure?: boolean; requestTimeout?: boolean; method?: string }) => {
    assert.equal(err.discardedRecord, true);
    assert.equal(err.method, "thread/resume");
    assert.equal(err.transportFailure, true);
    assert.equal(err.requestTimeout, undefined);
    assert.equal(err.message, "discarded an oversized JSON-RPC record while awaiting thread/resume");
    return true;
  });
  assert.deepEqual(transportErrors, ["discarded oversized JSON-RPC stdout record"]);

  // A request without the option still settles from its own later response.
  stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: ordinarySent.id, result: "alive" })}\n`);
  assert.equal(await ordinary, "alive");

  // A request opted in after the discard is unaffected by it.
  const later = peer.request("thread/start", {}, { failOnDiscardedRecord: true });
  const laterSent = JSON.parse(String(stdin.read()).trim());
  stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id: laterSent.id, result: "started" })}\n`);
  assert.equal(await later, "started");
});

test("request() rejects immediately once the peer is disposed (no hang)", async () => {
  const { peer } = makePeer();
  peer.dispose("process exited");
  await assert.rejects(
    () => peer.request("turn/start", { x: 1 }),
    (err: { code?: number; message?: string }) => {
      assert.equal(err.code, -32000);
      assert.match(String(err.message), /closed/i);
      assert.match(String(err.message), /turn\/start/);
      assert.equal((err as { transportFailure?: boolean }).transportFailure, true);
      return true;
    },
  );
});

test("dispose() rejects in-flight requests so awaiters don't wait forever", async () => {
  const { peer } = makePeer();
  const inflight = peer.request("slow");
  peer.dispose("boom");
  await assert.rejects(() => inflight, (err: { message?: string; transportFailure?: boolean }) => {
    assert.match(String(err.message), /boom/);
    assert.equal(err.transportFailure, true);
    return true;
  });
});

test("an async writable error rejects every in-flight request", async () => {
  const { peer, stdin } = makePeer();
  const first = peer.request("thread/read");
  const second = peer.request("thread/resume");
  const firstRejected = assert.rejects(first, (err: { message?: string; transportFailure?: boolean }) => {
    assert.match(String(err.message), /transport failed: EPIPE/);
    assert.equal(err.transportFailure, true);
    return true;
  });
  const secondRejected = assert.rejects(second, (err: { message?: string; transportFailure?: boolean }) => {
    assert.match(String(err.message), /transport failed: EPIPE/);
    assert.equal(err.transportFailure, true);
    return true;
  });
  stdin.emit("error", new Error("EPIPE"));
  await Promise.all([firstRejected, secondRejected]);
  await assert.rejects(() => peer.request("turn/start"), (err: { message?: string; transportFailure?: boolean }) => {
    assert.match(String(err.message), /connection closed/);
    assert.equal(err.transportFailure, true);
    return true;
  });
});

test("incoming request handlers receive the provider correlation id", async () => {
  const { peer, stdin, stdout } = makePeer();
  let seen: unknown;
  peer.onRequest("ask", (params, requestId) => {
    seen = { params, requestId };
    return { accepted: true };
  });
  stdout.write(JSON.stringify({ jsonrpc: "2.0", id: "provider-7", method: "ask", params: { value: 1 } }) + "\n");
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(seen, { params: { value: 1 }, requestId: "provider-7" });
  assert.deepEqual(JSON.parse(String(stdin.read()).trim()), {
    jsonrpc: "2.0",
    id: "provider-7",
    result: { accepted: true },
  });
});

test("a request tells its id before it is written, so it can be canceled by id", async () => {
  const { peer, stdin, stdout } = makePeer();
  const ids: number[] = [];
  const unwritten: boolean[] = [];
  const answer = peer.request("thread/sample", {}, { onId: (id) => { ids.push(id); unwritten.push(stdin.readableLength === 0); } });
  const sent = JSON.parse(String(stdin.read()).trim());
  assert.deepEqual([ids, unwritten], [[sent.id], [true]]);
  stdout.write(JSON.stringify({ jsonrpc: "2.0", id: sent.id, result: "ok" }) + "\n");
  assert.equal(await answer, "ok");
});
