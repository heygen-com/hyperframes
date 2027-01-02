import { execFileSync } from "node:child_process";
import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterAll, expect, it, vi } from "vitest";
import { findFFmpeg } from "../browser/ffmpeg.js";
import { writeElementsFile } from "./snapshotElements.js";
import snapshotCommand from "./snapshot.js";

const dir = mkdtempSync(join(tmpdir(), "hf-snapshot-elements-"));

afterAll(() => rmSync(dir, { recursive: true, force: true }));

const longText = "word ".repeat(40).trim();
const shape = (id: string, style: string) =>
  `<svg id="${id}" width="100" height="50" style="position:absolute;${style}"><rect width="100" height="50" fill="#0f0"/></svg>`;
writeFileSync(
  join(dir, "index.html"),
  `<!doctype html><html><body style="margin:0;background:#000">
<div id="root" data-composition-id="main" data-start="0" data-duration="4" data-width="400" data-height="200" style="position:relative;width:400px;height:200px;background:#000;font:20px/1 sans-serif;color:#fff">
  <h1 id="title" style="position:absolute;left:40px;top:20px;width:300px;margin:0;font-size:20px">Hi</h1>
  ${shape("panel", "left:200px;top:100px")}
  ${shape("edge", "left:350px;top:0")}
  ${shape("gone", "left:500px;top:0")}
  <p id="secret" style="position:absolute;left:0;top:150px;margin:0;visibility:hidden">secret</p>
  <p id="long" style="position:absolute;left:0;top:170px;margin:0;font-size:4px;white-space:nowrap">${longText}</p>
  <div id="card" style="position:absolute;left:0;top:100px;width:100px;height:40px;overflow:hidden">
    <svg id="zoomed" width="100" height="50" style="position:absolute;left:30px;top:0;transform:scale(3);transform-origin:0 0"><rect width="100" height="50" fill="#0f0"/></svg>
  </div>
  <div style="position:absolute;left:0;top:130px;width:200px;height:0;overflow:hidden"><p id="line" style="margin:0">Hidden line</p></div>
  <p id="wipe" style="position:absolute;left:150px;top:20px;margin:0;clip-path:inset(0 100% 0 0)">Wipe</p>
  <h2 id="stacked" style="position:absolute;left:250px;top:150px;margin:0;font-size:10px">Run<br>lighter.</h2>
  <h2 id="split" style="position:absolute;left:250px;top:175px;margin:0;font-size:10px">Run<i style="display:block"></i>faster<b></b>now<span style="position:absolute">x</span>ly</h2>
  <p id="late" data-start="1.5" data-duration="2" data-track-index="1" style="position:absolute;left:0;top:60px;margin:0">Late</p>
</div>
<script>
  window.__timelines = window.__timelines || {};
  window.__timelines["main"] = { pause() {}, time() { return 0; }, duration() { return 4; }, seek() {} };
</script></body></html>`,
);

interface Sidecar {
  version: number;
  frames: {
    path: string;
    time: number;
    width: number;
    height: number;
    elements: {
      kind: string;
      tag: string;
      selector: string;
      label: string | null;
      box: number[];
    }[];
  }[];
}

it("writes each frame's visible elements beside the stills", async () => {
  const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const file = join(dir, "sidecar", "elements.json");
  try {
    await snapshotCommand.run?.({
      args: {
        dir,
        at: "1,2",
        end: false,
        json: true,
        output: join(dir, "out"),
        elements: file,
        describe: "false",
        "browser-gpu": false,
      },
    } as never);
    const envelope = JSON.parse(String(log.mock.calls.at(-1)?.[0])) as {
      frames: { path: string; time: number }[];
      elements: string;
    };
    const sidecar = JSON.parse(readFileSync(file, "utf8")) as Sidecar;
    expect(envelope.elements).toBe(file);
    expect(sidecar.version).toBe(1);
    expect(sidecar.frames.map(({ path, time }) => ({ path, time }))).toEqual(envelope.frames);
    const [early, later] = sidecar.frames;
    expect([early!.width, early!.height]).toEqual([400, 200]);
    const bySelector = (frame: Sidecar["frames"][number], kind: string) =>
      new Map(frame.elements.filter((e) => e.kind === kind).map((e) => [e.selector, e]));

    const media = bySelector(early!, "media");
    expect(media.get("#panel")).toMatchObject({
      tag: "svg",
      label: null,
      box: [0.5, 0.5, 0.75, 0.75],
    });
    expect(media.get("#edge")?.box).toEqual([0.875, 0, 1, 0.25]);
    expect(media.has("#gone")).toBe(false);

    const text = bySelector(early!, "text");
    const title = text.get("#title");
    expect(title).toMatchObject({ tag: "h1", label: "Hi" });
    expect(title!.box[0]).toBe(0.1);
    expect(title!.box[2]).toBeLessThan(0.5);
    expect(text.has("#secret")).toBe(false);
    expect(text.get("#long")?.label).toHaveLength(120);
    expect(text.has("#late")).toBe(false);
    const blocks = early!.elements.filter((e) => e.kind === "block");
    expect(blocks.find((e) => e.label === "Hi")?.box).toEqual(title!.box);
    expect(text.has("#line")).toBe(false);
    expect(text.has("#wipe")).toBe(false);
    expect(media.get("#zoomed")?.box).toEqual([0.075, 0.5, 0.25, 0.7]);
    expect(bySelector(later!, "text").get("#late")?.label).toBe("Late");
  } finally {
    vi.restoreAllMocks();
  }
}, 120_000);

