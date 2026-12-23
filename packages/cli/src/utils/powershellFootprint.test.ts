import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { processReadArgs } from "./windowsProcesses.js";

const src = fileURLToPath(new URL("../", import.meta.url));
const SCRIPT = join(src, "utils", "processes.ps1");

// Norton 360's behaviour shield flagged powershell.exe started with process-killing command text (Get-CimInstance
// Win32_Process + Stop-Process -Force); its file shield reads script files.
const NOT_SHIPPED = /\.(test|fixture)\.\w+$|[Tt]est(Utils|Fixtures?)\.ts$|__fixtures__/;
const sourcesIn = (folder: string) =>
  readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter((each) => each.isFile() && /\.(ts|mjs|ps1)$/.test(each.name))
    .map((each) => join(each.parentPath, each.name))
    .filter((file) => !NOT_SHIPPED.test(file));
const SHIPPED = sourcesIn(src);

const code = (file: string) =>
  readFileSync(file, "utf8")
    .split("\n")
    .filter((line) => !/^\s*(\/\/|#|\*|\/\*)/.test(line))
    .join("\n");

describe("the PowerShell the CLI starts on Windows", () => {
  it("is only ever the shipped processes.ps1, run as a file with plain arguments", () => {
    for (const args of [processReadArgs("table"), processReadArgs("identity", 42)]) {
      expect(args[args.indexOf("-File") + 1]).toBe(SCRIPT);
      expect(args.some((arg) => /^-(command|encodedcommand|ec)$/i.test(arg))).toBe(false);
    }
    expect(processReadArgs("identity", 42).slice(-2)).toEqual(["identity", "42"]);
    expect(existsSync(SCRIPT)).toBe(true);
    const copy = readFileSync(join(src, "..", "scripts", "build-copy.mjs"), "utf8");
    expect(copy).toContain("processes.ps1");
  });

  it("is started only with processReadArgs, so no flag or plain argument can carry command text", () => {
    let starts = 0;
    for (const file of SHIPPED) {
      const text = code(file);
      for (const start of text.matchAll(/["'`]powershell(?:\.exe)?["'`]\s*,\s*/gi)) {
        starts++;
        const args = text.slice(start.index + start[0].length);
        expect(args.startsWith("processReadArgs("), `${file}: ${args.slice(0, 60)}`).toBe(true);
      }
    }
    expect(starts).toBe(2);
  });

  it("is never given command text, and nothing outside processes.ps1 reads or ends processes through it", () => {
    expect(SHIPPED.length).toBeGreaterThan(100);
    for (const file of SHIPPED) {
      const text = code(file);
      expect(text, file).not.toMatch(
        /["'`]-(Command|EncodedCommand|ec)["'`]|FromBase64String|\[scriptblock\]::Create|Add-Type|Invoke-Expression|Stop-Process/i,
      );
      if (file !== SCRIPT) expect(text, file).not.toMatch(/Get-CimInstance|Win32_Process/);
    }
  });

  it("is started by the CLI itself only for the identity of a saved preview", () => {
    const starters = SHIPPED.filter((file) => code(file).includes("powershell.exe"));
    expect(starters.map((file) => relative(src, file).replaceAll("\\", "/")).sort()).toEqual([
      "utils/homeCliCommand.ts",
      "utils/orphanCleanup.ts",
    ]);
  });
});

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

  it("passes PowerShell command text or an execution policy only in the three files left", () => {
    expect(filesWith(/["'`]-(?:Command|EncodedCommand|ExecutionPolicy)["'`]/i)).toEqual([
      "cli/src/utils/windowsProcesses.ts",
      "studio-server/src/helpers/windowsReadLock.ts",
      "studio-server/src/history/windowsProcessCreation.ts",
    ]);
  });
});
