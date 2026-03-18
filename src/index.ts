#!/usr/bin/env node

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

type PromptMode = "stdin" | "flag" | "positional";

type ChatRole = "user" | "assistant";

type ChatMessage = {
  role: ChatRole;
  content: string;
  createdAt: string;
};

type Session = {
  id: string;
  createdAt: string;
  updatedAt: string;
  system?: string;
  cliArgs: string[];
  messages: ChatMessage[];
  chain: Promise<unknown>;
};

type GeminiRunResult = {
  isError: boolean;
  stdout: string;
  stderr: string;
  text: string;
  modelUsed?: string;
};

const sessions = new Map<string, Session>();

function nowIso(): string {
  return new Date().toISOString();
}

function cleanAssistantReply(text: string): string {
  return text.replace(/^\s*(assistant|gemini)\s*:\s*/i, "").trim();
}

function buildSessionPrompt(session: Session): string {
  const lines: string[] = [];
  lines.push("You are Gemini. Continue the conversation below.");
  lines.push("Reply with only the assistant message text (no role labels).");

  const system = session.system?.trim();
  if (system) {
    lines.push("");
    lines.push("System instruction:");
    lines.push(system);
  }

  lines.push("");
  lines.push("Conversation:");
  for (const msg of session.messages) {
    const label = msg.role === "user" ? "User" : "Assistant";
    lines.push(`${label}: ${msg.content.trim()}`);
  }
  lines.push("");
  lines.push("Assistant:");
  return lines.join("\n");
}

function enqueueSession<T>(session: Session, task: () => Promise<T>): Promise<T> {
  const next = session.chain.then(task, task) as Promise<T>;
  session.chain = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

function parseJsonStringArray(value: string | undefined, envName: string): string[] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value);
    if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === "string")) {
      throw new Error("Expected a JSON array of strings");
    }
    return parsed;
  } catch {
    throw new Error(
      `Invalid ${envName}. Expected JSON like: ["--model","gemini-3-flash-preview"]`,
    );
  }
}

function parseBoolean(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined) return fallback;
  const normalized = value.trim().toLowerCase();
  if (normalized === "1" || normalized === "true" || normalized === "yes" || normalized === "y") {
    return true;
  }
  if (normalized === "0" || normalized === "false" || normalized === "no" || normalized === "n") {
    return false;
  }
  return fallback;
}

type OutputFormat = "text" | "json" | "stream-json";

function detectOutputFormat(args: string[]): OutputFormat {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--output-format" || a === "-o") {
      const v = args[i + 1];
      if (v === "json" || v === "stream-json" || v === "text") return v;
    }
    if (a.startsWith("--output-format=")) {
      const v = a.slice("--output-format=".length);
      if (v === "json" || v === "stream-json" || v === "text") return v;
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
    combined.includes("rateLimitExceeded".toLowerCase()) ||
    combined.includes("daily usage limit") ||
    combined.includes("quota")
  );
}

function withModelArg(args: string[], model: string): string[] {
  const next = [...args];

  for (let i = 0; i < next.length; i++) {
    const a = next[i];
    if (a === "-m" || a === "--model") {
      if (i + 1 < next.length) {
        next[i + 1] = model;
        return next;
      }
    }
    if (a.startsWith("--model=")) {
      next[i] = `--model=${model}`;
      return next;
    }
  }

  return [...next, "--model", model];
}

function normalizeModelArgs(args: string[]): string[] {
  let lastModel: string | undefined;

  // First pass: find the last model value.
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "-m" || a === "--model") {
      const v = args[i + 1];
      if (typeof v === "string") lastModel = v;
      continue;
    }
    if (a.startsWith("--model=")) {
      lastModel = a.slice("--model=".length);
    }
  }

  // Second pass: drop all model flags.
  const filtered: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "-m" || a === "--model") {
      i++; // skip value
      continue;
    }
    if (a.startsWith("--model=")) {
      continue;
    }
    filtered.push(a);
  }

  if (lastModel) return [...filtered, "--model", lastModel];
  return filtered;
}

