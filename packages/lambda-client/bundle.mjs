import { readFileSync } from "node:fs";
import { isBuiltin } from "node:module";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const at = (path) => fileURLToPath(new URL(path, import.meta.url));
const { dependencies } = JSON.parse(readFileSync(at("./package.json"), "utf8"));

const isWorkspaceImport = (path) => /^(\.|\/|@hyperframes\/)/.test(path);

/**
 * The producer and engine barrels the SDK imports from also name Puppeteer and the rest of the renderer.
 * Marking every module free of side effects lets esbuild drop the ones the client never calls.
 */
const dropUnusedModules = {
  name: "drop-unused-modules",
  setup(pluginBuild) {
    pluginBuild.onResolve({ filter: /.*/ }, async ({ path, pluginData, ...from }) => {
      if (from.kind === "entry-point" || pluginData?.resolving) return undefined;
      if (!isWorkspaceImport(path)) return { path, external: true, sideEffects: false };
      const resolved = await pluginBuild.resolve(path, {
        kind: from.kind,
        importer: from.importer,
        resolveDir: from.resolveDir,
        pluginData: { resolving: true },
      });
      return { ...resolved, sideEffects: false };
    });
  },
};

/** The npm packages a bundle still imports at run time. */
function importedPackages(metafile) {
  const paths = Object.values(metafile.outputs).flatMap(({ imports }) =>
    imports.filter(({ external }) => external).map(({ path }) => path),
  );
  return [...new Set(paths)].filter((path) => !isBuiltin(path)).sort();
}

/** Bundle `entry` with its workspace code inside; fails if it needs a package this one does not install. */
export async function bundleClient({ entry = at("./src/index.ts"), outfile }) {
  const { metafile } = await build({
    entryPoints: [entry],
    outfile,
    bundle: true,
    platform: "node",
    target: "node22",
    format: "esm",
    metafile: true,
    // Workspace sources, so the bundle never depends on which packages were built first.
    conditions: ["bun"],
    plugins: [dropUnusedModules],
  });
  const packages = importedPackages(metafile);
  const undeclared = packages.filter((name) => !Object.hasOwn(dependencies, name));
  if (undeclared.length > 0) {
    throw new Error(
      `The Lambda client bundle imports packages it does not declare: ${undeclared.join(", ")}`,
    );
  }
  return packages;
}
