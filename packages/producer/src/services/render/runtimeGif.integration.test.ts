import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { GSAP_CDN } from "@hyperframes/core";
import { resolveHeadlessShellPath } from "@hyperframes/engine";
import type { ProducerLogger } from "../../logger.js";
import { createRenderJob, executeRenderJob } from "../renderOrchestrator.js";
import { FFMPEG, NO_FFMPEG } from "../../__test_utils__/ffmpeg.js";

const chromePath = resolveHeadlessShellPath();
const CAN_RUN =
  chromePath !== undefined && spawnSync(chromePath, ["--version"]).status === 0 && !NO_FFMPEG;

const W = 64;
const H = 36;
const REFUSED = /An animated GIF set by a script or a variable cannot follow the timeline/;
const quiet = () => {};
const logger: ProducerLogger = { error: quiet, warn: quiet, info: quiet, debug: quiet };

// bar.gif: 10 frames at 10 fps; a white bar moves 6 px right each frame, so its place names the frame.
function ffmpeg(args: string[]): void {
  const run = spawnSync(FFMPEG, ["-v", "error", "-y", ...args]);
  if (run.status !== 0) throw new Error(run.stderr.toString());
}

function film(img: string, script: string, variables = ""): string {
  const declared = variables ? ` data-composition-variables='${variables}'` : "";
  return `<!doctype html>
<html${declared}><head><meta charset="utf-8"><script src="${GSAP_CDN}"></script></head>
<body style="margin:0;background:#000">
  <div id="root" data-composition-id="main" data-width="${W}" data-height="${H}" data-start="0" data-duration="2">
    <img id="pic" class="clip" data-start="0" data-duration="2" data-track-index="0" ${img} style="width:${W}px;height:${H}px" />
  </div>
  <script>
    ${script}
    window.__timelines = window.__timelines || {};
    const tl = gsap.timeline({ paused: true });
    tl.to({}, { duration: 2 });
    window.__timelines["main"] = tl;
  </script>
</body></html>`;
}

const VARIABLE = (value: string) =>
  JSON.stringify([{ id: "pic", type: "string", label: "Picture", default: value }]);

/** One raw grey frame after another. */
function grey(path: string): Buffer[] {
  const raw = spawnSync(
    FFMPEG,
    ["-v", "error", "-i", path, "-f", "rawvideo", "-pix_fmt", "gray", "-"],
    {
      maxBuffer: 1 << 28,
    },
  ).stdout;
  const frames: Buffer[] = [];
  for (let at = 0; at + W * H <= raw.length; at += W * H) frames.push(raw.subarray(at, at + W * H));
  return frames;
}

const barX = (frame: Buffer) => {
  let sum = 0;
  let count = 0;
  for (let i = 0; i < frame.length; i++) {
    if (frame[i]! > 128) {
      sum += i % W;
      count++;
    }
  }
  return count ? sum / count : -1;
};

let root: string;
let gifFrames: number[];
let server: Server;
let origin: string;
let stalled = false;
const savedRendersDir = process.env.PRODUCER_RENDERS_DIR;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "hf-runtime-gif-"));
  process.env.PRODUCER_RENDERS_DIR = join(root, "renders");
  const bar =
    "color=black:s=64x36:r=10:d=1[bg];color=white:s=4x36:r=10:d=1[bar];[bg][bar]overlay=x='n*6':y=0," +
    "split[a][b];[a]palettegen[p];[b][p]paletteuse";
  ffmpeg(["-filter_complex", bar, "-loop", "0", join(root, "bar.gif")]);
  ffmpeg(["-i", join(root, "bar.gif"), "-frames:v", "1", join(root, "still.png")]);
  mkdirSync(join(root, "shared"));
  writeFileSync(join(root, "shared", "bar.gif"), readFileSync(join(root, "bar.gif")));
  gifFrames = grey(join(root, "bar.gif")).map(barX);
  server = createServer((request, response) => {
    if (request.url === "/slow.gif") {
      stalled = true;
      return;
    }
    const shared = request.url === "/cors.gif" ? { "access-control-allow-origin": "*" } : {};
    response.writeHead(200, { "content-type": "image/gif", ...shared });
    response.end(readFileSync(join(root, "bar.gif")));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  origin = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
});
afterAll(() => {
  server?.closeAllConnections();
  server?.close();
  if (savedRendersDir === undefined) delete process.env.PRODUCER_RENDERS_DIR;
  else process.env.PRODUCER_RENDERS_DIR = savedRendersDir;
  rmSync(root, { recursive: true, force: true });
});

