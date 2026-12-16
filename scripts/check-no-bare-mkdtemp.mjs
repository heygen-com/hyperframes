// No package makes a staging folder beside a project path with mkdtemp, which fails past 260 characters on Windows:
// createStagingDir from @hyperframes/core/atomic-file does it in a short root.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(import.meta.dirname, "..");
const SOURCE = /\.(ts|mjs)$/;
const NOT_SOURCE = /\.(test|fixture)\.|\/(tests?|node_modules|dist)\//;
const MKDTEMP = /\bmkdtemp(Sync)?\(/;
const EXEMPT_LINE = /tmpdir|^\s*(\/\/|\*)/;

// Not beside a project or output path: a system temp root, a standalone skill script, a cloud function's scratch root.
const ALLOWED = new Set([
  "core/src/atomicFile.ts",
  "cli/src/media-use/lib/lut-preset-provider.mjs",
  "producer/src/server.ts",
  "producer/src/regression-harness.ts",
  "aws-lambda/src/s3PlanV2Publisher.ts",
  "gcp-cloud-run/src/gcsPlanV2Publisher.ts",
]);

function sources(packages, rel) {
  return readdirSync(join(packages, rel)).flatMap((name) => {
    const path = `${rel}/${name}`;
    if (NOT_SOURCE.test(`/${path}`)) return [];
    if (statSync(join(packages, path)).isDirectory()) return sources(packages, path);
    return SOURCE.test(name) ? [path] : [];
  });
}

export function checkNoBareMkdtemp(root = ROOT) {
  const packages = join(root, "packages");
  return readdirSync(packages).flatMap((pkg) => {
    try {
      if (!statSync(join(packages, pkg, "src")).isDirectory()) return [];
    } catch {
      return []; // a package without src
    }
    return sources(packages, `${pkg}/src`)
      .filter((rel) => !ALLOWED.has(rel))
      .flatMap((rel) =>
        readFileSync(join(packages, rel), "utf8")
          .split("\n")
          .flatMap((line, i) =>
            MKDTEMP.test(line) && !EXEMPT_LINE.test(line) ? [`${rel}:${i + 1}`] : [],
          ),
      );
  });
}

// The repo root may be given, for tests.
function main(root = process.argv[2] ?? ROOT) {
  const offenders = checkNoBareMkdtemp(root);
  if (offenders.length > 0) {
    console.error(
      "mkdtemp beside a project path (use createStagingDir from @hyperframes/core/atomic-file):",
    );
    offenders.forEach((offender) => console.error(`- ${offender}`));
    process.exitCode = 1;
    return;
  }
  console.log("Staging folders verified: no bare mkdtemp beside a project path.");
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main();
