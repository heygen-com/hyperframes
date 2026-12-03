import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const GUARD = fileURLToPath(new URL("./ffmpeg.ts", import.meta.url));

/** The guard's answer in a fresh process with no FFmpeg it can run. */
function skipsWithoutFfmpeg(ci: string | undefined): boolean {
  const env: NodeJS.ProcessEnv = { ...process.env, HYPERFRAMES_FFMPEG_PATH: "/no/ffmpeg/here" };
  delete env.CI;
  if (ci !== undefined) env.CI = ci;
  const probe = spawnSync(
    "bun",
    ["-e", `const g = await import(${JSON.stringify(GUARD)}); console.log(JSON.stringify(g));`],
    { env, encoding: "utf8" },
  );
  expect(probe.status, probe.error?.message ?? probe.stderr).toBe(0);
  const guard = JSON.parse(probe.stdout);
  expect(guard.HAS_FFMPEG).toBe(false);
  return guard.NO_FFMPEG;
}

describe("the shared FFmpeg guard", () => {
  it("runs the test on CI with no FFmpeg, so it fails there", () => {
    expect(skipsWithoutFfmpeg("true")).toBe(false);
  });

  it("skips the test on a machine with no FFmpeg", () => {
    expect(skipsWithoutFfmpeg(undefined)).toBe(true);
  });
});
