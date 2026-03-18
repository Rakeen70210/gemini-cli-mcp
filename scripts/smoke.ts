import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import {
  StdioClientTransport,
  getDefaultEnvironment,
} from "@modelcontextprotocol/sdk/client/stdio.js";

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
  const oneShotText = oneShot.content.find((c) => c.type === "text")?.text;
  process.stdout.write(`ask => ${oneShotText ?? "(no text)"}\n`);

  // Session (multi-turn)
  const created = await client.callTool({
    name: "session.create",
    arguments: {
      system: "Always reply with exactly the single word 'pong'.",
    },
  });
  const sessionId = created.content.find((c) => c.type === "text")?.text?.trim();
  if (!sessionId) {
    throw new Error("Failed to create session (no sessionId returned)");
  }

  const turn1 = await client.callTool({
    name: "session.send",
    arguments: {
      sessionId,
      message: "ping",
    },
  });
  const turn1Text = turn1.content.find((c) => c.type === "text")?.text;
  process.stdout.write(`session.send #1 => ${turn1Text ?? "(no text)"}\n`);

  const turn2 = await client.callTool({
    name: "session.send",
    arguments: {
      sessionId,
      message: "again",
    },
  });
  const turn2Text = turn2.content.find((c) => c.type === "text")?.text;
  process.stdout.write(`session.send #2 => ${turn2Text ?? "(no text)"}\n`);

  const session = await client.callTool({
    name: "session.get",
    arguments: { sessionId },
  });
  const sessionSummary = session.content.find((c) => c.type === "text")?.text;
  process.stdout.write(`session.get => ${sessionSummary ?? "(no text)"}\n`);

  await transport.close();
} catch (err) {
  const message = err instanceof Error ? err.stack ?? err.message : String(err);
  process.stderr.write(message + "\n");
  process.exit(1);
}
