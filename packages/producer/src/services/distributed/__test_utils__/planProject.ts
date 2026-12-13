import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getFfmpegBinary } from "@hyperframes/engine";

export function ffmpegOrThrow(args: string[]): void {
  const ffmpeg = spawnSync(getFfmpegBinary(), ["-nostdin", "-loglevel", "error", ...args]);
  if (ffmpeg.status !== 0) throw new Error(`ffmpeg fixture failed: ${ffmpeg.stderr?.toString()}`);
}

// `data-duration="1"` keeps the probe stage's `needsBrowser` gate false, so plan() runs without Chrome.
export const FIXTURE_HTML = `<!doctype html>
<html>
<head><meta charset="utf-8"><title>plan-test fixture</title></head>
<body>
  <div data-composition-id="root" data-width="320" data-height="240" data-duration="1">
    <p>plan-test fixture</p>
  </div>
</body>
</html>`;

/** A fresh run folder holding the fixture project; the caller removes `runRoot`. */
export function makePlanProject(): { runRoot: string; projectDir: string } {
  const runRoot = mkdtempSync(join(tmpdir(), "hf-plan-test-"));
  const projectDir = join(runRoot, "project");
  mkdirSync(projectDir, { recursive: true });
  writeFileSync(join(projectDir, "index.html"), FIXTURE_HTML, "utf-8");
  return { runRoot, projectDir };
}
