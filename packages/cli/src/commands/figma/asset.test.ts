// @vitest-environment node
import { describe, expect, it, afterEach, vi } from "vitest";
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  gatherAssetRefs,
  runAssetImport,
  runAssetImportMany,
  type AssetImportDeps,
} from "./asset.js";
import { allocateId } from "../../media-use/lib/manifest.mjs";
import {
  FigmaClientError,
  appendRecord,
  freezeBytes,
  readManifest,
  updateRecord,
  type FigmaClient,
} from "@hyperframes/core/figma";

vi.mock(import("@hyperframes/core/figma"), async (original) => {
  const figma = await original();
  return {
    ...figma,
    freezeBytes: vi.fn(figma.freezeBytes),
    appendRecord: vi.fn(figma.appendRecord),
    updateRecord: vi.fn(figma.updateRecord),
  };
});

const dirs: string[] = [];
function scratch(): string {
  const d = mkdtempSync(join(tmpdir(), "hf-figma-asset-"));
  dirs.push(d);
  return d;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function fakeClient(overrides: Partial<FigmaClient> = {}): FigmaClient {
  const client: FigmaClient = {
    renderNode: () => Promise.resolve({ url: "https://cdn.example/a", ext: "png" }),
    renderNodes: () => Promise.resolve([]),
    imageFills: () => Promise.resolve(new Map()),
    variables: () => Promise.resolve({ variables: {}, variableCollections: {} }),
    styles: () => Promise.resolve([]),
    nodeTree: () => Promise.resolve({ id: "1:2", name: "n", type: "FRAME" }),
    fileVersion: () => Promise.resolve({ version: "7", lastModified: "2026-07-01" }),
    ...overrides,
  };
  // Default renderNodes delegates to renderNode (honoring any override) so
  // existing single-node tests keep controlling behavior via renderNode.
  if (!overrides.renderNodes) {
    client.renderNodes = (fileKey, nodeIds, opts) =>
      Promise.all(
        nodeIds.map((nodeId) =>
          client
            .renderNode({ fileKey, nodeId }, opts)
            .then((r) => ({ nodeId, url: r.url, ext: r.ext })),
        ),
      );
  }
  return client;
}

const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);

function deps(projectDir: string, overrides: Partial<AssetImportDeps> = {}): AssetImportDeps {
  return {
    projectDir,
    client: fakeClient(),
    download: () => Promise.resolve(PNG_BYTES),
    ...overrides,
  };
}

