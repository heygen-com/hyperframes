// @vitest-environment happy-dom
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { describe, it, expect, vi } from "vitest";
import { openComposition } from "@hyperframes/sdk";
import { createMemoryAdapter } from "@hyperframes/sdk/adapters/memory";
import { parseGsapScriptAcorn } from "@hyperframes/core/gsap-parser-acorn";
import { mergeTweenProperties, useGsapPropertyDebounce } from "./useGsapPropertyDebounce";
import type { DomEditSelection } from "../components/editor/domEditingTypes";
import { flushStudioPendingEdits } from "../utils/studioPendingEdits";

globalThis.IS_REACT_ACT_ENVIRONMENT = true;
vi.mock("../components/editor/manualEditingAvailability", () => ({
  STUDIO_SDK_CUTOVER_ENABLED: true,
  STUDIO_SDK_RESOLVER_SHADOW_ENABLED: false,
}));
vi.mock("../utils/studioTelemetry", () => ({ trackStudioEvent: vi.fn() }));

const HTML = `<!DOCTYPE html><html><head></head><body>
<div id="box" data-hf-id="hf-box" style="opacity:1"></div>
<script data-hf-gsap>
const tl = gsap.timeline({ paused: true });
window.__timelines = { main: tl };
tl.to('#box', { duration: 1, x: 100, y: 50, opacity: 1 });
</script>
</body></html>`;

const FROMTO_HTML = `<!DOCTYPE html><html><head></head><body>
<div id="box" data-hf-id="hf-box" style="opacity:1"></div>
<script data-hf-gsap>
const tl = gsap.timeline({ paused: true });
window.__timelines = { main: tl };
tl.fromTo('#box', { x: 0, y: 0 }, { duration: 1, x: 100, y: 50 });
</script>
</body></html>`;

function tweenProps(comp: { serialize(): string }) {
  const doc = new DOMParser().parseFromString(comp.serialize(), "text/html");
  const parsed = parseGsapScriptAcorn(doc.querySelector("script[data-hf-gsap]")?.textContent ?? "");
  const anim = parsed.animations[0];
  return { id: anim?.id, properties: anim?.properties, fromProperties: anim?.fromProperties };
}

describe("setGsapTween replace semantics (finding #1)", () => {
  it("REGRESSION: a single-key set drops the tween's other animated props", async () => {
    // This documents the bug the merge fixes: setGsapTween REPLACES the property
    // set, so sending only the edited key loses the siblings.
    const comp = await openComposition(HTML, { persist: createMemoryAdapter() });
    const id = tweenProps(comp).id ?? "";
    comp.setGsapTween(id, { properties: { x: 200 } });
    const after = tweenProps(comp);
    expect(after.properties).toEqual({ x: 200 });
    expect(after.properties).not.toHaveProperty("y");
    expect(after.properties).not.toHaveProperty("opacity");
  });
});

describe("mergeTweenProperties (finding #1)", () => {
  it("editing x preserves y and opacity through a real SDK write", async () => {
    const comp = await openComposition(HTML, { persist: createMemoryAdapter() });
    const id = tweenProps(comp).id ?? "";
    // Mirror the send site: merge the single edited prop into the existing set.
    const merged = mergeTweenProperties(comp, id, { x: 200 }, "to");
    expect(merged).toEqual({ x: 200, y: 50, opacity: 1 });
    comp.setGsapTween(id, { properties: merged! });
    const after = tweenProps(comp);
    expect(after.properties).toMatchObject({ x: 200, y: 50, opacity: 1 });
  });

  it("editing a from-property preserves the other from-properties", async () => {
    const comp = await openComposition(FROMTO_HTML, { persist: createMemoryAdapter() });
    const id = tweenProps(comp).id ?? "";
    const merged = mergeTweenProperties(comp, id, { x: 25 }, "from");
    expect(merged).toEqual({ x: 25, y: 0 });
  });

  it("declines to replace the property set when the tween id is unknown", async () => {
    const comp = await openComposition(HTML, { persist: createMemoryAdapter() });
    expect(mergeTweenProperties(comp, "no-such-id", { x: 5 }, "to")).toBeNull();
  });
});