function getFallbackModels(): string[] {
  const enabled = parseBoolean(process.env.GEMINI_CLI_ENABLE_FALLBACK, true);
  if (!enabled) return [];

  const fromEnv = process.env.GEMINI_CLI_FALLBACK_MODELS;
  if (fromEnv) {
    return parseJsonStringArray(fromEnv, "GEMINI_CLI_FALLBACK_MODELS");
  }

  // Conservative defaults based on Gemini CLI documented options.
  return ["gemini-2.5-pro", "gemini-3-flash-preview", "gemini-2.5-flash", "gemini-2.5-flash-lite"];
}

function safeJsonParse(value: string): unknown | undefined {
  if (!value) return undefined;
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

function parsePositiveInt(value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.floor(n);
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

  const timeoutMs =
    options.timeoutMs ?? parsePositiveInt(process.env.GEMINI_CLI_TIMEOUT_MS, 120_000);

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
    return {
      isError: true,
      stdout: "",
      stderr: "",
      text: `Unsupported GEMINI_CLI_PROMPT_MODE: ${mode}`,
    };
  }

  return await new Promise((resolve) => {
    let finished = false;
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];

    let timeoutId: NodeJS.Timeout | undefined;

    const eagerCapacityFail = parseBoolean(process.env.GEMINI_CLI_EAGER_CAPACITY_FAIL, true);

    const child = spawn(command, finalArgs, {
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...process.env,
        // Encourage plain output; don't override if the user already set it.
        NO_COLOR: process.env.NO_COLOR ?? "1",
      },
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
      if (parsed && typeof parsed === "object" && parsed !== null) {
        const maybeResponse = (parsed as { response?: unknown }).response;
        const maybeError = (parsed as { error?: unknown }).error;
        if (typeof maybeResponse === "string") {
          stdout = maybeResponse.trim();
        }

        if (typeof (parsed as any)?.stats?.models === "object" && (parsed as any).stats.models) {
          const keys = Object.keys((parsed as any).stats.models);
          modelUsed = keys.length > 0 ? keys[0] : undefined;
        }

        if (maybeError !== undefined) {
          baseIsError = true;
        }
      }

      const isError = baseIsError || (stdout.length === 0 && stderr.length > 0);

      const parts: string[] = [];
      if (prefix?.trim()) parts.push(prefix.trim());
      if (!isError) {
        if (stdout) parts.push(stdout);
        else if (stderr) parts.push(stderr);
      } else {
        if (stderr) parts.push(stderr);
        else if (stdoutRaw) parts.push(stdoutRaw);
        else parts.push("(no output)");
      }
      if (parts.length === 0) parts.push("(no output)");

      resolve({
        isError,
        stdout: isError ? "" : stdout,
        stderr,
        text: parts.join("\n\n"),
        modelUsed,
      });
    };

    child.on("error", (err: NodeJS.ErrnoException) => {
      const message =
        err?.code === "ENOENT"
          ? `Gemini CLI not found. Ensure \`${command}\` is on PATH or set GEMINI_CLI_COMMAND.`
          : `Failed to start Gemini CLI: ${err?.message ?? String(err)}`;
      finish(true, message);
    });

    child.stdout?.on("data", (d: Buffer) => stdoutChunks.push(d));
    child.stderr?.on("data", (d: Buffer) => {
      stderrChunks.push(d);

      if (!eagerCapacityFail || finished) return;

      const chunk = d.toString("utf8");
      if (!looksLikeCapacityOrQuotaFailure("", chunk)) return;

      // The CLI will often backoff + retry for a long time. In headless MCP usage,
      // it's usually better to abort quickly and allow callers to fallback.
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
      clearTimeout(timeoutId);

      if (signal) {
        finish(true, `Gemini CLI terminated with signal ${signal}.`);
        return;
      }

      if (code === 0) {
        finish(false);
        return;
      }

      const exitInfo = code === null ? "unknown" : String(code);
      finish(true, `Gemini CLI exited with code ${exitInfo}.`);
    });

    if (stdinPayload !== undefined) {
      child.stdin?.write(stdinPayload);
    }
    child.stdin?.end();
  });
}

