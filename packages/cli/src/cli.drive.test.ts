import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { format } from "node:util";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";
import { mockTelemetry } from "./cliDispatchTestUtils.js";

const home = mkdtempSync(join(tmpdir(), "hf-drive-cli-"));
afterAll(() => rmSync(home, { recursive: true, force: true }));

interface Run {
  code: number;
  stdout: string;
  stderr: string;
}

const originalArgv = [...process.argv];
const originalExitCode = process.exitCode;
async function reset() {
  await vi.dynamicImportSettled();
  process.argv = [...originalArgv];
  process.exitCode = originalExitCode;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.resetModules();
}
afterEach(reset);

async function runCli(args: string[], env: Record<string, string> = {}): Promise<Run> {
  await reset();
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
  vi.spyOn(process, "cwd").mockReturnValue(home);
  vi.stubEnv("HOME", home);
  vi.stubEnv("USERPROFILE", home);
  vi.stubEnv("HYPERFRAMES_CONFIG_DIR", join(home, "config"));
  vi.stubEnv("CI", "1");
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
  mockTelemetry();
  process.argv = ["node", "cli.ts", ...args];
  await import("./cli.js");
  await vi.dynamicImportSettled();
  return { code: code ?? Number(process.exitCode ?? 0), ...out };
}

beforeAll(() => runCli(["ren"]), 120_000);

it("treats drive as an unknown command unless HYPERFRAMES_DRIVE=1", async () => {
  const off = await runCli(["drive", "pull", "p1"], { HYPERFRAMES_DRIVE: "" });
  expect(off.stderr).toContain("Unknown command: drive");
  expect(off.code).toBe(2);
}, 60_000);

it("keeps drive out of the root help even when it is switched on", async () => {
  const help = await runCli(["--help"], { HYPERFRAMES_DRIVE: "1" });
  expect(help.stdout).not.toMatch(/^\s+drive\s/m);
}, 60_000);

it("refuses an API key and tells the person to sign in", async () => {
  const run = await runCli(["drive", "pull", "p1", join(home, "out")], {
    HYPERFRAMES_DRIVE: "1",
    HEYGEN_API_KEY: "key-for-test",
    HEYGEN_ACCESS_TOKEN: "",
  });
  expect(run.stderr).toContain("Not signed in with HeyGen OAuth. Run `hyperframes auth login`.");
  expect(run.code).toBe(1);
}, 60_000);

it("refuses a gateway base", async () => {
  const run = await runCli(["drive", "push", "--dry-run"], {
    HYPERFRAMES_DRIVE: "1",
    HEYGEN_API_URL: "https://gateway.example.test",
  });
  expect(run.stderr).toContain("only works against HeyGen's own API");
  expect(run.code).toBe(1);
}, 60_000);
