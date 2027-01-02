import { resolve, sep } from "node:path";

const PACKAGE_ROOT = resolve(import.meta.dirname, "..");
const MONOREPO_ROOT = resolve(PACKAGE_ROOT, "../..");
const AWS_LAMBDA_SRC = resolve(PACKAGE_ROOT, "src");

const WORKSPACE_IMPORT = /^(?:\.|\/|@hyperframes\/)/;
const WORKSPACE_PACKAGES_PREFIX = `${resolve(MONOREPO_ROOT, "packages")}${sep}`;
const AWS_LAMBDA_SOURCE_PREFIX = `${AWS_LAMBDA_SRC}${sep}`;

export const nodeBundleOptions = {
  bundle: true,
  platform: "node",
  target: "node22",
  format: "esm",
  minify: false,
};

/** Non-workspace runtime dependencies an SDK bundle keeps external. */
export const SDK_EXTERNAL_PACKAGES = [
  "@aws-sdk/client-ecr",
  "@aws-sdk/client-lambda",
  "@aws-sdk/client-s3",
  "@aws-sdk/client-sfn",
  "@aws-sdk/s3-request-presigner",
  "@sparticuz/chromium",
  "aws-cdk-lib",
  "constructs",
  "ffmpeg-static",
  "ffprobe-static",
  "puppeteer-core",
  "tar",
];

/**
 * The SDK needs only named exports from sibling packages. Allow esbuild to
 * skip unused re-exports and their initialization, including renderer setup.
 */
function workspaceBundlePlugin() {
  return {
    name: "hyperframes-workspace-bundle",
    setup(build) {
      build.onResolve({ filter: /.*/ }, async (args) => {
        if (args.kind === "entry-point" || args.pluginData?.resolving) return;
        if (!WORKSPACE_IMPORT.test(args.path)) return;

        const resolved = await build.resolve(args.path, {
          kind: args.kind,
          importer: args.importer,
          resolveDir: args.resolveDir,
          pluginData: { resolving: true },
        });
        if (resolved.errors.length > 0) return resolved;
        const path = resolved.path;
        const isAwsLambdaSource =
          path === AWS_LAMBDA_SRC || path.startsWith(AWS_LAMBDA_SOURCE_PREFIX);
        if (isAwsLambdaSource || !path.startsWith(WORKSPACE_PACKAGES_PREFIX)) return resolved;
        return { ...resolved, sideEffects: false };
      });
    },
  };
}

/** Options for the standalone SDK bundle. Keep unsplit so esbuild tree-shakes workspace barrels. */
export function sdkBuildOptions({ outfile, metafile = false }) {
  return {
    absWorkingDir: PACKAGE_ROOT,
    ...nodeBundleOptions,
    conditions: ["bun"],
    plugins: [workspaceBundlePlugin()],
    external: SDK_EXTERNAL_PACKAGES,
    entryPoints: [resolve(PACKAGE_ROOT, "src/sdk/index.ts")],
    outfile,
    ...(metafile ? { metafile: true } : {}),
  };
}