async function run(args: Record<string, unknown>): Promise<unknown> {
  const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    await snapshotCommand.run?.({
      args: {
        dir,
        at: "1",
        end: false,
        json: true,
        output: join(dir, "out"),
        describe: "false",
        "browser-gpu": false,
        ...args,
      },
    } as never);
    return JSON.parse(String(log.mock.calls.at(-1)?.[0]));
  } finally {
    vi.restoreAllMocks();
  }
}

it("labels text split by a line break or a block with a space between its parts", async () => {
  const file = join(dir, "labels.json");
  await run({ elements: file });
  const [frame] = (JSON.parse(readFileSync(file, "utf8")) as Sidecar).frames;
  const label = (selector: string) =>
    frame!.elements.find((e) => e.kind === "text" && e.selector === selector)?.label;
  expect(label("#stacked")).toBe("Run lighter.");
  expect(label("#split")).toBe("Run fasternowly");
}, 120_000);

it("leaves the elements key out of the envelope without --elements", async () => {
  expect(await run({})).not.toHaveProperty("elements");
}, 120_000);

it.each(["file", "relative path", "folder", "hard link", "single page"])(
  "protects the input when --elements names it via a %s",
  async (kind) => {
    const project = mkdtempSync(join(dir, "collision-"));
    const page = join(project, kind === "single page" ? "board.html" : "index.html");
    const html = readFileSync(join(dir, "index.html"));
    writeFileSync(page, html);
    let elements = page;
    if (kind === "relative path") elements = relative(process.cwd(), page);
    if (kind === "hard link") {
      elements = join(project, "items.json");
      linkSync(page, elements);
    }
    await expect(run({ dir: kind === "folder" ? project : page, elements })).rejects.toMatchObject({
      message: expect.stringContaining("--elements"),
      result: { kind: "usage_error", exitCode: 2 },
    });
    expect(readFileSync(page)).toEqual(html);
    expect(readFileSync(elements)).toEqual(html);
  },
);

it.each([
  ["boards/board.html", "index.html", "index.html"],
  [".", "compositions/scene.html", "compositions/scene.html"],
  [".", "compositions/scene.HTM", "compositions/scene.HTM"],
  ...(process.platform === "win32"
    ? []
    : [
        ["boards/board.html", "index.html", "source.inc"],
        ["boards/board.html", "boards/scene.html", "boards/source.inc"],
        [".", "compositions/scene.html", "source.inc"],
      ]),
])("snapshot %s protects %s from --elements %s", async (input, page, output) => {
  const project = mkdtempSync(join(dir, "other-page-"));
  const scene = input === "." ? page : "compositions/scene.html";
  mkdirSync(join(project, "boards"));
  mkdirSync(join(project, "compositions"));
  writeFileSync(
    join(project, "boards/board.html"),
    '<div data-composition-src="scene.html"></div>',
  );
  writeFileSync(join(project, "boards/scene.html"), "<div>Board scene</div>");
  writeFileSync(join(project, scene), '<div data-composition-id="scene">Scene</div>');
  writeFileSync(
    join(project, "index.html"),
    `<div data-composition-id="main" data-width="400" data-height="200" data-duration="4">
      <div data-composition-id="scene" data-composition-src="${scene}" data-start="0" data-duration="4"></div>
    </div>`,
  );
  const elements = join(project, output);
  const source = join(project, page);
  const original = readFileSync(source);
  if (source !== elements) {
    renameSync(source, elements);
    symlinkSync(elements, source);
  }
  await expect(run({ dir: join(project, input), elements })).rejects.toMatchObject({
    message: expect.stringContaining("--elements"),
    result: { kind: "usage_error", exitCode: 2 },
  });
  expect(readFileSync(elements)).toEqual(original);
  expect(readFileSync(source)).toEqual(original);
});

it.skipIf(process.platform === "win32")(
  "keeps a board outside the captured page's mounts",
  async () => {
    const project = mkdtempSync(join(dir, "unmounted-"));
    writeFileSync(join(project, "index.html"), readFileSync(join(dir, "index.html")));
    mkdirSync(join(project, "boards"));
    const source = join(project, "boards/plan.src");
    const board = join(project, "boards/plan.html");
    writeFileSync(source, "<h1>Plan</h1>");
    symlinkSync("plan.src", board);
    await expect(run({ dir: project, elements: source })).rejects.toMatchObject({
      result: { kind: "usage_error", exitCode: 2 },
    });
    expect(readFileSync(board, "utf8")).toBe("<h1>Plan</h1>");
  },
);

