import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, it, vi } from "vitest";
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
    expect(bySelector(later!, "text").get("#late")?.label).toBe("Late");
  } finally {
    vi.restoreAllMocks();
  }
}, 120_000);
