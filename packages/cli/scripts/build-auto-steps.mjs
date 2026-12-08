// `node packages/cli/scripts/build-auto-steps.mjs <out>`: one file holding `hyperframes auto`'s offline steps (src/autoSteps.ts) for Node 22, and its sha256 to pin it by.
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const CLI_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
if (!process.argv[2]) {
  console.error("usage: node packages/cli/scripts/build-auto-steps.mjs <out>");
  process.exit(2);
}
const out = resolve(process.argv[2]);

// The page scripts the layout check reads from beside the CLI's files: inline, since the bundle is one file.
const SCRIPTS = resolve(CLI_ROOT, "src/commands");
const scripts = Object.fromEntries(
  readdirSync(SCRIPTS)
    .filter((name) => name.endsWith(".browser.js"))
    .sort()
    .map((name) => [name, readFileSync(resolve(SCRIPTS, name), "utf8")]),
);

const result = await build({
  entryPoints: [resolve(CLI_ROOT, "src/autoSteps.ts")],
  outfile: out,
  absWorkingDir: CLI_ROOT,
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  banner: {
    js: `import { createRequire as __hfRequire } from "node:module"; const require = __hfRequire(import.meta.url); globalThis.__hfBrowserScripts = ${JSON.stringify(scripts)};`,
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
