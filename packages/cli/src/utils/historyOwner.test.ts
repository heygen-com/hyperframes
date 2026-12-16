import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { endTurn, historyDeps, withOwner, writeTurn, type Turn } from "./historyOwner.js";
import { findPreviewServerForProject } from "./studioSelectionClient.js";

// The scan itself is stood in for: a real listener on the preview ports also hears every other test that scans them.
vi.mock("./studioSelectionClient.js", async (real) => ({
  ...(await real<typeof import("./studioSelectionClient.js")>()),
  findPreviewServerForProject: vi.fn(async () => null),
}));

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function openHistory(): Promise<string> {
  const dir = tempDir("hf-history-owner-");
  writeFileSync(join(dir, "index.html"), "A");
  historyDeps.historyRoot = tempDir("hf-history-owner-root-");
  return withOwner(dir, async (owner) => owner.via);
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.mocked(findPreviewServerForProject).mockClear();
});

describe("preview discovery for history", () => {
  it("HYPERFRAMES_NO_PREVIEW_DISCOVERY=1 opens history directly without probing a port", async () => {
    vi.stubEnv("HYPERFRAMES_NO_PREVIEW_DISCOVERY", "1");

    expect(await openHistory()).toBe("direct");
    expect(findPreviewServerForProject).not.toHaveBeenCalled();
  });

  it("without it, opening history probes the preview ports", async () => {
    vi.stubEnv("HYPERFRAMES_NO_PREVIEW_DISCOVERY", undefined);

    expect(await openHistory()).toBe("direct");
    expect(findPreviewServerForProject).toHaveBeenCalled();
  });
});

async function recordingPreview(): Promise<{ port: number; paths: string[] }> {
  const paths: string[] = [];
  const server = createHttpServer((request, response) => {
    paths.push(request.url ?? "");
    response.setHeader("content-type", "application/json");
    response.end(JSON.stringify({ entries: [], entry: null }));
  });
  await new Promise<void>((listening) => server.listen(0, "127.0.0.1", () => listening()));
  onTestFinished(() => new Promise<void>((done) => server.close(() => done())));
  return { port: (server.address() as AddressInfo).port, paths };
}

describe("a preview that takes the history probe and never answers", () => {
  const original = { ...historyDeps };
  afterEach(() => Object.assign(historyDeps, original));

  it("is passed over for the direct history, so a render is not held", async () => {
    const server = createHttpServer(() => {});
    await new Promise<void>((listening) => server.listen(0, "127.0.0.1", () => listening()));
    onTestFinished(() => {
      server.closeAllConnections();
      return new Promise<void>((done) => server.close(() => done()));
    });
    const port = (server.address() as AddressInfo).port;
    historyDeps.findServer = async () => ({ port, projectName: "p" }) as never;
    historyDeps.previewAnswerMs = 100;

    expect(await openHistory()).toBe("direct");
  });

  it("is passed over when it refuses the key this CLI sends", async () => {
    const server = createHttpServer((_request, response) => {
      response.statusCode = 401;
      response.end("{}");
    });
    await new Promise<void>((listening) => server.listen(0, "127.0.0.1", () => listening()));
    onTestFinished(() => new Promise<void>((done) => server.close(() => done())));
    const port = (server.address() as AddressInfo).port;
    historyDeps.findServer = async () => ({ port, projectName: "p" }) as never;

    expect(await openHistory()).toBe("direct");
  });
});

/** A project whose history this machine keeps, with a turn open in it. */
async function projectWithMarker(id: string): Promise<string> {
  const dir = tempDir("hf-history-marker-");
  writeFileSync(join(dir, "index.html"), "A");
  const findServer = historyDeps.findServer;
  historyDeps.findServer = async () => null;
  try {
    await withOwner(dir, async () => {});
  } finally {
    historyDeps.findServer = findServer;
  }
  const marker = { via: "preview", id, who: { kind: "agent", name: "Agent" }, label: "Edit" };
  await writeTurn(dir, { ...marker, startedAt: 1, lastWriteAt: 2, parts: [] } as Turn);
  return dir;
}

