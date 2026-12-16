#!/usr/bin/env node
/**
 * Build script for @hyperframes/producer (public OSS package)
 *
 * Bundles src/server.ts → dist/public-server.js (standalone server).
 */

import { build } from "esbuild";
import { mkdirSync, rmSync } from "fs";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";
import { BUNDLES, CHUNK_NAMES, GSAP_VENDOR_FILES, WORKERS } from "./buildEntries.mjs";
import { rewriteRelativeImportExtensions } from "../../scripts/rewrite-relative-import-extensions.mjs";

rmSync("dist", { recursive: true, force: true });
mkdirSync("dist", { recursive: true });

const scriptDir = dirname(fileURLToPath(import.meta.url));

const sharedOpts = {
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  // Dependencies install from package.json like any other package's, so the
  // tarball carries only producer's own code (as aws-lambda and gcp-cloud-run do).
  packages: "external",
  minify: false,
};

await Promise.all([
  build({
    ...sharedOpts,
    entryPoints: BUNDLES.map(({ entry, outfile }) => ({
      in: entry,
      out: outfile.slice(0, -".js".length),
    })),
    outdir: ".",
    splitting: true,
    chunkNames: `dist/${CHUNK_NAMES}`,
  }),
  ...WORKERS.map(({ entry, outfile }) => build({ ...sharedOpts, entryPoints: [entry], outfile })),
]);

// Copy core runtime artifacts so the producer can find them at dist/
import { copyFileSync, existsSync, readFileSync } from "fs";
const coreDistDir = resolve(scriptDir, "../core/dist");
try {
  const manifestSrc = resolve(coreDistDir, "hyperframe.manifest.json");
  if (existsSync(manifestSrc)) {
    copyFileSync(manifestSrc, "dist/hyperframe.manifest.json");
    const manifest = JSON.parse(readFileSync(manifestSrc, "utf8"));
    const runtimeIife = manifest?.artifacts?.iife || "hyperframe.runtime.iife.js";
    copyFileSync(resolve(coreDistDir, runtimeIife), `dist/${runtimeIife}`);
    console.log(`[Build] Copied runtime: hyperframe.manifest.json, ${runtimeIife}`);
  }
} catch (e) {
  console.warn("[Build] Warning: Could not copy runtime artifacts:", e.message);
}

// Copy core's installed GSAP, which must be the version core's CDN URLs name, or a render would
// quietly download every one of them.
import { createRequire } from "module";
import { cpSync } from "fs";
const gsapRoot = dirname(
  createRequire(resolve(scriptDir, "../core/package.json")).resolve("gsap/package.json"),
);
const { version: gsapVersion } = JSON.parse(
  readFileSync(resolve(gsapRoot, "package.json"), "utf8"),
);
const gsapExpected = readFileSync(resolve(scriptDir, "../core/src/gsapCdn.ts"), "utf8").match(
  /GSAP_CDN_VERSION = "([^"]+)"/,
)?.[1];
if (gsapVersion !== gsapExpected) {
  throw new Error(
    `[Build] installed gsap ${gsapVersion} does not match GSAP_CDN_VERSION ${gsapExpected}`,
  );
}
for (const file of GSAP_VENDOR_FILES) {
  cpSync(resolve(gsapRoot, "dist", file), `dist/vendor/npm/gsap@${gsapVersion}/dist/${file}`);
}

import { execSync } from "child_process";
import { shouldSkipDts } from "../../scripts/tsc-build.mjs";
if (!shouldSkipDts()) {
  // Generate .d.ts declarations (esbuild doesn't emit them)
  execSync("tsc --emitDeclarationOnly --declaration --declarationMap false", {
    stdio: "inherit",
  });
  rewriteRelativeImportExtensions("dist");
}

console.log(
  shouldSkipDts()
    ? "[Build] Complete: dist/index.js, dist/public-server.js"
    : "[Build] Complete: dist/index.js, dist/public-server.js, *.d.ts",
);
