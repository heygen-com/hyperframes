import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { lintHyperframeHtml } from "@hyperframes/lint";
import { Window } from "happy-dom";
import { describe, expect, it } from "vitest";

const componentsDir = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../../../registry/components",
);

interface RegistryManifest {
  files: Array<{ path: string; type: string }>;
}

async function invalidInstallableMedia(entryName: string): Promise<string[]> {
  const itemDir = join(componentsDir, entryName);
  const manifest = JSON.parse(
    readFileSync(join(itemDir, "registry-item.json"), "utf8"),
  ) as RegistryManifest;
  const invalidMedia: string[] = [];

  for (const file of manifest.files) {
    if (file.type !== "hyperframes:snippet" || !file.path.endsWith(".html")) continue;
    const html = readFileSync(join(itemDir, file.path), "utf8");
    if (!/<(?:audio|video)\b/i.test(html)) continue;
    const result = await lintHyperframeHtml(html, { isSubComposition: true });
    for (const finding of result.findings) {
      if (finding.code !== "media_missing_src") continue;
      invalidMedia.push(`${entryName}/${file.path}: ${finding.code}`);
    }
  }

  return invalidMedia;
}

async function invalidDemoMedia(entryName: string): Promise<string[]> {
  const demoPath = join(componentsDir, entryName, "demo.html");
  if (!existsSync(demoPath)) return [];

  const result = await lintHyperframeHtml(readFileSync(demoPath, "utf8"));
  return result.findings
    .filter((finding) => finding.code === "media_missing_src")
    .map((finding) => `${entryName}/demo.html: ${finding.code}`);
}

describe("registry components", () => {
  it("ships installable snippets without invalid nested media", async () => {
    const invalidMedia: string[] = [];

    for (const entry of readdirSync(componentsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      invalidMedia.push(...(await invalidInstallableMedia(entry.name)));
    }

    expect(invalidMedia).toEqual([]);
  });

  it("never caps a caption's last group at a fixed demo-length constant", () => {
    const capped: string[] = [];

    for (const entry of readdirSync(componentsDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || !entry.name.startsWith("caption-")) continue;
      const html = readFileSync(join(componentsDir, entry.name, `${entry.name}.html`), "utf8");
      if (/nextStart\s*=[^;]*:\s*\d+(?:\.\d+)?;/.test(html)) capped.push(entry.name);
    }

    expect(capped).toEqual([]);
  });

  it("ships demos without source-less media", async () => {
    const invalidMedia: string[] = [];

    for (const entry of readdirSync(componentsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      invalidMedia.push(...(await invalidDemoMedia(entry.name)));
    }

    expect(invalidMedia).toEqual([]);
  });

  it("draws the device a composition asks for when it mounts device-frame-stage", () => {
    const window = new Window({
      settings: { disableJavaScriptEvaluation: true, disableJavaScriptFileLoading: true },
    });
    const html = readFileSync(
      join(componentsDir, "device-frame-stage", "device-frame-stage.html"),
      "utf8",
    );
    // A mount clones only the template, so the page holds none of the file's own <html>.
    window.document.body.innerHTML = html.match(/<template>\n([\s\S]*)<\/template>/)?.[1] ?? "";
    const mounted = { device: "tablet", cutout: "island", body: "silver" };
    Object.assign(window, { __hyperframes: { getVariables: () => mounted } });
    const script = window.document.querySelector("script")?.textContent ?? "";
    const tl = { to: () => tl, call: () => tl, seek: () => tl, duration: () => 0 };
    runInNewContext(script, {
      window,
      document: window.document,
      gsap: { timeline: () => tl },
    });

    const frame = window.document.querySelector(".device-frame");
    expect(["kind", "cutout", "body"].map((name) => frame?.getAttribute(`data-${name}`))).toEqual([
      "tablet",
      "island",
      "silver",
    ]);
  });
});
