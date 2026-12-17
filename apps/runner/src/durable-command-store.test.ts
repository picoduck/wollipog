import assert from "node:assert/strict";

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { spawnSync } from "@wollipog/test-support/bounded-child-process";
import type { DurableSessionCommand, DurableSessionCommandMessage, StartSessionMessage } from "@wollipog/protocol";
import { DurableCommandStore, durableCommandPayloadDigest } from "./durable-command-store.js";

function startCommand(sessionId = "s_test"): StartSessionMessage {
  return {
    type: "start_session",
    spec: {
      sessionId,
      workspaceId: "ws",
      workspacePath: "/secret/workspace",
      agentId: "agent",
      title: "secret title",
      command: "secret-command",
      args: ["--secret-arg"],
      env: { SECRET_TOKEN: "must-not-leak" },
      useWorktree: false,
    },
    initialPrompt: "secret prompt",
  };
}

function message(
  command: DurableSessionCommand = startCommand(),
  overrides: Partial<DurableSessionCommandMessage> = {},
): DurableSessionCommandMessage {
  return {
    type: "durable_session_command",
    requestId: "req_1",
    commandId: "cmd_test",
    executionId: "axe_test",
    payloadDigest: durableCommandPayloadDigest(command),
    expiresAt: 10_000,
    command,
    ...overrides,
  };
}

