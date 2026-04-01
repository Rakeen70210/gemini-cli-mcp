import test from "node:test";
import assert from "node:assert/strict";

import {
  beginOperation,
  commitOperation,
  createSession,
  failOperation,
  getCommittedOperationResult,
} from "../src/state.js";

test("committing the same idempotency key returns the original result without duplicating state", () => {
  const session = createSession({});

  const started = beginOperation(session, {
    tool: "session.addMessage",
    idempotencyKey: "same-key",
    expectedVersion: 1,
  });
  assert.equal(started.kind, "started");

  session.messages.push({
    role: "user",
    content: "hello",
    createdAt: new Date().toISOString(),
    canonical: true,
  });
  commitOperation(session, "same-key", { ok: true, messageCount: session.messages.length });

  const replay = beginOperation(session, {
    tool: "session.addMessage",
    idempotencyKey: "same-key",
    expectedVersion: session.version,
  });

  assert.equal(replay.kind, "replay");
  assert.deepEqual(getCommittedOperationResult(session, "same-key"), { ok: true, messageCount: 1 });
  assert.equal(session.messages.length, 1);
});

test("beginOperation rejects stale expectedVersion values", () => {
  const session = createSession({});

  const result = beginOperation(session, {
    tool: "session.send",
    idempotencyKey: "stale-key",
    expectedVersion: 999,
  });

  assert.equal(result.kind, "conflict");
});

test("failOperation preserves version and marks the operation as failed", () => {
  const session = createSession({});
  const started = beginOperation(session, {
    tool: "session.send",
    idempotencyKey: "failure-key",
  });

  assert.equal(started.kind, "started");
  failOperation(session, "failure-key", "boom");

  assert.equal(session.version, 1);
  assert.equal(session.operations[session.operations.length - 1]?.status, "failed");
});

test("beginOperation reuses a failed operation instead of appending duplicates", () => {
  const session = createSession({});

  const started = beginOperation(session, {
    tool: "session.send",
    idempotencyKey: "retry-key",
    expectedVersion: 1,
  });

  assert.equal(started.kind, "started");
  failOperation(session, "retry-key", "boom");

  const retried = beginOperation(session, {
    tool: "session.send",
    idempotencyKey: "retry-key",
    expectedVersion: 1,
  });

  assert.equal(retried.kind, "started");
  assert.equal(session.operations.length, 1);
  assert.equal(session.operations[0]?.status, "started");
  assert.equal(session.operations[0]?.error, undefined);
});

test("beginOperation rejects duplicate in-flight keys", () => {
  const session = createSession({});

  const started = beginOperation(session, {
    tool: "session.send",
    idempotencyKey: "in-flight",
    expectedVersion: 1,
  });

  assert.equal(started.kind, "started");

  const duplicate = beginOperation(session, {
    tool: "session.send",
    idempotencyKey: "in-flight",
    expectedVersion: 1,
  });

  assert.equal(duplicate.kind, "conflict");
});
