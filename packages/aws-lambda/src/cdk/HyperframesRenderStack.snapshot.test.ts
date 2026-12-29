/**
 * Structural snapshot of {@link HyperframesRenderStack}.
 *
 * `toMatchSnapshot` is intentionally avoided here: bun's snapshot format
 * is brittle against the CloudFormation tokens CDK emits (random suffixes
 * on log group + role logical ids, asset hashes that change with the
 * handler ZIP). Instead we freeze:
 *
 *   - The count of each AWS::* resource type the synthed stack contains
 *     (catches accidental new resources, deletions, type swaps).
 *   - A frozen list of Step Functions state names in the parsed
 *     `DefinitionString`, in declaration order (catches state-machine
 *     topology drift).
 *   - The full set of state-machine retry/catch error names (catches
 *     accidental loss of typed non-retryable failure handling).
 *
 * Any intentional change to those properties should update this file in
 * the same commit — a reviewer reading the diff knows exactly what shifted
 * in the topology.
 */

import { beforeAll, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HistoryEvent, SFNClient } from "@aws-sdk/client-sfn";
import { App, Stack } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { parse as parseYaml } from "yaml";
import {
  CONTENT_STORE_PREFIX,
  CONTENT_STORE_REFRESH_AFTER_DAYS,
  CONTENT_STORE_RETENTION_DAYS,
} from "../contentStore.js";
import { CHUNK_RECORD_VERSION } from "@hyperframes/producer/distributed";
import { SITE_MANIFEST_INVALID } from "../siteManifest.js";
import { getRenderProgress } from "../sdk/getRenderProgress.js";
import {
  HyperframesRenderStack,
  type HyperframesRenderStackProps,
} from "./HyperframesRenderStack.js";

// CDK synth + Template.fromStack is slow on cold start in CI (~5-8s on
// the first call). The default bun:test 5s timeout trips it on the
// first `it()` that calls `synth()`. Run synth once in `beforeAll`
// and reuse the result — each test is a few µs of pure assertions
// against the already-synthed template.
let SYNTHED: ReturnType<typeof doSynth>;

const EXPECTED_RESOURCE_COUNTS: Record<string, number> = {
  "AWS::Lambda::Function": 1,
  "AWS::Lambda::Version": 1,
  "AWS::S3::Bucket": 1,
  "AWS::StepFunctions::StateMachine": 1,
  "AWS::CloudWatch::Alarm": 3,
  "AWS::Logs::LogGroup": 1,
  // CDK emits IAM roles for both the function and the state machine, plus
  // a managed policy for the bucket grant and one for the Distributed Map children.
  "AWS::IAM::Role": 2,
  "AWS::IAM::Policy": 3,
};

// Top-level state names emitted by ASL. The chunk task lives inside the
// Plan v2 parallel branch, so it is covered separately below.
const EXPECTED_STATE_NAMES = [
  "SelectPlanProtocol",
  "CheckVideoWorker",
  "VideoWorkerCurrent",
  "VideoWorkerOutdated",
  "PlanV2",
  "BuildChunkList",
  "AssertChunkCount",
  "RenderV2",
  "AssembleV2",
  "PlanProducedZeroChunks",
  "UnsupportedPlanProtocol",
];

const EXPECTED_NON_RETRYABLE_ERRORS = new Set([
  "FFMPEG_VERSION_MISMATCH",
  "PLAN_HASH_MISMATCH",
  "S3_URI_NOT_ALLOWED",
  "BROWSER_GPU_NOT_SOFTWARE",
  "FONT_FETCH_FAILED",
  "PLAN_PROTOCOL_UNSUPPORTED",
  "PlanProtocolUnsupportedError",
  "PLAN_V2_INTEGRITY_UNRECOVERABLE",
  "VIDEO_SOURCE_UNRENDERABLE",
  "INVALID_VIDEO_METADATA",
  "NOT_MEDIA_PAYLOAD",
  "NotMediaPayloadError",
  "PlanV2IntegrityError",
  "PLAN_ARTIFACT_DIGEST_MISMATCH",
  "FORMAT_NOT_SUPPORTED_IN_DISTRIBUTED",
  "ChromeBinaryUnavailableError",
  "SITE_MANIFEST_INVALID",
]);

function doSynth(
  reservedConcurrency?: number,
  chromeSource?: HyperframesRenderStackProps["chromeSource"],
): {
  template: Template;
  definition: { States: Record<string, unknown>; StartAt: string };
} {
  const zipDir = mkdtempSync(join(tmpdir(), "hf-cdk-snap-"));
  writeFileSync(join(zipDir, "handler.zip"), "fake zip bytes");
  const app = new App();
  const stack = new Stack(app, "TestStack");
  new HyperframesRenderStack(stack, "Render", {
    handlerZipPath: join(zipDir, "handler.zip"),
    reservedConcurrency,
    chromeSource,
  });
  const template = Template.fromStack(stack);
  const stateMachine = Object.values(
    template.findResources("AWS::StepFunctions::StateMachine"),
  )[0] as {
    Properties: { DefinitionString: unknown };
  };
  const def = stateMachine.Properties.DefinitionString;
  // CDK emits a `Fn::Join` over interpolated ARN tokens; reduce it to
  // a definition string we can JSON.parse for inspection.
  let parsed: { States: Record<string, unknown>; StartAt: string };
  if (typeof def === "string") {
    parsed = JSON.parse(def);
  } else if (def && typeof def === "object" && "Fn::Join" in def) {
    const join = (def as { "Fn::Join": [string, unknown[]] })["Fn::Join"];
    const concatenated = join[1]
      .map((seg) => (typeof seg === "string" ? seg : "<<TOKEN>>"))
      .join("");
    parsed = JSON.parse(concatenated);
  } else {
    throw new Error(`Unexpected DefinitionString shape: ${JSON.stringify(def).slice(0, 200)}`);
  }
  return { template, definition: parsed };
}