test("a constructor losing receipt-key publication uses the complete peer key", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-command-key-publication-"));
  try {
    // Isolate the builtin hook from other tests; the real link must produce EEXIST.
    const code = `
      import assert from "node:assert/strict";
      import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      import { join } from "node:path";
      import { DurableCommandStore } from ${JSON.stringify(new URL("./durable-command-store.ts", import.meta.url).href)};

      const root = ${JSON.stringify(root)};
      const file = join(root, "receipt-hmac.key");
      const originalLink = fs.linkSync;
      let peerKey;
      let collisions = 0;
      assert.equal(fs.existsSync(file), false);
      fs.linkSync = (source, destination) => {
        if (destination !== file) return originalLink(source, destination);
        assert.equal(fs.existsSync(file), false, "publication follows the missing-key check");
        const candidate = fs.readFileSync(source);
        assert.equal(candidate.length, 32, "candidate is complete before publication");
        // Guarantee distinct keys without depending on random-byte collisions.
        peerKey = Buffer.from(candidate.map(byte => byte ^ 0xff));
        fs.writeFileSync(file, peerKey, { flag: "wx", mode: 0o600 });
        try {
          return originalLink(source, destination);
        } catch (error) {
          assert.equal(error.code, "EEXIST");
          collisions++;
          throw error;
        }
      };
      syncBuiltinESMExports();
      let losing;
      try {
        losing = new DurableCommandStore(root, { ownerId: "loser", now: () => 1 });
      } finally {
        fs.linkSync = originalLink;
        syncBuiltinESMExports();
      }
      assert.equal(collisions, 1, "constructor lost the actual no-replace link");
      assert.deepEqual(fs.readFileSync(file), peerKey);
      assert.deepEqual(fs.readdirSync(root).filter(name => name.endsWith(".tmp")), [], "constructor removes its temporary key");
      const envelope = ${JSON.stringify(message())};
      assert.equal(losing.claim(envelope).kind, "new");
      const later = new DurableCommandStore(root, { ownerId: "later", now: () => 1 });
      assert.equal(later.claim(envelope).kind, "duplicate", "retry uses the published peer key");
      assert.deepEqual(fs.readFileSync(file), peerKey, "later store preserves the peer key");
      assert.deepEqual(fs.readdirSync(root).filter(name => name.endsWith(".tmp")), []);
    `;
    const child = spawnSync(process.execPath, ["--import", "tsx", "--input-type=module", "--eval", code], {
      encoding: "utf8",
    });
    assert.ifError(child.error);
    assert.equal(child.status, 0, child.stderr || child.stdout);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

for (const rejected of [false, true]) {
  test(`durable async steering ${rejected ? "confirmed refusal remains replayable" : "interrupted delivery is never replayed"}`, () => {
    const root = mkdtempSync(join(tmpdir(), "wollipog-command-async-steer-"));
    let now = 1;
    try {
      const command: DurableSessionCommand = {
        type: "answer_recovered_question", sessionId: "s_test",
        requestId: "question-1", recoveryId: "occurrence-1", answers: { target: "Production" },
      };
      const store = new DurableCommandStore(root, { ownerId: "owner-a", now: () => now, ownerStaleMs: 10 });
      const claimed = store.claim(message(command));
      assert.equal(claimed.kind, "new");
      if (claimed.kind !== "new") return;
      claimed.handle.queued();
      claimed.handle.beginSteering();
      assert.equal(store.read("cmd_test")?.state, "started");
      assert.equal(store.recentUpdates()[0]?.state, "queued", "reconnect cannot advance the CP delivery receipt");
      assert.equal(store.recentUpdate("cmd_test")?.state, "queued", "paced replay preserves the delivery fence");
      if (rejected) assert.equal(claimed.handle.steeringRejected().state, "queued");
      now = 20;
      const restarted = new DurableCommandStore(root, { ownerId: "owner-b", now: () => now, ownerStaleMs: 10 });
      const replay = restarted.claim(message(command));
      assert.equal(replay.kind, rejected ? "reclaimed" : "duplicate");
      assert.equal(replay.receipt.state, rejected ? "accepted" : "uncertain");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

test("accepted durable async steering cannot be reset to queued", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-command-async-steer-accepted-"));
  try {
    const store = new DurableCommandStore(root, { ownerId: "owner-a", now: () => 1 });
    const claimed = store.claim(message({
      type: "answer_recovered_question", sessionId: "s_test",
      requestId: "question-1", recoveryId: "occurrence-1", answers: { target: "Production" },
    }));
    if (claimed.kind !== "new") return assert.fail("command was not claimed");
    claimed.handle.queued();
    claimed.handle.beginSteering();
    claimed.handle.started(3);
    assert.throws(() => claimed.handle.steeringRejected(), /no durable steering attempt/u);
    assert.equal(claimed.handle.completed().state, "completed");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("recovered question answers use the same content-free durable dedupe journal", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-command-recovered-answer-"));
  try {
    const store = new DurableCommandStore(root, { ownerId: "owner-a", now: () => 1 });
    const command: DurableSessionCommand = {
      type: "answer_recovered_question",
      sessionId: "s_test",
      requestId: "question-1",
      recoveryId: "question:1:4",
      answers: { target: "Production" },
    };
    const claimed = store.claim(message(command));
    assert.equal(claimed.kind, "new");
    const persisted = files(root).map((file) => readFileSync(file, "utf8")).join("\n");
    assert.doesNotMatch(persisted, /question-1|Production|target/u);
    assert.match(persisted, /answer_recovered_question/u);
    const duplicate = store.claim(message(command));
    assert.equal(duplicate.kind, "duplicate");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function files(root: string): string[] {
  const result: string[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    for (const file of readdirSync(join(root, entry.name))) result.push(join(root, entry.name, file));
  }
  return result;
}

test("durable command claims persist before acknowledgement and retain no command content", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-command-store-"));
  try {
    const store = new DurableCommandStore(root, { ownerId: "owner-a", now: () => 1 });
    const claimed = store.claim(message());
    assert.equal(claimed.kind, "new");
    assert.equal(claimed.receipt.state, "accepted");
    const persisted = files(root).map((file) => readFileSync(file, "utf8")).join("\n");
    assert.doesNotMatch(persisted, /secret prompt|must-not-leak|secret-command|secret-arg|secret\/workspace|secret title/);
    assert.match(persisted, /cmd_test/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("same id and payload deduplicates while a conflicting payload fails closed", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-command-dedupe-"));
  try {
    const store = new DurableCommandStore(root, { ownerId: "owner-a", now: () => 1 });
    const first = store.claim(message());
    assert.equal(first.kind, "new");
    if (first.kind !== "new") return;
    assert.equal(first.handle.queued().state, "queued");
    const duplicate = store.claim(message());
    assert.equal(duplicate.kind, "duplicate");
    assert.equal(duplicate.receipt.state, "queued");
    assert.equal(duplicate.receipt.duplicate, true);

    const changed = startCommand();
    changed.initialPrompt = "different";
    const conflict = store.claim(message(changed));
    assert.equal(conflict.kind, "conflict");
    assert.equal(conflict.receipt.code, "COMMAND_ID_CONFLICT");
    assert.equal(store.read("cmd_test")?.state, "queued");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("stale replay-safe ownership is reclaimed but a started command becomes uncertain", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-command-reclaim-"));
  let now = 1;
  try {
    const first = new DurableCommandStore(root, { ownerId: "owner-a", now: () => now, ownerStaleMs: 10 });
    const accepted = first.claim(message());
    assert.equal(accepted.kind, "new");
    now = 20;
    const second = new DurableCommandStore(root, { ownerId: "owner-b", now: () => now, ownerStaleMs: 10 });
    const reclaimed = second.claim(message());
    assert.equal(reclaimed.kind, "reclaimed");
    if (reclaimed.kind !== "reclaimed") return;
    assert.equal(reclaimed.handle.started(7).state, "started");

    now = 40;
    const third = new DurableCommandStore(root, { ownerId: "owner-c", now: () => now, ownerStaleMs: 10 });
    const uncertain = third.claim(message());
    assert.equal(uncertain.kind, "duplicate");
    assert.equal(uncertain.receipt.state, "uncertain");
    assert.equal(uncertain.receipt.userEventSeq, 7);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("same-owner handle loss makes a started command uncertain instead of replayable", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-command-local-handle-loss-"));
  try {
    const store = new DurableCommandStore(root, { ownerId: "owner-a", now: () => 1 });
    const first = store.claim(message());
    assert.equal(first.kind, "new");
    if (first.kind !== "new") return;
    assert.equal(first.handle.started(7).state, "started");
    store.releaseHandle("cmd_test", first.handle);

    const retried = store.claim(message());
    assert.equal(retried.kind, "duplicate");
    if (retried.kind !== "duplicate") return;
    assert.equal(retried.receipt.state, "uncertain");
    assert.match(retried.receipt.error ?? "", /lost the local command handle/);
    assert.equal(store.read("cmd_test")?.state, "uncertain");
    assert.notEqual(store.read("cmd_test")?.state, "accepted");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a stale queued command resets to accepted when a new process reclaims it", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-command-queued-reclaim-"));
  let now = 1;
  try {
    const first = new DurableCommandStore(root, { ownerId: "owner-a", now: () => now, ownerStaleMs: 10 });
    const claimed = first.claim(message());
    assert.equal(claimed.kind, "new");
    if (claimed.kind !== "new") return;
    const blocked = claimed.handle.queued(
      "authentication required; message retained",
      "PROVIDER_AUTHENTICATION_REQUIRED",
    );
    assert.equal(blocked.state, "queued");
    assert.match(blocked.error ?? "", /message retained/u);
    assert.equal(blocked.code, "PROVIDER_AUTHENTICATION_REQUIRED");
    const released = claimed.handle.queued();
    assert.equal(released.state, "queued");
    assert.equal(released.error, undefined, "replay admission clears the authentication explanation");
    assert.equal(released.code, undefined);

    now = 20;
    const second = new DurableCommandStore(root, { ownerId: "owner-b", now: () => now, ownerStaleMs: 10 });
    const reclaimed = second.claim(message());
    assert.equal(reclaimed.kind, "reclaimed");
    if (reclaimed.kind !== "reclaimed") return;
    assert.equal(reclaimed.receipt.state, "accepted");
    assert.equal(reclaimed.receipt.duplicate, true);
    assert.equal(reclaimed.receipt.error, undefined, "reclaim clears the temporary blocked explanation");
    assert.equal(reclaimed.receipt.code, undefined);
    const started = reclaimed.handle.started(8);
    assert.equal(started.state, "started");
    assert.equal(started.error, undefined);
    assert.equal(started.code, undefined);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("terminal receipts are immutable and prune only after their dedupe horizon", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-command-prune-"));
  let now = 1;
  try {
    const store = new DurableCommandStore(root, { ownerId: "owner-a", now: () => now });
    const claimed = store.claim(message());
    assert.equal(claimed.kind, "new");
    if (claimed.kind !== "new") return;
    claimed.handle.started(3);
    assert.equal(claimed.handle.completed().state, "completed");
    assert.throws(() => claimed.handle.failed("late"), /invalid durable command transition/);
    assert.equal(store.prune(9_999), 0);
    assert.equal(store.prune(10_001), 1);
    assert.equal(store.read("cmd_test"), null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an abandoned nonterminal receipt is non-evictable until its explicit horizon", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-command-abandoned-"));
  try {
    const store = new DurableCommandStore(root, { ownerId: "owner-a", now: () => 1 });
    assert.equal(store.claim(message()).kind, "new");
    assert.equal(store.prune(9_999), 0);
    assert.ok(store.read("cmd_test"));
    assert.equal(store.prune(10_001), 1);
    assert.equal(store.read("cmd_test"), null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a full receipt store still acknowledges an existing command identity", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-command-full-dedupe-"));
  try {
    const store = new DurableCommandStore(root, { ownerId: "owner-a", now: () => 1, maxReceipts: 1 });
    assert.equal(store.claim(message()).kind, "new");
    assert.equal(store.claim(message()).kind, "duplicate");
    const other = startCommand("s_other");
    const full = store.claim(message(other, { commandId: "cmd_other" }));
    assert.notEqual(full.kind, "busy");
    if (full.kind !== "busy") assert.equal(full.receipt.code, "RECEIPT_STORE_FULL");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a live owner lease prevents time-only command theft", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-command-owner-lease-"));
  let now = 1;
  try {
    const first = new DurableCommandStore(root, { ownerId: "owner-a", now: () => now, ownerStaleMs: 10 });
    assert.equal(first.claim(message()).kind, "new");
    now = 20;
    assert.equal(first.claim(message()).kind, "duplicate", "an operation refreshes the process lease");
    const second = new DurableCommandStore(root, { ownerId: "owner-b", now: () => now, ownerStaleMs: 10 });
    assert.equal(second.claim(message()).kind, "duplicate");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a failed local journal transition relinquishes replay-safe work for retry", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-command-transition-retry-"));
  try {
    const store = new DurableCommandStore(root, { ownerId: "owner-a", now: () => 1 });
    const first = store.claim(message());
    assert.equal(first.kind, "new");
    if (first.kind !== "new") return;
    const digest = createHash("sha256").update("cmd_test", "utf8").digest("hex");
    const lock = join(root, digest.slice(0, 2), `${digest}.json.lock`);
    writeFileSync(lock, "busy");
    assert.equal(store.claim(message()).kind, "busy", "lock contention must not emit a terminal receipt");
    assert.throws(() => first.handle.queued(), /busy/);
    rmSync(lock);
    assert.equal(store.claim(message()).kind, "reclaimed");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

for (const liveOwner of [false, true]) {
  test(`a stale durable command lock ${liveOwner ? "preserves its live owner" : "is reclaimed after its owner expires"}`, () => {
    const root = mkdtempSync(join(tmpdir(), "wollipog-command-stale-lock-"));
    let now = 1;
    try {
      new DurableCommandStore(root, { ownerId: "lock-owner", now: () => now, ownerStaleMs: 10 });
      if (!liveOwner) now = 20;
      const store = new DurableCommandStore(root, { ownerId: "claimant", now: () => now, ownerStaleMs: 10 });
      const digest = createHash("sha256").update("cmd_test", "utf8").digest("hex");
      const shard = join(root, digest.slice(0, 2));
      const record = join(shard, `${digest}.json`);
      const lock = `${record}.lock`;
      mkdirSync(shard, { recursive: true });
      const token = JSON.stringify({ ownerId: "lock-owner", nonce: "original-lock" });
      writeFileSync(lock, token);
      const staleTime = new Date(Date.now() - 60_000);
      utimesSync(lock, staleTime, staleTime);
      const before = statSync(lock);

      const claimed = store.claim(message());
      if (liveOwner) {
        assert.equal(claimed.kind, "busy");
        assert.equal(readFileSync(lock, "utf8"), token, "the live owner's lock remains unchanged");
        assert.equal(statSync(lock).mtimeMs, before.mtimeMs);
        assert.equal(existsSync(record), false, "no command is admitted behind the live owner's lock");
      } else {
        assert.equal(claimed.kind, "new");
        assert.equal(existsSync(lock), false, "the reclaimed lock is released by claim");
        assert.equal(store.read("cmd_test")?.ownerId, "claimant");
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

test("malformed durable envelopes fail closed without throwing", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-command-malformed-envelope-"));
  try {
    const store = new DurableCommandStore(root, { ownerId: "owner-a", now: () => 1 });
    const malformed = { ...message(), command: null } as never;
    assert.doesNotThrow(() => store.claim(malformed));
    const rejected = store.claim(malformed);
    assert.notEqual(rejected.kind, "busy");
    if (rejected.kind !== "busy") assert.equal(rejected.receipt.code, "INVALID_COMMAND");

    const hiddenBody = startCommand();
    hiddenBody.initialImages = [{
      artifactId: "art1", mimeType: "image/png", sizeBytes: 1, sha256: "a".repeat(64), data: "hidden",
    } as never];
    const bodyRejected = store.claim(message(hiddenBody, { commandId: "cmd_hidden" }));
    assert.notEqual(bodyRejected.kind, "busy");
    if (bodyRejected.kind !== "busy") assert.equal(bodyRejected.receipt.code, "INVALID_COMMAND");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("review continuation marker is validated and included in the durable identity (#3938)", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-command-review-continuation-"));
  try {
    const store = new DurableCommandStore(root, { ownerId: "owner-a", now: () => 1 });
    const command: DurableSessionCommand = {
      type: "prompt_session", sessionId: "s1", text: "Review completed", reviewContinuation: true,
    };
    assert.equal(store.claim(message(command, { commandId: "review_valid" })).kind, "new");
    for (const value of [false, "true", {}, 1]) {
      const invalid = { ...command, reviewContinuation: value } as DurableSessionCommand;
      const result = store.claim(message(invalid, { commandId: `review_invalid_${typeof value}` }));
      assert.notEqual(result.kind, "busy");
      if (result.kind !== "busy") assert.equal(result.receipt.code, "INVALID_COMMAND");
    }
    assert.notEqual(durableCommandPayloadDigest(command), durableCommandPayloadDigest({ ...command, reviewContinuation: undefined }));
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("campaign continuation metadata is bounded and bound to its exact session and event range", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-command-campaign-continuation-"));
  try {
    const store = new DurableCommandStore(root, { ownerId: "owner-a", now: () => 1 });
    const valid: DurableSessionCommand = {
      type: "prompt_session",
      sessionId: "campaign",
      text: "bounded summary",
      campaignContinuation: {
        campaignSessionId: "campaign",
        continuationId: "campaign_cont_one",
        eventFromSeq: 1,
        eventThroughSeq: 4,
      },
    };
    assert.equal(store.claim(message(valid, { commandId: "campaign_valid" })).kind, "new");
    for (const [commandId, campaignContinuation] of [
      ["campaign_wrong_session", { ...valid.campaignContinuation!, campaignSessionId: "other" }],
      ["campaign_reverse_range", { ...valid.campaignContinuation!, eventFromSeq: 5, eventThroughSeq: 4 }],
      ["campaign_extra_field", { ...valid.campaignContinuation!, secret: "not allowed" }],
    ] as const) {
      const command = { ...valid, campaignContinuation } as DurableSessionCommand;
      const rejected = store.claim(message(command, { commandId }));
      assert.notEqual(rejected.kind, "busy");
      if (rejected.kind !== "busy") assert.equal(rejected.receipt.code, "INVALID_COMMAND");
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("durable command identities reject invalid command and execution ids", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-command-invalid-identity-"));
  try {
    const store = new DurableCommandStore(root, { ownerId: "owner-a", now: () => 1 });
    const invalidIds = ["bad/id", "", "x".repeat(129)];
    for (const field of ["commandId", "executionId"] as const) {
      for (const value of invalidIds) {
        const rejected = store.claim(message(startCommand(), { [field]: value }));
        assert.equal(rejected.kind, "conflict");
        if (rejected.kind !== "conflict") continue;
        assert.equal(rejected.receipt.code, "INVALID_COMMAND");
        assert.match(rejected.receipt.error ?? "", /identity is invalid/);
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("durable command expiry rejects elapsed and non-finite horizons", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-command-expired-"));
  try {
    const store = new DurableCommandStore(root, { ownerId: "owner-a", now: () => 100 });
    for (const expiresAt of [100, 99, Number.NaN, Number.POSITIVE_INFINITY]) {
      const rejected = store.claim(message(startCommand(), { expiresAt }));
      assert.equal(rejected.kind, "conflict");
      if (rejected.kind !== "conflict") continue;
      assert.equal(rejected.receipt.code, "COMMAND_EXPIRED");
      assert.match(rejected.receipt.error ?? "", /has expired/);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("durable command payload digests reject invalid shapes before comparison", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-command-invalid-digest-"));
  try {
    const store = new DurableCommandStore(root, { ownerId: "owner-a", now: () => 1 });
    for (const payloadDigest of ["a".repeat(63), "A".repeat(64)]) {
      const rejected = store.claim(message(startCommand(), { payloadDigest }));
      assert.equal(rejected.kind, "conflict");
      if (rejected.kind !== "conflict") continue;
      assert.equal(rejected.receipt.code, "INVALID_COMMAND");
      assert.match(rejected.receipt.error ?? "", /digest is invalid/);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("durable command payload digest mismatch is refused without recording the altered command", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-command-mismatched-digest-"));
  try {
    const store = new DurableCommandStore(root, { ownerId: "owner-a", now: () => 1 });
    const original: DurableSessionCommand = { type: "prompt_session", sessionId: "s_test", text: "original prompt" };
    const altered: DurableSessionCommand = { ...original, text: "altered prompt" };
    const before = files(root);
    const rejected = store.claim(message(altered, { payloadDigest: durableCommandPayloadDigest(original) }));
    assert.equal(rejected.kind, "conflict");
    if (rejected.kind !== "conflict") return assert.fail("mismatched digest was not refused");
    assert.equal(rejected.receipt.code, "INVALID_COMMAND");
    assert.match(rejected.receipt.error ?? "", /digest does not match/);
    assert.deepEqual(files(root), before, "refusal writes no record file");
    assert.equal(store.read("cmd_test"), null);
    assert.equal(store.claim(message(original)).kind, "new", "the genuine command identity remains available");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("durable command kinds outside the supported set are rejected", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-command-unsupported-kind-"));
  try {
    const store = new DurableCommandStore(root, { ownerId: "owner-a", now: () => 1 });
    let typeReads = 0;
    const command = {
      ...startCommand(),
      get type() {
        typeReads += 1;
        return typeReads <= 2 ? "start_session" : "unsupported";
      },
    };
    const rejected = store.claim({ ...message(), command: command as StartSessionMessage });
    assert.equal(rejected.kind, "conflict");
    if (rejected.kind !== "conflict") {
      assert.fail("unsupported command kind was not rejected");
    }
    assert.equal(rejected.receipt.code, "INVALID_COMMAND");
    assert.match(rejected.receipt.error ?? "", /envelope is malformed|kind is unsupported/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a truncated final receipt is never overwritten or retried as new", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-command-truncated-record-"));
  try {
    const store = new DurableCommandStore(root, { ownerId: "owner-a", now: () => 1 });
    const digest = createHash("sha256").update("cmd_test", "utf8").digest("hex");
    const file = join(root, digest.slice(0, 2), `${digest}.json`);
    mkdirSync(join(root, digest.slice(0, 2)), { recursive: true });
    writeFileSync(file, '{"version":1');
    const result = store.claim(message());
    assert.equal(result.kind, "conflict");
    assert.equal(result.receipt.code, "INVALID_COMMAND");
    assert.equal(readFileSync(file, "utf8"), '{"version":1');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

for (const published of [false, true]) for (const changed of ["owner", "revision", "delivery", "identity", "payload", "rollback"] as const) {
  test(`a failed ${published ? "published" : "unpublished"} answer fence does not recover with ${changed} uncertainty`, (t) => {
    const root = mkdtempSync(join(tmpdir(), "wollipog-answer-fence-guard-"));
    let now = 1;
    try {
      const command: DurableSessionCommand = {
        type: "answer_recovered_question", sessionId: "s_test", requestId: "question",
        recoveryId: "occurrence", answers: { "0": "synthetic answer" },
      };
      const store = new DurableCommandStore(root, { ownerId: "owner-a", now: () => now, ownerStaleMs: 10 });
      const claim = store.claim(message(command));
      if (claim.kind !== "new") return assert.fail("answer was not claimed");
      claim.handle.queued();
      const originalWrite = (store as any).writeAtomic.bind(store);
      let diskBeforeRecovery = "";
      let recordFile = "";
      t.mock.method(store as any, "writeAtomic", (file: string, record: any) => {
        if (record.state === "started" && record.steeringPending) {
          const adjusted = { ...(published ? record : store.read("cmd_test")) };
          if (changed === "owner") adjusted.ownerId = "owner-b";
          if (changed === "revision") adjusted.revision += 1;
          if (changed === "delivery") adjusted.userEventSeq = 7;
          if (changed === "identity") adjusted.commandId = "other_command";
          if (changed === "payload") adjusted.payloadHmac = "0".repeat(64);
          originalWrite(file, adjusted);
          recordFile = file;
          diskBeforeRecovery = readFileSync(file, "utf8");
          throw new Error("synthetic fence publication failure");
        }
        if (changed === "rollback") throw new Error("synthetic recovery write failure");
        return originalWrite(file, record);
      });
      assert.throws(() => claim.handle.beginSteering(), /synthetic fence publication failure/u);
      assert.equal(readFileSync(recordFile, "utf8"), diskBeforeRecovery,
        "recovery must not overwrite uncertain state or another command/owner");
      if (changed === "rollback" && published) {
        now = 20;
        const restarted = new DurableCommandStore(root, { ownerId: "owner-c", now: () => now, ownerStaleMs: 10 });
        const replay = restarted.claim(message(command));
        assert.equal(replay.kind, "duplicate");
        if (replay.kind === "duplicate") assert.equal(replay.receipt.state, "uncertain");
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

for (const published of [false, true]) {
  test(`a recovered ${published ? "published" : "unpublished"} answer fence remains replay-safe across restart`, (t) => {
    const root = mkdtempSync(join(tmpdir(), "wollipog-answer-fence-restart-"));
    let now = 1;
    try {
      const command: DurableSessionCommand = {
        type: "answer_recovered_question", sessionId: "s_test", requestId: "question",
        recoveryId: "occurrence", answers: { "0": "synthetic answer" },
      };
      const store = new DurableCommandStore(root, { ownerId: "owner-a", now: () => now, ownerStaleMs: 10 });
      const claim = store.claim(message(command));
      if (claim.kind !== "new") return assert.fail("answer was not claimed");
      claim.handle.queued();
      const originalWrite = (store as any).writeAtomic.bind(store);
      let injected = false;
      t.mock.method(store as any, "writeAtomic", (file: string, record: any) => {
        if (!injected && record.state === "started" && record.steeringPending) {
          injected = true;
          if (published) originalWrite(file, record);
          throw new Error("synthetic fence failure");
        }
        return originalWrite(file, record);
      });
      assert.equal(claim.handle.beginSteering(), false);
      assert.equal(store.claim(message(command)).kind, "duplicate", "the queued local handle still owns this answer");
      assert.equal(store.recentUpdates()[0]?.state, "queued", "reconnect reports recoverable queued state");
      now = 20;
      const restarted = new DurableCommandStore(root, { ownerId: "owner-b", now: () => now, ownerStaleMs: 10 });
      const replay = restarted.claim(message(command));
      assert.equal(replay.kind, "reclaimed");
      if (replay.kind !== "reclaimed") return assert.fail("safe queued answer was not recovered");
      replay.handle.queued();
      assert.equal(replay.handle.beginSteering(), true);
      replay.handle.started(7);
      replay.handle.completed();
      assert.equal(restarted.claim(message(command)).kind, "duplicate");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

for (const staleCallback of ["completed", "failed", "uncertain", "queued", "started"] as const) {
  test(`stale ${staleCallback} cleanup preserves a reclaimed handle`, (t) => {
    const root = mkdtempSync(join(tmpdir(), "wollipog-stale-command-handle-"));
    try {
      const store = new DurableCommandStore(root, { ownerId: "owner-a", now: () => 1 });
      const envelope = message();
      const first = store.claim(envelope);
      if (first.kind !== "new") return assert.fail("command was not claimed");
      first.handle.queued();
      const callback = () => {
        if (staleCallback === "failed") return first.handle.failed("stale failure");
        if (staleCallback === "uncertain") return first.handle.uncertain("stale uncertainty");
        return first.handle[staleCallback]();
      };
      // A real transition failure must relinquish its own marker for a safe sender retry.
      const fault = t.mock.method(store as any, "writeAtomic", () => { throw new Error("synthetic write failure"); });
      assert.throws(callback, /synthetic write failure/u);
      fault.mock.restore();
      const retry = store.claim(envelope);
      if (retry.kind !== "reclaimed") return assert.fail("failed persistence did not release ownership");
      retry.handle.queued();
      const before = store.read(envelope.commandId);
      assert.throws(callback, /changed concurrently/u);
      assert.deepEqual(store.read(envelope.commandId), before, "stale callbacks must not change the receipt");
      assert.equal(store.claim(envelope).kind, "duplicate", "the newer handle must retain its marker");
      retry.handle.started(7);
      retry.handle.completed();
      const duplicate = store.claim(envelope);
      assert.equal(duplicate.kind, "duplicate");
      if (duplicate.kind === "duplicate") assert.equal(duplicate.receipt.state, "completed");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

test("paced reconnect receipts re-read revisions and expiry without executing work", () => {
  const root = mkdtempSync(join(tmpdir(), "wollipog-paced-receipts-"));
  let now = 1;
  try {
    const store = new DurableCommandStore(root, { ownerId: "owner-a", now: () => now });
    const claimed = store.claim(message());
    assert.equal(claimed.kind, "new");
    if (claimed.kind !== "new") return;
    const [id] = store.recentUpdateIds();
    assert.ok(id);
    assert.deepEqual(store.recentUpdate(id), store.recentUpdates()[0]);
    claimed.handle.queued();
    assert.equal(store.recentUpdate(id)?.state, "queued");
    const live = claimed.handle.completed();
    assert.equal(store.recentUpdate(id)?.revision, live.revision);
    assert.equal(store.recentUpdate(id)?.state, "completed");
    assert.equal(store.claim(message()).kind, "duplicate", "reading never executes the command");
    now = 10_000;
    assert.equal(store.recentUpdate(id)?.state, "completed", "inclusive dedupe horizon");
    now++;
    assert.equal(store.recentUpdate(id), null, "expiry during an ACK wait is rechecked");
    assert.deepEqual(store.recentUpdateIds(), []);
    assert.equal(store.recentUpdate("missing"), null);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
