import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { format } from "node:util";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { mockTelemetry } from "./cliDispatchTestUtils.js";

const cliEntry = join(dirname(fileURLToPath(import.meta.url)), "cli.ts");
const home = mkdtempSync(join(tmpdir(), "hf-unknown-command-"));
afterAll(() => rmSync(home, { recursive: true, force: true }));

interface Run {
  code: number | null;
  stdout: string;
  stderr: string;
}

const originalArgv = [...process.argv];
const originalExitCode = process.exitCode;
const eventNames = ["exit", "uncaughtException", "unhandledRejection"] as const;
const listeners = eventNames.map((event) => [event, process.listeners(event)] as const);
async function resetCli() {
  await vi.dynamicImportSettled();
  process.argv = [...originalArgv];
  process.exitCode = originalExitCode;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.resetModules();
  for (const [event, original] of listeners) {
    for (const listener of process.listeners(event)) {
      if (!original.includes(listener)) process.removeListener(event, listener);
    }
  }
}
afterEach(resetCli);

/** Runs the CLI's real dispatch in this process: a new CLI start per case timed out on Windows runners. */
async function runCli(args: string[], cwd = home): Promise<Run> {
  await resetCli();
  const out = { stdout: "", stderr: "" };
  const into = (key: keyof typeof out) => (chunk: unknown) => ((out[key] += String(chunk)), true);
  const line =
    (key: keyof typeof out) =>
    (...parts: unknown[]) =>
      void (out[key] += `${format(...parts)}\n`);
  let code: number | undefined;
  vi.spyOn(process, "exit").mockImplementation(((exit?: number) => {
    code ??= exit ?? 0;
  }) as never);
  vi.spyOn(process.stdout, "write").mockImplementation(into("stdout") as never);
  vi.spyOn(process.stderr, "write").mockImplementation(into("stderr") as never);
  vi.spyOn(console, "log").mockImplementation(line("stdout"));
  vi.spyOn(console, "error").mockImplementation(line("stderr"));
  vi.spyOn(console, "warn").mockImplementation(line("stderr"));
  vi.spyOn(process, "cwd").mockReturnValue(cwd);
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  vi.stubEnv("CI", "1");
  mockTelemetry();
  process.argv = ["node", "cli.ts", ...args];
  await import("./cli.js");
  await vi.dynamicImportSettled();
  return { code: code ?? Number(process.exitCode ?? 0), ...out };
}

// The first load of the CLI's module graph is slow on a cold Windows runner; pay it here, not in a test.
beforeAll(() => runCli(["ren"]), 120_000);

it("shows control characters in an unknown command word as visible text from a real CLI start", async () => {
  const run = await new Promise<Run>((resolve, reject) => {
    const child = spawn("bun", ["run", cliEntry, "ren\u001b[2Jdr\u202e"], {
      cwd: home,
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 120_000,
      env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home, CI: "1" },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    child.on("error", reject);
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
  expect(run.stderr).toContain("Unknown command: ren\\x1b[2Jdr\\u202e\n");
  expect(run.code).toBe(2);
  expect(run.stderr).not.toContain("\u001b");
  expect(run.stderr).not.toContain("\u202e");
}, 180_000);

it("shows control characters in an unknown command word as visible text", async () => {
  const word = await runCli(["ren\u001b[2Jdr\u202e"]);
  const file = await runCli(["cloud", "a\u001b[2Jb.html"]);
  const json = await runCli(["cloud", "a\u001b[2Jb.html", "--json"]);
  const lines = await runCli(["cloud", "a\nError: b.html"]);
  expect(word.stderr).toContain("Unknown command: ren\\x1b[2Jdr\\u202e\n");
  expect(file.stderr).toContain("'a\\x1b[2Jb.html' ");
  for (const run of [word, file]) {
    expect(run.code).toBe(2);
    expect(run.stderr).not.toContain("\u001b");
    expect(run.stderr).not.toContain("\u202e");
  }
  expect(JSON.parse(json.stdout).error.hint).not.toContain("\\x1b");
  expect(lines.stderr).toContain("Unknown command: a\\x0aError: b.html\n");
  expect(lines.stderr).toContain("'a\\x0aError: b.html' ");
  expect(lines.stderr.split("\n").filter((line) => line.startsWith("Error:"))).toEqual([]);
}, 60_000);

const startsALine = (run: Run, text: string) =>
  run.stderr.split("\n").filter((line) => line.startsWith(text));

it("keeps a usage failure that repeats a typed flag on one line", async () => {
  const run = await runCli(["info", "--x\nError: y"]);
  expect(run.stderr).toContain("--x\\x0aError: y");
  expect(startsALine(run, "Error:")).toEqual([]);
}, 60_000);

it("shows control characters in a project .env key name as visible text", async () => {
  const project = mkdtempSync(join(home, "env-"));
  writeFileSync(join(project, ".env"), "KEY\u001b[2J\u202e=1\n");
  const run = await runCli(["info"], project);
  expect(run.stderr).toContain(".env: ignoring KEY\\x1b[2J\\u202e ");
  expect(run.stderr).not.toContain("\u001b");
  expect(run.stderr).not.toContain("\u202e");
}, 60_000);

it("shows direction marks in the file name the measure shortcut repeats", async () => {
  const folder = mkdtempSync(join(home, "measure-"));
  writeFileSync(join(folder, "clip\u202e\u0085.mp4"), "");
  const run = await runCli(["measure", "clip\u202e\u0085.mp4"], folder);
  expect(run.stderr).toContain("running 'probe \"clip\\u202e\\x85.mp4\"'");
  expect(run.stderr).not.toContain("\u202e");
}, 60_000);

it("keeps a flag value that looks like the next option on one line", async () => {
  const run = await runCli(["catalog", "--query", "--json=a\u001b[2Jb\nError: c"]);
  expect(run.stderr).toContain('Missing value for --query: value "--json=a\\x1b[2Jb\\x0aError: c"');
  expect(run.stderr).not.toContain("\u001b[2J");
  expect(startsALine(run, "Error:")).toEqual([]);
}, 60_000);

it("shows control characters in an extra argument as visible text", async () => {
  const text = await runCli(["info", ".", "x\u001b[2Jy\nError: z"]);
  const json = await runCli(["info", ".", "x\u001b[2Jy", "--json"]);
  expect(text.stderr).toContain("hyperframes info: x\\x1b[2Jy\\x0aError: z\nUsage: ");
  expect(text.stderr).not.toContain("\u001b");
  expect(startsALine(text, "Error:")).toEqual([]);
  expect(JSON.parse(json.stdout).error.message).toContain("x\u001b[2Jy");
}, 60_000);
