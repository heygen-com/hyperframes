import { MAX_COMPOSITION_HTML_BYTES } from "@hyperframes/core/compiler/composition-size-limit";
import { afterEach, describe, expect, it } from "vitest";
import {
  closeSync,
  ftruncateSync,
  mkdtempSync,
  openSync,
  readFileSync,
  statSync,
  truncateSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stampFileHfIds, stampProjectHfIds, stampProjectHfIdsAsync } from "./hfIdPersist.js";

const PAGE = '<main data-composition-id="c"><div class="clip"><span>Hi</span></div></main>';
const dirs: string[] = [];

function project(pages: number): string {
  const dir = mkdtempSync(join(tmpdir(), "hf-yield-"));
  dirs.push(dir);
  for (let i = 0; i < pages; i++) writeFileSync(join(dir, `p${i}.html`), PAGE);
  return dir;
}

const stamped = (dir: string) =>
  readdirSync(dir).filter(
    (f) => f.endsWith(".html") && /data-hf-id=/.test(readFileSync(join(dir, f), "utf-8")),
  ).length;

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("stampProjectHfIdsAsync", () => {
  it("lets the event loop run before the pass is done", async () => {
    const dir = project(40);
    let doneWhenTimerFired = -1;
    const pass = stampProjectHfIdsAsync(dir);
    setImmediate(() => (doneWhenTimerFired = stamped(dir)));
    await pass;

    expect(doneWhenTimerFired).toBeGreaterThanOrEqual(0);
    expect(doneWhenTimerFired).toBeLessThan(40);
    expect(stamped(dir)).toBe(40);
  });

  it("stamps exactly what the synchronous pass stamps", async () => {
    const [sync, async] = [project(5), project(5)];
    stampProjectHfIds(sync);
    await stampProjectHfIdsAsync(async);

    const read = (dir: string) =>
      readdirSync(dir)
        .sort()
        .map((f) => f);
    expect(stamped(async)).toBe(5);
    expect(read(async)).toEqual(read(sync));
    expect(readFileSync(join(async, "p3.html"), "utf-8")).toBe(
      readFileSync(join(sync, "p3.html"), "utf-8"),
    );
  });
});

it.each([stampProjectHfIds, stampProjectHfIdsAsync])(
  "skips an oversized page without recording it or missing a neighboring page with %s",
  async (stamp) => {
    const dir = project(2);
    const oversized = join(dir, "p0.html");
    truncateSync(oversized, MAX_COMPOSITION_HTML_BYTES + 1);
    const boundary = join(dir, "boundary.html");
    writeFileSync(boundary, "");
    truncateSync(boundary, MAX_COMPOSITION_HTML_BYTES);
    await stamp(dir);
    const record = JSON.parse(
      readFileSync(join(dir, ".hyperframes", "hf-ids-stamped.json"), "utf8"),
    );
    expect(Object.keys(record).sort()).toEqual(["boundary.html", "p1.html"]);
    expect(readFileSync(join(dir, "p1.html"), "utf8")).toContain("data-hf-id");
    expect(stampFileHfIds(oversized)).toBeNull();
    const fd = openSync(oversized, "r+");
    try {
      const bytes = readFileSync(fd);
      expect(bytes.length).toBe(MAX_COMPOSITION_HTML_BYTES + 1);
      expect(bytes.toString("utf8", 0, PAGE.length)).toBe(PAGE);
      ftruncateSync(fd, PAGE.length);
    } finally {
      closeSync(fd);
    }
    await stamp(dir);
    expect(readFileSync(oversized, "utf8")).toContain("data-hf-id");
  },
);

it("keeps a page within the compiler limit when its new IDs would push it over", () => {
  const file = join(project(1), "p0.html");
  const page = PAGE + "<!--" + "x".repeat(MAX_COMPOSITION_HTML_BYTES - PAGE.length - 7) + "-->";
  writeFileSync(file, page);
  const stamped = stampFileHfIds(file);
  expect(stamped?.includes("data-hf-id")).toBe(true);
  expect(statSync(file).size).toBe(MAX_COMPOSITION_HTML_BYTES);
  expect(readFileSync(file, "utf8") === page).toBe(true);
});
