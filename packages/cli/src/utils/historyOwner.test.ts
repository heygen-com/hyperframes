import { chmodSync, cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  PREVIEW_NONCE_HEADER,
  previewProof,
  STUDIO_KEY_HEADER,
  studioClientKey,
  studioLinkCodeState,
} from "@hyperframes/core/preview-proof";
import {
  HistoryBusyError,
  openProjectHistory,
  recordedHistoryDir,
} from "@hyperframes/studio-server/history";
import * as historyEngine from "@hyperframes/studio-server/history";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  endTurn,
  historyDeps,
  withOwner,
  withReader,
  writeTurn,
  type Reader,
  type Turn,
} from "./historyOwner.js";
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

function historyProject(): string {
  const dir = tempDir("hf-history-owner-");
  writeFileSync(join(dir, "index.html"), "A");
  historyDeps.historyRoot = tempDir("hf-history-owner-root-");
  return dir;
}

async function openHistory(): Promise<string> {
  return withOwner(historyProject(), async (owner) => owner.via);
}

afterEach(() => {
  vi.unstubAllEnvs();
  vi.mocked(findPreviewServerForProject).mockClear();
});

it("opens the history of a project whose index.html was emptied, so it can be brought back", async () => {
  vi.stubEnv("HYPERFRAMES_NO_PREVIEW_DISCOVERY", "1");
  const dir = historyProject();
  writeFileSync(join(dir, "index.html"), "");
  expect(await withOwner(dir, async (_owner, _turn, projectDir) => projectDir)).toBe(dir);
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

describe("saved history", () => {
  const original = { ...historyDeps };
  afterEach(() => Object.assign(historyDeps, original));

  it.each(["EDQUOT", "ENOSPC"])(
    "warns and reads saved history once when owner open fails with %s",
    async (code) => {
      const dir = historyProject();
      await withOwner(dir, async () => {});
      writeFileSync(join(dir, "index.html"), "Retitled");
      const saved = await withOwner(dir, (owner) => owner.list());
      expect(saved).toHaveLength(1);

      const open = vi
        .spyOn(historyEngine, "openProjectHistory")
        .mockRejectedValueOnce(Object.assign(new Error(code), { code, syscall: "write" }));
      const warning = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        const read = vi.fn(async (reader: Reader) => reader.list());
        const entries = await withReader(dir, read);
        expect(read).toHaveBeenCalledTimes(1);
        expect(entries).toEqual(saved);
        expect(warning).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/could not write/i));
      } finally {
        warning.mockRestore();
        open.mockRestore();
      }
    },
  );
});

async function recordingPreview(proves = true) {
  const paths: string[] = [];
  const codes: (string | undefined)[] = [];
  const server = createHttpServer((request, response) => {
    paths.push(request.url ?? "");
    response.setHeader("content-type", "application/json");
    if (request.url !== "/__hyperframes_config") {
      const code = request.headers[STUDIO_KEY_HEADER];
      codes.push(typeof code === "string" ? code : undefined);
      return response.end(JSON.stringify({ entries: [], entry: null }));
    }
    const { localAddress = "", localPort = 0 } = request.socket;
    const config = { projectName: "p" };
    const nonce = request.headers[PREVIEW_NONCE_HEADER];
    const proof = proves && previewProof(nonce, { address: localAddress, port: localPort }, config);
    response.end(JSON.stringify({ ...config, ...(proof && { proof }) }));
  });
  await new Promise<void>((listening) => server.listen(0, "127.0.0.1", () => listening()));
  onTestFinished(() => new Promise<void>((done) => server.close(() => done())));
  const port = (server.address() as AddressInfo).port;
  return { port, paths, codes, url: `http://127.0.0.1:${port}/api/projects/p/history` };
}

