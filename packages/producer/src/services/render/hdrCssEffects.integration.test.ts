// HLG stripes under a CSS filter, a blend mode and a backdrop filter: the HDR render draws each effect, as `--sdr`
// does (#9774). Needs Chrome + ffmpeg: integration lane.

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { resolveConfig } from "@hyperframes/engine";
import { createRenderJob, executeRenderJob } from "../renderOrchestrator.js";
import { FFMPEG, NO_FFMPEG } from "../../__test_utils__/ffmpeg.js";

const WIDTH = 216;
const HEIGHT = 384;
const HLG = "setparams=color_primaries=bt2020:color_trc=arib-std-b67:colorspace=bt2020nc";
// 8 px white and black vertical stripes: white where x % 16 < 8.
const STRIPES = `color=black:size=${WIDTH}x${HEIGHT}:rate=10:duration=1,format=yuv420p,geq=lum='if(lt(mod(X\\,16)\\,8)\\,235\\,16)':cb=128:cr=128,${HLG}`;

const page = (
  footage: string,
  extra = "",
) => `<!doctype html><html><head><meta charset="utf-8"></head>
<body style="margin:0">
<div id="root" data-composition-id="main" data-start="0" data-duration="1" data-width="${WIDTH}" data-height="${HEIGHT}">
  ${footage}
  ${extra}
</div></body></html>`;

const video = (style = "") =>
  `<video id="footage" class="clip" src="assets/footage.mp4" muted data-start="0" data-duration="1" data-track-index="0"
    style="position:absolute; inset:0; width:100%; height:100%; z-index:1; ${style}"></video>`;

const box = (id: string, top: number, style: string) =>
  `<div id="${id}" class="clip" data-start="0" data-duration="1" data-track-index="1"
    style="position:absolute; left:20px; top:${top}px; width:176px; height:96px; z-index:2; ${style}"></div>`;

/** One pixel's RGB in the middle frame, 0-255. */
function pixelAt(videoPath: string, x: number, y: number): number[] {
  const raw = spawnSync(FFMPEG, [
    ...["-v", "error", "-ss", "0.5", "-i", videoPath, "-frames:v", "1"],
    ...["-vf", `crop=1:1:${x}:${y},format=rgb24`, "-f", "rawvideo", "-"],
  ]);
  if (raw.status !== 0) throw new Error(`decode failed: ${raw.stderr}`);
  return [...raw.stdout.subarray(0, 3)];
}

/** The red of a white stripe and of the black stripe beside it, at row `y`. */
const stripePair = (out: string, y: number) => [pixelAt(out, 100, y)[0]!, pixelAt(out, 108, y)[0]!];

describe.skipIf(NO_FFMPEG)("CSS effects on and over HLG footage in an HDR render", () => {
  const root = mkdtempSync(join(tmpdir(), "hf-hdr-css-effects-"));
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  async function render(name: string, html: string): Promise<string> {
    const dir = join(root, name);
    mkdirSync(join(dir, "assets"), { recursive: true });
    const made = spawnSync(FFMPEG, [
      ...["-v", "error", "-y", "-f", "lavfi", "-i", STRIPES],
      ...["-c:v", "libx264", "-pix_fmt", "yuv420p", join(dir, "assets", "footage.mp4")],
    ]);
    if (made.status !== 0) throw new Error(String(made.stderr));
    writeFileSync(join(dir, "index.html"), html);
    const out = join(dir, "out.mp4");
    const job = createRenderJob({
      fps: 10,
      quality: "draft",
      workers: 1,
      producerConfig: resolveConfig({ browserGpuMode: "software" }),
    });
    await executeRenderJob(job, dir, out);
    expect((job.warnings ?? []).filter((w) => w.code === "hdr_effect_dropped")).toEqual([]);
    return out;
  }

  it("dims the footage under a wrapper's brightness filter", async () => {
    const out = await render(
      "wrapper-brightness",
      page(
        `<div id="wrap" style="position:absolute; inset:0; z-index:1; filter:brightness(0.25)">${video()}</div>`,
      ),
    );
    const [white] = stripePair(out, 200);
    expect(white, "a white stripe, dimmed").toBeLessThan(140);
    expect(white, "a white stripe, dimmed but not black").toBeGreaterThan(30);
  }, 180_000);

  it("blurs the footage under its own blur filter", async () => {
    const out = await render("video-blur", page(video("filter:blur(8px)")));
    const [white, black] = stripePair(out, 200);
    expect(Math.abs(white! - black!), "neighbouring stripes, blurred together").toBeLessThan(40);
  }, 180_000);

  it("blends a difference box with the footage and blurs it under a backdrop filter", async () => {
    const out = await render(
      "over",
      page(
        video(),
        box("over", 40, "background:#FFFF00; mix-blend-mode:difference") +
          box("glass", 240, "backdrop-filter:blur(8px)"),
      ),
    );
    // The white stripe is HLG peak, above SDR white, so yellow takes only part of its red away.
    const [overWhite, overBlack] = [pixelAt(out, 100, 88), pixelAt(out, 108, 88)];
    expect(overWhite[2], "white minus yellow: blue").toBeGreaterThan(150);
    expect(overWhite[0], "white minus yellow: less red").toBeLessThan(overBlack[0]! - 20);
    expect(overBlack[0], "black minus yellow: yellow").toBeGreaterThan(150);
    expect(overBlack[2], "black minus yellow: no blue").toBeLessThan(60);

    const [glassWhite, glassBlack] = stripePair(out, 288);
    expect(Math.abs(glassWhite! - glassBlack!), "under the glass, blurred").toBeLessThan(40);
    const [plainWhite, plainBlack] = stripePair(out, 200);
    expect(plainWhite! - plainBlack!, "beside the boxes, sharp").toBeGreaterThan(150);
  }, 180_000);

  it("keeps the footage under a backdrop filter that leaves it transparent", async () => {
    const out = await render(
      "transparent-backdrop",
      page(
        video(),
        box("half", 40, "backdrop-filter:brightness(0) opacity(0.5)") +
          box("clear", 240, "backdrop-filter:opacity(0)"),
      ),
    );
    const [plainWhite, plainBlack] = stripePair(out, 200);
    const [clearWhite, clearBlack] = stripePair(out, 288);
    expect(Math.abs(clearWhite! - plainWhite!), "under opacity(0), white").toBeLessThan(8);
    expect(Math.abs(clearBlack! - plainBlack!), "under opacity(0), black").toBeLessThan(8);
    const [halfWhite] = stripePair(out, 88);
    expect(halfWhite, "under half a black backdrop, dimmed").toBeLessThan(plainWhite! - 40);
    expect(halfWhite, "under half a black backdrop, not black").toBeGreaterThan(plainBlack! + 40);
  }, 180_000);
});
