import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "bun:test";
import { parse } from "yaml";
import { CHUNK_RECORD_VERSION } from "@hyperframes/producer/distributed";

type Step = Record<string, unknown>;

const source = readFileSync(join(import.meta.dir, "workflow.yaml"), "utf-8");
const parseableSource = source.replace(/\$\{([^}]*)\}/g, (_match, expression: string) =>
  JSON.stringify(`\${${expression}}`),
);
const workflow = parse(parseableSource) as {
  main: { steps: Step[] };
  retryable: { steps: Step[] };
};

function namedStep(name: string, steps = workflow.main.steps): Record<string, unknown> {
  for (const step of steps) {
    if (name in step) return step[name] as Record<string, unknown>;
  }
  throw new Error(`missing workflow step ${name}`);
}

function requestBody(stepName: "plan" | "assemble"): Record<string, unknown> {
  return (namedStep(stepName).try as { args: { body: Record<string, unknown> } }).args.body;
}

function chunkRequestBody(): Record<string, unknown> {
  const renderChunks = namedStep("renderChunks").parallel as { for: { steps: Step[] } };
  const render = namedStep("renderOneChunk", renderChunks.for.steps);
  return (render.try as { args: { body: Record<string, unknown> } }).args.body;
}

/** Workflows' variable memory: 8 bytes per value, plus each string's bytes and each list's or map's contents. */
function memory(value: unknown): number {
  if (typeof value === "string") return 8 + Buffer.byteLength(value);
  if (Array.isArray(value)) return value.reduce((sum: number, item) => sum + memory(item), 8);
  if (value && typeof value === "object") {
    return Object.entries(value).reduce((sum, [key, item]) => sum + memory(key) + memory(item), 8);
  }
  return 8;
}

/** Evaluates the store step's expressions over one chunk response; any other expression is refused. */
function workflowValue(value: unknown, chunkResp: { body: Record<string, unknown> }): unknown {
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, inner]) => [key, workflowValue(inner, chunkResp)]),
    );
  }
  const expression = String(value);
  if (expression === "${chunkResp.body}") return chunkResp.body;
  const field = /^\$\{chunkResp\.body\.(\w+)\}$/.exec(expression)?.[1];
  if (field) return chunkResp.body[field];
  const optional = /^\$\{map\.get\(chunkResp\.body, "(\w+)"\)\}$/.exec(expression)?.[1];
  if (optional) return chunkResp.body[optional] ?? null;
  throw new Error(`workflowValue: unsupported expression ${expression}`);
}

