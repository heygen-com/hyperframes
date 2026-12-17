import { expect, it } from "vitest";
import { probeAssetCodec } from "@hyperframes/studio-server/media-codec-map";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildPublishFileMap } from "./publishProject.js";
import { bakeMediaProxies } from "./publishProxyBake.js";

it("converts a staged external video inside a scene after the original disappears", async () => {
  const root = mkdtempSync(join(tmpdir(), "hf-publish-external-"));
  try {
    const project = join(root, "project");
    mkdirSync(join(project, "scenes"), { recursive: true });
    const video = readFileSync(new URL("../commands/__fixtures__/mpeg4.mp4", import.meta.url));
    const source = join(root, "clip.mp4");
    writeFileSync(source, video);
    writeFileSync(join(project, "index.html"), '<div data-composition-src="scenes/a.html"></div>');
    writeFileSync(
      join(project, "scenes/a.html"),
      '<template><video src="../../clip.mp4#t=1"></video></template>',
    );
    const files = buildPublishFileMap(project, undefined, () => true);
    expect(files.get("_ext/clip.mp4")).toEqual(video);
    rmSync(source);
    const manifest = await bakeMediaProxies(project, files);
    expect(manifest.proxied).toEqual(["/_ext/clip.mp4"]);
    const proxy = [...files.keys()].find((name) => name.startsWith("_proxy/"));
    expect(proxy).toBeDefined();
    expect(files.get("scenes/a.html")?.toString()).toContain(`src="../${proxy}#t=1"`);
    const output = join(root, "converted.mp4");
    writeFileSync(output, files.get(proxy!)!);
    expect((await probeAssetCodec(output))?.codecName).toBe("h264");
    expect(files.get("_ext/clip.mp4")).toEqual(video);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("does not convert an external video excluded from staging", async () => {
  const root = mkdtempSync(join(tmpdir(), "hf-publish-omitted-"));
  try {
    const project = join(root, "project");
    mkdirSync(project);
    writeFileSync(
      join(root, "clip.mp4"),
      readFileSync(new URL("../commands/__fixtures__/mpeg4.mp4", import.meta.url)),
    );
    writeFileSync(join(project, "index.html"), '<video src="../clip.mp4"></video>');
    const files = buildPublishFileMap(project, undefined, () => false);
    await bakeMediaProxies(project, files);
    expect([...files.keys()]).toEqual(["index.html"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

it("keeps a playable video distinct from a converted video with a literal percent escape", async () => {
  const root = mkdtempSync(join(tmpdir(), "hf-publish-escapes-"));
  try {
    const files = new Map([
      [
        "index.html",
        Buffer.from(
          '<video src="_ext/my%20clip.mp4"></video><video src="_ext/my%2520clip.mp4"></video>',
        ),
      ],
      [
        "_ext/my clip.mp4",
        readFileSync(new URL("../commands/__fixtures__/anamorphic.mp4", import.meta.url)),
      ],
      [
        "_ext/my%20clip.mp4",
        readFileSync(new URL("../commands/__fixtures__/mpeg4.mp4", import.meta.url)),
      ],
    ]);
    const manifest = await bakeMediaProxies(root, files);
    expect(manifest.proxied).toEqual(["/_ext/my%20clip.mp4"]);
    expect(files.get("index.html")?.toString()).toContain('src="_ext/my%20clip.mp4"');
    expect(files.get("index.html")?.toString()).toContain('src="_proxy/');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
