import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const readConfig = vi.fn();
const disk = { consent: undefined as boolean | undefined };
const existsSync = vi.fn();
const readFileSync = vi.fn();
const unlinkSync = vi.fn();
const downloadFile = vi.fn();
const digest = vi.fn();

vi.mock("../telemetry/config.js", () => ({
  readConfig: () => readConfig(),
  updateLocalModelConsent: (decide: (onDisk: boolean | undefined) => boolean | undefined) =>
    (disk.consent = decide(disk.consent)),
}));
vi.mock("node:fs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:fs")>()),
  existsSync: (p: string) => existsSync(p),
  mkdirSync: vi.fn(),
  readFileSync: (p: string) => readFileSync(p),
  unlinkSync: (p: string) => unlinkSync(p),
}));
vi.mock("node:crypto", () => ({
  createHash: () => {
    const hash = {
      update: () => hash,
      digest: () => digest(),
    };
    return hash;
  },
}));
vi.mock("../utils/download.js", () => ({
  downloadFile: (...args: unknown[]) => downloadFile(...args),
}));

const {
  LOCAL_MODEL_DIMENSIONS,
  LOCAL_MODEL_ARTIFACTS,
  LOCAL_MODEL_SIZE_MB,
  QUERY_INSTRUCTION,
  downloadOfferMessage,
  ensureLocalModel,
  isLocalModelReady,
  localModelConsent,
  localModelStatus,
  localTokenizerPath,
  localModelPath,
  recordLocalModelConsent,
  assumeLocalModelConsent,
} = await import("./localModel.js");
const realFs = await vi.importActual<typeof import("node:fs")>("node:fs");

function returnMatchingDigests(rounds = 1): void {
  for (let round = 0; round < rounds; round += 1) {
    for (const artifact of LOCAL_MODEL_ARTIFACTS) digest.mockReturnValueOnce(artifact.sha256);
  }
}

function makeDownloadsAppearOnDisk(): void {
  const present = new Set<string>();
  existsSync.mockImplementation((path: string) => present.has(path));
  downloadFile.mockImplementation(async (_url: string, path: string) => {
    present.add(path);
  });
}

beforeEach(() => {
  readConfig.mockReturnValue({});
  existsSync.mockReturnValue(false);
  disk.consent = undefined;
  readFileSync.mockReturnValue(Buffer.from("artifact"));
  unlinkSync.mockReset();
  downloadFile.mockReset();
  digest.mockReset();
});

afterEach(() => vi.clearAllMocks());

