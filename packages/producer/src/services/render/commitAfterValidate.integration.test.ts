/** A render that dies after its film validated still leaves that film at the output. Needs Chrome + ffmpeg. */

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it, vi } from "vitest";
import { getFfmpegBinary, resolveConfig } from "@hyperframes/engine";
import { createRenderJob, executeRenderJob } from "../renderOrchestrator.js";

vi.mock("./perfSummary.js", async (original) => ({
  ...(await original<typeof import("./perfSummary.js")>()),
  // The first step after validation: the render dies there, as one did on Windows with 0xC0000005.
  buildRenderPerfSummary: () => {
    throw new Error("died after the film validated");
  },
}));

const HAS_FFMPEG = spawnSync(getFfmpegBinary(), ["-version"]).status === 0;

const COMPOSITION = `<!DOCTYPE html>
<html><head><style>body { margin: 0; background: #224; }</style></head>
<body>
  <div id="root" data-composition-id="main" data-start="0" data-duration="1"
    data-width="160" data-height="90" data-fps="10" data-no-timeline></div>
</body></html>
`;

describe.skipIf(!HAS_FFMPEG)("a render that dies after its film validated", () => {
  const root = mkdtempSync(join(tmpdir(), "hf-commit-after-validate-"));
  afterAll(() => rmSync(root, { recursive: true, force: true }));

  // fails without the fix: the film stayed in the hidden transaction folder and the output was never written.
  it("leaves the validated film at the output path", async () => {
    writeFileSync(join(root, "index.html"), COMPOSITION);
    const output = join(root, "out.mp4");
    const job = createRenderJob({
      fps: 10,
      quality: "draft",
      format: "mp4",
      hdrMode: "force-sdr",
      workers: 1,
      logger: { info() {}, warn() {}, error() {}, debug() {} },
      producerConfig: resolveConfig({ browserGpuMode: "software" }),
    });

    await expect(executeRenderJob(job, root, output)).rejects.toThrow(/after the film validated/);

    expect(existsSync(output)).toBe(true);
    expect(statSync(output).size).toBeGreaterThan(0);
    expect(readdirSync(root).filter((name) => name.includes(".hf-transaction-"))).toEqual([]);
  }, 120_000);
});
