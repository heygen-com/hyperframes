import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";

const REPO = join(import.meta.dirname, "..", "..", "..");
const CALL = "rewriteAssetPath(";

/** Each `rewriteAssetPath(...)` call in `text`, up to its closing parenthesis. */
function calls(text: string): string[] {
  const found: string[] = [];
  for (let at = text.indexOf(CALL); at >= 0; at = text.indexOf(CALL, at + 1)) {
    let depth = 0;
    let end = at + CALL.length - 1;
    do depth += text[end] === "(" ? 1 : text[end] === ")" ? -1 : 0;
    while (depth > 0 && ++end < text.length);
    found.push(text.slice(at, end + 1));
  }
  return found;
}

// A scan of the repo through git: seconds when the machine is busy, so not the 5 s unit-test budget.
it(
  "leaves no rewriteAssetPath caller checking a sibling by its name as written",
  { timeout: 30_000 },
  () => {
    const files = execFileSync("git", ["grep", "-lF", CALL, "--", "packages/*/src/*"], {
      cwd: REPO,
      encoding: "utf8",
    })
      .split("\n")
      .filter((file) => /\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file));
    expect(files.length).toBeGreaterThan(0);
    const offenders = files.flatMap((file) =>
      calls(readFileSync(join(REPO, file), "utf8"))
        .filter((call) => call.includes("existsSync"))
        .map((call) => `${file}: ${call}`),
    );
    expect(offenders).toEqual([]);
  },
);