describe("HyperframesRenderStack — snapshot", () => {
  // 30s is plenty: cold synth on the slowest CI runner has measured ~8s.
  beforeAll(() => {
    SYNTHED = doSynth();
  }, 30000);

  it("emits the expected set of AWS resource types in the expected counts", () => {
    const { template } = SYNTHED;
    const actual: Record<string, number> = {};
    const allResources = template.toJSON().Resources as Record<string, { Type: string }>;
    for (const res of Object.values(allResources)) {
      actual[res.Type] = (actual[res.Type] ?? 0) + 1;
    }
    // Only assert on the types we explicitly track so the assertion
    // failure highlights the drift, not the surrounding noise.
    for (const [type, expected] of Object.entries(EXPECTED_RESOURCE_COUNTS)) {
      expect({ type, count: actual[type] ?? 0 }).toEqual({ type, count: expected });
    }
    // And catch unexpected new resource types up front.
    const unexpected = Object.keys(actual).filter(
      (type) => EXPECTED_RESOURCE_COUNTS[type] === undefined,
    );
    expect(unexpected).toEqual([]);
  });

  it("declares the state machine with the expected state names", () => {
    const { definition } = SYNTHED;
    expect(definition.StartAt).toBe("SelectPlanProtocol");
    const actualStates = Object.keys(definition.States);
    expect(actualStates.sort()).toEqual([...EXPECTED_STATE_NAMES].sort());
  });

  it("checks the render function that assembles apart from the video function before a v2 plan, only on a stack with one", () => {
    const states = readSamDefinition().States;
    const warm = requireRecord(states.WarmRender, "WarmRender state");
    expect(sentPayload(warm)).toEqual({ Action: "warm" });
    expect(requireRecordProperty(warm, "Parameters", "parameters")).not.toHaveProperty(
      "InvocationType",
    );
    expect([warm.ResultSelector, warm.ResultPath, warm.Next, warm.Catch]).toEqual([
      { "Payload.$": "$.Payload" },
      "$.RenderFunction",
      "RenderFunctionCurrent",
      undefined,
    ]);
    const next = (reply: unknown) =>
      choiceNext(states.RenderFunctionCurrent, { RenderFunction: { Payload: reply } });
    expect([
      next({ Action: "warm" }),
      next({ Action: "warm", ChunkRecordVersion: CHUNK_RECORD_VERSION }),
      next({ Action: "warm", ChunkRecordVersion: CHUNK_RECORD_VERSION + 1 }),
    ]).toEqual(["VideoWorkerOutdated", "CheckVideoWorker", "VideoWorkerOutdated"]);
    const choices = requireRecord(states.SelectPlanProtocol, "SelectPlanProtocol")
      .Choices as Record<string, unknown>[];
    const toWarm = choices.filter((choice) => choice.Next === "WarmRender");
    expect(toWarm).toHaveLength(1);
    expect(toWarm[0]).toEqual({
      Variable: "$.PlanProtocol",
      StringEquals: ["HasVideoFunction", "v2", "v2-without-video-function"],
      Next: "WarmRender",
    });
  });

  it("defaults omitted plan protocol to v2 and rejects every other explicit protocol", () => {
    for (const definition of [SYNTHED.definition, readSamDefinition()]) {
      const selection = requireRecord(
        definition.States.SelectPlanProtocol,
        "SelectPlanProtocol state",
      );
      expect(selection.Default).toBe("CheckVideoWorker");
      expect(JSON.stringify(selection)).not.toContain('"StringEquals":"v1"');
      expect(JSON.stringify(selection)).toContain('"Next":"UnsupportedPlanProtocol"');
      expect(JSON.stringify(definition.States)).not.toContain('"PlanProtocol":"v1"');
    }
  });

  // Step Functions raises States.Runtime for a comparison on a missing path instead of moving on,
  // so the Default branch is unreachable unless presence is checked before any comparison.
  it("routes an omitted plan protocol before any rule compares it", () => {
    for (const [name, definition] of [
      ["CDK", SYNTHED.definition],
      ["SAM", readSamDefinition()],
    ] as const) {
      const choices = requireRecord(definition.States.SelectPlanProtocol, "SelectPlanProtocol")
        .Choices as Record<string, unknown>[];
      expect({ name, first: { ...choices[0], Next: undefined } }).toEqual({
        name,
        first: { Variable: "$.PlanProtocol", IsPresent: false, Next: undefined },
      });
    }
    expect(SYNTHED.definition.States.SelectPlanProtocol.Choices[0].Next).toBe("CheckVideoWorker");
    const samFirst = (readSamDefinition().States.SelectPlanProtocol as Record<string, unknown>)
      .Choices as Record<string, unknown>[];
    expect(samFirst[0].Next).toEqual(["HasVideoFunction", "WarmRender", "CheckVideoWorker"]);
  });

  it("preserves every typed non-retryable error name across the three Lambda tasks", () => {
    const { definition } = SYNTHED;
    const collected = new Set<string>();
    const topLevelStates = ["PlanV2", "AssembleV2"] as const;
    for (const stateName of topLevelStates) {
      collectNonRetryableErrors(definition.States[stateName], collected);
    }
    collectNonRetryableErrors(getV2TaskStates(definition).RenderChunkV2, collected);

    for (const expected of EXPECTED_NON_RETRYABLE_ERRORS) {
      expect({ error: expected, present: collected.has(expected) }).toEqual({
        error: expected,
        present: true,
      });
    }
    expect(collected.has("FONT_FETCH_UNAVAILABLE")).toBe(false);
  });

  it("classifies plan v2 integrity failures as terminal in every v2 Lambda task", () => {
    const v2TaskStates = Object.values(getV2TaskStates(SYNTHED.definition));

    for (const state of v2TaskStates) {
      const errors = new Set<string>();
      collectNonRetryableErrors(state, errors);
      expect(errors.has("PLAN_V2_INTEGRITY_UNRECOVERABLE")).toBe(true);
      expect(errors.has("PlanV2IntegrityError")).toBe(true);
    }
  });

  it("stops a chunk's retries for an image a frame shows but never got, in SAM and CDK", () => {
    for (const definition of [SYNTHED.definition, readSamDefinition()]) {
      const errors = new Set<string>();
      collectNonRetryableErrors(getV2TaskStates(definition).RenderChunkV2, errors);
      expect(errors.has("ImageMissingFromFrameError")).toBe(true);
    }
  });

  it("lists the error the SDK checks for before rendering in every SAM and CDK plan task", () => {
    for (const definition of [SYNTHED.definition, readSamDefinition()]) {
      const errors = new Set<string>();
      collectNonRetryableErrors(getV2TaskStates(definition).PlanV2, errors);
      expect(errors.has(SITE_MANIFEST_INVALID)).toBe(true);
    }
  });

  it("keeps SAM and CDK terminal classifiers identical for every v2 Lambda task", () => {
    const cdkTasks = getV2TaskStates(SYNTHED.definition);
    const samTasks = getV2TaskStates(readSamDefinition());

    for (const taskName of ["PlanV2", "Audio", "RenderChunkV2", "AssembleV2"] as const) {
      const cdkErrors = new Set<string>();
      const samErrors = new Set<string>();
      collectNonRetryableErrors(cdkTasks[taskName], cdkErrors);
      collectNonRetryableErrors(samTasks[taskName], samErrors);
      expect({ taskName, errors: [...samErrors].sort() }).toEqual({
        taskName,
        errors: [...cdkErrors].sort(),
      });
    }
  });

  it("routes video failures consistently across SAM and CDK", () => {
    for (const definition of [SYNTHED.definition, readSamDefinition()]) {
      const v2 = getV2TaskStates(definition);
      const planErrors = new Set<string>();
      collectNonRetryableErrors(v2.PlanV2, planErrors);
      expect(planErrors.has("VIDEO_SOURCE_UNRENDERABLE")).toBe(true);
      expect(planErrors.has("INVALID_VIDEO_METADATA")).toBe(true);
      expect(planErrors.has("VIDEO_EXTRACTION_FAILED")).toBe(false);
      const chunkErrors = new Set<string>();
      collectNonRetryableErrors(v2.RenderChunkV2, chunkErrors);
      expect(chunkErrors.has("INVALID_VIDEO_METADATA")).toBe(true);
    }
  });

  it("renders v2 chunks beside the audio task and stitches both into AssembleV2, in CDK and SAM", () => {
    for (const definition of [SYNTHED.definition, readSamDefinition()]) {
      const renderV2 = requireRecord(definition.States.RenderV2, "RenderV2 state");
      expect([renderV2.Type, renderV2.Next, renderV2.ResultPath]).toEqual([
        "Parallel",
        "AssembleV2",
        "$.Render",
      ]);
      expect(renderV2.ResultSelector).toEqual({
        "Chunks.$": "$[0].Chunks",
        "Audio.$": "$[1].Audio",
      });
      expect(sentPayload(renderV2Branch(definition, "Audio"))).toMatchObject({ Action: "audio" });
      // Only a plan that left its audio out runs the task; any other skips its Lambda.
      expect(renderV2Branch(definition, "AudioNeeded")).toMatchObject({
        Type: "Choice",
        Choices: [{ Variable: "$.Plan.SeparateAudio", BooleanEquals: true, Next: "Audio" }],
        Default: "NoAudio",
      });
      expect(renderV2Branch(definition, "NoAudio")).toMatchObject({
        Type: "Pass",
        Result: { HasAudio: false, AudioS3Uri: null },
        ResultPath: "$.Audio",
        End: true,
      });
      expect(requireRecord(definition.States.PlanV2, "PlanV2").ResultSelector).toMatchObject({
        "SeparateAudio.$": "$.Payload.SeparateAudio",
      });
      expect(sentPayload(definition.States.AssembleV2)).toMatchObject({
        "ChunkResults.$": "$.Render.Chunks",
      });
    }
  });

  it("uses only Plan v2 locators across orchestration", () => {
    const { definition } = SYNTHED;
    const v2 = JSON.stringify({
      plan: definition.States.PlanV2,
      chunks: renderV2Branch(definition, "RenderChunksV2"),
      assemble: definition.States.AssembleV2,
    });
    expect(v2).toContain("PlanV2ManifestS3Uri");
    expect(v2).toContain("PlanV2ArtifactS3Prefix");
    expect(v2).not.toContain("PlanS3Uri");
  });

  it("keeps the SAM bucket lifecycle identical to CDK's, shared content on the transport's terms", () => {
    const cdkBucket = Object.values(SYNTHED.template.findResources("AWS::S3::Bucket"))[0] as {
      Properties: { LifecycleConfiguration: unknown };
    };
    const samBucket = requireRecordProperty(readSamResources(), "RenderBucket", "SAM RenderBucket");
    const samProperties = requireRecordProperty(samBucket, "Properties", "SAM bucket properties");
    expect(samProperties.LifecycleConfiguration).toEqual(
      cdkBucket.Properties.LifecycleConfiguration,
    );
    expect(CONTENT_STORE_REFRESH_AFTER_DAYS * 2).toBeLessThan(CONTENT_STORE_RETENTION_DAYS);
    expect(cdkBucket.Properties.LifecycleConfiguration).toMatchObject({
      Rules: expect.arrayContaining([
        expect.objectContaining({
          Prefix: `${CONTENT_STORE_PREFIX}/`,
          ExpirationInDays: CONTENT_STORE_RETENTION_DAYS,
        }),
      ]),
    });
  });

  it("sends the same payload from every Lambda task as the SAM template", () => {
    // CDK drops null-valued payload fields when it renders the definition (#5259), so compare
    // what each deployed task sends rather than the construct source.
    const cdkTasks = lambdaTasks(SYNTHED.definition.States);
    const { WarmRender: _warm, ...samTasks } = lambdaTasks(readSamDefinition().States);
    expect(Object.keys(cdkTasks).sort()).toEqual(Object.keys(samTasks).sort());
    expect(Object.keys(cdkTasks).length).toBeGreaterThanOrEqual(4);
    for (const [taskName, cdkTask] of Object.entries(cdkTasks)) {
      expect({ taskName, payload: sentPayload(cdkTask) }).toEqual({
        taskName,
        payload: sentPayload(samTasks[taskName]),
      });
    }
  });

  it("runs plan and renderChunk on the SAM template's optional arm64 video function", () => {
    // A chunk refuses a plan made with another ffmpeg build, and the worker check asks the function that renders.
    // The render warm-up, audio and assemble stay on x86.
    const targets = Object.entries(lambdaTasks(readSamDefinition().States)).map(([name, task]) => ({
      name,
      action: sentPayload(task).Action,
      functionName: requireRecordProperty(requireRecord(task, "task"), "Parameters", "task params")
        .FunctionName,
    }));
    expect(new Set(targets.map((target) => target.action))).toEqual(
      new Set(["warm", "plan", "renderChunk", "audio", "assemble"]),
    );
    for (const { name, action, functionName } of targets) {
      expect({ name, functionName }).toEqual({
        name,
        functionName:
          action === "plan" || action === "renderChunk" || name === "CheckVideoWorker"
            ? [
                "HasVideoFunction",
                "VideoFunctionStack.Outputs.FunctionVersionArn",
                "RenderFunction.Version",
              ]
            : "RenderFunction.Version",
      });
    }
  });

  it("calls one published Lambda version from plan to assemble, so a deploy reaches only renders that start after it, in CDK and SAM", () => {
    // CDK: every task's FunctionName resolves to the AWS::Lambda::Version, never to the function.
    const resources = SYNTHED.template.toJSON().Resources as Record<
      string,
      { Type: string; DeletionPolicy?: string; UpdateReplacePolicy?: string }
    >;
    const [versionId, version] = Object.entries(resources).find(
      ([, resource]) => resource.Type === "AWS::Lambda::Version",
    )!;
    expect([version.DeletionPolicy, version.UpdateReplacePolicy]).toEqual(["Retain", "Retain"]);
    const stateMachine = Object.values(
      SYNTHED.template.findResources("AWS::StepFunctions::StateMachine"),
    )[0] as {
      Properties: { DefinitionString: { "Fn::Join": [string, unknown[]] } };
    };
    const refs = stateMachine.Properties.DefinitionString["Fn::Join"][1].filter(
      (part): part is Record<string, unknown> => typeof part === "object" && part !== null,
    );
    const calledFunctions = refs.filter(
      (part) => !("Ref" in part && part.Ref === "AWS::Partition"),
    );
    expect(calledFunctions).toHaveLength(
      Object.keys(lambdaTasks(SYNTHED.definition.States)).length,
    );
    expect(calledFunctions.every((part) => part.Ref === versionId)).toBe(true);

    // SAM: the same, through the version SAM publishes for every property change and keeps.
    const samFunction = requireRecordProperty(readSamResources(), "RenderFunction", "SAM function");
    const samProperties = requireRecordProperty(
      samFunction,
      "Properties",
      "SAM function properties",
    );
    expect([
      samProperties.AutoPublishAlias,
      samProperties.AutoPublishAliasAllProperties,
      samProperties.VersionDeletionPolicy,
    ]).toEqual(["live", true, "Retain"]);
    const calledByTask = Object.values(lambdaTasks(readSamDefinition().States)).map((task) =>
      JSON.stringify(
        requireRecordProperty(requireRecord(task, "task"), "Parameters", "params").FunctionName,
      ),
    );
    expect(calledByTask.every((name) => /Version/.test(name) && !/\.Arn/.test(name))).toBe(true);
  });

  it("lets the state machine call any version of its functions, so a render that began before a deploy keeps running, in CDK and SAM", () => {
    const cdkInvoke = Object.values(SYNTHED.template.findResources("AWS::IAM::Policy"))
      .flatMap(policyStatements)
      .filter((statement) => statement.Action === "lambda:InvokeFunction");
    expect(JSON.stringify(cdkInvoke)).toContain('":*"');

    const samRole = requireRecord(readSamResources().RenderStateMachineRole, "SAM role");
    const policies = requireRecordProperty(samRole, "Properties", "SAM role properties")
      .Policies as Record<string, unknown>[];
    const invoke = policies
      .flatMap(
        (policy) =>
          requireRecordProperty(policy, "PolicyDocument", "SAM policy document")
            .Statement as Record<string, unknown>[],
      )
      .filter((statement) => statement.Action === "lambda:InvokeFunction");
    expect(invoke).toHaveLength(1);
    // The YAML parser drops !Sub and !If tags and keeps their arguments.
    expect(invoke[0]!.Resource).toEqual([
      "RenderFunction.Arn",
      "${RenderFunction.Arn}:*",
      ["HasVideoFunction", "VideoFunctionStack.Outputs.FunctionArn", "AWS::NoValue"],
      ["HasVideoFunction", "${VideoFunctionStack.Outputs.FunctionArn}:*", "AWS::NoValue"],
    ]);
  });

  it("publishes a version of the arm64 video function for every input that reaches it and keeps the old ones", () => {
    const video = readExampleTemplate("video-function.yaml");
    const resources = requireRecordProperty(video, "Resources", "video resources");
    const version = requireRecord(resources.Version, "video Version");
    expect([version.Type, version.DeletionPolicy, version.UpdateReplacePolicy]).toEqual([
      "AWS::Lambda::Version",
      "Retain",
      "Retain",
    ]);
    const properties = requireRecordProperty(version, "Properties", "Version properties");
    expect(properties.FunctionName).toBe("Function");
    // The YAML parser drops !Sub, !Select and !Split tags and keeps their arguments.
    const [description, substitutions] = properties.Description as [
      string,
      Record<string, unknown>,
    ];
    expect(substitutions).toEqual({ Digest: [1, ["@", "ImageUri"]] });
    // A version is published once per distinct Description: each input of the function names itself in it.
    for (const input of [
      "Digest",
      "MemorySize",
      "Timeout",
      "RenderBucket",
      "ReservedConcurrency",
    ]) {
      expect(description).toContain("${" + input + "}");
    }
    const outputs = requireRecordProperty(video, "Outputs", "video outputs");
    expect(requireRecordProperty(outputs, "FunctionVersionArn", "version output").Value).toBe(
      "Version",
    );
  });

  it("gives the nested arm64 video function every environment variable the render function gets but its Chrome's", () => {
    const sam = readExampleTemplate("template.yaml");
    // The image sets these for the chrome-headless-shell it installs; a function value would override them.
    const imageOwned = ["HYPERFRAMES_LAMBDA_CHROME_SOURCE", "HYPERFRAMES_LAMBDA_CHROME_PATH"];
    const render = [
      ...envNames(sam, "Globals", "Function", "Environment", "Variables"),
      ...envNames(sam, "Resources", "RenderFunction", "Properties", "Environment", "Variables"),
    ].filter((name) => !imageOwned.includes(name));
    const video = readExampleTemplate("video-function.yaml");
    expect(
      envNames(video, "Resources", "Function", "Properties", "Environment", "Variables").sort(),
    ).toEqual([...new Set(render)].sort());
  });

  it("refuses a chrome-headless-shell ZIP, which cannot fit a function, in CDK and SAM", () => {
    expect(() => doSynth(undefined, "chrome-headless-shell")).toThrow(/does not fit a Lambda ZIP/);
    const sam = readExampleTemplate("template.yaml");
    const parameters = requireRecordProperty(sam, "Parameters", "SAM parameters");
    const chromeSource = requireRecordProperty(parameters, "ChromeSource", "ChromeSource");
    expect(chromeSource.AllowedValues).toEqual(["sparticuz"]);
    expect(envNames(sam, "Globals", "Function", "Environment", "Variables")).not.toContain(
      "HYPERFRAMES_LAMBDA_CHROME_PATH",
    );
  }, 30000);

  it("lets the render function abort the multipart uploads its S3 stitch starts", () => {
    const cdkPolicies = JSON.stringify(SYNTHED.template.findResources("AWS::IAM::Policy"));
    expect(cdkPolicies).toContain("s3:Abort*");
    const samFunction = requireRecordProperty(readSamResources(), "RenderFunction", "SAM function");
    const samProperties = requireRecordProperty(
      samFunction,
      "Properties",
      "SAM function properties",
    );
    expect(JSON.stringify(samProperties.Policies)).toContain("s3:AbortMultipartUpload");
  });

  it("keeps same-named Lambda tasks in different branches apart", () => {
    const task = (format: string) => ({
      Type: "Task",
      Resource: "arn:aws:states:::lambda:invoke",
      Parameters: { Payload: { Action: "renderChunk", Format: format } },
    });
    const branch = (format: string) => ({
      StartAt: "RenderChunk",
      States: { RenderChunk: task(format) },
    });
    const tasks = lambdaTasks({
      Fan: { Type: "Parallel", Branches: [branch("mp4"), branch("webm")] },
    });
    expect(Object.keys(tasks).sort()).toEqual(["Fan/0/RenderChunk", "Fan/1/RenderChunk"]);
    expect(sentPayload(tasks["Fan/1/RenderChunk"]).Format).toBe("webm");
  });

  it("runs every chunk in a Distributed Map with STANDARD children in CDK and SAM", () => {
    for (const definition of [SYNTHED.definition, readSamDefinition()]) {
      for (const name of ["RenderChunksV2"] as const) {
        const state = renderV2Branch(definition, name);
        const map = requireRecord(state, `${name} state`);
        const processor = requireRecordProperty(map, "ItemProcessor", `${name} processor`);
        expect({ name, config: processor.ProcessorConfig }).toEqual({
          name,
          config: { Mode: "DISTRIBUTED", ExecutionType: "STANDARD" },
        });
        expect(map.Label).toBe(name);
        expect(map.MaxConcurrencyPath).toBe("$.Plan.MaxChunkConcurrency");
        // Any failed chunk must still fail the render.
        expect(Object.keys(map).filter((key) => key.startsWith("ToleratedFailure"))).toEqual([]);
      }
    }
  });

  it("keeps each chunk's index, attempt and mode, and hands assemble the chunk prefix, in CDK and SAM", () => {
    for (const definition of [SYNTHED.definition, readSamDefinition()]) {
      const v2 = getV2TaskStates(definition);
      const row = requireRecord(chunkProcessorStates(definition).ChunkRecord, "ChunkRecord state");
      expect(row.Parameters).toEqual({
        "ChunkIndex.$": "$.Payload.ChunkIndex",
        "Attempt.$": "$.Payload.Attempt",
        "CaptureMode.$": "$.Payload.CaptureMode",
        "FramesEncoded.$": "$.Payload.FramesEncoded",
        "DurationMs.$": "$.Payload.DurationMs",
        "ChunkRecordVersion.$": "$.Payload.ChunkRecordVersion",
      });
      const withLaunch = requireRecord(
        chunkProcessorStates(definition).ChunkRecordWithLaunchMode,
        "ChunkRecordWithLaunchMode state",
      );
      expect(withLaunch).toMatchObject({ Type: "Pass", End: true });
      expect(withLaunch.Parameters).toEqual({
        ...row.Parameters,
        "LaunchCaptureMode.$": "$.Payload.LaunchCaptureMode",
      });
      const assemble = sentPayload(requireRecord(v2.AssembleV2, "AssembleV2 state"));
      expect(assemble).toMatchObject({
        "ChunkResults.$": "$.Render.Chunks",
        "ChunkOutputS3Prefix.$": "$.PlanOutputS3Prefix",
      });
    }
  });

  it("fits the chunk map, the render branch and the assemble input for 256 chunks with 817-byte keys under 256 KiB, in CDK and SAM", () => {
    const prefix = `s3://bucket/${"k".repeat(817 - "/chunks/0255-AbCdEf.mp4".length)}`;
    const uri = (name: string) => `${prefix}/${name}`;
    expect(Buffer.byteLength(uri("chunks/0255-AbCdEf.mp4")) - "s3://bucket/".length).toBe(817);
    const workerResponse = (index: number) => ({
      Payload: {
        Action: "renderChunk",
        ChunkS3Uri: uri(`chunks/${String(index).padStart(4, "0")}-AbCdEf.mp4`),
        ChunkIndex: index,
        Attempt: "AbCdEf",
        Sha256: "e".repeat(64),
        FramesEncoded: 240,
        CaptureMode: "beginframe",
        LaunchCaptureMode: "beginframe",
        DurationMs: 123456,
        ChunkRecordVersion: CHUNK_RECORD_VERSION,
      },
    });
    const resolve = (fields: Record<string, unknown>, from: unknown) =>
      Object.fromEntries(
        Object.entries(fields).map(([field, value]) =>
          field.endsWith(".$") ? [field.slice(0, -2), atPath(from, String(value))] : [field, value],
        ),
      );
    for (const definition of [SYNTHED.definition, readSamDefinition()]) {
      const v2 = getV2TaskStates(definition);
      const states = chunkProcessorStates(definition);
      const reply = requireRecordProperty(
        requireRecord(states.RenderChunkV2, "RenderChunkV2 state"),
        "ResultSelector",
        "chunk result selector",
      );
      const row = requireRecordProperty(
        requireRecord(states.ChunkRecordWithLaunchMode, "ChunkRecordWithLaunchMode state"),
        "Parameters",
        "chunk record fields",
      );
      const chunks = Array.from({ length: 256 }, (_, index) =>
        resolve(row, resolve(reply, workerResponse(index))),
      );
      const render = { Chunks: chunks, Audio: { AudioS3Uri: uri("audio/audio.aac") } };
      const state = {
        PlanOutputS3Prefix: prefix,
        Plan: {
          PlanV2ManifestS3Uri: uri("plan.json"),
          PlanV2ArtifactS3Prefix: uri("plan/"),
          PlanHash: "f".repeat(64),
          Format: "mp4",
        },
        Render: render,
        OutputS3Uri: uri("output.mp4"),
      };
      const assemble = resolve(sentPayload(requireRecord(v2.AssembleV2, "AssembleV2")), state);
      for (const payload of [chunks, render, assemble]) {
        expect(Buffer.byteLength(JSON.stringify(payload))).toBeLessThan(262_144);
      }
    }
  });

  it("keeps the frames and billed time render progress reads in each chunk's map row, in CDK and SAM", async () => {
    const workerResponse = (index: number) => ({
      Payload: {
        Action: "renderChunk",
        ChunkS3Uri: `s3://bucket/render/chunks/${String(index).padStart(4, "0")}-AbCdEf.mp4`,
        ChunkIndex: index,
        Attempt: "AbCdEf",
        Sha256: "e".repeat(64),
        FramesEncoded: 250,
        CaptureMode: "beginframe",
        DurationMs: 61_000,
        ChunkRecordVersion: CHUNK_RECORD_VERSION,
      },
    });
    const progressFrom = (rows: unknown[]) => {
      const event = (type: string, details: Record<string, unknown>) =>
        ({ type, id: 1, timestamp: new Date(0), ...details }) as HistoryEvent;
      const events = [
        event("MapRunStarted", { mapRunStartedEventDetails: { mapRunArn: "arn:map-run" } }),
        event("MapStateExited", {
          stateExitedEventDetails: {
            name: "RenderChunksV2",
            output: JSON.stringify({ Chunks: rows }),
          },
        }),
      ];
      const sfn = {
        send: async (command: { constructor: { name: string } }) =>
          command.constructor.name === "DescribeExecutionCommand"
            ? { status: "RUNNING", startDate: new Date(0) }
            : { events },
      };
      return getRenderProgress({ executionArn: "arn:execution", sfn: sfn as unknown as SFNClient });
    };
    const responses = Array.from({ length: 16 }, (_, index) => workerResponse(index));
    const unprojected = await progressFrom(responses.map((response) => response.Payload));
    expect(unprojected.framesRendered).toBe(16 * 250);
    const select = (fields: Record<string, unknown>, input: unknown) =>
      Object.fromEntries(
        Object.entries(fields).map(([field, path]) => [
          field.slice(0, -2),
          atPath(input, String(path)),
        ]),
      );
    for (const definition of [SYNTHED.definition, readSamDefinition()]) {
      const states = chunkProcessorStates(definition);
      const reply = requireRecordProperty(
        requireRecord(states.RenderChunkV2, "RenderChunkV2 state"),
        "ResultSelector",
        "chunk result selector",
      );
      const row = requireRecordProperty(
        requireRecord(states.ChunkRecord, "ChunkRecord state"),
        "Parameters",
        "chunk record fields",
      );
      const rows = responses.map((response) => select(row, select(reply, response)));
      const projected = await progressFrom(rows);
      expect([projected.framesRendered, projected.costs]).toEqual([
        unprojected.framesRendered,
        unprojected.costs,
      ]);
    }
  });

  it("refuses, before it plans, a video worker whose warm reply carries another chunk record version, in CDK and SAM", () => {
    const replies = {
      previous: { Action: "warm" },
      current: { Action: "warm", ChunkRecordVersion: CHUNK_RECORD_VERSION },
      later: { Action: "warm", ChunkRecordVersion: CHUNK_RECORD_VERSION + 1 },
    };
    for (const definition of [SYNTHED.definition, readSamDefinition()]) {
      const states = definition.States as Record<string, Record<string, unknown>>;
      const intoPlan = Object.entries(states)
        .filter(([, state]) => JSON.stringify(state).includes('"PlanV2"'))
        .map(([name]) => name);
      expect(intoPlan).toEqual(["VideoWorkerCurrent"]);
      const check = requireRecord(states.CheckVideoWorker, "CheckVideoWorker state");
      expect(sentPayload(check)).toEqual({ Action: "warm" });
      expect([check.ResultSelector, check.ResultPath, check.Next]).toEqual([
        { "Payload.$": "$.Payload" },
        "$.VideoWorker",
        "VideoWorkerCurrent",
      ]);
      const next = (reply: unknown) =>
        choiceNext(states.VideoWorkerCurrent, { VideoWorker: { Payload: reply } });
      expect([next(replies.previous), next(replies.current), next(replies.later)]).toEqual([
        "VideoWorkerOutdated",
        "PlanV2",
        "VideoWorkerOutdated",
      ]);
      expect(states.VideoWorkerOutdated).toMatchObject({
        Type: "Fail",
        Error: "VIDEO_WORKER_OUTDATED",
      });
      expect(String(states.VideoWorkerOutdated.Cause)).toContain("redeploy");
    }
  });

  it("refuses each chunk whose worker reply carries another chunk record version, in CDK and SAM", () => {
    for (const definition of [SYNTHED.definition, readSamDefinition()]) {
      const states = chunkProcessorStates(definition);
      const render = requireRecord(states.RenderChunkV2, "RenderChunkV2 state");
      expect([render.ResultSelector, render.Next, render.End]).toEqual([
        { "Payload.$": "$.Payload" },
        "ChunkRecordCurrent",
        undefined,
      ]);
      const next = (reply: unknown) => choiceNext(states.ChunkRecordCurrent, { Payload: reply });
      const replied = {
        Action: "renderChunk",
        ChunkIndex: 0,
        Attempt: "AbCdEf",
        CaptureMode: "beginframe",
      };
      expect([
        next(replied),
        next({ ...replied, ChunkRecordVersion: CHUNK_RECORD_VERSION }),
        next({ ...replied, ChunkRecordVersion: CHUNK_RECORD_VERSION, LaunchCaptureMode: null }),
        next({ ...replied, ChunkRecordVersion: CHUNK_RECORD_VERSION + 1 }),
      ]).toEqual([
        "ChunkWorkerOutdated",
        "ChunkRecord",
        "ChunkRecordWithLaunchMode",
        "ChunkWorkerOutdated",
      ]);
      expect(states.ChunkWorkerOutdated).toMatchObject({
        Type: "Fail",
        Error: "VIDEO_WORKER_OUTDATED",
      });
      expect(states.ChunkRecord).toMatchObject({ Type: "Pass", End: true });
      expect(
        Object.keys(requireRecord(states.ChunkRecord, "ChunkRecord").Parameters ?? {}),
      ).toContain("ChunkRecordVersion.$");
    }
  });

  it("refuses a current chunk record with no capture mode before projecting it, in CDK and SAM", () => {
    for (const definition of [SYNTHED.definition, readSamDefinition()]) {
      const states = chunkProcessorStates(definition);
      const reply = { ChunkIndex: 0, Attempt: "AbCdEf", ChunkRecordVersion: CHUNK_RECORD_VERSION };
      expect(choiceNext(states.ChunkRecordCurrent, { Payload: reply })).toBe(
        "ChunkRecordWithoutMode",
      );
      expect(states.ChunkRecordWithoutMode).toMatchObject({
        Type: "Fail",
        Error: "CHUNK_RESULTS_MISMATCH",
      });
    }
  });

  it("stops retrying a worker check whose function has no browser, in CDK and SAM", () => {
    const warmTasks = (states: Record<string, unknown>) =>
      Object.entries(lambdaTasks(states)).filter(([, task]) => sentPayload(task).Action === "warm");
    for (const [definition, names] of [
      [SYNTHED.definition, ["CheckVideoWorker"]],
      [readSamDefinition(), ["WarmRender", "CheckVideoWorker"]],
    ] as const) {
      const checks = warmTasks(definition.States);
      expect(checks.map(([name]) => name)).toEqual(names);
      for (const [name, task] of checks) {
        // Step Functions applies the first retrier that matches.
        const retriers = requireRecord(task, name).Retry as Record<string, unknown>[];
        const applied = retriers.find(({ ErrorEquals }) =>
          ["ChromeBinaryUnavailableError", "States.ALL"].some((error) =>
            (ErrorEquals as string[]).includes(error),
          ),
        );
        expect({ name, attempts: applied?.MaxAttempts }).toEqual({ name, attempts: 0 });
      }
    }
  });

  it("stops retrying a chunk whose receipt can't be joined, in CDK and SAM", () => {
    for (const definition of [SYNTHED.definition, readSamDefinition()]) {
      const chunkErrors = new Set<string>();
      collectNonRetryableErrors(getV2TaskStates(definition).RenderChunkV2, chunkErrors);
      expect(chunkErrors.has("CHUNK_RESULTS_MISMATCH")).toBe(true);
    }
  });

  it("stops retrying an assemble whose chunk records disagree or are missing, and a plan whose keys would pass S3's limit, in CDK and SAM", () => {
    for (const definition of [SYNTHED.definition, readSamDefinition()]) {
      const v2 = getV2TaskStates(definition);
      const assembleErrors = new Set<string>();
      collectNonRetryableErrors(v2.AssembleV2, assembleErrors);
      expect(assembleErrors.has("CHUNK_RESULTS_MISMATCH")).toBe(true);
      expect(assembleErrors.has("WORKFLOW_OUTDATED")).toBe(true);
      const planErrors = new Set<string>();
      collectNonRetryableErrors(v2.PlanV2, planErrors);
      expect(planErrors.has("S3_KEY_TOO_LONG")).toBe(true);
    }
  });

  it("caps chunk fan-out at the concurrency the plan returns, in CDK and SAM", () => {
    for (const definition of [SYNTHED.definition, readSamDefinition()]) {
      for (const name of ["PlanV2"] as const) {
        const selector = requireRecordProperty(
          requireRecord(definition.States[name], `${name} state`),
          "ResultSelector",
          `${name} result selector`,
        );
        expect(selector["MaxChunkConcurrency.$"]).toBe("$.Payload.MaxChunkConcurrency");
      }
    }
  });

  it("tells the plan the reserved concurrency and lets it read the account's, in CDK and SAM", () => {
    const cdkFunction = (synthed: ReturnType<typeof doSynth>) =>
      Object.values(synthed.template.findResources("AWS::Lambda::Function"))[0] as {
        Properties: { Environment: { Variables: Record<string, unknown> } };
      };
    const reservedEnv = (synthed: ReturnType<typeof doSynth>) =>
      cdkFunction(synthed).Properties.Environment.Variables.HYPERFRAMES_LAMBDA_RESERVED_CONCURRENCY;
    expect(reservedEnv(SYNTHED)).toBe("-1");
    expect(reservedEnv(doSynth(300))).toBe("300");
    const cdkActions = Object.values(SYNTHED.template.findResources("AWS::IAM::Policy"))
      .flatMap(policyStatements)
      .flatMap((statement) => statement.Action);
    expect(cdkActions).toContain("lambda:GetAccountSettings");

    const samFunction = requireRecordProperty(
      requireRecordProperty(readSamResources(), "RenderFunction", "SAM RenderFunction"),
      "Properties",
      "SAM function properties",
    ) as { Environment: { Variables: Record<string, unknown> }; Policies: unknown[] };
    // The YAML parser drops the !Ref tag and keeps its argument.
    expect(samFunction.Environment.Variables.HYPERFRAMES_LAMBDA_RESERVED_CONCURRENCY).toBe(
      "ReservedConcurrency",
    );
    const samActions = samFunction.Policies.flatMap((policy) =>
      ((policy as { Statement?: Record<string, unknown>[] }).Statement ?? []).map((s) => s.Action),
    );
    expect(samActions).toContain("lambda:GetAccountSettings");
  }, 30000);

  it("lets assemble invoke exactly the stitch helper it names, in CDK and SAM", () => {
    const cdkFunction = Object.values(
      SYNTHED.template.findResources("AWS::Lambda::Function"),
    )[0] as {
      Properties: { Environment: { Variables: Record<string, unknown> } };
    };
    expect(cdkFunction.Properties.Environment.Variables.HYPERFRAMES_STITCH_FUNCTION).toBe(
      "hyperframes-render",
    );
    const cdkInvoke = Object.values(SYNTHED.template.findResources("AWS::IAM::Policy"))
      .flatMap(policyStatements)
      .filter((statement) => statement.Action === "lambda:InvokeFunction");
    expect(JSON.stringify(cdkInvoke.map((s) => s.Resource))).toContain(
      ":function:hyperframes-render",
    );

    const samFunction = requireRecordProperty(
      requireRecordProperty(readSamResources(), "RenderFunction", "SAM RenderFunction"),
      "Properties",
      "SAM function properties",
    ) as { Environment: { Variables: Record<string, unknown> }; Policies: unknown[] };
    // The YAML parser drops the !If and !Sub tags and keeps [condition, then, else].
    const [, withVideo, without] = samFunction.Environment.Variables
      .HYPERFRAMES_STITCH_FUNCTION as string[];
    expect([withVideo, without]).toEqual(["${ProjectName}-video", "${ProjectName}-render"]);
    const samInvoke = samFunction.Policies.flatMap(
      (policy) => (policy as { Statement?: Record<string, unknown>[] }).Statement ?? [],
    ).filter((statement) => statement.Action === "lambda:InvokeFunction");
    expect(samInvoke).toHaveLength(1);
    const [, grantWithVideo, grantWithout] = samInvoke[0]!.Resource as string[];
    expect(grantWithVideo!.endsWith(`:function:${withVideo}`)).toBe(true);
    expect(grantWithout!.endsWith(`:function:${without}`)).toBe(true);
  }, 30000);

  it("fails at once when a chunk cannot fit the worker timeout, in CDK and SAM", () => {
    for (const definition of [SYNTHED.definition, readSamDefinition()]) {
      for (const name of ["PlanV2"]) {
        const errors = new Set<string>();
        collectNonRetryableErrors(definition.States[name], errors);
        expect({ name, terminal: errors.has("CHUNK_EXCEEDS_WORKER_TIMEOUT") }).toEqual({
          name,
          terminal: true,
        });
      }
    }
  });

  it.each(["COMPOSITION_SETUP_REJECTED", "RENDER_BLOCKED", "COMPOSITION_SCRIPT_FAILED"])(
    "runs neither the plan nor a chunk again after %s, in CDK and SAM",
    (code) => {
      for (const definition of [SYNTHED.definition, readSamDefinition()]) {
        const terminalIn = Object.entries(lambdaTasks(definition.States)).flatMap(
          ([taskName, task]) => {
            const errors = new Set<string>();
            collectNonRetryableErrors(task, errors);
            return errors.has(code) ? [taskName] : [];
          },
        );
        expect(terminalIn).toHaveLength(3);
        expect(terminalIn.some((taskName) => /Chunk/i.test(taskName))).toBe(true);
        expect(terminalIn.some((taskName) => /Plan/i.test(taskName))).toBe(true);
        expect(terminalIn.some((taskName) => /Assemble/i.test(taskName))).toBe(false);
      }
    },
  );

  it("gives Lambda throttles a minutes-long backoff ahead of the catch-all, in CDK and SAM", () => {
    for (const definition of [SYNTHED.definition, readSamDefinition()]) {
      for (const [taskName, task] of Object.entries(lambdaTasks(definition.States))) {
        if (taskName === "WarmRender") continue;
        expect({ taskName, ...throttleRetry(task) }).toEqual({
          taskName,
          beforeCatchAll: true,
          MaxAttempts: 10,
          JitterStrategy: "FULL",
        });
      }
    }
  });

  it("lets the state machine role start, describe and stop its own child executions", () => {
    const cdkActions = Object.values(SYNTHED.template.findResources("AWS::IAM::Policy")).flatMap(
      (policy) => policyStatements(policy).flatMap((statement) => [statement.Action].flat()),
    );
    const samRole = requireRecord(readSamResources().RenderStateMachineRole, "SAM role");
    const samPolicies = requireRecordProperty(samRole, "Properties", "SAM role properties")
      .Policies as Record<string, unknown>[];
    const samStatements = samPolicies.flatMap(
      (policy) =>
        requireRecordProperty(policy, "PolicyDocument", "SAM policy document").Statement as Record<
          string,
          unknown
        >[],
    );
    const samActions = samStatements.flatMap((statement) => [statement.Action].flat());
    for (const action of [
      "states:StartExecution",
      "states:DescribeExecution",
      "states:StopExecution",
    ]) {
      expect({
        action,
        cdk: cdkActions.includes(action),
        sam: samActions.includes(action),
      }).toEqual({
        action,
        cdk: true,
        sam: true,
      });
    }
    expect(samStatements.map((statement) => statement.Resource)).toContainEqual(
      "arn:${AWS::Partition}:states:${AWS::Region}:${AWS::AccountId}:stateMachine:${ProjectName}-render",
    );
  });

  it("takes the audio task's track in the synthesized CDK v2 assembly payload", () => {
    const state = requireRecord(SYNTHED.definition.States.AssembleV2, "AssembleV2 state");
    const parameters = requireRecordProperty(state, "Parameters", "AssembleV2 parameters");
    const payload = requireRecordProperty(parameters, "Payload", "AssembleV2 payload");

    expect(payload["AudioS3Uri.$"]).toBe("$.Render.Audio.AudioS3Uri");
    expect(Object.hasOwn(payload, "AudioS3Uri")).toBe(false);
    expect(payload.PlanProtocol).toBe("v2");
    expect(payload["PlanV2ManifestS3Uri.$"]).toBe("$.Plan.PlanV2ManifestS3Uri");
  });

  it("takes SAM v2 assembly audio from the audio task", () => {
    const sam = readSamDefinition();
    const assemble = requireRecord(sam.States.AssembleV2, "SAM AssembleV2 state");
    const parameters = requireRecordProperty(assemble, "Parameters", "SAM AssembleV2 parameters");
    const payload = requireRecordProperty(parameters, "Payload", "SAM AssembleV2 payload");
    expect(payload["AudioS3Uri.$"]).toBe("$.Render.Audio.AudioS3Uri");
  });
});

