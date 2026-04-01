import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";

import {
  beginOperation,
  canonicalMessages,
  commitOperation,
  createSession,
  deleteSessionFromDir,
  failOperation,
  fromStoredSession,
  getCommittedOperationResult,
  loadAllSessionsFromDir,
  saveSessionToDir,
  type ChatMessage,
  type Session,
  type SessionMode,
  type StoredSession,
  toStoredSession,
} from "./state.js";

export type GeminiRunResult = {
  isError: boolean;
  stdout: string;
  stderr: string;
  text: string;
  modelUsed?: string;
};

export type RunGemini = (options: {
  prompt: string;
  args?: string[];
  timeoutMs?: number;
}) => Promise<GeminiRunResult>;

type AppOptions = {
  runGemini: RunGemini;
  persist?: boolean;
  storageDir?: string;
  sessionTtlMs?: number;
  cleanupIntervalMs?: number;
  tokenSoftLimit?: number;
  tokenWarnRatio?: number;
};

type MutateInput = {
  sessionId: string;
  idempotencyKey: string;
  expectedVersion?: number;
};

function nowIso(): string {
  return new Date().toISOString();
}

function cleanAssistantReply(text: string): string {
  return text.replace(/^\s*(assistant|gemini)\s*:\s*/i, "").trim();
}

function enqueueSession<T>(session: Session, task: () => Promise<T>): Promise<T> {
  const next = session.chain.then(task, task) as Promise<T>;
  session.chain = next.then(
    () => undefined,
    () => undefined,
  );
  return next;
}

function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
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

function withModelArg(args: string[], model: string): string[] {
  return normalizeModelArgs([...args, "--model", model]);
}

function formatMessage(message: ChatMessage): string {
  const roleLabel = message.role === "user" ? "User" : "Assistant";
  const participant = message.participant ? ` (${message.participant})` : "";
  return `${roleLabel}${participant}: ${message.content.trim()}`;
}

function buildChatPrompt(session: Session, newUserMessage?: string): string {
  const lines = [
    "You are Gemini. Continue the conversation below.",
    "Reply with only the assistant message text (no role labels).",
  ];

  if (session.system?.trim()) {
    lines.push("", "System instruction:", session.system.trim());
  }

  if (session.summary?.content) {
    lines.push("", "Conversation summary:", session.summary.content.trim());
  }

  lines.push("", "Conversation:");
  for (const message of canonicalMessages(session)) {
    lines.push(formatMessage(message));
  }
  if (newUserMessage) {
    lines.push(`User: ${newUserMessage.trim()}`);
  }
  lines.push("", "Assistant:");
  return lines.join("\n");
}

function buildDebatePrompt(session: Session, opponentArgument?: string, objective = false): string {
  const debate = session.debate;
  if (!debate) {
    throw new Error("Debate state is missing");
  }

  const lines = objective
    ? [
        "Provide an objective summary of the debate.",
        "Identify key arguments from both sides without declaring a winner.",
      ]
    : [
        "You are Gemini participating in a structured debate.",
        `Defend this position: ${debate.geminiPosition}`,
        `Opposing position: ${debate.opponentPosition}`,
        "Reply with only Gemini's next argument, no role labels.",
      ];

  lines.push("", `Topic: ${debate.topic}`);
  if (debate.rules?.trim()) {
    lines.push(`Rules: ${debate.rules.trim()}`);
  }
  lines.push(`First speaker: ${debate.firstSpeaker}`);
  lines.push("", "Debate transcript:");
  for (const message of canonicalMessages(session)) {
    lines.push(formatMessage(message));
  }
  if (opponentArgument) {
    lines.push(`User (opponent): ${opponentArgument.trim()}`);
  }
  lines.push("", objective ? "Objective summary:" : "Assistant (gemini):");
  return lines.join("\n");
}

