#!/usr/bin/env node

import { spawn } from "node:child_process";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

import { createApp, type GeminiRunResult } from "./app.js";

type PromptMode = "stdin" | "flag" | "positional";
type OutputFormat = "text" | "json" | "stream-json";

function parseJsonStringArray(value: string | undefined, envName: string): string[] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value);
    if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === "string")) {
      throw new Error("Expected a JSON array of strings");
    }
    return parsed;
  } catch {
    throw new Error(`Invalid ${envName}. Expected JSON like: ["--model","gemini-3-flash-preview"]`);
  }
}

function parseBoolean(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  const normalized = value.trim().toLowerCase();
  if (["1", "true", "yes", "y"].includes(normalized)) return true;
  if (["0", "false", "no", "n"].includes(normalized)) return false;
  return fallback;
}

function safeJsonParse(value: string): unknown | undefined {
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

function parsePositiveInt(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallback;
  return Math.floor(parsed);
}

function detectOutputFormat(args: string[]): OutputFormat {
  for (let index = 0; index < args.length; index += 1) {
    const entry = args[index];
    if (entry === "--output-format" || entry === "-o") {
      const value = args[index + 1];
      if (value === "json" || value === "stream-json" || value === "text") return value;
    }
    if (entry.startsWith("--output-format=")) {
      const value = entry.slice("--output-format=".length);
      if (value === "json" || value === "stream-json" || value === "text") return value;
    }
  }
  return "text";
}

function stripGeminiCliNoise(text: string): string {
  if (!text) return "";
  return text
    .split("\n")
    .filter((line) => !/^\s*Loaded cached credentials\.?\s*$/i.test(line))
    .join("\n")
    .trim();
}

function looksLikeCapacityOrQuotaFailure(stdout: string, stderr: string): boolean {
  const combined = `${stdout}\n${stderr}`.toLowerCase();
  return (
    combined.includes("no capacity available") ||
    combined.includes("model_capacity_exhausted") ||
    combined.includes("resource_exhausted") ||
    combined.includes("ratelimitexceeded") ||
    combined.includes("daily usage limit") ||
    combined.includes("quota")
  );
}

function withModelArg(args: string[], model: string): string[] {
  const next = [...args];
  for (let index = 0; index < next.length; index += 1) {
    const entry = next[index];
    if (entry === "-m" || entry === "--model") {
      if (index + 1 < next.length) {
        next[index + 1] = model;
        return next;
      }
    }
    if (entry.startsWith("--model=")) {
      next[index] = `--model=${model}`;
      return next;
    }
  }
  return [...next, "--model", model];
}

function normalizeModelArgs(args: string[]): string[] {
  let lastModel: string | undefined;
  for (let index = 0; index < args.length; index += 1) {
    const entry = args[index];
    if (entry === "-m" || entry === "--model") {
      lastModel = args[index + 1];
      index += 1;
      continue;
    }
    if (entry.startsWith("--model=")) {
      lastModel = entry.slice("--model=".length);
    }
  }

  const filtered: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const entry = args[index];
    if (entry === "-m" || entry === "--model") {
      index += 1;
      continue;
    }
    if (entry.startsWith("--model=")) continue;
    filtered.push(entry);
  }
  return lastModel ? [...filtered, "--model", lastModel] : filtered;
}

function getFallbackModels(): string[] {
  const enabled = parseBoolean(process.env.GEMINI_CLI_ENABLE_FALLBACK, true);
  if (!enabled) return [];

  const configured = process.env.GEMINI_CLI_FALLBACK_MODELS;
  if (configured) {
    return parseJsonStringArray(configured, "GEMINI_CLI_FALLBACK_MODELS");
  }

  return ["gemini-2.5-pro", "gemini-3-flash-preview", "gemini-2.5-flash", "gemini-2.5-flash-lite"];
}

