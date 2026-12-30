import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { sdkBuildOptions } from "../../scripts/workspaceBundle.mjs";

let root: string;
let projectDir: string;
let bundleSource: string;
let buildResult: Awaited<ReturnType<typeof build>>;

beforeAll(async () => {
  root = mkdtempSync(join(tmpdir(), "hf-sdk-entry-"));
  projectDir = join(root, "project");
  mkdirSync(projectDir);
  writeFileSync(join(projectDir, "index.html"), "<html><body>sdk</body></html>");
  symlinkSync(
    join(import.meta.dirname, "../../node_modules"),
    join(root, "node_modules"),
    process.platform === "win32" ? "junction" : "dir",
  );
  const outfile = join(root, "index.mjs");
  buildResult = await build(sdkBuildOptions({ outfile, metafile: true }));
  bundleSource = readFileSync(outfile, "utf8");
}, 60_000);

afterAll(() => {
  if (root) rmSync(root, { recursive: true, force: true });
});

function externalImports(): string[] {
  const metafile = buildResult.metafile;
  if (!metafile) throw new Error("expected esbuild metafile");
  return [
    ...new Set(
      Object.values(metafile.outputs).flatMap((output) =>
        output.imports.filter((entry) => entry.external).map((entry) => entry.path),
      ),
    ),
  ];
}

describe("the built SDK entry", () => {
  it("keeps the producer renderer and workspace runtime packages out of its module graph", () => {
    const forbidden = externalImports().filter(
      (specifier) =>
        specifier.startsWith("@hyperframes/") ||
        /^(?:puppeteer|puppeteer-core|@sparticuz\/chromium|ffmpeg-static|ffprobe-static)(?:\/|$)/.test(
          specifier,
        ),
    );
    expect(forbidden).toEqual([]);
    expect(bundleSource).not.toMatch(/puppeteer|@sparticuz\/chromium|browserManager|frameCapture/i);
  });

  it("imports, starts a siteHandle render, and deploys a site with renderer modules blocked", () => {
    const fakeS3 = pathToFileURL(join(import.meta.dirname, "__fixtures__/fakeS3.ts")).href;
    const script = `
      import assert from "node:assert/strict";
      import { registerHooks } from "node:module";
      import { FakeS3 } from ${JSON.stringify(fakeS3)};

      registerHooks({
        resolve(specifier, context, next) {
          if (specifier.startsWith("@hyperframes/") ||
              /^(puppeteer|puppeteer-core|@sparticuz\\/chromium|ffmpeg-static|ffprobe-static)(\\/|$)/.test(specifier)) {
            throw new Error("renderer module loaded: " + specifier);
          }
          return next(specifier, context);
        },
      });
      const sdk = await import("./index.mjs");
      const bucketName = "test-bucket";
      const config = { fps: 30, width: 1280, height: 720, format: "mp4" };
      const s3 = new FakeS3();
      const siteHandle = await sdk.deploySite({ projectDir: process.env.HF_TEST_PROJECT, bucketName, s3 });
      assert.ok(siteHandle.projectS3Uri.endsWith("/files.json"));
      const handle = await sdk.renderToLambda({
        siteHandle, bucketName, config, s3,
        stateMachineArn: "arn:aws:states:us-east-1:123456789012:stateMachine:hf",
        sfn: {
          async send(command) {
            if (command.constructor.name === "DescribeStateMachineCommand") {
              return { definition: '["SITE_MANIFEST_INVALID"]' };
            }
            assert.equal(command.constructor.name, "StartExecutionCommand");
            assert.equal(JSON.parse(command.input.input).ProjectS3Uri, siteHandle.projectS3Uri);
            return { executionArn: "started" };
          },
        },
      });
      assert.equal(handle.executionArn, "started");
      assert.throws(() => sdk.validateDistributedRenderConfig({ ...config, width: 1281 }), sdk.InvalidConfigError);
    `;
    const result = spawnSync("node", ["--input-type=module", "-e", script], {
      cwd: root,
      env: { ...process.env, HF_TEST_PROJECT: projectDir },
      encoding: "utf8",
    });
    expect(result.error).toBeUndefined();
    expect(result.status, result.stderr).toBe(0);
  });
});
