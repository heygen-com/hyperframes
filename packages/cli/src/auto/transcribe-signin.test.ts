import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { findTrustedExecutable } from "@hyperframes/parsers/ff-binaries";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type Clip, wordsOf } from "./clip.js";
import { useCli } from "./cutouts.js";
import { transcribe } from "./work.js";

const cliEntry = join(dirname(fileURLToPath(import.meta.url)), "..", "cli.ts");
const hasTools =
  spawnSync("ffmpeg", ["-version"]).status === 0 && spawnSync("bun", ["--version"]).status === 0;
const NO_SIGN_IN = /no HeyGen sign-in on this machine[\s\S]*auth login/;

const made: string[] = [];
afterEach(() => {
  made.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true }));
  vi.unstubAllEnvs();
});

function signedOut(): { home: string; project: string; clip: string } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "hf-auto-signin-")));
  made.push(root);
  const home = join(root, "home");
  const project = join(root, "project");
  mkdirSync(home);
  mkdirSync(project);
  const clip = join(project, "clip.wav");
  spawnSync("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "anullsrc=r=16000:cl=mono",
    "-t",
    "0.5",
    clip,
  ]);
  return { home, project, clip };
}

describe.runIf(hasTools)("transcribing on HeyGen with no sign-in", () => {
  it("says so on stderr when run as a command", async () => {
    const { home, project, clip } = signedOut();
    const run = await new Promise<{ code: number | null; stderr: string }>((resolve, reject) => {
      const child = spawn(
        "bun",
        ["run", cliEntry, "transcribe", clip, "--engine", "heygen", "--dir", join(project, "out")],
        {
          cwd: project,
          stdio: ["ignore", "ignore", "pipe"],
          env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home, CI: "1" },
        },
      );
      let stderr = "";
      child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
      child.on("error", reject);
      child.on("close", (code) => resolve({ code, stderr }));
    });
    expect(run.code).toBe(1);
    expect(run.stderr).toMatch(NO_SIGN_IN);
  }, 60_000);

  it("reaches the person through Auto's refusal", async () => {
    const { home, project, clip } = signedOut();
    for (const name of [
      "HEYGEN_API_KEY",
      "HYPERFRAMES_API_KEY",
      "HEYGEN_ACCESS_TOKEN",
      "HEYGEN_API_BASE",
    ])
      vi.stubEnv(name, undefined);
    vi.stubEnv("HOME", home);
    vi.stubEnv("USERPROFILE", home);
    vi.stubEnv("CI", "1");
    useCli(() => [findTrustedExecutable("bun") ?? "bun", ["run", cliEntry]]);
    const given: Clip = {
      src: "clip.wav",
      path: clip,
      tag: "",
      seconds: 0.5,
      width: 1080,
      height: 1920,
      sound: true,
    };
    const kept = join(project, ".auto", "words.json");
    mkdirSync(dirname(kept));
    await expect(
      wordsOf(project, given, kept, (from, into) => transcribe(project, from, into)),
    ).rejects.toThrow(NO_SIGN_IN);
  }, 60_000);
});
