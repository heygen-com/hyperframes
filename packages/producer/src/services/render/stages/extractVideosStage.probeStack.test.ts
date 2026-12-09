import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const { extractMediaMetadataMock } = vi.hoisted(() => ({ extractMediaMetadataMock: vi.fn() }));

vi.mock("@hyperframes/engine", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@hyperframes/engine")>();
  return { ...actual, extractMediaMetadata: extractMediaMetadataMock };
});

import { createConsoleLogger } from "../../../logger.js";
import { createRenderFileLogger } from "../../renderOrchestrator.js";
import { probeColorSpaceSafely } from "./extractVideosStage.js";

function spawnProbeThatThrows(): never {
  throw new TypeError('"error" is not a function');
}

describe("a failed HDR probe in the debug log", () => {
  const tempDirs: string[] = [];
  afterEach(() => {
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  it("keeps the warning line and adds the stack of the error and its cause", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-probe-stack-"));
    tempDirs.push(dir);
    const logPath = join(dir, "render.log");
    let thrown: unknown;
    try {
      spawnProbeThatThrows();
    } catch (error) {
      thrown = error;
    }
    extractMediaMetadataMock.mockRejectedValueOnce(
      new Error("probe wrapper failed", { cause: thrown }),
    );

    const colorSpace = await probeColorSpaceSafely(
      join(dir, "still.png"),
      createRenderFileLogger(logPath, createConsoleLogger("error")),
    );

    expect(colorSpace).toBeNull();
    const log = readFileSync(logPath, "utf8");
    expect(log).toContain(
      'WRN HDR color-space probe failed; treating source as SDR {"path":"' +
        join(dir, "still.png").replaceAll("\\", "\\\\") +
        '","error":"probe wrapper failed"}',
    );
    expect(log).toMatch(
      /DBG HDR color-space probe failed .*\[cause\]: TypeError: \\"error\\" is not a function/,
    );
    expect(log).toMatch(/DBG .*at spawnProbeThatThrows/);
  });
});
