import { runCommand } from "citty";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { readdirSync, truncateSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { putTimings } from "../../cloud/upload.js";

const offloadOverride = vi.hoisted(() => ({
  zipBudgetBytes: undefined as number | undefined,
  cachePath: undefined as string | undefined,
}));

vi.mock("../../cloud/offload.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../cloud/offload.js")>();
  return {
    ...actual,
    offloadHeavyMedia: (
      projectDir: string,
      fileMap: Parameters<typeof actual.offloadHeavyMedia>[1],
      opts: Parameters<typeof actual.offloadHeavyMedia>[2],
    ) =>
      actual.offloadHeavyMedia(projectDir, fileMap, {
        ...opts,
        ...(offloadOverride.zipBudgetBytes !== undefined && {
          zipBudgetBytes: offloadOverride.zipBudgetBytes,
        }),
        ...(offloadOverride.cachePath !== undefined && {
          cachePath: offloadOverride.cachePath,
        }),
      }),
  };
});

import render, { reportUploadProgress } from "./render.js";
import { consumeCommandResult } from "../../utils/commandResult.js";

// Valid PNG signature so offload accepts the file as-is without invoking ffmpeg.
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const makePng = (fill: number, extraBytes: number) =>
  Buffer.concat([PNG_MAGIC, Buffer.alloc(extraBytes, fill)]);

interface EmittedProgress {
  event: string;
  file: string;
  attempt: number;
  percent: number;
  sent_bytes: number;
  total_bytes: number;
  upload_id?: string;
  path?: string;
  phase?: string;
  job_total_bytes?: number;
}

interface MockCloudServer {
  baseUrl: string;
  uploadedBodies: Map<string, Buffer>;
  close: () => Promise<void>;
}

interface MockCloudState {
  baseUrl: string;
  assetSeq: number;
  putCount: number;
  failFirstPut: boolean;
  cachedHeadSizes?: Record<string, number>;
  uploadedBodies: Map<string, Buffer>;
}

function writeJson(res: import("node:http").ServerResponse, body: unknown, status = 200): void {
  res.statusCode = status;
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify(body));
}

function handlePostUploadRequest(
  url: string,
  res: import("node:http").ServerResponse,
  state: MockCloudState,
): void {
  if (url === "/v3/assets/direct-uploads") {
    const assetId = `asst_${++state.assetSeq}`;
    return writeJson(res, {
      data: {
        asset_id: assetId,
        upload_url: `${state.baseUrl}/put/${assetId}`,
        upload_headers: {},
      },
    });
  }
  if (url === "/v3/hyperframes/renders") {
    return writeJson(res, { data: { render_id: "hfr_progress" } }, 202);
  }
  const completeMatch = /^\/v3\/assets\/([^/]+)\/complete$/.exec(url);
  if (completeMatch) {
    const assetId = completeMatch[1]!;
    return writeJson(res, {
      data: { asset_id: assetId, url: `${state.baseUrl}/files/${assetId}` },
    });
  }
  res.writeHead(404).end();
}

function handlePutUploadRequest(
  url: string,
  res: import("node:http").ServerResponse,
  body: Buffer,
  state: MockCloudState,
): void {
  if (!url.startsWith("/put/")) return void res.writeHead(404).end();
  if (state.failFirstPut && ++state.putCount === 1) return void res.writeHead(503).end("retry");
  state.uploadedBodies.set(url.slice("/put/".length), body);
  res.writeHead(200).end();
}

function handleHeadRequest(
  url: string,
  res: import("node:http").ServerResponse,
  state: MockCloudState,
): void {
  const cachedSize = state.cachedHeadSizes?.[url];
  if (cachedSize === undefined) return void res.writeHead(404).end();
  res.writeHead(200, { "content-length": String(cachedSize) }).end();
}

function handleMockCloudRequest(
  req: import("node:http").IncomingMessage,
  res: import("node:http").ServerResponse,
  body: Buffer,
  state: MockCloudState,
): void {
  const url = req.url ?? "";
  if (req.method === "HEAD") return handleHeadRequest(url, res, state);
  if (req.method === "PUT") return handlePutUploadRequest(url, res, body, state);
  if (req.method === "POST") return handlePostUploadRequest(url, res, state);
  res.writeHead(404).end();
}

