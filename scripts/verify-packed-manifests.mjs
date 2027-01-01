#!/usr/bin/env node
// The verifier normalizes conditional exports and materializes multi-runtime
// fixtures; its branch matrix is covered by focused tests plus the live pack gate.
// fallow-ignore-file complexity

import { execFile, execFileSync } from "node:child_process";
import { isBuiltin } from "node:module";
import ts from "typescript";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import { basename, extname, join, posix, resolve } from "node:path";
import { availableParallelism, tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);
const EXEC_MAX_BUFFER = 16 * 1024 * 1024;
const PACK_CONCURRENCY = Math.min(6, Math.max(2, availableParallelism()));

const ROOT = join(import.meta.dirname, "..");
const PACKAGES_DIR = join(ROOT, "packages");
const DEP_FIELDS = ["dependencies", "devDependencies", "peerDependencies", "optionalDependencies"];
const RUNTIME_IMPORT_EXTENSIONS = new Set([".js", ".mjs", ".cjs", ".json", ".wasm", ".node"]);
const PACKED_JAVASCRIPT_FILE_PATTERN = /\.(?:js|mjs|cjs)$/;
const PACKED_CSS_FILE_PATTERN = /\.css$/;
// A stylesheet a host embeds must not fetch from another origin: hosts with a strict font or style policy
// (Desktop's is `font-src 'self'`) refuse the request, and every load would call out to a server.
const REMOTE_CSS_URL_PATTERN = /(?:url\(\s*["']?|@import\s+["'])((?:https?:)?\/\/[^"')\s]+)/gi;
const SIZE_BUDGETS_FILE = "scripts/package-size-budgets.json";
// A budget sits 5% above the measured size; a package that shrinks 15% below
// its budget fails until the budget follows it down, so budgets only ratchet down.
// A few hundred bytes over the budget is not bloat: only more than 1% over fails.
const SIZE_BUDGET_HEADROOM = 1.05;
const SIZE_BUDGET_RATCHET = 0.85;
const SIZE_BUDGET_TOLERANCE = 1.01;

function listWorkspacePackageDirs() {
  return readdirSync(PACKAGES_DIR)
    .map((dir) => join("packages", dir))
    .filter((dir) => existsSync(join(ROOT, dir, "package.json")));
}

function listWorkspaceRefs(pkg) {
  return DEP_FIELDS.flatMap((field) =>
    Object.entries(pkg[field] || {})
      .filter(([, spec]) => String(spec).startsWith("workspace:"))
      .map(([depName, spec]) => `${field}:${depName}=${spec}`),
  );
}

function listMissingPublishedExports(pkg) {
  if (!pkg.exports || !pkg.publishConfig?.exports) return [];

  return Object.keys(pkg.exports).filter((exportKey) => !(exportKey in pkg.publishConfig.exports));
}

