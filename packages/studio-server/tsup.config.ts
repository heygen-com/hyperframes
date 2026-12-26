import { defineConfig } from "tsup";

export default defineConfig({
  entry: {
    index: "src/index.ts",
    // Beside the chunks that start it (subCompositionBuild.ts looks next to itself).
    subCompositionWorker: "src/helpers/subCompositionWorker.ts",
    "helpers/screenshotClip": "src/helpers/screenshotClip.ts",
    "helpers/mediaCodecMap": "src/helpers/mediaCodecMap.ts",
    "helpers/proxyTranscoder": "src/helpers/proxyTranscoder.ts",
    "helpers/loudness": "src/helpers/loudness.ts",
    "helpers/mediaProxyPreview": "src/helpers/mediaProxyPreview.ts",
    "helpers/renderDirectoryStats": "src/helpers/renderDirectoryStats.ts",
    "helpers/manualEditsRenderScript": "src/helpers/manualEditsRenderScript.ts",
    "helpers/studioMotionRenderScript": "src/helpers/studioMotionRenderScript.ts",
    "helpers/draftMarkers": "src/helpers/draftMarkers.ts",
    "helpers/finiteMutation": "src/helpers/finiteMutation.ts",
    "helpers/sourceMutation": "src/helpers/sourceMutation.ts",
    "helpers/safePath": "src/helpers/safePath.ts",
    "helpers/requestIdentity": "src/helpers/requestIdentity.ts",
    "helpers/hfIdPersist": "src/helpers/hfIdPersist.ts",
    "helpers/encoderOptions": "src/helpers/encoderOptions.ts",
    "helpers/mediaRange": "src/helpers/mediaRange.ts",
    "helpers/mime": "src/helpers/mime.ts",
    "helpers/outsideFile": "src/helpers/outsideFile.ts",
    "helpers/projectSignature": "src/helpers/projectSignature.ts",
    "history/index": "src/history/index.ts",
  },
  format: ["esm"],
  outDir: "dist",
  target: "node22",
  platform: "node",
  bundle: true,
  // Split shared chunks so every entry (index + helper subpaths) imports ONE
  // copy of stateful modules — proxyTranscoder's in-flight dedupe, transcode
  // semaphore, and negative cache must be process-global, not per-entry.
  // With splitting off, each entry inlined its own copy and a pre-warm from
  // media-proxy-preview couldn't dedupe against a route's proxy-transcoder.
  splitting: true,
  esbuildOptions(options) {
    options.minifySyntax = true;
  },
  clean: true,
  dts: process.env.HF_SKIP_DTS !== "1",
  // An optional dependency, so tsup would otherwise inline it.
  external: ["sharp"],
});