async function mountSdkEditor(html: string, waitForWrite = Promise.resolve()) {
  const open = (content: string) => openComposition(content, { persist: createMemoryAdapter() });
  let sdkSession = await open(html);
  const id = tweenProps(sdkSession).id!;
  const target = { sourceFile: "index.html" } as DomEditSelection;
  let saved = html;
  const writeProjectFile = vi.fn(async (_path: string, content: string) => {
    await waitForWrite;
    saved = content;
  });
  const recordEdit = vi.fn().mockResolvedValue(undefined);
  const fallback = vi.fn();
  let editor!: ReturnType<typeof useGsapPropertyDebounce>;
  function Harness() {
    editor = useGsapPropertyDebounce(fallback, {
      sdkSession,
      sdkDeps: {
        writeProjectFile,
        editHistory: { recordEdit },
        readProjectFile: async () => saved,
        reloadPreview: vi.fn(),
        publishSession: ({ candidate }) => {
          sdkSession = candidate;
          return "published";
        },
      },
    });
    return null;
  }
  const root = createRoot(document.createElement("div"));
  act(() => root.render(React.createElement(Harness)));
  return {
    change: (key: string, value: number) => editor.updateGsapProperty(target, id, key, value),
    changeFrom: (key: string, value: number) =>
      editor.updateGsapFromProperty(target, id, key, value),
    reopen: async () => tweenProps(await open(saved)),
    unmount: () => act(() => root.unmount()),
    writeProjectFile,
    recordEdit,
    fallback,
  };
}

it("reopens both coordinates after one debounced SDK write", async () => {
  const { change, reopen, unmount, fallback, writeProjectFile, recordEdit } =
    await mountSdkEditor(HTML);
  change("x", 10);
  change("x", 12);
  change("y", 25);
  await flushStudioPendingEdits();
  unmount();
  expect(fallback).not.toHaveBeenCalled();
  expect(writeProjectFile).toHaveBeenCalledTimes(1);
  expect(recordEdit).toHaveBeenCalledTimes(1);
  expect((await reopen()).properties).toEqual({ x: 12, y: 25, opacity: 1 });
});

it.each(["to", "from"])(
  "merges a second %s edit while the first SDK save is writing",
  async (side) => {
    let release!: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const editor = await mountSdkEditor(side === "to" ? HTML : FROMTO_HTML, hold);
    const change = side === "to" ? editor.change : editor.changeFrom;
    vi.useFakeTimers();
    try {
      const first = change("x", 12);
      await vi.advanceTimersByTimeAsync(151);
      expect(editor.writeProjectFile).toHaveBeenCalledTimes(1);
      expect(editor.recordEdit).not.toHaveBeenCalled();
      const second = change("y", 25);
      await vi.advanceTimersByTimeAsync(151);
      expect(editor.writeProjectFile).toHaveBeenCalledTimes(1);
      release();
      await Promise.all([first, second, flushStudioPendingEdits()]);
      expect(editor.fallback).not.toHaveBeenCalled();
      expect(editor.writeProjectFile).toHaveBeenCalledTimes(2);
      expect(editor.recordEdit).toHaveBeenCalledTimes(2);
      const reopened = await editor.reopen();
      if (side === "to") {
        expect(reopened.properties).toEqual({ x: 12, y: 25, opacity: 1 });
      } else {
        expect(reopened.fromProperties).toEqual({ x: 12, y: 25 });
        expect(reopened.properties).toEqual({ x: 100, y: 50 });
      }
    } finally {
      release();
      editor.unmount();
      vi.useRealTimers();
    }
  },
);

it("keeps sibling properties when an unrelated inline script also calls set", async () => {
  const editor = await mountSdkEditor(
    HTML.replace("<body>", "<body><script>new Map().set('a',1)</script>"),
  );
  editor.change("y", 25);
  await flushStudioPendingEdits();
  editor.unmount();
  expect(editor.fallback).not.toHaveBeenCalled();
  expect(editor.writeProjectFile).toHaveBeenCalledTimes(1);
  expect((await editor.reopen()).properties).toEqual({ x: 100, y: 25, opacity: 1 });
});

it("uses the existing server mutation when two scripts match the same animation", async () => {
  const timeline = HTML.slice(HTML.indexOf("<script"), HTML.indexOf("</script>") + 9);
  const editor = await mountSdkEditor(HTML.replace("</body>", timeline + "</body>"));
  editor.change("x", 12);
  editor.change("y", 25);
  await flushStudioPendingEdits();
  editor.unmount();
  expect(editor.writeProjectFile).not.toHaveBeenCalled();
  expect(editor.fallback).toHaveBeenCalledTimes(1);
  expect(editor.fallback).toHaveBeenCalledWith(
    expect.anything(),
    expect.objectContaining({
      type: "update-properties",
      properties: { x: 12, y: 25 },
    }),
    expect.anything(),
  );
});
