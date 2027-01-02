import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, expect, it, vi } from "vitest";
import snapshotCommand from "./snapshot.js";

const roots: string[] = [];

afterAll(() => {
  for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function project(script: string, withGsap = false): string {
  const root = mkdtempSync(join(tmpdir(), "hf-snapshot-page-error-"));
  roots.push(root);
  if (withGsap) {
    const core = createRequire(resolve(__dirname, "../../../core/package.json"));
    copyFileSync(core.resolve("gsap/dist/gsap.min.js"), join(root, "gsap.min.js"));
  }
  writeFileSync(
    join(root, "index.html"),
    `<!doctype html><html><body style="margin:0;background:#1b3a6b">
<div id="root" data-composition-id="main" data-start="0" data-duration="5" data-width="320" data-height="180" style="width:320px;height:180px"></div>
${withGsap ? '<script src="gsap.min.js"></script>' : ""}
<script>
${script}
</script></body></html>`,
  );
  return root;
}

function throwingOnUpdate(message: string): string {
  return `
  const state = { x: 0 };
  const tl = gsap.timeline({
    paused: true,
    onUpdate() {
      if (tl.time() > 0.5) throw new Error(${JSON.stringify(message)});
    },
  });
  tl.to(state, { x: 100, duration: 5, ease: "none" }, 0);
  window.__timelines = { main: tl };
`;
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

it("warns when onUpdate throws while seeking", async () => {
  const root = project(throwingOnUpdate("onUpdate boom"), true);

  const envelope = await snapshot(root);

  expect(envelope.frames).toHaveLength(1);
  expect(envelope.warnings).toEqual(
    expect.arrayContaining([expect.stringContaining("The page threw: onUpdate boom")]),
  );
}, 120_000);

it("prints a load error that recurs on seek only once", async () => {
  const root = project(
    `setTimeout(() => { throw new Error("dup load seek"); }, 0);` +
      throwingOnUpdate("dup load seek"),
    true,
  );

  const envelope = await snapshot(root);

  expect(envelope.frames).toHaveLength(1);
  expect((envelope.warnings ?? []).filter((w) => w.includes("dup load seek"))).toHaveLength(1);
}, 120_000);
