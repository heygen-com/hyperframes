// @vitest-environment node
import { afterEach, describe, expect, it, vi } from "vitest";
import { createHistoryHarness, you } from "./__fixtures__/projectHistoryHarness";

// Reading the project's render outputs resolves real paths up the project's folders: on a drive that answers slowly
// (cloud-synced, network, waking up) each read can take seconds, so this stand-in takes 200 ms and counts.
const outputsRead = vi.hoisted(() => ({ calls: 0 }));
vi.mock("../helpers/renderOutputs", async (importOriginal) => {
  const real = await importOriginal<typeof import("../helpers/renderOutputs")>();
  return {
    ...real,
    readRenderOutputsOrNone: (projectDir: string) => {
      outputsRead.calls += 1;
      const until = Date.now() + 200;
      while (Date.now() < until);
      return real.readRenderOutputsOrNone(projectDir);
    },
  };
});

const { project, reset } = createHistoryHarness();

afterEach(async () => {
  await reset();
  outputsRead.calls = 0;
});

describe("noteChange: a watch event never reads the disk", () => {
  // fails without the fix: noteChange asked affectsProjectSignature, which read the render outputs synchronously on
  // the first event of each burst, so a host's main thread froze for as long as a slow drive took to answer.
  it("a change is noted at once with no render-output read, and still becomes a step", async () => {
    const { history, write } = await project({ "index.html": "<h1>Hello</h1>" });
    outputsRead.calls = 0;
    write("index.html", "<h1>Two</h1>");
    const started = performance.now();
    history.noteChange("index.html");
    expect(outputsRead.calls).toBe(0);
    expect(performance.now() - started).toBeLessThan(100);
    await vi.waitFor(() =>
      expect(history.next("back", you)?.files.map((file) => file.path)).toContain("index.html"),
    );
  });

  it("a render output written beside an edit still never becomes part of a step", async () => {
    const { history, write } = await project({
      "index.html": "<h1>Hello</h1>",
      ".hyperframes/render-outputs.json": JSON.stringify({ version: 1, paths: ["out.mp4"] }),
    });
    write("out.mp4", "rendered");
    history.noteChange("out.mp4");
    write("index.html", "<h1>Two</h1>");
    history.noteChange("index.html");
    await vi.waitFor(() =>
      expect(history.next("back", you)?.files.map((file) => file.path)).toContain("index.html"),
    );
    expect(history.next("back", you)?.files.map((file) => file.path)).not.toContain("out.mp4");
  });
});
