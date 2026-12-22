import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, it } from "vitest";
import { testProcessIsAlive, waitForTestCondition } from "../utils/processTestUtils.js";

// fails without the fix: FFmpeg went on decoding after the CLI that asked for the frame was gone.
it.skipIf(process.platform === "win32")(
  "ends FFmpeg with the CLI that started it",
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-ffmpeg-stop-"));
    const [ffmpeg, cli, pidFile] = ["ffmpeg.cjs", "cli.mts", "pid"].map((name) => join(dir, name));
    const started = JSON.stringify(pidFile);
    writeFileSync(
      ffmpeg!,
      `require("node:fs").writeFileSync(${started}, String(process.pid)); setInterval(() => {}, 1000);`,
    );
    const capture = pathToFileURL(join(import.meta.dirname, "captureCompositionFrame.ts")).href;
    writeFileSync(
      cli!,
      `import { runFfmpegOnce } from ${JSON.stringify(capture)};
     void runFfmpegOnce(process.execPath, [${JSON.stringify(ffmpeg)}], 600_000);`,
    );
    const parent = spawn(process.execPath, ["--import", "tsx", cli!], { stdio: "ignore" });
    let pid = 0;
    try {
      await waitForTestCondition(
        () => existsSync(pidFile!) && readFileSync(pidFile!).length > 0,
        30_000,
      );
      pid = Number(readFileSync(pidFile!, "utf8"));
      expect(testProcessIsAlive(pid)).toBe(true);
      parent.kill("SIGKILL");
      await waitForTestCondition(() => !testProcessIsAlive(pid), 10_000);
    } finally {
      parent.kill("SIGKILL");
      if (pid && testProcessIsAlive(pid)) process.kill(pid, "SIGKILL");
      rmSync(dir, { recursive: true, force: true });
    }
  },
  60_000,
);
