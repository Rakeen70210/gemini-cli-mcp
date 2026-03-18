# gemini-cli-mcp

A minimal MCP (Model Context Protocol) server that shells out to a local **Gemini CLI** (`gemini`) and exposes it as a tool to VS Code Copilot Chat.

## Prereqs

- Node.js 18+ (you have this already)
- A working `gemini` CLI on your `PATH`

## Install

```sh
npm install
```

## Build

```sh
npm run build
```

## VS Code setup

This repo includes a workspace MCP config at `.vscode/mcp.json`.

- Open this folder in VS Code
- Ensure MCP servers are enabled in your VS Code build
- Reload the window (or restart MCP servers)

## Make it global (all VS Code workspaces)

To make this MCP server available in every VS Code workspace, add it to your **user profile** MCP configuration:

1. Build once:

```sh
npm install
npm run build
```

2. In VS Code, run **MCP: Open User Configuration** and add a server entry.

### Option A: Reference this repo by path

```json
{
  "servers": {
    "gemini-cli": {
      "type": "stdio",
      "command": "node",
      "args": ["${userHome}/gemini-cli-mcp/dist/index.js"],
      "env": {
        "GEMINI_CLI_COMMAND": "gemini",
        "GEMINI_CLI_PROMPT_MODE": "flag",
        "GEMINI_CLI_PROMPT_FLAG": "--prompt",
        "GEMINI_CLI_ARGS": "[\"--output-format\",\"text\",\"--approval-mode\",\"plan\"]",
        "GEMINI_CLI_TIMEOUT_MS": "120000",
        "NO_COLOR": "1"
      }
    }
  }
}
```

### Option B: Install globally, then configure by command name

From this repo folder:

```sh
npm run build
npm install -g .
```

Then use this in your user `mcp.json`:

```json
{
  "servers": {
    "gemini-cli": {
      "type": "stdio",
      "command": "gemini-cli-mcp",
      "env": {
        "GEMINI_CLI_COMMAND": "gemini",
        "GEMINI_CLI_PROMPT_MODE": "flag",
        "GEMINI_CLI_PROMPT_FLAG": "--prompt",
        "GEMINI_CLI_ARGS": "[\"--output-format\",\"text\",\"--approval-mode\",\"plan\"]",
        "GEMINI_CLI_TIMEOUT_MS": "120000",
        "NO_COLOR": "1"
      }
    }
  }
}
```

## Tool

The server provides these tools:

- `ask` — runs the Gemini CLI once and returns stdout
- `session.create` — create a server-side session (in-memory)
- `session.send` — add a user message, get Gemini’s next reply, and store both
- `session.get` — fetch full transcript/config for a session
- `session.reset` — clear transcript (keeps system + cliArgs)
- `session.delete` — delete a session

Inputs:
- `prompt` (string, required)
- `args` (string[], optional): extra CLI flags for this call
- `timeoutMs` (number, optional)

### Sessions (multi-turn)

Sessions are kept **in memory** by the MCP server process. If VS Code restarts the server, sessions are lost.

Basic flow:

1. Call `session.create` (optional `system`, optional `cliArgs` like `--model ...`)
2. Call `session.send` repeatedly with `{ sessionId, message }`

You can pass per-session Gemini CLI args at create time:

```json
{ "system": "Always reply with a single word.", "cliArgs": ["--model","gemini-3-flash-preview"] }
```

## Gemini CLI prompt modes

Different `gemini` CLIs accept prompts differently. Configure via env vars:

- `GEMINI_CLI_PROMPT_MODE`:
  - `flag` (default): appends `GEMINI_CLI_PROMPT_FLAG` and the prompt
  - `stdin`: sends the prompt on stdin
  - `positional`: appends the prompt as the last argument
- `GEMINI_CLI_PROMPT_FLAG` (default `--prompt`)

Base args can be set via:

- `GEMINI_CLI_ARGS` as a JSON array string, e.g.:

```json
["--output-format","text","--approval-mode","plan","--model","gemini-3-flash-preview"]
```

## Capacity errors (headless fallback)

Gemini CLI may retry with exponential backoff on HTTP 429 / capacity errors. In
headless MCP usage this can lead to long tool calls and timeouts.

This server supports a simple automatic fallback chain when the primary model
hits capacity/quota errors:

- `GEMINI_CLI_ENABLE_FALLBACK` (default: true)
- `GEMINI_CLI_FALLBACK_MODELS` (JSON string array) to override defaults
- `GEMINI_CLI_EAGER_CAPACITY_FAIL` (default: true) to abort quickly on capacity/quota errors

Default fallbacks:

```json
["gemini-2.5-pro","gemini-3-flash-preview","gemini-2.5-flash","gemini-2.5-flash-lite"]
```

## Troubleshooting

- If you see "Gemini CLI not found": confirm `gemini --help` works in a regular terminal, or set `GEMINI_CLI_COMMAND` to the full path.
- If calls hang: your CLI may be interactive-only. Switch prompt mode or add any "non-interactive" flags your CLI supports.
- If you see repeated HTTP 429 / capacity errors: switch models (e.g. `gemini-2.5-pro` or `gemini-3-flash-preview`) or set `GEMINI_CLI_FALLBACK_MODELS`.
