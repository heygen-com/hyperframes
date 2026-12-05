// @vitest-environment node
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { renderMarkdown } from "./docs.js";

const REPO_ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..", "..", "..", "..");
const EXAMPLES_DIR = join(REPO_ROOT, "registry", "examples");
const EXAMPLES_TOPIC = join(REPO_ROOT, "packages", "cli", "src", "docs", "examples.md");

interface ExampleItem {
  name: string;
  description: string;
}

function registryExamples(): ExampleItem[] {
  return readdirSync(EXAMPLES_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map(
      (entry) =>
        JSON.parse(
          readFileSync(join(EXAMPLES_DIR, entry.name, "registry-item.json"), "utf8"),
        ) as ExampleItem,
    );
}

function topicSections(): Map<string, string> {
  const sections = new Map<string, string>();
  const parts = readFileSync(EXAMPLES_TOPIC, "utf8").split(/^## /m).slice(1);
  for (const part of parts) {
    const [heading = "", ...body] = part.split("\n");
    sections.set(heading.trim(), body.join("\n").trim());
  }
  sections.delete("Custom Templates");
  return sections;
}

describe("docs examples topic", () => {
  it("lists exactly blank and the examples in registry/examples", () => {
    const expected = ["blank", ...registryExamples().map((item) => item.name)].sort();
    expect([...topicSections().keys()].sort()).toEqual(expected);
  });

  it("describes each registry example with its registry-item description", () => {
    const sections = topicSections();
    for (const item of registryExamples()) {
      expect(sections.get(item.name) ?? "").toContain(item.description);
    }
  });
});

describe("docs topics", () => {
  const source = readFileSync(
    join(REPO_ROOT, "packages", "cli", "src", "commands", "docs.ts"),
    "utf8",
  );

  it("has a file for every topic it lists, including motion-blur, audio and transcribe", () => {
    const files = [...source.matchAll(/file: "([^"]+)"/g)].map((match) => match[1] ?? "");
    expect(files).toEqual(expect.arrayContaining(["motion-blur.md", "audio.md", "transcribe.md"]));
    for (const file of files) {
      expect(readdirSync(join(REPO_ROOT, "packages", "cli", "src", "docs"))).toContain(file);
    }
  });
});

describe("renderMarkdown", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  function render(content: string): string {
    const logs: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      logs.push(args.join(" "));
    });
    renderMarkdown(content);
    return logs.join("\n");
  }

  it("strips **bold** markers from output", () => {
    const out = render("This is **bold** text and **another** bold.");
    expect(out).toContain("This is bold text and another bold.");
    expect(out).not.toContain("**");
  });

  it("preserves text without bold markers", () => {
    expect(render("This is normal text without any markup.")).toContain(
      "normal text without any markup.",
    );
  });

  it("handles bold at start of line", () => {
    const out = render("**Hello** world");
    expect(out).toContain("Hello world");
    expect(out).not.toContain("**Hello**");
  });

  it("handles multiple bold sections on same line", () => {
    const out = render("**a** and **b** and **c**");
    expect(out).toMatch(/a and b and c/);
    expect(out).not.toMatch(/\*\*.*\*\*/);
  });

  it("strips bold around inline code in list items", () => {
    const out = render(
      "- **`data-composition-variables`** on the `<html>` root — a JSON **array of declarations**.",
    );
    expect(out).toContain("data-composition-variables");
    expect(out).toContain("array of declarations");
    expect(out).not.toContain("**");
  });

  it("leaves ** inside inline code spans alone", () => {
    expect(render("Compute `2 ** 3` and `4 ** 5`")).toContain("Compute 2 ** 3 and 4 ** 5");
    expect(render("Glob `**/*.md` and `src/**`")).toContain("Glob **/*.md and src/**");
  });

  it("leaves ** alone inside fenced code blocks", () => {
    const out = render(["```js", "const x = 2 ** 3 ** 2;", "```", "after **bold**"].join("\n"));
    expect(out).toContain("const x = 2 ** 3 ** 2;");
    expect(out).toContain("after bold");
  });
});
