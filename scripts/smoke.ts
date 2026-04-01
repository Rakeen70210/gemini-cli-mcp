import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  StdioClientTransport,
  getDefaultEnvironment,
} from "@modelcontextprotocol/sdk/client/stdio.js";

function textContent(result: unknown): string | undefined {
  if (!result || typeof result !== "object" || !("content" in result)) return undefined;
  const content = (result as { content?: Array<{ type?: string; text?: string }> }).content;
  return content?.find((entry) => entry.type === "text")?.text;
}

try {
  const transport = new StdioClientTransport({
    command: "node",
    args: ["dist/index.js"],
    env: {
      ...getDefaultEnvironment(),
      GEMINI_CLI_COMMAND: process.env.GEMINI_CLI_COMMAND ?? "gemini",
      GEMINI_CLI_PROMPT_MODE: process.env.GEMINI_CLI_PROMPT_MODE ?? "flag",
      GEMINI_CLI_PROMPT_FLAG: process.env.GEMINI_CLI_PROMPT_FLAG ?? "--prompt",
      GEMINI_CLI_ARGS:
        process.env.GEMINI_CLI_ARGS ?? "[\"--output-format\",\"text\"]",
      GEMINI_CLI_TIMEOUT_MS: process.env.GEMINI_CLI_TIMEOUT_MS ?? "120000",
      NO_COLOR: process.env.NO_COLOR ?? "1",
    },
    stderr: "inherit",
  });

  const client = new Client({ name: "gemini-cli-mcp-smoke", version: "0.1.0" });

  await client.connect(transport);

  // One-shot
  const oneShot = await client.callTool({
    name: "ask",
    arguments: {
      prompt: "Say 'pong' and nothing else.",
    },
  });
  const oneShotText = textContent(oneShot);
  process.stdout.write(`ask => ${oneShotText ?? "(no text)"}\n`);

  // Session (multi-turn)
  const created = await client.callTool({
    name: "session.create",
    arguments: {
      system: "Always reply with exactly the single word 'pong'.",
    },
  });
  const sessionId = textContent(created)?.trim();
  if (!sessionId) {
    throw new Error("Failed to create session (no sessionId returned)");
  }

  const turn1 = await client.callTool({
    name: "session.send",
    arguments: {
      sessionId,
      message: "ping",
      idempotencyKey: "session-turn-1",
      expectedVersion: 1,
    },
  });
  const turn1Text = textContent(turn1);
  process.stdout.write(`session.send #1 => ${turn1Text ?? "(no text)"}\n`);

  const turn2 = await client.callTool({
    name: "session.send",
    arguments: {
      sessionId,
      message: "again",
      idempotencyKey: "session-turn-2",
      expectedVersion: 2,
    },
  });
  const turn2Text = textContent(turn2);
  process.stdout.write(`session.send #2 => ${turn2Text ?? "(no text)"}\n`);

  const session = await client.callTool({
    name: "session.get",
    arguments: { sessionId },
  });
  const sessionSummary = textContent(session);
  process.stdout.write(`session.get => ${sessionSummary ?? "(no text)"}\n`);

  const stats = await client.callTool({
    name: "session.stats",
    arguments: { sessionId },
  });
  const statsText = textContent(stats);
  process.stdout.write(`session.stats => ${statsText ?? "(no text)"}\n`);

  const debate = await client.callTool({
    name: "debate.create",
    arguments: {
      topic: "Should local MCP servers prefer explicit tool workflows?",
      geminiPosition: "Yes, explicit workflows improve reliability.",
      opponentPosition: "No, generic session tools are enough.",
      firstSpeaker: "opponent",
      maxTurns: 1,
    },
  });
  const debateSessionId = textContent(debate)?.trim();
  if (!debateSessionId) {
    throw new Error("Failed to create debate session (no sessionId returned)");
  }

  const debateTurn = await client.callTool({
    name: "debate.argue",
    arguments: {
      sessionId: debateSessionId,
      argument: "Generic tools are enough because LLMs can infer the structure.",
      idempotencyKey: "debate-turn-1",
      expectedVersion: 1,
    },
  });
  const debateTurnText = textContent(debateTurn);
  process.stdout.write(`debate.argue => ${debateTurnText ?? "(no text)"}\n`);

  const debateContext = await client.callTool({
    name: "debate.get_context",
    arguments: { sessionId: debateSessionId, format: "text" },
  });
  const debateContextText = textContent(debateContext);
  process.stdout.write(`debate.get_context => ${debateContextText ?? "(no text)"}\n`);

  await transport.close();
} catch (err) {
  const message = err instanceof Error ? err.stack ?? err.message : String(err);
  process.stderr.write(message + "\n");
  process.exit(1);
}
