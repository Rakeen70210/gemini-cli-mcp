import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createApp } from "../src/app.js";
import {
  createSession,
  deleteSessionFromDir,
  loadSessionFromDir,
  saveSessionToDir,
} from "../src/state.js";

test("saveSessionToDir persists a serializable session and loadSessionFromDir rebuilds runtime fields", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gemini-cli-mcp-persist-"));
  const session = createSession({ system: "Be brief.", cliArgs: ["--model", "gemini-2.5-pro"] });

  session.messages.push({
    role: "user",
    content: "hello",
    createdAt: new Date().toISOString(),
    canonical: true,
  });

  await saveSessionToDir(dir, session);
  const reloaded = await loadSessionFromDir(dir, session.id);

  assert.ok(reloaded);
  assert.equal(reloaded?.id, session.id);
  assert.equal(reloaded?.system, "Be brief.");
  assert.equal(reloaded?.messages.length, 1);
  assert.equal(typeof reloaded?.chain.then, "function");

  const raw = JSON.parse(await readFile(join(dir, `${session.id}.json`), "utf8")) as Record<string, unknown>;
  assert.equal(Object.prototype.hasOwnProperty.call(raw, "chain"), false);
});

test("saveSessionToDir keeps the last good file when a temp file is corrupted", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gemini-cli-mcp-atomic-"));
  const session = createSession({ system: "Stable." });

  await saveSessionToDir(dir, session);
  await writeFile(join(dir, `${session.id}.json.tmp`), "{not-json", "utf8");

  const reloaded = await loadSessionFromDir(dir, session.id);

  assert.ok(reloaded);
  assert.equal(reloaded?.system, "Stable.");
});

test("deleteSessionFromDir removes the persisted session file", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gemini-cli-mcp-delete-"));
  const session = createSession({});

  await saveSessionToDir(dir, session);
  await deleteSessionFromDir(dir, session.id);

  const reloaded = await loadSessionFromDir(dir, session.id);
  assert.equal(reloaded, null);
});

test("initialize rejects a second persistent app using the same storage directory", async () => {
  const dir = await mkdtemp(join(tmpdir(), "gemini-cli-mcp-lock-"));
  const first = createApp({
    persist: true,
    storageDir: dir,
    runGemini: async () => ({ isError: false, stdout: "ok", stderr: "", text: "ok" }),
  });
  const second = createApp({
    persist: true,
    storageDir: dir,
    runGemini: async () => ({ isError: false, stdout: "ok", stderr: "", text: "ok" }),
  });

  await first.initialize();
  await assert.rejects(() => second.initialize(), /already in use/);
  first.stopCleanupTimer();
});
