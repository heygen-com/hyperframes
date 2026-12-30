#!/usr/bin/env node
/**
 * Build script for @hyperframes/aws-lambda (public OSS package).
 *
 * Bundles the subpath barrels in one esbuild pass → dist/, then emits .d.ts via tsc.
 *
 * Subpaths (each gets its own dist entry so adopters that import one path
 * don't load the others' transitive graphs at module-load time; code two
 * entries share is emitted once, in dist/_chunks/):
 *
 *   .         (the umbrella barrel: handler + sdk + cdk types re-exported)
 *   ./handler (the Lambda runtime entry — what `scripts/build-zip.ts` ZIPs)
 *   ./sdk     (client-side helpers — bundled workspace leaves, no chromium/puppeteer)
 *   ./cdk     (CDK L2 construct — aws-cdk-lib is a peer dep)
 *
 * Non-workspace production deps and peer deps are kept external so consumers
 * resolve them via their own node_modules. Workspace imports used by the SDK
 * are bundled from their leaf modules so importing `./sdk` never loads the
 * producer/distributed barrel or its renderer graph; the handler keeps the
 * full producer barrel external.
 */

import { build } from "esbuild";
import { execSync } from "node:child_process";
import { mkdirSync, rmSync } from "node:fs";
import { writePrebuiltTemplate } from "./scripts/prebuilt-template.mjs";
import {
  nodeBundleOptions,
  sdkBuildOptions,
  SDK_EXTERNAL_PACKAGES,
} from "./scripts/workspaceBundle.mjs";
import { shouldSkipDts } from "../../scripts/tsc-build.mjs";

const typesOnly = process.argv.includes("--types-only");
const emitTypes = typesOnly || !shouldSkipDts();

rmSync("dist", { recursive: true, force: true });
mkdirSync("dist", { recursive: true });

if (!typesOnly) {
  await build({
    ...nodeBundleOptions,
    external: [...SDK_EXTERNAL_PACKAGES, "@hyperframes/producer", "./sdk/index.js"],
    entryPoints: {
      index: "src/index.ts",
      handler: "src/handler.ts",
      "cdk/index": "src/cdk/index.ts",
    },
    outdir: "dist",
    splitting: true,
    chunkNames: "_chunks/[name]-[hash]",
  });

  // The SDK is built on its own without splitting so esbuild can tree-shake
  // workspace barrels down to the leaf modules the client actually calls.
  // Splitting keeps every export of a shared module and would drag the whole
  // renderer back in.
  await build(sdkBuildOptions({ outfile: "dist/sdk/index.js" }));
}

// esbuild doesn't emit .d.ts. tsc does, with a build-only tsconfig that
// drops the workspace `paths` overrides so `@hyperframes/producer` resolves
// through node_modules to the sibling package's already-built `dist/`
// types instead of pulling its full source tree into emit (which would
// violate rootDir).
if (emitTypes) {
  execSync(
    "tsc -p tsconfig.build.json --emitDeclarationOnly && node ../../scripts/rewrite-relative-import-extensions.mjs dist",
    { stdio: "inherit" },
  );
}

if (!typesOnly) {
  // The template ships in every build, so a PR packs and size-checks what a release publishes.
  writePrebuiltTemplate("../..", "prebuilt");
}

console.log(
  typesOnly
    ? "[Build] Complete: dist .d.ts"
    : emitTypes
      ? "[Build] Complete: dist/{index,handler,sdk/index,cdk/index}.js + dist/_chunks + .d.ts"
      : "[Build] Complete: dist/{index,handler,sdk/index,cdk/index}.js + dist/_chunks",
);
