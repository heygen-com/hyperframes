// Workers sit beside the bundles because healthWorker.ts, hyperframeLint.ts and
// shaderTransitionWorkerPool.ts look for them in their own module's directory.
export const BUNDLES = [
  { entry: "src/index.ts", outfile: "dist/index.js" },
  { entry: "src/server.ts", outfile: "dist/public-server.js" },
  { entry: "src/distributed.ts", outfile: "dist/distributed.js" },
  { entry: "src/bridge.ts", outfile: "dist/bridge.js" },
  { entry: "src/s3.ts", outfile: "dist/s3.js" },
];
// The bundles share their common code through chunks, kept beside them for the same lookups.
export const CHUNK_NAMES = "chunk-[hash]";
export const WORKERS = [
  { entry: "src/services/shaderTransitionWorker.ts", outfile: "dist/shaderTransitionWorker.js" },
  { entry: "src/services/healthWorkerThread.ts", outfile: "dist/healthWorkerThread.js" },
  { entry: "src/services/hyperframeLintWorker.ts", outfile: "dist/hyperframeLintWorker.js" },
  { entry: "src/services/compileWorker.ts", outfile: "dist/compileWorker.js" },
];
// The GSAP files a render inlines with no download, at dist/vendor/npm/gsap@<version>/dist where
// src/services/bundledScripts.ts looks. The same list as the CLI's (src/buildEntries.test.ts).
export const GSAP_VENDOR_FILES = ["gsap.min.js", "CustomEase.min.js", "MotionPathPlugin.min.js"];
