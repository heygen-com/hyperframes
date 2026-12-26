// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { applyColorGradingScopeUpdate } from "./studioColorGradingScope";
import {
  flushStudioPendingEdits,
  openTrackedStudioEdit,
  trackedStudioEdit,
} from "../utils/studioPendingEdits";
import { claimIdsSeenByFlush, claimSeenByFlushAtStart } from "../utils/trackedClaim.testUtils";

function project(files: Record<string, string>) {
  const showToast = vi.fn();
  return {
    files,
    showToast,
    options: {
      selectedSourceFile: "index.html",
      compositionPaths: Object.keys(files),
      projectId: "p",
      waitForPendingDomEditSaves: async () => {},
      readProjectFile: async (path: string) => files[path] ?? "",
      writeProjectFile: async (path: string, content: string) => {
        files[path] = content;
      },
      recordEdit: async () => {},
      reloadPreview: () => {},
      showToast,
    },
  };
}

describe("applyColorGradingScopeUpdate", () => {
  it("copies a grading to every composition without its unknown preset or color space", async () => {
    const { files, options } = project({
      "index.html": `<video src="a.mp4"></video>`,
      "compositions/b.html": `<img src="b.png" data-color-grading='{"preset":"clean-studio"}'>`,
    });
    const value = JSON.stringify({
      preset: "made-up$'look",
      colorSpace: "made-up-space",
      adjust: { exposure: 0.2 },
    });
    const result = await applyColorGradingScopeUpdate({ ...options, scope: "project", value });
    expect(result).toEqual({ changedFiles: 2, changedElements: 2 });
    const written = JSON.stringify({ adjust: { exposure: 0.2 } }).replace(/"/g, "&quot;");
    expect(files["index.html"]).toBe(`<video src="a.mp4" data-color-grading="${written}"></video>`);
    expect(files["compositions/b.html"]).toBe(`<img src="b.png" data-color-grading="${written}">`);
    expect(Object.values(files).join("")).not.toContain("made-up");
  });

  it("writes nothing when the value is not a serialized grading", async () => {
    const before = `<video src="a.mp4"></video>`;
    const { files, options, showToast } = project({ "index.html": before });
    await applyColorGradingScopeUpdate({ ...options, scope: "project", value: "not json" });
    expect(files["index.html"]).toBe(before);
    expect(showToast).toHaveBeenCalledWith(expect.stringContaining("could not be read"), "error");
  });

  it("waits for pending saves without waiting on itself, then claims under a tracked edit", async () => {
    const { options } = project({ "index.html": `<video src="a.mp4"></video>` });
    const { claimed, flushed } = await claimIdsSeenByFlush((recordEdit) =>
      applyColorGradingScopeUpdate({
        ...options,
        recordEdit,
        waitForPendingDomEditSaves: () => flushStudioPendingEdits().then(() => undefined),
        scope: "project",
        value: JSON.stringify({ adjust: { exposure: 0.2 } }),
      }),
    );
    expect(claimed).toHaveLength(1);
    expect(flushed).toContain(claimed[0]);
  });

  it("is named by a flush started right after it, which waits for its claim", async () => {
    const { options } = project({ "index.html": `<video src="a.mp4"></video>` });
    const { claimed, flushed, flushWaitedForClaim } = await claimSeenByFlushAtStart((recordEdit) =>
      applyColorGradingScopeUpdate({
        ...options,
        recordEdit,
        waitForPendingDomEditSaves: () => flushStudioPendingEdits().then(() => undefined),
        scope: "project",
        value: JSON.stringify({ adjust: { exposure: 0.2 } }),
      }),
    );
    expect(claimed).toHaveLength(1);
    expect(flushed).toContain(claimed?.[0]);
    expect(flushWaitedForClaim).toBe(true);
  });

  describe("while an older save is still writing", () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it("and a duplicate begins during its drain, both finish once that save lands", async () => {
      const { options } = project({ "index.html": `<video src="a.mp4"></video>` });
      let landOlder!: () => void;
      void trackedStudioEdit(() => new Promise<void>((resolve) => (landOlder = resolve)))();
      const finished: string[] = [];
      const grade = applyColorGradingScopeUpdate({
        ...options,
        waitForPendingDomEditSaves: () => flushStudioPendingEdits().then(() => undefined),
        scope: "project",
        value: JSON.stringify({ adjust: { exposure: 0.2 } }),
      }).then(() => finished.push("grade"));
      await vi.advanceTimersByTimeAsync(0);
      const duplicate = openTrackedStudioEdit(() =>
        flushStudioPendingEdits({ onlyCurrent: true }),
      ).then(() => finished.push("duplicate"));
      await vi.advanceTimersByTimeAsync(0);
      landOlder();
      await vi.advanceTimersByTimeAsync(100);
      expect(finished.sort()).toEqual(["duplicate", "grade"]);
      await Promise.all([grade, duplicate]);
    });
  });
});
