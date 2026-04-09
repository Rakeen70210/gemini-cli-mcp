import { strict as assert } from "node:assert";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import test from "node:test";

const toolNamePattern = /^[a-zA-Z0-9_-]+$/;

test("registered MCP tool names are compatible with Copilot tool name rules", async () => {
  const thisDir = dirname(fileURLToPath(import.meta.url));
  const indexPath = join(thisDir, "..", "src", "index.ts");
  const source = await readFile(indexPath, "utf8");
  const names = Array.from(source.matchAll(/server\.registerTool\(\s*"([^"]+)"/g), (match) => match[1]);

  assert.ok(names.length > 0, "Expected at least one registered tool");

  for (const name of names) {
    assert.match(name, toolNamePattern, `Invalid MCP tool name for Copilot compatibility: ${name}`);
  }
});