function collectNonRetryableErrors(state: unknown, out: Set<string>): void {
  const retries =
    (state as { Retry?: { ErrorEquals: string[]; MaxAttempts?: number }[] })?.Retry ?? [];
  for (const retry of retries) {
    if (retry.MaxAttempts === 0) {
      for (const err of retry.ErrorEquals) out.add(err);
    }
  }
}

/** Where a task's throttle retrier sits and how hard it retries. */
function throttleRetry(task: unknown): Record<string, unknown> {
  const retriers = requireRecord(task, "task").Retry as Record<string, unknown>[];
  const errors = retriers.map((retrier) => (retrier.ErrorEquals as string[]).join());
  const at = errors.indexOf("Lambda.TooManyRequestsException");
  const { MaxAttempts, JitterStrategy } = retriers[at] ?? {};
  return {
    beforeCatchAll: at >= 0 && at < errors.indexOf("States.ALL"),
    MaxAttempts,
    JitterStrategy,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requireRecord(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) throw new Error(`${label} must be an object`);
  return value;
}

function requireRecordProperty(
  record: Record<string, unknown>,
  property: string,
  label: string,
): Record<string, unknown> {
  return requireRecord(record[property], label);
}

const isLambdaTask = (state: Record<string, unknown>): boolean =>
  state.Type === "Task" && String(state.Resource).endsWith(":states:::lambda:invoke");

/** The state maps nested in a Map processor or Parallel branches, keyed by their path. */
function nestedStates(name: string, state: Record<string, unknown>): [string, unknown][] {
  const processor = isRecord(state.Iterator) ? state.Iterator : state.ItemProcessor;
  const branches: unknown[] = Array.isArray(state.Branches) ? state.Branches : [];
  const nested: [string, unknown][] = [
    [`${name}/`, isRecord(processor) && processor.States],
    ...branches.map((branch, i): [string, unknown] => [
      `${name}/${i}/`,
      isRecord(branch) && branch.States,
    ]),
  ];
  return nested.filter(([, states]) => isRecord(states));
}

/** Every Lambda-invoking task by its full state path, so same-named tasks in two branches stay apart. */
function lambdaTasks(states: Record<string, unknown>, path = ""): Record<string, unknown> {
  const records = Object.entries(states).filter(
    (entry): entry is [string, Record<string, unknown>] => isRecord(entry[1]),
  );
  return Object.assign(
    Object.fromEntries(
      records
        .filter(([, state]) => isLambdaTask(state))
        .map(([name, state]) => [path + name, state]),
    ),
    ...records.flatMap(([name, state]) =>
      nestedStates(path + name, state).map(([nestedPath, nested]) =>
        lambdaTasks(nested as Record<string, unknown>, nestedPath),
      ),
    ),
  );
}

/** A task's payload as Step Functions sends it: a `States.StringToJson('null')` field is a null. */
function sentPayload(state: unknown): Record<string, unknown> {
  const parameters = requireRecordProperty(
    requireRecord(state, "task state"),
    "Parameters",
    "task parameters",
  );
  const payload = requireRecordProperty(parameters, "Payload", "task payload");
  return Object.fromEntries(
    Object.entries(payload).map(([key, value]) =>
      key.endsWith(".$") && value === "States.StringToJson('null')"
        ? [key.slice(0, -2), null]
        : [key, value],
    ),
  );
}

/** A Step Functions path such as `$.Render.Chunks[*].ChunkS3Uri`, read from `state`. */
/** The Next a Choice state takes for `input`, for the rules these definitions use. */
function choiceNext(choice: unknown, input: unknown): unknown {
  const holds = (rule: Record<string, unknown>): boolean => {
    if (Array.isArray(rule.And)) return rule.And.every((inner) => holds(inner));
    const value = atPath(input, String(rule.Variable));
    if ("IsPresent" in rule) return (value !== undefined) === rule.IsPresent;
    if ("NumericEquals" in rule) return value === rule.NumericEquals;
    throw new Error(`choiceNext: unsupported rule ${JSON.stringify(rule)}`);
  };
  const state = requireRecord(choice, "choice state");
  const rules = (state.Choices ?? []) as Record<string, unknown>[];
  return rules.find((rule) => holds(rule))?.Next ?? state.Default;
}

function atPath(state: unknown, path: string): unknown {
  return path
    .slice(2)
    .split(".")
    .reduce<unknown>((value, step) => {
      const read = (from: unknown, name: string) => (isRecord(from) ? from[name] : undefined);
      if (Array.isArray(value)) return value.map((item) => read(item, step));
      return step.endsWith("[*]") ? read(value, step.slice(0, -3)) : read(value, step);
    }, state);
}

/** The state named `name` in one of the v2 Parallel's branches. */
function renderV2Branch(definition: { States: Record<string, unknown> }, name: string): unknown {
  const renderV2 = requireRecord(definition.States.RenderV2, "RenderV2 state");
  const branches: unknown[] = Array.isArray(renderV2.Branches) ? renderV2.Branches : [];
  const found = branches
    .map((branch) => requireRecordProperty(requireRecord(branch, "branch"), "States", "states"))
    .find((states) => name in states);
  return requireRecord(found?.[name], `RenderV2 branch state ${name}`);
}

/** The states each chunk of the v2 map runs. */
function chunkProcessorStates(definition: {
  States: Record<string, unknown>;
}): Record<string, unknown> {
  const renderChunksV2 = requireRecord(renderV2Branch(definition, "RenderChunksV2"), "map");
  const processor = isRecord(renderChunksV2.Iterator)
    ? renderChunksV2.Iterator
    : requireRecord(renderChunksV2.ItemProcessor, "RenderChunksV2 processor");
  return requireRecord(processor.States, "RenderChunksV2 processor states");
}

function getV2TaskStates(definition: {
  States: Record<string, unknown>;
}): Record<"PlanV2" | "Audio" | "RenderChunkV2" | "AssembleV2", unknown> {
  const innerStates = chunkProcessorStates(definition);
  return {
    PlanV2: definition.States.PlanV2,
    Audio: renderV2Branch(definition, "Audio"),
    RenderChunkV2: innerStates.RenderChunkV2,
    AssembleV2: definition.States.AssembleV2,
  };
}

function policyStatements(policy: unknown): Record<string, unknown>[] {
  const properties = requireRecordProperty(requireRecord(policy, "policy"), "Properties", "props");
  const document = requireRecordProperty(properties, "PolicyDocument", "policy document");
  return document.Statement as Record<string, unknown>[];
}

function readExampleTemplate(file: string): Record<string, unknown> {
  const source = readFileSync(
    new URL(`../../../../examples/aws-lambda/${file}`, import.meta.url),
    "utf8",
  );
  // CloudFormation intrinsic tags are irrelevant to classifier parity. The
  // YAML parser preserves their scalar values while this option suppresses
  // warnings for the intentionally unresolved `!Ref`/`!GetAtt` tags.
  const parsed: unknown = parseYaml(source, { logLevel: "silent" });
  return requireRecord(parsed, file);
}

function readSamResources(): Record<string, unknown> {
  return requireRecordProperty(readExampleTemplate("template.yaml"), "Resources", "SAM resources");
}

function envNames(root: Record<string, unknown>, ...path: string[]): string[] {
  const variables = path.reduce<Record<string, unknown>>(
    (node, key) => requireRecordProperty(node, key, key),
    root,
  );
  return Object.keys(variables);
}

function readSamDefinition(): { States: Record<string, unknown> } {
  const resources = readSamResources();
  const stateMachine = requireRecordProperty(
    resources,
    "RenderStateMachine",
    "SAM RenderStateMachine",
  );
  const properties = requireRecordProperty(
    stateMachine,
    "Properties",
    "SAM state-machine properties",
  );
  const definition = requireRecordProperty(
    properties,
    "Definition",
    "SAM state-machine definition",
  );
  return {
    States: requireRecordProperty(definition, "States", "SAM state-machine states"),
  };
}