async function runGeminiWithFallback(options: {
  prompt: string;
  args?: string[];
  timeoutMs?: number;
}): Promise<GeminiRunResult> {
  const primaryArgs = options.args ?? [];
  const primary = await runGeminiOnce(options);
  if (!primary.isError) return primary;

  if (!looksLikeCapacityOrQuotaFailure(primary.text, primary.stderr)) {
    return primary;
  }

  const fallbacks = getFallbackModels();
  const seen = new Set<string>();
  for (const m of fallbacks) {
    if (!m || seen.has(m)) continue;
    seen.add(m);

    const nextArgs = withModelArg(primaryArgs, m);
    const res = await runGeminiOnce({ ...options, args: nextArgs });
    if (!res.isError) return res;
  }

  return primary;
}

const server = new McpServer(
  {
    name: "gemini-cli",
    version: "0.1.0",
  },
  {
    // No special options; stdio transport handles lifecycle.
  },
);

const SessionIdSchema = z.string().min(1);
const CliArgsSchema = z.array(z.string());

const SessionCreateOutputSchema = z.object({
  sessionId: z.string(),
  createdAt: z.string(),
});

const SessionSendOutputSchema = z.object({
  sessionId: z.string(),
  reply: z.string(),
  updatedAt: z.string(),
});

const SessionGetOutputSchema = z.object({
  sessionId: z.string(),
  createdAt: z.string(),
  updatedAt: z.string(),
  system: z.string().nullable(),
  cliArgs: z.array(z.string()),
  messages: z.array(
    z.object({
      role: z.enum(["user", "assistant"]),
      content: z.string(),
      createdAt: z.string(),
    }),
  ),
});

const SessionResetOutputSchema = z.object({
  sessionId: z.string(),
  clearedMessages: z.number().int().nonnegative(),
  updatedAt: z.string(),
});

const SessionDeleteOutputSchema = z.object({
  sessionId: z.string(),
  deleted: z.boolean(),
});

server.registerTool(
  "session.create",
  {
    title: "Gemini CLI: Create Session",
    description:
      "Creates a server-side chat session for multi-turn back-and-forth with Gemini.",
    inputSchema: {
      system: z.string().min(1).optional(),
      cliArgs: CliArgsSchema.optional(),
    },
    outputSchema: SessionCreateOutputSchema,
  },
  async ({ system, cliArgs }) => {
    const id = randomUUID();
    const createdAt = nowIso();

    const session: Session = {
      id,
      createdAt,
      updatedAt: createdAt,
      system: system?.trim(),
      cliArgs: cliArgs ?? [],
      messages: [],
      chain: Promise.resolve(),
    };

    sessions.set(id, session);

    return {
      structuredContent: {
        sessionId: id,
        createdAt,
      },
      content: [{ type: "text", text: id }],
    };
  },
);

