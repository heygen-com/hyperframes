// @vitest-environment node
import { describe, expect, it, afterEach, beforeEach, vi } from "vitest";
import {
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
import { runComponentImport } from "./component.js";
import { FigmaClientError, appendBinding, type FigmaClient } from "@hyperframes/core/figma";

let dir = "";
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "hf-figma-component-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const TREE = {
  id: "1:1",
  name: "Hero Card",
  type: "FRAME",
  absoluteBoundingBox: { x: 0, y: 0, width: 400, height: 300 },
  fills: [{ type: "SOLID", color: { r: 1, g: 1, b: 1, a: 1 } }],
  children: [
    {
      id: "1:2",
      name: "Badge",
      type: "RECTANGLE",
      absoluteBoundingBox: { x: 20, y: 20, width: 100, height: 40 },
      fills: [{ type: "SOLID", color: { r: 0, g: 0.4, b: 1, a: 1 } }],
      boundVariables: { fills: [{ type: "VARIABLE_ALIAS", id: "VariableID:1:1" }] },
    },
    {
      id: "1:3",
      name: "Mark",
      type: "VECTOR",
      absoluteBoundingBox: { x: 40, y: 100, width: 64, height: 64 },
    },
  ],
};

const SVG = new TextEncoder().encode("<svg/>");

function client(): FigmaClient {
  return {
    renderNode: () => Promise.resolve({ url: "https://cdn/x", ext: "svg" }),
    // Delegates to whatever renderNode is on the final object (via `this`), so
    // inline clients that spread `...client()` and override renderNode still
    // drive the batch path; rejections propagate (matching production).
    renderNodes(fileKey, nodeIds, opts) {
      return Promise.all(
        nodeIds.map((nodeId) =>
          this.renderNode({ fileKey, nodeId }, opts).then((r) => ({
            nodeId,
            url: r.url,
            ext: r.ext,
          })),
        ),
      );
    },
    imageFills: () => Promise.resolve(new Map()),
    variables: () => Promise.resolve({ variables: {}, variableCollections: {} }),
    styles: () => Promise.resolve([]),
    nodeTree: () => Promise.resolve(TREE),
    fileVersion: () => Promise.resolve({ version: "7", lastModified: "2026-07-01" }),
  };
}

async function importHero() {
  const out = await runComponentImport("FILE:1-1", {
    projectDir: dir,
    client: client(),
    download: () => Promise.resolve(SVG),
  });
  return { out, html: readFileSync(join(dir, out.htmlPath), "utf8") };
}