it.each([
  '{"version":1,"frames":[{"path":"draft","time":0,"width":1,"height":1,"elements":["notes"]}]}',
  '{"version":1,"frames":[{"path":"draft","time":0,"width":1,"height":1,"elements":[],"title":"keep"}]}',
  "notes",
  '{"version":1,"frames":[{"title":"draft"}]}',
  '{"version":2,"frames":[]}',
])("preserves unrelated elements output containing %s", async (contents) => {
  const file = join(dir, "other.json");
  writeFileSync(file, contents);
  await expect(run({ elements: file })).rejects.toMatchObject({
    result: { kind: "usage_error", exitCode: 2 },
  });
  expect(readFileSync(file, "utf8")).toBe(contents);
});

it.skipIf(process.platform === "win32")(
  "clears a separate stale list when the input link loops",
  async () => {
    const loop = join(dir, "loop");
    symlinkSync("loop", loop);
    const stale = join(dir, "old-list.json");
    writeFileSync(stale, '{"version":1,"frames":[]}');
    await expect(run({ dir: loop, elements: stale })).rejects.toThrow();
    expect(existsSync(stale)).toBe(false);
  },
);

it("keeps a file created while the snapshot was running", () => {
  const file = join(dir, "arrived.json");
  writeFileSync(file, "other writer");
  expect(() => writeElementsFile(file, [], new Map())).toThrow();
  expect(readFileSync(file, "utf8")).toBe("other writer");
});

it("removes an older elements file before capturing, and rejects an unwritable path", async () => {
  const stale = join(dir, "stale.json");
  writeFileSync(stale, '{"version":1,"frames":[]}');
  await run({ elements: stale });
  expect(JSON.parse(readFileSync(stale, "utf8")).frames).toHaveLength(1);
  await run({ elements: stale, dir: join(dir, "missing-project") }).catch(() => undefined);
  expect(existsSync(stale)).toBe(false);
  const blocker = join(dir, "blocker");
  writeFileSync(blocker, "a file, not a folder");
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  const failed = await Promise.resolve(
    snapshotCommand.run?.({
      args: { dir, at: "1", json: true, elements: join(blocker, "e.json") },
    } as never),
  ).then(
    () => null,
    (error: unknown) => error,
  );
  vi.restoreAllMocks();
  expect(String(failed)).toMatch(/--elements cannot write/);
  expect(existsSync(join(blocker, "e.json"))).toBe(false);
}, 120_000);

const ffmpeg = findFFmpeg();
it.skipIf(!ffmpeg && !process.env.HF_TEST_ON_CI)(
  "lists a video by its own tag and selector, not its injected frame",
  async () => {
    const videoDir = join(dir, "video");
    mkdirSync(videoDir, { recursive: true });
    execFileSync(ffmpeg!, [
      "-y",
      "-f",
      "lavfi",
      "-i",
      "testsrc=size=160x90:rate=30:duration=2",
      "-pix_fmt",
      "yuv420p",
      join(videoDir, "clip.mp4"),
    ]);
    writeFileSync(
      join(videoDir, "index.html"),
      `<!doctype html><html><body style="margin:0;background:#000">
<div id="root" data-composition-id="main" data-start="0" data-duration="2" data-width="320" data-height="180" style="position:relative;width:320px;height:180px">
  <video id="v" class="clip" src="clip.mp4" data-start="0" data-duration="2" data-track-index="0" muted style="position:absolute;left:0;top:0;width:160px;height:90px"></video>
  <video id="own" class="clip" src="clip.mp4" data-start="0" data-duration="2" data-track-index="1" muted style="position:absolute;left:160px;top:0;width:160px;height:90px;clip-path:inset(0 50% 0 0)"></video>
  <div style="position:absolute;left:0;top:90px;width:160px;height:90px;clip-path:inset(0 50% 0 0)"><video id="wrapped" class="clip" src="clip.mp4" data-start="0" data-duration="2" data-track-index="2" muted style="position:absolute;left:0;top:0;width:160px;height:90px"></video></div>
</div>
<script>
  window.__timelines = window.__timelines || {};
  window.__timelines["main"] = { pause() {}, time() { return 0; }, duration() { return 2; }, seek() {} };
</script></body></html>`,
    );
    const file = join(videoDir, "elements.json");
    await run({ dir: videoDir, output: join(videoDir, "out"), at: "1", elements: file });
    const [frame] = (JSON.parse(readFileSync(file, "utf8")) as Sidecar).frames;
    const media = frame!.elements.filter((e) => e.kind === "media");
    expect(new Map(media.map((e) => [e.selector, [e.tag, e.box]]))).toEqual(
      new Map([
        ["#v", ["video", [0, 0, 0.5, 0.5]]],
        ["#own", ["video", [0.5, 0, 0.75, 0.5]]],
        ["#wrapped", ["video", [0, 0.5, 0.25, 1]]],
      ]),
    );
  },
  120_000,
);
