// Needs Chrome + ffmpeg: integration lane.

import { afterAll, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveConfig, resolveHeadlessShellPath } from "@hyperframes/engine";
import { plan } from "./plan.js";

const root = mkdtempSync(join(tmpdir(), "hf-past-last-frame-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const config = resolveConfig({ enableBrowserPool: false, browserGpuMode: "software" });
const hasTools =
  resolveHeadlessShellPath(config) !== undefined && spawnSync("ffmpeg", ["-version"]).status === 0;

describe.skipIf(!hasTools)("a clip that starts after the film's last frame", () => {
  // fails without the fix: the plan stops with `is missing declared video "last"`.
  it("is left out of a distributed plan", async () => {
    const [project, planDir] = [join(root, "project"), join(root, "plan")];
    mkdirSync(project);
    const clip = spawnSync("ffmpeg", [
      ...["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=red:s=64x36:r=30:d=1"],
      ...["-c:v", "libx264", "-pix_fmt", "yuv420p", join(project, "clip.mp4")],
    ]);
    if (clip.status !== 0) throw new Error(clip.stderr.toString());
    const video = (id: string, start: number, seconds: number) =>
      `<video id="${id}" src="clip.mp4" muted data-start="${start}" data-duration="${seconds}"></video>`;
    writeFileSync(
      join(project, "index.html"),
      `<!doctype html><html><body><div data-composition-id="root" data-width="64" data-height="36" data-duration="1">
${video("first", 0, 1)}${video("last", 0.99, 9)}</div></body></html>`,
    );
    const size = { fps: 30, width: 64, height: 36, format: "mp4", chunkSize: 30 };
    await plan(project, { ...size, producerConfig: config } as never, planDir);
    const planned = readFileSync(join(planDir, "meta", "videos.json"), "utf8");
    expect(planned).toContain('"first"');
    expect(planned).not.toContain('"last"');
  }, 120_000);
});
