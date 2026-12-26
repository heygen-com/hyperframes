import { spawnSync } from "node:child_process";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { FFPROBE_SLOTS, runFfprobe } from "./ffprobe.js";
import { withSourceEtags } from "./sourceEtags.js";

const NEW = '"new"';
const OLD = '"old"';

/** One second of silence as a WAV file. */
function wav(): Buffer {
  const file = Buffer.alloc(44 + 16_000);
  file.write("RIFF", 0);
  file.writeUInt32LE(file.length - 8, 4);
  file.write("WAVEfmt ", 8);
  file.writeUInt32LE(16, 16);
  file.writeUInt16LE(1, 20);
  file.writeUInt16LE(1, 22);
  file.writeUInt32LE(8_000, 24);
  file.writeUInt32LE(16_000, 28);
  file.writeUInt16LE(2, 32);
  file.writeUInt16LE(16, 34);
  file.write("data", 36);
  file.writeUInt32LE(16_000, 40);
  return file;
}

const body = wav();
let origin: string;
let held: ServerResponse[];
let onHeld: () => void;
let seen: (string | undefined)[];

/** Holds `/hold` until told, and has only the new version of every other file. */
const server = createServer((req, res) => {
  if (req.url?.startsWith("/hold")) {
    held.push(res);
    return onHeld();
  }
  seen.push(req.headers["if-match"]);
  if (req.headers["if-match"] !== NEW) return void res.writeHead(412).end();
  res.writeHead(200, { "Content-Length": body.length }).end(body);
});

beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
beforeEach(() => {
  held = [];
  seen = [];
});
afterAll(() => {
  server.close();
});

const probe = (url: string, etag: string) =>
  withSourceEtags([{ url, etag, path: "a.wav" }], () =>
    runFfprobe(url, ["-show_entries", "format=duration", "-of", "csv=p=0"]),
  ).then(
    (out) => out.trim(),
    (error: Error & { code?: string }) => error.code ?? error.message,
  );

const HAS_FFPROBE = spawnSync("ffprobe", ["-version"]).status === 0;

describe.skipIf(!HAS_FFPROBE)("probes of one URL by two renders", () => {
  // Guards a probe that waited for a slot: whoever frees the slot must not lend it an ETag, or a place to report to.
  it("each sends its own ETag after waiting for a slot", async () => {
    const poolIsFull = new Promise<void>((resolve) => {
      onHeld = () => void (held.length === FFPROBE_SLOTS && resolve());
    });
    const holders = Array.from({ length: FFPROBE_SLOTS }, (_, i) =>
      runFfprobe(`${origin}/hold-${i}.wav`, ["-show_format"]).catch(() => undefined),
    );
    await poolIsFull;
    const url = `${origin}/a.wav`;
    const waiting = [probe(url, OLD), probe(url, NEW)];
    await new Promise((resolve) => setImmediate(resolve));
    expect(seen).toEqual([]);
    for (const res of held) res.writeHead(404).end();
    expect(await Promise.all(waiting)).toEqual(["SOURCE_FILE_CHANGED", "1.000000"]);
    expect(new Set(seen)).toEqual(new Set([OLD, NEW]));
    await Promise.all(holders);
  });

  // Guards a refusal both must hear of. fails without the fix: they shared one probe, which told only the first.
  it("both fail with the reason when they expect the same version", async () => {
    const url = `${origin}/b.wav`;
    expect(await Promise.all([probe(url, OLD), probe(url, OLD)])).toEqual([
      "SOURCE_FILE_CHANGED",
      "SOURCE_FILE_CHANGED",
    ]);
  });
});