describe("Cloud Workflows Plan v2 orchestration", () => {
  it("defaults an omitted protocol to v2 and rejects every explicit non-v2 value", () => {
    expect(source).toContain('default(map.get(args, "PlanProtocol"), "v2")');
    expect(namedStep("checkPlanProtocol")).toMatchObject({
      switch: [{ condition: '${planProtocol == "v2"}', next: "plan" }],
      next: "unsupportedPlanProtocol",
    });
    expect(namedStep("unsupportedPlanProtocol")).toMatchObject({
      raise: { code: "PLAN_PROTOCOL_UNSUPPORTED" },
    });
  });

  it("uses Plan v2 for every distributed action", () => {
    for (const body of [requestBody("plan"), chunkRequestBody(), requestBody("assemble")]) {
      expect(body.PlanProtocol).toBe("v2");
      expect(body).not.toHaveProperty("PlanGcsUri");
    }
    expect(chunkRequestBody()).toHaveProperty("PlanV2ManifestGcsUri");
    expect(chunkRequestBody()).toHaveProperty("PlanV2ArtifactGcsPrefix");
    expect(requestBody("assemble")).toMatchObject({ AudioGcsUri: null });
    expect(source).not.toContain("PlanProtocol: v1");
  });

  it("keeps one record per chunk with what assemble and render progress read, and hands assemble the chunk prefix", () => {
    const renderChunks = namedStep("renderChunks").parallel as {
      shared: unknown;
      for: { steps: Step[] };
    };
    expect(renderChunks.shared).toEqual(["chunkResults"]);
    const [store] = namedStep("storeChunk", renderChunks.for.steps).assign as Record<
      string,
      unknown
    >[];
    expect(Object.keys(store!)).toEqual(["chunkResults[idx]"]);
    expect(Object.keys(store!["chunkResults[idx]"] as object).sort()).toEqual([
      "Attempt",
      "CaptureMode",
      "ChunkIndex",
      "ChunkRecordVersion",
      "DurationMs",
      "FramesEncoded",
      "LaunchCaptureMode",
    ]);
    expect(requestBody("assemble")).toMatchObject({
      ChunkResults: "${chunkResults}",
      ChunkOutputGcsPrefix: "${planOutputGcsPrefix}",
    });
    expect(requestBody("assemble")).not.toHaveProperty("ChunkGcsUris");
  });

  it("holds 256 chunks under an 837-byte key prefix within the 524,288-byte variable budget", () => {
    const prefix = `gs://bucket/${"k".repeat(837)}`;
    const body = (index: number) => ({
      Action: "renderChunk",
      ChunkGcsUri: `${prefix}/chunks/${String(index).padStart(4, "0")}-AbCdEf.mp4`,
      ChunkIndex: index,
      Attempt: "AbCdEf",
      Sha256: "e".repeat(64),
      FramesEncoded: 240,
      CaptureMode: "beginframe",
      LaunchCaptureMode: "beginframe",
      DurationMs: 123_456,
      ChunkRecordVersion: CHUNK_RECORD_VERSION,
    });
    const lists = Object.fromEntries(
      (namedStep("buildChunkList").assign as Record<string, unknown>[]).map((entry) => [
        Object.keys(entry)[0],
        Array.from({ length: 256 }, (_, index) => index),
      ]),
    );
    const renderChunks = namedStep("renderChunks").parallel as { for: { steps: Step[] } };
    const stores = namedStep("storeChunk", renderChunks.for.steps).assign as Record<
      string,
      unknown
    >[];
    for (let index = 0; index < 256; index++) {
      for (const entry of stores) {
        const [target, value] = Object.entries(entry)[0]!;
        lists[target.replace("[idx]", "")]![index] = workflowValue(value, { body: body(index) });
      }
    }
    const used = Object.entries(lists).reduce(
      (sum, [name, list]) => sum + memory(name) + memory(list),
      0,
    );
    expect(used).toBeLessThan(524_288);
  });

  it("refuses, right after the plan and before any chunk, a service whose plan reports another chunk record version", () => {
    const names = workflow.main.steps.map((step) => Object.keys(step)[0]);
    expect(names.indexOf("checkVideoWorker")).toBe(names.indexOf("capturePlan") + 1);
    expect(names.indexOf("checkVideoWorker")).toBeLessThan(names.indexOf("renderChunks"));
    const check = namedStep("checkVideoWorker") as {
      switch: { condition: string; next: string }[];
      next: string;
    };
    const planned = { Action: "plan", PlanProtocol: "v2", ChunkCount: 3 };
    const next = (planResult: Record<string, unknown>) => {
      const rule = check.switch.find(({ condition }) => {
        const match = /^\$\{map\.get\(planResult, "(\w+)"\) == (\d+)\}$/.exec(condition);
        if (!match) throw new Error(`unsupported condition ${condition}`);
        return (planResult[match[1]!] ?? null) === Number(match[2]);
      });
      return rule?.next ?? check.next;
    };
    expect([
      next(planned),
      next({ ...planned, ChunkRecordVersion: CHUNK_RECORD_VERSION }),
      next({ ...planned, ChunkRecordVersion: CHUNK_RECORD_VERSION + 1 }),
    ]).toEqual(["videoWorkerOutdated", "validatePlanResult", "videoWorkerOutdated"]);
    expect(namedStep("videoWorkerOutdated")).toMatchObject({
      raise: { code: "VIDEO_WORKER_OUTDATED" },
    });
    expect(JSON.stringify(namedStep("videoWorkerOutdated"))).toContain("redeploy");
  });

  it("refuses each chunk whose response reports another chunk record version, before storing it", () => {
    const renderChunks = namedStep("renderChunks").parallel as { for: { steps: Step[] } };
    const names = renderChunks.for.steps.map((step) => Object.keys(step)[0]);
    expect(names.indexOf("checkChunkWorker")).toBe(names.indexOf("renderOneChunk") + 1);
    expect(names.at(-1)).toBe("storeChunk");
    const check = namedStep("checkChunkWorker", renderChunks.for.steps) as {
      switch: { condition: string; next: string }[];
      next: string;
    };
    const next = (body: Record<string, unknown>) => {
      const rule = check.switch.find(({ condition }) => {
        const match = /^\$\{map\.get\(chunkResp\.body, "(\w+)"\) == (\d+)\}$/.exec(condition);
        if (!match) throw new Error(`unsupported condition ${condition}`);
        return (body[match[1]!] ?? null) === Number(match[2]);
      });
      return rule?.next ?? check.next;
    };
    const replied = { Action: "renderChunk", ChunkIndex: 0, Attempt: "AbCdEf" };
    expect([
      next(replied),
      next({ ...replied, ChunkRecordVersion: CHUNK_RECORD_VERSION }),
      next({ ...replied, ChunkRecordVersion: CHUNK_RECORD_VERSION + 1 }),
    ]).toEqual(["chunkWorkerOutdated", "storeChunk", "chunkWorkerOutdated"]);
    expect(namedStep("chunkWorkerOutdated", renderChunks.for.steps)).toMatchObject({
      raise: { code: "VIDEO_WORKER_OUTDATED" },
    });
  });

  it("validates the v2 plan response before fan-out", () => {
    const validation = JSON.stringify(namedStep("validatePlanResult"));
    expect(validation).toContain("PlanV2ManifestGcsUri");
    expect(validation).toContain("PlanV2ArtifactGcsPrefix");
    expect(validation).toContain("PlanGcsUri");
    expect(validation).toContain("chunkCount > 0");
    expect(namedStep("invalidPlanResult")).toMatchObject({
      raise: { code: "PLAN_RESULT_INVALID" },
    });
  });

  it("sends plan, every chunk and assemble to the one revision URL the execution started with", () => {
    const urlOf = (call: unknown) => (call as { args: { url: string } }).args.url;
    const renderChunks = namedStep("renderChunks").parallel as { for: { steps: Step[] } };
    const chunkCall = namedStep("renderOneChunk", renderChunks.for.steps).try;
    expect([
      urlOf(namedStep("plan").try),
      urlOf(chunkCall),
      urlOf(namedStep("assemble").try),
    ]).toEqual(["${revisionUrl}", "${revisionUrl}", "${revisionUrl}"]);
    // A tag URL is not an accepted audience, so the token stays on the service URL.
    expect(namedStep("init").assign).toContainEqual({ revisionUrl: "${args.RevisionUrl}" });
    expect(namedStep("init").assign).toContainEqual({ serviceUrl: "${args.ServiceUrl}" });
    // Assigned once: a later step that rebinds the URL would let a deploy reach a running render.
    expect(source.match(/- (revisionUrl|serviceUrl):/g)).toHaveLength(2);
  });

  it("pins OIDC tokens to the service and retries transient failures", () => {
    expect(source.match(/audience: \$\{serviceUrl\}/g)).toHaveLength(3);
    expect(JSON.stringify(workflow.retryable)).toContain("e.code == 403");
    expect(source.match(/max_retries: 6/g)).toHaveLength(1);
    expect(source.match(/max_retries: 4/g)).toHaveLength(2);
  });
});
