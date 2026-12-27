import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { S3Client } from "@aws-sdk/client-s3";
import type { SFNClient } from "@aws-sdk/client-sfn";
import { asS3Client, FakeS3 } from "../../aws-lambda/src/sdk/__fixtures__/fakeS3.js";
import { bundleClient } from "../bundle.mjs";

const packageFile = (path: string) => fileURLToPath(new URL(`../${path}`, import.meta.url));

// Inside the package, so the bundle resolves the AWS clients the package itself installs.
const bundleDir = packageFile("node_modules/.cache/bundle-test");
const projectDir = join(tmpdir(), "project");
const bucketName = "render-bucket";
const stateMachineArn = "arn:aws:states:us-east-1:123456789012:stateMachine:hyperframes";
const config = { fps: 30, width: 1280, height: 720, format: "mp4" } as const;

let packages: string[];
let client: typeof import("./index.js");

/** A state machine whose definition reads site manifests, recording each execution it is asked to start. */
function fakeStateMachine() {
  const starts: { name: string; input: string }[] = [];
  const send = async (command: { constructor: { name: string }; input: (typeof starts)[0] }) => {
    if (command.constructor.name === "DescribeStateMachineCommand") {
      return { definition: '["SITE_MANIFEST_INVALID"]' };
    }
    starts.push(command.input);
    return { executionArn: `${stateMachineArn}:${command.input.name}` };
  };
  // The SDK calls nothing on the client but `send`.
  return { starts, sfn: { send } as unknown as SFNClient };
}

beforeAll(async () => {
  mkdirSync(projectDir, { recursive: true });
  writeFileSync(join(projectDir, "index.html"), "<html></html>");
  const outfile = join(bundleDir, "index.js");
  packages = await bundleClient({ outfile });
  client = await import(pathToFileURL(outfile).href);
}, 60_000);

afterAll(() => rmSync(bundleDir, { recursive: true, force: true }));

describe("the published bundle", () => {
  it("imports only the S3 and Step Functions clients", () => {
    expect(packages).toEqual(["@aws-sdk/client-s3", "@aws-sdk/client-sfn"]);
  });

  it("refuses to build when it would import the renderer", async () => {
    await expect(
      bundleClient({
        entry: packageFile("../aws-lambda/src/handler.ts"),
        outfile: join(bundleDir, "handler.js"),
      }),
    ).rejects.toThrow(/does not declare: .*puppeteer-core/);
  }, 60_000);

  it("deploys a project and starts a render of it", async () => {
    const fake = new FakeS3();
    const s3: S3Client = asS3Client(fake);
    const { sfn, starts } = fakeStateMachine();

    const site = await client.deploySite({ projectDir, bucketName, s3 });
    const render = await client.renderToLambda({
      siteHandle: client.siteHandleFromId(bucketName, site.siteId),
      bucketName,
      stateMachineArn,
      config,
      executionName: "render-1",
      s3,
      sfn,
    });

    expect(fake.existing).toContain(`${bucketName}/sites/${site.siteId}/files.json`);
    expect(render.outputS3Uri).toBe(`s3://${bucketName}/renders/render-1/output.mp4`);
    expect(starts.map(({ input }) => JSON.parse(input))).toEqual([
      {
        ProjectS3Uri: site.projectS3Uri,
        PlanOutputS3Prefix: `s3://${bucketName}/renders/render-1/`,
        OutputS3Uri: render.outputS3Uri,
        Config: config,
        PlanProtocol: "v2",
      },
    ]);
  });

  it("rejects an invalid config with its exported error class before any AWS call", async () => {
    const { sfn, starts } = fakeStateMachine();
    const render = client.renderToLambda({
      projectDir,
      bucketName,
      stateMachineArn,
      config: { ...config, width: 1281 },
      sfn,
    });
    await expect(render).rejects.toBeInstanceOf(client.InvalidConfigError);
    expect(starts).toEqual([]);
  });

  it("reads a render's progress", async () => {
    const replies: Record<string, unknown> = {
      DescribeExecutionCommand: { status: "RUNNING", startDate: new Date(0) },
      GetExecutionHistoryCommand: { events: [] },
    };
    const send = async (command: object) => replies[command.constructor.name];
    const progress = await client.getRenderProgress({
      executionArn: "arn:aws:states:us-east-1:123456789012:execution:hyperframes:render-1",
      sfn: { send } as unknown as SFNClient,
    });
    expect(progress).toMatchObject({ status: "RUNNING", overallProgress: 0, errors: [] });
  });
});