function getDefaultStorageDir(): string {
  return join(homedir(), ".gemini-cli-mcp", "sessions");
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function sessionSnapshot(session: Session): StoredSession {
  return toStoredSession(clone(session));
}

export function createApp(options: AppOptions) {
  const sessions = new Map<string, Session>();
  const persist = options.persist ?? true;
  const storageDir = options.storageDir ?? process.env.GEMINI_MCP_STORAGE_DIR ?? getDefaultStorageDir();
  const sessionTtlMs = options.sessionTtlMs ?? Number(process.env.GEMINI_MCP_SESSION_TTL_MS ?? 86_400_000);
  const cleanupIntervalMs = options.cleanupIntervalMs ?? Number(process.env.GEMINI_MCP_CLEANUP_INTERVAL_MS ?? 300_000);
  const tokenSoftLimit = options.tokenSoftLimit ?? Number(process.env.GEMINI_MCP_TOKEN_SOFT_LIMIT ?? 24000);
  const tokenWarnRatio = options.tokenWarnRatio ?? Number(process.env.GEMINI_MCP_TOKEN_WARN_RATIO ?? 0.8);
  const lockPath = join(storageDir, ".lock");

  let cleanupTimer: NodeJS.Timeout | undefined;

  async function acquireStorageLock(): Promise<void> {
    const payload = JSON.stringify({ pid: process.pid, createdAt: nowIso() });

    try {
      await writeFile(lockPath, payload, { encoding: "utf8", flag: "wx" });
      return;
    } catch (error) {
      const code = error instanceof Error && "code" in error ? error.code : undefined;
      if (code !== "EEXIST") throw error;
    }

    try {
      const raw = await readFile(lockPath, "utf8");
      const parsed = JSON.parse(raw) as { pid?: number };
      if (typeof parsed.pid === "number") {
        let pidIsAlive = true;
        try {
          process.kill(parsed.pid, 0);
        } catch (error) {
          const code = error instanceof Error && "code" in error ? error.code : undefined;
          if (code === "ESRCH") pidIsAlive = false;
          else if (code) throw error;
        }
        if (pidIsAlive) {
          throw new Error(`Storage directory is already in use by PID ${parsed.pid}.`);
        }
      }
    } catch (error) {
      const code = error instanceof Error && "code" in error ? error.code : undefined;
      if (code === "ENOENT") {
        // continue and recreate
      } else if (error instanceof Error && /already in use/.test(error.message)) {
        throw error;
      } else if (code) {
        throw error;
      }
    }

    await rm(lockPath, { force: true });
    await writeFile(lockPath, payload, { encoding: "utf8", flag: "wx" });
  }

  async function releaseStorageLock(): Promise<void> {
    if (!persist) return;
    await rm(lockPath, { force: true });
  }

  async function save(session: Session): Promise<void> {
    if (!persist) return;
    await saveSessionToDir(storageDir, session);
  }

  async function removePersisted(sessionId: string): Promise<void> {
    if (!persist) return;
    await deleteSessionFromDir(storageDir, sessionId);
  }

  function attachWarnings(session: Session, prompt: string): void {
    const estimate = estimateTokens(prompt);
    session.tokenEstimate = estimate;
    session.warnings = [];
    if (estimate >= tokenSoftLimit * tokenWarnRatio) {
      session.warnings.push(
        `Estimated prompt tokens ${estimate} are approaching the soft limit ${tokenSoftLimit}. Use session.summarize if needed.`,
      );
    }
  }

  function getSessionOrThrow(sessionId: string): Session {
    const session = sessions.get(sessionId);
    if (!session) {
      throw new Error(`Unknown sessionId: ${sessionId}`);
    }
    return session;
  }

  function nextExpiry(): string {
    return new Date(Date.now() + sessionTtlMs).toISOString();
  }

  async function initialize(): Promise<void> {
    if (!persist) return;
    await mkdir(storageDir, { recursive: true });
    await acquireStorageLock();
    const loaded = await loadAllSessionsFromDir(storageDir);
    for (const session of loaded) {
      sessions.set(session.id, fromStoredSession(clone(session)));
    }
  }

  function startCleanupTimer(): void {
    if (cleanupTimer) clearInterval(cleanupTimer);
    cleanupTimer?.unref?.();
    cleanupTimer = setInterval(async () => {
      const now = Date.now();
      for (const session of sessions.values()) {
        if (!session.expiresAt) continue;
        if (Date.parse(session.expiresAt) > now) continue;
        sessions.delete(session.id);
        await removePersisted(session.id);
      }
    }, cleanupIntervalMs);
    cleanupTimer.unref?.();
  }

  async function createSessionRecord(input: {
    system?: string;
    cliArgs?: string[];
    participants?: string[];
    mode?: SessionMode;
    debate?: Session["debate"];
  }): Promise<{ sessionId: string; createdAt: string }> {
    const session = createSession({
      system: input.system,
      cliArgs: normalizeModelArgs(input.cliArgs ?? []),
      participants: input.participants,
      mode: input.mode,
      debate: input.debate,
      expiresAt: nextExpiry(),
    });
    sessions.set(session.id, session);
    await save(session);
    return { sessionId: session.id, createdAt: session.createdAt };
  }

  async function mutate<T>(session: Session, input: MutateInput & { tool: string }, task: () => Promise<T>): Promise<T> {
    return enqueueSession(session, async () => {
      const start = beginOperation(session, input);
      if (start.kind === "replay") {
        return start.result as T;
      }
      if (start.kind === "conflict") {
        throw new Error(start.message);
      }

      try {
        const result = await task();
        commitOperation(session, input.idempotencyKey, result);
        session.expiresAt = nextExpiry();
        await save(session);
        return result;
      } catch (error) {
        failOperation(session, input.idempotencyKey, error instanceof Error ? error.message : String(error));
        await save(session);
        throw error;
      }
    });
  }

  return {
    initialize,
    startCleanupTimer,
    stopCleanupTimer(): void {
      if (cleanupTimer) clearInterval(cleanupTimer);
      cleanupTimer = undefined;
      void releaseStorageLock();
    },
    estimateTokens,
    async createSession(input: { system?: string; cliArgs?: string[]; participants?: string[] }) {
      return createSessionRecord(input);
    },
    async getSession(input: { sessionId: string }): Promise<StoredSession> {
      return sessionSnapshot(getSessionOrThrow(input.sessionId));
    },
    async listSessions(): Promise<Array<{ sessionId: string; createdAt: string; updatedAt: string; mode: SessionMode; messageCount: number; system?: string }>> {
      return [...sessions.values()].map((session) => ({
        sessionId: session.id,
        createdAt: session.createdAt,
        updatedAt: session.updatedAt,
        mode: session.mode,
        messageCount: session.messages.length,
        system: session.system,
      }));
    },
    async sendMessage(input: MutateInput & { message: string; timeoutMs?: number; cliArgs?: string[] }) {
      const session = getSessionOrThrow(input.sessionId);
      if (session.mode === "debate" && session.debate?.status === "active") {
        throw new Error("Use debate.argue for active debate sessions.");
      }

      return mutate(session, { ...input, tool: "session.send" }, async () => {
        const prompt = buildChatPrompt(session, input.message);
        attachWarnings(session, prompt);
        const result = await options.runGemini({
          prompt,
          timeoutMs: input.timeoutMs,
          args: normalizeModelArgs([...(session.cliArgs ?? []), ...(input.cliArgs ?? [])]),
        });
        if (result.isError) {
          throw new Error(result.text);
        }

        const reply = cleanAssistantReply(result.stdout || result.text);
        const createdAt = nowIso();
        session.messages.push(
          { role: "user", content: input.message, createdAt, participant: "user", canonical: true },
          {
            role: "assistant",
            content: reply,
            createdAt: nowIso(),
            participant: "gemini",
            canonical: true,
          },
        );
        session.updatedAt = nowIso();
        return { sessionId: session.id, reply, updatedAt: session.updatedAt, warnings: session.warnings ?? [] };
      });
    },
    async addMessage(input: MutateInput & { role: "user" | "assistant"; participant?: string; content: string; canonical?: boolean }) {
      const session = getSessionOrThrow(input.sessionId);
      if (session.mode === "debate" && session.debate?.status === "active" && input.canonical !== false) {
        throw new Error("Canonical writes are locked during active debates.");
      }

      return mutate(session, { ...input, tool: "session.addMessage" }, async () => {
        session.messages.push({
          role: input.role,
          participant: input.participant,
          content: input.content,
          createdAt: nowIso(),
          canonical: input.canonical !== false,
        });
        session.updatedAt = nowIso();
        return { sessionId: session.id, added: true, updatedAt: session.updatedAt };
      });
    },
    async summarizeSession(input: MutateInput & { timeoutMs?: number }) {
      const session = getSessionOrThrow(input.sessionId);
      return mutate(session, { ...input, tool: "session.summarize" }, async () => {
        const prompt = `${buildChatPrompt(session)}\n\nSummarize the canonical conversation above in a compact paragraph.`;
        const result = await options.runGemini({ prompt, timeoutMs: input.timeoutMs, args: session.cliArgs });
        if (result.isError) {
          throw new Error(result.text);
        }

        const summary = cleanAssistantReply(result.stdout || result.text);
        session.summary = { content: summary, createdAt: nowIso(), sourceVersion: session.version };
        session.updatedAt = nowIso();
        return { sessionId: session.id, summary, updatedAt: session.updatedAt };
      });
    },
    async forkSession(input: { sessionId: string; system?: string }) {
      const source = getSessionOrThrow(input.sessionId);
      const fork = createSession({
        system: input.system ?? source.system,
        cliArgs: [...source.cliArgs],
        participants: source.participants ? [...source.participants] : undefined,
        mode: source.mode,
        debate: source.debate ? clone(source.debate) : undefined,
        expiresAt: nextExpiry(),
      });
      fork.messages = clone(source.messages);
      fork.summary = source.summary ? clone(source.summary) : undefined;
      fork.tokenEstimate = source.tokenEstimate;
      fork.warnings = clone(source.warnings ?? []);
      sessions.set(fork.id, fork);
      await save(fork);
      return { sessionId: fork.id, createdAt: fork.createdAt, copiedMessages: fork.messages.length };
    },
    async setSessionModel(input: MutateInput & { model: string }) {
      const session = getSessionOrThrow(input.sessionId);
      return mutate(session, { ...input, tool: "session.setModel" }, async () => {
        session.cliArgs = withModelArg(session.cliArgs, input.model);
        session.updatedAt = nowIso();
        return { sessionId: session.id, cliArgs: [...session.cliArgs], updatedAt: session.updatedAt };
      });
    },
    async resetSession(input: MutateInput) {
      const session = getSessionOrThrow(input.sessionId);
      if (session.mode === "debate" && session.debate?.status === "active") {
        throw new Error("Active debates cannot be reset. Conclude the debate first.");
      }

      return mutate(session, { ...input, tool: "session.reset" }, async () => {
        const clearedMessages = session.messages.length;
        session.messages = [];
        session.summary = undefined;
        session.warnings = [];
        session.updatedAt = nowIso();
        return { sessionId: session.id, clearedMessages, updatedAt: session.updatedAt };
      });
    },
    async deleteSession(input: { sessionId: string }) {
      const exists = sessions.delete(input.sessionId);
      await removePersisted(input.sessionId);
      return { sessionId: input.sessionId, deleted: exists };
    },
    async getSessionStats(input: { sessionId: string }) {
      const session = getSessionOrThrow(input.sessionId);
      const canonical = canonicalMessages(session);
      return {
        sessionId: session.id,
        createdAt: session.createdAt,
        updatedAt: session.updatedAt,
        mode: session.mode,
        messageCount: session.messages.length,
        canonicalMessageCount: canonical.length,
        userMessages: session.messages.filter((message) => message.role === "user").length,
        assistantMessages: session.messages.filter((message) => message.role === "assistant").length,
        estimatedTokens: estimateTokens(JSON.stringify(canonical)),
        warnings: session.warnings ?? [],
      };
    },
    async exportSession(input: { sessionId: string; format: "json" | "markdown" | "text" }) {
      const session = getSessionOrThrow(input.sessionId);
      if (input.format === "json") {
        return { format: input.format, content: JSON.stringify(sessionSnapshot(session), null, 2) };
      }

      const lines: string[] = [];
      if (input.format === "markdown") {
        lines.push(`# Session ${session.id}`, "");
      } else {
        lines.push(`Session: ${session.id}`, "");
      }
      if (session.system) lines.push(`System: ${session.system}`, "");
      for (const message of session.messages) {
        lines.push(formatMessage(message), "");
      }
      return { format: input.format, content: lines.join("\n").trim() };
    },
    async combineSessions(input: { sessionIds: string[]; format: "json" | "markdown" | "text" }) {
      const selected = input.sessionIds.map((sessionId) => getSessionOrThrow(sessionId));
      if (input.format === "json") {
        return {
          format: input.format,
          content: JSON.stringify(
            {
              combined: true,
              semantic: false,
              sessions: selected.map((session) => ({
                sessionId: session.id,
                messages: session.messages,
              })),
            },
            null,
            2,
          ),
        };
      }

      const lines: string[] = ["Combined sessions (non-semantic archival composition)", ""];
      for (const session of selected) {
        lines.push(`Source Session: ${session.id}`);
        for (const message of session.messages) {
          lines.push(formatMessage(message));
        }
        lines.push("");
      }
      return { format: input.format, content: lines.join("\n").trim() };
    },
    async createDebate(input: {
      topic: string;
      geminiPosition: string;
      opponentPosition: string;
      rules?: string;
      maxTurns?: number;
      firstSpeaker: "gemini" | "opponent";
      maxArgumentChars?: number;
      enforceAlternatingTurns?: boolean;
    }) {
      return createSessionRecord({
        mode: "debate",
        debate: {
          topic: input.topic,
          geminiPosition: input.geminiPosition,
          opponentPosition: input.opponentPosition,
          rules: input.rules,
          maxTurns: input.maxTurns,
          currentTurn: 0,
          firstSpeaker: input.firstSpeaker,
          status: "active",
          openingDelivered: input.firstSpeaker === "opponent",
          maxArgumentChars: input.maxArgumentChars,
          enforceAlternatingTurns: input.enforceAlternatingTurns,
        },
        participants: ["gemini", "opponent"],
      });
    },
    async openDebate(input: MutateInput & { timeoutMs?: number }) {
      const session = getSessionOrThrow(input.sessionId);
      const debate = session.debate;
      if (session.mode !== "debate" || !debate) {
        throw new Error("This session is not a debate.");
      }
      if (debate.status !== "active") {
        throw new Error("This debate has concluded.");
      }
      if (debate.firstSpeaker !== "gemini") {
        throw new Error("Gemini opening turns are only valid when firstSpeaker is gemini.");
      }
      if (debate.openingDelivered) {
        throw new Error("Gemini opening argument has already been delivered.");
      }

      return mutate(session, { ...input, tool: "debate.opening" }, async () => {
        const prompt = buildDebatePrompt(session, undefined, false);
        attachWarnings(session, prompt);
        const result = await options.runGemini({ prompt, timeoutMs: input.timeoutMs, args: session.cliArgs });
        if (result.isError) {
          throw new Error(result.text);
        }

        const reply = cleanAssistantReply(result.stdout || result.text);
        session.messages.push({
          role: "assistant",
          participant: "gemini",
          content: reply,
          createdAt: nowIso(),
          canonical: true,
        });
        debate.openingDelivered = true;
        session.updatedAt = nowIso();
        return { sessionId: session.id, reply, status: debate.status, updatedAt: session.updatedAt };
      });
    },
    async argueDebate(input: MutateInput & { argument: string; timeoutMs?: number }) {
      const session = getSessionOrThrow(input.sessionId);
      const debate = session.debate;
      if (session.mode !== "debate" || !debate) {
        throw new Error("This session is not a debate.");
      }
      if (debate.status !== "active") {
        throw new Error("This debate has concluded.");
      }
      if (debate.firstSpeaker === "gemini" && !debate.openingDelivered) {
        throw new Error("Gemini must deliver the opening argument first.");
      }
      if (debate.maxArgumentChars && input.argument.length > debate.maxArgumentChars) {
        throw new Error(`Argument exceeds maxArgumentChars ${debate.maxArgumentChars}.`);
      }

      return mutate(session, { ...input, tool: "debate.argue" }, async () => {
        const prompt = buildDebatePrompt(session, input.argument, false);
        attachWarnings(session, prompt);
        const result = await options.runGemini({ prompt, timeoutMs: input.timeoutMs, args: session.cliArgs });
        if (result.isError) {
          throw new Error(result.text);
        }

        const reply = cleanAssistantReply(result.stdout || result.text);
        session.messages.push(
          {
            role: "user",
            participant: "opponent",
            content: input.argument,
            createdAt: nowIso(),
            canonical: true,
          },
          {
            role: "assistant",
            participant: "gemini",
            content: reply,
            createdAt: nowIso(),
            canonical: true,
          },
        );
        debate.currentTurn += 1;
        if (debate.maxTurns && debate.currentTurn >= debate.maxTurns) {
          debate.status = "concluded";
          debate.concludedReason = "max_turns";
          debate.concludedAt = nowIso();
        }
        session.updatedAt = nowIso();
        return {
          sessionId: session.id,
          reply,
          turn: debate.currentTurn,
          status: debate.status,
          remainingTurns: debate.maxTurns ? Math.max(debate.maxTurns - debate.currentTurn, 0) : null,
          updatedAt: session.updatedAt,
        };
      });
    },
    async summarizeDebate(input: MutateInput & { timeoutMs?: number }) {
      const session = getSessionOrThrow(input.sessionId);
      if (session.mode !== "debate" || !session.debate) {
        throw new Error("This session is not a debate.");
      }

      return mutate(session, { ...input, tool: "debate.summarize" }, async () => {
        const prompt = `${buildDebatePrompt(session, undefined, true)}\n\nProvide an objective summary.`;
        const result = await options.runGemini({ prompt, timeoutMs: input.timeoutMs, args: session.cliArgs });
        if (result.isError) {
          throw new Error(result.text);
        }

        const summary = cleanAssistantReply(result.stdout || result.text);
        session.summary = { content: summary, createdAt: nowIso(), sourceVersion: session.version };
        session.updatedAt = nowIso();
        return { sessionId: session.id, summary, updatedAt: session.updatedAt };
      });
    },
    async concludeDebate(
      input: MutateInput & { reason: "manual" | "max_turns" | "concession" | "timeout" },
    ) {
      const session = getSessionOrThrow(input.sessionId);
      const debate = session.debate;
      if (session.mode !== "debate" || !debate) {
        throw new Error("This session is not a debate.");
      }
      if (debate.status === "concluded") {
        const replay = getCommittedOperationResult(session, input.idempotencyKey);
        if (replay !== undefined) {
          return replay as {
            sessionId: string;
            status: "concluded";
            reason: "manual" | "max_turns" | "concession" | "timeout" | undefined;
            concludedAt: string | undefined;
            updatedAt: string;
          };
        }
        throw new Error("This debate has already concluded.");
      }

      return mutate(session, { ...input, tool: "debate.conclude" }, async () => {
        debate.status = "concluded";
        debate.concludedReason = input.reason;
        debate.concludedAt = nowIso();
        session.updatedAt = nowIso();
        return {
          sessionId: session.id,
          status: debate.status,
          reason: debate.concludedReason,
          concludedAt: debate.concludedAt,
          updatedAt: session.updatedAt,
        };
      });
    },
    async exportDebateContext(input: { sessionId: string; format: "json" | "markdown" | "text" }) {
      const session = getSessionOrThrow(input.sessionId);
      const debate = session.debate;
      if (session.mode !== "debate" || !debate) {
        throw new Error("This session is not a debate.");
      }

      const transcript = canonicalMessages(session);
      if (input.format === "json") {
        return {
          format: input.format,
          content: JSON.stringify(
            {
              topic: debate.topic,
              geminiPosition: debate.geminiPosition,
              opponentPosition: debate.opponentPosition,
              rules: debate.rules,
              fairness: {
                firstSpeaker: debate.firstSpeaker,
                maxArgumentChars: debate.maxArgumentChars,
                enforceAlternatingTurns: debate.enforceAlternatingTurns ?? false,
              },
              status: debate.status,
              concludedReason: debate.concludedReason,
              transcript,
            },
            null,
            2,
          ),
        };
      }

      const lines = [
        `Topic: ${debate.topic}`,
        `Gemini position: ${debate.geminiPosition}`,
        `Opponent position: ${debate.opponentPosition}`,
        `First speaker: ${debate.firstSpeaker}`,
        `Status: ${debate.status}`,
      ];
      if (debate.concludedReason) lines.push(`Concluded reason: ${debate.concludedReason}`);
      if (debate.rules) lines.push(`Rules: ${debate.rules}`);
      if (debate.maxArgumentChars) lines.push(`Max argument chars: ${debate.maxArgumentChars}`);
      lines.push("", "Canonical transcript:");
      for (const message of transcript) {
        lines.push(formatMessage(message));
      }
      return { format: input.format, content: lines.join("\n") };
    },
    async healthCheck() {
      const result = await options.runGemini({ prompt: "Say ok and nothing else." });
      if (result.isError) {
        return { status: "error" as const, error: result.text };
      }
      return { status: "ok" as const, response: cleanAssistantReply(result.stdout || result.text) };
    },
    getCommittedOperationResult(sessionId: string, idempotencyKey: string) {
      return getCommittedOperationResult(getSessionOrThrow(sessionId), idempotencyKey);
    },
  };
}
