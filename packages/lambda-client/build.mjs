#!/usr/bin/env node
import { rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { shouldSkipDts } from "../../scripts/tsc-build.mjs";
import { bundleClient } from "./bundle.mjs";
import { bundleTypes } from "./types.mjs";

const typesOnly = process.argv.includes("--types-only");
const dist = fileURLToPath(new URL("./dist", import.meta.url));

rmSync(dist, { recursive: true, force: true });
await Promise.all([
  typesOnly || bundleClient({ outfile: `${dist}/index.js` }),
  (typesOnly || !shouldSkipDts()) && bundleTypes(),
]);
