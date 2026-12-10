import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { MAX_PORT_SCAN } from "../server/portUtils.js";
import { endTurn, historyDeps, withOwner, writeTurn, type Turn } from "./historyOwner.js";

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function listenOn(port: number): Promise<Server | null> {
  return new Promise((resolveListen) => {
    const server = createServer((socket) => socket.destroy());
    server.once("error", () => resolveListen(null));
    server.listen(port, "127.0.0.1", () => resolveListen(server));
  });
}

async function listenerInScanRange(): Promise<{ connections: () => number }> {
  for (let port = 3002; port < 3002 + MAX_PORT_SCAN; port++) {
    const server = await listenOn(port);
    if (!server) continue;
    let count = 0;
    server.on("connection", () => count++);
    onTestFinished(() => new Promise<void>((done) => server.close(() => done())));
    return { connections: () => count };
  }
  throw new Error("no free port in the preview scan range");
}

async function openHistory(): Promise<string> {
  const dir = tempDir("hf-history-owner-");
  writeFileSync(join(dir, "index.html"), "A");
  historyDeps.historyRoot = tempDir("hf-history-owner-root-");
  return withOwner(dir, async (owner) => owner.via);
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("preview discovery for history", () => {
  it("HYPERFRAMES_NO_PREVIEW_DISCOVERY=1 opens history directly without probing a port", async () => {
    const listener = await listenerInScanRange();
    vi.stubEnv("HYPERFRAMES_NO_PREVIEW_DISCOVERY", "1");

    expect(await openHistory()).toBe("direct");
    expect(listener.connections()).toBe(0);
  });

  it("without it, opening history probes the preview ports", async () => {
    const listener = await listenerInScanRange();
    vi.stubEnv("HYPERFRAMES_NO_PREVIEW_DISCOVERY", undefined);

    expect(await openHistory()).toBe("direct");
    expect(listener.connections()).toBeGreaterThan(0);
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
