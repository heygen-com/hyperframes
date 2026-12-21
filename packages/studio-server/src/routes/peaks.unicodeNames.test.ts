import { afterEach, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerPeakRoutes } from "./peaks";
import { stubAdapter } from "./stubAdapter.test-helpers";

const dirs: string[] = [];
const pendingCacheWrites: Promise<void>[] = [];
afterEach(async () => {
  await Promise.allSettled(pendingCacheWrites.splice(0));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// A Mac names files in NFD; a page links them as typed (NFC). Windows and Linux match names exactly.
it("measures an NFD audio file asked for by its NFC name", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hf-peaks-unicode-"));
  dirs.push(dir);
  const onDisk = "Canción.mp3".normalize("NFD");
  writeFileSync(join(dir, onDisk), "audio");
  const decode = vi.fn(async (_path: string) => [0.5]);
  const app = new Hono();
  registerPeakRoutes(app, stubAdapter(dir), decode, {
    track: (done) => void pendingCacheWrites.push(done),
  });
  const res = await app.request(
    `http://localhost/projects/p/peaks/${encodeURI("Canción.mp3".normalize("NFC"))}`,
  );
  expect(res.status).toBe(200);
  expect(decode).toHaveBeenCalledWith(join(dir, onDisk), expect.anything());
});