async function runGeminiOnce(options: {
  prompt: string;
  args?: string[];
  timeoutMs?: number;
}): Promise<GeminiRunResult> {
  const command = process.env.GEMINI_CLI_COMMAND ?? "gemini";
  const baseArgs = process.env.GEMINI_CLI_ARGS
    ? parseJsonStringArray(process.env.GEMINI_CLI_ARGS, "GEMINI_CLI_ARGS")
    : ["--output-format", "text"];
  const mode = (process.env.GEMINI_CLI_PROMPT_MODE ?? "flag") as PromptMode;
  const promptFlag = process.env.GEMINI_CLI_PROMPT_FLAG ?? "--prompt";
  const timeoutMs = options.timeoutMs ?? parsePositiveInt(process.env.GEMINI_CLI_TIMEOUT_MS, 120_000);

  const toolArgs = options.args ?? [];
  const outputFormat = detectOutputFormat([...baseArgs, ...toolArgs]);
  let finalArgs = normalizeModelArgs([...baseArgs, ...toolArgs]);
  let stdinPayload: string | undefined;

  if (mode === "stdin") {
    stdinPayload = options.prompt.endsWith("\n") ? options.prompt : `${options.prompt}\n`;
  } else if (mode === "flag") {
    finalArgs = [...finalArgs, promptFlag, options.prompt];
  } else if (mode === "positional") {
    finalArgs = [...finalArgs, options.prompt];
  } else {
    return { isError: true, stdout: "", stderr: "", text: `Unsupported GEMINI_CLI_PROMPT_MODE: ${mode}` };
  }

  return new Promise((resolve) => {
    let finished = false;
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let timeoutId: NodeJS.Timeout | undefined;
    const eagerCapacityFail = parseBoolean(process.env.GEMINI_CLI_EAGER_CAPACITY_FAIL, true);

    const child = spawn(command, finalArgs, {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, NO_COLOR: process.env.NO_COLOR ?? "1" },
    });

    const finish = (baseIsError: boolean, prefix?: string) => {
      if (finished) return;
      finished = true;
      if (timeoutId) clearTimeout(timeoutId);

      const stdoutRaw = Buffer.concat(stdoutChunks).toString("utf8").trim();
      const stderrRaw = Buffer.concat(stderrChunks).toString("utf8").trim();
      const stderr = stripGeminiCliNoise(stderrRaw);

      let stdout = stdoutRaw;
      let modelUsed: string | undefined;
      const parsed = outputFormat === "json" ? safeJsonParse(stdoutRaw) : undefined;
      if (parsed && typeof parsed === "object") {
        const maybeResponse = (parsed as { response?: unknown }).response;
        const maybeError = (parsed as { error?: unknown }).error;
        if (typeof maybeResponse === "string") stdout = maybeResponse.trim();
        const statsModels = (parsed as { stats?: { models?: Record<string, unknown> } }).stats?.models;
        if (statsModels) modelUsed = Object.keys(statsModels)[0];
        if (maybeError !== undefined) baseIsError = true;
      }

      const isError = baseIsError || (stdout.length === 0 && stderr.length > 0);
      const parts: string[] = [];
      if (prefix?.trim()) parts.push(prefix.trim());
      if (!isError) {
        if (stdout) parts.push(stdout);
        else if (stderr) parts.push(stderr);
      } else if (stderr) {
        parts.push(stderr);
      } else if (stdoutRaw) {
        parts.push(stdoutRaw);
      } else {
        parts.push("(no output)");
      }

      resolve({
        isError,
        stdout: isError ? "" : stdout,
        stderr,
        text: parts.join("\n\n"),
        modelUsed,
      });
    };

    child.on("error", (error: NodeJS.ErrnoException) => {
      const message =
        error?.code === "ENOENT"
          ? `Gemini CLI not found. Ensure \`${command}\` is on PATH or set GEMINI_CLI_COMMAND.`
          : `Failed to start Gemini CLI: ${error?.message ?? String(error)}`;
      finish(true, message);
    });

    child.stdout?.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr?.on("data", (chunk: Buffer) => {
      stderrChunks.push(chunk);
      if (!eagerCapacityFail || finished) return;
      if (!looksLikeCapacityOrQuotaFailure("", chunk.toString("utf8"))) return;

      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 2000).unref();
      finish(true, "Gemini model capacity/quota error detected.");
    });

    timeoutId = setTimeout(() => {
      child.kill("SIGTERM");
      setTimeout(() => child.kill("SIGKILL"), 2000).unref();
      finish(true, `Gemini CLI timed out after ${timeoutMs}ms.`);
    }, timeoutMs);
    timeoutId.unref?.();

    child.on("close", (code, signal) => {
      if (signal) {
        finish(true, `Gemini CLI terminated with signal ${signal}.`);
        return;
      }
      if (code === 0) {
        finish(false);
        return;
      }
      finish(true, `Gemini CLI exited with code ${code === null ? "unknown" : String(code)}.`);
    });

    if (stdinPayload !== undefined) child.stdin?.write(stdinPayload);
    child.stdin?.end();
  });
}

