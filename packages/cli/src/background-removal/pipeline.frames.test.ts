import { EventEmitter, once } from "node:events";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { setImmediate as nextTurn } from "node:timers/promises";
import { afterEach, expect, it, vi } from "vitest";
import { applyMask, createSession } from "./inference.js";
import { render } from "./pipeline.js";

const { spawn } = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock("node:child_process", async (load) => ({
  ...(await load<typeof import("node:child_process")>()),
  spawn,
}));
vi.mock("../browser/ffmpeg.js", () => ({
  findFFmpeg: () => "ffmpeg",
  findFFprobe: () => "ffprobe",
}));
vi.mock("../utils/cancellableProcess.js", () => ({
  runCancellableProcess: async () => ({ stdout: JSON.stringify({ streams: [{}] }) }),
}));
vi.mock("@hyperframes/engine", async (load) => ({
  ...(await load<typeof import("@hyperframes/engine")>()),
  extractMediaMetadata: async () => ({ width: 32, height: 32, fps: 2, durationSeconds: 1 }),
}));
vi.mock("./inference.js", async (load) => ({
  ...(await load<typeof import("./inference.js")>()),
  createSession: vi.fn(),
}));

const pixels = 32 * 32;
const colors = [17, 98];
let dir: string;
afterEach(() => {
  spawn.mockReset();
  rmSync(dir, { recursive: true, force: true });
});

function child(stdin?: Writable) {
  const proc = Object.assign(new EventEmitter(), {
    stdin,
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: vi.fn(() => exit(null, "SIGKILL")),
  });
  let exited = false;
  function exit(code: number | null, signal: string | null = null, holdStderr = false) {
    if (exited) return;
    exited = true;
    stdin?.destroy();
    proc.stdout.destroy();
    proc.emit("exit", code, signal);
    if (holdStderr) return;
    proc.stderr.end(code === 1 ? " late detail" : "");
    proc.emit("close", code, signal);
  }
  if (stdin) stdin.on("finish", () => exit(0));
  else proc.stdout.on("end", () => exit(0));
  return { proc, exit };
}

function encoder(highWaterMark = 16384) {
  const frames: Buffer[] = [];
  let consume: ((error?: Error) => void) | undefined;
  const stdin = new Writable({
    highWaterMark,
    write(chunk: Buffer, _encoding, done) {
      // The pipe owns this exact buffer until it completes the write.
      const finish = (error?: Error) => {
        frames.push(Buffer.from(chunk));
        done(error);
      };
      if (frames.length) return finish();
      consume = finish;
      stdin.emit("pending");
    },
  });
  const pending = once(stdin, "pending");
  return {
    ...child(stdin),
    stdin,
    frames,
    pending,
    release(error?: Error) {
      expect(consume).toBeDefined();
      consume!(error);
      consume = undefined;
    },
  };
}

function start(outputs: ReturnType<typeof encoder>[], holdDecoder = false, gate?: Promise<void>) {
  dir = mkdtempSync(join(tmpdir(), "hf-frames-"));
  const decoder = child();
  spawn.mockReturnValueOnce(decoder.proc);
  for (const output of outputs) {
    spawn.mockImplementationOnce((_: string, args: string[]) => {
      writeFileSync(args.at(-1)!, "encoded");
      return output.proc;
    });
  }
  const fg = Buffer.alloc(pixels * 4);
  const bg = Buffer.alloc(pixels * 4);
  const close = vi.fn(async () => {});
  const processFrame = vi.fn(async (rgb: Buffer, _w: number, _h: number, background?: boolean) => {
    if (gate) await gate;
    return applyMask(rgb, Buffer.alloc(pixels, rgb[0]! + 1), fg, background ? bg : null, pixels);
  });
  vi.mocked(createSession).mockResolvedValueOnce({
    provider: "test",
    close,
    process: processFrame,
  });
  const files = outputs.map((_, i) => join(dir, i ? "plate.mov" : "cutout.webm"));
  for (const f of files) writeFileSync(f, "previous");
  decoder.proc.stdout.write(Buffer.concat(colors.map((c) => Buffer.alloc(pixels * 3, c))));
  if (!holdDecoder) decoder.proc.stdout.end();
  const result = render({
    inputPath: join(dir, "in.mp4"),
    outputPath: files[0]!,
    backgroundOutputPath: files[1],
  });
  return { decoder, files, close, processFrame, result };
}

it.each(["cutout only", "cutout first", "plate first"])(
  "keeps each accepted frame intact, %s",
  async (order) => {
    const outputs = order === "cutout only" ? [encoder()] : [encoder(), encoder()];
    const { result } = start(outputs);
    await outputs[0]!.pending;
    await nextTurn();
    for (const output of outputs) {
      expect(output.stdin.writableLength).toBeGreaterThan(0);
      expect(output.stdin.writableNeedDrain).toBe(false);
    }
    for (const output of order === "plate first" ? [...outputs].reverse() : outputs) {
      output.release();
      await nextTurn();
    }
    expect((await result).framesProcessed).toBe(2);
    outputs.forEach(({ frames }, i) => {
      expect(frames).toHaveLength(2);
      colors.forEach((c, n) => {
        const expected = Buffer.alloc(pixels * 4, Buffer.from([c, c, c, i ? 254 - c : c + 1]));
        expect(frames[n]![0]).toBe(c);
        expect(frames[n]!.equals(expected)).toBe(true);
      });
    });
  },
);

