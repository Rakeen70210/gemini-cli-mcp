# OpenCode Global MCP Setup Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Install `gemini-cli-mcp` globally and register it in OpenCode user config so it is available from any project.

**Architecture:** Build the local package, install its CLI globally through npm, then merge a new `mcp.gemini-cli` local-server entry into `~/.config/opencode/opencode.json`. Verify both the command resolution and resulting config so OpenCode can launch the MCP server consistently.

**Tech Stack:** Node.js, npm, TypeScript build output, OpenCode user config JSON

---

### Task 1: Build And Install The MCP Server Globally

**Files:**
- Modify: `dist/index.js` via project build output
- Check: `package.json`

- [ ] **Step 1: Confirm the package exposes the global CLI name**

```json
{
  "bin": {
    "gemini-cli-mcp": "dist/index.js"
  }
}
```

- [ ] **Step 2: Build the project so the CLI target exists**

Run: `npm run build`
Expected: TypeScript compilation succeeds and `dist/index.js` exists.

- [ ] **Step 3: Install the package globally from this repo**

Run: `npm install -g .`
Expected: npm reports the package was added or updated globally without errors.

- [ ] **Step 4: Verify the global command resolves**

Run: `command -v gemini-cli-mcp`
Expected: prints the installed executable path.

### Task 2: Add The OpenCode User-Level MCP Entry

**Files:**
- Modify: `/home/rakeenhuq/.config/opencode/opencode.json`

- [ ] **Step 1: Read the existing top-level config structure**

```json
{
  "$schema": "https://opencode.ai/config.json",
  "model": "openai/gpt-5.4",
  "small_model": "openai/gpt-5.4-mini",
  "agent": {},
  "command": {}
}
```

- [ ] **Step 2: Merge in the new MCP server entry without changing unrelated settings**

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

- [ ] **Step 3: Preserve valid JSON formatting after the merge**

Run: `node -e "JSON.parse(require('fs').readFileSync('/home/rakeenhuq/.config/opencode/opencode.json','utf8')); console.log('ok')"`
Expected: prints `ok`.

### Task 3: Verify Runtime Prerequisites And User-Visible Availability

**Files:**
- Check: `/home/rakeenhuq/.config/opencode/opencode.json`

- [ ] **Step 1: Verify the Gemini CLI is available on PATH**

Run: `command -v gemini`
Expected: prints the installed Gemini CLI path.

- [ ] **Step 2: Verify the new OpenCode MCP entry is present**

Run: `node -e "const c=require('/home/rakeenhuq/.config/opencode/opencode.json'); console.log(JSON.stringify(c.mcp?.['gemini-cli'] ?? null, null, 2))"`
Expected: prints the configured `gemini-cli` MCP entry.

- [ ] **Step 3: Tell the user if OpenCode needs a restart or MCP reconnect**

```text
If OpenCode does not show the server immediately, restart OpenCode or reconnect MCP servers so it reloads ~/.config/opencode/opencode.json.
```
