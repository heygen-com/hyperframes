import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  cachedLocalVectorRevision,
  fetchLocalVectors,
  hasLocalVectors,
  isMediaVectorRow,
  localVectorNames,
  mediaSemanticRanking,
  vectorPairAgrees,
} from "./localSemantic.js";
import { LOCAL_MODEL_DIMENSIONS } from "./localModel.js";

describe("fetchLocalVectors", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "hf-vec-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    vi.unstubAllGlobals();
  });

  /** A metadata/matrix pair that agrees: one name, one row of the real width. */
  const servePair = (names: string[], dimensions: number, floats: number, revision?: string) =>
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => ({
        ok: true,
        arrayBuffer: async () =>
          url.endsWith(".json")
            ? new TextEncoder().encode(JSON.stringify({ names, dimensions, revision })).buffer
            : new Float32Array(floats).buffer,
      })),
    );

  const mediaRow = {
    id: "click",
    kind: "sfx",
    title: "click",
    description: "short click",
    tags: ["ui"],
    file: "click.mp3",
    duration: 0.2,
  };

  const serveMediaPair = (metadata: unknown, floats = LOCAL_MODEL_DIMENSIONS) =>
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => ({
        ok: true,
        arrayBuffer: async () =>
          url.endsWith(".json")
            ? new TextEncoder().encode(JSON.stringify(metadata)).buffer
            : new Float32Array(floats).buffer,
      })),
    );

  it.runIf(process.platform !== "win32")(
    "replaces a link at an output name instead of writing through it",
    async () => {
      const victim = join(dir, "victim.txt");
      writeFileSync(victim, "keep");
      symlinkSync(victim, join(dir, "local-vectors.json"));
      servePair(["whip-pan"], LOCAL_MODEL_DIMENSIONS, LOCAL_MODEL_DIMENSIONS);

      expect(await fetchLocalVectors("http://registry.test/", { directory: dir })).toBe(true);
      expect(readFileSync(victim, "utf8")).toBe("keep");
      expect(lstatSync(join(dir, "local-vectors.json")).isSymbolicLink()).toBe(false);
    },
  );

  it.runIf(process.platform !== "win32")(
    "passes over a cache folder another account can write, for reads and for writes",
    async () => {
      const shared = join(dir, "shared");
      const planted = join(shared, "cache", "catalog");
      mkdirSync(planted, { recursive: true, mode: 0o700 });
      writeFileSync(join(planted, "local-vectors.json"), JSON.stringify({ names: ["planted"] }));
      writeFileSync(join(planted, "local-vectors.bin"), "");
      chmodSync(shared, 0o777);
      vi.stubEnv("HYPERFRAMES_CACHE_DIR", join(shared, "cache"));
      vi.stubEnv("HOME", join(dir, "home"));
      try {
        expect(hasLocalVectors()).toBe(false);
        servePair(["whip-pan"], LOCAL_MODEL_DIMENSIONS, LOCAL_MODEL_DIMENSIONS);
        expect(await fetchLocalVectors("http://registry.test/")).toBe(true);
        expect(existsSync(join(dir, "home", ".hyperframes", "catalog", "local-vectors.bin"))).toBe(
          true,
        );
        expect(readFileSync(join(planted, "local-vectors.json"), "utf8")).toContain("planted");
      } finally {
        vi.unstubAllEnvs();
        chmodSync(shared, 0o700);
      }
    },
  );

  it("writes both files into the cache directory", async () => {
    servePair(["whip-pan"], LOCAL_MODEL_DIMENSIONS, LOCAL_MODEL_DIMENSIONS);
    expect(await fetchLocalVectors("http://registry.test/", { directory: dir })).toBe(true);
    expect(fetch).toHaveBeenCalledWith(expect.any(String), {
      signal: expect.any(AbortSignal),
    });
    expect(existsSync(join(dir, "local-vectors.bin"))).toBe(true);
    expect(existsSync(join(dir, "local-vectors.json"))).toBe(true);
  });

  it("caches nothing when the matrix is short of the names it claims", async () => {
    // Half a download is the case worth refusing: written, it loads as an
    // error on every later search until someone clears the cache by hand.
    servePair(["whip-pan", "rack-focus"], LOCAL_MODEL_DIMENSIONS, LOCAL_MODEL_DIMENSIONS);
    expect(await fetchLocalVectors("http://registry.test/", { directory: dir })).toBe(false);
    expect(existsSync(join(dir, "local-vectors.bin"))).toBe(false);
    expect(existsSync(join(dir, "local-vectors.json"))).toBe(false);
  });

  it("caches nothing when the vectors came from a different model", async () => {
    servePair(["whip-pan"], 1536, 1536);
    expect(await fetchLocalVectors("http://registry.test/", { directory: dir })).toBe(false);
    expect(existsSync(join(dir, "local-vectors.json"))).toBe(false);
  });

  it("reports failure instead of throwing, so the command survives", async () => {
    // A tier the user switched on that silently never runs is the failure
    // being guarded: the caller needs a false to be able to say so.
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: false, arrayBuffer: async () => new ArrayBuffer(0) })),
    );
    expect(await fetchLocalVectors("http://registry.test", { directory: dir })).toBe(false);
  });

  it("reports failure when the network throws", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("offline");
      }),
    );
    expect(await fetchLocalVectors("http://registry.test", { directory: dir })).toBe(false);
  });

  it("refuses an unexpected revision without replacing the previous pair", async () => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "local-vectors.json"),
      JSON.stringify({ names: ["old"], dimensions: LOCAL_MODEL_DIMENSIONS, revision: "old" }),
    );
    writeFileSync(join(dir, "local-vectors.bin"), new Float32Array(LOCAL_MODEL_DIMENSIONS));
    servePair(["new"], LOCAL_MODEL_DIMENSIONS, LOCAL_MODEL_DIMENSIONS, "old");

    expect(
      await fetchLocalVectors("http://registry.test", {
        directory: dir,
        expectedRevision: "new",
      }),
    ).toBe(false);
    expect(JSON.parse(readFileSync(join(dir, "local-vectors.json"), "utf-8"))).toEqual({
      names: ["old"],
      dimensions: LOCAL_MODEL_DIMENSIONS,
      revision: "old",
    });
  });

  it("reads the revision only from a complete cached pair", () => {
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "local-vectors.json"),
      JSON.stringify({ names: ["whip-pan"], dimensions: LOCAL_MODEL_DIMENSIONS, revision: "r1" }),
    );
    expect(cachedLocalVectorRevision(dir)).toBeUndefined();

    writeFileSync(join(dir, "local-vectors.bin"), new Float32Array(LOCAL_MODEL_DIMENSIONS));
    expect(cachedLocalVectorRevision(dir)).toBe("r1");
  });

  it("reports no semantic result without a media-vector cache", async () => {
    expect(await mediaSemanticRanking("click", dir)).toBeNull();
  });

  it("accepts a complete media-vector pair with validated rows", async () => {
    serveMediaPair({
      names: ["click"],
      dimensions: LOCAL_MODEL_DIMENSIONS,
      rows: [mediaRow],
    });

    expect(
      await fetchLocalVectors("http://registry.test", {
        directory: dir,
        artifactBasename: "media-vectors",
      }),
    ).toBe(true);
    expect(existsSync(join(dir, "media-vectors.json"))).toBe(true);
    expect(existsSync(join(dir, "media-vectors.bin"))).toBe(true);
  });

  it.each([
    ["missing rows", {}],
    ["wrong row count", { rows: [] }],
    ["wrong row shape", { rows: [{ ...mediaRow, tags: ["ui", 3] }] }],
    ["wrong row id", { rows: [{ ...mediaRow, id: "other" }] }],
    ["invalid duration", { rows: [{ ...mediaRow, duration: -1 }] }],
    ["invalid dimensions", { rows: [{ ...mediaRow, dimensions: { width: 0, height: 10 } }] }],
  ])("rejects media-vector metadata with %s", async (_reason, extra) => {
    serveMediaPair({
      names: ["click"],
      dimensions: LOCAL_MODEL_DIMENSIONS,
      ...extra,
    });

    expect(
      await fetchLocalVectors("http://registry.test", {
        directory: dir,
        artifactBasename: "media-vectors",
      }),
    ).toBe(false);
    expect(existsSync(join(dir, "media-vectors.json"))).toBe(false);
  });

  it("rejects an unreadable media-vector metadata response", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => ({
        ok: true,
        arrayBuffer: async () =>
          url.endsWith(".json")
            ? new TextEncoder().encode("not json").buffer
            : new Float32Array(LOCAL_MODEL_DIMENSIONS).buffer,
      })),
    );

    expect(
      await fetchLocalVectors("http://registry.test", {
        directory: dir,
        artifactBasename: "media-vectors",
      }),
    ).toBe(false);
  });
});