function normalizePackagePath(path) {
  return path.replace(/^\.\//, "");
}

function isPackageLocalPath(path) {
  return path.startsWith("./") || path.startsWith("dist/") || path.startsWith("src/");
}

function isPublishedSourceEntrypoint(path) {
  return /^src\/.*\.(?:ts|tsx|mts|cts)$/.test(normalizePackagePath(path));
}

function appendManifestEntry(entries, trail, path) {
  entries.push({ field: trail.join(".") || "<root>", path });
}

function collectStringEntrypoint(value, trail, entries) {
  appendManifestEntry(entries, trail, value);
  return entries;
}

function collectArrayEntrypoints(value, trail, entries) {
  value.forEach((item, index) =>
    collectManifestEntrypoints(item, [...trail, String(index)], entries),
  );
  return entries;
}

function collectObjectEntrypoints(value, trail, entries) {
  Object.entries(value).forEach(([key, nested]) =>
    collectManifestEntrypoints(nested, [...trail, key], entries),
  );
  return entries;
}

function isStringEntrypoint(value) {
  return typeof value === "string";
}

function isArrayEntrypoint(value) {
  return Array.isArray(value);
}

function isObjectEntrypoint(value) {
  return Boolean(value) && typeof value === "object";
}

const MANIFEST_ENTRY_COLLECTORS = [
  [isStringEntrypoint, collectStringEntrypoint],
  [isArrayEntrypoint, collectArrayEntrypoints],
  [isObjectEntrypoint, collectObjectEntrypoints],
];

function collectManifestEntrypoints(value, trail = [], entries = []) {
  const collector = MANIFEST_ENTRY_COLLECTORS.find(([matches]) => matches(value));
  return collector ? collector[1](value, trail, entries) : entries;
}

function listPackedEntrypoints(pkg) {
  const entries = [];

  for (const field of ["main", "module", "types", "typings"]) {
    if (typeof pkg[field] === "string") {
      entries.push({ field, path: pkg[field] });
    }
  }

  if (pkg.exports != null) {
    entries.push(...collectManifestEntrypoints(pkg.exports, ["exports"]));
  }

  return entries.filter((entry) => isPackageLocalPath(entry.path));
}

function parsePackedFileList(output) {
  return new Set(
    output
      .split("\n")
      .filter(Boolean)
      .map((path) => path.replace(/^package\//, "")),
  );
}

function listPackedFiles(filename) {
  const output = execFileSync("tar", ["-tf", filename], {
    cwd: ROOT,
    encoding: "utf8",
    maxBuffer: EXEC_MAX_BUFFER,
  });
  return parsePackedFileList(output);
}

async function listPackedFilesAsync(filename) {
  const { stdout } = await execFileAsync("tar", ["-tf", filename], {
    cwd: ROOT,
    encoding: "utf8",
    maxBuffer: EXEC_MAX_BUFFER,
  });
  return parsePackedFileList(stdout);
}

function stripSpecifierQuery(specifier) {
  return specifier.replace(/[?#].*$/, "");
}

function hasExplicitRuntimeExtension(specifier) {
  return RUNTIME_IMPORT_EXTENSIONS.has(extname(stripSpecifierQuery(specifier)));
}

function listImportSpecifiers(source) {
  const file = ts.createSourceFile(
    "packed.js",
    source,
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.JS,
  );
  const specifiers = [];
  const visit = (node) => {
    let target;
    let dynamic = false;
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) target = node.moduleSpecifier;
    if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === "require"))
    ) {
      target = node.arguments[0];
      dynamic = node.expression.kind === ts.SyntaxKind.ImportKeyword;
    }
    if (target && ts.isStringLiteral(target))
      specifiers.push({ index: node.getStart(file), specifier: target.text, dynamic });
    ts.forEachChild(node, visit);
  };
  visit(file);
  return specifiers;
}

function lineNumberAt(source, index) {
  return source.slice(0, index).split("\n").length;
}

function readPackedFile(filename, file) {
  return execFileSync("tar", ["-xOf", filename, `package/${file}`], {
    cwd: ROOT,
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
}

function withExtractedTarball(filename, run) {
  const dir = mkdtempSync(join(tmpdir(), "hyperframes-extract-"));
  try {
    execFileSync("tar", ["-xzf", filename, "-C", dir], { cwd: ROOT });
    return run(join(dir, "package"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function withExtractedTarballAsync(filename, run) {
  const dir = mkdtempSync(join(tmpdir(), "hyperframes-extract-"));
  try {
    await execFileAsync("tar", ["-xzf", filename, "-C", dir], {
      cwd: ROOT,
      maxBuffer: EXEC_MAX_BUFFER,
    });
    return await run(join(dir, "package"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function measureDirectoryBytes(dir) {
  let total = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      total += measureDirectoryBytes(fullPath);
    } else if (entry.isFile()) {
      total += lstatSync(fullPath).size;
    }
  }
  return total;
}

export async function mapWithConcurrency(items, concurrency, worker) {
  const results = new Array(items.length);
  const limit = Math.max(1, Math.min(concurrency, items.length));
  let nextIndex = 0;
  let firstError = null;

  const runWorker = async () => {
    while (firstError === null) {
      const index = nextIndex;
      if (index >= items.length) return;
      nextIndex += 1;
      try {
        results[index] = await worker(items[index], index);
      } catch (error) {
        firstError ??= error;
        return;
      }
    }
  };

  await Promise.allSettled(Array.from({ length: limit }, runWorker));
  if (firstError !== null) throw firstError;
  return results;
}

export async function runConsumerChecks(checks) {
  const settled = await Promise.allSettled(checks.map((run) => run()));
  const firstFailure = settled.find((entry) => entry.status === "rejected");
  if (firstFailure) throw firstFailure.reason;
  return settled.map((entry) => entry.value);
}

function makeFileParser(readFile) {
  const cache = new Map();
  return (file) => {
    let parsed = cache.get(file);
    if (!parsed) {
      const source = readFile(file);
      parsed = { source, specifiers: listImportSpecifiers(source) };
      cache.set(file, parsed);
    }
    return parsed;
  };
}

function verifyPackedEntrypoints(workspace, packedPackage, packedFiles) {
  const entries = listPackedEntrypoints(packedPackage);
  const sourceEntries = entries.filter((entry) => isPublishedSourceEntrypoint(entry.path));
  if (sourceEntries.length > 0) {
    throw new Error(
      `Packed manifest for ${workspace} exposes source TypeScript entrypoints: ` +
        sourceEntries.map((entry) => `${entry.field}:${entry.path}`).join(", "),
    );
  }

  const missingEntries = entries.filter((entry) => {
    const normalized = normalizePackagePath(entry.path);
    return !normalized.includes("*") && !packedFiles.has(normalized);
  });

  if (missingEntries.length > 0) {
    throw new Error(
      `Packed manifest for ${workspace} points at missing files: ` +
        missingEntries.map((entry) => `${entry.field}:${entry.path}`).join(", "),
    );
  }
}

function resolvePackedRelativeImport(fromFile, specifier) {
  return posix.normalize(posix.join(posix.dirname(fromFile), stripSpecifierQuery(specifier)));
}

export function listPackedJavaScriptImportIssues(filename, packedFiles, io = {}) {
  const readFile = io.readFile ?? ((file) => readPackedFile(filename, file));
  const parseFile = io.parseFile ?? makeFileParser(readFile);
  return [...packedFiles]
    .filter((file) => PACKED_JAVASCRIPT_FILE_PATTERN.test(file))
    .flatMap((file) => {
      const { source, specifiers } = parseFile(file);
      const relative = specifiers.filter(({ specifier }) => /^\.\.?\//.test(specifier));
      return relative.flatMap(({ index, specifier }) => {
        if (!hasExplicitRuntimeExtension(specifier)) {
          return [`${file}:${lineNumberAt(source, index)} imports ${specifier}`];
        }

        const target = resolvePackedRelativeImport(file, specifier);
        if (!packedFiles.has(target)) {
          return [`${file}:${lineNumberAt(source, index)} imports missing ${specifier}`];
        }

        return [];
      });
    });
}

const DECLARING_FIELDS = ["dependencies", "peerDependencies", "optionalDependencies"];

function packageNameOf(specifier) {
  const [scope, name] = specifier.split("/");
  return scope.startsWith("@") ? `${scope}/${name}` : scope;
}

/** Bare static imports in the packed JavaScript that the packed manifest leaves to whatever else is installed. */
export function listUndeclaredPackageImports(filename, packedFiles, packedPackage, io = {}) {
  const readFile = io.readFile ?? ((file) => readPackedFile(filename, file));
  const parseFile = io.parseFile ?? makeFileParser(readFile);
  const fields = DECLARING_FIELDS.flatMap((field) => Object.keys(packedPackage[field] ?? {}));
  const declared = new Set([packedPackage.name, ...fields]);
  return [...packedFiles]
    .filter((file) => PACKED_JAVASCRIPT_FILE_PATTERN.test(file))
    .flatMap((file) => {
      const { source, specifiers } = parseFile(file);
      return specifiers
        .filter(({ dynamic }) => !dynamic)
        .filter(({ specifier }) => !/^(\.|\/|#|[a-z]+:)/.test(specifier) && !isBuiltin(specifier))
        .filter(({ specifier }) => !declared.has(packageNameOf(specifier)))
        .map(
          ({ index, specifier }) =>
            `${file}:${lineNumberAt(source, index)} imports ${packageNameOf(specifier)}`,
        );
    });
}

function verifyPackedPackageImports(workspace, filename, packedFiles, packedPackage, io) {
  const undeclared = listUndeclaredPackageImports(filename, packedFiles, packedPackage, io);
  if (undeclared.length > 0) {
    throw new Error(
      `Packed JavaScript for ${workspace} imports packages its manifest does not declare, so it works only where ` +
        `something else installed them. Add each to dependencies, or to peerDependencies if the user brings it: ` +
        undeclared.slice(0, 10).join(", "),
    );
  }
}

export function listPackedRemoteCssUrls(filename, packedFiles, io = {}) {
  const readFile = io.readFile ?? ((file) => readPackedFile(filename, file));
  return [...packedFiles]
    .filter((file) => PACKED_CSS_FILE_PATTERN.test(file))
    .flatMap((file) => {
      const source = readFile(file);
      return [...source.matchAll(REMOTE_CSS_URL_PATTERN)].map(
        (match) => `${file}:${lineNumberAt(source, match.index)} loads ${match[1]}`,
      );
    });
}

function verifyPackedCssUrls(workspace, filename, packedFiles, io) {
  const remote = listPackedRemoteCssUrls(filename, packedFiles, io);
  if (remote.length > 0) {
    throw new Error(
      `Packed CSS for ${workspace} loads files from another server; ship them in the package or drop them: ` +
        remote.slice(0, 10).join(", "),
    );
  }
}

const PACKED_TEST_FILE_PATTERN = /(?:(?:^|\/)__tests__\/.*|\.test\.[^/]+)$/;

export function listPackedTestFiles(packedFiles) {
  return [...packedFiles].filter((file) => PACKED_TEST_FILE_PATTERN.test(file)).sort();
}

function verifyNoPackedTests(workspace, packedFiles) {
  const tests = listPackedTestFiles(packedFiles);
  if (tests.length > 0) {
    throw new Error(
      `Packed ${workspace} ships ${tests.length} test files; leave them out of its "files": ` +
        tests.slice(0, 10).join(", "),
    );
  }
}

function verifyPackedJavaScriptImports(workspace, filename, packedFiles, io) {
  const importIssues = listPackedJavaScriptImportIssues(filename, packedFiles, io);
  if (importIssues.length > 0) {
    throw new Error(
      `Packed JavaScript for ${workspace} contains Node-incompatible relative imports: ` +
        importIssues.slice(0, 10).join(", "),
    );
  }
}

export function parsePackJson(output, workspace) {
  try {
    // pnpm lifecycle scripts can precede the pretty-printed JSON result with stdout.
    const start = output.search(/^[{[]/m);
    const parsed = JSON.parse(output.slice(start));
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    throw new Error(`Could not parse pnpm pack JSON output for ${workspace}`);
  }
}

function readWorkspacePackage(workspace) {
  return JSON.parse(readFileSync(join(ROOT, workspace, "package.json"), "utf8"));
}

function assertPublishedExportsMatchSource(workspace, sourcePackageJson) {
  const missingPublishedExports = listMissingPublishedExports(sourcePackageJson);
  if (missingPublishedExports.length === 0) return;

  throw new Error(
    `${workspace} publishConfig.exports is missing source exports: ${missingPublishedExports.join(", ")}`,
  );
}

async function packWorkspaceAsync(workspace, packDir) {
  const { stdout } = await execFileAsync(
    "pnpm",
    ["pack", "--json", "--pack-destination", packDir],
    {
      cwd: join(ROOT, workspace),
      encoding: "utf8",
      maxBuffer: EXEC_MAX_BUFFER,
    },
  );
  const [{ filename }] = parsePackJson(stdout, workspace);
  return filename;
}

export function verifyCliLicense(workspace, sourcePackage, packedPackage) {
  if (workspace !== "packages/cli") return;

  const expectedLicense = "Apache-2.0";
  if (sourcePackage.license !== expectedLicense) {
    throw new Error(`${workspace} must declare license ${expectedLicense}`);
  }
  if (packedPackage.license !== sourcePackage.license) {
    throw new Error(`${workspace} packed manifest must preserve license ${expectedLicense}`);
  }
}

function assertNoWorkspaceRefs(workspace, packedPackage) {
  const packedRefs = listWorkspaceRefs(packedPackage);
  if (packedRefs.length === 0) return;

  throw new Error(
    `Packed manifest for ${workspace} still contains workspace refs: ${packedRefs.join(", ")}`,
  );
}

function verifyExtractedPackage(workspace, sourcePackage, filename, packedFiles, packageDir) {
  const readFile = (file) => readFileSync(join(packageDir, file), "utf8");
  const io = { readFile, parseFile: makeFileParser(readFile) };
  const packedPackage = JSON.parse(readFile("package.json"));

  verifyCliLicense(workspace, sourcePackage, packedPackage);
  assertNoWorkspaceRefs(workspace, packedPackage);
  verifyPackedEntrypoints(workspace, packedPackage, packedFiles);
  verifyPackedJavaScriptImports(workspace, filename, packedFiles, io);
  verifyPackedPackageImports(workspace, filename, packedFiles, packedPackage, io);
  verifyPackedCssUrls(workspace, filename, packedFiles, io);
  verifyNoPackedTests(workspace, packedFiles);
  return packedPackage;
}

export function verifyPackedWorkspace(workspace, sourcePackage, filename) {
  const packedFiles = listPackedFiles(filename);
  return withExtractedTarball(filename, (packageDir) =>
    verifyExtractedPackage(workspace, sourcePackage, filename, packedFiles, packageDir),
  );
}

async function verifyPackedWorkspaceWithSizeAsync(workspace, sourcePackage, filename) {
  const packedFiles = await listPackedFilesAsync(filename);
  return withExtractedTarballAsync(filename, (packageDir) => {
    const packedPackage = verifyExtractedPackage(
      workspace,
      sourcePackage,
      filename,
      packedFiles,
      packageDir,
    );
    return {
      packedPackage,
      packedFiles,
      sizes: {
        packed: statSync(filename).size,
        unpacked: measureDirectoryBytes(packageDir),
      },
    };
  });
}

export function packageExportSpecifier(packageName, exportKey) {
  return exportKey === "." ? packageName : `${packageName}/${exportKey.replace(/^\.\//, "")}`;
}

export function listPackedExportContracts(packedWorkspaces) {
  return packedWorkspaces.flatMap(({ workspace, packedPackage, descriptor }) => {
    const sourceDescriptor =
      descriptor ??
      (workspace && existsSync(join(ROOT, workspace, "package-subpaths.json"))
        ? JSON.parse(readFileSync(join(ROOT, workspace, "package-subpaths.json"), "utf8"))
        : null);
    return Object.entries(packedPackage.exports ?? {}).map(([exportKey, target]) => ({
      specifier: packageExportSpecifier(packedPackage.name, exportKey),
      typechecked: Boolean(target?.types),
      environments: sourceDescriptor?.subpaths?.[exportKey]?.environments ?? ["browser", "node"],
    }));
  });
}

/** Render browser imports as live namespace bindings so sideEffects:false cannot erase the gate. */
export function renderBrowserConsumer(specifiers) {
  const bindings = specifiers.map((_, index) => `packedBrowserModule${index}`);
  const imports = specifiers.map(
    (specifier, index) => `import * as ${bindings[index]} from ${JSON.stringify(specifier)};`,
  );
  return [
    ...imports,
    `const packedBrowserModules = [${bindings.join(", ")}];`,
    `console.log("Packed browser exports", packedBrowserModules.map((module) => Object.keys(module)));`,
    "",
  ].join("\n");
}

/** Name every typed export in a type-only import: a bare `import "x"` lets tsc skip unresolved targets. */
export function renderTypeConsumer(specifiers) {
  return `${specifiers
    .map(
      (specifier, index) =>
        `import type * as packedTypes${index} from ${JSON.stringify(specifier)};`,
    )
    .join("\n")}\nexport {};\n`;
}

/** Strict Node ESM, with declarations checked: skipLibCheck hides unresolvable imports inside .d.ts files. */
export const CONSUMER_TSCONFIG = {
  compilerOptions: {
    target: "ES2022",
    module: "NodeNext",
    moduleResolution: "NodeNext",
    lib: ["ESNext", "DOM", "DOM.Iterable"],
    types: ["node"],
    strict: true,
    skipLibCheck: false,
    noEmit: true,
  },
  include: ["consumer.ts"],
};

/** Count tsc errors by the installed package they come from, so a failure names its owner. */
export function countTypeErrorsByPackage(output) {
  const counts = {};
  for (const line of output.split("\n")) {
    const match = /^(\S+?)\(\d+,\d+\): error TS\d+/.exec(line);
    if (!match) continue;
    const owner = /(?:^|\/)node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(match[1])?.[1] ?? match[1];
    counts[owner] = (counts[owner] ?? 0) + 1;
  }
  return counts;
}

async function typecheckPackedConsumerAsync(fixtureDir) {
  try {
    await execFileAsync(
      process.execPath,
      [join(fixtureDir, "node_modules", "typescript", "bin", "tsc")],
      {
        cwd: fixtureDir,
        encoding: "utf8",
        maxBuffer: EXEC_MAX_BUFFER,
      },
    );
  } catch (error) {
    const output = `${error.stdout ?? ""}${error.stderr ?? ""}`;
    const counts = Object.entries(countTypeErrorsByPackage(output))
      .map(([owner, count]) => `${owner}: ${count}`)
      .join(", ");
    throw new Error(
      `Packed declarations fail a NodeNext consumer (module/moduleResolution nodenext, skipLibCheck false). ` +
        `Errors by package: ${counts || "unknown"}\n${output.split("\n").slice(0, 20).join("\n")}`,
    );
  }
}

function writeConsumerFixture(packDir, packedWorkspaces) {
  const fixtureDir = join(packDir, "consumer");
  mkdirSync(fixtureDir);
  const rootPackage = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
  const workspaceFileDeps = Object.fromEntries(
    packedWorkspaces.map(({ filename, packedPackage }) => [packedPackage.name, `file:${filename}`]),
  );
  const dependencies = { ...workspaceFileDeps };
  // Execute optional integration subpaths (for example aws-lambda/cdk) with
  // their declared peer contract satisfied, exactly as an adopter would.
  for (const { packedPackage } of packedWorkspaces) {
    for (const [peer, version] of Object.entries(packedPackage.peerDependencies ?? {})) {
      dependencies[peer] ??= version;
    }
  }
  dependencies.typescript = rootPackage.devDependencies.typescript;
  dependencies["@types/node"] = rootPackage.devDependencies["@types/node"];
  const studioPackage = JSON.parse(
    readFileSync(join(ROOT, "packages/studio/package.json"), "utf8"),
  );
  dependencies.vite = studioPackage.devDependencies.vite;
  // Studio's declarations name React types; a React consumer brings these itself.
  dependencies["@types/react"] = studioPackage.devDependencies["@types/react"];
  dependencies["@types/react-dom"] = studioPackage.devDependencies["@types/react-dom"];
  writeFileSync(
    join(fixtureDir, "package.json"),
    JSON.stringify(
      {
        name: "packed-consumer",
        private: true,
        type: "module",
        dependencies,
        // Each packed tarball pins its inter-@hyperframes deps to the exact
        // release version. On a release bump that version is not on the registry
        // yet, so a plain install fails to resolve those transitive deps. Force
        // every @hyperframes/* to the sibling local tarball so the check is
        // self-contained pre-publish (matches how the packages install together).
        overrides: { ...workspaceFileDeps },
      },
      null,
      2,
    ),
  );

  const contracts = listPackedExportContracts(packedWorkspaces);
  const typedSpecifiers = contracts
    .filter(({ typechecked }) => typechecked)
    .map(({ specifier }) => specifier);
  writeFileSync(join(fixtureDir, "consumer.ts"), renderTypeConsumer(typedSpecifiers));
  writeFileSync(join(fixtureDir, "tsconfig.json"), JSON.stringify(CONSUMER_TSCONFIG, null, 2));

  const specifiers = contracts.map(({ specifier }) => specifier);
  const nodeSpecifiers = contracts
    .filter(({ environments }) => environments.includes("node"))
    .map(({ specifier }) => specifier);
  const browserSpecifiers = contracts
    .filter(({ environments, typechecked }) => environments.includes("browser") && typechecked)
    .map(({ specifier }) => specifier);
  writeFileSync(
    join(fixtureDir, "consumer-smoke.mjs"),
    `import { existsSync } from "node:fs";\n` +
      `import { join } from "node:path";\n` +
      `const specifiers = ${JSON.stringify(specifiers, null, 2)};\n` +
      `const nodeSpecifiers = ${JSON.stringify(nodeSpecifiers, null, 2)};\n` +
      `for (const specifier of specifiers) import.meta.resolve(specifier);\n` +
      `for (const specifier of nodeSpecifiers) {\n` +
      `  const options = specifier.endsWith(".json") ? { with: { type: "json" } } : undefined;\n` +
      `  await import(specifier, options);\n` +
      `}\n` +
      `const terraform = await import("@hyperframes/gcp-cloud-run/terraform");\n` +
      `if (!existsSync(join(terraform.getTerraformModuleDir(), "main.tf"))) throw new Error("packed Terraform module missing");\n` +
      `console.log(\`Resolved \${specifiers.length} packed exports and executed \${nodeSpecifiers.length} Node exports.\`);\n` +
      `process.exit(0);\n`,
  );
  writeFileSync(join(fixtureDir, "browser-consumer.ts"), renderBrowserConsumer(browserSpecifiers));
  writeFileSync(
    join(fixtureDir, "vite.config.mjs"),
    `import { defineConfig } from "vite";\n` +
      `export default defineConfig({ build: { lib: { entry: "browser-consumer.ts", formats: ["es"] }, outDir: "browser-dist" } });\n`,
  );
  return fixtureDir;
}

// npm lists a new version before every mirror serves its tarball, so resolving one published minutes ago
// can 404 and fail the install. The consumer gets the third-party versions that were on npm a day ago.
export const CONSUMER_MIN_RELEASE_AGE_SECONDS = 24 * 60 * 60;

const BLOCKED_BY_AGE =
  /No version matching "([^"]+)" found for specifier "([^"]+)" \(blocked by minimum-release-age/g;

const MAX_AGE_RETRIES = 5;

/** `allowed` plus the packages bun refused as too new, or null when it refused none new or names none. */
export function ageBlockedPackages(stderr, allowed = []) {
  const names = [...stderr.matchAll(BLOCKED_BY_AGE)].map(([, a, b]) =>
    [a, b].find((name) => stderr.includes(`${name}@${name === a ? b : a} failed to resolve`)),
  );
  if (!names.length || !names.every(Boolean) || names.every((name) => allowed.includes(name))) {
    return null;
  }
  return [...new Set([...allowed, ...names])];
}

export function installConsumer(dir, { args = [], env = process.env } = {}) {
  const install = () =>
    execFileSync(
      "bun",
      [
        "install",
        "--ignore-scripts",
        `--minimum-release-age=${CONSUMER_MIN_RELEASE_AGE_SECONDS}`,
        ...args,
      ],
      { cwd: dir, encoding: "utf8", stdio: "pipe", env },
    );
  // A same-day dependency bump: every version its range allows is younger than the age, and the repo
  // installed it already, so its tarball is served. Only those packages skip the age, and each
  // one allowed can pull in another fresh package.
  let allowed = [];
  for (let retries = 0; ; retries++) {
    try {
      install();
      return;
    } catch (error) {
      const next =
        retries < MAX_AGE_RETRIES ? ageBlockedPackages(`${error.stderr ?? ""}`, allowed) : null;
      if (!next) throw error;
      console.log(
        `Consumer install: newer than the release age, allowed: ${next.filter((name) => !allowed.includes(name)).join(", ")}`,
      );
      allowed = next;
      writeFileSync(
        join(dir, "bunfig.toml"),
        `[install]\nminimumReleaseAgeExcludes = ${JSON.stringify(allowed)}\n`,
      );
    }
  }
}

async function verifyPackedConsumerAsync(packDir, packedWorkspaces) {
  const fixtureDir = writeConsumerFixture(packDir, packedWorkspaces);
  installConsumer(fixtureDir);
  const [, smokeResult, , , shareCaptureResult] = await runConsumerChecks([
    () => typecheckPackedConsumerAsync(fixtureDir),
    () =>
      execFileAsync("node", ["consumer-smoke.mjs"], {
        cwd: fixtureDir,
        encoding: "utf8",
        maxBuffer: EXEC_MAX_BUFFER,
      }),
    () =>
      execFileAsync(join(fixtureDir, "node_modules", ".bin", "vite"), ["build"], {
        cwd: fixtureDir,
        encoding: "utf8",
        maxBuffer: EXEC_MAX_BUFFER,
      }),
    async () => {
      const { stdout } = await execFileAsync(
        join(fixtureDir, "node_modules", ".bin", "hyperframes"),
        ["--help"],
        {
          cwd: fixtureDir,
          encoding: "utf8",
          maxBuffer: EXEC_MAX_BUFFER,
          env: { ...process.env, HYPERFRAMES_TELEMETRY_DISABLED: "1" },
        },
      );
      if (!stdout.toLowerCase().includes("hyperframes")) {
        throw new Error("Packed CLI help did not identify HyperFrames");
      }
    },
    () =>
      execFileAsync(
        "node",
        [
          join(ROOT, "scripts", "check-cli-share-capture.mjs"),
          join(fixtureDir, "node_modules", "@hyperframes", "cli", "dist"),
        ],
        { cwd: fixtureDir, encoding: "utf8", maxBuffer: EXEC_MAX_BUFFER, timeout: 30_000 },
      ),
  ]);
  if (shareCaptureResult.stdout.trim()) console.log(shareCaptureResult.stdout.trim());
  console.log(smokeResult.stdout.trim());
  console.log(
    "Verified clean packed consumer install, Node execution, NodeNext declaration check, Vite resolution, and CLI startup.",
  );
}

function measurePackedSize(filename) {
  return {
    packed: statSync(filename).size,
    unpacked: execFileSync("tar", ["-xOf", filename], { cwd: ROOT, maxBuffer: 1 << 30 }).length,
  };
}

export function listPackageSizeIssues(name, sizes, budget, baseBudget) {
  const suggest = (bytes) => Math.ceil(bytes * SIZE_BUDGET_HEADROOM);
  if (!budget) {
    return [
      `${name} has no size budget: add "${name}": { "packed": ${suggest(sizes.packed)}, "unpacked": ${suggest(sizes.unpacked)} } to ${SIZE_BUDGETS_FILE}`,
    ];
  }
  return ["packed", "unpacked"].flatMap((kind) => {
    if (!Number.isFinite(budget[kind]) || budget[kind] <= 0) {
      return [`${name} has an invalid ${kind} budget in ${SIZE_BUDGETS_FILE}: use a byte count.`];
    }
    if (sizes[kind] > budget[kind] * SIZE_BUDGET_TOLERANCE) {
      return [
        `${name} ${kind} size ${sizes[kind]} bytes is over its budget of ${budget[kind]} by more than 1%. Keep source maps, tests and unused assets out of the tarball; raise the budget to ${suggest(sizes[kind])} in ${SIZE_BUDGETS_FILE} only with the reason in the PR.`,
      ];
    }
    const raised = baseBudget !== undefined && budget[kind] > (baseBudget?.[kind] ?? 0);
    if (raised && budget[kind] < suggest(sizes[kind])) {
      return [
        `${name} ${kind} budget was raised to ${budget[kind]}, under its measured ${sizes[kind]} bytes plus 5%: raise it to ${suggest(sizes[kind])} in ${SIZE_BUDGETS_FILE} so the next change has room.`,
      ];
    }
    if (sizes[kind] < budget[kind] * SIZE_BUDGET_RATCHET) {
      return [
        `${name} ${kind} size ${sizes[kind]} bytes is well under its budget of ${budget[kind]}: lower it to ${suggest(sizes[kind])} in ${SIZE_BUDGETS_FILE} so the saving stays.`,
      ];
    }
    return [];
  });
}

function verifyPackageSizes(packedWorkspaces) {
  const budgets = JSON.parse(readFileSync(join(ROOT, SIZE_BUDGETS_FILE), "utf8"));
  const baseFile = process.env.SIZE_BUDGETS_BASE_FILE;
  const baseBudgets =
    baseFile && existsSync(baseFile) ? JSON.parse(readFileSync(baseFile, "utf8")) : undefined;
  const issues = packedWorkspaces.flatMap(({ filename, packedPackage, sizes }) =>
    listPackageSizeIssues(
      packedPackage.name,
      sizes ?? measurePackedSize(filename),
      budgets[packedPackage.name],
      baseBudgets && (baseBudgets[packedPackage.name] ?? null),
    ),
  );
  if (issues.length > 0) throw new Error(`Package size budgets:\n${issues.join("\n")}`);
  console.log(`Verified ${packedWorkspaces.length} packages are within their size budgets.`);
}

async function packAndVerifyWorkspaceAsync(workspace, packDir) {
  const sourcePackageJson = readWorkspacePackage(workspace);
  if (sourcePackageJson.private) return null;

  assertPublishedExportsMatchSource(workspace, sourcePackageJson);
  const filename = await packWorkspaceAsync(workspace, packDir);
  const { packedPackage, packedFiles, sizes } = await verifyPackedWorkspaceWithSizeAsync(
    workspace,
    sourcePackageJson,
    filename,
  );
  console.log(`Verified ${workspace}: packed manifest is publish-safe.`);
  return { workspace, filename, packedPackage, packedFiles, sizes };
}

const LAMBDA_PIN_ASSETS = [
  { asset: "hyperframes-lambda-handler.zip", flags: [] },
  { asset: "hyperframes-lambda-video-arm64.oci.tar", flags: ["--video-image"] },
];

// The publish job pins the Lambda release assets before this check. Anywhere else, sparse stand-ins of release
// size go through the same pin script, so the size check packs the file list a release publishes. Files a
// developer already built (zip, image, their hashes and pins) are moved aside first and put back by the cleanup.
function pinStandInLambdaAssets() {
  const lambda = join(PACKAGES_DIR, "aws-lambda");
  const prebuilt = join(lambda, "prebuilt");
  if (existsSync(join(prebuilt, "handler-zip.json"))) return () => {};
  const dist = join(ROOT, "dist");
  mkdirSync(dist, { recursive: true });
  const built = join(lambda, "dist", "handler.zip");
  const stands = LAMBDA_PIN_ASSETS.flatMap(({ asset }) => [
    join(dist, asset),
    join(dist, `${asset.split(".")[0]}.sha256`),
  ]);
  const pins = [join(prebuilt, "handler-zip.json"), join(prebuilt, "video-image.json")];
  const aside = mkdtempSync(join(dist, "aside-"));
  const moved = [built, `${built}.manifest.json`, ...stands, ...pins]
    .filter((path) => existsSync(path))
    .map((path, index) => {
      const to = join(aside, String(index));
      renameSync(path, to);
      return [path, to];
    });
  const restore = () => {
    [...stands, ...pins].forEach((path) => rmSync(path, { force: true }));
    moved.forEach(([path, to]) => renameSync(to, path));
    rmSync(aside, { force: true, recursive: true });
  };
  try {
    for (const { asset, flags } of LAMBDA_PIN_ASSETS) {
      const path = join(dist, asset);
      writeFileSync(path, "");
      truncateSync(path, 150_000_000);
      execFileSync("bun", [join(lambda, "scripts", "pin-handler-zip.ts"), ...flags], {
        cwd: ROOT,
        stdio: "ignore",
      });
    }
  } catch (error) {
    restore();
    throw error;
  }
  return restore;
}

// npm preserves source executable bits and dev dependency ranges that pnpm rewrites.
function keepPublicCli({ workspace, filename, packedFiles }, keepDir) {
  const source = join(ROOT, workspace);
  const manifest = readWorkspacePackage(workspace);
  manifest.name = "hyperframes";
  withExtractedTarball(filename, (dir) => {
    for (const file of packedFiles) {
      const mode = statSync(join(source, file)).mode & 0o777;
      chmodSync(join(dir, file), mode);
    }
    writeFileSync(join(dir, "package.json"), JSON.stringify(manifest, null, 2) + "\n");
    execFileSync("npm", ["pack", "--offline", "--silent", "--pack-destination", keepDir], {
      cwd: dir,
      maxBuffer: EXEC_MAX_BUFFER,
    });
    const kept = listPackedFiles(join(keepDir, `${manifest.name}-${manifest.version}.tgz`));
    if (kept.size !== packedFiles.size || [...packedFiles].some((file) => !kept.has(file))) {
      throw new Error("The public CLI comparison has different files from the checked CLI");
    }
  });
}

// pnpm inherits the root license only when packing from the workspace root.
export function keepPackedTarballs(packedWorkspaces, outputDir) {
  const keepDir = resolve(outputDir);
  mkdirSync(keepDir, { recursive: true });
  const targets = [];
  const filters = [];
  for (const item of packedWorkspaces) {
    const { filename, packedFiles, packedPackage } = item;
    const retained = join(keepDir, basename(filename));
    if (packedPackage.name === "@hyperframes/cli") {
      keepPublicCli(item, keepDir);
    } else if ([...packedFiles].some((file) => /licen[cs]e/i.test(file))) {
      copyFileSync(filename, retained);
    } else {
      filters.push("--filter", packedPackage.name);
      targets.push(retained);
    }
  }
  if (!targets.length) return;
  execFileSync("pnpm", [...filters, "pack", "--pack-destination", keepDir], {
    cwd: ROOT,
    maxBuffer: EXEC_MAX_BUFFER,
  });
  const license = readFileSync(join(ROOT, "LICENSE"));
  for (const name of targets) {
    const retained = execFileSync("tar", ["-xOf", name, "package/LICENSE"]);
    if (!retained.equals(license)) throw new Error(`${name} has a different workspace license`);
  }
}

async function main() {
  const packDir = mkdtempSync(join(tmpdir(), "hyperframes-pack-"));
  const unpinLambda = pinStandInLambdaAssets();
  try {
    const packedWorkspaces = (
      await mapWithConcurrency(listWorkspacePackageDirs(), PACK_CONCURRENCY, (workspace) =>
        packAndVerifyWorkspaceAsync(workspace, packDir),
      )
    ).filter(Boolean);
    await verifyPackedConsumerAsync(packDir, packedWorkspaces);
    verifyPackageSizes(packedWorkspaces);
    if (process.env.PACK_KEEP_DIR) keepPackedTarballs(packedWorkspaces, process.env.PACK_KEEP_DIR);
  } finally {
    unpinLambda();
    rmSync(packDir, { force: true, recursive: true });
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  await main();
}
