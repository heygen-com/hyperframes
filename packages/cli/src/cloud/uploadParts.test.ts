import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HyperframesApiError } from "./_gen/client.js";
import type { HyperframesCloudClient } from "./_gen/client.js";
import { putTimings, uploadAssetViaDirectUpload, type UploadProgressEvent } from "./upload.js";

const MIB = 1024 * 1024;
const PART = 4 * MIB;
const RATE_BYTES_PER_MS = 8 * 1024;

let dir: string;
let server: Server;
let base: string;
let received: Map<number, number>;
let puts: number[];
let cutAfterMs: number | undefined;
let cutOnce: Set<number>;
let throttle: boolean;
let onPutStart: ((part: number, uploadId: string) => void) | undefined;
let holdPut: ((part: number, uploadId: string) => Promise<void> | undefined) | undefined;
let abortedParts: number[];
const saved = { ...putTimings };

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "hf-parts-"));
  process.env["HYPERFRAMES_CONFIG_DIR"] = join(dir, "config");
  Object.assign(putTimings, { stallMs: 5000, backoffMs: 5, progressMs: 50, sampleMs: 50 });
  received = new Map();
  puts = [];
  cutAfterMs = undefined;
  cutOnce = new Set();
  throttle = false;
  onPutStart = undefined;
  holdPut = undefined;
  abortedParts = [];
  server = createServer((req, res) => {
    const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
    const part = Number(parsed.pathname.split("/").pop()) || 0;
    const uploadId = parsed.searchParams.get("u") ?? "";
    puts.push(part);
    onPutStart?.(part, uploadId);
    const cutAt = cutOnce.delete(part) ? 100 : cutAfterMs;
    const paced = throttle || cutAt !== undefined;
    let size = 0;
    let ended = false;
    let serverCut = false;
    const startedAt = Date.now();
    req.on("error", () => undefined);
    req.on("close", () => {
      if (!ended && !serverCut) abortedParts.push(part);
    });
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (!paced) return;
      req.pause();
      setTimeout(
        () => {
          if (cutAt !== undefined && Date.now() - startedAt >= cutAt) {
            serverCut = true;
            req.socket.destroy();
          } else req.resume();
        },
        Math.ceil(chunk.length / RATE_BYTES_PER_MS),
      );
    });
    req.on("end", () => {
      ended = true;
      const finish = () => {
        if (res.destroyed) return;
        received.set(part, size);
        res.writeHead(200, { etag: `"e${part}"` }).end();
      };
      const gate = holdPut?.(part, uploadId);
      if (gate) void gate.then(finish);
      else finish();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(() => {
  Object.assign(putTimings, saved);
  delete process.env["HYPERFRAMES_CONFIG_DIR"];
  server.closeAllConnections();
  server.close();
  rmSync(dir, { recursive: true, force: true });
});

function bigFile(bytes: number): { path: string; size: number } {
  const path = join(dir, "big.mp4");
  writeFileSync(path, Buffer.alloc(bytes, 7));
  return { path, size: bytes };
}

function cloud(
  over: { multipart?: boolean; held?: { part_number: number; size_bytes: number }[] } = {},
) {
  const complete = vi.fn(async (_args: unknown) => ({
    asset_id: "a1",
    url: "u",
    mime_type: "video/mp4",
    size_bytes: 1,
    status: "processing" as const,
  }));
  const client = {
    createAssetUpload: vi.fn(async (_args?: unknown) => ({
      asset_id: "a1",
      upload_url: `${base}/single`,
      upload_headers: {},
      expires_in_seconds: 60,
      max_bytes: 1,
      status: "pending_upload" as const,
      ...(over.multipart === false
        ? {}
        : { multipart: { multipart_upload_id: "mp1", part_size_bytes: PART, part_count: 5 } }),
    })),
    getAssetUploadPartUrls: vi.fn(
      async (args: { body: { multipart_upload_id: string; part_numbers: number[] } }) => ({
        expires_in_seconds: 60,
        parts: args.body.part_numbers.map((n) => ({
          part_number: n,
          upload_url: `${base}/part/${n}?u=${args.body.multipart_upload_id}`,
        })),
      }),
    ),
    listAssetUploadParts: vi.fn(async (_args?: unknown) => ({
      parts: (over.held ?? []).map((p) => ({ ...p, etag: `"e${p.part_number}"` })),
    })),
    completeAssetUpload: complete,
  };
  return { client: client as unknown as HyperframesCloudClient, mocks: client, complete };
}

const FILE_BYTES = 17 * MIB;

describe("a big file goes up in parts", () => {
  it("delivers a file a link cannot finish before the cut, because each part finishes alone", async () => {
    cutAfterMs = 1200;
    const { client, complete } = cloud();

    await uploadAssetViaDirectUpload({
      client,
      ...bigFile(FILE_BYTES),
      filename: "big.mp4",
      contentType: "video/mp4",
    });

    expect([...received.keys()].sort()).toEqual([1, 2, 3, 4, 5]);
    const body = (
      complete.mock.calls[0]![0] as { body: { multipart_upload_id: string; parts: unknown[] } }
    ).body;
    expect(body.multipart_upload_id).toBe("mp1");
    expect(body.parts).toEqual([1, 2, 3, 4, 5].map((n) => ({ part_number: n, etag: `"e${n}"` })));
  }, 30_000);

  it("the same link cannot deliver the file in one PUT", async () => {
    cutAfterMs = 1200;
    const { client } = cloud({ multipart: false });

    await expect(
      uploadAssetViaDirectUpload({
        client,
        ...bigFile(FILE_BYTES),
        filename: "big.mp4",
        contentType: "video/mp4",
      }),
    ).rejects.toThrow(/cut at .* on two tries in a row/);
  }, 30_000);

  it("sends again only the part that was cut, from its own start", async () => {
    cutOnce.add(3);
    let releaseSibling!: () => void;
    const siblingGate = new Promise<void>((resolve) => {
      releaseSibling = resolve;
    });
    let siblingHeld = false;
    let siblingLiveDuringRetry = false;
    holdPut = (part) => {
      if (part !== 2 || siblingHeld) return undefined;
      siblingHeld = true;
      return siblingGate;
    };
    onPutStart = (part) => {
      if (part === 3 && puts.filter((n) => n === 3).length === 2) {
        siblingLiveDuringRetry = siblingHeld && !received.has(2);
        releaseSibling();
      }
    };
    const { client } = cloud();

    try {
      await uploadAssetViaDirectUpload({
        client,
        ...bigFile(FILE_BYTES),
        filename: "big.mp4",
        contentType: "video/mp4",
      });
    } finally {
      releaseSibling();
    }

    expect(siblingLiveDuringRetry).toBe(true);
    expect(abortedParts).not.toContain(2);
    expect(puts.filter((n) => n === 3)).toHaveLength(2);
    expect(puts.filter((n) => n !== 3)).toHaveLength(4);
    expect(received.get(2)).toBe(PART);
    expect(received.get(3)).toBe(PART);
  }, 30_000);

  it("resumes after a restart: parts the cloud holds are not sent again", async () => {
    const held = [
      { part_number: 1, size_bytes: PART },
      { part_number: 2, size_bytes: PART },
    ];
    const first = cloud({ held });
    first.complete.mockRejectedValue(new Error("the CLI was closed before complete"));
    const file = bigFile(FILE_BYTES);
    await expect(
      uploadAssetViaDirectUpload({
        client: first.client,
        ...file,
        filename: "big.mp4",
        contentType: "video/mp4",
      }),
    ).rejects.toThrow();
    puts.length = 0;
    received.clear();
    const second = cloud({ held });

    await uploadAssetViaDirectUpload({
      client: second.client,
      ...file,
      filename: "big.mp4",
      contentType: "video/mp4",
    });

    expect([...puts].sort()).toEqual([3, 4, 5]);
    expect(second.mocks.createAssetUpload).not.toHaveBeenCalled();
  }, 30_000);

  it("forgets the saved plan when the cloud refuses the file, and keeps it when complete only failed", async () => {
    const file = bigFile(FILE_BYTES);
    const upload = (client: HyperframesCloudClient) =>
      uploadAssetViaDirectUpload({
        client,
        ...file,
        filename: "big.mp4",
        contentType: "video/mp4",
      });

    const refused = cloud();
    refused.complete.mockRejectedValue(
      new HyperframesApiError({ status: 400, code: "invalid_parameter", message: "bad type" }),
    );
    await expect(upload(refused.client)).rejects.toThrow(/bad type/);
    const afterRefusal = cloud();
    await upload(afterRefusal.client);
    expect(afterRefusal.mocks.createAssetUpload).toHaveBeenCalledTimes(1);

    const failed = cloud();
    failed.complete.mockRejectedValue(
      new HyperframesApiError({ status: 503, message: "try again later" }),
    );
    await expect(upload(failed.client)).rejects.toThrow(/try again later/);
    const afterFailure = cloud();
    await upload(afterFailure.client);
    expect(afterFailure.mocks.createAssetUpload).not.toHaveBeenCalled();
  }, 60_000);

  // Two renders of projects sharing one video, started together: the second picked up the first's saved upload while
  // it was live, and the first to complete closed it for the other.
  it("two parallel sends of one file each finish on their own upload", async () => {
    const open = new Set<string>();
    let made = 0;
    let firstHeld = false;
    let firstLiveWhenSecondCreated = false;
    let markFirstInFlight!: () => void;
    const firstInFlight = new Promise<void>((resolve) => {
      markFirstInFlight = resolve;
    });
    let releaseFirst!: () => void;
    const secondStarted = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    holdPut = (_part, uploadId) => {
      if (uploadId !== "mp1" || firstHeld) return undefined;
      firstHeld = true;
      markFirstInFlight();
      return secondStarted;
    };
    const closed = () =>
      new HyperframesApiError({ status: 400, code: "invalid_parameter", message: "upload closed" });
    const live = (id: string) => {
      if (!open.has(id)) throw closed();
    };
    const shared = cloud();
    shared.mocks.createAssetUpload.mockImplementation(async () => {
      const id = `mp${++made}`;
      open.add(id);
      return {
        asset_id: `a${made}`,
        upload_url: `${base}/single`,
        upload_headers: {},
        expires_in_seconds: 60,
        max_bytes: 1,
        status: "pending_upload" as const,
        multipart: { multipart_upload_id: id, part_size_bytes: PART, part_count: 5 },
      };
    });
    shared.mocks.listAssetUploadParts.mockImplementation(async (args?: unknown) => {
      live((args as { multipart_upload_id: string }).multipart_upload_id);
      return { parts: [] };
    });
    const mint = shared.mocks.getAssetUploadPartUrls.getMockImplementation()!;
    shared.mocks.getAssetUploadPartUrls.mockImplementation(async (args) => {
      live(args.body.multipart_upload_id);
      return mint(args);
    });
    shared.complete.mockImplementation(async (args: unknown) => {
      const id = (args as { body: { multipart_upload_id: string } }).body.multipart_upload_id;
      live(id);
      open.delete(id);
      return {
        asset_id: "a",
        url: "u",
        mime_type: "video/mp4",
        size_bytes: 1,
        status: "processing" as const,
      };
    });
    const secondClient = {
      ...shared.mocks,
      createAssetUpload: async (args?: unknown) => {
        firstLiveWhenSecondCreated = open.has("mp1");
        releaseFirst();
        return shared.mocks.createAssetUpload(args);
      },
      listAssetUploadParts: async (args?: unknown) => {
        releaseFirst();
        return shared.mocks.listAssetUploadParts(args);
      },
    } as unknown as HyperframesCloudClient;
    const file = bigFile(FILE_BYTES);
    const send = (client: HyperframesCloudClient) =>
      uploadAssetViaDirectUpload({
        client,
        ...file,
        filename: "big.mp4",
        contentType: "video/mp4",
      });

    try {
      const first = send(shared.client);
      await Promise.race([firstInFlight, first]);
      const second = send(secondClient);

      await expect(Promise.all([first, second])).resolves.toHaveLength(2);
      expect(firstLiveWhenSecondCreated).toBe(true);
      expect(shared.mocks.createAssetUpload).toHaveBeenCalledTimes(2);
      expect(puts).toHaveLength(10);
    } finally {
      releaseFirst();
    }
  }, 60_000);

  it("reports bytes from the parts done plus the live ones", async () => {
    throttle = true;
    const events: UploadProgressEvent[] = [];
    const { client } = cloud();

    await uploadAssetViaDirectUpload({
      client,
      ...bigFile(FILE_BYTES),
      filename: "big.mp4",
      contentType: "video/mp4",
      onProgress: (e) => events.push(e),
    });

    const sent = events.flatMap((e) =>
      e.phase === "upload" && e.sentBytes !== undefined ? [e.sentBytes] : [],
    );
    expect(sent.length).toBeGreaterThan(2);
    expect(Math.max(...sent)).toBeGreaterThan(PART);
    const uploadEvents = events.filter((e) => e.phase === "upload");
    expect(uploadEvents.at(-1)).toEqual({
      phase: "upload",
      percent: 100,
      sentBytes: FILE_BYTES,
      totalBytes: FILE_BYTES,
      attempt: 1,
    });
  }, 30_000);
});

describe("files and servers that keep the single PUT", () => {
  it("a small file never asks for parts", async () => {
    const { client, mocks } = cloud({ multipart: false });
    await uploadAssetViaDirectUpload({
      client,
      ...bigFile(2 * MIB),
      filename: "s.mp4",
      contentType: "video/mp4",
    });
    expect((mocks.createAssetUpload.mock.calls[0]![0] as { body: object }).body).not.toHaveProperty(
      "multipart",
    );
    expect(puts).toEqual([0]);
  });

  it("a server that answers without a plan gets the single PUT", async () => {
    const { client, mocks } = cloud({ multipart: false });
    await uploadAssetViaDirectUpload({
      client,
      ...bigFile(FILE_BYTES),
      filename: "b.mp4",
      contentType: "video/mp4",
    });
    expect(mocks.getAssetUploadPartUrls).not.toHaveBeenCalled();
    expect(received.get(0)).toBe(FILE_BYTES);
  }, 30_000);

  it("a server that refuses the unknown field is asked again without it", async () => {
    const { client, mocks } = cloud({ multipart: false });
    mocks.createAssetUpload.mockRejectedValueOnce(
      new HyperframesApiError({ status: 422, code: "invalid_parameter", message: "extra field" }),
    );
    await uploadAssetViaDirectUpload({
      client,
      ...bigFile(FILE_BYTES),
      filename: "b.mp4",
      contentType: "video/mp4",
    });
    expect(mocks.createAssetUpload).toHaveBeenCalledTimes(2);
  }, 30_000);
});
