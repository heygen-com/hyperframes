import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import { cached } from "./hosted.mjs";

const CDN = "https://static.heygen.ai/hyperframes-oss/registry-assets/";
const bytes = Buffer.from("sprite sheet bytes");
const sha = createHash("sha256").update(bytes).digest("hex");
const entry = { path: "assets/heart.webp", url: `${CDN}${sha}.webp`, sha256: sha };

let cacheRoot;
let calls;
const realFetch = globalThis.fetch;

function serve(answer) {
  globalThis.fetch = async (url, init) => {
    calls.push({ url, init });
    return answer();
  };
}

beforeEach(() => {
  cacheRoot = mkdtempSync(join(tmpdir(), "agent-wrapped-cache-"));
  process.env.HYPERFRAMES_CACHE_DIR = cacheRoot;
  calls = [];
});

afterEach(() => {
  globalThis.fetch = realFetch;
  delete process.env.HYPERFRAMES_CACHE_DIR;
  rmSync(cacheRoot, { recursive: true, force: true });
});

const cacheFiles = () =>
  existsSync(join(cacheRoot, "agent-wrapped")) ? readdirSync(join(cacheRoot, "agent-wrapped")) : [];

test("a good digest is cached as <sha256>.<ext> and reused without a second fetch", async () => {
  serve(() => new Response(bytes));
  const file = await cached(entry);
  assert.equal(file, join(cacheRoot, "agent-wrapped", `${sha}.webp`));
  assert.deepEqual(readFileSync(file), bytes);
  assert.equal(calls[0].init.redirect, "error");
  assert.equal(await cached(entry), file);
  assert.equal(calls.length, 1);
});

test("a digest mismatch names both digests and saves nothing", async () => {
  serve(() => new Response(Buffer.from("other bytes")));
  const other = createHash("sha256").update("other bytes").digest("hex");
  await assert.rejects(cached(entry), (err) => {
    assert.match(err.message, new RegExp(`has sha256 ${other}, but .* expects ${sha}`));
    return true;
  });
  assert.deepEqual(cacheFiles(), []);
});

test("a URL off the CDN prefix is refused before any fetch", async () => {
  serve(() => new Response(bytes));
  await assert.rejects(
    cached({ ...entry, url: `https://example.com/${sha}.webp` }),
    /not a <sha256>\.<ext> file on the HyperFrames CDN/,
  );
  assert.equal(calls.length, 0);
});

test("a file name that is not the entry's sha256 is refused before any fetch", async () => {
  serve(() => new Response(bytes));
  for (const url of [`${CDN}../${sha}.webp`, `${CDN}${"0".repeat(64)}.webp`, `${CDN}heart.webp`]) {
    await assert.rejects(cached({ ...entry, url }), /named by its own sha256/);
  }
  assert.equal(calls.length, 0);
});

test("a missing file says it was never published, not that the network is down", async () => {
  serve(() => new Response("missing", { status: 404 }));
  await assert.rejects(cached(entry), /is not on the CDN \(HTTP 404/);
  assert.deepEqual(cacheFiles(), []);
});

test("a network failure is retried once, then asks for a connection", async () => {
  serve(() => {
    throw new TypeError("fetch failed");
  });
  await assert.rejects(cached(entry), /needs internet/);
  assert.equal(calls.length, 2);
});

test("a server error followed by a network failure reports the server error", async () => {
  let n = 0;
  serve(() => {
    n += 1;
    if (n === 1) return new Response("busy", { status: 503 });
    throw new TypeError("fetch failed");
  });
  await assert.rejects(cached(entry), /The CDN answered HTTP 503/);
  assert.equal(calls.length, 2);
});
