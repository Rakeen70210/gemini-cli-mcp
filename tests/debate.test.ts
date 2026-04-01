import test from "node:test";
import assert from "node:assert/strict";

import { createApp } from "../src/app.js";

test("createDebate initializes debate mode and fairness settings", async () => {
  const app = createApp({
    persist: false,
    runGemini: async () => ({ isError: false, stdout: "ok", stderr: "", text: "ok" }),
  });

  const created = await app.createDebate({
    topic: "Should AI be regulated?",
    geminiPosition: "yes",
    opponentPosition: "no",
    firstSpeaker: "opponent",
    maxTurns: 2,
    maxArgumentChars: 50,
    enforceAlternatingTurns: true,
  });

  const session = await app.getSession({ sessionId: created.sessionId });
  assert.equal(session.mode, "debate");
  assert.equal(session.debate?.topic, "Should AI be regulated?");
  assert.equal(session.debate?.firstSpeaker, "opponent");
  assert.equal(session.debate?.maxArgumentChars, 50);
});

test("argueDebate appends canonical turns, enforces limits, and concludes on max turns", async () => {
  const app = createApp({
    persist: false,
    runGemini: async () => ({
      isError: false,
      stdout: "Gemini rebuttal",
      stderr: "",
      text: "Gemini rebuttal",
    }),
  });

  const created = await app.createDebate({
    topic: "Remote work",
    geminiPosition: "remote good",
    opponentPosition: "remote bad",
    firstSpeaker: "opponent",
    maxTurns: 1,
    maxArgumentChars: 40,
  });

  const argued = await app.argueDebate({
    sessionId: created.sessionId,
    argument: "Remote teams lose spontaneity.",
    idempotencyKey: "turn-1",
    expectedVersion: 1,
  });

  assert.equal(argued.reply, "Gemini rebuttal");
  assert.equal(argued.status, "concluded");

  const session = await app.getSession({ sessionId: created.sessionId });
  assert.equal(session.messages.length, 2);
  assert.equal(session.debate?.currentTurn, 1);
  assert.equal(session.debate?.status, "concluded");
  assert.equal(session.debate?.concludedReason, "max_turns");
  assert.ok(session.debate?.concludedAt);
});

test("gemini-first debates require an opening turn before opponent arguments", async () => {
  const app = createApp({
    persist: false,
    runGemini: async () => ({
      isError: false,
      stdout: "Gemini opening",
      stderr: "",
      text: "Gemini opening",
    }),
  });

  const created = await app.createDebate({
    topic: "Universal basic income",
    geminiPosition: "support",
    opponentPosition: "oppose",
    firstSpeaker: "gemini",
    enforceAlternatingTurns: true,
  });

  await assert.rejects(
    () =>
      app.argueDebate({
        sessionId: created.sessionId,
        argument: "It is too expensive.",
        idempotencyKey: "turn-1",
        expectedVersion: 1,
      }),
    /Gemini must deliver the opening argument first/,
  );

  const opening = await app.openDebate({
    sessionId: created.sessionId,
    idempotencyKey: "opening-1",
    expectedVersion: 1,
  });

  assert.equal(opening.reply, "Gemini opening");

  const argued = await app.argueDebate({
    sessionId: created.sessionId,
    argument: "It is too expensive.",
    idempotencyKey: "turn-1",
    expectedVersion: 2,
  });

  assert.equal(argued.reply, "Gemini opening");
});

test("argueDebate rejects arguments that exceed maxArgumentChars", async () => {
  const app = createApp({
    persist: false,
    runGemini: async () => ({ isError: false, stdout: "unused", stderr: "", text: "unused" }),
  });

  const created = await app.createDebate({
    topic: "Four day weeks",
    geminiPosition: "support",
    opponentPosition: "oppose",
    firstSpeaker: "opponent",
    maxArgumentChars: 10,
  });

  await assert.rejects(
    () =>
      app.argueDebate({
        sessionId: created.sessionId,
        argument: "This argument is definitely too long.",
        idempotencyKey: "turn-1",
        expectedVersion: 1,
      }),
    /maxArgumentChars 10/,
  );
});