async function runGeminiWithFallback(options: {
  prompt: string;
  args?: string[];
  timeoutMs?: number;
}): Promise<GeminiRunResult> {
  const maxRetries = parsePositiveInt(process.env.GEMINI_MCP_MAX_RETRIES, 3);
  const retryBaseMs = parsePositiveInt(process.env.GEMINI_MCP_RETRY_BASE_MS, 1000);
  const primaryArgs = options.args ?? [];

  let lastResult = await runGeminiOnce(options);
  for (let attempt = 1; attempt < maxRetries && lastResult.isError && looksLikeCapacityOrQuotaFailure(lastResult.text, lastResult.stderr); attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, retryBaseMs * 2 ** (attempt - 1)));
    lastResult = await runGeminiOnce(options);
  }
  if (!lastResult.isError || !looksLikeCapacityOrQuotaFailure(lastResult.text, lastResult.stderr)) {
    return lastResult;
  }

  const seen = new Set<string>();
  for (const model of getFallbackModels()) {
    if (!model || seen.has(model)) continue;
    seen.add(model);
    const result = await runGeminiOnce({ ...options, args: withModelArg(primaryArgs, model) });
    if (!result.isError) return result;
  }
  return lastResult;
}

function toolError(error: unknown) {
  const text = error instanceof Error ? error.message : String(error);
  return { isError: true as const, content: [{ type: "text" as const, text }] };
}

const SessionIdSchema = z.string().min(1);
const CliArgsSchema = z.array(z.string());
const FormatSchema = z.enum(["json", "markdown", "text"]);
const IdempotencySchema = z.string().min(1);

const server = new McpServer({ name: "gemini-cli", version: "0.2.0" }, {});
const app = createApp({ runGemini: runGeminiWithFallback, persist: parseBoolean(process.env.GEMINI_MCP_PERSIST, true) });
await app.initialize();
app.startCleanupTimer();

server.registerTool(
  "ask",
  {
    title: "Gemini CLI: Ask",
    description: "Runs a one-shot prompt using the local Gemini CLI and returns the response text.",
    inputSchema: {
      prompt: z.string().min(1),
      args: CliArgsSchema.optional(),
      timeoutMs: z.number().int().positive().optional(),
    },
  },
  async ({ prompt, args, timeoutMs }) => {
    const result = await runGeminiWithFallback({ prompt, args, timeoutMs });
    return { isError: result.isError, content: [{ type: "text", text: result.text }] };
  },
);

server.registerTool(
  "health_check",
  {
    title: "Gemini CLI: Health Check",
    description: "Checks whether the local Gemini CLI is reachable and responsive.",
    inputSchema: {},
  },
  async () => {
    const result = await app.healthCheck();
    return {
      isError: result.status === "error",
      structuredContent: result,
      content: [{ type: "text", text: result.status === "ok" ? result.response ?? "ok" : result.error ?? "error" }],
    };
  },
);

server.registerTool(
  "session_create",
  {
    title: "Gemini CLI: Create Session",
    description: "Creates a persistent local chat session for multi-turn Gemini conversations.",
    inputSchema: { system: z.string().min(1).optional(), cliArgs: CliArgsSchema.optional(), participants: z.array(z.string()).optional() },
  },
  async ({ system, cliArgs, participants }) => {
    try {
      const created = await app.createSession({ system, cliArgs, participants });
      return { structuredContent: created, content: [{ type: "text", text: created.sessionId }] };
    } catch (error) {
      return toolError(error);
    }
  },
);

