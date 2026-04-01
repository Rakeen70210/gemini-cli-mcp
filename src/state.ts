import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

export type SessionMode = "chat" | "debate";
export type ChatRole = "user" | "assistant";
export type OperationStatus = "started" | "committed" | "failed";

export type ChatMessage = {
  role: ChatRole;
  content: string;
  createdAt: string;
  participant?: string;
  canonical?: boolean;
};

export type SessionSummary = {
  content: string;
  createdAt: string;
  sourceVersion: number;
};

export type DebateState = {
  topic: string;
  geminiPosition: string;
  opponentPosition: string;
  rules?: string;
  maxTurns?: number;
  currentTurn: number;
  firstSpeaker: "gemini" | "opponent";
  status: "active" | "concluded";
  openingDelivered?: boolean;
  concludedReason?: "manual" | "max_turns" | "concession" | "timeout";
  concludedAt?: string;
  maxArgumentChars?: number;
  enforceAlternatingTurns?: boolean;
};

export type SessionOperation = {
  key: string;
  tool: string;
  expectedVersion: number;
  status: OperationStatus;
  createdAt: string;
  result?: unknown;
  error?: string;
};

export type Session = {
  id: string;
  createdAt: string;
  updatedAt: string;
  version: number;
  mode: SessionMode;
  system?: string;
  cliArgs: string[];
  messages: ChatMessage[];
  participants?: string[];
  summary?: SessionSummary;
  expiresAt?: string;
  tokenEstimate?: number;
  warnings?: string[];
  debate?: DebateState;
  operations: SessionOperation[];
  chain: Promise<unknown>;
};

export type StoredSession = Omit<Session, "chain">;

export type BeginOperationResult =
  | { kind: "started"; operation: SessionOperation }
  | { kind: "replay"; operation: SessionOperation; result: unknown }
  | { kind: "conflict"; message: string };

function findLatestOperation(session: Session, idempotencyKey: string): SessionOperation | undefined {
  for (let index = session.operations.length - 1; index >= 0; index -= 1) {
    const operation = session.operations[index];
    if (operation.key === idempotencyKey) return operation;
  }
  return undefined;
}

function findLatestCommittedOperation(session: Session, idempotencyKey: string): SessionOperation | undefined {
  for (let index = session.operations.length - 1; index >= 0; index -= 1) {
    const operation = session.operations[index];
    if (operation.key === idempotencyKey && operation.status === "committed") return operation;
  }
  return undefined;
}

function nowIso(): string {
  return new Date().toISOString();
}

export function createSession(input: {
  system?: string;
  cliArgs?: string[];
  participants?: string[];
  mode?: SessionMode;
  debate?: DebateState;
  expiresAt?: string;
}): Session {
  const createdAt = nowIso();
  return {
    id: randomUUID(),
    createdAt,
    updatedAt: createdAt,
    version: 1,
    mode: input.mode ?? "chat",
    system: input.system?.trim(),
    cliArgs: input.cliArgs ?? [],
    messages: [],
    participants: input.participants,
    summary: undefined,
    expiresAt: input.expiresAt,
    tokenEstimate: 0,
    warnings: [],
    debate: input.debate,
    operations: [],
    chain: Promise.resolve(),
  };
}

export function toStoredSession(session: Session): StoredSession {
  const { chain: _chain, ...stored } = session;
  return stored;
}

export function fromStoredSession(stored: StoredSession): Session {
  return {
    ...stored,
    warnings: stored.warnings ?? [],
    operations: stored.operations ?? [],
    chain: Promise.resolve(),
  };
}

async function ensureDir(dir: string): Promise<void> {
  await mkdir(dir, { recursive: true });
}

export async function saveSessionToDir(dir: string, session: Session): Promise<void> {
  await ensureDir(dir);

  const next = JSON.stringify(toStoredSession(session), null, 2);
  const target = join(dir, `${session.id}.json`);
  const temp = `${target}.tmp`;

  await writeFile(temp, next, "utf8");
  await rename(temp, target);
}

export async function loadSessionFromDir(dir: string, sessionId: string): Promise<Session | null> {
  const target = join(dir, `${sessionId}.json`);

  try {
    const raw = await readFile(target, "utf8");
    return fromStoredSession(JSON.parse(raw) as StoredSession);
  } catch (error) {
    if (isNotFoundError(error)) return null;
    throw error;
  }
}

export async function loadAllSessionsFromDir(dir: string): Promise<Session[]> {
  try {
    const { readdir } = await import("node:fs/promises");
    const entries = await readdir(dir, { withFileTypes: true });
    const sessions: Session[] = [];

    for (const entry of entries) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
      const session = await loadSessionFromDir(dir, entry.name.slice(0, -5));
      if (session) sessions.push(session);
    }

    return sessions;
  } catch (error) {
    if (isNotFoundError(error)) return [];
    throw error;
  }
}

export async function deleteSessionFromDir(dir: string, sessionId: string): Promise<void> {
  const target = join(dir, `${sessionId}.json`);
  const temp = `${target}.tmp`;
  await Promise.allSettled([rm(target), rm(temp)]);
}

function isNotFoundError(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function touchSession(session: Session): void {
  session.updatedAt = nowIso();
}

export function getCommittedOperationResult(session: Session, idempotencyKey: string): unknown {
  return findLatestCommittedOperation(session, idempotencyKey)?.result;
}

export function beginOperation(
  session: Session,
  input: { tool: string; idempotencyKey: string; expectedVersion?: number },
): BeginOperationResult {
  const existing = findLatestOperation(session, input.idempotencyKey);
  if (existing?.status === "committed") {
    return { kind: "replay", operation: existing, result: existing.result };
  }
  if (existing?.status === "started") {
    return { kind: "conflict", message: `Operation already in progress: ${input.idempotencyKey}` };
  }

  if (input.expectedVersion !== undefined && input.expectedVersion !== session.version) {
    return {
      kind: "conflict",
      message: `Version conflict: expected ${input.expectedVersion}, got ${session.version}`,
    };
  }

  const operation = existing ?? {
    key: input.idempotencyKey,
    tool: input.tool,
    expectedVersion: input.expectedVersion ?? session.version,
    status: "started" as const,
    createdAt: nowIso(),
  };
  operation.tool = input.tool;
  operation.expectedVersion = input.expectedVersion ?? session.version;
  operation.status = "started";
  operation.createdAt = nowIso();
  delete operation.result;
  delete operation.error;
  if (!existing) {
    session.operations.push(operation);
  }
  touchSession(session);
  return { kind: "started", operation };
}

export function commitOperation(session: Session, idempotencyKey: string, result: unknown): void {
  const operation = findLatestOperation(session, idempotencyKey);
  if (!operation) {
    throw new Error(`Unknown operation: ${idempotencyKey}`);
  }

  operation.status = "committed";
  operation.result = result;
  session.version += 1;
  touchSession(session);
}

export function failOperation(session: Session, idempotencyKey: string, error: string): void {
  const operation = findLatestOperation(session, idempotencyKey);
  if (!operation) {
    throw new Error(`Unknown operation: ${idempotencyKey}`);
  }

  operation.status = "failed";
  operation.error = error;
  touchSession(session);
}

export function canonicalMessages(session: Session): ChatMessage[] {
  return session.messages.filter((message) => message.canonical !== false);
}
