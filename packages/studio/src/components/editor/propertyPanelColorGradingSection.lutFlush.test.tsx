// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { openStudioEdit, type StudioEditIds } from "../../utils/studioPendingEdits";
import { claimSeenByFlushAtStart } from "../../utils/trackedClaim.testUtils";
import type { DomEditSelection } from "./domEditing";
import { ColorGradingSection } from "./propertyPanelColorGradingSection";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  vi.useRealTimers();
  document.body.innerHTML = "";
});

function videoClip(id: string, dataAttributes: Record<string, string>): DomEditSelection {
  return {
    element: document.createElement("video"),
    id,
    selector: `#${id}`,
    label: "Clip",
    tagName: "video",
    sourceFile: "index.html",
    compositionPath: "index.html",
    dataAttributes,
  } as unknown as DomEditSelection;
}

it("saves a LUT Strength drag that a flush commits under an id the flush names and waits on", async () => {
  let claim: (editIds: StudioEditIds) => Promise<void> = async () => {};
  const onSetAttributeQuiet = vi.fn(() => claim(openStudioEdit((ids) => ids)));
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const render = (element: DomEditSelection) =>
    act(() =>
      root.render(
        <ColorGradingSection
          projectId="project"
          element={element}
          assets={[]}
          onSetAttributeQuiet={onSetAttributeQuiet}
        />,
      ),
    );
  render(videoClip("plain", {}));
  const lut = JSON.stringify({ lut: { src: "assets/luts/custom.cube", intensity: 1 } });
  render(videoClip("looked", { "color-grading": lut }));
  const lutToggle = Array.from(host.querySelectorAll("button")).find((button) =>
    button.textContent?.includes("Custom LUT"),
  );
  act(() => lutToggle?.click());
  const slider = Array.from(host.querySelectorAll<HTMLInputElement>('input[type="range"]')).find(
    (input) => input.parentElement?.parentElement?.textContent?.includes("LUT Strength"),
  );
  if (!slider) throw new Error("expected the LUT Strength slider");
  const { claimed, flushed, flushWaitedForClaim } = await claimSeenByFlushAtStart(
    async (recordEdit) => {
      claim = (editIds) => recordEdit({ label: "Grade", files: {}, editIds });
      act(() => {
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(
          slider,
          "40",
        );
        slider.dispatchEvent(new Event("input", { bubbles: true }));
      });
    },
  );
  expect(claimed).toHaveLength(1);
  expect(flushed).toContain(claimed?.[0]);
  expect(flushWaitedForClaim).toBe(true);
  act(() => root.unmount());
});

function startImport(attributes: Record<string, string> = {}) {
  const upload = Promise.withResolvers<string[]>();
  const save = vi.fn();
  const clip = videoClip("clip", attributes);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const render = (element: DomEditSelection) =>
    act(() =>
      root.render(
        <ColorGradingSection
          projectId="project"
          element={element}
          assets={["assets/luts/chosen.cube"]}
          onImportAssets={() => upload.promise}
          onSetAttributeQuiet={save}
        />,
      ),
    );
  render(clip);
  const toggle = Array.from(host.querySelectorAll("button")).find((button) =>
    button.textContent?.includes("Custom LUT"),
  );
  act(() => toggle?.click());
  const input = host.querySelector<HTMLInputElement>('input[type="file"]')!;
  Object.defineProperty(input, "files", { value: [new File(["cube data"], "x.cube")] });
  act(() => {
    input.dispatchEvent(new Event("change", { bubbles: true }));
  });
  const exposure = host.querySelector<HTMLInputElement>(
    'input[aria-label="Exposure"][type="range"]',
  )!;
  const adjust = () =>
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(
        exposure,
        "200",
      );
      exposure.dispatchEvent(new Event("input", { bubbles: true }));
    });
  const finish = (assets = ["assets/luts/x.cube"]) => act(async () => upload.resolve(assets));
  return { adjust, exposure, save, finish, render, clip, root, host };
}

it.each([0, 50])(
  "saves both edits when the LUT arrives %i ms after an exposure drag",
  async (delay) => {
    const { adjust, save, finish, root } = startImport();
    try {
      adjust();
      act(() => {
        vi.advanceTimersByTime(delay);
      });
      await finish();
      act(() => {
        vi.advanceTimersByTime(500);
      });
      expect(save).toHaveBeenCalledTimes(1);
      expect(JSON.parse(save.mock.calls[0][1])).toMatchObject({
        adjust: { exposure: 2 },
        lut: { src: "assets/luts/x.cube", intensity: 1 },
      });
    } finally {
      act(() => root.unmount());
    }
  },
);

it("discards the old slider draft when a failed save restores the starting exposure", async () => {
  const { adjust, exposure, save, finish, root } = startImport();
  try {
    await finish();
    adjust();
    act(() => {
      vi.advanceTimersByTime(500);
    });
    expect(exposure.value).toBe("200");
    act(() => save.mock.calls[0][2](false));
    expect(exposure.value).toBe("0");
  } finally {
    act(() => root.unmount());
  }
});

it("does not apply a late LUT to the same clip id in a different file", async () => {
  const { render, clip, save, finish, root } = startImport();
  render({ ...clip, sourceFile: "other.html" });
  await finish();
  act(() => root.unmount());
  expect(save).not.toHaveBeenCalled();
});

it("does not write a late import after the selection unmounts", async () => {
  const { save, finish, root } = startImport();
  act(() => root.unmount());
  await finish();
  act(() => {
    vi.advanceTimersByTime(500);
  });
  expect(save).not.toHaveBeenCalled();
});

it("leaves the grade alone if the upload returns no LUT", async () => {
  const { save, finish, root } = startImport();
  await finish(["assets/photo.jpg"]);
  act(() => root.unmount());
  expect(save).not.toHaveBeenCalled();
});

it("keeps a later LUT choice when an earlier import finishes", async () => {
  const { host, save, finish, root } = startImport();
  try {
    const select = host.querySelector<HTMLSelectElement>('select[title="Uploaded .cube LUT"]')!;
    act(() => {
      select.value = "assets/luts/chosen.cube";
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(select.value).toBe("assets/luts/chosen.cube");
    await finish();
    act(() => {
      vi.advanceTimersByTime(400);
    });
    expect(save).toHaveBeenCalledTimes(1);
    expect(JSON.parse(save.mock.calls[0][1]).lut.src).toBe("assets/luts/chosen.cube");
  } finally {
    act(() => root.unmount());
  }
});

it("finishes an import after changing the strength of the previous LUT", async () => {
  const { host, save, finish, root } = startImport({
    "color-grading": JSON.stringify({ lut: { src: "assets/luts/chosen.cube", intensity: 1 } }),
  });
  try {
    const strength = host.querySelector<HTMLInputElement>(
      'input[aria-label="LUT Strength"][type="range"]',
    )!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(
        strength,
        "60",
      );
      strength.dispatchEvent(new Event("input", { bubbles: true }));
    });
    act(() => {
      vi.advanceTimersByTime(400);
    });
    expect(JSON.parse(save.mock.calls[0][1]).lut).toEqual({
      src: "assets/luts/chosen.cube",
      intensity: 0.6,
    });
    await finish();
    act(() => {
      vi.advanceTimersByTime(400);
    });
    expect(JSON.parse(save.mock.lastCall![1]).lut).toEqual({
      src: "assets/luts/x.cube",
      intensity: 1,
    });
  } finally {
    act(() => root.unmount());
  }
});