server.registerTool(
  "session_list",
  {
    title: "Gemini CLI: List Sessions",
    description: "Lists active local sessions with lightweight metadata.",
    inputSchema: {},
  },
  async () => {
    const sessions = await app.listSessions();
    return {
      structuredContent: { sessions },
      content: [{ type: "text", text: `Found ${sessions.length} sessions` }],
    };
  },
);

server.registerTool(
  "session_get",
  {
    title: "Gemini CLI: Get Session",
    description: "Returns the full session state, transcript, summary, and debate metadata if present.",
    inputSchema: { sessionId: SessionIdSchema },
  },
  async ({ sessionId }) => {
    try {
      const session = await app.getSession({ sessionId });
      return {
        structuredContent: session,
        content: [{ type: "text", text: `Session ${session.id} (${session.messages.length} messages)` }],
      };
    } catch (error) {
      return toolError(error);
    }
  },
);

server.registerTool(
  "session_send",
  {
    title: "Gemini CLI: Send Message",
    description: "Appends a canonical user message to a chat session, gets Gemini's reply, and makes retries safe with idempotencyKey.",
    inputSchema: {
      sessionId: SessionIdSchema,
      message: z.string().min(1),
      idempotencyKey: IdempotencySchema,
      expectedVersion: z.number().int().positive().optional(),
      timeoutMs: z.number().int().positive().optional(),
      cliArgs: CliArgsSchema.optional(),
    },
  },
  async ({ sessionId, message, idempotencyKey, expectedVersion, timeoutMs, cliArgs }) => {
    try {
      const result = await app.sendMessage({ sessionId, message, idempotencyKey, expectedVersion, timeoutMs, cliArgs });
      return { structuredContent: result, content: [{ type: "text", text: result.reply }] };
    } catch (error) {
      return toolError(error);
    }
  },
);

server.registerTool(
  "session_add_message",
  {
    title: "Gemini CLI: Add Message",
    description: "Injects a message into a session without calling Gemini. During active debates only non-canonical notes are allowed.",
    inputSchema: {
      sessionId: SessionIdSchema,
      role: z.enum(["user", "assistant"]),
      participant: z.string().min(1).optional(),
      content: z.string().min(1),
      canonical: z.boolean().optional(),
      idempotencyKey: IdempotencySchema,
      expectedVersion: z.number().int().positive().optional(),
    },
  },
  async ({ sessionId, role, participant, content, canonical, idempotencyKey, expectedVersion }) => {
    try {
      const result = await app.addMessage({ sessionId, role, participant, content, canonical, idempotencyKey, expectedVersion });
      return { structuredContent: result, content: [{ type: "text", text: "added" }] };
    } catch (error) {
      return toolError(error);
    }
  },
);

server.registerTool(
  "session_summarize",
  {
    title: "Gemini CLI: Summarize Session",
    description: "Stores a derived summary of the canonical conversation without deleting the original transcript.",
    inputSchema: {
      sessionId: SessionIdSchema,
      idempotencyKey: IdempotencySchema,
      expectedVersion: z.number().int().positive().optional(),
      timeoutMs: z.number().int().positive().optional(),
    },
  },
  async ({ sessionId, idempotencyKey, expectedVersion, timeoutMs }) => {
    try {
      const result = await app.summarizeSession({ sessionId, idempotencyKey, expectedVersion, timeoutMs });
      return { structuredContent: result, content: [{ type: "text", text: result.summary }] };
    } catch (error) {
      return toolError(error);
    }
  },
);

server.registerTool(
  "session_fork",
  {
    title: "Gemini CLI: Fork Session",
    description: "Creates a new session by copying an existing transcript and configuration.",
    inputSchema: { sessionId: SessionIdSchema, system: z.string().min(1).optional() },
  },
  async ({ sessionId, system }) => {
    try {
      const result = await app.forkSession({ sessionId, system });
      return { structuredContent: result, content: [{ type: "text", text: result.sessionId }] };
    } catch (error) {
      return toolError(error);
    }
  },
);