async function startMockCloudServer(opts?: {
  failFirstPut?: boolean;
  cachedHeadSizes?: Record<string, number>;
}): Promise<MockCloudServer> {
  const state: MockCloudState = {
    baseUrl: "",
    assetSeq: 0,
    putCount: 0,
    failFirstPut: opts?.failFirstPut ?? false,
    cachedHeadSizes: opts?.cachedHeadSizes,
    uploadedBodies: new Map(),
  };
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => handleMockCloudRequest(req, res, Buffer.concat(chunks), state));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected TCP server");
  state.baseUrl = `http://127.0.0.1:${address.port}`;
  return {
    baseUrl: state.baseUrl,
    uploadedBodies: state.uploadedBodies,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

let parent: string;
let dir: string;
let savedTimings: typeof putTimings;

beforeEach(() => {
  parent = mkdtempSync(join(tmpdir(), "hf-upload-progress-"));
  dir = join(parent, "demo-proj");
  mkdirSync(dir);
  savedTimings = { ...putTimings };
  putTimings.backoffMs = 5;
  vi.stubEnv("HEYGEN_API_KEY", "fixture-key");
});

afterEach(() => {
  Object.assign(putTimings, savedTimings);
  offloadOverride.zipBudgetBytes = undefined;
  offloadOverride.cachePath = undefined;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  consumeCommandResult();
  rmSync(parent, { recursive: true, force: true });
});

async function runJsonRender(rawArgs: string[]): Promise<string[]> {
  const errLines: string[] = [];
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation((line: unknown) => {
    errLines.push(String(line));
  });
  await runCommand(render, { rawArgs });
  return errLines;
}

function parseProgressLines(stderrLines: string[]): { raw: string[]; events: EmittedProgress[] } {
  const raw = stderrLines.filter((line) => line.startsWith('{"event":"upload_progress"'));
  return { raw, events: raw.map((line) => JSON.parse(line) as EmittedProgress) };
}

describe("cloud render --json upload_progress wire events", () => {
  // fails without the fix: terminal 100% was dropped and upload_progress lacked upload_id/path/phase/job_total_bytes.
  it("emits additive upload_id, relative path, phase, terminal sent_bytes, and job_total_bytes across duplicate-basename offloads and archive", async () => {
    const aBytes = makePng(1, 2048);
    const bBytes = makePng(2, 3072);
    const cachedBytes = makePng(3, 4096);
    mkdirSync(join(dir, "a"));
    mkdirSync(join(dir, "b"));
    mkdirSync(join(dir, "c"));
    writeFileSync(join(dir, "a/clip.png"), aBytes);
    writeFileSync(join(dir, "b/clip.png"), bBytes);
    writeFileSync(join(dir, "c/cached.png"), cachedBytes);
    writeFileSync(
      join(dir, "index.html"),
      `<!doctype html><html><body><div data-composition-id="main" data-width="1920" data-height="1080" data-duration="1"><img src="a/clip.png"><img src="b/clip.png"><img src="c/cached.png"></div></body></html>`,
    );

    const server = await startMockCloudServer({
      cachedHeadSizes: { "/cached/c.png": cachedBytes.byteLength },
    });
    const cacheFile = join(parent, "cache.json");
    const cachedSha = createHash("sha256").update(cachedBytes).digest("hex");
    writeFileSync(
      cacheFile,
      JSON.stringify({
        [`${server.baseUrl} ${cachedSha} as-is`]: {
          asset_id: "asst_cached",
          url: `${server.baseUrl}/cached/c.png`,
          size_bytes: cachedBytes.byteLength,
        },
      }),
    );
    offloadOverride.zipBudgetBytes = 0;
    offloadOverride.cachePath = cacheFile;
    vi.stubEnv("HEYGEN_API_URL", server.baseUrl);

    try {
      const stderrLines = await runJsonRender([dir, "--json", "--no-wait"]);
      const { raw, events } = parseProgressLines(stderrLines);

      expect(raw.length).toBeGreaterThanOrEqual(3);
      for (const line of raw) {
        expect(line.startsWith('{"event":"upload_progress"')).toBe(true);
      }

      const offloadEvents = events.filter((e) => e.phase === "offload");
      const archiveEvents = events.filter((e) => e.phase === "archive");
      expect(offloadEvents.length).toBeGreaterThanOrEqual(2);
      expect(archiveEvents.length).toBeGreaterThanOrEqual(1);

      const byUploadId = new Map<string, EmittedProgress[]>();
      for (const ev of events) {
        expect(typeof ev.upload_id).toBe("string");
        const list = byUploadId.get(ev.upload_id!) ?? [];
        list.push(ev);
        byUploadId.set(ev.upload_id!, list);
      }

      // Duplicate basenames get distinct stable upload_ids and preserve legacy basename in `file`.
      expect(byUploadId.has("offload:a/clip.png")).toBe(true);
      expect(byUploadId.has("offload:b/clip.png")).toBe(true);
      expect(byUploadId.has("offload:c/cached.png")).toBe(false);
      expect(byUploadId.has("archive:demo-proj.zip")).toBe(true);

      const aTerminal = byUploadId.get("offload:a/clip.png")!.at(-1)!;
      const bTerminal = byUploadId.get("offload:b/clip.png")!.at(-1)!;
      const zipTerminal = byUploadId.get("archive:demo-proj.zip")!.at(-1)!;

      expect(aTerminal).toEqual({
        event: "upload_progress",
        file: "clip.png",
        attempt: 1,
        percent: 100,
        sent_bytes: aBytes.byteLength,
        total_bytes: aBytes.byteLength,
        upload_id: "offload:a/clip.png",
        path: "a/clip.png",
        phase: "offload",
      });
      expect(bTerminal).toEqual({
        event: "upload_progress",
        file: "clip.png",
        attempt: 1,
        percent: 100,
        sent_bytes: bBytes.byteLength,
        total_bytes: bBytes.byteLength,
        upload_id: "offload:b/clip.png",
        path: "b/clip.png",
        phase: "offload",
      });

      // Offload events omit job_total_bytes while the zip size is not yet known.
      for (const ev of offloadEvents) {
        expect(ev.job_total_bytes).toBeUndefined();
      }

      // Archive events carry the exact job_total_bytes (uploaded offloads + zip, excluding cached).
      const expectedJobTotal = aBytes.byteLength + bBytes.byteLength + zipTerminal.total_bytes;
      expect(zipTerminal.total_bytes).toBeGreaterThan(0);
      expect(zipTerminal).toEqual({
        event: "upload_progress",
        file: "demo-proj.zip",
        attempt: 1,
        percent: 100,
        sent_bytes: zipTerminal.total_bytes,
        total_bytes: zipTerminal.total_bytes,
        upload_id: "archive:demo-proj.zip",
        path: "demo-proj.zip",
        phase: "archive",
        job_total_bytes: expectedJobTotal,
      });

      // Sum of terminal sent_bytes across all distinct upload_ids matches job_total_bytes exactly.
      const sumTerminalSent = [...byUploadId.values()].reduce(
        (sum, list) => sum + list.at(-1)!.sent_bytes,
        0,
      );
      expect(sumTerminalSent).toBe(zipTerminal.job_total_bytes);
    } finally {
      await server.close();
    }
  });

  it.each(["memory", "disk"])(
    "keeps progress stable when retrying a zip from %s",
    async (source) => {
      if (source === "disk") {
        // The staged size forces a file-backed upload, but the sparse data compresses to a small PUT.
        const data = join(dir, "data.bin");
        writeFileSync(data, "");
        truncateSync(data, 190 * 1024 * 1024);
        for (const key of ["TMPDIR", "TMP", "TEMP"]) vi.stubEnv(key, parent);
      }
      writeFileSync(
        join(dir, "index.html"),
        `<!doctype html><html><body><div data-composition-id="main" data-width="1920" data-height="1080" data-duration="1"></div></body></html>`,
      );

      const server = await startMockCloudServer({ failFirstPut: true });
      vi.stubEnv("HEYGEN_API_URL", server.baseUrl);

      try {
        const stderrLines = await runJsonRender([dir, "--json", "--no-wait"]);
        const { events } = parseProgressLines(stderrLines);

        expect(events.length).toBeGreaterThanOrEqual(2);
        const retryStart = events.find((e) => e.attempt === 2 && e.percent === 0);
        const terminal = events.at(-1)!;

        expect(readdirSync(parent).filter((name) => name.startsWith("hf-cloud-"))).toEqual([]);
        expect(retryStart).toBeDefined();
        expect(retryStart!.sent_bytes).toBe(0);
        expect(retryStart!.upload_id).toBe("archive:demo-proj.zip");
        expect(retryStart!.path).toBe("demo-proj.zip");
        expect(retryStart!.phase).toBe("archive");
        expect(retryStart!.job_total_bytes).toBe(retryStart!.total_bytes);

        expect(terminal).toEqual({
          event: "upload_progress",
          file: "demo-proj.zip",
          attempt: 2,
          percent: 100,
          sent_bytes: terminal.total_bytes,
          total_bytes: terminal.total_bytes,
          upload_id: "archive:demo-proj.zip",
          path: "demo-proj.zip",
          phase: "archive",
          job_total_bytes: terminal.total_bytes,
        });
      } finally {
        await server.close();
      }
    },
    60_000,
  );
});

describe("reportUploadProgress", () => {
  it("supports offload, archive, and default upload phases while preserving legacy wire fields", () => {
    const lines: string[] = [];
    vi.spyOn(console, "error").mockImplementation((line: unknown) => void lines.push(String(line)));

    const generic = reportUploadProgress({ file: "direct.bin", path: "dir/direct.bin" }, true);
    generic({ phase: "upload", percent: 50, sentBytes: 500, totalBytes: 1000, attempt: 1 });
    generic({ phase: "upload", percent: 100, sentBytes: 1000, totalBytes: 1000, attempt: 1 });

    expect(lines).toHaveLength(2);
    expect(lines[0]!.startsWith('{"event":"upload_progress"')).toBe(true);
    expect(JSON.parse(lines[0]!)).toEqual({
      event: "upload_progress",
      file: "direct.bin",
      attempt: 1,
      percent: 50,
      sent_bytes: 500,
      total_bytes: 1000,
      upload_id: "upload:dir/direct.bin",
      path: "dir/direct.bin",
      phase: "upload",
    });
    expect(JSON.parse(lines[1]!)).toEqual({
      event: "upload_progress",
      file: "direct.bin",
      attempt: 1,
      percent: 100,
      sent_bytes: 1000,
      total_bytes: 1000,
      upload_id: "upload:dir/direct.bin",
      path: "dir/direct.bin",
      phase: "upload",
    });
  });
});
