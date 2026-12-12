import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, expect, it, vi } from "vitest";
import snapshotCommand from "./snapshot.js";

const roots: string[] = [];

afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function project(script: string): string {
  const root = mkdtempSync(join(tmpdir(), "hf-snapshot-page-error-"));
  roots.push(root);
  writeFileSync(
    join(root, "index.html"),
    `<!doctype html><html><body style="margin:0;background:#1b3a6b">
<div id="root" data-composition-id="main" data-start="0" data-duration="5" data-width="320" data-height="180" style="width:320px;height:180px"></div>
<script>
${script}
</script></body></html>`,
  );
  return root;
}

async function snapshot(root: string): Promise<{ frames: unknown[]; warnings?: string[] }> {
  const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  try {
    await snapshotCommand.run?.({
      args: {
        dir: root,
        at: "1",
        end: false,
        json: true,
        output: join(root, "out"),
        describe: "false",
        "browser-gpu": false,
      },
    } as never);
    return JSON.parse(String(log.mock.calls[0]?.[0]));
  } finally {
    vi.restoreAllMocks();
  }
}

it("warns when the page script throws before registering the timeline", async () => {
  const root = project(`
  const rows = [1, 2, 3];
  rows[5].toString();
  window.__timelines = { main: { pause() {}, time() { return 0; }, duration() { return 5; }, seek() {} } };
`);

  const envelope = await snapshot(root);

  expect(envelope.frames).toHaveLength(1);
  expect(envelope.warnings).toEqual(
    expect.arrayContaining([
      expect.stringContaining("The page threw: Cannot read properties of undefined"),
    ]),
  );
}, 120_000);

it("adds no page-error warning when the script registers cleanly", async () => {
  const root = project(`
  window.__timelines = { main: { pause() {}, time() { return 0; }, duration() { return 5; }, seek() {} } };
`);

  const envelope = await snapshot(root);

  expect(envelope.frames).toHaveLength(1);
  expect((envelope.warnings ?? []).join("\n")).not.toContain("The page threw");
}, 120_000);
