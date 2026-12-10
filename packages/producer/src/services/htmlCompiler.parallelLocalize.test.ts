import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { compileForRender, MAX_REMOTE_ASSETS, REMOTE_MEDIA_SUBDIR } from "./htmlCompiler.js";

type DeferredDownload = {
  url: string;
  destDir: string;
  resolve: (localPath: string) => void;
};

const pending = vi.hoisted(() => [] as DeferredDownload[]);
const startedUrls = vi.hoisted(() => [] as string[]);

vi.mock("../utils/urlDownloader.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../utils/urlDownloader.js")>()),
  downloadToTemp: (url: string, destDir: string) => {
    startedUrls.push(url);
    return new Promise<string>((resolve) => {
      pending.push({ url, destDir, resolve });
    });
  },
  fetchPublicHttpsText: async () => {
    throw new Error("offline test");
  },
}));

const dirs: string[] = [];
afterEach(() => {
  pending.length = 0;
  startedUrls.length = 0;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function flushMicrotasks(turns = 16): Promise<void> {
  for (let i = 0; i < turns; i += 1) {
    await new Promise<void>((resolve) => queueMicrotask(resolve));
  }
}

describe("compileForRender parallel remote asset localization", () => {
  it("downloads remote media, images, CSS backgrounds, and @font-face files concurrently", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-parallel-localize-"));
    dirs.push(dir);
    const outDir = join(dir, "out");
    const videoUrl = "https://cdn.example.com/clip.mp4";
    const imageUrl = "https://cdn.example.com/hero.jpg";
    const bgUrl = "https://cdn.example.com/bg.jpg";
    const fontUrl = "https://cdn.example.com/brand.woff2";
    const htmlPath = join(dir, "index.html");
    writeFileSync(
      htmlPath,
      `<!doctype html><html><head><style>
        @font-face { font-family: "Brand"; src: url(${fontUrl}) format("woff2"); }
        .hero { background-image: url(${bgUrl}); }
      </style></head><body><main data-composition-id="root" data-start="0" data-duration="2" data-width="16" data-height="16">
        <video loop muted src="${videoUrl}" data-start="0" data-duration="2" data-track-index="0"></video>
        <img class="hero" src="${imageUrl}" />
      </main></body></html>`,
    );

    const compilePromise = compileForRender(dir, htmlPath, outDir, {
      allowSystemFontCapture: false,
    });
    await flushMicrotasks();

    // All four asset categories must be in flight concurrently before any single download finishes.
    expect(new Set(startedUrls)).toEqual(new Set([videoUrl, imageUrl, bgUrl, fontUrl]));

    for (const entry of pending.splice(0)) {
      const localPath = join(entry.destDir, basename(new URL(entry.url).pathname));
      writeFileSync(localPath, Buffer.from("stub"));
      entry.resolve(localPath);
    }

    const compiled = await compilePromise;
    expect(compiled.html).toContain(`src="${REMOTE_MEDIA_SUBDIR}/clip.mp4"`);
    expect(compiled.html).toContain(`src="${REMOTE_MEDIA_SUBDIR}/hero.jpg"`);
    expect(compiled.html).toContain(`url(${REMOTE_MEDIA_SUBDIR}/bg.jpg)`);
    expect(compiled.html).not.toContain(fontUrl);
    expect(compiled.externalAssets.has(`${REMOTE_MEDIA_SUBDIR}/clip.mp4`)).toBe(true);
    expect(compiled.externalAssets.has(`${REMOTE_MEDIA_SUBDIR}/hero.jpg`)).toBe(true);
    expect(compiled.externalAssets.has(`${REMOTE_MEDIA_SUBDIR}/bg.jpg`)).toBe(true);
  });

  it("reserves all remote asset categories together against MAX_REMOTE_ASSETS before downloading", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-parallel-cap-"));
    dirs.push(dir);
    const half = Math.floor(MAX_REMOTE_ASSETS / 2);
    const videos = Array.from(
      { length: half },
      (_, i) =>
        `<video loop muted src="https://cdn.example.com/v${i}.mp4" data-start="0" data-duration="1" data-track-index="0"></video>`,
    ).join("");
    const images = Array.from(
      { length: MAX_REMOTE_ASSETS - half + 1 },
      (_, i) => `<img src="https://cdn.example.com/i${i}.jpg" />`,
    ).join("");
    const htmlPath = join(dir, "index.html");
    writeFileSync(
      htmlPath,
      `<!doctype html><html><head></head><body><main data-composition-id="root" data-start="0" data-duration="1" data-width="16" data-height="16">${videos}${images}</main></body></html>`,
    );

    await expect(
      compileForRender(dir, htmlPath, join(dir, "out"), { allowSystemFontCapture: false }),
    ).rejects.toThrow(`at most ${MAX_REMOTE_ASSETS} are downloaded`);
    expect(startedUrls).toHaveLength(0);
  });
});
