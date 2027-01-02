// @vitest-environment happy-dom
import React, { act } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { liveTime, usePlayerStore } from "../store/playerStore";
import type { TimelineElement } from "../store/timelineElement";
import { PreviewSeekBar } from "./PreviewSeekBar";
import {
  activeChapterLabel,
  deriveChapterSegments,
  deriveScrubberMarkers,
  formatPreciseTime,
  keyboardSeekTarget,
} from "./scrubberMarkers";
import { createHappyDomRootHarness } from "./testRootHarness";

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const { mount } = createHappyDomRootHarness();

function makeElement(
  overrides: Partial<TimelineElement> & { id: string; start: number },
): TimelineElement {
  return {
    tag: "div",
    kind: "composition",
    label: overrides.id,
    duration: 5,
    track: 0,
    ...overrides,
  };
}

beforeEach(() => {
  usePlayerStore.setState({ currentTime: 0, duration: 20, elements: [] });
});

it("marks keyboard and released seeks as settled and pointer scrubbing as interactive", () => {
  const host = document.createElement("div");
  document.body.append(host);
  const onSeek = vi.fn();
  act(() => mount(host).render(<PreviewSeekBar duration={10} disabled={false} onSeek={onSeek} />));
  const input = host.querySelector("input")!;
  const change = (value: number) => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
      input,
      String(value),
    );
    input.dispatchEvent(new Event("input", { bubbles: true }));
  };
  act(() => {
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    change(1);
  });
  expect(onSeek).toHaveBeenLastCalledWith(1, { settled: true });
  act(() => {
    input.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    change(2);
  });
  expect(onSeek).toHaveBeenLastCalledWith(2, { settled: false });
  act(() => {
    input.dispatchEvent(new PointerEvent("pointerup", { bubbles: true }));
  });
  expect(onSeek).toHaveBeenLastCalledWith(2, { settled: true });
  act(() => {
    input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    change(3);
  });
  expect(onSeek).toHaveBeenLastCalledWith(3, { settled: true });
});

describe("Studio Console PreviewSeekBar", () => {
  it("derives deduplicated scene markers and chapter segments from timeline elements", () => {
    const els = [
      makeElement({ id: "scene1-logo-intro", start: 0 }),
      makeElement({ id: "scene2-4-canvas", start: 1.5, kind: "composition" }),
      makeElement({ id: "captions", start: 1.55, kind: "element" }),
      makeElement({ id: "scene5-logo-outro", start: 14, kind: "composition" }),
    ];
    const markers = deriveScrubberMarkers(els, 20);
    expect(markers).toHaveLength(2);
    expect(markers[0]).toMatchObject({ time: 1.5, label: "Scene 2 4 Canvas", kind: "scene" });
    expect(markers[1]).toMatchObject({ time: 14, label: "Scene 5 Logo Outro", kind: "highlight" });

    const segments = deriveChapterSegments(markers, 20);
    expect(segments.map((s) => [s.start, s.end, s.label])).toEqual([
      [0, 1.5, "Intro"],
      [1.5, 14, "Scene 2 4 Canvas"],
      [14, 20, "Scene 5 Logo Outro"],
    ]);
    expect(activeChapterLabel(7, segments)).toBe("Scene 2 4 Canvas");
    expect(formatPreciseTime(14.05)).toBe("00:14.0");
  });

  it.each(["NFC", "NFD"])("keeps accented words whole in marker labels (%s)", (form) => {
    const markers = deriveScrubberMarkers(
      [
        makeElement({ id: "música_fondo".normalize(form), start: 2 }),
        makeElement({ id: "señor-ñandú".normalize(form), start: 8 }),
      ],
      20,
    );
    expect(markers.map((marker) => marker.label)).toEqual(
      ["Música Fondo", "Señor Ñandú"].map((label) => label.normalize(form)),
    );
  });

  it("renders chapter segments and clickable scene markers with hover tooltip", () => {
    usePlayerStore.setState({
      currentTime: 7,
      duration: 20,
      elements: [
        makeElement({ id: "scene1-logo-intro", start: 0 }),
        makeElement({ id: "scene2-4-canvas", start: 1.5 }),
        makeElement({ id: "scene5-logo-outro", start: 14 }),
      ],
    });
    const host = document.createElement("div");
    document.body.append(host);
    const onSeek = vi.fn();
    act(() =>
      mount(host).render(<PreviewSeekBar duration={20} disabled={false} onSeek={onSeek} />),
    );

    const segs = host.querySelectorAll('[data-testid="preview-seek-segments"] > .hf-scrubber-seg');
    expect(segs).toHaveLength(3);

    const markers = host.querySelectorAll<HTMLButtonElement>('[data-testid="preview-seek-marker"]');
    expect(markers).toHaveLength(2);
    expect(markers[1]!.getAttribute("data-marker-kind")).toBe("highlight");
    expect(host.querySelector('[data-testid="preview-seek-markers"]')).not.toBeNull();

    act(() => {
      markers[1]!.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    });
    const tip = host.querySelector('[data-testid="preview-seek-tip"]')!;
    expect(tip.getAttribute("data-visible")).toBe("true");
    expect(tip.textContent).toContain("00:14.0");
    expect(tip.textContent).toContain("Scene 5 Logo Outro");

    act(() => markers[1]!.click());
    expect(onSeek).toHaveBeenCalledWith(14, { settled: true });
  });

  it("supports Home, End, Shift+Arrow, and Page keys while rotating the knurled dial on liveTime", () => {
    const host = document.createElement("div");
    document.body.append(host);
    const onSeek = vi.fn();
    act(() =>
      mount(host).render(<PreviewSeekBar duration={20} disabled={false} onSeek={onSeek} />),
    );
    const input = host.querySelector("input")!;
    const knob = host.querySelector<HTMLDivElement>('[data-testid="preview-seek-knob"]')!;
    expect(host.querySelector('[data-testid="preview-seek-markers"]')).toBeNull();

    act(() => liveTime.notify(10));
    expect(knob.style.left).toBe("50%");
    expect(knob.style.getPropertyValue("--hf-knob-angle")).toBe("284.0deg");

    act(() => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true }));
    });
    expect(onSeek).toHaveBeenLastCalledWith(20, { settled: true });

    act(() => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true }));
    });
    expect(onSeek).toHaveBeenLastCalledWith(0, { settled: true });

    act(() => {
      input.dispatchEvent(
        new KeyboardEvent("keydown", { key: "ArrowRight", shiftKey: true, bubbles: true }),
      );
    });
    expect(onSeek).toHaveBeenLastCalledWith(1, { settled: true });

    expect(keyboardSeekTarget("PageUp", false, 5, 20)).toBe(7);
    expect(keyboardSeekTarget("PageDown", false, 1, 20)).toBe(0);
    expect(keyboardSeekTarget("Escape", false, 5, 20)).toBeNull();
  });
});
