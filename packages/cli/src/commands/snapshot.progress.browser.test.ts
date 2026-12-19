import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import snapshotCommand from "./snapshot.js";

const root = mkdtempSync(join(tmpdir(), "hf-snapshot-progress-"));

afterAll(() => rmSync(root, { recursive: true, force: true }));

beforeAll(() => {
  writeFileSync(
    join(root, "index.html"),
    `<!doctype html><html><body style="margin:0;background:#000">
<div id="root" data-composition-id="main" data-start="0" data-duration="5" data-width="320" data-height="180" style="position:relative;width:320px;height:180px">
  <div id="before" data-start="0" data-duration="3.35" data-track-index="0" style="position:absolute;inset:0;background:red"></div>
  <div id="after" data-start="3.35" data-duration="1.65" data-track-index="0" style="position:absolute;inset:0;background:blue;transform:translateX(-1000px)"></div>
</div>
<script>
  window.__timelines = { main: {
    pause() {}, time() { return 0; }, duration() { return 5; },
    seek(t) {
      document.getElementById("after").style.transform = t < 3.35 ? "translateX(-1000px)" : "none";
    }
  } };
</script></body></html>`,
  );
});

it("prints a progress line on stderr as each frame starts, and keeps stdout one --json envelope", async () => {
  const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
  const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    await snapshotCommand.run?.({
      args: {
        dir: root,
        at: "1,2.5",
        end: false,
        json: true,
        output: join(root, "out"),
        describe: "false",
        "browser-gpu": false,
      },
    } as never);
    const progress = error.mock.calls
      .map(([line]) => String(line))
      .filter((line) => line.startsWith("[hyperframes] snapshot:"));

    expect(progress).toEqual([
      "[hyperframes] snapshot: frame 1/2 at 1s",
      "[hyperframes] snapshot: frame 2/2 at 2.5s",
    ]);
    expect(log).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(log.mock.calls[0]?.[0])).frames).toHaveLength(2);
  } finally {
    vi.restoreAllMocks();
  }
}, 120_000);

it("retains frame numbers and exact times in JSON, and validates the whole set before clearing", async () => {
  const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const output = join(root, "numbered");
  const run = (list: string, fps: string) =>
    snapshotCommand.run?.({
      args: {
        dir: root,
        "at-frame": list,
        fps,
        json: true,
        output,
        describe: "false",
        "browser-gpu": false,
      },
    } as never);
  try {
    await run("101,0,100,101", "30000/1001");
    const first = join(output, "frame-101-at-3.37s.png");
    const previous = join(output, "frame-100-at-3.337s.png");
    expect(JSON.parse(String(log.mock.calls[0]?.[0])).frames).toEqual([
      { frame: 101, time: 101101 / 30000, path: first },
      { frame: 0, time: 0, path: join(output, "frame-00-at-0s.png") },
      { frame: 100, time: 100100 / 30000, path: previous },
    ]);
    const pixel = (path: string) => sharp(path).resize(1, 1).removeAlpha().raw().toBuffer();
    expect(await pixel(previous)).toEqual(Buffer.from([255, 0, 0]));
    expect(await pixel(first)).toEqual(Buffer.from([0, 0, 255]));
    const saved = readFileSync(first);
    log.mockClear();
    await expect(run("12,150", "30")).rejects.toMatchObject({ name: "CliRuntimeError" });
    expect(JSON.parse(String(log.mock.calls[0]?.[0])).error.message).toContain("Frame 150");
    expect(readFileSync(first)).toEqual(saved);
  } finally {
    vi.restoreAllMocks();
  }
}, 120_000);

it("reports only frame 120 when the zoom target is offscreen at frame 0", async () => {
  const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  const output = join(root, "zoom");
  try {
    await snapshotCommand.run?.({
      args: {
        dir: root,
        "at-frame": "0,120",
        fps: "30",
        zoom: "#after",
        json: true,
        output,
        describe: "false",
        "browser-gpu": false,
      },
    } as never);
    const file = "frame-120-at-4s.png";
    expect(readdirSync(output).filter((name) => name.endsWith(".png"))).toEqual([file]);
    expect(JSON.parse(String(log.mock.calls[0]?.[0])).frames).toEqual([
      { frame: 120, time: 4, path: join(output, file) },
    ]);
  } finally {
    vi.restoreAllMocks();
  }
}, 120_000);
