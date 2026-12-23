import { readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const src = fileURLToPath(new URL("../", import.meta.url));

// Norton 360's behaviour shield flagged powershell.exe started with process-killing command text (Get-CimInstance
// Win32_Process + Stop-Process -Force); its file shield reads script files.
const NOT_SHIPPED = /\.(test|fixture)\.\w+$|[Tt]est(Utils|Fixtures?)\.ts$|__fixtures__/;
const sourcesIn = (folder: string) =>
  readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((each) => each.isFile() && /\.(ts|mjs|ps1)$/.test(each.name))
    .map((each) => join(each.parentPath, each.name))
    .filter((file) => !NOT_SHIPPED.test(file));

const code = (file: string) =>
  readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => !/^\s*(\/\/|#|\*|\/\*)/.test(line))
    .join("\n");

describe("what every package starts on Windows", () => {
  const packages = join(src, "..", "..");
  const all = ["cli", "core", "engine", "parsers", "producer", "studio-server"].flatMap((name) =>
    sourcesIn(join(packages, name, "src")).map(
      (file) => [relative(packages, file).replaceAll("\\", "/"), code(file)] as const,
    ),
  );
  const filesWith = (pattern: RegExp) =>
    all.filter(([, text]) => pattern.test(text)).map(([file]) => file);

  it("is never code passed to Node as text", () => {
    // Both return before the spawn on Windows (client.test.ts, childReaper.ts).
    expect(filesWith(/process\.execPath,\s*\[\s*["'`](?:-e|--eval|-p|--print)["'`]/)).toEqual([
      "cli/src/telemetry/transport.ts",
      "cli/src/utils/childReaper.ts",
    ]);
  });

  it("passes PowerShell command text or an execution policy only in the two files left", () => {
    expect(filesWith(/["'`]-(?:Command|EncodedCommand|ExecutionPolicy)["'`]/i)).toEqual([
      "studio-server/src/helpers/windowsReadLock.ts",
      "studio-server/src/history/windowsProcessCreation.ts",
    ]);
  });
});
