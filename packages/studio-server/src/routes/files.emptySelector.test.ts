import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { afterEach, expect, it } from "vitest";
import { registerFileRoutes } from "./files";
import { stubAdapter } from "./stubAdapter.test-helpers";

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// linkedom 0.18.15 also matches `:empty` on an element that holds only whitespace. Chrome does not.
it("deleting an animation on `:empty` leaves an element with only a line break untouched", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hf-empty-selector-"));
  tempDirs.push(dir);
  writeFileSync(
    join(dir, "index.html"),
    `<html><body>
<div id="empty" class="x" style="opacity: 0"></div>
<div id="line-break" class="x" style="opacity: 0">
</div>
<script>
const tl = gsap.timeline({ paused: true });
tl.to(".x:empty", { opacity: 1, duration: 1 }, 0);
</script>
</body></html>`,
  );
  const app = new Hono();
  registerFileRoutes(app, stubAdapter(dir));

  const listed = await app.request("/projects/demo/gsap-animations/index.html");
  const { animations }: { animations: Array<{ id: string }> } = await listed.json();
  const deleted = await app.request("/projects/demo/gsap-mutations/index.html", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      type: "delete",
      animationId: animations[0]?.id,
      stripStudioEdits: true,
    }),
  });

  expect(deleted.status).toBe(200);
  const saved = readFileSync(join(dir, "index.html"), "utf8");
  expect(saved).toMatch(/id="empty"[^>]*style="opacity:1"/);
  expect(saved).toMatch(/id="line-break"[^>]*style="opacity: 0"/);
});
