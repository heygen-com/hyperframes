#!/usr/bin/env node
// Installs every skill from this checkout with the real skills CLI and fails when one is too big. The CLI
// copies the whole folder a SKILL.md (any case) sits in, so one beside other content brings all of it along.

import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const SKILLS_CLI = "skills@1.13.1";
const LIMIT_MB = 5;

const repo = join(import.meta.dirname, "..");
const project = mkdtempSync(join(tmpdir(), "skill-install-size-"));

const megabytes = (dir) =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .reduce((sum, entry) => sum + statSync(join(entry.parentPath, entry.name)).size, 0) / 1e6;

try {
  execFileSync(
    "npx",
    ["--yes", SKILLS_CLI, "add", repo, "--skill", "*", "--agent", "claude-code", "--copy", "--yes"],
    {
      cwd: project,
      env: { ...process.env, DISABLE_TELEMETRY: "1" },
      stdio: ["ignore", "ignore", "inherit"],
    },
  );
  const installed = join(project, ".claude", "skills");
  const sizes = readdirSync(installed).map((name) => ({
    name,
    mb: megabytes(join(installed, name)),
  }));
  for (const { name, mb } of sizes) {
    console.log(`${mb > LIMIT_MB ? "✗" : "✓"} ${name}: ${mb.toFixed(1)} MB`);
  }
  if (sizes.length === 0 || sizes.some(({ mb }) => mb > LIMIT_MB)) {
    console.error(
      `Every installed skill must stay under ${LIMIT_MB} MB, and at least one must install.`,
    );
    process.exitCode = 1;
  }
} finally {
  rmSync(project, { recursive: true, force: true });
}
