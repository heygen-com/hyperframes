import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  symlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { expect, it, vi } from "vitest";
import { CliUsageError, consumeCommandResult } from "../utils/commandResult.js";
import compare from "./compare.js";

const capture = vi.fn();
vi.mock("../capture/captureCompositionFrame.js", () => ({
  openSettledCompositionPage: async () => ({
    browser: { close: vi.fn() },
    page: {
      screenshot: async ({ path }: { path: string }) => {
        capture();
        await sharp({ create: { width: 4, height: 4, channels: 3, background: "red" } })
          .png()
          .toFile(path);
      },
    },
    renderReadyTimedOut: false,
  }),
}));
vi.mock("../utils/staticProjectServer.js", () => ({
  serveStaticProjectHtml: async () => ({ url: "http://localhost", close: vi.fn() }),
}));
vi.mock("../utils/bundleWithLocalizedFonts.js", () => ({
  bundleWithLocalizedFonts: async () => "",
}));
vi.mock("../telemetry/events.js", () => ({ trackCompareSheet: vi.fn() }));

function comparisonPaths(kind: string, dir: string, file: string, folder: string) {
  const sheet = join(dir, "sheet.jpg");
  if (kind === "folder link") {
    const link = join(dir, "current");
    symlinkSync(folder, link, "junction");
    return { paths: [file, link], out: link };
  }
  if (kind === "linked parent") {
    const nested = join(dir, "nested");
    mkdirSync(join(nested, "sub"), { recursive: true });
    writeFileSync(join(nested, "a.html"), "<body>nested</body>");
    symlinkSync(join(nested, "sub"), join(dir, "link"), "junction");
    return { paths: [join(dir, "link") + "/../a.html", folder], out: file };
  }
  if (kind === "hard link") linkSync(file, sheet);
  if (kind === "moved file") capture.mockImplementationOnce(() => renameSync(file, sheet));
  if (kind === "distinct") writeFileSync(sheet, "old sheet");
  const extra = kind === "beyond cap" ? Array<string>(16).fill(folder) : [];
  const out =
    kind === "folder"
      ? join(folder, "index.html")
      : ["file", "beyond cap"].includes(kind)
        ? file
        : sheet;
  return { paths: [...extra, file, folder], out };
}

it.each([
  "linked parent",
  "folder link",
  "file",
  "folder",
  "hard link",
  "moved file",
  "beyond cap",
  "distinct",
])("keeps composition inputs intact when the sheet targets %s", async (kind) => {
  const dir = mkdtempSync(join(tmpdir(), "hf-sheet-"));
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  try {
    const file = join(dir, "a.html");
    const folder = join(dir, "b");
    const index = join(folder, "index.html");
    mkdirSync(folder);
    writeFileSync(file, "<body>A</body>");
    writeFileSync(index, "<body>B</body>");
    const { paths, out } = comparisonPaths(kind, dir, file, folder);
    const result = await Promise.resolve(compare.run!({ args: { _: paths, out } } as never)).catch(
      (e: unknown) => e,
    );

    expect(readFileSync(kind === "moved file" ? out : file, "utf8")).toBe("<body>A</body>");
    expect(readFileSync(index, "utf8")).toBe("<body>B</body>");
    if (kind === "distinct") {
      expect(result).toBeUndefined();
      expect((await sharp(out).metadata()).format).toBe("jpeg");
    } else {
      expect(result).toBeInstanceOf(CliUsageError);
      expect(error).toHaveBeenCalledWith(expect.stringContaining("--out"));
      if (kind !== "moved file") expect(capture).not.toHaveBeenCalled();
    }
  } finally {
    error.mockRestore();
    log.mockRestore();
    capture.mockReset();
    consumeCommandResult();
    rmSync(dir, { recursive: true, force: true });
  }
});