describe("runComponentImport", () => {
  it("writes component html with resolved var() when the binding index knows the id", async () => {
    appendBinding(dir, {
      kind: "binding",
      figmaId: "VariableID:1:1",
      sourceFileKey: "FILE",
      compositionVariableId: "figma:Blue/500",
      version: "7",
    });
    const { out, html } = await importHero();
    expect(html).toContain("var(--figma-blue-500, #0066FF)");
    expect(out.unresolved).toEqual([]);
  });

  it("bakes literals and reports unresolved bindings when the index is empty", async () => {
    const { out, html } = await importHero();
    expect(html).toContain("background-color: #0066FF");
    expect(html).not.toContain("var(");
    expect(out.unresolved).toHaveLength(1);
    expect(out.unresolved[0]?.figmaId).toBe("VariableID:1:1");
  });

  it("rasterizes vectors into frozen assets, fills img src, writes the registry item", async () => {
    const { out, html } = await importHero();
    expect(html).toContain('src="../../../.media/images/image_001.svg"');
    expect(out.rasterized).toHaveLength(1);
    const item = JSON.parse(
      readFileSync(
        join(dir, "compositions", "components", "hero-card", "registry-item.json"),
        "utf8",
      ),
    ) as { type: string; files: Array<{ type: string }> };
    expect(item.type).toBe("hyperframes:component");
    expect(item.files.some((f) => f.type === "hyperframes:snippet")).toBe(true);
    expect(out.name).toBe("hero-card");
  });

  it("skips nodes figma refuses to render instead of aborting the import", async () => {
    const failing: FigmaClient = {
      ...client(),
      renderNode: () =>
        Promise.reject(
          new FigmaClientError("RENDER_FAILED", "figma could not render node 1:3 as svg"),
        ),
    };
    const out = await runComponentImport("FILE:1-1", {
      projectDir: dir,
      client: failing,
      download: () => Promise.resolve(SVG),
    });
    const html = readFileSync(join(dir, out.htmlPath), "utf8");
    expect(html).toContain("data-figma-rasterize=");
    expect(html).not.toContain("src=");
    const registry = JSON.parse(
      readFileSync(join(dir, "compositions", "components", out.name, "registry-item.json"), "utf8"),
    );
    expect(registry.files).toHaveLength(1);
  });

  it("prints a skipped node's name with control characters as visible escapes", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const tree = {
      ...TREE,
      children: TREE.children.map((child) =>
        child.id === "1:3" ? { ...child, name: "Mark\u001b]52;c;eA==\u0007\u009b" } : child,
      ),
    };
    const failing: FigmaClient = {
      ...client(),
      nodeTree: () => Promise.resolve(tree),
      renderNode: () =>
        Promise.reject(new FigmaClientError("RENDER_FAILED", "figma could not render node 1:3")),
    };
    try {
      await runComponentImport("FILE:1-1", {
        projectDir: dir,
        client: failing,
        download: () => Promise.resolve(SVG),
      });
      const said = warn.mock.calls.map((call) => call.map(String).join(" ")).join("\n");
      expect(said).toContain('("Mark\\x1b]52;c;eA==\\x07\\x9b")');
      for (const control of ["\u001b]", "\u0007", "\u009b"]) expect(said).not.toContain(control);
    } finally {
      warn.mockRestore();
    }
  });

  it("recovers a node via png when svg render fails", async () => {
    let calls = 0;
    const svgFailsPngWorks: FigmaClient = {
      ...client(),
      renderNode: (_ref, opts) => {
        calls++;
        if (opts.format === "svg")
          return Promise.reject(new FigmaClientError("RENDER_FAILED", "no svg for you"));
        return Promise.resolve({ url: "https://cdn/x.png", ext: "png" });
      },
    };
    const out = await runComponentImport("FILE:1-1", {
      projectDir: dir,
      client: svgFailsPngWorks,
      download: () => Promise.resolve(SVG),
    });
    expect(out.failedRasterize).toHaveLength(0);
    const html = readFileSync(join(dir, out.htmlPath), "utf8");
    expect(html).toContain('src="');
    expect(calls).toBeGreaterThanOrEqual(2);
  });

  it("propagates non-RENDER_FAILED errors instead of skipping", async () => {
    const rateLimited: FigmaClient = {
      ...client(),
      renderNode: () =>
        Promise.reject(new FigmaClientError("RATE_LIMITED", "figma rate limit hit (429)", 429)),
    };
    await expect(
      runComponentImport("FILE:1-1", {
        projectDir: dir,
        client: rateLimited,
        download: () => Promise.resolve(SVG),
      }),
    ).rejects.toThrow(/rate limit/);
  });

  it.each([
    ["카드", "배너"],
    ["カード", "バナー"],
    ["Card 카드", "Card 배너"],
    ["🔥", "⭐"],
  ])("keeps frames named %s and %s in separate folders", async (first, second) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const importFrame = (nodeId: string, name: string) =>
      runComponentImport(`FILE:${nodeId}`, {
        projectDir: dir,
        client: { ...client(), nodeTree: () => Promise.resolve({ ...TREE, id: nodeId, name }) },
        download: () => Promise.resolve(SVG),
      });
    const one = await importFrame("1:1", first);
    const two = await importFrame("1:2", second);
    expect(two.name).not.toBe(one.name);
    expect(warn).not.toHaveBeenCalled();
    for (const { name, htmlPath } of [one, two]) {
      expect(name).toMatch(/^[a-z0-9]+(-[a-z0-9]+)*$/);
      expect(readFileSync(join(dir, htmlPath), "utf8")).toContain(`<div id="${name}"`);
    }
    expect((await importFrame("1:1", first)).name).toBe(one.name);
    warn.mockRestore();
  });

  it("keeps the folder name of an accented Latin frame", async () => {
    const out = await runComponentImport("FILE:1-1", {
      projectDir: dir,
      client: client(),
      download: () => Promise.resolve(SVG),
      name: "Título",
    });
    expect(out.name).toBe("t-tulo");
  });

  it("honors a name override so variant frames don't slug-collide", async () => {
    const out = await runComponentImport("FILE:1-1", {
      projectDir: dir,
      client: client(),
      download: () => Promise.resolve(SVG),
      name: "Hero Actions",
    });
    expect(out.name).toBe("hero-actions");
    expect(out.htmlPath).toContain("hero-actions");
    const html = readFileSync(join(dir, out.htmlPath), "utf8");
    expect(html).toMatch(/^<div id="hero-actions"/);
  });
});

describe("runComponentImport with links in the project", () => {
  const posixOnly = it.skipIf(process.platform === "win32");
  const outsideDirs: string[] = [];
  afterEach(() => {
    for (const d of outsideDirs.splice(0)) rmSync(d, { recursive: true, force: true });
  });
  function outsideDir(): string {
    const d = mkdtempSync(join(tmpdir(), "hf-figma-outside-"));
    outsideDirs.push(d);
    return d;
  }

  posixOnly.each([
    ["compositions"],
    ["compositions/components"],
    ["compositions/components/hero-card"],
  ])("refuses when %s is a link out of the project", async (linked) => {
    const outside = outsideDir();
    mkdirSync(join(dir, linked, ".."), { recursive: true });
    symlinkSync(outside, join(dir, linked));
    await expect(importHero()).rejects.toThrow(/outside the project/);
    expect(readdirSync(outside)).toEqual([]);
  });

  posixOnly.each([["hero-card.html"], ["registry-item.json"]])(
    "replaces a linked %s instead of writing through it",
    async (file) => {
      const outside = join(outsideDir(), "outside.txt");
      writeFileSync(outside, "keep me\n");
      const componentDir = join(dir, "compositions", "components", "hero-card");
      mkdirSync(componentDir, { recursive: true });
      symlinkSync(outside, join(componentDir, file));
      await importHero();
      expect(readFileSync(outside, "utf8")).toBe("keep me\n");
      expect(lstatSync(join(componentDir, file)).isFile()).toBe(true);
    },
  );
});
