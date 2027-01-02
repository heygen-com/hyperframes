// @vitest-environment node
import { describe, expect, it, afterEach, beforeEach } from "vitest";
import {
  existsSync,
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
import { runTokensImport } from "./tokens.js";
import { FigmaClientError, type FigmaClient } from "@hyperframes/core/figma";

let dir = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hf-figma-tokens-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function client(overrides: Partial<FigmaClient>): FigmaClient {
  return {
    renderNode: () => Promise.reject(new Error("unused")),
    renderNodes: () => Promise.reject(new Error("unused")),
    imageFills: () => Promise.resolve(new Map()),
    variables: () =>
      Promise.resolve({
        variables: {
          "VariableID:1:1": {
            name: "Blue/500",
            key: "kblue",
            resolvedType: "COLOR",
            valuesByMode: { m1: { r: 0, g: 0.4, b: 1, a: 1 } },
          },
        },
        variableCollections: {},
      }),
    styles: () => Promise.resolve([{ key: "s1", name: "Primary", style_type: "FILL" }]),
    nodeTree: () => Promise.reject(new Error("unused")),
    fileVersion: () => Promise.resolve({ version: "7", lastModified: "2026-07-01" }),
    ...overrides,
  };
}

describe("runTokensImport", () => {
  it("imports variables: entries + sidecar + binding index", async () => {
    const out = await runTokensImport("FILE", { projectDir: dir, client: client({}) });
    expect(out.entries).toHaveLength(1);
    expect(out.mode).toBe("variables");
    const sidecar = JSON.parse(readFileSync(join(dir, "figma-tokens.json"), "utf8")) as {
      tokens: unknown[];
    };
    expect(sidecar.tokens).toHaveLength(1);
    const bindings = readFileSync(join(dir, ".media", "figma-bindings.jsonl"), "utf8");
    expect(bindings).toContain('"figmaId":"VariableID:1:1"');
  });

  it("falls back to styles metadata when variables are enterprise-gated", async () => {
    const gated = client({
      variables: () =>
        Promise.reject(new FigmaClientError("REQUIRES_ENTERPRISE", "enterprise only", 403)),
    });
    const out = await runTokensImport("FILE", { projectDir: dir, client: gated });
    expect(out.mode).toBe("styles");
    expect(out.entries).toEqual([]);
    expect(out.styleCount).toBe(1);
    const sidecar = JSON.parse(readFileSync(join(dir, "figma-tokens.json"), "utf8")) as {
      tokens: Array<{ name: string; type: string }>;
    };
    expect(sidecar.tokens[0]).toMatchObject({ name: "Primary", type: "style:FILL" });
  });

  it("reads the styles of a branch link from the main file", async () => {
    const calls: string[] = [];
    const gated = client({
      fileVersion: (key) => {
        calls.push(`version ${key}`);
        return Promise.resolve({ version: "7", lastModified: "2026-07-01" });
      },
      variables: (key) => {
        calls.push(`variables ${key}`);
        return Promise.reject(new FigmaClientError("REQUIRES_ENTERPRISE", "enterprise only", 403));
      },
      styles: (key) => {
        calls.push(`styles ${key}`);
        return Promise.resolve([{ key: "s1", name: "Primary", style_type: "FILL" }]);
      },
    });
    const out = await runTokensImport(
      "https://www.figma.com/design/MainKey123/branch/BranchKey456/Name",
      { projectDir: dir, client: gated },
    );
    expect(out.styleCount).toBe(1);
    expect(calls).toEqual(["version BranchKey456", "variables BranchKey456", "styles MainKey123"]);
  });

  it("reports styleCount 0 when the file has no published styles — never a false success", async () => {
    const gatedNoStyles = client({
      variables: () =>
        Promise.reject(new FigmaClientError("REQUIRES_ENTERPRISE", "enterprise only", 403)),
      styles: () => Promise.resolve([]),
    });
    const out = await runTokensImport("FILE", { projectDir: dir, client: gatedNoStyles });
    expect(out.mode).toBe("styles");
    expect(out.styleCount).toBe(0);
  });

  it("propagates non-enterprise failures", async () => {
    const broken = client({
      variables: () => Promise.reject(new FigmaClientError("RATE_LIMITED", "429", 429)),
    });
    await expect(runTokensImport("FILE", { projectDir: dir, client: broken })).rejects.toThrow(
      /429/,
    );
    expect(existsSync(join(dir, "figma-tokens.json"))).toBe(false);
  });
});

describe("runTokensImport with links in the project", () => {
  const posixOnly = it.skipIf(process.platform === "win32");
  let outside = "";
  beforeEach(() => {
    outside = mkdtempSync(join(tmpdir(), "hf-figma-outside-"));
    writeFileSync(join(outside, "outside.txt"), "keep me\n");
  });
  afterEach(() => rmSync(outside, { recursive: true, force: true }));

  posixOnly("replaces a linked figma-tokens.json instead of writing through it", async () => {
    symlinkSync(join(outside, "outside.txt"), join(dir, "figma-tokens.json"));
    await runTokensImport("FILEKEY", { projectDir: dir, client: client({}) });
    expect(readFileSync(join(outside, "outside.txt"), "utf8")).toBe("keep me\n");
    expect(lstatSync(join(dir, "figma-tokens.json")).isFile()).toBe(true);
  });

  posixOnly("replaces a linked figma-bindings.jsonl instead of writing through it", async () => {
    mkdirSync(join(dir, ".media"));
    symlinkSync(join(outside, "outside.txt"), join(dir, ".media", "figma-bindings.jsonl"));
    await runTokensImport("FILEKEY", { projectDir: dir, client: client({}) });
    expect(readFileSync(join(outside, "outside.txt"), "utf8")).toBe("keep me\n");
    expect(lstatSync(join(dir, ".media", "figma-bindings.jsonl")).isFile()).toBe(true);
  });

  posixOnly("refuses a .media folder that is a link", async () => {
    symlinkSync(outside, join(dir, ".media"));
    await expect(
      runTokensImport("FILEKEY", { projectDir: dir, client: client({}) }),
    ).rejects.toThrow(/outside the project/);
    expect(readdirSync(outside)).toEqual(["outside.txt"]);
  });
});
