import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { buildSync } from "esbuild";
import sharp from "sharp";
import { afterAll, expect, it, vi } from "vitest";
import snapshotCommand from "./snapshot.js";

const root = mkdtempSync(join(tmpdir(), "hf-snapshot-shader-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const BLUE = [0, 0, 255];
const LIME = [0, 255, 0];
const RED = [255, 0, 0];
const CENTER = [160, 90] as const;
const CORNER = [4, 4] as const;

function project(name: string, body: string): string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "index.html"),
    `<!doctype html><html><head><style>
  body { margin: 0 }
  #root { position: relative; width: 320px; height: 180px; overflow: hidden }
  #root > .scene { position: absolute; inset: 0 }
</style></head><body>${body}</body></html>`,
  );
  return dir;
}

/** Blue, then a lime video, then red, with the real HyperShader opening each next scene from the centre. */
function shaderFilm(): string {
  const dir = project(
    "film",
    `<script src="film.js"></script>
<div id="root" data-composition-id="main" data-start="0" data-duration="6" data-width="320" data-height="180">
  <div id="a" class="clip scene" data-start="0" data-duration="2" data-track-index="0" style="background:#00f"></div>
  <div id="b" class="clip scene" data-start="1" data-duration="4" data-track-index="1">
    <video id="v" class="clip" src="lime.mp4" muted data-start="1" data-duration="4" data-track-index="2" style="position:absolute;width:320px;height:180px"></video>
  </div>
  <div id="c" class="clip scene" data-start="4" data-duration="2" data-track-index="0" style="background:#f00"></div>
</div>
<script>
  const timeline = gsap.timeline({ paused: true });
  window.__timelines = { main: timeline };
  HyperShader.init({
    bgColor: "#000", scenes: ["a", "b", "c"], timeline,
    transitions: [{ time: 1, duration: 1, shader: "sdf-iris" }, { time: 4, duration: 1, shader: "sdf-iris" }],
  });
</script>`,
  );
  buildSync({
    stdin: {
      contents: `import gsap from "gsap"; import * as HyperShader from "./src/index.ts"; Object.assign(window, { gsap, HyperShader });`,
      resolveDir: fileURLToPath(new URL("../../../shader-transitions", import.meta.url)),
    },
    bundle: true,
    format: "iife",
    nodePaths: [fileURLToPath(new URL("../../../core/node_modules", import.meta.url))],
    outfile: join(dir, "film.js"),
  });
  execFileSync("ffmpeg", [
    ...["-v", "error", "-y", "-f", "lavfi", "-i", "color=c=lime:size=320x180:rate=30:duration=5"],
    ...["-pix_fmt", "yuv420p", join(dir, "lime.mp4")],
  ]);
  return dir;
}

async function snapshotAt(dir: string, times: string[], extra = {}): Promise<string[]> {
  const output = join(dir, "out");
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    await snapshotCommand.run?.({
      args: {
        dir,
        at: times.join(","),
        end: false,
        json: true,
        output,
        describe: "false",
        ...extra,
      },
    } as never);
  } finally {
    vi.restoreAllMocks();
  }
  return times.map((time, i) => join(output, `frame-0${i}-at-${time}s.png`));
}

async function expectColour(file: string, [x, y]: readonly [number, number], colour: number[]) {
  const { data, info } = await sharp(file)
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const at = (y * info.width + x) * info.channels;
  const off = colour.map((want, i) => Math.abs(data[at + i]! - want));
  expect(Math.max(...off), `${file} at ${x},${y}: ${[...data.subarray(at, at + 3)]}`).toBeLessThan(
    40,
  );
}

it("draws both scenes of a shader transition, video included, and nothing of it afterwards", async () => {
  const [first, sameTransition, between, second] = await snapshotAt(shaderFilm(), [
    "1.4",
    "1.5",
    "3",
    "4.4",
  ]);

  await expectColour(first!, CORNER, BLUE);
  await expectColour(first!, CENTER, LIME);
  await expectColour(sameTransition!, CENTER, LIME);
  await expectColour(between!, CORNER, LIME);
  await expectColour(between!, CENTER, LIME);
  await expectColour(second!, CORNER, LIME);
  await expectColour(second!, CENTER, RED);
}, 120_000);

it("lists each scene once in and outside a transition", async () => {
  const dir = shaderFilm();
  const file = join(dir, "elements.json");
  await snapshotAt(dir, ["1.4", "3"], { elements: file, angle: "front" });

  const listed = readFileSync(file, "utf8");
  expect(listed.match(/"#v"/g)).toHaveLength(2);
  expect(listed).not.toContain("body:nth-of-type");
}, 120_000);

it("leaves a film's own seek hook alone when it has no shader transition", async () => {
  const dir = project(
    "own-seek",
    `<div id="root" data-composition-id="main" data-start="0" data-duration="5" data-width="320" data-height="180" style="background:#0f0"></div>
<script>
  window.__hf = window.__hf || {};
  window.__hf.seek = () => { document.getElementById("root").style.background = "#f00"; };
  window.__timelines = { main: { pause() {}, time() { return 0; }, duration() { return 5; }, seek() {} } };
</script>`,
  );

  const [picture] = await snapshotAt(dir, ["1.4"]);

  await expectColour(picture!, CENTER, LIME);
}, 120_000);

it("opens the film as a preview when its HyperShader build cannot draw as a render does", async () => {
  const dir = project(
    "older-build",
    `<div id="root" data-composition-id="main" data-start="0" data-duration="5" data-width="320" data-height="180"></div>
<script>
  if (window.__hf) window.__hf.transitions = [{ time: 1, duration: 1, shader: "sdf-iris" }];
  document.getElementById("root").style.background = window.__HF_VIRTUAL_TIME__ ? "#f00" : "#0f0";
  window.__timelines = { main: { pause() {}, time() { return 0; }, duration() { return 5; }, seek() {} } };
</script>`,
  );

  const [picture] = await snapshotAt(dir, ["1.4"]);

  await expectColour(picture!, CENTER, LIME);
}, 120_000);
