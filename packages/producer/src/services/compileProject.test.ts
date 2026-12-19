import { mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { compileProject } from "./compileProject.js";

const roots: string[] = [];
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "hf-prepare-"));
  roots.push(root);
  writeFileSync(
    join(root, "index.html"),
    `<!doctype html><html><head></head><body>
    <main data-composition-id="main" data-start="0" data-duration="2" data-width="320" data-height="180"><p>Example</p></main>
    </body></html>`,
  );
  return { root, workDir: join(root, "scratch") };
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

it("compiles the entry and returns static metadata without a render plan", async () => {
  const { root, workDir } = fixture();
  const result = await compileProject(root, { workDir });
  expect(result).toMatchObject({
    width: 320,
    height: 180,
    staticDuration: 2,
    videos: [],
    audios: [],
  });
  expect(result.html).toContain("Example");
  expect(existsSync(join(workDir, "compiled", "index.html"))).toBe(true);
  expect(existsSync(join(workDir, "plan.json"))).toBe(false);
});

it("honors cancellation before creating scratch files", async () => {
  const { root, workDir } = fixture();
  await expect(
    compileProject(root, { workDir, abortSignal: AbortSignal.abort() }),
  ).rejects.toMatchObject({ name: "AbortError" });
  expect(existsSync(workDir)).toBe(false);
});

it("refuses to reuse a directory", async () => {
  const { root } = fixture();
  await expect(compileProject(root, { workDir: root })).rejects.toMatchObject({ code: "EEXIST" });
});
