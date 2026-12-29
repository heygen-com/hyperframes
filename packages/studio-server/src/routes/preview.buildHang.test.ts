// @vitest-environment node
import { afterAll, afterEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStudioApi } from "../createStudioApi";
import type { StudioApiAdapter } from "../types";

// Which step reads a file that never comes back, as on a stalled network share.
const stuck = vi.hoisted(() => ({ step: "" as "" | "walk" | "probe" | "transform" }));
const never = vi.hoisted(() => () => new Promise<never>(() => {}));
vi.mock("../helpers/subCompositionBuild.js", async (real) => ({
  ...(await real<typeof import("../helpers/subCompositionBuild.js")>()),
  ROOT_PREVIEW_DEADLINE_MS: 1_000,
  SUB_COMPOSITION_DEADLINE_MS: 1_000,
}));
vi.mock("../helpers/projectSignature.js", async (real) => {
  const actual = await real<typeof import("../helpers/projectSignature.js")>();
  return {
    ...actual,
    createProjectSignatureAsync: (dir: string) =>
      stuck.step === "walk" ? never() : actual.createProjectSignatureAsync(dir),
  };
});
vi.mock("../helpers/mediaProxyPreview.js", async (real) => {
  const actual = await real<typeof import("../helpers/mediaProxyPreview.js")>();
  return {
    ...actual,
    injectMediaCodecMap: (...args: Parameters<typeof actual.injectMediaCodecMap>) =>
      stuck.step === "probe" ? never() : actual.injectMediaCodecMap(...args),
  };
});

const projectDir = mkdtempSync(join(tmpdir(), "hf-preview-build-hang-"));
writeFileSync(
  join(projectDir, "index.html"),
  '<html><head></head><body><div data-composition-id="main"><p>saved film</p></div></body></html>',
);
afterAll(() => rmSync(projectDir, { recursive: true, force: true }));
afterEach(() => void (stuck.step = ""));

const adapter: StudioApiAdapter = {
  listProjects: () => [],
  resolveProject: async (id: string) => ({ id, dir: projectDir }),
  getProjectSignature: async () => "signed",
  transformPreviewHtml: async ({ html }) => (stuck.step === "transform" ? never() : html),
  bundle: async () =>
    '<html><head></head><body><div data-composition-id="main"><p>built film</p></div></body></html>',
  lint: async () => ({ findings: [] }),
  runtimeUrl: "/api/runtime.js",
  rendersDir: () => join(projectDir, "renders"),
  startRender: () => ({ id: "job", status: "rendering", progress: 0, outputPath: "/tmp/out.mp4" }),
};

it.each(["walk", "probe", "transform"] as const)(
  "answers every request for the page when the %s never returns",
  async (step) => {
    stuck.step = step;
    const api = createStudioApi(adapter);
    const ask = () => api.request("http://localhost/projects/demo/preview");
    const late = new Promise<"no answer">((done) => setTimeout(done, 8_000, "no answer"));

    // The second request joins the first one's build.
    const answers = await Promise.race([Promise.all([ask(), ask()]), late]);

    expect(answers).not.toBe("no answer");
    for (const page of answers as Response[]) {
      expect(page.status).toBe(200);
      expect(await page.text()).toContain("film");
    }
  },
  30_000,
);