describe("runAssetImport", () => {
  it("freezes the render, appends a manifest record with provenance, returns a snippet", async () => {
    const dir = scratch();
    const out = await runAssetImport(
      "https://www.figma.com/design/FILEKEY/T?node-id=1-2",
      { format: "png" },
      deps(dir),
    );
    expect(out.record.provenance).toMatchObject({
      source: "figma",
      fileKey: "FILEKEY",
      nodeId: "1:2",
      version: "7",
      format: "png",
    });
    expect(out.snippet.html).toContain("<img");
    const frozen = readFileSync(join(dir, out.record.path));
    expect(Array.from(frozen)).toEqual(Array.from(PNG_BYTES));
    const manifest = readFileSync(join(dir, ".media", "manifest.jsonl"), "utf8");
    expect(manifest).toContain('"fileKey":"FILEKEY"');
  });

  it("keeps an unlisted project image and records only the new file", async () => {
    const dir = scratch();
    const images = join(dir, ".media", "images");
    mkdirSync(images, { recursive: true });
    writeFileSync(join(images, "image_001.png"), "original");
    const importPng = () => runAssetImport("FILEKEY:1-2", { format: "png", scale: 1 }, deps(dir));
    const { record, snippet } = await importPng();

    expect(readFileSync(join(images, "image_001.png"), "utf8")).toBe("original");
    expect(record.id).toBe("image_002");
    expect(record.path).toBe(".media/images/image_002.png");
    expect(snippet.html).toContain(record.path);
    expect(readFileSync(join(dir, record.path))).toEqual(Buffer.from(PNG_BYTES));
    expect(await importPng()).toMatchObject({ record, reused: true });
    expect(readManifest(dir)).toEqual([record]);
    expect(readdirSync(images).sort()).toEqual(["image_001.png", "image_002.png"]);
  });

  it("keeps a file that arrives after allocation and retries without downloading again", async () => {
    const dir = scratch();
    const download = vi.fn(async () => PNG_BYTES);
    const real =
      await vi.importActual<typeof import("@hyperframes/core/figma")>("@hyperframes/core/figma");
    vi.mocked(freezeBytes).mockImplementationOnce((bytes, path) => {
      writeFileSync(path, "another writer", { flag: "wx" });
      return real.freezeBytes(bytes, path);
    });
    const { record } = await runAssetImport(
      "FILEKEY:1-2",
      { format: "png" },
      deps(dir, { download }),
    );
    const images = join(dir, ".media", "images");
    expect(readFileSync(join(images, "image_001.png"), "utf8")).toBe("another writer");
    expect(readFileSync(join(images, "image_002.png"))).toEqual(Buffer.from(PNG_BYTES));
    expect(record.path).toBe(".media/images/image_002.png");
    expect(readManifest(dir)).toEqual([record]);
    expect(readdirSync(images).sort()).toEqual(["image_001.png", "image_002.png"]);
    expect(download).toHaveBeenCalledTimes(1);
  });

  it("respects other formats, pending reservations and ids in a mixed manifest", async () => {
    const dir = scratch();
    const images = join(dir, ".media", "images");
    mkdirSync(images, { recursive: true });
    writeFileSync(
      join(dir, ".media", "manifest.jsonl"),
      'null\n{"type":"image","id":4}\n{"id":"image_003"}\n',
    );
    const importNode = (node: string) => runAssetImport(node, { format: "png" }, deps(dir));
    expect((await importNode("FILEKEY:1-2")).record.id).toBe("image_004");
    writeFileSync(join(images, "image_005.jpg"), "photo");
    expect((await importNode("FILEKEY:2-3")).record.id).toBe("image_006");
    writeFileSync(join(images, "image_007.png.hfabc123.tmp"), "");
    expect((await importNode("FILEKEY:3-4")).record.id).toBe("image_008");
  });

  it("holds the shared inventory lock for an import and a metadata change", async () => {
    const dir = scratch();
    const lock = join(dir, ".media", ".lock");
    const seen: boolean[] = [];
    const real =
      await vi.importActual<typeof import("@hyperframes/core/figma")>("@hyperframes/core/figma");
    vi.mocked(appendRecord).mockImplementationOnce((project, row) => {
      seen.push(existsSync(lock));
      real.appendRecord(project, row);
    });
    vi.mocked(updateRecord).mockImplementationOnce((project, row) => {
      seen.push(existsSync(lock));
      real.updateRecord(project, row);
    });
    await runAssetImport("FILEKEY:1-2", { format: "png" }, deps(dir));
    await runAssetImport("FILEKEY:1-2", { format: "png", description: "updated" }, deps(dir));
    expect(seen).toEqual([true, true]);
    expect(existsSync(lock)).toBe(false);
    expect(readManifest(dir)).toMatchObject([{ description: "updated" }]);
  });

  it("reuses an unchanged description without taking the write lock", async () => {
    const dir = scratch();
    const opts = { format: "png", description: "poster" } as const;
    const first = await runAssetImport("FILEKEY:1-2", opts, deps(dir));
    mkdirSync(join(dir, ".media", ".lock"));
    const again = await runAssetImport("FILEKEY:1-2", opts, deps(dir));
    expect(again.reused).toBe(true);
    expect(again.record.id).toBe(first.record.id);
  });

  it("keeps image ids distinct across formats at the shared nine-digit limit", async () => {
    const dir = scratch();
    const images = join(dir, ".media", "images");
    mkdirSync(images, { recursive: true });
    writeFileSync(join(images, "image_001.jpg"), "first");
    writeFileSync(join(images, "image_999999999.jpg"), "last");
    const { record } = await runAssetImport("FILEKEY:1-2", { format: "png" }, deps(dir));
    const next = allocateId(dir, "image", ".svg");
    expect(next.id).not.toBe(record.id);
    expect(record.id).toBe("image_002");
  });

  it("sanitizes svg output before freezing", async () => {
    const dir = scratch();
    const dirty = `<svg><script>evil()</script><rect width="1"/></svg>`;
    const out = await runAssetImport(
      "FILEKEY:1-2",
      { format: "svg" },
      deps(dir, {
        client: fakeClient({
          renderNode: () => Promise.resolve({ url: "https://cdn.example/a", ext: "svg" }),
        }),
        download: () => Promise.resolve(new TextEncoder().encode(dirty)),
      }),
    );
    const frozen = readFileSync(join(dir, out.record.path), "utf8");
    expect(frozen).not.toContain("script");
    expect(frozen).toContain("<rect");
  });

  it("reuses on identical version, re-imports when the file version moved on", async () => {
    const dir = scratch();
    const importPng = (over?: Partial<AssetImportDeps>) =>
      runAssetImport("FILEKEY:1-2", { format: "png" }, deps(dir, over));
    const first = await importPng();
    const sameVersion = await importPng();
    expect(sameVersion.record.id).toBe(first.record.id);
    expect(sameVersion.reused).toBe(true);
    const bumped = await importPng({
      client: fakeClient({
        fileVersion: () => Promise.resolve({ version: "8", lastModified: "2026-07-02" }),
      }),
    });
    expect(bumped.reused).toBe(false);
    expect(bumped.record.id).not.toBe(first.record.id);
  });

  it("rejects a ref without a node id", async () => {
    await expect(runAssetImport("FILEKEYONLY", { format: "png" }, deps(scratch()))).rejects.toThrow(
      /node/i,
    );
  });

  it("records description + entity and regenerates .media/index.md", async () => {
    const dir = scratch();
    const out = await runAssetImport(
      "KEY:1-2",
      { format: "png", description: "hero illustration", entity: "Acme hero" },
      deps(dir),
    );
    expect(out.record.description).toBe("hero illustration");
    expect(out.record.entity).toBe("Acme hero");
    expect(out.snippet.html).toContain('alt="hero illustration"');
    const index = readFileSync(join(dir, ".media", "index.md"), "utf8");
    expect(index).toContain("hero illustration");
    expect(index).toContain(out.record.id);
  });

  it("applies --description/--entity on a reuse hit instead of dropping them", async () => {
    const dir = scratch();
    const first = await runAssetImport("KEY:1-2", { format: "png" }, deps(dir));
    expect(first.record.description).toBeUndefined();
    const again = await runAssetImport(
      "KEY:1-2",
      { format: "png", description: "Acme logo", entity: "Acme logo" },
      deps(dir),
    );
    expect(again.reused).toBe(true);
    expect(again.record.description).toBe("Acme logo");
    expect(again.snippet.html).toContain('alt="Acme logo"');
    const index = readFileSync(join(dir, ".media", "index.md"), "utf8");
    expect(index).toContain("Acme logo");
    expect(index).not.toContain("image_002");
  });

  it("batches many nodes into ONE renderNodes call and freezes each", async () => {
    const dir = scratch();
    let renderNodesCalls = 0;
    let batchSize = 0;
    const batchClient = fakeClient({
      renderNodes: (fileKey, nodeIds, opts) => {
        renderNodesCalls += 1;
        batchSize = nodeIds.length;
        return Promise.resolve(
          nodeIds.map((nodeId) => ({ nodeId, url: `https://cdn/${nodeId}`, ext: opts.format })),
        );
      },
    });
    const results = await runAssetImportMany(
      ["KEY:1-2", "KEY:3-4", "KEY:5-6"],
      { format: "png" },
      deps(dir, { client: batchClient }),
    );
    expect(results).toHaveLength(3);
    expect(results.every((r) => !r.reused)).toBe(true);
    expect(renderNodesCalls).toBe(1); // one REST call for all three
    expect(batchSize).toBe(3);
    // distinct frozen files, all recorded
    expect(new Set(results.map((r) => r.record.id)).size).toBe(3);
  });

  it.each([
    ["KEY:1-2", "KEY:1-2", "KEY:3-4", "KEY:1-2"],
    ["KEY:1-2", "https://www.figma.com/design/KEY/F?node-id=1-2", "KEY:3-4", "KEY:1:2"],
  ])("imports each normalized node once for %j", async (...refs) => {
    const dir = scratch();
    const requests: string[][] = [];
    let downloads = 0;
    const importDeps = deps(dir, {
      client: fakeClient({
        renderNodes: (_fileKey, nodeIds, opts) => {
          requests.push([...nodeIds]);
          return Promise.resolve(
            nodeIds.map((nodeId) => ({ nodeId, url: `https://cdn/${nodeId}`, ext: opts.format })),
          );
        },
      }),
      download: async () => {
        downloads += 1;
        return PNG_BYTES;
      },
    });
    const results = await runAssetImportMany(refs, { format: "png" }, importDeps);
    expect(requests).toEqual([["1:2", "3:4"]]);
    expect(downloads).toBe(2);
    expect(results.map((r) => r.record.id)).toEqual([
      "image_001",
      "image_001",
      "image_002",
      "image_001",
    ]);
    expect(results.map((r) => r.reused)).toEqual([false, true, false, true]);
    expect(readManifest(dir)).toHaveLength(2);
    const repeated = await runAssetImportMany(refs, { format: "png" }, importDeps);
    expect(repeated.every((r) => r.reused)).toBe(true);
    expect(requests).toHaveLength(1);
    expect(downloads).toBe(2);
  });

  it("imports one missing node among duplicated cached and missing references", async () => {
    const dir = scratch();
    const cached = await runAssetImport("KEY:1-2", { format: "png" }, deps(dir));
    const requests: string[][] = [];
    const results = await runAssetImportMany(
      ["KEY:1-2", "KEY:3-4", "KEY:1:2", "KEY:3:4"],
      { format: "png", description: "Updated" },
      deps(dir, {
        client: fakeClient({
          renderNodes: (_fileKey, nodeIds) => {
            requests.push([...nodeIds]);
            return Promise.resolve(
              nodeIds.map((nodeId) => ({ nodeId, url: `https://cdn/${nodeId}`, ext: "png" })),
            );
          },
        }),
      }),
    );
    expect(requests).toEqual([["3:4"]]);
    expect(results.map((r) => r.record.id)).toEqual([
      cached.record.id,
      "image_002",
      cached.record.id,
      "image_002",
    ]);
    expect(results.map((r) => r.reused)).toEqual([true, false, true, true]);
    expect(results.every((r) => r.record.description === "Updated")).toBe(true);
    expect(readManifest(dir)).toHaveLength(2);
  });

  it("records one completed duplicate node when a later batch node fails", async () => {
    const dir = scratch();
    let downloads = 0;
    await expect(
      runAssetImportMany(
        ["KEY:1-2", "KEY:1:2", "KEY:3-4"],
        { format: "png" },
        deps(dir, {
          client: fakeClient({
            renderNodes: (_fileKey, nodeIds) =>
              Promise.resolve(
                nodeIds.map((nodeId) => ({
                  nodeId,
                  url: nodeId === "1:2" ? "https://cdn/1" : null,
                  ext: "png",
                })),
              ),
          }),
          download: async () => {
            downloads += 1;
            return PNG_BYTES;
          },
        }),
      ),
    ).rejects.toMatchObject({ code: "RENDER_FAILED", endpoint: "images" });
    expect(downloads).toBe(1);
    expect(readManifest(dir)).toHaveLength(1);
    expect(readFileSync(join(dir, ".media", "index.md"), "utf8")).toContain("1 asset");
  });

  it("labels a batch-miss RENDER_FAILED with the images endpoint (telemetry parity with client.ts)", async () => {
    const dir = scratch();
    const missClient = fakeClient({
      renderNodes: (fileKey, nodeIds) =>
        Promise.resolve(nodeIds.map((nodeId) => ({ nodeId, url: null, ext: "png" }))),
    });
    const err = await runAssetImportMany(
      ["KEY:1-2"],
      { format: "png" },
      deps(dir, { client: missClient }),
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(FigmaClientError);
    if (err instanceof FigmaClientError) {
      expect(err.code).toBe("RENDER_FAILED");
      expect(err.endpoint).toBe("images");
    }
  });

  it("gatherAssetRefs splits bare comma-joined ids but keeps URLs whole", () => {
    // bare tokens comma-split
    expect(gatherAssetRefs(["KEY:1-2,KEY:3-4"])).toEqual(["KEY:1-2", "KEY:3-4"]);
    // space-separated positionals preserved
    expect(gatherAssetRefs(["KEY:1-2", "KEY:3-4"])).toEqual(["KEY:1-2", "KEY:3-4"]);
    // a URL with a comma in its query is NOT torn apart
    const url = "https://www.figma.com/design/KEY/F?node-id=1:2,3:4";
    expect(gatherAssetRefs([url])).toEqual([url]);
    // mixed: URL stays whole, bare token splits
    expect(gatherAssetRefs([url, "KEY:5-6,KEY:7-8"])).toEqual([url, "KEY:5-6", "KEY:7-8"]);
  });

  it("splits comma-joined refs and rejects a cross-file batch", async () => {
    const dir = scratch();
    await expect(
      runAssetImportMany(["KEY:1-2", "OTHER:3-4"], { format: "png" }, deps(dir)),
    ).rejects.toThrow(/share a fileKey/);
  });

  it("reuses against ANY matching tuple, not just the oldest row", async () => {
    const dir = scratch();
    await runAssetImport("KEY:1-2", { format: "svg" }, deps(dir)); // image_001 (svg)
    const png = await runAssetImport("KEY:1-2", { format: "png" }, deps(dir)); // image_002
    expect(png.reused).toBe(false);
    const pngAgain = await runAssetImport("KEY:1-2", { format: "png" }, deps(dir));
    expect(pngAgain.reused).toBe(true);
    expect(pngAgain.record.id).toBe(png.record.id);
  });

  it("flattens whitespace in descriptions so index.md rows stay single-line", async () => {
    const dir = scratch();
    const out = await runAssetImport(
      "KEY:1-2",
      { format: "png", description: "line one\nline two" },
      deps(dir),
    );
    expect(out.record.description).toBe("line one line two");
  });
});

describe("runAssetImport with links in the project", () => {
  const posixOnly = it.skipIf(process.platform === "win32");

  function outsideFile(): string {
    const file = join(scratch(), "outside.txt");
    writeFileSync(file, "keep me\n");
    return file;
  }

  posixOnly("leaves a dangling image link in place", async () => {
    const dir = scratch();
    const images = join(dir, ".media", "images");
    mkdirSync(images, { recursive: true });
    const link = join(images, "image_001.png");
    const outside = scratch();
    symlinkSync(join(outside, "missing.png"), link);
    const { record } = await runAssetImport("FILEKEY:1-2", { format: "png" }, deps(dir));
    expect(lstatSync(link).isSymbolicLink()).toBe(true);
    expect(readdirSync(outside)).toEqual([]);
    expect(record.id).toBe("image_002");
  });

  posixOnly("replaces a linked index.md instead of writing through it", async () => {
    const dir = scratch();
    const outside = outsideFile();
    mkdirSync(join(dir, ".media"));
    symlinkSync(outside, join(dir, ".media", "index.md"));
    await runAssetImport("FILEKEY:1-2", { format: "png" }, deps(dir));
    expect(readFileSync(outside, "utf8")).toBe("keep me\n");
    expect(lstatSync(join(dir, ".media", "index.md")).isFile()).toBe(true);
  });

  posixOnly("refuses to append to a linked manifest.jsonl", async () => {
    const dir = scratch();
    const outside = outsideFile();
    mkdirSync(join(dir, ".media"));
    symlinkSync(outside, join(dir, ".media", "manifest.jsonl"));
    await expect(runAssetImport("FILEKEY:1-2", { format: "png" }, deps(dir))).rejects.toThrow(
      /link/,
    );
    expect(readFileSync(outside, "utf8")).toBe("keep me\n");
  });

  posixOnly("refuses to append to a manifest.jsonl hard-linked to another file", async () => {
    const dir = scratch();
    const outside = outsideFile();
    mkdirSync(join(dir, ".media"));
    linkSync(outside, join(dir, ".media", "manifest.jsonl"));
    await expect(runAssetImport("FILEKEY:1-2", { format: "png" }, deps(dir))).rejects.toThrow(
      /not a plain file/,
    );
    expect(readFileSync(outside, "utf8")).toBe("keep me\n");
  });

  posixOnly("does not rewrite a linked manifest.jsonl when a reuse updates a row", async () => {
    const dir = scratch();
    await runAssetImport("FILEKEY:1-2", { format: "png" }, deps(dir));
    const outside = join(scratch(), "manifest.jsonl");
    const manifest = join(dir, ".media", "manifest.jsonl");
    const rows = readFileSync(manifest, "utf8");
    writeFileSync(outside, rows);
    rmSync(manifest);
    symlinkSync(outside, manifest);
    await runAssetImport("FILEKEY:1-2", { format: "png", description: "new" }, deps(dir));
    expect(readFileSync(outside, "utf8")).toBe(rows);
  });

  posixOnly("refuses a .media folder that is a link", async () => {
    const dir = scratch();
    const outsideDir = scratch();
    symlinkSync(outsideDir, join(dir, ".media"));
    await expect(runAssetImport("FILEKEY:1-2", { format: "png" }, deps(dir))).rejects.toThrow(
      /outside the project/,
    );
    expect(readdirSync(outsideDir)).toEqual([]);
  });

  posixOnly("refuses a linked images folder inside .media", async () => {
    const dir = scratch();
    const outsideDir = scratch();
    mkdirSync(join(dir, ".media"));
    symlinkSync(outsideDir, join(dir, ".media", "images"));
    await expect(runAssetImport("FILEKEY:1-2", { format: "png" }, deps(dir))).rejects.toThrow(
      /outside the project/,
    );
    expect(readdirSync(outsideDir)).toEqual([]);
  });
});