describe("where the catalog vectors are read", () => {
  it("is the cache folder's catalog when HYPERFRAMES_CACHE_DIR is set", () => {
    const cache = mkdtempSync(join(tmpdir(), "hf-cache-"));
    vi.stubEnv("HYPERFRAMES_CACHE_DIR", cache);
    try {
      mkdirSync(join(cache, "catalog"), { mode: 0o700 });
      writeFileSync(join(cache, "catalog", "local-vectors.json"), "{}");
      writeFileSync(join(cache, "catalog", "local-vectors.bin"), "");
      expect(hasLocalVectors()).toBe(true);
    } finally {
      vi.unstubAllEnvs();
      rmSync(cache, { recursive: true, force: true });
    }
  });
});

describe.skipIf(process.platform === "win32")("a catalog folder others can open", () => {
  it("is neither found nor read", () => {
    const home = mkdtempSync(join(tmpdir(), "hf-home-"));
    const catalog = join(home, ".hyperframes", "catalog");
    vi.stubEnv("HYPERFRAMES_CACHE_DIR", "");
    vi.stubEnv("HYPERFRAMES_CATALOG_ARTIFACT_DIR", "");
    vi.stubEnv("HOME", home);
    try {
      mkdirSync(join(home, ".hyperframes"), { mode: 0o700 });
      mkdirSync(catalog);
      chmodSync(catalog, 0o755);
      writeFileSync(join(catalog, "local-vectors.json"), '{"names":["a"]}');
      writeFileSync(join(catalog, "local-vectors.bin"), "");
      expect(hasLocalVectors()).toBe(false);
      expect(localVectorNames(catalog)).toEqual([]);
    } finally {
      vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true });
    }
  });
});

