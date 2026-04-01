import test from "node:test";
import assert from "node:assert/strict";

import { createApp } from "../src/app.js";

test("sendMessage stores a canonical user/assistant exchange and replays idempotent retries", async () => {
  const app = createApp({
    persist: false,
    runGemini: async () => ({
      isError: false,
      stdout: "pong",
      stderr: "",
      text: "pong",
      modelUsed: "gemini-test",
    }),
  });

  const created = await app.createSession({ system: "reply with pong" });
  const sent = await app.sendMessage({
    sessionId: created.sessionId,
    message: "ping",
    idempotencyKey: "turn-1",
    expectedVersion: 1,
  });

  assert.equal(sent.reply, "pong");

  const replay = await app.sendMessage({
    sessionId: created.sessionId,
    message: "ping",
    idempotencyKey: "turn-1",
    expectedVersion: 2,
  });

  assert.equal(replay.reply, "pong");

  const session = await app.getSession({ sessionId: created.sessionId });
  assert.equal(session.messages.length, 2);
  assert.equal(session.messages.every((message) => message.canonical !== false), true);
});

test("summarizeSession stores a derived summary without deleting existing messages", async () => {
  const app = createApp({
    persist: false,
    runGemini: async ({ prompt }) => ({
      isError: false,
      stdout: prompt.includes("Summarize") ? "Short summary" : "pong",
      stderr: "",
      text: prompt.includes("Summarize") ? "Short summary" : "pong",
    }),
  });

  const created = await app.createSession({});
  await app.sendMessage({
    sessionId: created.sessionId,
    message: "ping",
    idempotencyKey: "turn-1",
    expectedVersion: 1,
  });

  const summarized = await app.summarizeSession({
    sessionId: created.sessionId,
    idempotencyKey: "summary-1",
    expectedVersion: 2,
  });

  assert.equal(summarized.summary, "Short summary");

  const session = await app.getSession({ sessionId: created.sessionId });
  assert.equal(session.summary?.content, "Short summary");
  assert.equal(session.messages.length, 2);
});

test("sessionCombine preserves provenance boundaries instead of pretending to merge semantics", async () => {
  const app = createApp({
    persist: false,
    runGemini: async () => ({ isError: false, stdout: "ok", stderr: "", text: "ok" }),
  });

  const first = await app.createSession({});
  const second = await app.createSession({});

  await app.addMessage({
    sessionId: first.sessionId,
    role: "user",
    participant: "claude",
    content: "The sky is blue.",
    canonical: true,
    idempotencyKey: "a1",
    expectedVersion: 1,
  });
  await app.addMessage({
    sessionId: second.sessionId,
    role: "user",
    participant: "gpt",
    content: "The sky is red.",
    canonical: true,
    idempotencyKey: "b1",
    expectedVersion: 1,
  });

  const combined = await app.combineSessions({
    sessionIds: [first.sessionId, second.sessionId],
    format: "text",
  });

  assert.match(combined.content, /Source Session:/);
  assert.match(combined.content, /The sky is blue\./);
  assert.match(combined.content, /The sky is red\./);
});

test("sendMessage is rejected for active debate sessions", async () => {
  const app = createApp({
    persist: false,
    runGemini: async () => ({ isError: false, stdout: "ok", stderr: "", text: "ok" }),
  });

  const debate = await app.createDebate({
    topic: "AI regulation",
    geminiPosition: "for",
    opponentPosition: "against",
    firstSpeaker: "opponent",
  });

  await assert.rejects(
    () =>
      app.sendMessage({
        sessionId: debate.sessionId,
        message: "manual bypass",
        idempotencyKey: "bad-turn",
        expectedVersion: 1,
      }),
    /Use debate\.argue/,
  );
});

test("session.get and json export omit runtime-only fields", async () => {
  const app = createApp({
    persist: false,
    runGemini: async () => ({ isError: false, stdout: "ok", stderr: "", text: "ok" }),
  });

  const created = await app.createSession({ system: "test" });
  const session = await app.getSession({ sessionId: created.sessionId });
  const exported = await app.exportSession({ sessionId: created.sessionId, format: "json" });

  assert.equal("chain" in session, false);
  assert.doesNotMatch(exported.content, /"chain"/);
});