describe("history turn markers from the project folder", () => {
  const original = historyDeps.findServer;
  afterEach(() => {
    historyDeps.findServer = original;
  });

  it.each(["../../files/index.html", "%2e%2e/%2e%2e/files", "x?y", "x#y"])(
    "refuses a marker whose id is %s",
    async (id) => {
      const preview = await recordingPreview();
      historyDeps.findServer = async () => ({ port: preview.port, projectName: "p" }) as never;

      expect(await withOwner(await projectWithMarker(id), async (_owner, turn) => turn)).toBeNull();
    },
  );

  // fails without the fix: the turn was read from the folder, so one a folder came with, or a copy's, was believed.
  it("believes only a turn this machine's history keeps for this very folder", async () => {
    historyDeps.historyRoot = tempDir("hf-history-owner-root-");
    const id = "7f3c2a1e-0b4d-4c8e-9a6f-2d1b3c4e5f63";
    const dir = await projectWithMarker(id);
    const shipped = await projectWithMarker("7f3c2a1e-0b4d-4c8e-9a6f-2d1b3c4e5f64");
    await writeTurn(shipped, null);
    const turn = { via: "direct", id, who: { kind: "agent", name: "Agent" }, label: "Edit" };
    const marker = { ...turn, startedAt: 1, lastWriteAt: Date.now(), parts: [] };
    writeFileSync(join(shipped, ".hyperframes", "history-turn.json"), JSON.stringify(marker));
    const preview = await recordingPreview();
    historyDeps.findServer = async () => ({ port: preview.port, projectName: "p" }) as never;
    const openTurn = (folder: string) => withOwner(folder, async (_owner, turn) => turn?.id);
    expect(await openTurn(dir)).toBe(id);
    expect(await openTurn(shipped)).toBeUndefined();

    const copy = tempDir("hf-history-marker-copy-");
    cpSync(dir, copy, { recursive: true });
    expect(await openTurn(copy)).toBeUndefined();

    const historyId = readFileSync(join(dir, ".hyperframes", "history-id"), "utf-8").trim();
    rmSync(join(historyDeps.historyRoot, historyId, "project.json"));
    expect(await openTurn(copy)).toBeUndefined();

    historyDeps.historyRoot = tempDir("hf-history-owner-other-root-");
    expect(await openTurn(dir)).toBeUndefined();
  });

  it("believes no turn in a copied folder, also once a direct open has taken the copy in", async () => {
    historyDeps.historyRoot = tempDir("hf-history-owner-root-");
    const dir = await projectWithMarker("7f3c2a1e-0b4d-4c8e-9a6f-2d1b3c4e5f65");
    const copy = tempDir("hf-history-marker-copy-");
    cpSync(dir, copy, { recursive: true });
    const historyId = readFileSync(join(dir, ".hyperframes", "history-id"), "utf-8").trim();
    rmSync(join(historyDeps.historyRoot, historyId, "project.json"));
    historyDeps.findServer = async () => null;
    const openTurn = (folder: string) => withOwner(folder, async (_owner, turn) => turn?.id);

    expect(await openTurn(copy)).toBeUndefined();
    expect(await openTurn(copy)).toBeUndefined();
  });

  it("sends a turn id only as one encoded path segment of its own close route", async () => {
    const preview = await recordingPreview();
    historyDeps.findServer = async () => ({ port: preview.port, projectName: "p" }) as never;
    const dir = await projectWithMarker("not-read");
    const turn: Turn = {
      via: "preview",
      id: "../../files/x?y#z",
      who: { kind: "agent", name: "Agent" },
      label: "Edit",
      startedAt: 1,
      lastWriteAt: 2,
      parts: [],
    };

    await withOwner(dir, (owner) => endTurn(owner, turn, dir));

    expect(preview.paths).toContain(
      "/api/projects/p/history/window/..%2F..%2Ffiles%2Fx%3Fy%23z/close",
    );
    expect(preview.paths.every((path) => path.startsWith("/api/projects/p/history"))).toBe(true);
  });
});
