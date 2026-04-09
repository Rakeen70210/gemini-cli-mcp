## Summary

Configure the local `gemini-cli-mcp` server so OpenCode can use it from any project on this machine. The chosen approach is a global npm install plus a user-level OpenCode MCP entry in `~/.config/opencode/opencode.json`.

## Goals

- Make the MCP server available to OpenCode in any project.
- Avoid depending on a fixed checkout path in OpenCode config.
- Keep the setup minimal and aligned with the repo's existing install pattern.

## Non-Goals

- Supporting remote MCP transport.
- Adding authentication for the local stdio server.
- Creating per-project OpenCode MCP configuration.

## Chosen Approach

Use `npm install -g .` from the repo root so the package's `bin` entry exposes the `gemini-cli-mcp` command globally. Then add a user-level `mcp.gemini-cli` entry in `~/.config/opencode/opencode.json` using OpenCode's local MCP format.

This is preferred over referencing `dist/index.js` by absolute path because it decouples the OpenCode config from the repository location while still running the same local stdio server.

## OpenCode Configuration

Add this top-level entry to `~/.config/opencode/opencode.json`:

```json
{
  "mcp": {
    "gemini-cli": {
      "type": "local",
      "enabled": true,
      "command": ["gemini-cli-mcp"],
      "environment": {
        "GEMINI_CLI_COMMAND": "gemini",
        "GEMINI_CLI_PROMPT_MODE": "flag",
        "GEMINI_CLI_PROMPT_FLAG": "--prompt",
        "GEMINI_CLI_ARGS": "[\"--output-format\",\"text\",\"--approval-mode\",\"plan\"]",
        "GEMINI_CLI_TIMEOUT_MS": "120000",
        "NO_COLOR": "1"
      },
      "timeout": 5000
    }
  }
}
```

If the `mcp` object already exists, merge this server into it instead of replacing existing entries.

## Data Flow

1. OpenCode starts the configured local MCP server by running `gemini-cli-mcp`.
2. The MCP server launches the local `gemini` CLI using the configured environment variables.
3. The server stores its session state in its configured storage directory, independent of the active project.

## Error Handling

- If `gemini-cli-mcp` is not on `PATH`, OpenCode will fail to start the MCP server.
- If `gemini` is not on `PATH`, the MCP server can start but Gemini-backed tool calls will fail.
- If `opencode.json` contains invalid JSON after editing, OpenCode will fail to load the user configuration.
- If OpenCode has an active session, it may need a restart or MCP reconnect before the new server appears.

## Validation

Run these checks after configuration:

1. `npm run build`
2. `npm install -g .`
3. `gemini-cli-mcp --help` or equivalent command resolution check
4. Confirm `~/.config/opencode/opencode.json` contains the `mcp.gemini-cli` entry
5. Restart or reconnect OpenCode MCP servers if needed and verify the server is available

## Trade-Offs

- Global install is simpler for daily use, but it must be re-run after local code changes if the global binary should reflect the latest build.
- A path-based config would avoid global npm state, but it would hardcode the repository location into user config.
- A wrapper script would offer more customization, but it adds an extra layer that is not needed for this setup.