it.each([
  ["cutout", 0, "EPIPE"],
  ["cutout on a named pipe", 0, "EOF"],
  ["plate", 1, "ECONNRESET"],
  ["cutout while plate is blocked", 0, null],
  ["plate while cutout is blocked", 1, null],
] as const)("rejects when the %s encoder fails before drain", async (_, failedIndex, code) => {
  const siblingBlocked = code === null;
  const outputs = [encoder(1), encoder(1)];
  const failed = outputs[failedIndex]!;
  const sibling = outputs[1 - failedIndex]!;
  const { result, decoder, files, close } = start(outputs, true);
  const outcome = result.catch((error: Error) => error.message);
  await Promise.all(outputs.map((o) => o.pending));
  const blocked = siblingBlocked ? sibling : failed;
  expect(blocked.stdin.writableNeedDrain).toBe(true);
  expect(decoder.proc.stdout.destroyed).toBe(false);
  (siblingBlocked ? failed : sibling).release();
  if (!siblingBlocked) {
    failed.release(Object.assign(new Error("write " + code), { code }));
    await nextTurn();
  }
  failed.proc.stderr.write("bad output");
  failed.exit(1);
  try {
    const label = failedIndex ? "ffmpeg background encoder" : "ffmpeg encoder";
    expect(await Promise.race([outcome, nextTurn("pending")])).toContain(
      label + " exited with code 1: bad output late detail",
    );
    expect(decoder.proc.kill).toHaveBeenCalledOnce();
    expect(sibling.proc.kill).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
    expect(readdirSync(dir)).toHaveLength(files.length);
    for (const f of files) expect(readFileSync(f, "utf8")).toBe("previous");
  } finally {
    if (siblingBlocked) sibling.release();
    decoder.proc.stdout.end();
  }
});

it("waits for backpressure to clear before reusing a frame", async () => {
  const output = encoder(1);
  const plate = encoder();
  const { result, processFrame } = start([output, plate]);
  await output.pending;
  await nextTurn();
  expect(output.stdin.writableNeedDrain).toBe(true);
  expect(processFrame).toHaveBeenCalledOnce();
  output.release();
  await nextTurn();
  expect(processFrame).toHaveBeenCalledOnce();
  plate.release();
  expect((await result).framesProcessed).toBe(2);
  expect(output.frames.map((frame) => frame[0])).toEqual(colors);
});

it.each([true, false])(
  "finishes active inference before closing a failed render (stderr open %s)",
  async (held) => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const output = encoder();
    const write = vi.spyOn(output.stdin, "write");
    const { result, processFrame, close } = start([output], true, gate);
    const outcome = result.catch((error: Error) => error.message);
    await nextTurn();
    expect(processFrame).toHaveBeenCalledOnce();
    output.proc.stderr.write("encoder failure");
    output.exit(null, "SIGTERM", held);
    if (!held) await nextTurn();
    expect(close).not.toHaveBeenCalled();
    release();
    expect(await outcome).toContain("ffmpeg encoder killed by SIGTERM: encoder failure");
    expect(write).not.toHaveBeenCalled();
    expect(close).toHaveBeenCalledOnce();
  },
);

it.each([false, true])(
  "interrupts a waiting encoder if the decoder fails (broken pipe %s)",
  async (broken) => {
    const output = encoder(1);
    const { result, decoder } = start([output], true);
    const outcome = result.catch((error: Error) => error.message);
    await output.pending;
    if (broken) {
      output.release(Object.assign(new Error("write EPIPE"), { code: "EPIPE" }));
      await nextTurn();
    }
    decoder.exit(1);
    expect(await Promise.race([outcome, nextTurn("pending")])).toContain(
      "ffmpeg decoder exited with code 1",
    );
    expect(output.proc.kill).toHaveBeenCalledOnce();
    if (!broken) output.release();
  },
);

it("reports a decoder spawn failure even when the OS could not create pipes", async () => {
  spawn.mockImplementationOnce(() => {
    const proc = Object.assign(new EventEmitter(), { kill: vi.fn() });
    process.nextTick(() => proc.emit("error", new Error("spawn EMFILE")));
    return proc;
  });
  const { result, close } = start([encoder()]);
  await expect(result).rejects.toThrow("spawn EMFILE");
  expect(close).toHaveBeenCalledOnce();
});

it("stops already running processes when the second encoder cannot start", async () => {
  const source = child();
  const first = encoder();
  spawn
    .mockReturnValueOnce(source.proc)
    .mockReturnValueOnce(first.proc)
    .mockImplementationOnce(() => {
      throw new Error("cannot spawn encoder");
    });
  const { result } = start([first, encoder()]);
  await expect(result).rejects.toThrow("cannot spawn encoder");
  expect(first.proc.kill).toHaveBeenCalledOnce();
  expect(source.proc.kill).toHaveBeenCalledOnce();
});

it("does not hang when another process inherits the failed encoder's stderr", async () => {
  const output = encoder(1);
  const { result } = start([output], true);
  const outcome = result.catch((error: Error) => error.message);
  await output.pending;
  output.exit(1, null, true);
  try {
    expect(await Promise.race([outcome, nextTurn("pending")])).toContain(
      "ffmpeg encoder exited with code 1",
    );
    expect(output.proc.stderr.destroyed).toBe(true);
  } finally {
    output.proc.stderr.end();
    output.release();
  }
});
