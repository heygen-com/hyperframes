import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { backgroundRenderArgs, startBackgroundRender } from "./backgroundRender.js";
import { testProcessIsAlive, waitForTestCondition } from "./processTestUtils.js";

const here = (name: string) => fileURLToPath(new URL(name, import.meta.url));
let projectDir: string;

beforeEach(() => {
  projectDir = mkdtempSync(join(tmpdir(), "hf-background-render-"));
});
afterEach(() => {
  rmSync(projectDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe("background render", () => {
  it("passes every flag on in order except --background and --json", () => {
    expect(
      backgroundRenderArgs(
        "cli.js render film --background -q high --json -o a.mp4 --background=true".split(" "),
      ),
    ).toEqual(["cli.js", "render", "film", "-q", "high", "-o", "a.mp4"]);
    expect(backgroundRenderArgs(["render", "--background", "-o"])).toEqual(["render", "-o"]);
  });

  // The fixture watches its ancestors as a render does, so it lives on only when started as detached.
  it("keeps running 5 s after its launcher exited", async () => {
    const outputPath = join(projectDir, "out.mp4");
    const readyPath = join(projectDir, "ready.json");
    const launcher = [
      `import { startBackgroundRender } from ${JSON.stringify(pathToFileURL(here("backgroundRender.ts")).href)};`,
      "const [projectDir, ...argv] = process.argv.slice(1);",
      "console.log(JSON.stringify(await startBackgroundRender(argv, projectDir)));",
    ].join("\n");
    const fixture = ["--import", "tsx", here("renderCancellation.fixture.ts")];
    const { stdout, stderr } = spawnSync(
      process.execPath,
      ["--import", "tsx", "--input-type=module", "--eval", launcher, projectDir].concat(
        fixture,
        outputPath,
        readyPath,
        "14000",
      ),
      { encoding: "utf8" },
    );
    expect(stdout, stderr).toContain('"pid"');
    const { pid, logPath } = JSON.parse(stdout);
    try {
      await new Promise((resolve) => setTimeout(resolve, 5_000));
      expect(testProcessIsAlive(pid), readFileSync(logPath, "utf8")).toBe(true);
      await waitForTestCondition(() => existsSync(outputPath) && !testProcessIsAlive(pid), 15_000);
    } finally {
      if (testProcessIsAlive(pid)) process.kill(pid, "SIGKILL");
    }
  }, 60_000);

  it("rejects with the exit code and the log of a render that dies at once", async () => {
    const dies = ["--eval", 'console.log("@hf-x"); console.error("no such film"); process.exit(3)'];
    const started = startBackgroundRender(dies, projectDir, undefined, 15_000);
    await expect(started).rejects.toMatchObject({
      result: { exitCode: 3 },
      message: expect.stringMatching(/exit code 3; see .*\.log\n(Process .*\n)?no such film$/m),
    });
    await expect(started).rejects.not.toThrow("@hf-x");
  });

  it("reports SIGINT during the wait as a stop", async () => {
    const started = startBackgroundRender(["--eval", "setTimeout(() => {}, 30_000)"], projectDir);
    process.emit("SIGINT", "SIGINT");
    await expect(started).rejects.toMatchObject({
      code: "background_render_stopped",
      result: { exitCode: 130 },
      message: expect.stringMatching(new RegExp(`stopped; see .*-${process.pid}\\.log$`)),
    });
  });
});
