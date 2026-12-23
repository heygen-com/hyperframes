import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");

// Each of these can start commands when an agent or editor opens the repo. Contributors keep their own,
// untracked; commit checks live in lefthook.yml, which runs them the same way for people and agents.
const AGENT_CONFIG = [
  ".claude/settings.json",
  ".codex",
  ".mcp.json",
  ".gemini",
  ".cursor",
  ".vscode",
];

test("the repo tracks no agent or editor config that can run commands", () => {
  const tracked = execFileSync("git", ["ls-files", "--", ...AGENT_CONFIG], {
    cwd: root,
    encoding: "utf8",
  });
  assert.equal(tracked, "", `tracked: ${tracked}`);
});