test("debate exports exclude non-canonical notes and include judge-ready metadata", async () => {
  const app = createApp({
    persist: false,
    runGemini: async ({ prompt }) => ({
      isError: false,
      stdout: prompt.includes("objective summary") ? "Balanced summary" : "Gemini rebuttal",
      stderr: "",
      text: prompt.includes("objective summary") ? "Balanced summary" : "Gemini rebuttal",
    }),
  });

  const created = await app.createDebate({
    topic: "Open source sustainability",
    geminiPosition: "fund maintainers",
    opponentPosition: "volunteers are enough",
    firstSpeaker: "opponent",
  });

  await app.argueDebate({
    sessionId: created.sessionId,
    argument: "Volunteers are enough.",
    idempotencyKey: "turn-1",
    expectedVersion: 1,
  });

  await app.addMessage({
    sessionId: created.sessionId,
    role: "assistant",
    participant: "moderator",
    content: "off-record note",
    canonical: false,
    idempotencyKey: "note-1",
    expectedVersion: 2,
  });

  const summary = await app.summarizeDebate({
    sessionId: created.sessionId,
    idempotencyKey: "summary-1",
    expectedVersion: 3,
  });
  const exported = await app.exportDebateContext({ sessionId: created.sessionId, format: "text" });

  assert.equal(summary.summary, "Balanced summary");
  assert.match(exported.content, /Topic: Open source sustainability/);
  assert.doesNotMatch(exported.content, /off-record note/);
  assert.match(exported.content, /Gemini rebuttal/);
});

test("concludeDebate manually ends an active debate and blocks further turns", async () => {
  const app = createApp({
    persist: false,
    runGemini: async () => ({
      isError: false,
      stdout: "Gemini rebuttal",
      stderr: "",
      text: "Gemini rebuttal",
    }),
  });

  const created = await app.createDebate({
    topic: "Model transparency",
    geminiPosition: "mandatory disclosures",
    opponentPosition: "market choice is enough",
    firstSpeaker: "opponent",
    maxTurns: 5,
  });

  const concluded = await app.concludeDebate({
    sessionId: created.sessionId,
    reason: "manual",
    idempotencyKey: "conclude-1",
    expectedVersion: 1,
  });

  assert.equal(concluded.status, "concluded");
  assert.equal(concluded.reason, "manual");

  const session = await app.getSession({ sessionId: created.sessionId });
  assert.equal(session.debate?.status, "concluded");
  assert.equal(session.debate?.concludedReason, "manual");

  await assert.rejects(
    () =>
      app.argueDebate({
        sessionId: created.sessionId,
        argument: "One more argument",
        idempotencyKey: "turn-after-conclude",
        expectedVersion: 2,
      }),
    /concluded/,
  );
});

test("concludeDebate rejects a second conclusion unless replayed through idempotency", async () => {
  const app = createApp({
    persist: false,
    runGemini: async () => ({
      isError: false,
      stdout: "Gemini rebuttal",
      stderr: "",
      text: "Gemini rebuttal",
    }),
  });

  const created = await app.createDebate({
    topic: "Model transparency",
    geminiPosition: "mandatory disclosures",
    opponentPosition: "market choice is enough",
    firstSpeaker: "opponent",
  });

  const first = await app.concludeDebate({
    sessionId: created.sessionId,
    reason: "manual",
    idempotencyKey: "conclude-1",
    expectedVersion: 1,
  });

  const replay = await app.concludeDebate({
    sessionId: created.sessionId,
    reason: "manual",
    idempotencyKey: "conclude-1",
    expectedVersion: 2,
  });

  assert.deepEqual(replay, first);

  await assert.rejects(
    () =>
      app.concludeDebate({
        sessionId: created.sessionId,
        reason: "timeout",
        idempotencyKey: "conclude-2",
        expectedVersion: 2,
      }),
    /already concluded/,
  );
});