let projects = 0;
async function render(html: string, variables?: Record<string, unknown>): Promise<Buffer[]> {
  const project = join(root, `film-${projects++}`);
  mkdirSync(project, { recursive: true });
  for (const asset of ["bar.gif", "still.png"])
    writeFileSync(join(project, asset), readFileSync(join(root, asset)));
  writeFileSync(join(project, "index.html"), html);
  const out = join(project, "out.mp4");
  await executeRenderJob(
    createRenderJob({ fps: 30, quality: "draft", logger, variables }),
    project,
    out,
  );
  return grey(out);
}

/** The GIF frame on screen in each video frame, by the bar's place. */
const gifFrameOn = (frames: Buffer[]) =>
  frames
    .map((frame) => {
      const x = barX(frame);
      return gifFrames.reduce(
        (best, at, index) => (Math.abs(at - x) < Math.abs(gifFrames[best]! - x) ? index : best),
        0,
      );
    })
    .join("");

// At 30 fps each GIF frame holds for 3 video frames, and the 1 s GIF plays twice in 2 s.
const ON_THE_TIMELINE = Array.from({ length: 60 }, (_, frame) => Math.floor(frame / 3) % 10).join(
  "",
);

describe.skipIf(!CAN_RUN)("an animated GIF whose src the page sets after load", () => {
  describe.concurrent("isolated renders", () => {
    it("plays on the timeline when only the HTML names it", async () => {
      expect(gifFrameOn(await render(film(`src="bar.gif"`, "")))).toBe(ON_THE_TIMELINE);
    }, 120_000);

    // Fails without the fix: the render stopped with "do not match their authored media element type".
    it("plays on the timeline, the same each render, when a script sets the same GIF again", async () => {
      const html = film(`src="bar.gif"`, `document.getElementById("pic").src = "bar.gif";`);
      const [first, second] = await Promise.all([render(html), render(html)]);
      expect(gifFrameOn(first)).toBe(ON_THE_TIMELINE);
      expect(Buffer.concat(second).equals(Buffer.concat(first))).toBe(true);
    }, 240_000);

    // Fails without the fix: the render stopped with "do not match their authored media element type".
    it("plays on the timeline, the same each render, when a variable names the same GIF", async () => {
      const html = film(`data-var-src="pic" src="bar.gif"`, "", VARIABLE("bar.gif"));
      const [first, second] = await Promise.all([render(html), render(html)]);
      expect(gifFrameOn(first)).toBe(ON_THE_TIMELINE);
      expect(Buffer.concat(second).equals(Buffer.concat(first))).toBe(true);
    }, 240_000);

    // Fails without the fix: the render finished with the GIF on the browser's clock, different each time.
    it("is refused when a script sets it on a still image", async () => {
      const html = film(`src="still.png"`, `document.getElementById("pic").src = "bar.gif";`);
      await expect(render(html)).rejects.toThrow(REFUSED);
    }, 120_000);

    // Fails without the fix: as above, through a variable given at render time.
    it("is refused when a render's variable sets it on a still image", async () => {
      const html = film(`data-var-src="pic" src="still.png"`, "", VARIABLE("still.png"));
      await expect(render(html, { pic: "bar.gif" })).rejects.toThrow(REFUSED);
    }, 120_000);

    // Fails without the fix: the render stopped, saying a script had set the GIF the HTML names.
    it("renders as before when the HTML itself names a GIF from another server", async () => {
      expect(await render(film(`src="${origin}/cors.gif"`, ""))).toHaveLength(60);
    }, 120_000);

    it("fails with its own sentence, not a hang, when the GIF never answers", async () => {
      const html = film(
        `src="still.png"`,
        `document.getElementById("pic").src = "${origin}/slow.gif";`,
      );
      await expect(render(html)).rejects.toThrow(/did not load within 15 seconds/);
      expect(stalled).toBe(true);
    }, 120_000);
  });

  // Fails without the fix: a GIF the HTML names outside the project was reported as set by a script.
  it("renders as before, with no warning, when the HTML names a GIF outside the project", async () => {
    const printed = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await render(film(`src="../shared/bar.gif"`, ""))).toHaveLength(60);
      expect(printed.mock.calls.filter(([line]) => String(line).includes("GIF"))).toEqual([]);
    } finally {
      printed.mockRestore();
    }
  }, 120_000);

  // Fails without the fix: the render finished with no word that the GIF could follow its own clock.
  it("renders as it did before, warning once, when the page can't read the GIF's bytes", async () => {
    const html = film(
      `src="still.png"`,
      `document.getElementById("pic").src = "${origin}/open.gif";`,
    );
    const printed = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect(await render(html)).toHaveLength(60);
      const lines = printed.mock.calls.map(([line]) => String(line));
      expect(lines.filter((line) => line.includes("unreadable GIF"))).toEqual([
        expect.stringContaining(
          `${origin}/open.gif, a GIF set by a script or a variable that this page cannot read; if it animates it will not follow the timeline: put it in the src attribute of the <img> in the HTML.`,
        ),
      ]);
    } finally {
      printed.mockRestore();
    }
  }, 120_000);
});
