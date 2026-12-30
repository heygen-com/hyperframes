import { afterEach, beforeEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";

import {
  assertArchiveFits,
  measuredSize,
  refusedSize,
  logsTick,
  resolveCloudFpsArg,
  parseAspectRatioFlag,
  reencodeProgressLines,
  resolveAspectRatioForSubmit,
  validateDryRunSource,
  type ProjectInputSource,
} from "./render.js";
import { CliRuntimeError, CliUsageError } from "../../utils/commandResult.js";

const cliEntry = resolve(fileURLToPath(import.meta.url), "..", "..", "..", "cli.ts");

// errorBox writes to console; silence it so test output stays clean.
beforeEach(() => {
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
});

function writeComposition(width: number, height: number): string {
  const dir = mkdtempSync(join(tmpdir(), "hf-cloud-render-test-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(
    join(dir, "index.html"),
    `<!doctype html><html><body><div data-composition-id="main" data-width="${width}" data-height="${height}"></div></body></html>`,
    "utf-8",
  );
  return dir;
}

describe("resolveCloudFpsArg", () => {
  const withFps = (fps: string) => {
    const dir = writeComposition(1920, 1080);
    writeFileSync(
      join(dir, "index.html"),
      `<!doctype html><html><body><div data-composition-id="main" data-fps="${fps}" data-width="1920" data-height="1080"></div></body></html>`,
    );
    return { kind: "dir", dir } as const;
  };

  it("reads the root data-fps when --fps is absent", () => {
    expect(resolveCloudFpsArg(withFps("24"), undefined, undefined)).toBe("24");
  });
  it("lets an explicit --fps win", () => {
    expect(resolveCloudFpsArg(withFps("24"), "60", undefined)).toBe("60");
  });
  it("leaves the server default when data-fps is absent or fractional", () => {
    expect(
      resolveCloudFpsArg({ kind: "dir", dir: writeComposition(1, 1) }, undefined, undefined),
    ).toBeUndefined();
    expect(resolveCloudFpsArg(withFps("29.97"), undefined, undefined)).toBeUndefined();
  });
});

describe("logsTick", () => {
  it("logs a long render once a minute while its status holds, so a slow render does not read as a hang", () => {
    const logged = { status: "rendering", at: 2_000 };
    expect(logsTick("rendering", 30_000, logged)).toBe(false);
    expect(logsTick("rendering", 62_000, logged)).toBe(true);
    expect(logsTick("completed", 3_000, logged)).toBe(true);
  });
});

describe("validateDryRunSource", () => {
  it("accepts a local directory and rejects already-uploaded sources", () => {
    expect(() => validateDryRunSource({ kind: "dir", dir: "." }, true)).not.toThrow();
    expect(() => validateDryRunSource({ kind: "asset_id", assetId: "asst_123" }, true)).toThrow(
      CliUsageError,
    );
    expect(() =>
      validateDryRunSource({ kind: "url", url: "https://example.com/project.zip" }, true),
    ).toThrow(CliUsageError);
  });
});

describe("cloud render --dry-run", () => {
  it("reports the real archive without contacting the cloud", () => {
    const dir = writeComposition(1920, 1080);
    try {
      writeFileSync(
        join(dir, "index.html"),
        `<!doctype html><html data-composition-variables='[{"id":"title","type":"string","label":"Title","default":"x"}]'><body><div data-composition-id="main" data-width="1920" data-height="1080"></div></body></html>`,
        "utf-8",
      );
      writeFileSync(join(dir, "asset.bin"), "archive-input", "utf-8");
      const result = spawnSync(
        "bun",
        [
          "run",
          cliEntry,
          "cloud",
          "render",
          dir,
          "--dry-run",
          "--json",
          "--variables",
          '{"extra":1}',
        ],
        {
          encoding: "utf-8",
          timeout: 30_000,
          env: {
            ...process.env,
            CI: "1",
            HEYGEN_API_URL: "http://127.0.0.1:1",
            HYPERFRAMES_NO_UPDATE_CHECK: "1",
          },
        },
      );

      expect(result.status).toBe(0);
      const payload = JSON.parse(result.stdout) as {
        archive: {
          file_count: number;
          size_bytes: number;
          upload_limit_bytes: number;
          files_bytes: number;
          files_limit_bytes: number;
          exceeds_upload_limit: boolean;
          size_basis: string;
          largest_files: Array<{ path: string; size_bytes: number }>;
        };
      };
      expect(payload.archive.file_count).toBe(2);
      expect(payload.archive.size_bytes).toBeGreaterThan(0);
      expect(payload.archive.upload_limit_bytes).toBe(3 * 2 ** 30);
      expect(payload.archive.files_bytes).toBe(
        payload.archive.largest_files.reduce((sum, file) => sum + file.size_bytes, 0),
      );
      expect(payload.archive.files_limit_bytes).toBe(3_200_739_328);
      expect(payload.archive.exceeds_upload_limit).toBe(false);
      expect(payload.archive.size_basis).toBe("zip");
      expect(payload.archive.largest_files.map((file) => file.path)).toContain("asset.bin");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("cloud render --dry-run of an imported project", () => {
  it("leaves out an outside file an imported page references, and names it", () => {
    const root = mkdtempSync(join(tmpdir(), "hf-cloud-render-received-"));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const dir = join(root, "p");
    mkdirSync(join(dir, ".hyperframes"), { recursive: true });
    writeFileSync(join(root, "notes.txt"), "outside");
    writeFileSync(
      join(dir, "index.html"),
      `<!doctype html><html><body><div data-composition-id="main" data-width="1920" data-height="1080"><link href="../notes.txt"></div></body></html>`,
    );
    writeFileSync(
      join(dir, ".hyperframes", "received-files.json"),
      JSON.stringify({ files: ["index.html"] }),
    );
    const result = spawnSync(
      "bun",
      ["run", cliEntry, "cloud", "render", dir, "--dry-run", "--json"],
      {
        encoding: "utf-8",
        timeout: 30_000,
        env: {
          ...process.env,
          CI: "1",
          HEYGEN_API_URL: "http://127.0.0.1:1",
          HYPERFRAMES_NO_UPDATE_CHECK: "1",
          HOME: root,
        },
      },
    );

    expect(result.status).toBe(0);
    const { archive } = JSON.parse(result.stdout) as { archive: { file_count: number } };
    expect(archive.file_count).toBe(1);
    expect(result.stderr).toContain(
      "index.html references ../notes.txt, which leads outside the project and came in with an imported project; it was left out of the upload.",
    );
  });
});

describe("cloud render --dry-run with heavy media", () => {
  it("sends every file in the zip when the project fits, with no uploads", () => {
    const dir = writeComposition(1920, 1080);
    writeFileSync(
      join(dir, "index.html"),
      `<!doctype html><html><body><div data-composition-id="main" data-width="1920" data-height="1080"><video src="clip.mp4"></video></div></body></html>`,
      "utf-8",
    );
    const mp4Header = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from("ftypisom")]);
    writeFileSync(
      join(dir, "clip.mp4"),
      Buffer.concat([mp4Header, Buffer.alloc(6 * 1024 * 1024 - mp4Header.length, 1)]),
    );
    writeFileSync(join(dir, "unused-take.mp4"), Buffer.concat([mp4Header, Buffer.alloc(1024, 2)]));
    const result = spawnSync(
      "bun",
      ["run", cliEntry, "cloud", "render", dir, "--dry-run", "--json"],
      {
        encoding: "utf-8",
        timeout: 30_000,
        env: {
          ...process.env,
          CI: "1",
          HEYGEN_API_URL: "http://127.0.0.1:1",
          HYPERFRAMES_NO_UPDATE_CHECK: "1",
          HOME: dir,
        },
      },
    );

    expect(result.status).toBe(0);
    const { archive } = JSON.parse(result.stdout) as {
      archive: {
        file_count: number;
        size_bytes: number;
        offloaded_media: Array<{ path: string; action: string; size_bytes: number }>;
        largest_files: Array<{ path: string; size_bytes: number }>;
      };
    };
    // One zip is faster than any per-file upload, so media leaves it only when the zip would not fit.
    expect(archive.offloaded_media).toEqual([]);
    expect(archive.largest_files.map((file) => file.path)).toEqual([
      "clip.mp4",
      "unused-take.mp4",
      "index.html",
    ]);
  });
});

describe("cloud render --dry-run with a file over 4 GiB left in the zip", () => {
  it("reports it as over the limit without reading it", () => {
    const dir = writeComposition(1920, 1080);
    // A mention nothing can rewrite keeps the file in the zip.
    writeFileSync(
      join(dir, "index.html"),
      `<script>play("raw/take" + ".mov")</script>${readFileSync(join(dir, "index.html"), "utf-8")}`,
    );
    mkdirSync(join(dir, "raw"));
    writeFileSync(join(dir, "raw", "take.mov"), "");
    truncateSync(join(dir, "raw", "take.mov"), 2 ** 32 + 1);
    const result = spawnSync(
      "bun",
      ["run", cliEntry, "cloud", "render", dir, "--dry-run", "--json"],
      {
        encoding: "utf-8",
        timeout: 60_000,
        env: {
          ...process.env,
          CI: "1",
          HEYGEN_API_URL: "http://127.0.0.1:1",
          HYPERFRAMES_NO_UPDATE_CHECK: "1",
          HOME: dir,
        },
      },
    );

    expect(result.status).toBe(0);
    const { archive } = JSON.parse(result.stdout) as {
      archive: {
        files_bytes: number;
        files_limit_bytes: number;
        exceeds_upload_limit: boolean;
        size_basis: string;
        largest_files: Array<{ path: string; size_bytes: number }>;
      };
    };
    expect(archive.files_bytes).toBeGreaterThan(2 ** 32 + 1);
    expect(archive.files_limit_bytes).toBe(3_200_739_328);
    expect(archive.exceeds_upload_limit).toBe(true);
    expect(archive.size_basis).toBe("staged_media");
    expect(archive.largest_files[0]).toEqual({ path: "raw/take.mov", size_bytes: 2 ** 32 + 1 });
  });

  it("refuses the upload with a code and the exact sizes in the --json failure", () => {
    const dir = writeComposition(1920, 1080);
    writeFileSync(
      join(dir, "index.html"),
      `<script>play("raw/take" + ".mov")</script>${readFileSync(join(dir, "index.html"), "utf-8")}`,
    );
    mkdirSync(join(dir, "raw"));
    writeFileSync(join(dir, "raw", "take.mov"), "");
    truncateSync(join(dir, "raw", "take.mov"), 2 ** 32 + 1);
    const result = spawnSync("bun", ["run", cliEntry, "cloud", "render", dir, "--json"], {
      encoding: "utf-8",
      timeout: 60_000,
      env: {
        ...process.env,
        CI: "1",
        HEYGEN_API_URL: "http://127.0.0.1:1",
        HEYGEN_API_BASE: "http://127.0.0.1:1",
        HEYGEN_API_KEY: "test",
        HYPERFRAMES_NO_UPDATE_CHECK: "1",
        HOME: dir,
      },
    });

    expect(result.status).toBe(1);
    const { error } = JSON.parse(result.stdout) as {
      error: { code: string; hint: string; details: Record<string, number | string> };
    };
    expect(error.code).toBe("archive_too_large");
    expect(error.details.files_limit_bytes).toBe(3_200_739_328);
    expect(error.details.files_bytes).toBeGreaterThan(2 ** 32 + 1);
  });
});

describe("assertArchiveFits", () => {
  const LIMIT = 3 * 2 ** 30;
  it("reports a stopped zip as a lower bound, not a count of staged files", () => {
    expect(refusedSize({ sizeBytes: LIMIT + 1, partial: true }, "zip").basis).toBe("partial_zip");
  });
  it("passes an archive at the limit and fails one over it, naming its largest files", () => {
    expect(() => assertArchiveFits({ sizeBytes: LIMIT, basis: "zip" }, [])).not.toThrow();
    const errors = vi.mocked(console.error);
    const logs = vi.mocked(console.log);
    expect(() =>
      assertArchiveFits({ sizeBytes: LIMIT + 1, basis: "zip" }, [
        { path: "data/scan.tiff", size_bytes: 190 * 1024 * 1024 },
      ]),
    ).toThrow(CliRuntimeError);
    expect([...errors.mock.calls, ...logs.mock.calls].flat().join("\n")).toContain(
      "data/scan.tiff",
    );
  });

  it.each([
    ["zip", "The zip is"],
    ["projected_zip", "The zip would be"],
  ] as const)(
    "refuses %s one byte over the limit with its exact size and basis",
    (basis, words) => {
      const errors = vi.mocked(console.error);
      errors.mockClear();
      const refused = (() => {
        try {
          assertArchiveFits({ sizeBytes: LIMIT + 1, basis }, []);
        } catch (error) {
          return error;
        }
      })();
      const printed = errors.mock.calls.flat().join("\n");
      expect(printed).toContain(words);
      expect(printed).toContain("3.1 GB, over the 3.0 GB upload limit.");
      expect(printed).toContain("Largest files left to upload:");
      expect(refused).toMatchObject({
        code: "archive_too_large",
        details: {
          size_bytes: LIMIT + 1,
          size_basis: basis,
          upload_limit_bytes: LIMIT,
        },
      });
    },
  );

  it("says a size is the media on disk when no zip was built", () => {
    expect(refusedSize({ archive: { buffer: Buffer.alloc(1) }, sizeBytes: 1 }, "zip").basis).toBe(
      "zip",
    );
    expect(refusedSize({ archive: {}, sizeBytes: 1 }, "projected_zip").basis).toBe("projected_zip");
    expect(refusedSize({ sizeBytes: 1 }, "zip").basis).toBe("staged_media");
  });

  it("names the largest files with control characters, line feeds included, as visible escapes", () => {
    const esc = String.fromCharCode(27);
    const errors = vi.mocked(console.error);
    errors.mockClear();
    expect(() =>
      assertArchiveFits({ sizeBytes: LIMIT + 1, basis: "zip" }, [
        { path: `a${esc}[2J\n  190.0 MB  b.tiff`, size_bytes: 190 * 1024 * 1024 },
      ]),
    ).toThrow(CliRuntimeError);
    const printed = errors.mock.calls.flat().join("\n");

    expect(printed.replace(new RegExp(`${esc}\\[[0-9;]*m`, "g"), "")).not.toContain(esc);
    expect(printed).toContain("a\\x1b[2J\\x0a  190.0 MB  b.tiff");
  });
});

describe("parseAspectRatioFlag", () => {
  it("takes any W:H and refuses anything else as a usage error", () => {
    expect(parseAspectRatioFlag("2:1")).toBe("2:1");
    expect(parseAspectRatioFlag("16:9")).toBe("16:9");
    expect(() => parseAspectRatioFlag("wide")).toThrow(CliUsageError);
    expect(() => parseAspectRatioFlag("0:1")).toThrow(CliUsageError);
  });
});

describe("resolveAspectRatioForSubmit — non-local sources", () => {
  it("trusts an explicit flag for asset_id / url", () => {
    const asset: ProjectInputSource = { kind: "asset_id", assetId: "a" };
    expect(resolveAspectRatioForSubmit(asset, undefined, "9:16", true)).toBe("9:16");
    const url: ProjectInputSource = { kind: "url", url: "https://x/z.zip" };
    expect(resolveAspectRatioForSubmit(url, undefined, undefined, true)).toBeUndefined();
  });
});

describe("resolveAspectRatioForSubmit — local dir", () => {
  it("auto-detects from composition dims when no explicit flag", () => {
    const dir = writeComposition(1920, 1080);
    expect(resolveAspectRatioForSubmit({ kind: "dir", dir }, undefined, undefined, true)).toBe(
      "16:9",
    );
    const tall = writeComposition(1080, 1920);
    expect(
      resolveAspectRatioForSubmit({ kind: "dir", dir: tall }, undefined, undefined, true),
    ).toBe("9:16");
  });

  it("accepts an explicit flag that matches the composition", () => {
    const dir = writeComposition(1920, 1080);
    expect(resolveAspectRatioForSubmit({ kind: "dir", dir }, undefined, "16:9", true)).toBe("16:9");
  });

  it("rejects an explicit flag that conflicts with the composition", () => {
    const dir = writeComposition(1920, 1080);
    expect(() => resolveAspectRatioForSubmit({ kind: "dir", dir }, undefined, "1:1", true)).toThrow(
      CliRuntimeError,
    );
  });

  it("rejects an explicit flag when the composition ratio is unsupported (no-match)", () => {
    // 1080×1350 is 4:5 — not one of 16:9 / 9:16 / 1:1, so detection is `no-match`.
    const dir = writeComposition(1080, 1350);
    expect(() =>
      resolveAspectRatioForSubmit({ kind: "dir", dir }, undefined, "9:16", true),
    ).toThrow(CliRuntimeError);
  });

  it("keeps a 2:1 composition's own size at 1080p and does not claim a 16:9 default", () => {
    const dir = writeComposition(1920, 960);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    expect(resolveAspectRatioForSubmit({ kind: "dir", dir }, undefined, undefined, false)).toBe(
      undefined,
    );
    const said = log.mock.calls.flat().join("\n");
    expect(said).toContain("2:1");
    expect(said).toContain("keeps that size");
    expect(said).not.toContain("16:9");
  });

  it("accepts --aspect-ratio 2:1 for a 2:1 composition", () => {
    const dir = writeComposition(1920, 960);
    expect(resolveAspectRatioForSubmit({ kind: "dir", dir }, undefined, "2:1", true)).toBe(
      undefined,
    );
  });

  it("refuses a 4k render of a 2:1 composition before upload, since no 4K preset fits it", () => {
    const dir = writeComposition(1920, 960);
    expect(() =>
      resolveAspectRatioForSubmit({ kind: "dir", dir }, undefined, undefined, true, "4k"),
    ).toThrow(CliRuntimeError);
  });

  it.each([
    [1920, 1055],
    [1000, 980],
    [1055, 1920],
  ])(
    "refuses a 4k render of %ix%i, near a preset ratio but not one the 4K preset fits",
    (width, height) => {
      const dir = writeComposition(width, height);
      expect(() =>
        resolveAspectRatioForSubmit({ kind: "dir", dir }, undefined, undefined, true, "4k"),
      ).toThrow(CliRuntimeError);
    },
  );

  it.each([
    [1920, 1080, "16:9"],
    [1080, 1920, "9:16"],
    [1080, 1080, "1:1"],
  ])("sends %ix%i at 4k as %s", (width, height, ratio) => {
    const dir = writeComposition(width, height);
    expect(
      resolveAspectRatioForSubmit({ kind: "dir", dir }, undefined, undefined, true, "4k"),
    ).toBe(ratio);
  });

  it("keeps sending a near-16:9 composition's preset at 1080p, where the render keeps its own size", () => {
    const dir = writeComposition(1920, 1055);
    expect(resolveAspectRatioForSubmit({ kind: "dir", dir }, undefined, undefined, true)).toBe(
      "16:9",
    );
  });

  it("fails fast when the --composition entry is missing", () => {
    const dir = writeComposition(1920, 1080);
    expect(() =>
      resolveAspectRatioForSubmit(
        { kind: "dir", dir },
        "compositions/missing.html",
        undefined,
        true,
      ),
    ).toThrow(CliRuntimeError);
  });

  it("names the resolved entry path and project directory when the entry is missing", () => {
    const dir = writeComposition(1920, 1080);
    const printed = vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(() =>
      resolveAspectRatioForSubmit({ kind: "dir", dir }, "missing.html", undefined, true),
    ).toThrow(CliRuntimeError);
    const output = printed.mock.calls.flat().join("\n");
    expect(output).toContain(`resolves to ${resolve(dir, "missing.html")}`);
    expect(output).toContain(`project directory ${resolve(dir)}`);
  });
});

describe("reencodeProgressLines", () => {
  it("writes one JSON line on stderr per whole percent, and per second when the length is unknown", () => {
    const lines: string[] = [];
    vi.spyOn(console, "error").mockImplementation((line: string) => void lines.push(line));
    let clock = 0;
    const report = reencodeProgressLines(() => clock);

    report({ path: "take.mkv", doneSeconds: 0.5, totalSeconds: 100 });
    report({ path: "take.mkv", doneSeconds: 0.9, totalSeconds: 100 });
    report({ path: "take.mkv", doneSeconds: 1.2, totalSeconds: 100 });
    report({ path: "raw.mxf", doneSeconds: 3, totalSeconds: null });
    clock = 400;
    report({ path: "raw.mxf", doneSeconds: 3.5, totalSeconds: null });
    clock = 1200;
    report({ path: "raw.mxf", doneSeconds: 4, totalSeconds: null });

    expect(lines.map((line) => JSON.parse(line))).toEqual([
      {
        event: "reencode_progress",
        file: "take.mkv",
        percent: 0,
        done_seconds: 0.5,
        total_seconds: 100,
      },
      {
        event: "reencode_progress",
        file: "take.mkv",
        percent: 1,
        done_seconds: 1.2,
        total_seconds: 100,
      },
      {
        event: "reencode_progress",
        file: "raw.mxf",
        percent: null,
        done_seconds: 3,
        total_seconds: null,
      },
      {
        event: "reencode_progress",
        file: "raw.mxf",
        percent: null,
        done_seconds: 4,
        total_seconds: null,
      },
    ]);
    vi.restoreAllMocks();
  });
});

describe("measuredSize", () => {
  const moved = [{ path: "hero.png", size_bytes: 1, action: "upload" as const }];
  it.each([
    ["an upload that moved media", { archive: {}, sizeBytes: 5 }, true, moved, "zip"],
    ["a dry run that moves nothing", { archive: {}, sizeBytes: 5 }, false, [], "zip"],
    [
      "a dry run that would move media",
      { archive: {}, sizeBytes: 5 },
      false,
      moved,
      "projected_zip",
    ],
    ["no zip built, on an upload", { sizeBytes: 5 }, true, moved, "staged_media"],
    ["no zip built, on a dry run", { sizeBytes: 5 }, false, [], "staged_media"],
  ] as const)("labels %s", (_name, zip, uploading, offloaded, basis) => {
    const upload = uploading ? async () => ({ asset_id: "a", url: "u" }) : undefined;
    expect(measuredSize(zip, upload, [...offloaded])).toEqual({ sizeBytes: 5, basis });
  });
});
