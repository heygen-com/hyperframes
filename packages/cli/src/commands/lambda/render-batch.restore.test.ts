import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { consumeCommandResult } from "../../utils/commandResult.js";
import { writeStackOutputs } from "./state.js";

const sdk = vi.hoisted(() => ({
  renderToLambda: vi.fn(async () => ({
    renderId: "id",
    executionArn: "arn",
    outputS3Uri: "s3://out/a.mp4",
    projectS3Uri: "s3://site/files.json",
  })),
  deploySite: vi.fn(),
  assertStackReadsSites: vi.fn(async () => {}),
  parseStateMachineArn: () => ({ account: "123456789012" }),
  siteHandleFromId: (bucketName: string, siteId: string) => ({
    siteId,
    bucketName,
    projectS3Uri: `s3://${bucketName}/sites/${siteId}/files.json`,
    bytes: 0,
    uploaded: false,
    uploadedAt: "",
  }),
}));
vi.mock("@hyperframes/aws-lambda/sdk", () => sdk);

const { runRenderBatch } = await import("./render-batch.js");

let cwd: string;
let previousCwd: string;

beforeEach(() => {
  cwd = mkdtempSync(join(tmpdir(), "hf-render-batch-restore-"));
  previousCwd = process.cwd();
  process.chdir(cwd);
  writeStackOutputs({
    stackName: "demo",
    region: "us-east-1",
    bucketName: "demo-bucket",
    stateMachineArn: "arn:aws:states:us-east-1:123456789012:stateMachine:hf",
    functionName: "hf-render",
    lambdaMemoryMb: 10240,
    deployedAt: "2026-01-01T00:00:00Z",
  });
  writeFileSync(
    join(cwd, "index.html"),
    "<!doctype html><html><body>" +
      '<div data-composition-id="main" data-width="1920" data-height="1080"></div></body></html>',
  );
  writeFileSync(join(cwd, "batch.jsonl"), '{"outputKey":"a.mp4"}\n{"outputKey":"b.mp4"}\n');
  vi.spyOn(console, "log").mockImplementation(() => {});
  sdk.renderToLambda.mockClear();
});

afterEach(() => {
  consumeCommandResult();
  vi.restoreAllMocks();
  process.chdir(previousCwd);
  rmSync(cwd, { recursive: true, force: true });
});

const renderExistingSite = (includeOutsideFiles?: boolean) =>
  runRenderBatch({
    projectDir: cwd,
    stackName: "demo",
    batch: join(cwd, "batch.jsonl"),
    siteId: "existing",
    includeOutsideFiles,
    fps: 30,
    width: 1920,
    height: 1080,
    format: "mp4",
    json: true,
  });

describe("render-batch on an existing site", () => {
  // fails without the fix: the batch took the outside-file approval for a fresh deploy only, so restoring an existing
  // site's expired outside file reported it missing.
  it("hands each render the outside-file approval, so restoring an expired outside file may read it", async () => {
    await renderExistingSite(true);
    expect(sdk.renderToLambda).toHaveBeenCalledTimes(2);
    for (const [options] of sdk.renderToLambda.mock.calls as unknown as [
      Record<string, unknown>,
    ][]) {
      expect(options).toMatchObject({
        siteHandle: { siteId: "existing" },
        includeOutsideFiles: true,
      });
    }
  });

  it("leaves outside files out of a restore when the approval is not given", async () => {
    await renderExistingSite();
    for (const [options] of sdk.renderToLambda.mock.calls as unknown as [
      Record<string, unknown>,
    ][]) {
      expect(options.includeOutsideFiles).toBeFalsy();
    }
  });
});
