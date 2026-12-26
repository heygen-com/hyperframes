import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, expect, it, vi } from "vitest";

const trackSnapshotRun = vi.hoisted(() => vi.fn());
vi.mock("../telemetry/events.js", async (importActual) => ({
  ...(await importActual<typeof import("../telemetry/events.js")>()),
  trackSnapshotRun,
}));

const opening = vi.hoisted(() => ({ waitsMs: 0, again: false }));
vi.mock("../capture/captureCompositionFrame.js", async (importActual) => {
  const actual = await importActual<typeof import("../capture/captureCompositionFrame.js")>();
  const openSettledCompositionPage: typeof actual.openSettledCompositionPage = async (...args) => {
    await new Promise((settle) => setTimeout(settle, opening.waitsMs));
    return actual.openSettledCompositionPage(...args);
  };
  return { ...actual, openSettledCompositionPage };
});
vi.mock("../capture/renderTransitions.js", async (importActual) => ({
  ...(await importActual<typeof import("../capture/renderTransitions.js")>()),
  onlyPreviewShowsTransitions: async () => opening.again,
}));

import snapshotCommand, { prelaunchBrowserForSnapshot } from "./snapshot.js";

const root = mkdtempSync(join(tmpdir(), "hf-snapshot-warm-"));
afterAll(() => rmSync(root, { recursive: true, force: true }));
afterEach(() => vi.restoreAllMocks());

const page = (width: number) => `<!doctype html><html><body style="margin:0">
<div id="root" data-composition-id="main" data-start="0" data-duration="2" data-width="${width}" data-height="180" style="width:${width}px;height:180px"></div>
<script>
  window.__timelines = { main: { pause() {}, time() { return 0; }, duration() { return 2; }, seek() {} } };
</script></body></html>`;

async function snapshotTimes(waitingFor: number) {
  for (const method of ["log", "error", "warn"] as const)
    vi.spyOn(console, method).mockImplementation(() => undefined);
  trackSnapshotRun.mockClear();
  writeFileSync(join(root, "index.html"), page(waitingFor));
  const waiting = await prelaunchBrowserForSnapshot([root, "--no-browser-gpu"]);
  await waiting?.launched;
  writeFileSync(join(root, "index.html"), page(320));
  const args = { dir: root, at: "1", end: false, json: true, output: join(root, "out") };
  await snapshotCommand.run?.({
    args: { ...args, describe: "false", "browser-gpu": false },
  } as never);
  expect(trackSnapshotRun).toHaveBeenCalledOnce();
  const { stageMs, openMs, warm } = trackSnapshotRun.mock.calls[0]![0];
  const parts = openMs.history + openMs.bundle + openMs.browser + openMs.load;
  expect(parts).toBeCloseTo(stageMs.open, 3);
  return { openMs, warm };
}

it.each([
  { name: "used", waitingFor: 320, warm: true },
  { name: "refused, because the film's size changed since", waitingFor: 640, warm: false },
])(
  "says whether the browser that was waiting drew the snapshot: $name",
  async ({ waitingFor, warm }) => {
    expect((await snapshotTimes(waitingFor)).warm).toBe(warm);
  },
  120_000,
);

it("counts the browser started for a page opened again as browser time, not as loading", async () => {
  Object.assign(opening, { waitsMs: 300, again: true });
  try {
    const { openMs } = await snapshotTimes(320);
    expect(openMs.browser).toBeGreaterThanOrEqual(595);
  } finally {
    Object.assign(opening, { waitsMs: 0, again: false });
  }
}, 120_000);
