// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProducerLogger } from "../logger.js";

const fonts = vi.hoisted(() => ({ loggers: [] as unknown[] }));

vi.mock("@hyperframes/core/fonts/embed", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@hyperframes/core/fonts/embed")>();
  return {
    ...actual,
    injectDeterministicFontFaces: async (
      html: string,
      options: Parameters<typeof actual.injectDeterministicFontFaces>[1] = {},
    ) => {
      fonts.loggers.push(options.logger);
      return html;
    },
  };
});

import { compileForRender } from "./htmlCompiler.js";

// The font pass reports `[INFO] [Compiler] Fetched … font face(s)`: it must go to the
// render job's logger (warn-level on a normal run), not the producer's info-level default.
describe("compileForRender font logging", () => {
  let projectDir: string;

  beforeEach(() => {
    projectDir = mkdtempSync(join(tmpdir(), "hf-font-logger-"));
    fonts.loggers.length = 0;
    writeFileSync(
      join(projectDir, "index.html"),
      `<!doctype html><html><head></head><body>
<div id="root" data-composition-id="root" data-width="320" data-height="180" data-duration="1"></div>
</body></html>`,
    );
  });

  afterEach(() => rmSync(projectDir, { recursive: true, force: true }));

  it("hands font loading the caller's logger", async () => {
    const log: ProducerLogger = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() };
    await compileForRender(projectDir, join(projectDir, "index.html"), join(projectDir, ".dl"), {
      log,
    });
    expect(fonts.loggers).toEqual([log]);
  });
});