describe("where the model is kept", () => {
  it("is under HYPERFRAMES_CACHE_DIR when it is set", () => {
    const cache = join(tmpdir(), "hf-cache-elsewhere");
    vi.stubEnv("HYPERFRAMES_CACHE_DIR", cache);
    try {
      expect(localModelPath().startsWith(join(cache, "models"))).toBe(true);
      expect(localTokenizerPath().startsWith(join(cache, "models"))).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("consent state", () => {
  it("reports never-asked as undefined", () => {
    expect(localModelConsent()).toBeUndefined();
  });

  it("records a person's answer over whatever was saved", () => {
    disk.consent = false;
    recordLocalModelConsent(true);
    expect(disk.consent).toBe(true);
    recordLocalModelConsent(false);
    expect(disk.consent).toBe(false);
  });

  it("assumes yes only for a question never asked, and keeps a saved no", () => {
    disk.consent = undefined;
    expect(assumeLocalModelConsent()).toBe(true);
    disk.consent = false;
    expect(assumeLocalModelConsent()).toBe(false);
    expect(disk.consent).toBe(false);
  });
});

describe("readiness", () => {
  it("needs both the model and its tokenizer", () => {
    // A model without its tokenizer cannot turn text into tensors, so half a
    // download is not a usable state.
    existsSync.mockImplementation((p: string) => p === localModelPath());
    expect(isLocalModelReady()).toBe(false);

    existsSync.mockImplementation((p: string) => p === localTokenizerPath());
    expect(isLocalModelReady()).toBe(false);

    existsSync.mockReturnValue(true);
    returnMatchingDigests();
    expect(isLocalModelReady()).toBe(true);
  });

  it("rejects present files whose digest does not match the pinned revision", () => {
    existsSync.mockReturnValue(true);
    digest.mockReturnValue("wrong");

    expect(isLocalModelReady()).toBe(false);
  });

  describe("downloads", () => {
    let scratch = "";
    beforeEach(() => {
      scratch = realFs.mkdtempSync(join(tmpdir(), "hf-model-cache-"));
      realFs.mkdirSync(join(scratch, "cache", "models"), { recursive: true, mode: 0o700 });
      vi.stubEnv("HYPERFRAMES_CACHE_DIR", join(scratch, "cache"));
      vi.stubEnv("HOME", join(scratch, "home"));
    });
    afterEach(() => {
      vi.unstubAllEnvs();
      realFs.rmSync(scratch, { recursive: true, force: true });
    });

    it.runIf(process.platform !== "win32")(
      "never downloads into a cache folder another account can write",
      async () => {
        const shared = join(scratch, "shared");
        realFs.mkdirSync(join(shared, "cache", "models"), { recursive: true });
        realFs.chmodSync(shared, 0o777);
        vi.stubEnv("HYPERFRAMES_CACHE_DIR", join(shared, "cache"));
        makeDownloadsAppearOnDisk();

        await ensureLocalModel();
        const targets = downloadFile.mock.calls.map(([, path]) => String(path));
        expect(targets.filter((path) => path.startsWith(shared))).toEqual([]);
      },
    );

    it("bounds each download and rejects a digest mismatch before reporting ready", async () => {
      makeDownloadsAppearOnDisk();
      digest.mockReturnValue("wrong");

      expect(await ensureLocalModel()).toBe(false);
      expect(downloadFile).toHaveBeenCalledWith(
        expect.stringContaining("model_quantized.onnx"),
        localModelPath(),
        { maxBytes: 34_014_426 },
      );
      expect(unlinkSync).toHaveBeenCalledWith(localModelPath());
    });

    it("accepts only two bounded downloads that match both pinned digests", async () => {
      makeDownloadsAppearOnDisk();
      returnMatchingDigests(2);

      expect(await ensureLocalModel()).toBe(true);
      expect(downloadFile).toHaveBeenNthCalledWith(
        2,
        expect.stringContaining("tokenizer.json"),
        localTokenizerPath(),
        { maxBytes: 711_396 },
      );
    });
  });
});

describe("status", () => {
  it("is declined when the user said no, even if files somehow exist", () => {
    readConfig.mockReturnValue({ localEmbeddingEnabled: false });
    existsSync.mockReturnValue(true);
    expect(localModelStatus()).toEqual({ status: "declined" });
  });

  it("is ready when consented and downloaded", () => {
    readConfig.mockReturnValue({ localEmbeddingEnabled: true });
    existsSync.mockReturnValue(true);
    returnMatchingDigests();
    expect(localModelStatus()).toEqual({ status: "ready" });
  });

  it.runIf(process.platform !== "win32")(
    "is unavailable, saying why, when the model folder can be changed by another account",
    () => {
      const home = realFs.mkdtempSync(join(tmpdir(), "hf-model-home-"));
      realFs.mkdirSync(join(home, ".hyperframes", "models"), { recursive: true });
      realFs.chmodSync(join(home, ".hyperframes"), 0o775);
      vi.stubEnv("HOME", home);
      try {
        readConfig.mockReturnValue({ localEmbeddingEnabled: true });
        existsSync.mockReturnValue(true);
        returnMatchingDigests();
        expect(isLocalModelReady()).toBe(false);
        expect(localModelStatus()).toEqual({
          status: "unavailable",
          reason: expect.stringContaining("can be changed by another user account"),
        });
      } finally {
        vi.unstubAllEnvs();
        realFs.rmSync(home, { recursive: true, force: true });
      }
    },
  );

  it("is not-asked when never answered and nothing downloaded", () => {
    expect(localModelStatus()).toEqual({ status: "not-asked" });
  });

  it("is unavailable when consented but not yet downloaded", () => {
    readConfig.mockReturnValue({ localEmbeddingEnabled: true });
    expect(localModelStatus().status).toBe("unavailable");
  });

  it("never downloads or prompts by itself", () => {
    // The caller owns the prompt, because only it knows whether word matching
    // already answered well enough to make the offer pointless.
    expect(() => localModelStatus()).not.toThrow();
    expect(disk.consent).toBeUndefined();
  });
});

describe("the offer text", () => {
  it("names the cost rather than implying a privacy tradeoff", () => {
    const message = downloadOfferMessage(0);
    expect(message).toContain(`${LOCAL_MODEL_SIZE_MB} MB`);
    expect(message).toMatch(/stays on your machine/);
    expect(message).toMatch(/nothing is sent/);
  });

  it("leads with what the user just saw", () => {
    expect(downloadOfferMessage(0)).toMatch(/^No matches/);
    expect(downloadOfferMessage(1)).toMatch(/^Only 1 match\b/);
    expect(downloadOfferMessage(3)).toMatch(/^Only 3 matches/);
  });

  it("does not claim word search already ran for an explicit on-device request", () => {
    expect(downloadOfferMessage()).toMatch(/^Use on-device meaning search/);
  });
});

describe("model contract", () => {
  it("uses the dimension the bundled vectors are built at", () => {
    expect(LOCAL_MODEL_DIMENSIONS).toBe(384);
  });

  it("carries the query instruction bge retrieval expects", () => {
    // Omitting this measurably degrades short-query retrieval for bge models.
    expect(QUERY_INSTRUCTION).toMatch(/searching relevant passages/);
  });
});
