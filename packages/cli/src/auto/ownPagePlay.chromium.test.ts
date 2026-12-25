import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { onOwnPage } from "./ownPage.js";
import { AddedInPlay } from "./pageAdded.js";
import { pagePolicy, withPagePolicy } from "./pagePolicy.js";
import { useTemplates } from "./sameOrigin.js";

const executablePath = process.env.PUPPETEER_EXECUTABLE_PATH;

// The runtime runs these after fonts, a module last, as it runs every bundled page.
const index = (plays: string) => `<!doctype html>
<html><head><meta charset="utf-8"><style>#title { color: #fff; }</style></head><body>
<div id="root" data-composition-id="main" data-width="320" data-height="180" data-duration="1">
  <h1 id="title">Title</h1>
</div>
<script src="gsap.min.js"></script>
<script type="module">window.__moduleRan = true;</script>
<script>
  const tl = gsap.timeline({ paused: true });
  tl.to("#title", { x: 10, duration: 1 });
  window.__timelines = { main: tl };
  ${plays}
</script>
</body></html>`;

const BUILT = `const s = document.createElement("script");
  s.text = ["window.__ra", "n = 1"].join("");
  document.body.append(s);`;

describe.runIf(executablePath)("a bundled project played in Chrome for the check", () => {
  const dirs: string[] = [];
  const project = (plays: string) => {
    const dir = mkdtempSync(join(tmpdir(), "own-page-play-"));
    dirs.push(dir);
    writeFileSync(join(dir, "index.html"), index(plays));
    const core = createRequire(resolve(__dirname, "../../../core/package.json"));
    copyFileSync(core.resolve("gsap/dist/gsap.min.js"), join(dir, "gsap.min.js"));
    useTemplates(dir, async () => [index("")]);
    return dir;
  };
  afterAll(() => {
    for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
  });
  const opening = { bind: "the test", ready: "for the test" };

  it("keeps a page that runs only what it was served with, the runtime's and the check's own code", async () => {
    const looked = await onOwnPage(project(""), opening, async (page) => {
      await page.addScriptTag({ content: "window.__audit = 1;" });
      return page.evaluate(() => Reflect.get(window, "__moduleRan"));
    });
    expect(looked).toBe(true);
  }, 90_000);

  it("plays a page that carries the policy Auto writes, with the runtime's and the check's own code", async () => {
    const dir = project("");
    writeFileSync(join(dir, "index.html"), await withPagePolicy(index("")));
    const looked = await onOwnPage(dir, opening, async (page) => {
      await page.addScriptTag({ content: "window.__audit = 1;" });
      return page.evaluate(() => {
        const timelines = Reflect.get(window, "__timelines") as Record<
          string,
          { seek(at: number): void }
        >;
        timelines.main?.seek(0.5);
        return {
          module: Reflect.get(window, "__moduleRan"),
          audit: Reflect.get(window, "__audit"),
          policy: document.querySelector("meta[http-equiv]")?.getAttribute("content"),
          moved: getComputedStyle(document.getElementById("title")!).transform,
        };
      });
    });
    expect(looked).toMatchObject({ module: true, audit: 1, policy: pagePolicy() });
    expect(looked.moved).not.toBe("none");
  }, 90_000);

  // The module waits until the classic script has run; the classic script gives it its own served code to run.
  it("runs a waiting script's served code though an earlier script rewrote it", async () => {
    const rewrite = `const later = document.querySelector('script[type="text/hf-after-fonts+module"]');
  if (later) later.textContent = document.currentScript.text;`;
    const looked = await onOwnPage(project(rewrite), opening, async (page) =>
      page.evaluate(() => Reflect.get(window, "__moduleRan")),
    );
    expect(looked).toBe(true);
  }, 90_000);

  it("refuses a page whose own script runs code it builds as it plays", async () => {
    const err = await onOwnPage(project(BUILT), opening, async () => "looked").catch(
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(AddedInPlay);
    expect(String(err)).toMatch(/a <script> with code the page was not served with/);
  }, 90_000);
});
