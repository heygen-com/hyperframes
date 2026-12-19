import { expect, it, vi } from "vitest";
import { parseHTML } from "./linkedom.js";

// In a file of its own: both copies patch the one linkedom that every later test in a file would use.
it("reads a drawing the same when a second copy of linkedom.ts is loaded", async () => {
  const drawing = "<svg><g><svg/><path/><circle/></g><desc/><rect/></svg>";
  const html = `<!DOCTYPE html><html><head></head><body>${drawing}</body></html>`;
  const once = parseHTML(html).document.toString();
  vi.resetModules();
  const second = await import("./linkedom.js");
  expect(second.parseHTML(html).document.toString()).toBe(once);
  expect(once).toContain("<svg></svg><path /><circle /></g><desc></desc><rect /></svg>");
});
