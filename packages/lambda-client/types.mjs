import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "tsup";
import ts from "typescript";

const at = (path) => fileURLToPath(new URL(path, import.meta.url));
const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));

/** Every workspace export's TypeScript source, as `paths`: only those are inlined into a declaration bundle. */
function workspaceSourcePaths() {
  const packagesDir = at("..");
  return Object.fromEntries(
    readdirSync(packagesDir)
      .map((name) => join(packagesDir, name))
      .filter((dir) => existsSync(join(dir, "package.json")))
      .flatMap((dir) => {
        const { name, exports = {} } = readJson(join(dir, "package.json"));
        return Object.entries(exports)
          .filter(([, target]) => /\.ts$/.test(target?.bun))
          .map(([subpath, target]) => [name + subpath.slice(1), [join(dir, target.bun)]]);
      }),
  );
}

const bundleDeclarations = (entry, outDir, compilerOptions) =>
  build({
    config: false,
    silent: true,
    entry: { index: entry },
    outDir,
    format: ["esm"],
    tsconfig: at("./tsconfig.json"),
    dts: { only: true, compilerOptions },
  });

function withoutGlobalAugmentations(source) {
  const file = ts.createSourceFile("index.d.ts", source, ts.ScriptTarget.Latest);
  return file.statements
    .filter(
      (node) => !(ts.isModuleDeclaration(node) && node.flags & ts.NodeFlags.GlobalAugmentation),
    )
    .map((node) => node.getFullText(file))
    .join("");
}

/** Write `dist/index.d.ts` with the workspace types inside it; fails if it names an undeclared package. */
export async function bundleTypes() {
  const work = at("./dist/_types");
  try {
    await bundleDeclarations(at("./src/index.ts"), work, { paths: workspaceSourcePaths() });
    // The render config's modules also extend `Window` for the page. A server has no DOM types, so
    // those go, and the second pass drops the declarations only they used.
    const bundled = join(work, "index.d.ts");
    writeFileSync(bundled, withoutGlobalAugmentations(readFileSync(bundled, "utf8")));
    await bundleDeclarations(bundled, at("./dist"));
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  const { dependencies } = readJson(at("./package.json"));
  const undeclared = ts
    .preProcessFile(readFileSync(at("./dist/index.d.ts"), "utf8"))
    .importedFiles.map(({ fileName }) => fileName)
    .filter((name) => !Object.hasOwn(dependencies, name));
  if (undeclared.length > 0) {
    throw new Error(
      `The Lambda client types import packages it does not declare: ${undeclared.join(", ")}`,
    );
  }
}
