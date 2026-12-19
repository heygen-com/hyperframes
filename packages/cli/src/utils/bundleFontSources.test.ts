import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { bundleWithLocalizedFonts } from "./bundleWithLocalizedFonts.js";

vi.mock("./producer.js", () => ({
  loadProducer: async () => ({ injectDeterministicFontFaces: async (html: string) => html }),
}));

it("promotes system primaries in HTML but preserves linked CSS like render", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hf-fonts-"));
  try {
    writeFileSync(join(dir, "style.css"), ".linked { font-family: sans-serif; }");
    writeFileSync(
      join(dir, "index.html"),
      `<html><head><link rel="stylesheet" href="style.css">
       <style>body { font-family: sans-serif; } h1 { font-family: Custom, sans-serif; }</style>
       </head><body><div style="font-family: system-ui">Text</div></body></html>`,
    );
    const html = await bundleWithLocalizedFonts(dir, undefined, { staticGuard: false });
    expect(html).toMatch(/body\s*\{\s*font-family:\s*Inter, sans-serif/);
    expect(html).toContain("Inter, system-ui");
    expect(html).toContain("Custom, sans-serif");
    expect(html).toMatch(/\.linked\s*\{\s*font-family:\s*sans-serif/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
