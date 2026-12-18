import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { findFfBinary } from "@hyperframes/parsers/ff-binaries";
import { decodeAudio, probeAudio } from "./decode.js";

const RATE = 8000;
const dir = mkdtempSync(join(tmpdir(), "hf-decode-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** Six channels of exactly representable floats; 64 KiB pipe reads split their 24-byte frames. */
const planes = Array.from({ length: 6 }, (_, c) =>
  Float32Array.from({ length: 10 * RATE }, (_, i) => c + i / 2 ** 20),
);

function floatWav(name: string): string {
  const data = Buffer.alloc(planes.length * planes[0]!.length * 4);
  planes.forEach((plane, c) =>
    plane.forEach((sample, i) => data.writeFloatLE(sample, (i * planes.length + c) * 4)),
  );
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + data.length, 4);
  header.write("WAVEfmt ", 8);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(3, 20);
  header.writeUInt16LE(planes.length, 22);
  header.writeUInt32LE(RATE, 24);
  header.writeUInt32LE(RATE * planes.length * 4, 28);
  header.writeUInt16LE(planes.length * 4, 32);
  header.writeUInt16LE(32, 34);
  header.write("data", 36);
  header.writeUInt32LE(data.length, 40);
  const path = join(dir, name);
  writeFileSync(path, Buffer.concat([header, data]));
  return path;
}

describe.skipIf(!findFfBinary("ffmpeg") || !findFfBinary("ffprobe"))("decodeAudio", () => {
  const path = floatWav("six.wav");

  it("keeps each channel apart", async () => {
    expect((await decodeAudio(path))?.signal.channels).toEqual(planes);
  });

  it("reads the whole track when the probe claims less of it", async () => {
    const stream = await probeAudio(path);
    const decoded = await decodeAudio(path, {}, { ...stream!, duration: 0.1 });
    expect(decoded?.signal.channels).toEqual(planes);
  });

  it("holds no more than the track when the probe claims far more of it", async () => {
    const stream = await probeAudio(path);
    const channels = (await decodeAudio(path, {}, { ...stream!, duration: 3600 }))?.signal.channels;
    expect(channels).toEqual(planes);
    for (const channel of channels!) expect(channel.buffer.byteLength).toBe(channel.byteLength);
  });

  it("copies a short read out of a longer allocation", async () => {
    const channels = (await decodeAudio(path, { seconds: 2 }))?.signal.channels;
    expect(channels).toEqual(planes.map((plane) => plane.subarray(0, 2 * RATE)));
    for (const channel of channels!) expect(channel.buffer.byteLength).toBe(channel.byteLength);
  });
});
