// `node packages/cli/scripts/build-auto-steps.mjs [out]`: one file holding `hyperframes auto`'s offline steps (src/autoSteps.ts) for Node 22, and its sha256 to pin it by.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const CLI_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const out = resolve(CLI_ROOT, process.argv[2] ?? "dist/auto-steps.mjs");

const result = await build({
  entryPoints: [resolve(CLI_ROOT, "src/autoSteps.ts")],
  outfile: out,
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  banner: {
    js: 'import { createRequire as __hfRequire } from "node:module"; const require = __hfRequire(import.meta.url);',
  },
  metafile: true,
  logLevel: "warning",
});

const bytes = readFileSync(out);
const inputs = Object.keys(result.metafile.inputs).length;
console.log(
  JSON.stringify({
    file: out,
    bytes: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    inputs,
  }),
);