server.registerTool(
  "session.send",
  {
    title: "Gemini CLI: Send Message",
    description:
      "Appends a user message to a session, asks Gemini for the next assistant reply, stores it, and returns the reply.",
    inputSchema: {
      sessionId: SessionIdSchema,
      message: z.string().min(1),
      timeoutMs: z.number().int().positive().optional(),
      cliArgs: CliArgsSchema.optional(),
    },
    outputSchema: SessionSendOutputSchema,
  },
  async ({ sessionId, message, timeoutMs, cliArgs }) => {
    const session = sessions.get(sessionId);
    if (!session) {
      return {
        isError: true,
        content: [{ type: "text", text: `Unknown sessionId: ${sessionId}` }],
      };
    }

    return await enqueueSession(session, async () => {
      const msg: ChatMessage = { role: "user", content: message, createdAt: nowIso() };
      session.messages.push(msg);

      const prompt = buildSessionPrompt(session);
      const combinedArgs = [...session.cliArgs, ...(cliArgs ?? [])];
      const result = await runGeminiWithFallback({ prompt, args: combinedArgs, timeoutMs });

      if (result.isError) {
        return {
          isError: true,
          content: [{ type: "text", text: result.text }],
        };
      }

      const replyText = cleanAssistantReply(result.stdout || result.text);
      const assistantMsg: ChatMessage = {
        role: "assistant",
        content: replyText,
        createdAt: nowIso(),
      };
      session.messages.push(assistantMsg);
      session.updatedAt = nowIso();

      return {
        structuredContent: {
          sessionId: session.id,
          reply: replyText,
          updatedAt: session.updatedAt,
        },
        content: [{ type: "text", text: replyText }],
      };
    });
  },
);

server.registerTool(
  "session.get",
  {
    title: "Gemini CLI: Get Session",
    description: "Returns the full transcript and configuration for a session.",
    inputSchema: {
      sessionId: SessionIdSchema,
    },
    outputSchema: SessionGetOutputSchema,
  },
  async ({ sessionId }) => {
    const session = sessions.get(sessionId);
    if (!session) {
      return {
        isError: true,
        content: [{ type: "text", text: `Unknown sessionId: ${sessionId}` }],
      };
    }

    return {
      structuredContent: {
        sessionId: session.id,
        createdAt: session.createdAt,
        updatedAt: session.updatedAt,
        system: session.system ?? null,
        cliArgs: session.cliArgs,
        messages: session.messages,
      },
      content: [
        {
          type: "text",
          text: `Session ${session.id} (${session.messages.length} messages)`,
        },
      ],
    };
  },
);

server.registerTool(
  "session.reset",
  {
    title: "Gemini CLI: Reset Session",
    description: "Clears the transcript for a session (keeps system + cliArgs).",
    inputSchema: {
      sessionId: SessionIdSchema,
    },
    outputSchema: SessionResetOutputSchema,
  },
  async ({ sessionId }) => {
    const session = sessions.get(sessionId);
    if (!session) {
      return {
        isError: true,
        content: [{ type: "text", text: `Unknown sessionId: ${sessionId}` }],
      };
    }

    const cleared = session.messages.length;
    session.messages = [];
    session.updatedAt = nowIso();

    return {
      structuredContent: {
        sessionId: session.id,
        clearedMessages: cleared,
        updatedAt: session.updatedAt,
      },
      content: [{ type: "text", text: `Cleared ${cleared} messages` }],
    };
  },
);

server.registerTool(
  "session.delete",
  {
    title: "Gemini CLI: Delete Session",
    description: "Deletes a session and its transcript.",
    inputSchema: {
      sessionId: SessionIdSchema,
    },
    outputSchema: SessionDeleteOutputSchema,
  },
  async ({ sessionId }) => {
    const deleted = sessions.delete(sessionId);
    return {
      structuredContent: {
        sessionId,
        deleted,
      },
      content: [{ type: "text", text: deleted ? "deleted" : "not found" }],
    };
  },
);

server.registerTool(
  "ask",
  {
    title: "Gemini CLI: Ask",
    description:
      "Runs a one-shot prompt using the local `gemini` CLI and returns the stdout text.",
    inputSchema: {
      prompt: z.string().min(1),
      args: z.array(z.string()).optional(),
      timeoutMs: z.number().int().positive().optional(),
    },
  },
  async ({ prompt, args, timeoutMs }) => {
    const result = await runGeminiWithFallback({ prompt, args, timeoutMs });

    return {
      isError: result.isError,
      content: [{ type: "text", text: result.text }],
    };
  },
);

await server.connect(new StdioServerTransport());
