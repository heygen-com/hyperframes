import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join, relative } from "node:path";
import { describe, it } from "node:test";
import { Worker } from "node:worker_threads";
import {
  parsePackJson,
  ageBlockedPackages,
  CONSUMER_TSCONFIG,
  countTypeErrorsByPackage,
  installConsumer,
  keepPackedTarballs,
  listPackedExportContracts,
  listPackageSizeIssues,
  listPackedJavaScriptImportIssues,
  listUndeclaredPackageImports,
  listPackedRemoteCssUrls,
  listPackedTestFiles,
  mapWithConcurrency,
  measureDirectoryBytes,
  packageExportSpecifier,
  renderBrowserConsumer,
  renderTypeConsumer,
  runConsumerChecks,
  verifyCliLicense,
  verifyPackedWorkspace,
} from "./verify-packed-manifests.mjs";

const TSC = join(import.meta.dirname, "..", "node_modules", "typescript", "bin", "tsc");

describe("packed manifest verifier", () => {
  it("reads pack JSON after lifecycle output and refuses malformed results", () => {
    const record = { filename: "/tmp/share.tgz" };
    assert.deepEqual(
      parsePackJson(
        `> share prepare\n> npm run build\n\n${JSON.stringify(record, null, 2)}\n`,
        "share",
      ),
      [record],
    );
    assert.deepEqual(parsePackJson(JSON.stringify([record]), "share"), [record]);
    assert.throws(() => parsePackJson("build failed", "share"), /Could not parse/);
  });
  it("passes a package inside its size budget", () => {
    const budget = { packed: 1000, unpacked: 4000 };
    assert.deepEqual(listPackageSizeIssues("pkg", { packed: 950, unpacked: 3900 }, budget), []);
  });

  it("passes a package a few hundred bytes over its budget, within 1%", () => {
    const budget = { packed: 73369, unpacked: 266805 };
    // The sizes the 0.8.187 publish job measured for aws-lambda: 115 B and 208 B over.
    assert.deepEqual(listPackageSizeIssues("pkg", { packed: 73484, unpacked: 267013 }, budget), []);
    assert.deepEqual(
      listPackageSizeIssues(
        "pkg",
        { packed: 1010, unpacked: 4040 },
        {
          packed: 1000,
          unpacked: 4000,
        },
      ),
      [],
    );
  });

  it("fails a package more than 1% over its size budget", () => {
    const issues = listPackageSizeIssues(
      "pkg",
      { packed: 1011, unpacked: 3900 },
      { packed: 1000, unpacked: 4000 },
    );
    assert.equal(issues.length, 1);
    assert.match(
      issues[0],
      /pkg packed size 1011 bytes is over its budget of 1000 by more than 1%/,
    );
  });

  it("names the budget to raise to when a package is over", () => {
    const issues = listPackageSizeIssues(
      "pkg",
      { packed: 1011, unpacked: 3900 },
      { packed: 1000, unpacked: 4000 },
    );
    assert.match(issues[0], /raise the budget to 1062 in/);
  });

  // fails without the fix: a budget raised to the bare measured size passed, and the next queued change crossed it
  it("refuses a budget a change raised without its 5% headroom", () => {
    const issues = listPackageSizeIssues(
      "@hyperframes/inspector",
      { packed: 943048, unpacked: 3900 },
      { packed: 945000, unpacked: 4000 },
      { packed: 933584, unpacked: 4000 },
    );
    assert.equal(issues.length, 1);
    assert.match(issues[0], /packed budget was raised to 945000, .*raise it to 990201 in/);
  });

  it("lets two queued changes that each grow a package about 1% both pass once the first raise keeps headroom", () => {
    const base = { packed: 1000, unpacked: 4000 };
    // The first change grows packed to 1040 and has to raise its budget.
    assert.equal(
      listPackageSizeIssues(
        "pkg",
        { packed: 1040, unpacked: 3900 },
        { ...base, packed: 1040 },
        base,
      ).length,
      1,
    );
    const raised = { ...base, packed: 1092 };
    assert.deepEqual(
      listPackageSizeIssues("pkg", { packed: 1040, unpacked: 3900 }, raised, base),
      [],
    );
    // The second change, queued behind it, adds about 1.2%: the merge group holds both.
    assert.deepEqual(listPackageSizeIssues("pkg", { packed: 1053, unpacked: 3900 }, raised), []);
    assert.equal(
      listPackageSizeIssues("pkg", { packed: 1053, unpacked: 3900 }, { ...base, packed: 1040 })
        .length,
      1,
    );
  });

  it("judges a raise only where the base's budgets were read, and never an unchanged budget", () => {
    const budget = { packed: 945000, unpacked: 4000 };
    assert.deepEqual(listPackageSizeIssues("pkg", { packed: 943048, unpacked: 3900 }, budget), []);
    assert.deepEqual(
      listPackageSizeIssues("pkg", { packed: 943048, unpacked: 3900 }, budget, budget),
      [],
    );
  });

  it("makes a budget follow a package down once it shrinks", () => {
    const issues = listPackageSizeIssues(
      "pkg",
      { packed: 500, unpacked: 3900 },
      { packed: 1000, unpacked: 4000 },
    );
    assert.equal(issues.length, 1);
    assert.match(issues[0], /lower it to 525/);
  });

  it("fails a malformed budget instead of skipping the metric", () => {
    const sizes = { packed: 100, unpacked: 400 };
    for (const budget of [{}, { paked: 100, unpacked: 400 }, { packed: "NaN", unpacked: 400 }]) {
      assert.match(listPackageSizeIssues("pkg", sizes, budget).join("\n"), /invalid packed budget/);
    }
  });

  it("asks for a budget for a new published package", () => {
    assert.match(
      listPackageSizeIssues("pkg", { packed: 100, unpacked: 400 }, undefined)[0],
      /"pkg": \{ "packed": 105, "unpacked": 420 \}/,
    );
  });

  it("requires the CLI package and tarball to declare Apache-2.0", () => {
    assert.throws(
      () => verifyCliLicense("packages/cli", {}, {}),
      /packages\/cli must declare license Apache-2\.0/,
    );
    assert.throws(
      () => verifyCliLicense("packages/cli", { license: "Apache-2.0" }, { license: "UNLICENSED" }),
      /packages\/cli packed manifest must preserve license Apache-2\.0/,
    );
    assert.doesNotThrow(() =>
      verifyCliLicense("packages/cli", { license: "Apache-2.0" }, { license: "Apache-2.0" }),
    );
  });

  it("keeps every browser package live even when it declares sideEffects false", () => {
    const consumer = renderBrowserConsumer(["@hyperframes/parsers", "@hyperframes/lint/browser"]);

    assert.match(consumer, /import \* as packedBrowserModule0 from "@hyperframes\/parsers";/);
    assert.match(consumer, /import \* as packedBrowserModule1 from "@hyperframes\/lint\/browser";/);
    assert.match(consumer, /packedBrowserModules\.map\(\(module\) => Object\.keys\(module\)\)/);
    assert.doesNotMatch(consumer, /import "@hyperframes\/parsers"/);
  });

  it("derives consumer specifiers from the packed export map", () => {
    assert.equal(packageExportSpecifier("@hyperframes/sdk", "."), "@hyperframes/sdk");
    assert.equal(
      packageExportSpecifier("@hyperframes/sdk", "./adapters/fs"),
      "@hyperframes/sdk/adapters/fs",
    );
    assert.deepEqual(
      listPackedExportContracts([
        {
          packedPackage: {
            name: "@hyperframes/example",
            exports: {
              ".": { import: "./dist/index.js", types: "./dist/index.d.ts" },
              "./runtime": "./dist/runtime.js",
            },
          },
        },
      ]),
      [
        {
          specifier: "@hyperframes/example",
          typechecked: true,
          environments: ["browser", "node"],
        },
        {
          specifier: "@hyperframes/example/runtime",
          typechecked: false,
          environments: ["browser", "node"],
        },
      ],
    );
  });

  // fails without the fix: ./server shipped without types, so a TypeScript consumer of it got TS2305
  it("typechecks every export of the published producer, the server included", () => {
    const pkg = JSON.parse(
      readFileSync(new URL("../packages/producer/package.json", import.meta.url), "utf8"),
    );
    const contracts = listPackedExportContracts([
      { packedPackage: { name: pkg.name, exports: pkg.publishConfig.exports } },
    ]);
    assert.deepEqual(
      contracts.filter((contract) => !contract.typechecked).map((contract) => contract.specifier),
      [],
    );
  });

  it("uses descriptor environments to separate Node and browser promises", () => {
    assert.deepEqual(
      listPackedExportContracts([
        {
          packedPackage: {
            name: "@hyperframes/example",
            exports: { ".": { import: "./dist/index.js", types: "./dist/index.d.ts" } },
          },
          descriptor: {
            subpaths: {
              ".": { environments: ["browser"] },
            },
          },
        },
      ]),
      [
        {
          specifier: "@hyperframes/example",
          typechecked: true,
          environments: ["browser"],
        },
      ],
    );
  });

  function withPackedFiles(files, packedFiles, callback) {
    const dir = mkdtempSync(join(tmpdir(), "hyperframes-pack-test-"));
    try {
      const packageDir = join(dir, "package");
      mkdirSync(packageDir, { recursive: true });
      for (const [file, source] of Object.entries(files)) {
        mkdirSync(dirname(join(packageDir, file)), { recursive: true });
        writeFileSync(join(packageDir, file), source, "utf8");
      }

      const tarball = join(dir, "package.tgz");
      execFileSync("tar", ["-czf", tarball, "-C", dir, "package"]);
      callback(tarball, new Set(packedFiles));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it("ignores JSDoc type imports and string examples while checking executable imports", () => {
    withPackedFiles(
      {
        "src/index.mjs": `/** @typedef {import("./types").Host} Host */\nconst example = 'import("./example")';\nimport("./missing");\n`,
      },
      ["src/index.mjs"],
      (tarball, files) => {
        assert.deepEqual(listPackedJavaScriptImportIssues(tarball, files), [
          "src/index.mjs:3 imports ./missing",
        ]);
      },
    );
  });
  // fails without the fix: a packed stylesheet could load fonts from a CDN that strict hosts refuse.
  it("names every test file a tarball would ship", () => {
    const files = new Set([
      "dist/index.js",
      "terraform/workflow.test.ts",
      "src/a/Dock.test.tsx",
      "src/__tests__/fixture.json",
      "src/testing.ts",
      "src/contest.ts",
      "dist/latest.js",
    ]);
    assert.deepEqual(listPackedTestFiles(files), [
      "src/__tests__/fixture.json",
      "src/a/Dock.test.tsx",
      "terraform/workflow.test.ts",
    ]);
  });

  it("reports packed CSS that loads a file from another server", () => {
    withPackedFiles(
      {
        "dist/style.css":
          '@font-face{src:url("https://cdn.example/a.woff2")}\n.b{background:url(//cdn.example/b.png)}\n',
        "src/theme.css": "@import 'https://cdn.example/c.css';\n",
      },
      ["dist/style.css", "src/theme.css"],
      (tarball, files) => {
        assert.deepEqual(listPackedRemoteCssUrls(tarball, files).sort(), [
          "dist/style.css:1 loads https://cdn.example/a.woff2",
          "dist/style.css:2 loads //cdn.example/b.png",
          "src/theme.css:1 loads https://cdn.example/c.css",
        ]);
      },
    );
  });

  it("passes packed CSS whose files are relative or inline", () => {
    withPackedFiles(
      {
        "dist/style.css":
          '@font-face{src:url("./fonts/a.woff2")}\n.b{background:url(data:image/png;base64,AA==)}\n.c{--d:"https://not-a-url-call"}\n',
      },
      ["dist/style.css"],
      (tarball, files) => {
        assert.deepEqual(listPackedRemoteCssUrls(tarball, files), []);
      },
    );
  });

  // fails without the fix: a published entry imported the S3 SDK, which its manifest listed only as a dev dependency.
  it("names each statically imported package the packed JavaScript uses without declaring it, while skipping lazy dynamic imports", () => {
    withPackedFiles(
      {
        "dist/s3.js": [
          'import { S3Client } from "@aws-sdk/client-s3";',
          'import { readFile } from "node:fs/promises";',
          'import { join } from "path";',
          'import { core } from "@hyperframes/core/fonts";',
          'import { self } from "@hyperframes/producer/s3";',
          'import { lazy } from "./lazy.js";',
          'const optional = await import("sharp");',
          'const lazyCloud = await import("@hyperframes/aws-lambda/sdk");',
          'const lazyBrowser = await import("puppeteer");',
          "",
        ].join("\n"),
        "dist/lazy.js": 'export { vi } from "vitest";\n',
      },
      ["dist/s3.js", "dist/lazy.js"],
      (tarball, packedFiles) => {
        const manifest = {
          name: "@hyperframes/producer",
          dependencies: { "@hyperframes/core": "0.10.25" },
          peerDependencies: { sharp: "*" },
          devDependencies: { "@aws-sdk/client-s3": "^3", vitest: "^3" },
        };
        assert.deepEqual(listUndeclaredPackageImports(tarball, packedFiles, manifest), [
          "dist/s3.js:1 imports @aws-sdk/client-s3",
          "dist/lazy.js:1 imports vitest",
        ]);
        manifest.peerDependencies["@aws-sdk/client-s3"] = "^3";
        manifest.optionalDependencies = { vitest: "^3" };
        assert.deepEqual(listUndeclaredPackageImports(tarball, packedFiles, manifest), []);
      },
    );
  });

  it("passes explicit relative JavaScript imports whose target is packed", () => {
    withPackedFiles(
      {
        "dist/index.js": 'import { runtime } from "./generated/runtime-inline.js";\n',
        "dist/generated/runtime-inline.js": "export const runtime = 'ok';\n",
      },
      ["dist/index.js", "dist/generated/runtime-inline.js"],
      (tarball, packedFiles) => {
        assert.deepEqual(listPackedJavaScriptImportIssues(tarball, packedFiles), []);
      },
    );
  });

  it("reports explicit relative JavaScript imports whose target is missing from the tarball", () => {
    withPackedFiles(
      {
        "dist/index.js": 'import { runtime } from "./generated/runtime-inline.js";\n',
      },
      ["dist/index.js"],
      (tarball, packedFiles) => {
        assert.deepEqual(listPackedJavaScriptImportIssues(tarball, packedFiles), [
          "dist/index.js:1 imports missing ./generated/runtime-inline.js",
        ]);
      },
    );
  });

  it("checks export-from, dynamic import, require, and mjs/cjs files", () => {
    withPackedFiles(
      {
        "dist/index.js": 'export * from "./generated/exports.js";\n',
        "dist/dynamic.mjs": 'await import("./generated/dynamic.js");\n',
        "dist/require.cjs": 'require("./generated/require.js");\n',
      },
      ["dist/index.js", "dist/dynamic.mjs", "dist/require.cjs"],
      (tarball, packedFiles) => {
        assert.deepEqual(listPackedJavaScriptImportIssues(tarball, packedFiles), [
          "dist/index.js:1 imports missing ./generated/exports.js",
          "dist/dynamic.mjs:1 imports missing ./generated/dynamic.js",
          "dist/require.cjs:1 imports missing ./generated/require.js",
        ]);
      },
    );
  });

  it("reports extensionless relative imports", () => {
    withPackedFiles(
      {
        "dist/index.js": 'export {\n  runtime\n} from "./generated/runtime-inline";\n',
      },
      ["dist/index.js"],
      (tarball, packedFiles) => {
        assert.deepEqual(listPackedJavaScriptImportIssues(tarball, packedFiles), [
          "dist/index.js:1 imports ./generated/runtime-inline",
        ]);
      },
    );
  });

  it("reports side-effect imports whose target is missing from the tarball", () => {
    withPackedFiles(
      {
        "index.js": 'import "./missing.js";\n',
      },
      ["index.js"],
      (tarball, packedFiles) => {
        assert.deepEqual(listPackedJavaScriptImportIssues(tarball, packedFiles), [
          "index.js:1 imports missing ./missing.js",
        ]);
      },
    );
  });

  it("names each typed export so tsc must resolve and check its declarations", () => {
    assert.equal(
      renderTypeConsumer(["@hyperframes/core", "@hyperframes/core/lint"]),
      'import type * as packedTypes0 from "@hyperframes/core";\n' +
        'import type * as packedTypes1 from "@hyperframes/core/lint";\n' +
        "export {};\n",
    );
  });

  it("attributes consumer type errors to the installed package that owns them", () => {
    const output = [
      "node_modules/@hyperframes/core/dist/adapters/gsap.d.ts(1,35): error TS2835: Relative import paths need explicit file extensions.",
      "node_modules/@hyperframes/core/dist/index.d.ts(2,15): error TS2307: Cannot find module './core.types'.",
      "node_modules/hyperframes/dist/cli.d.ts(1,1): error TS2307: Cannot find module './x'.",
      "consumer.ts(1,30): error TS2307: Cannot find module '@hyperframes/missing'.",
      "  Did you mean './types.js'?",
    ].join("\n");
    assert.deepEqual(countTypeErrorsByPackage(output), {
      "@hyperframes/core": 2,
      hyperframes: 1,
      "consumer.ts": 1,
    });
  });

  function typecheckConsumerOf(declaration) {
    const dir = mkdtempSync(join(tmpdir(), "hyperframes-nodenext-test-"));
    try {
      const pkgDir = join(dir, "node_modules", "@hyperframes", "example");
      mkdirSync(join(pkgDir, "dist"), { recursive: true });
      writeFileSync(
        join(pkgDir, "package.json"),
        JSON.stringify({
          name: "@hyperframes/example",
          type: "module",
          exports: { ".": { types: "./dist/index.d.ts", import: "./dist/index.js" } },
        }),
      );
      writeFileSync(join(pkgDir, "dist", "index.d.ts"), declaration);
      writeFileSync(join(pkgDir, "dist", "types.d.ts"), "export type Example = string;\n");
      writeFileSync(join(dir, "consumer.ts"), renderTypeConsumer(["@hyperframes/example"]));
      // The fixture has no @types/node to load; everything else matches the packed gate.
      const compilerOptions = { ...CONSUMER_TSCONFIG.compilerOptions, types: [] };
      writeFileSync(
        join(dir, "tsconfig.json"),
        JSON.stringify({ ...CONSUMER_TSCONFIG, compilerOptions }),
      );
      execFileSync(process.execPath, [TSC], { cwd: dir, encoding: "utf8", stdio: "pipe" });
      return "";
    } catch (error) {
      return String(error.stdout);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  it("fails a NodeNext consumer on an extensionless import inside a published declaration", () => {
    assert.equal(CONSUMER_TSCONFIG.compilerOptions.skipLibCheck, false);
    assert.match(
      typecheckConsumerOf('export type { Example } from "./types";\n'),
      /node_modules\/@hyperframes\/example\/dist\/index\.d\.ts\(1,\d+\): error TS283[45]/,
    );
    assert.equal(typecheckConsumerOf('export type { Example } from "./types.js";\n'), "");
  });
});

// The install is synchronous, so the registry answers from a worker thread.
const REGISTRY = `
const { createServer } = require("node:http");
const { parentPort, workerData } = require("node:worker_threads");
const { packuments, tarballs } = workerData;
const server = createServer((req, res) => {
  const path = decodeURIComponent(req.url.slice(1));
  const body = path.includes("/-/") ? tarballs[path] : packuments[path];
  if (!body) return res.writeHead(404).end();
  if (typeof body !== "string") return res.writeHead(200).end(Buffer.from(body));
  res.writeHead(200).end(body.replaceAll("{{origin}}", "http://" + req.headers.host));
});
server.listen(0, "127.0.0.1", () => parentPort.postMessage(server.address().port));
`;

function packTarball(dir, name, version, dependencies = {}) {
  const pkgDir = join(dir, `${name}-${version}`, "package");
  mkdirSync(pkgDir, { recursive: true });
  writeFileSync(join(pkgDir, "package.json"), JSON.stringify({ name, version, dependencies }));
  const file = join(dir, `${name}-${version}.tgz`);
  execFileSync("tar", ["-czf", file, "-C", dirname(pkgDir), "package"]);
  return readFileSync(file);
}

/** `versions`: version -> { daysOld, served, dependencies }; a version not served lists but its tarball 404s. */
function withRegistry(name, versions, run) {
  return withPackages({ [name]: versions }, run);
}

/** `packages`: name -> versions, as `withRegistry` takes them. */
async function withPackages(packages, run) {
  const dir = mkdtempSync(join(tmpdir(), "fake-registry-"));
  const tarballs = {};
  const packuments = {};
  for (const [name, versions] of Object.entries(packages)) {
    const packument = { name, "dist-tags": {}, versions: {}, time: {} };
    for (const [version, { daysOld, served, dependencies = {} }] of Object.entries(versions)) {
      const tgz = packTarball(dir, name, version, dependencies);
      const integrity = `sha512-${createHash("sha512").update(tgz).digest("base64")}`;
      const path = `${name}/-/${name}-${version}.tgz`;
      if (served) tarballs[path] = tgz;
      packument.versions[version] = {
        name,
        version,
        dependencies,
        dist: { tarball: `{{origin}}/${path}`, integrity },
      };
      packument.time[version] = new Date(Date.now() - daysOld * 86_400_000).toISOString();
      packument["dist-tags"].latest = version;
    }
    packuments[name] = JSON.stringify(packument);
  }
  const worker = new Worker(REGISTRY, { eval: true, workerData: { packuments, tarballs } });
  try {
    const port = await new Promise((resolve) => worker.once("message", resolve));
    return await run(`http://127.0.0.1:${port}`, dir);
  } finally {
    await worker.terminate();
    rmSync(dir, { recursive: true, force: true });
  }
}

describe("ageBlockedPackages", () => {
  const blockedBy = (first, second, name, range) =>
    `Resolving dependencies\nerror: No version matching "${first}" found for specifier "${second}" (blocked by minimum-release-age: 86400 seconds)\nerror: ${name}@${range} failed to resolve\n`;

  it("names the package whichever order bun quotes it in", () => {
    assert.deepEqual(ageBlockedPackages(blockedBy("fake-dep", "^1.1.0", "fake-dep", "^1.1.0")), [
      "fake-dep",
    ]);
    assert.deepEqual(ageBlockedPackages(blockedBy("^1.1.0", "fake-dep", "fake-dep", "^1.1.0")), [
      "fake-dep",
    ]);
    assert.deepEqual(
      ageBlockedPackages(blockedBy("^2.0.1", "@scope/pkg", "@scope/pkg", "^2.0.1")),
      ["@scope/pkg"],
    );
  });

  it("names none when bun's output does not say which token is the package", () => {
    const unpaired = `error: No version matching "^1.1.0" found for specifier "fake-dep" (blocked by minimum-release-age: 86400 seconds)\n`;
    assert.equal(ageBlockedPackages(unpaired), null);
    assert.equal(ageBlockedPackages("error: fake-dep@^9.0.0 failed to resolve\n"), null);
  });

  it("adds a package that only the allowed ones pulled in", () => {
    const first =
      blockedBy("^3.1193.0", "@aws-sdk/core", "@aws-sdk/core", "^3.1193.0") +
      blockedBy("^3.1193.0", "@aws-sdk/client-s3", "@aws-sdk/client-s3", "^3.1193.0");
    const allowed = ageBlockedPackages(first);
    assert.deepEqual(allowed, ["@aws-sdk/core", "@aws-sdk/client-s3"]);
    const second = blockedBy(
      "^3.1193.0",
      "@aws-sdk/token-providers",
      "@aws-sdk/token-providers",
      "^3.1193.0",
    );
    assert.deepEqual(ageBlockedPackages(second, allowed), [
      "@aws-sdk/core",
      "@aws-sdk/client-s3",
      "@aws-sdk/token-providers",
    ]);
  });

  it("names none when bun blocks only packages already allowed", () => {
    const again = blockedBy("^3.1193.0", "@aws-sdk/core", "@aws-sdk/core", "^3.1193.0");
    assert.equal(ageBlockedPackages(again, ["@aws-sdk/core"]), null);
  });

  it("lists each package once", () => {
    const stderr =
      blockedBy("^1.1.0", "fake-dep", "fake-dep", "^1.1.0") +
      blockedBy("^1.1.0", "fake-dep", "fake-dep", "^1.1.0") +
      blockedBy("^2.0.1", "@scope/pkg", "@scope/pkg", "^2.0.1");
    assert.deepEqual(ageBlockedPackages(stderr, ["@scope/pkg"]), ["@scope/pkg", "fake-dep"]);
  });
});

describe("packed consumer install", () => {
  /** Installs `deps` into a fresh consumer against the registry; returns the installed fake-dep version. */
  function install(registry, dir, deps) {
    const consumer = join(dir, "consumer");
    mkdirSync(consumer);
    writeFileSync(
      join(consumer, "package.json"),
      JSON.stringify({ name: "c", dependencies: deps }),
    );
    const env = { ...process.env, BUN_INSTALL_CACHE_DIR: join(dir, "cache") };
    installConsumer(consumer, { args: ["--registry", registry], env });
    const installed = join(consumer, "node_modules", "fake-dep", "package.json");
    return JSON.parse(readFileSync(installed, "utf8")).version;
  }

  it("skips a version published minutes ago whose tarball is not served yet", async () => {
    const versions = {
      "1.0.0": { daysOld: 10, served: true },
      "1.1.0": { daysOld: 0, served: false },
    };
    const version = await withRegistry("fake-dep", versions, (registry, dir) =>
      install(registry, dir, { "fake-dep": "^1.0.0" }),
    );
    assert.equal(version, "1.0.0");
  });

  it("installs a same-day dependency bump whose only matching version is an hour old", async () => {
    const fresh = { daysOld: 1 / 24, served: true };
    for (const versions of [
      { "1.1.0": fresh },
      { "1.0.0": { daysOld: 10, served: true }, "1.1.0": fresh },
    ]) {
      const version = await withRegistry("fake-dep", versions, (registry, dir) =>
        install(registry, dir, { "fake-dep": "^1.1.0" }),
      );
      assert.equal(version, "1.1.0");
    }
  });

  it("allows a fresh package that only an allowed fresh package pulls in", async () => {
    const fresh = { daysOld: 1 / 24, served: true };
    const packages = {
      "fake-dep": { "1.1.0": { ...fresh, dependencies: { "fake-inner": "^2.0.0" } } },
      "fake-inner": { "2.0.0": fresh },
    };
    const installed = await withPackages(packages, (registry, dir) => {
      install(registry, dir, { "fake-dep": "^1.1.0" });
      return existsSync(join(dir, "consumer", "node_modules", "fake-inner", "package.json"));
    });
    assert.equal(installed, true);
  });

  it("still fails on a package the registry does not have", async () => {
    const versions = { "1.0.0": { daysOld: 10, served: true } };
    await withRegistry("fake-dep", versions, (registry, dir) =>
      assert.throws(() => install(registry, dir, { "missing-dep": "^1.0.0" }), /missing-dep/),
    );
  });
});

describe("keepPackedTarballs", () => {
  it("retains the workspace license without changing the checked tarballs", (t) => {
    if (process.platform === "win32") return t.skip("POSIX pnpm shim");
    const dir = mkdtempSync(join(tmpdir(), "license-pack-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const to = join(dir, "retained");
    const packed = ["lint", "core"].map((id) => {
      const packedPackage = { name: "@hyperframes/" + id, version: "1.0.0" };
      const filename = join(dir, "hyperframes-" + id + "-1.0.0.tgz");
      mkdirSync(join(dir, id, "package"), { recursive: true });
      writeFileSync(join(dir, id, "package/package.json"), JSON.stringify(packedPackage));
      execFileSync("tar", ["-czf", filename, "package/package.json"], { cwd: join(dir, id) });
      return { filename, packedPackage, packedFiles: new Set(["package.json"]) };
    });
    const before = packed.map(({ filename }) => readFileSync(filename));
    const pnpm = join(dir, "pnpm");
    writeFileSync(
      pnpm,
      `#!/bin/sh
set -eu
test "$1 $2 $3 $4" = "--filter @hyperframes/lint --filter @hyperframes/core"
test "$5 $6" = "pack --pack-destination"
for id in lint core; do
  source="$(dirname "$0")/$id"
  cp LICENSE "$source/package/LICENSE"
  tar -czf "$7/hyperframes-$id-1.0.0.tgz" -C "$source" package
done
`,
      { mode: 0o755 },
    );
    const prevPath = process.env.PATH;
    t.after(() => {
      process.env.PATH = prevPath;
    });
    process.env.PATH = `${dir}${delimiter}${prevPath}`;
    keepPackedTarballs(packed, to);
    const expected = readFileSync(join(import.meta.dirname, "../LICENSE"));
    for (const [i, { filename }] of packed.entries()) {
      const retained = join(to, basename(filename));
      assert.deepEqual(execFileSync("tar", ["-xOf", retained, "package/LICENSE"]), expected);
      assert.deepEqual(readFileSync(filename), before[i]);
    }
    writeFileSync(pnpm, readFileSync(pnpm, "utf8").replace("cp LICENSE", "echo wrong >"));
    assert.throws(
      () => keepPackedTarballs(packed, join(dir, "bad")),
      /different workspace license/,
    );
  });

  it("packs the CLI under its public name without changing the workspace or the verified tarball", (t) => {
    const dir = mkdtempSync(join(tmpdir(), "public-cli-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const workspace = join(dir, "cli");
    const to = join(dir, "retained");
    const filename = join(dir, "hyperframes-cli-1.0.0.tgz");
    const source = {
      name: "@hyperframes/cli",
      version: "1.0.0",
      files: ["dist"],
      devDependencies: { example: "workspace:*" },
    };
    const checked = { ...source, devDependencies: { example: "1.0.0" } };
    for (const [name, manifest, mode] of [
      ["cli", source, 0o755],
      ["package", checked, 0o644],
    ]) {
      mkdirSync(join(dir, name, "dist"), { recursive: true });
      writeFileSync(join(dir, name, "package.json"), JSON.stringify(manifest));
      writeFileSync(join(dir, name, "dist/cli.js"), `#!/usr/bin/env node\n// ${name}\n`, { mode });
    }
    execFileSync("tar", ["-czf", filename, "package/package.json", "package/dist/cli.js"], {
      cwd: dir,
    });
    const before = readFileSync(filename);
    const packed = [
      {
        workspace: relative(join(import.meta.dirname, ".."), workspace),
        filename,
        packedPackage: checked,
        packedFiles: new Set(["package.json", "dist/cli.js"]),
      },
    ];
    const cwd = process.cwd();
    try {
      process.chdir(dir);
      keepPackedTarballs(packed, "retained");
    } finally {
      process.chdir(cwd);
    }
    assert.deepEqual(readdirSync(to), ["hyperframes-1.0.0.tgz"]);
    const archive = join(to, "hyperframes-1.0.0.tgz");
    const manifest = JSON.parse(execFileSync("tar", ["-xOf", archive, "package/package.json"]));
    const script = execFileSync("tar", ["-xOf", archive, "package/dist/cli.js"], {
      encoding: "utf8",
    });
    assert.equal(script, "#!/usr/bin/env node\n// package\n");
    assert.deepEqual(manifest, { ...source, name: "hyperframes" });
    if (process.platform !== "win32")
      assert.match(
        execFileSync("tar", ["-tvf", archive, "package/dist/cli.js"], { encoding: "utf8" }),
        /^-rwx/,
      );
    assert.equal(readFileSync(join(workspace, "package.json"), "utf8"), JSON.stringify(source));
    assert.deepEqual(readFileSync(filename), before);
    writeFileSync(join(workspace, "package.json"), JSON.stringify({ ...source, files: ["bin"] }));
    assert.throws(() => keepPackedTarballs(packed, join(dir, "incomplete")), /different files/);
  });

  it("keeps already licensed archives without repacking them", (t) => {
    const from = mkdtempSync(join(tmpdir(), "keep-from-"));
    t.after(() => rmSync(from, { recursive: true, force: true }));
    const to = join(from, "out");
    const share = join(from, "hyperframes-share-1.0.0.tgz");
    writeFileSync(share, "share");
    writeFileSync(join(from, "notes.txt"), "x");
    keepPackedTarballs(
      [
        {
          filename: share,
          packedFiles: new Set(["src/LICENSE-Unicode.txt"]),
          packedPackage: { name: "@hyperframes/share" },
        },
      ],
      to,
    );
    assert.deepEqual(readdirSync(to).sort(), ["hyperframes-share-1.0.0.tgz"]);
    assert.equal(readFileSync(join(to, "hyperframes-share-1.0.0.tgz"), "utf8"), "share");
  });
});

describe("verifyPackedWorkspace extract-once path", () => {
  function packFixture(files) {
    const dir = mkdtempSync(join(tmpdir(), "hyperframes-verify-ws-"));
    const packageDir = join(dir, "package");
    mkdirSync(packageDir, { recursive: true });
    for (const [file, source] of Object.entries(files)) {
      mkdirSync(dirname(join(packageDir, file)), { recursive: true });
      writeFileSync(join(packageDir, file), source, "utf8");
    }
    const tarball = join(dir, "pkg.tgz");
    execFileSync("tar", ["-czf", tarball, "-C", dir, "package"]);
    return { dir, tarball };
  }

  // fails without the fix: verifyPackedWorkspace ran `tar -xOf` twice per JS file plus once per CSS file.
  it("extracts a tarball once instead of spawning tar per JS and CSS file, while preserving all checks", () => {
    const manifest = {
      name: "@hyperframes/example",
      version: "1.0.0",
      main: "./dist/index.js",
      exports: { ".": { import: "./dist/index.js" } },
      dependencies: { dep: "^1.0.0" },
    };
    const { dir, tarball } = packFixture({
      "package.json": JSON.stringify(manifest),
      "dist/index.js": 'import "./a.js";\nimport "dep";\nexport const ok = 1;\n',
      "dist/a.js": 'import "./b.js";\nexport const a = 1;\n',
      "dist/b.js": 'import "./c.js";\nexport const b = 2;\n',
      "dist/c.js": 'import "./d.js";\nexport const c = 3;\n',
      "dist/d.js": "export const d = 4;\n",
      "dist/x.css": '.x { background: url("./local.png"); }\n',
      "dist/y.css": ".y { color: red; }\n",
    });
    const shimDir = mkdtempSync(join(tmpdir(), "hyperframes-tar-count-"));
    const prevPath = process.env.PATH ?? "";
    try {
      let calls = [];
      if (process.platform !== "win32") {
        const realTar = execFileSync("which", ["tar"], { encoding: "utf8" }).trim();
        const log = join(shimDir, "tar.log");
        const shim = join(shimDir, "tar");
        const q = (s) => `'${s.replaceAll("'", "'\\''")}'`;
        writeFileSync(shim, `#!/bin/sh\necho "$1" >> ${q(log)}\nexec ${q(realTar)} "$@"\n`);
        chmodSync(shim, 0o755);
        process.env.PATH = `${shimDir}${delimiter}${prevPath}`;
        const parsed = verifyPackedWorkspace("packages/example", manifest, tarball);
        assert.equal(parsed.name, "@hyperframes/example");
        calls = readFileSync(log, "utf8").split(/\r?\n/).filter(Boolean);
        assert.deepEqual(calls, ["-tf", "-xzf"]);
      } else {
        const parsed = verifyPackedWorkspace("packages/example", manifest, tarball);
        assert.equal(parsed.name, "@hyperframes/example");
      }
    } finally {
      process.env.PATH = prevPath;
      rmSync(shimDir, { recursive: true, force: true });
      rmSync(dir, { recursive: true, force: true });
    }

    const badRelative = packFixture({
      "package.json": JSON.stringify(manifest),
      "dist/index.js": 'import "./missing.js";\n',
    });
    const badPkg = packFixture({
      "package.json": JSON.stringify(manifest),
      "dist/index.js": 'import "undeclared-pkg";\n',
    });
    const badCss = packFixture({
      "package.json": JSON.stringify(manifest),
      "dist/index.js": "export const ok = 1;\n",
      "dist/style.css": 'body { background: url("https://cdn.example/bg.png"); }\n',
    });
    try {
      assert.throws(
        () => verifyPackedWorkspace("packages/example", manifest, badRelative.tarball),
        /imports missing \.\/missing\.js/,
      );
      assert.throws(
        () => verifyPackedWorkspace("packages/example", manifest, badPkg.tarball),
        /imports undeclared-pkg/,
      );
      assert.throws(
        () => verifyPackedWorkspace("packages/example", manifest, badCss.tarball),
        /loads https:\/\/cdn\.example\/bg\.png/,
      );
    } finally {
      rmSync(badRelative.dir, { recursive: true, force: true });
      rmSync(badPkg.dir, { recursive: true, force: true });
      rmSync(badCss.dir, { recursive: true, force: true });
    }
  });

  // fails without the fix: verify-packed-manifests packed 15 packages and ran 5 consumer checks serially.
  it("runs bounded parallel workers in input order and settles in-flight work on failure", async () => {
    let active = 0;
    let peak = 0;
    const output = await mapWithConcurrency([1, 2, 3, 4, 5, 6], 3, async (item) => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 10 + (6 - item) * 2));
      active -= 1;
      return item * 10;
    });
    assert.deepEqual(output, [10, 20, 30, 40, 50, 60]);
    assert.equal(peak, 3);

    let siblingFinished = false;
    await assert.rejects(
      mapWithConcurrency([1, 2, 3], 2, async (item) => {
        if (item === 1) throw new Error("pack failed");
        await new Promise((resolve) => setTimeout(resolve, 15));
        siblingFinished = true;
        return item;
      }),
      /pack failed/,
    );
    assert.equal(siblingFinished, true, "in-flight workers must settle before rejecting");
  });

  it("measures extracted directory byte totals matching tar -xOf", () => {
    const { dir, tarball } = packFixture({
      "package.json": JSON.stringify({ name: "@hyperframes/size-check", version: "1.0.0" }),
      "dist/index.js": "export const hello = 'world';\n",
      "dist/nested/data.txt": "0123456789abcdef",
    });
    const extracted = mkdtempSync(join(tmpdir(), "hyperframes-size-extract-"));
    try {
      execFileSync("tar", ["-xzf", tarball, "-C", extracted]);
      const expected = execFileSync("tar", ["-xOf", tarball]).length;
      assert.equal(measureDirectoryBytes(join(extracted, "package")), expected);
    } finally {
      rmSync(extracted, { recursive: true, force: true });
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("runs independent consumer checks concurrently and waits for all to settle on error", async () => {
    let active = 0;
    let peak = 0;
    const results = await runConsumerChecks([
      async () => {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise((resolve) => setTimeout(resolve, 15));
        active -= 1;
        return "a";
      },
      async () => {
        active += 1;
        peak = Math.max(peak, active);
        await new Promise((resolve) => setTimeout(resolve, 15));
        active -= 1;
        return "b";
      },
    ]);
    assert.deepEqual(results, ["a", "b"]);
    assert.equal(peak, 2);

    let siblingSettled = false;
    await assert.rejects(
      runConsumerChecks([
        async () => {
          throw new Error("tsc failed");
        },
        async () => {
          await new Promise((resolve) => setTimeout(resolve, 15));
          siblingSettled = true;
          return "ok";
        },
      ]),
      /tsc failed/,
    );
    assert.equal(siblingSettled, true);
  });
});
