import { EventEmitter } from "node:events";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import * as fs from "node:fs";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const { spawnMock, probeMock, processFrameMock, closeSessionMock } = vi.hoisted(() => ({
  spawnMock: vi.fn(),
  probeMock: vi.fn(),
  processFrameMock: vi.fn(async () => ({ fg: Buffer.alloc(24), bg: null as Buffer | null })),
  closeSessionMock: vi.fn(async () => undefined),
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  return { ...actual, lstatSync: vi.fn(actual.lstatSync), renameSync: vi.fn(actual.renameSync) };
});
vi.mock("node:child_process", () => ({ spawn: spawnMock }));
vi.mock("../browser/ffmpeg.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../browser/ffmpeg.js")>()),
  findFFmpeg: () => "/fake/bin/ffmpeg",
  findFFprobe: () => "/fake/bin/ffprobe",
}));
vi.mock("../utils/cancellableProcess.js", () => ({ runCancellableProcess: probeMock }));
vi.mock("./inference.js", () => ({
  createSession: async () => ({
    provider: "test",
    process: processFrameMock,
    close: closeSessionMock,
  }),
}));
vi.mock("@hyperframes/engine", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@hyperframes/engine")>()),
  extractMediaMetadata: async () => ({ width: 3, height: 2, fps: 10, durationSeconds: 0.1 }),
}));

import { render } from "./pipeline.js";

async function simulateZeroInodes() {
  const actual = await vi.importActual<typeof import("node:fs")>("node:fs");

  vi.mocked(fs.lstatSync).mockImplementation(((path: fs.PathLike, options?: fs.StatOptions) => {
    const entry = actual.lstatSync(path, options);
    if (entry && typeof entry.ino === "bigint") entry.ino = 0n;
    return entry;
  }) as typeof fs.lstatSync);
}

function fakeFfmpeg(stdout: Readable, output?: string) {
  const proc = Object.assign(new EventEmitter(), {
    stdout,
    stderr: new EventEmitter(),
    stdin: new Writable({ write: (_chunk, _encoding, done) => done() }),
    kill: vi.fn(),
  });
  if (output) writeFileSync(output, "encoded frame");
  queueMicrotask(() => proc.emit("exit", 0, null));
  return proc;
}

