import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import snapshotCommand from "./snapshot.js";

let dir: string;

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "hf-snapshot-alpha-"));
});

afterAll(() => rmSync(dir, { recursive: true, force: true }));

// White keeps its colour at every alpha, so each column's alpha is the only thing that can differ.
it("keeps every level of transparency exact", async () => {
  const levels = Array.from({ length: 256 }, (_, alpha) => alpha);
  const columns = levels.map(
    (alpha) =>
      `<i style="position:absolute;left:${alpha}px;top:0;width:1px;height:180px;background:rgba(255,255,255,${alpha / 255})"></i>`,
  );
  writeFileSync(
    join(dir, "index.html"),
    `<!doctype html><html><body style="margin:0">
<div data-composition-id="main" data-start="0" data-duration="2" data-width="320" data-height="180" style="position:relative;width:320px;height:180px">${columns.join("")}</div>
<script>window.__timelines = { main: { pause() {}, time: () => 0, duration: () => 2, seek() {} } };</script></body></html>`,
  );
  const output = join(dir, "out");
  const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
  const error = vi.spyOn(console, "error").mockImplementation(() => undefined);
  try {
    await snapshotCommand.run?.({
      args: { _: [], dir, at: "1", end: false, output, frames: "5", "browser-gpu": false },
      rawArgs: [],
      cmd: snapshotCommand,
    } as never);
  } finally {
    log.mockRestore();
    error.mockRestore();
  }
  const [frame] = readdirSync(output).filter((name) => name.startsWith("frame-"));
  const rgba = await sharp(join(output, frame!)).ensureAlpha().raw().toBuffer();
  expect(levels.map((x) => rgba[(90 * 320 + x) * 4 + 3])).toEqual(levels);
}, 120_000);
