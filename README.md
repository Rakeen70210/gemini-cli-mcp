# gemini-cli-mcp

A local MCP server that shells out to a local **Gemini CLI** (`gemini`) and exposes durable chat and debate tools for other LLMs.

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

## Tools

The server provides these tools:

- `ask` - one-shot Gemini prompt
- `health_check` - verify the local Gemini CLI is responsive
- `session_create` - create a persistent local session
- `session_list` - list active sessions
- `session_get` - fetch full session state
- `session_send` - append a canonical user turn and get Gemini's reply
- `session_add_message` - inject a message without calling Gemini
- `session_summarize` - store a derived session summary without deleting history
- `session_fork` - copy a session into a new session
- `session_set_model` - update the session's Gemini model args
- `session_stats` - message counts and estimated token usage
- `session_export` - export transcript as `json`, `markdown`, or `text`
- `session_combine` - bundle multiple sessions into a non-semantic archival export
- `session_reset` - clear transcript and derived state
- `session_delete` - delete a session
- `debate_create` - create a structured debate session
- `debate_argue` - submit opponent argument, get Gemini rebuttal
- `debate_opening` - generate Gemini's opening argument when Gemini speaks first
- `debate_summarize` - request an objective debate summary
- `debate_get_context` - export judge-ready debate context
- `debate_conclude` - explicitly end a debate and record why it ended

## Sessions

Sessions are persisted to disk by default, so they survive MCP server restarts.

Basic flow:

1. Call `session_create`
2. Call `session_send` repeatedly with:

```json
{
  "sessionId": "...",
  "message": "ping",
  "idempotencyKey": "session-turn-1",
  "expectedVersion": 1
}
```

### Idempotency contract

All mutating turn-style tools use `idempotencyKey`.

- If the client times out, retry with the **same** `idempotencyKey`
- Replaying a committed operation returns the original result instead of duplicating transcript state
- `expectedVersion` protects against stale writes and out-of-order mutations

### Session mode rules

- Normal chat sessions use `session_send`
- Debate sessions use `debate_argue`
- `session_send` is rejected for active debates
- During an active debate, `session_add_message` may only be used for non-canonical notes

### Token estimates

`session_stats` returns token counts as a **rough estimate**, not an exact tokenizer value.

## Debates

Debates are typed sessions with:

- fixed topic
- explicit Gemini and opponent positions
- optional rules
- turn caps
- fairness metadata like `firstSpeaker`, `maxArgumentChars`, and alternating-turn enforcement

Basic flow:

1. Create the debate:

```json
{
  "topic": "Should AI be heavily regulated?",
  "geminiPosition": "Yes, strong regulation is necessary.",
  "opponentPosition": "No, self-regulation is enough.",
  "firstSpeaker": "opponent",
  "maxTurns": 4
}
```

2. Drive the debate with `debate_argue`:

```json
{
  "sessionId": "...",
  "argument": "Self-regulation moves faster than government policy.",
  "idempotencyKey": "debate-turn-1",
  "expectedVersion": 1
}
```

If the debate uses `"firstSpeaker": "gemini"`, call `debate_opening` first:

```json
{
  "sessionId": "...",
  "idempotencyKey": "debate-opening-1",
  "expectedVersion": 1
}
```

3. Export judge-ready context with `debate_get_context`

`debate_get_context` exports only canonical debate turns plus topic, positions, and fairness metadata. This is meant for an external judge model or a human reviewer.

To end a debate before `maxTurns`, call `debate_conclude`:

```json
{
  "sessionId": "...",
  "reason": "manual",
  "idempotencyKey": "debate-conclude-1",
  "expectedVersion": 2
}
```

## Persistence and cleanup

Sessions are stored one-file-per-session with atomic writes.

Environment variables:

- `GEMINI_MCP_PERSIST` - enable/disable persistence (default `true`)
- `GEMINI_MCP_STORAGE_DIR` - storage directory (default `~/.gemini-cli-mcp/sessions`)
- `GEMINI_MCP_SESSION_TTL_MS` - session expiry TTL
- `GEMINI_MCP_CLEANUP_INTERVAL_MS` - background cleanup interval
- `GEMINI_MCP_TOKEN_SOFT_LIMIT` - soft prompt token budget used for warnings
- `GEMINI_MCP_TOKEN_WARN_RATIO` - warning threshold ratio (default `0.8`)
- `GEMINI_MCP_MAX_RETRIES` - max transient retries before fallback
- `GEMINI_MCP_RETRY_BASE_MS` - base retry backoff in milliseconds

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

## Test

```sh
npm test
```

## Troubleshooting

- If you see "Gemini CLI not found": confirm `gemini --help` works in a regular terminal, or set `GEMINI_CLI_COMMAND` to the full path.
- If calls hang or the client times out: retry the same mutating request with the same `idempotencyKey`.
- If calls hang: your CLI may be interactive-only. Switch prompt mode or add any "non-interactive" flags your CLI supports.
- If you see repeated HTTP 429 / capacity errors: switch models (e.g. `gemini-2.5-pro` or `gemini-3-flash-preview`) or set `GEMINI_CLI_FALLBACK_MODELS`.
