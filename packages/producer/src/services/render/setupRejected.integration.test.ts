// A one-pass render whose composition rejects its own setup reports it as the author's, not to be retried,
// unless the setup already passed earlier in the same render. Needs Chrome: integration lane.

import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { resolveConfig } from "@hyperframes/engine";
import { createRenderJob, executeRenderJob } from "../renderOrchestrator.js";
import { extractSafeRenderErrorMetadata } from "../../server.js";
import { NO_FFMPEG } from "../../__test_utils__/ffmpeg.js";

/** A 160x90 film whose setup promise passes or rejects as `setupScript` decides. No root duration in `probed` films. */
function film(dir: string, setupScript: string, probed: boolean): string {
  mkdirSync(join(dir, "assets"), { recursive: true });
  copyFileSync(
    resolve(import.meta.dirname, "../../../../core/node_modules/gsap/dist/gsap.min.js"),
    join(dir, "assets/gsap.min.js"),
  );
  writeFileSync(
    join(dir, "index.html"),
    `<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8" /><script src="assets/gsap.min.js"></script>
<style>html, body { margin: 0; width: 160px; height: 90px; background: #000; }</style></head>
<body>
  <div id="main" data-composition-id="main" data-width="160" data-height="90" data-start="0"${probed ? "" : ' data-duration="4"'}>
    <div id="box" class="clip" data-start="0" data-duration="4" style="width: 40px; height: 40px; background: #fff"></div>
  </div>
  <script>
    ${setupScript}
    window.__hf = window.__hf || {};
    window.__hf.buildReady = { scene };
    const tl = gsap.timeline({ paused: true });
    tl.to("#box", { x: 100, duration: 4 }, 0);
    window.__timelines = window.__timelines || {};
    window.__timelines["main"] = tl;
  </script>
</body>
</html>
`,
  );
  return dir;
}

async function renderFailure(dir: string, workers: number): Promise<unknown> {
  const job = createRenderJob({
    fps: 30,
    quality: "draft",
    format: "mp4",
    workers,
    producerConfig: resolveConfig({ browserGpuMode: "software" }),
  });
  try {
    await executeRenderJob(job, dir, join(dir, "out.mp4"));
  } catch (error) {
    return error;
  }
  throw new Error("expected the render to fail");
}

/** The `code` of the error and of each cause under it. */
function causeCodes(error: unknown): unknown[] {
  const codes: unknown[] = [];
  for (
    let seen = error, depth = 0;
    seen instanceof Error && depth < 6;
    seen = seen.cause, depth++
  ) {
    codes.push((seen as { code?: unknown }).code);
  }
  return codes;
}

let root: string;
// Answers "pass" to the first page that asks and "reject" to every later one.
let setupAnswers: Server;
let asked = 0;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "hf-setup-rejected-"));
  setupAnswers = createServer((_request, response) => {
    response.writeHead(200, { "access-control-allow-origin": "*", "content-type": "text/plain" });
    response.end(asked++ === 0 ? "pass" : "reject");
  });
  await new Promise<void>((done) => setupAnswers.listen(0, "127.0.0.1", done));
});

beforeEach(() => {
  asked = 0;
});

afterAll(async () => {
  await new Promise((done) => setupAnswers.close(done));
  if (root) rmSync(root, { recursive: true, force: true });
});

/** A setup script that passes or rejects as the server answers. `first` runs before it. */
function asksSetupAnswers(first = ""): string {
  const { port } = setupAnswers.address() as AddressInfo;
  return `${first}
    const ask = new XMLHttpRequest();
    ask.open("GET", "http://127.0.0.1:${port}/setup", false);
    ask.send();
    const scene = ask.responseText === "pass" ? Promise.resolve() : Promise.reject(new Error("no scene"));`;
}

describe.skipIf(NO_FFMPEG)("a one-pass render whose composition rejects its own setup", () => {
  it("reports the author's setup failure, not to be retried", async () => {
    const dir = film(
      join(root, "always"),
      `const scene = Promise.reject(new Error("no scene"));`,
      false,
    );
    const error = await renderFailure(dir, 1);
    expect((error as Error).message).toContain("no scene");
    expect(extractSafeRenderErrorMetadata(error)).toEqual({
      errorCode: "COMPOSITION_SETUP_REJECTED",
      errorOwner: "user",
      retryable: false,
    });
  }, 120_000);

  // No root duration: the probe's page passes. A declared duration skips the probe: a capture worker's page passes.
  it.each([
    ["the probe", "after-probe", true],
    ["a capture worker", "after-worker", false],
  ])(
    "leaves a rejection after %s passed the setup open to a retry",
    async (_page, name, probed) => {
      const dir = film(join(root, name), asksSetupAnswers(), probed);
      const error = await renderFailure(dir, 2);
      expect((error as Error).message).toContain("no scene");
      // One page passed; the capture workers' pages rejected.
      expect(asked).toBeGreaterThan(1);
      expect(extractSafeRenderErrorMetadata(error)).toBeUndefined();
      expect(causeCodes(error)).not.toContain("COMPOSITION_SETUP_REJECTED");
    },
    120_000,
  );

  // The transitions line sends the render through the shader compositor check, whose page opens first:
  // a declared duration skips the probe.
  it("leaves a rejection after the shader compositor check passed the setup open to a retry", async () => {
    const dir = film(
      join(root, "after-shader-check"),
      asksSetupAnswers("window.__hf = window.__hf || {}; window.__hf.transitions = [];"),
      false,
    );
    const error = await renderFailure(dir, 1);
    expect((error as Error).message).toContain("no scene");
    // The check's page passed; the capture page rejected.
    expect(asked).toBeGreaterThan(1);
    expect(extractSafeRenderErrorMetadata(error)).toBeUndefined();
    expect(causeCodes(error)).not.toContain("COMPOSITION_SETUP_REJECTED");
  }, 120_000);
});