describe("a preview its history lock names", () => {
  const original = { ...historyDeps };
  afterEach(() => Object.assign(historyDeps, original));

  async function heldByThisProcess(ownerUrl: string): Promise<string> {
    const dir = tempDir("hf-history-owner-");
    writeFileSync(join(dir, "index.html"), "A");
    historyDeps.historyRoot = tempDir("hf-history-owner-root-");
    historyDeps.ownerWaitMs = 0;
    const history = await openProjectHistory({
      projectDir: dir,
      historyRoot: historyDeps.historyRoot,
      ownerUrl,
    });
    onTestFinished(() => history.close());
    return dir;
  }

  async function heldBy(pid: number, start: string | null, url: string): Promise<string> {
    const dir = tempDir("hf-history-owner-");
    writeFileSync(join(dir, "index.html"), "A");
    historyDeps.historyRoot = tempDir("hf-history-owner-root-");
    await withOwner(dir, async () => {});
    const home = (await recordedHistoryDir(dir, historyDeps.historyRoot)) ?? "";
    writeFileSync(join(home, "owner.pid"), String(pid));
    if (start) writeFileSync(join(home, "owner.pid.start"), `${pid}\n${start}`);
    writeFileSync(join(home, "owner-url.json"), JSON.stringify({ pid, url }));
    vi.mocked(findPreviewServerForProject).mockClear();
    return dir;
  }

  it("is reached at the url it recorded, without a port scan", async () => {
    const preview = await recordingPreview();
    const dir = await heldByThisProcess(preview.url);

    const start = Date.now();
    const via = await withOwner(dir, async (owner) => (await owner.list(), owner.via));

    expect(via).toBe("preview");
    expect(preview.paths).toContain("/api/projects/p/history");
    expect(preview.codes.length).toBe(2);
    const key = studioClientKey()!;
    for (const code of preview.codes) {
      expect(studioLinkCodeState(code, key, start)).toBe("valid");
      expect(studioLinkCodeState(code, key, Date.now() + 30_000)).toBe("expired");
    }
    expect(findPreviewServerForProject).not.toHaveBeenCalled();
  });

  it.each([
    ["does not prove itself", false, "http://127.0.0.1", ["/__hyperframes_config"]],
    ["is not on loopback", true, "http://0.0.0.0", []],
    ["is not plain http", true, "https://127.0.0.1", []],
    ["does not name a url", true, "http://[", []],
  ])("is passed over for the port scan when it %s", async (_case, proves, origin, asked) => {
    const preview = await recordingPreview(proves);
    const dir = await heldByThisProcess(`${origin}:${preview.port}/api/projects/p/history`);

    await expect(withOwner(dir, async () => {})).rejects.toThrow(HistoryBusyError);

    expect(preview.paths).toEqual(asked);
    expect(findPreviewServerForProject).toHaveBeenCalled();
  });

  it("is passed over for the port scan when nothing answers at its url", async () => {
    const closed = createHttpServer();
    await new Promise<void>((listening) => closed.listen(0, "127.0.0.1", () => listening()));
    const { port } = closed.address() as AddressInfo;
    await new Promise<void>((done) => closed.close(() => done()));
    const dir = await heldByThisProcess(`http://127.0.0.1:${port}/api/projects/p/history`);

    await expect(withOwner(dir, async () => {})).rejects.toThrow(HistoryBusyError);

    expect(findPreviewServerForProject).toHaveBeenCalled();
  });

  it.skipIf(process.platform === "win32")(
    "leaves a lock it cannot read to the port scan",
    async () => {
      const preview = await recordingPreview();
      const dir = await heldBy(2147483646, null, preview.url);
      const home = (await recordedHistoryDir(dir, historyDeps.historyRoot)) ?? "";
      chmodSync(join(home, "owner.pid"), 0);
      historyDeps.findServer = async () => ({ port: preview.port, projectName: "p" }) as never;

      expect(await withOwner(dir, async (owner) => owner.via)).toBe("preview");
    },
  );

  it("is not looked up while preview discovery is off", async () => {
    vi.stubEnv("HYPERFRAMES_NO_PREVIEW_DISCOVERY", "1");
    const preview = await recordingPreview();
    const dir = await heldByThisProcess(preview.url);

    await expect(withOwner(dir, async () => {})).rejects.toThrow(HistoryBusyError);

    expect(preview.paths).toEqual([]);
  });

  it.each([
    ["a pid no process has", 2147483646, null],
    ...(process.platform === "win32"
      ? []
      : [
          [
            "a live pid whose start is not the recorded one",
            process.ppid,
            "Thu Jan  1 00:00:00 1970",
          ],
        ]),
  ] as Array<[string, number, string | null]>)(
    "is passed over for the port scan when the lock names %s",
    async (_case, pid, start) => {
      const preview = await recordingPreview();
      const dir = await heldBy(pid, start, preview.url);

      expect(await withOwner(dir, async (owner) => owner.via)).toBe("direct");

      expect(preview.paths).toEqual([]);
      expect(findPreviewServerForProject).toHaveBeenCalled();
    },
  );
});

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
