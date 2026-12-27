// @vitest-environment happy-dom

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { previewRequest } from "../player/lib/previewChannel";
import { addBlockToProject } from "./blockInstaller";
import { claimIdsSeenByFlush } from "./trackedClaim.testUtils";

vi.mock("../player/lib/previewChannel", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../player/lib/previewChannel")>();
  return { ...actual, previewRequest: vi.fn(async () => null) };
});

afterEach(() => {
  vi.unstubAllGlobals();
});

const touchIndicator = readFileSync(
  resolve(
    import.meta.dirname,
    "../../../../registry/components/touch-indicator/touch-indicator.html",
  ),
  "utf8",
);

async function install(
  extra: Partial<Parameters<typeof addBlockToProject>[0]> = {},
  source = `<body><div data-composition-id="camcorder-hud"><div class="hud"></div></div></body>`,
  type = "hyperframes:block",
) {
  const name = extra.blockName ?? "camcorder-hud";
  const componentPath = `compositions/${name}.html`;
  const targetPath = "compositions/scene.html";
  const files = new Map([
    [componentPath, source],
    [
      targetPath,
      `<main data-composition-id="scene" data-duration="10" data-width="1920" data-height="1080"></main>`,
    ],
  ]);
  vi.stubGlobal(
    "fetch",
    vi.fn().mockResolvedValue({
      ok: true,
      json: async () => ({
        written: [componentPath],
        block: {
          name,
          title: "Camcorder HUD",
          description: "HUD",
          type,
          files: [],
          dimensions: { width: 1920, height: 1080 },
          duration: 4,
        },
      }),
    }),
  );
  const writeProjectFile = vi.fn(async (path: string, content: string) => {
    files.set(path, content);
  });

  const result = await addBlockToProject({
    projectId: "project",
    blockName: name,
    activeCompPath: targetPath,
    placement: { start: 2.5, duration: 4.25, track: 3 },
    timelineElements: [],
    readProjectFile: async (path) => files.get(path) ?? "",
    writeProjectFile,
    recordEdit: vi.fn().mockResolvedValue(undefined),
    refreshFileTree: vi.fn().mockResolvedValue(undefined),
    reloadPreview: vi.fn(),
    showToast: vi.fn(),
    ...extra,
  });
  return {
    result,
    source: files.get(targetPath),
    installed: files.get(componentPath),
    writeProjectFile,
  };
}

describe("addBlockToProject", () => {
  it("keeps the light and dark contact fills of the installed Touch Indicator", async () => {
    const { result, installed, writeProjectFile } = await install(
      { blockName: "touch-indicator" },
      touchIndicator,
      "hyperframes:component",
    );
    expect(result).not.toBeNull();
    expect(installed).toBe(touchIndicator);
    expect(writeProjectFile).not.toHaveBeenCalledWith(
      "compositions/touch-indicator.html",
      expect.anything(),
    );
  });

  it("clears only the component backdrop and preserves artwork and source text", async () => {
    const component = (backdrop: string) => `<template>
      <!-- <style>#root { background: #000; }</style> -->
      <style>
        #root, .label { background: #000; }
        #root { background: ${backdrop}; }
        #root .dot { background: rgba(0, 0, 0, 0.22); }
        .caption::before { content: "background: #000;"; }
      </style>
      <div id="root" data-composition-id="overlay"><i style="background: #000;"></i></div>
      <script>const css = "<style>#root { background: #000; }</style>";</script>
    </template>`;
    const { result, installed } = await install({}, component("#000"), "hyperframes:component");
    expect(result).not.toBeNull();
    expect(installed).toBe(component("transparent"));
  });

  it.each(["chat-message", "chat-thread"])(
    "keeps %s bubble cutouts the same color as the backdrop",
    async (blockName) => {
      const source = readFileSync(
        resolve(
          import.meta.dirname,
          "../../../../registry/components",
          blockName,
          `${blockName}.html`,
        ),
        "utf8",
      );
      const { result, installed } = await install({ blockName }, source, "hyperframes:component");
      expect(result).not.toBeNull();
      expect(installed).toContain("--hf-component-background: transparent;");
      expect(installed?.match(/background: var\(--hf-component-background\);/g)).toHaveLength(3);
      expect(installed).toBe(
        source.replace(
          "--hf-component-background: #000;",
          "--hf-component-background: transparent;",
        ),
      );
    },
  );

  it("keeps unparseable styles intact without skipping the next style", async () => {
    const broken = "<style>#root { background: #000; </style>";
    const valid = "<style>#root { background: rgb(0, 0, 0); }</style>";
    const { result, installed } = await install({}, broken + valid, "hyperframes:component");
    expect(result).not.toBeNull();
    expect(installed).toBe(broken + "<style>#root { background: transparent; }</style>");
  });

  it("leaves the backdrop of an ordinary block alone", async () => {
    const source = "<style>#root { background: #000; }</style>";
    const { result, installed } = await install({}, source);
    expect(result).not.toBeNull();
    expect(installed).toBe(source);
  });

  it("uses an explicit selected-media duration and track for a Registry overlay block", async () => {
    const { result, source } = await install();
    expect(result?.block.name).toBe("camcorder-hud");
    expect(source).toContain('data-composition-src="compositions/camcorder-hud.html"');
    expect(source).toContain('data-start="2.5"');
    expect(source).toContain('data-duration="4.25"');
    expect(source).toContain('data-track-index="3"');
    // hostKey addresses the new element the same way the timeline selects
    // clips (sourceFile#domId), so the caller can select and reveal it.
    expect(result?.hostKey).toBe("compositions/scene.html#camcorder-hud");
    expect(source).toContain('id="camcorder-hud"');
  });

  it("stacks the block above everything a sealed preview paints, read over its editing port", async () => {
    const iframe = document.createElement("iframe");
    Object.defineProperty(iframe, "contentDocument", {
      get() {
        throw new DOMException(
          "Blocked a frame from accessing a cross-origin frame.",
          "SecurityError",
        );
      },
    });
    vi.mocked(previewRequest).mockResolvedValueOnce({ zIndex: 41 });
    const { source } = await install({ previewIframe: iframe });
    expect(vi.mocked(previewRequest)).toHaveBeenCalledWith(iframe, "max-z-index", {});
    expect(source).toContain("z-index: 42");
  });

  it("stacks at 1 when the preview's z-index is not a whole number of zero or more", async () => {
    for (const zIndex of [-5, 0.5, 1e308]) {
      vi.mocked(previewRequest).mockResolvedValueOnce({ zIndex });
      const { source } = await install({ previewIframe: document.createElement("iframe") });
      expect(source).toContain('z-index: 1"');
    }
  });

  it("claims under an edit a flush waits on, after the install request", async () => {
    const { claimed, flushed } = await claimIdsSeenByFlush(async (recordEdit) => {
      await install({ recordEdit });
    });
    expect(claimed).toHaveLength(1);
    expect(flushed).toContain(claimed[0]);
  });
});
