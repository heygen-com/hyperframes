// @vitest-environment node
import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stampHfIdsInPlace } from "@hyperframes/parsers/hf-ids";
import { createStudioApi } from "../createStudioApi";
import type { StudioApiAdapter } from "../types";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const entry = (mark: string) => `<html><head></head><body><div data-composition-id="main">
  <p id="claim" ${mark}="scenes/other.html">Hi</p>
  <template><b ${mark}="scenes/other.html">later</b></template>
</div></body></html>`;

function api(bundle: StudioApiAdapter["bundle"], mark: string) {
  const project = mkdtempSync(join(tmpdir(), "hf-preview-unbuilt-marks-"));
  dirs.push(project);
  writeFileSync(join(project, "index.html"), entry(mark));
  return createStudioApi({
    listProjects: () => [],
    resolveProject: async (id) => ({ id, dir: project }),
    bundle,
    lint: async () => ({ findings: [] }),
    runtimeUrl: "/api/runtime.js",
    rendersDir: () => join(project, "renders"),
    startRender: () => ({ id: "job", status: "rendering", progress: 0, outputPath: "out.mp4" }),
  });
}

const noBuild: StudioApiAdapter["bundle"] = async () => null;
const failedBuild: StudioApiAdapter["bundle"] = async () => {
  throw new Error("esbuild failed");
};

describe("the saved page served when the build does not run", () => {
  it.each([
    ["returns nothing", "data-composition-file", noBuild],
    ["throws", "data-composition-file", failedBuild],
    ["returns nothing", "DATA-Composition-File", noBuild],
    ["throws", "DATA-Composition-File", failedBuild],
  ] as const)(
    "drops the file marks it authored when the build %s (written %s)",
    async (_label, mark, bundle) => {
      const res = await api(bundle, mark).request("http://localhost/projects/demo/preview");
      const page = await res.text();

      expect(page).toContain('id="claim"');
      expect(page.toLowerCase()).not.toContain("data-composition-file");
    },
  );
});

// A timeline save finds a clip by the id the preview gave it, stamping the file the same way when it has none.
it("gives a clip with a file mark the id the saved file stamps to, so a timeline save can find it", async () => {
  const res = await api(noBuild, "data-composition-file").request(
    "http://localhost/projects/demo/preview",
  );
  const served =
    /<p[^>]*\bdata-hf-id="([^"]+)"[^>]*id="claim"|<p[^>]*id="claim"[^>]*\bdata-hf-id="([^"]+)"/.exec(
      await res.text(),
    );
  const id = served?.[1] ?? served?.[2];

  expect(id).toBeTruthy();
  expect(stampHfIdsInPlace(entry("data-composition-file"))).toContain(`data-hf-id="${id}"`);
});
