import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const cliEntry = fileURLToPath(new URL("../cli.ts", import.meta.url));

it.each(["constructor", "__proto__", "toString"])(
  "docs rejects inherited topic %s as a usage error",
  (topic) => {
    const run = spawnSync("bun", ["run", cliEntry, "docs", topic], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 15_000,
      env: { ...process.env, CI: "1", CLAUDE_CODE_CHILD_SESSION: "1" },
    });
    expect(run.error).toBeUndefined();
    expect(run.signal).toBeNull();
    expect(run.status, run.stderr).toBe(2);
    expect(run.stdout + run.stderr).toContain(`Unknown topic: ${topic}`);
  },
);