server.registerTool(
  "session_set_model",
  {
    title: "Gemini CLI: Set Session Model",
    description: "Updates the Gemini model args for future calls in a session.",
    inputSchema: {
      sessionId: SessionIdSchema,
      model: z.string().min(1),
      idempotencyKey: IdempotencySchema,
      expectedVersion: z.number().int().positive().optional(),
    },
  },
  async ({ sessionId, model, idempotencyKey, expectedVersion }) => {
    try {
      const result = await app.setSessionModel({ sessionId, model, idempotencyKey, expectedVersion });
      return { structuredContent: result, content: [{ type: "text", text: result.cliArgs.join(" ") }] };
    } catch (error) {
      return toolError(error);
    }
  },
);

server.registerTool(
  "session_stats",
  {
    title: "Gemini CLI: Session Stats",
    description: "Returns session metrics including message counts and estimated token usage. Token counts are estimates, not exact tokenizer values.",
    inputSchema: { sessionId: SessionIdSchema },
  },
  async ({ sessionId }) => {
    try {
      const result = await app.getSessionStats({ sessionId });
      return { structuredContent: result, content: [{ type: "text", text: `${result.messageCount} messages, ~${result.estimatedTokens} tokens` }] };
    } catch (error) {
      return toolError(error);
    }
  },
);

server.registerTool(
  "session_export",
  {
    title: "Gemini CLI: Export Session",
    description: "Exports a session transcript in json, markdown, or plain text.",
    inputSchema: { sessionId: SessionIdSchema, format: FormatSchema },
  },
  async ({ sessionId, format }) => {
    try {
      const result = await app.exportSession({ sessionId, format });
      return { structuredContent: result, content: [{ type: "text", text: result.content }] };
    } catch (error) {
      return toolError(error);
    }
  },
);

server.registerTool(
  "session_combine",
  {
    title: "Gemini CLI: Combine Sessions",
    description: "Bundles multiple sessions into a non-semantic archival export with preserved provenance. This is not a reasoning merge.",
    inputSchema: { sessionIds: z.array(SessionIdSchema).min(1), format: FormatSchema },
  },
  async ({ sessionIds, format }) => {
    try {
      const result = await app.combineSessions({ sessionIds, format });
      return { structuredContent: result, content: [{ type: "text", text: result.content }] };
    } catch (error) {
      return toolError(error);
    }
  },
);

server.registerTool(
  "session_reset",
  {
    title: "Gemini CLI: Reset Session",
    description: "Clears a session transcript and derived summaries. Active debates must be concluded first.",
    inputSchema: { sessionId: SessionIdSchema, idempotencyKey: IdempotencySchema, expectedVersion: z.number().int().positive().optional() },
  },
  async ({ sessionId, idempotencyKey, expectedVersion }) => {
    try {
      const result = await app.resetSession({ sessionId, idempotencyKey, expectedVersion });
      return { structuredContent: result, content: [{ type: "text", text: `Cleared ${result.clearedMessages} messages` }] };
    } catch (error) {
      return toolError(error);
    }
  },
);

server.registerTool(
  "session_delete",
  {
    title: "Gemini CLI: Delete Session",
    description: "Deletes a session and its persisted state.",
    inputSchema: { sessionId: SessionIdSchema },
  },
  async ({ sessionId }) => {
    const result = await app.deleteSession({ sessionId });
    return { structuredContent: result, content: [{ type: "text", text: result.deleted ? "deleted" : "not found" }] };
  },
);

server.registerTool(
  "debate_create",
  {
    title: "Gemini CLI: Create Debate",
    description: "Creates a structured debate session with fixed positions and fairness controls for other LLMs to drive.",
    inputSchema: {
      topic: z.string().min(1),
      geminiPosition: z.string().min(1),
      opponentPosition: z.string().min(1),
      rules: z.string().min(1).optional(),
      maxTurns: z.number().int().positive().optional(),
      firstSpeaker: z.enum(["gemini", "opponent"]),
      maxArgumentChars: z.number().int().positive().optional(),
      enforceAlternatingTurns: z.boolean().optional(),
    },
  },
  async (input) => {
    try {
      const result = await app.createDebate(input);
      return { structuredContent: result, content: [{ type: "text", text: result.sessionId }] };
    } catch (error) {
      return toolError(error);
    }
  },
);

