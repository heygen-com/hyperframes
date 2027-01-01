import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import snapshotCommand from "./snapshot.js";

// One layer per test (an img, a CSS background or an SVG image), revealed by the seek and served slowly.
// Each kind must be waited for on its own, so a screenshot taken right after the seek settles shows it blank.
const LATE_MS = 800;
const COLORS = { red: [255, 0, 0], green: [0, 255, 0], blue: [0, 0, 255] } as const;

let server: Server;
let base: string;
let root: string;
const pngs: Record<string, Buffer> = {};

beforeAll(async () => {
  for (const [name, [r, g, b]] of Object.entries(COLORS)) {
    pngs[name] = await sharp({
      create: { width: 4, height: 4, channels: 3, background: { r, g, b } },
    })
      .png()
      .toBuffer();
  }
  server = createServer((req, res) => {
    const name = (req.url ?? "").replace(/^\/|\.png$/g, "");
    if (name === "hang") return; // never answers
    const png = pngs[name];
    if (!png) return void res.writeHead(404).end();
    setTimeout(() => res.writeHead(200, { "Content-Type": "image/png" }).end(png), LATE_MS);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  root = mkdtempSync(join(tmpdir(), "hf-snapshot-late-images-"));
});

afterAll(() => {
  server.closeAllConnections();
  server.close();
  rmSync(root, { recursive: true, force: true });
});

function writeProject(name: string, reveal: string): string {
  const dir = join(root, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "index.html"),
    `<!doctype html><html><body style="margin:0;background:#000">
<div id="root" data-composition-id="main" data-start="0" data-duration="5" data-width="320" data-height="180" style="position:relative;width:320px;height:180px">
  <img id="a" style="position:absolute;left:0;top:0;width:100px;height:180px">
  <div id="b" style="position:absolute;left:110px;top:0;width:100px;height:180px"></div>
  <svg style="position:absolute;left:220px;top:0" width="100" height="180"><image id="c" width="100" height="180" preserveAspectRatio="none"/></svg>
  <i id="d0" style="position:absolute;left:110px;top:170px;width:10px;height:10px"></i>
  <i id="d1" style="position:absolute;left:120px;top:170px;width:10px;height:10px"></i>
  <i id="d2" style="position:absolute;left:130px;top:170px;width:10px;height:10px"></i>
</div>
<script>
  window.__timelines = window.__timelines || {};
  let revealed = false;
  window.__timelines["main"] = {
    pause() {}, time() { return 0; }, duration() { return 5; },
    seek(t) { if (t >= 1 && !revealed) { revealed = true; ${reveal} } },
  };
</script></body></html>`,
  );
  return dir;
}

async function snapshotAt(dir: string, time: string) {
  const output = join(dir, "out");
  const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
  const said: string[] = [];
  const keep = (...parts: unknown[]) => void said.push(parts.map(String).join(" "));
  vi.spyOn(console, "error").mockImplementation(keep);
  vi.spyOn(console, "warn").mockImplementation(keep);
  try {
    try {
      await snapshotCommand.run?.({
        args: {
          dir,
          at: time,
          end: false,
          json: true,
          output,
          describe: "false",
          "browser-gpu": false,
        },
      } as never);
    } catch (error) {
      throw new Error(`snapshot failed: ${[...said, ...log.mock.calls.flat()].join(" | ")}`, {
        cause: error,
      });
    }
    const envelope = JSON.parse(String(log.mock.calls.at(-1)?.[0]));
    return { envelope, output };
  } finally {
    vi.restoreAllMocks();
  }
}

async function pixel(file: string, x: number, y: number): Promise<number[]> {
  const { data, info } = await sharp(file)
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const o = (y * info.width + x) * info.channels;
  return [data[o]!, data[o + 1]!, data[o + 2]!];
}

// What the SVG case's frame shows of its own state, so a miss names which wait came up short.
async function svgStateAtCapture(file: string): Promise<string> {
  const white = async (x: number) => (await pixel(file, x, 175))[0] === 255;
  const [red] = await pixel(file, 135, 175);
  return `SVG <image> at capture: element load ${(await white(115)) ? "fired" : "not fired"}, copy Image ${(await white(125)) ? "decoded" : "not decoded"}, about ${red! * 20} ms since the reveal${red === 255 ? " or more" : ""}`;
}

it.each([
  ["an <img>", `document.getElementById("a").src = "BASE/red.png";`, 50, [255, 0, 0]],
  [
    "a CSS background-image",
    `document.getElementById("b").style.backgroundImage = "url(BASE/green.png)";`,
    160,
    [0, 255, 0],
  ],
  [
    "an SVG <image>",
    // Paints, in the same frame the snapshot takes: d0 white once the element's own load fired, d1 white once a
    // copy Image decoded, d2's red channel the milliseconds since the reveal over 20.
    `const c = document.getElementById("c");
     const t0 = performance.now();
     const mark = (id) => (document.getElementById(id).style.background = "#fff");
     c.addEventListener("load", () => mark("d0"));
     c.setAttribute("href", "BASE/blue.png");
     Object.assign(new Image(), { src: "BASE/blue.png" }).decode().then(() => mark("d1"), () => {});
     const tick = () => {
       const red = Math.min(255, Math.round((performance.now() - t0) / 20));
       document.getElementById("d2").style.background = "rgb(" + red + ",0,0)";
       requestAnimationFrame(tick);
     };
     tick();`,
    270,
    [0, 0, 255],
  ],
])(
  "shows %s that the seek reveals and that loads late",
  async (kind, reveal, x, color) => {
    const dir = writeProject(`late-${x}`, reveal.replaceAll("BASE", base));

    const { envelope } = await snapshotAt(dir, "1.5");

    const frame = envelope.frames[0].path as string;
    expect(await pixel(frame, x, 90), x === 270 ? await svgStateAtCapture(frame) : kind).toEqual(
      color,
    );
    expect(envelope.warnings ?? []).toEqual([]);
  },
  120_000,
);

it("names an image layer that has not loaded by the cap in the warnings of the --json envelope", async () => {
  const dir = writeProject("hung", `document.getElementById("a").src = "${base}/hang.png";`);

  const { envelope, output } = await snapshotAt(dir, "1.5");

  expect(readdirSync(output).some((f) => f.endsWith(".png"))).toBe(true);
  expect(envelope.warnings).toEqual([expect.stringContaining(`${base}/hang.png`)]);
}, 120_000);

it("distinguishes a font used as a background image from a broken image", async () => {
  const dir = writeProject(
    "font-image",
    `document.getElementById("b").style.backgroundImage = "url(data:font/woff2;base64,d09GMg==)";
     document.getElementById("a").src = "data:image/png;base64,AAAA";`,
  );

  const { envelope } = await snapshotAt(dir, "1.5");

  expect(envelope.warnings).toHaveLength(2);
  expect(JSON.stringify(envelope.warnings)).not.toContain("d09GMg");
  expect(envelope.warnings).toContainEqual(expect.stringContaining("1 image(s) failed to load"));
  expect(envelope.warnings).toContainEqual(expect.stringContaining("font/woff2"));
  expect(envelope.warnings).toContainEqual(expect.stringContaining("@font-face"));
}, 120_000);

it("recognizes older font media types without treating arbitrary bytes as a font", async () => {
  const types = [
    "application/font-woff",
    "application/x-font-woff",
    "application/x-font-ttf",
    "application/vnd.ms-fontobject",
  ];
  const dir = writeProject(
    "legacy-font-images",
    ["b", "d0", "d1", "d2"]
      .map(
        (id, i) =>
          `document.getElementById("${id}").style.backgroundImage = "url(data:${types[i]};base64,AAAA)";`,
      )
      .concat('document.getElementById("a").src = "data:application/octet-stream;base64,AAAA";')
      .join("\n"),
  );

  const { envelope } = await snapshotAt(dir, "1.5");
  expect(envelope.warnings).toHaveLength(2);
  for (const type of types) {
    expect(envelope.warnings).toContainEqual(expect.stringContaining(type));
  }
  expect(envelope.warnings).toContainEqual(
    expect.stringMatching(/1 image.*application\/octet-stream/),
  );
}, 120_000);
