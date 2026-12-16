import { mkdtempSync, mkdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const syncCalls = vi.hoisted(() => ({
  prefix: "",
  lstatSync: 0,
  readFileSync: 0,
  statSync: 0,
  realpathSync: 0,
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const matches = (p: unknown) => syncCalls.prefix !== "" && String(p).startsWith(syncCalls.prefix);
  const wrapRealpath = Object.assign(
    (p: Parameters<typeof actual.realpathSync>[0], ...rest: never[]) => {
      if (matches(p)) syncCalls.realpathSync++;
      return actual.realpathSync(p, ...rest);
    },
    {
      native: (p: Parameters<typeof actual.realpathSync.native>[0], ...rest: never[]) => {
        if (matches(p)) syncCalls.realpathSync++;
        return actual.realpathSync.native(p, ...rest);
      },
    },
  );
  const faked = {
    ...actual,
    lstatSync: (p: Parameters<typeof actual.lstatSync>[0], ...rest: never[]) => {
      if (matches(p)) syncCalls.lstatSync++;
      return actual.lstatSync(p, ...rest);
    },
    readFileSync: (p: Parameters<typeof actual.readFileSync>[0], ...rest: never[]) => {
      if (matches(p)) syncCalls.readFileSync++;
      return actual.readFileSync(p, ...rest);
    },
    statSync: (p: Parameters<typeof actual.statSync>[0], ...rest: never[]) => {
      if (matches(p)) syncCalls.statSync++;
      return actual.statSync(p, ...rest);
    },
    realpathSync: wrapRealpath,
  };
  return { ...faked, default: faked };
});

const { createProjectSignature, createProjectSignatureAsync } =
  await import("./projectSignature.js");
const { createMediaCodecProbeCache, probeAssetCodec } = await import("./mediaCodecMap.js");

const dirs: string[] = [];
afterEach(() => {
  syncCalls.prefix = "";
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeProject(): string {
  const dir = mkdtempSync(join(tmpdir(), "hf-sig-async-"));
  dirs.push(dir);
  mkdirSync(join(dir, ".hyperframes"), { recursive: true });
  mkdirSync(join(dir, "assets"), { recursive: true });
  writeFileSync(join(dir, "index.html"), "<html><body><div id='a'>hi</div></body></html>");
  writeFileSync(join(dir, ".hyperframes/studio-motion.json"), JSON.stringify({ motions: [] }));
  writeFileSync(
    join(dir, ".hyperframes/render-outputs.json"),
    JSON.stringify({ version: 1, paths: ["out.mp4"] }),
  );
  writeFileSync(join(dir, "out.mp4"), "rendered");
  writeFileSync(join(dir, "assets/clip.mp4"), "video-bytes");
  const past = new Date(Date.now() - 10_000);
  for (const rel of [
    "index.html",
    ".hyperframes/studio-motion.json",
    ".hyperframes/render-outputs.json",
    "out.mp4",
    "assets/clip.mp4",
  ]) {
    utimesSync(join(dir, rel), past, past);
  }
  return dir;
}

describe("studio-server async signature and codec probe hot paths", () => {
  // fails without the fix: createProjectSignatureAsync called sync readRenderOutputsOrNone and
  // sync walkManifestFiles (lstatSync/readFileSync/realpathSync) on the event loop.
  it("computes createProjectSignatureAsync with zero sync fs calls and matches sync parity", async () => {
    const dir = makeProject();
    syncCalls.prefix = dir;
    syncCalls.lstatSync = 0;
    syncCalls.readFileSync = 0;
    syncCalls.statSync = 0;
    syncCalls.realpathSync = 0;

    const asyncSig = await createProjectSignatureAsync(dir);
    expect(syncCalls.lstatSync).toBe(0);
    expect(syncCalls.readFileSync).toBe(0);
    expect(syncCalls.statSync).toBe(0);
    expect(syncCalls.realpathSync).toBe(0);

    syncCalls.prefix = "";
    const syncSig = createProjectSignature(dir);
    expect(asyncSig).toBe(syncSig);
  });

  // fails without the fix: probeAssetCodec called sync realpathSync + statSync in fileState and
  // statSync again in withSoundAndSize.
  it("probes asset codec metadata without sync statSync or realpathSync calls", async () => {
    const dir = makeProject();
    const videoPath = join(dir, "assets/clip.mp4");
    syncCalls.prefix = dir;
    syncCalls.statSync = 0;
    syncCalls.realpathSync = 0;

    const cache = createMediaCodecProbeCache();
    const runner = vi.fn(async () => ({
      status: 0,
      stdout: JSON.stringify({
        streams: [
          {
            codec_type: "video",
            codec_name: "h264",
            width: 1920,
            height: 1080,
            pix_fmt: "yuv420p",
          },
        ],
        format: { duration: "2.0", bit_rate: "5000000" },
      }),
      stderr: "",
    }));

    const facts = await probeAssetCodec(videoPath, runner, cache);
    expect(facts?.codecName).toBe("h264");
    expect(facts?.source?.bytes).toBe(11);
    expect(syncCalls.statSync).toBe(0);
    expect(syncCalls.realpathSync).toBe(0);
  });
});