describe("an empty HYPERFRAMES_CATALOG_ARTIFACT_DIR", () => {
  it("counts as unset, as media search reads it", () => {
    const cache = mkdtempSync(join(tmpdir(), "hf-cache-"));
    vi.stubEnv("HYPERFRAMES_CACHE_DIR", cache);
    vi.stubEnv("HYPERFRAMES_CATALOG_ARTIFACT_DIR", "");
    try {
      mkdirSync(join(cache, "catalog"), { mode: 0o700 });
      writeFileSync(join(cache, "catalog", "local-vectors.json"), "{}");
      writeFileSync(join(cache, "catalog", "local-vectors.bin"), "");
      expect(hasLocalVectors()).toBe(true);
    } finally {
      vi.unstubAllEnvs();
      rmSync(cache, { recursive: true, force: true });
    }
  });
});

describe("media-vector validation", () => {
  const row = {
    id: "click",
    kind: "sfx",
    title: "click",
    description: "short click",
    tags: ["ui"],
    file: "click.mp3",
    duration: 0.2,
  };

  it.each([
    ["null", null],
    ["missing id", { ...row, id: undefined }],
    ["non-string tags", { ...row, tags: ["ui", 3] }],
    ["negative duration", { ...row, duration: -1 }],
    ["zero width", { ...row, dimensions: { width: 0, height: 10 } }],
  ])("rejects %s rows", (_name, candidate) => {
    expect(isMediaVectorRow(candidate)).toBe(false);
  });

  it("accepts a complete media row", () => {
    expect(isMediaVectorRow(row)).toBe(true);
    expect(isMediaVectorRow({ ...row, dimensions: { width: 1920, height: 1080 } })).toBe(true);
  });

  const invalidPairs: Array<[string, Array<[string, Buffer]>]> = [
    ["missing metadata", [["media-vectors.bin", Buffer.alloc(4)]]],
    ["missing matrix", [["media-vectors.json", Buffer.from("{}")]]],
    [
      "invalid json",
      [
        ["media-vectors.json", Buffer.from("not json")],
        ["media-vectors.bin", Buffer.alloc(4)],
      ],
    ],
    [
      "invalid media row",
      [
        [
          "media-vectors.json",
          Buffer.from(
            JSON.stringify({ names: ["click"], dimensions: 1, rows: [{ ...row, id: "other" }] }),
          ),
        ],
        ["media-vectors.bin", Buffer.alloc(4)],
      ],
    ],
  ];

  it.each(invalidPairs)("rejects pairs with %s", (_name, fetched) => {
    expect(vectorPairAgrees(fetched, "media-vectors")).toBe(false);
  });

  it("accepts a matching media-vector pair", () => {
    const metadata = {
      names: ["click"],
      dimensions: LOCAL_MODEL_DIMENSIONS,
      rows: [row],
    };
    expect(
      vectorPairAgrees(
        [
          ["media-vectors.json", Buffer.from(JSON.stringify(metadata))],
          ["media-vectors.bin", Buffer.alloc(4 * LOCAL_MODEL_DIMENSIONS)],
        ],
        "media-vectors",
      ),
    ).toBe(true);
  });
});
