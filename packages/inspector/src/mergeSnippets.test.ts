import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { mergeSnippets, Sources } from "./sources";
import type { Snippet } from "./types";

const project = mkdtempSync(join(tmpdir(), "merge-snippets-"));
afterAll(() => rmSync(project, { recursive: true, force: true }));

/** One snippet per line of `file`, from `first` to `last`, as the inspector cuts them before merging. */
function lineSnippets(sources: Sources, file: string, first: number, last: number): Snippet[] {
  const source = sources.files.get(file)!;
  return Array.from({ length: last - first + 1 }, (_, i) => {
    const line = first + i;
    const code = source.text.slice(source.lines[line - 1], source.lines[line]);
    return {
      id: `${file}:${line}-${line}`,
      file,
      startLine: line,
      endLine: line,
      kind: ["animation creation"],
      targets: [line],
      code,
      uniqueInFile: true,
    } as Snippet;
  });
}

describe("mergeSnippets", () => {
  it("merges adjacent snippets into one range and says whether its code appears once in the file", () => {
    const text = ["a();", "b();", "c();", "a();", "b();", "d();", ""].join("\n");
    writeFileSync(join(project, "small.js"), text);
    const sources = new Sources(project);
    const [twice, once] = mergeSnippets(
      [...lineSnippets(sources, "small.js", 1, 2), ...lineSnippets(sources, "small.js", 5, 6)],
      sources,
    );
    expect([twice.id, twice.code, twice.uniqueInFile]).toEqual([
      "small.js:1-2",
      "a();\nb();\n",
      false,
    ]);
    expect([once.id, once.code, once.uniqueInFile, once.targets]).toEqual([
      "small.js:5-6",
      "b();\nd();\n",
      true,
      [5, 6],
    ]);
  });

  // fails without the fix: each merge re-sliced the growing range and counted it across the whole file, so a long run
  // of adjacent snippets in a large file took minutes on the main thread.
  it("a run of thousands of adjacent snippets in a large file merges quickly", () => {
    const lines = Array.from(
      { length: 40_000 },
      (_, i) => `gsap.to("#el${i}", { x: ${i}, duration: 1 });`,
    );
    writeFileSync(join(project, "big.js"), lines.join("\n") + "\n");
    const sources = new Sources(project);
    const snippets = lineSnippets(sources, "big.js", 1, 20_000);
    const started = performance.now();
    const [merged] = mergeSnippets(snippets, sources);
    const ms = performance.now() - started;
    expect([merged.startLine, merged.endLine, merged.uniqueInFile, merged.targets.length]).toEqual([
      1,
      20_000,
      true,
      20_000,
    ]);
    expect(ms).toBeLessThan(2_000);
  });
});
