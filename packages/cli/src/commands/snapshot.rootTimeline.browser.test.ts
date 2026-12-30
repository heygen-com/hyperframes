import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runCommand } from "citty";
import { expect, it, vi } from "vitest";
import snapshotCommand from "./snapshot.js";

const core = createRequire(resolve(__dirname, "../../../core/package.json"));
const animation = `
  const tl = gsap.timeline({ paused: true });
  tl.fromTo("#title", { opacity: 0 }, { opacity: 1, duration: 1 });
`;

async function snapshot(script: string, attributes = "") {
  const dir = mkdtempSync(join(tmpdir(), "hf-snapshot-root-"));
  const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  try {
    copyFileSync(core.resolve("gsap/dist/gsap.min.js"), join(dir, "gsap.min.js"));
    writeFileSync(
      join(dir, "index.html"),
      `<!doctype html><html><body>
<div data-composition-id="opening" data-start="0" data-duration="3" data-width="320" data-height="180" ${attributes}>
  <h1 id="title" class="clip" data-start="0" data-duration="3" data-track-index="0">Title</h1>
</div>
<script src="gsap.min.js"></script>
<script>${script}</script></body></html>`,
    );
    await runCommand(snapshotCommand, {
      rawArgs: [
        dir,
        "--at",
        "0.5,1",
        "--no-end",
        "--json",
        "--output",
        join(dir, "out"),
        "--no-browser-gpu",
      ],
    });
    expect(log).toHaveBeenCalledTimes(1);
    const result = JSON.parse(String(log.mock.calls[0]?.[0]));
    expect(result.ok).toBe(true);
    expect(result.frames).toHaveLength(2);
    return { warnings: result.warnings ?? [], stderr: warn.mock.calls.flat().join("\n") };
  } finally {
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  }
}

it("warns once when a paused animation never registers, even without an exception", async () => {
  const { warnings, stderr } = await snapshot(animation);
  expect(warnings).toEqual([expect.stringContaining('window.__timelines["opening"]')]);
  expect(stderr).toContain(warnings[0]);
}, 120_000);

it.each([
  ["clip timing alone", "", ""],
  ["Web Animations", 'document.querySelector("#title").animate({ opacity: [0, 1] }, 1000)', ""],
  ["an explicit opt-out", animation, "data-no-timeline"],
  ["a registered root", animation + "window.__timelines.opening = tl;", ""],
  ["a sole fallback timeline", animation + "window.__timelines.scene = tl;", ""],
])(
  "stays quiet for %s",
  async (_, script, attributes) => {
    const { warnings, stderr } = await snapshot(script, attributes);
    expect(warnings).toEqual([]);
    expect(stderr).not.toContain("root timeline");
  },
  120_000,
);