server.registerTool(
  "debate_argue",
  {
    title: "Gemini CLI: Debate Argue",
    description: "Submits the opponent argument to an active debate and returns Gemini's next canonical rebuttal. Retries must reuse idempotencyKey.",
    inputSchema: {
      sessionId: SessionIdSchema,
      argument: z.string().min(1),
      idempotencyKey: IdempotencySchema,
      expectedVersion: z.number().int().positive().optional(),
      timeoutMs: z.number().int().positive().optional(),
    },
  },
  async ({ sessionId, argument, idempotencyKey, expectedVersion, timeoutMs }) => {
    try {
      const result = await app.argueDebate({ sessionId, argument, idempotencyKey, expectedVersion, timeoutMs });
      return { structuredContent: result, content: [{ type: "text", text: result.reply }] };
    } catch (error) {
      return toolError(error);
    }
  },
);

server.registerTool(
  "debate_opening",
  {
    title: "Gemini CLI: Debate Opening",
    description: "Generates Gemini's opening argument when a debate is configured with firstSpeaker=gemini.",
    inputSchema: {
      sessionId: SessionIdSchema,
      idempotencyKey: IdempotencySchema,
      expectedVersion: z.number().int().positive().optional(),
      timeoutMs: z.number().int().positive().optional(),
    },
  },
  async ({ sessionId, idempotencyKey, expectedVersion, timeoutMs }) => {
    try {
      const result = await app.openDebate({ sessionId, idempotencyKey, expectedVersion, timeoutMs });
      return { structuredContent: result, content: [{ type: "text", text: result.reply }] };
    } catch (error) {
      return toolError(error);
    }
  },
);

server.registerTool(
  "debate_summarize",
  {
    title: "Gemini CLI: Debate Summarize",
    description: "Produces an objective summary of the debate so far without declaring a winner.",
    inputSchema: {
      sessionId: SessionIdSchema,
      idempotencyKey: IdempotencySchema,
      expectedVersion: z.number().int().positive().optional(),
      timeoutMs: z.number().int().positive().optional(),
    },
  },
  async ({ sessionId, idempotencyKey, expectedVersion, timeoutMs }) => {
    try {
      const result = await app.summarizeDebate({ sessionId, idempotencyKey, expectedVersion, timeoutMs });
      return { structuredContent: result, content: [{ type: "text", text: result.summary }] };
    } catch (error) {
      return toolError(error);
    }
  },
);

server.registerTool(
  "debate_get_context",
  {
    title: "Gemini CLI: Debate Context",
    description: "Exports judge-ready debate context with topic, positions, fairness metadata, and canonical transcript only.",
    inputSchema: { sessionId: SessionIdSchema, format: FormatSchema },
  },
  async ({ sessionId, format }) => {
    try {
      const result = await app.exportDebateContext({ sessionId, format });
      return { structuredContent: result, content: [{ type: "text", text: result.content }] };
    } catch (error) {
      return toolError(error);
    }
  },
);

server.registerTool(
  "debate_conclude",
  {
    title: "Gemini CLI: Debate Conclude",
    description: "Explicitly concludes a debate early and records why it ended, so no further canonical turns can be added.",
    inputSchema: {
      sessionId: SessionIdSchema,
      reason: z.enum(["manual", "max_turns", "concession", "timeout"]),
      idempotencyKey: IdempotencySchema,
      expectedVersion: z.number().int().positive().optional(),
    },
  },
  async ({ sessionId, reason, idempotencyKey, expectedVersion }) => {
    try {
      const result = await app.concludeDebate({ sessionId, reason, idempotencyKey, expectedVersion });
      return { structuredContent: result, content: [{ type: "text", text: `${result.status}: ${result.reason}` }] };
    } catch (error) {
      return toolError(error);
    }
  },
);

await server.connect(new StdioServerTransport());
