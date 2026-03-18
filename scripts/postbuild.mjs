import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

// Ensure our compiled entrypoint is executable on Unix so it can be used as an npm `bin`
// target and as a direct `command` in VS Code's mcp.json.
if (process.platform !== "win32") {
  const entryUrl = new URL("../dist/index.js", import.meta.url);
  const entryPath = fileURLToPath(entryUrl);

  if (existsSync(entryPath)) {
    const shebang = "#!/usr/bin/env node\n";
    const current = readFileSync(entryPath, "utf8");
    if (!current.startsWith("#!")) {
      writeFileSync(entryPath, shebang + current, "utf8");
    }
    chmodSync(entryPath, 0o755);
  }
}