describe("background-removal decoded orientation", () => {
  let dir: string;
  const rgb = Buffer.from([255, 0, 0, 0, 255, 0, 0, 0, 255, 255, 255, 0, 0, 255, 255, 255, 0, 255]);

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "hf-background-orientation-"));
    vi.clearAllMocks();
    spawnMock.mockReset();
    probeMock.mockResolvedValue({ stdout: JSON.stringify({ streams: [{}] }), stderr: "" });
    spawnMock
      .mockImplementationOnce(() => fakeFfmpeg(Readable.from([rgb])))
      .mockImplementationOnce((_, args: string[]) => fakeFfmpeg(Readable.from([]), args.at(-1)));
  });

  afterEach(() => {
    vi.mocked(fs.lstatSync).mockReset();
    rmSync(dir, { recursive: true, force: true });
  });

  it.each([
    ["Cutout.png", "cutout.png"],
    ["σ.png", "ς.png"],
    ["café.png", "cafe\u0301.png"],
  ])(
    "rejects %s and %s before inference when the volume treats them as aliases",
    async (cutout, plate) => {
      const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
      vi.mocked(fs.lstatSync).mockImplementation(((path: fs.PathLike, options?: fs.StatOptions) =>
        actual.lstatSync(String(path).replace(plate, cutout), options)) as typeof fs.lstatSync);
      await expect(
        render({
          inputPath: join(dir, "photo.jpg"),
          outputPath: join(dir, cutout),
          backgroundOutputPath: join(dir, plate),
        }),
      ).rejects.toThrow(/different path/);
      expect(probeMock).not.toHaveBeenCalled();
      expect(fs.readdirSync(dir)).toEqual([]);
    },
  );

  it.each(["same name", "hard link", "linked directory"])(
    "preserves the cutout input when output refers to it (%s)",
    async (alias) => {
      const inputPath = join(dir, "photo.png");
      writeFileSync(inputPath, "original");
      let outputPath = inputPath;
      if (alias === "hard link") {
        outputPath = join(dir, "cutout.png");
        fs.linkSync(inputPath, outputPath);
      } else if (alias === "linked directory") {
        symlinkSync(dir, join(dir, "alias"), "junction");
        outputPath = join(dir, "alias", "photo.png");
      }
      await expect.soft(render({ inputPath, outputPath })).rejects.toThrow(/different.*input/);
      expect.soft(processFrameMock).not.toHaveBeenCalled();
      expect(readFileSync(inputPath, "utf8")).toBe("original");
    },
  );

  it.each(["photo.png", "cutout.png"])(
    "rejects a plate alias of %s before inference",
    async (name) => {
      const alias = join(dir, "alias");
      symlinkSync(dir, alias, "junction");
      const inputPath = join(dir, "photo.png");
      writeFileSync(inputPath, "photo");
      await expect(
        render({
          inputPath,
          outputPath: join(dir, "cutout.png"),
          backgroundOutputPath: join(alias, name),
        }),
      ).rejects.toThrow(/different path/);
      expect(processFrameMock).not.toHaveBeenCalled();
      expect(readFileSync(inputPath, "utf8")).toBe("photo");
    },
  );

  it("keeps an existing cutout when the plate cannot be published", async () => {
    const outputPath = join(dir, "cutout.png");
    const backgroundOutputPath = join(dir, "plate.png");
    writeFileSync(outputPath, "original");
    spawnMock.mockImplementationOnce((_, args: string[]) => {
      mkdirSync(backgroundOutputPath);
      return fakeFfmpeg(Readable.from([]), args.at(-1));
    });
    await expect(
      render({ inputPath: join(dir, "photo.jpg"), outputPath, backgroundOutputPath }),
    ).rejects.toThrow();
    expect(readFileSync(outputPath, "utf8")).toBe("original");
  });

  it("releases the cutout lock when another writer holds the plate", async () => {
    const outputPath = join(dir, "cutout.png");
    const backgroundOutputPath = join(dir, "plate.png");
    writeFileSync(outputPath, "original");
    mkdirSync(backgroundOutputPath + ".hf-publish.lock");
    spawnMock.mockImplementationOnce((_, args: string[]) =>
      fakeFfmpeg(Readable.from([]), args.at(-1)),
    );
    await expect(
      render({ inputPath: join(dir, "photo.jpg"), outputPath, backgroundOutputPath }),
    ).rejects.toThrow(/Output busy/);
    expect(readFileSync(outputPath, "utf8")).toBe("original");
    expect(fs.existsSync(outputPath + ".hf-publish.lock")).toBe(false);
    expect(fs.existsSync(backgroundOutputPath + ".hf-publish.lock")).toBe(true);
  });

  it.each([false, true])(
    "restores the prior cutout on plate failure (zero inode %s)",
    async (zero) => {
      if (zero) await simulateZeroInodes();
      const outputPath = join(dir, "cutout.png");
      const backgroundOutputPath = join(dir, "plate.png");
      writeFileSync(outputPath, "original");
      writeFileSync(backgroundOutputPath, "old plate");
      spawnMock.mockImplementationOnce(() => fakeFfmpeg(Readable.from([])));
      await expect(
        render({ inputPath: join(dir, "photo.jpg"), outputPath, backgroundOutputPath }),
      ).rejects.toMatchObject({ code: "ENOENT" });
      expect(readFileSync(outputPath, "utf8")).toBe("original");
      expect(readFileSync(backgroundOutputPath, "utf8")).toBe("old plate");
    },
  );

  it.each([false, true])(
    "keeps a newer render after plate failure (zero inode %s)",
    async (zero) => {
      if (zero) await simulateZeroInodes();
      const outputPath = join(dir, "cutout.png");
      const backgroundOutputPath = join(dir, "plate.png");
      const actual = await vi.importActual<typeof import("node:fs")>("node:fs");
      writeFileSync(outputPath, "old");
      const newer = join(dir, "new.png");
      writeFileSync(newer, "newer content");
      spawnMock.mockImplementationOnce(() => fakeFfmpeg(Readable.from([])));
      const rename = vi.mocked(fs.renameSync);
      rename.mockImplementation((from, to) => {
        if (to === backgroundOutputPath) actual.renameSync(newer, outputPath);
        actual.renameSync(from, to);
      });
      try {
        await expect(
          render({ inputPath: join(dir, "photo.jpg"), outputPath, backgroundOutputPath }),
        ).rejects.toThrow();
        expect(readFileSync(outputPath, "utf8")).toBe("newer content");
      } finally {
        rename.mockImplementation(actual.renameSync);
      }
    },
  );

  it.runIf(process.platform === "linux").each(["movie.mp4", "SUBJECT.webm", "linked.mp4"])(
    "allows distinct case-sensitive output names with %s",
    async (name) => {
      spawnMock.mockImplementationOnce((_, args: string[]) =>
        fakeFfmpeg(Readable.from([]), args.at(-1)),
      );
      const outputPath = join(dir, "Subject.webm");
      const backgroundOutputPath = join(dir, "subject.webm");
      const inputPath = join(dir, name);
      if (name === "linked.mp4") symlinkSync(join(dir, "missing"), backgroundOutputPath);
      writeFileSync(inputPath, "input");
      await render({ inputPath, outputPath, backgroundOutputPath });
      expect(readFileSync(inputPath, "utf8")).toBe("input");
      expect(fs.statSync(outputPath).ino).not.toBe(fs.statSync(backgroundOutputPath).ino);
    },
  );

  it("encodes both PNGs from one inference on a still", async () => {
    const outputPath = join(dir, "cutout.png");
    const backgroundOutputPath = join(dir, "plate.png");
    processFrameMock.mockResolvedValueOnce({ fg: Buffer.alloc(24), bg: Buffer.alloc(24, 255) });
    spawnMock.mockImplementationOnce((_, args: string[]) =>
      fakeFfmpeg(Readable.from([]), args.at(-1)),
    );
    const result = await render({
      inputPath: join(dir, "photo.jpg"),
      outputPath,
      backgroundOutputPath,
    });
    expect(processFrameMock).toHaveBeenCalledTimes(1);
    expect(processFrameMock).toHaveBeenCalledWith(rgb, 3, 2, true);
    expect(result).toMatchObject({ outputPath, backgroundOutputPath, framesProcessed: 1 });
    for (const path of [outputPath, backgroundOutputPath]) {
      expect(readFileSync(path, "utf8")).toBe("encoded frame");
    }
  });

  it.each([
    { rotation: 90, width: 2, height: 3 },
    { rotation: -90, width: 2, height: 3 },
    { rotation: 270, width: 2, height: 3 },
    { rotation: -270, width: 2, height: 3 },
    { rotation: 0, width: 3, height: 2 },
    { rotation: 180, width: 3, height: 2 },
    { rotation: 45, width: 3, height: 2 },
  ])(
    "uses decoded dimensions for a $rotation° display matrix",
    async ({ rotation, width, height }) => {
      probeMock.mockResolvedValue({
        stdout: JSON.stringify({
          streams: [{ side_data_list: [{ side_data_type: "Display Matrix", rotation }] }],
        }),
        stderr: "",
      });

      const result = await render({
        inputPath: join(dir, "phone.mp4"),
        outputPath: join(dir, "cutout.webm"),
      });

      expect(result.framesProcessed).toBe(1);
      expect(processFrameMock).toHaveBeenCalledWith(rgb, width, height, false);
      const encoderArgs = spawnMock.mock.calls[1]?.[1];
      expect(encoderArgs).toContain(`${width}x${height}`);
      expect(closeSessionMock).toHaveBeenCalledOnce();
    },
  );

  it.each(["90", "270"])("honors a legacy rotate=%s tag", async (rotate) => {
    probeMock.mockResolvedValue({
      stdout: JSON.stringify({ streams: [{ tags: { rotate } }] }),
      stderr: "",
    });

    await render({ inputPath: join(dir, "phone.mov"), outputPath: join(dir, "cutout.mov") });

    expect(processFrameMock).toHaveBeenCalledWith(rgb, 2, 3, false);
    expect(spawnMock.mock.calls[1]?.[1]).toContain("2x3");
  });

  it("gives the display matrix priority over a conflicting legacy tag", async () => {
    probeMock.mockResolvedValue({
      stdout: JSON.stringify({
        streams: [
          {
            tags: { rotate: "90" },
            side_data_list: [{ side_data_type: "Display Matrix", rotation: 0 }],
          },
        ],
      }),
      stderr: "",
    });

    await render({ inputPath: join(dir, "phone.mp4"), outputPath: join(dir, "cutout.webm") });

    expect(processFrameMock).toHaveBeenCalledWith(rgb, 3, 2, false);
  });

  it("preserves dimensions for a video without rotation metadata", async () => {
    await render({ inputPath: join(dir, "landscape.mp4"), outputPath: join(dir, "cutout.webm") });

    expect(processFrameMock).toHaveBeenCalledWith(rgb, 3, 2, false);
  });

  it("keeps the existing still-image path", async () => {
    await render({ inputPath: join(dir, "portrait.png"), outputPath: join(dir, "cutout.png") });

    expect(processFrameMock).toHaveBeenCalledWith(rgb, 3, 2, false);
    expect(probeMock).not.toHaveBeenCalled();
  });
});
