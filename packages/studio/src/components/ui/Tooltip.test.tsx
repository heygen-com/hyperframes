// @vitest-environment happy-dom

/**
 * Tooltip a11y contract Base UI must not lose: focus opens it, Escape
 * dismisses it (WCAG 1.4.13), aria-describedby ties trigger to bubble (4.1.2).
 */
import React, { act } from "react";
import { afterEach, expect, it } from "vitest";
import { cleanupMounted, mountHost } from "./mountHost.testHelpers";
import { Tooltip } from "./Tooltip";

afterEach(cleanupMounted);

function mount(): HTMLElement {
  const host = mountHost(
    <Tooltip label="Selection tool (V)" delay={0}>
      <button type="button" data-testid="trigger">
        V
      </button>
    </Tooltip>,
  );
  const trigger = host.querySelector<HTMLElement>('[data-testid="trigger"]');
  if (!trigger) throw new Error("trigger not rendered");
  return trigger;
}

/** Base UI opens and closes across a task, not synchronously. */
async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

/** Browsers send hover to the wrapper, never to a disabled control inside it. */
function hover(trigger: HTMLElement): void {
  const box = trigger.parentElement ?? trigger;
  act(() => {
    box.dispatchEvent(new PointerEvent("pointerenter", { bubbles: false, composed: true }));
    box.dispatchEvent(new MouseEvent("mouseenter", { bubbles: false, composed: true }));
    box.dispatchEvent(new MouseEvent("mousemove", { bubbles: true, composed: true }));
  });
}

function bubble(): HTMLElement | null {
  return document.querySelector<HTMLElement>('[role="tooltip"]');
}

it("opens on focus and describes its trigger", async () => {
  const trigger = mount();

  expect(bubble()).toBeNull();
  act(() => trigger.focus());
  await settle();

  const tip = bubble();
  expect(tip?.textContent).toBe("Selection tool (V)");
  expect(trigger.getAttribute("aria-describedby")).toBe(tip?.id);
});

it("opens on pointer hover", async () => {
  const trigger = mount();

  hover(trigger);
  await settle();

  expect(bubble()?.textContent).toBe("Selection tool (V)");
});

it("closes on Escape and drops the description", async () => {
  const trigger = mount();
  act(() => trigger.focus());
  await settle();
  expect(bubble()).not.toBeNull();

  act(() => {
    document.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Escape", bubbles: true, composed: true }),
    );
  });
  await settle();

  expect(bubble()).toBeNull();
  expect(trigger.getAttribute("aria-describedby")).toBeNull();
});

it("opens on hover over a disabled child", async () => {
  const host = mountHost(
    <Tooltip label="Rendering" delay={0}>
      <button type="button" disabled data-testid="off">
        Export
      </button>
    </Tooltip>,
  );
  const off = host.querySelector<HTMLElement>('[data-testid="off"]');
  if (!off) throw new Error("trigger not rendered");

  hover(off);
  await settle();

  expect(bubble()?.textContent).toBe("Rendering");
});

it("wraps its child in a box-less span so a disabled child still gets hover", () => {
  const trigger = mount();

  expect(trigger.tagName).toBe("BUTTON");
  expect(trigger.parentElement?.tagName).toBe("SPAN");
  expect(trigger.parentElement?.className).toBe("contents");
  expect(trigger.parentElement?.parentElement?.parentElement).toBe(document.body);
});

it("leaves a label unclamped unless it is given lines", async () => {
  const trigger = mount();
  act(() => trigger.focus());
  await settle();

  expect(bubble()?.className).toContain("whitespace-pre-line");
  expect(bubble()?.className).not.toContain("max-w-[300px]");
  expect(bubble()?.querySelector("span")).toBeNull();
});

it("wraps a long label at a reading width and cuts it at its lines", async () => {
  const label = "Make a 30 second launch promo for the spring release. ".repeat(6).trim();
  const host = mountHost(
    <Tooltip label={label} delay={0} lines={3}>
      <button type="button" data-testid="long">
        P
      </button>
    </Tooltip>,
  );
  act(() => host.querySelector<HTMLElement>('[data-testid="long"]')?.focus());
  await settle();

  const tip = bubble();
  expect(tip?.className).toContain("whitespace-pre-line");
  expect(tip?.className, "a long URL or path breaks too").toContain("break-words");
  expect(tip?.className).toContain("max-w-[300px]");
  expect(tip?.className).not.toContain("whitespace-nowrap");
  const text = tip?.querySelector<HTMLElement>("span");
  expect(text?.textContent).toBe(label);
  expect(text?.className).toBe("line-clamp-(--tooltip-lines)");
  expect(text?.style.getPropertyValue("--tooltip-lines")).toBe("3");
});

it("preserves explicit line breaks in labels with and without lines", async () => {
  const label = "Export video\n1920 x 1080 at 30 fps";
  const openTip = async (lines?: number) => {
    const host = mountHost(
      <Tooltip label={label} delay={0} lines={lines}>
        <button type="button" data-testid="multiline">
          M
        </button>
      </Tooltip>,
    );
    act(() => host.querySelector<HTMLElement>('[data-testid="multiline"]')?.focus());
    await settle();
    const tip = bubble();
    if (!tip) throw new Error("tooltip did not open");
    return tip;
  };

  const unclamped = await openTip();
  expect(unclamped.className).toContain("whitespace-pre-line");
  expect(unclamped.className).not.toContain("whitespace-nowrap");
  expect(unclamped.textContent).toBe(label);

  cleanupMounted();

  const clamped = await openTip(3);
  expect(clamped.className).toContain("whitespace-pre-line");
  expect(clamped.className).not.toContain("whitespace-normal");
  expect(clamped.className).toContain("max-w-[300px]");
  expect(clamped.className).toContain("break-words");
  expect(clamped.textContent).toBe(label);
});

async function openWithShortcut(shortcut: string, lines?: number): Promise<HTMLElement> {
  const host = mountHost(
    <Tooltip label="Undo" shortcut={shortcut} lines={lines} delay={0}>
      <button type="button" data-testid="undo">
        U
      </button>
    </Tooltip>,
  );
  act(() => host.querySelector<HTMLElement>('[data-testid="undo"]')?.focus());
  await settle();
  const tip = bubble();
  if (!tip) throw new Error("tooltip did not open");
  return tip;
}

const chips = (tip: HTMLElement) => Array.from(tip.querySelectorAll("kbd"), (k) => k.textContent);

it.each([
  ["Ctrl+Shift+Z", ["Ctrl", "Shift", "Z"]],
  ["⌘⇧Z", ["⌘", "⇧", "Z"]],
  ["N", ["N"]],
  ["Ctrl++", ["Ctrl", "+"]],
  ["Space", ["Space"]],
])("draws %s as one key chip per key after the label", async (shortcut, keys) => {
  const tip = await openWithShortcut(shortcut);

  expect(chips(tip)).toEqual(keys);
  expect(tip.querySelector("kbd")?.parentElement?.getAttribute("aria-hidden")).toBe("true");
});

it("reads the label, then the shortcut, as one phrase", async () => {
  const tip = await openWithShortcut("Ctrl+Shift+Z");

  expect(tip.getAttribute("aria-label")).toBe("Undo, Ctrl+Shift+Z");
  expect(document.querySelector('[data-testid="undo"]')?.getAttribute("aria-describedby")).toBe(
    tip.id,
  );
});

it("draws no key chips without a shortcut", async () => {
  const trigger = mount();
  act(() => trigger.focus());
  await settle();

  expect(bubble()?.querySelector("kbd")).toBeNull();
  expect(bubble()?.textContent).toBe("Selection tool (V)");
  expect(bubble()?.hasAttribute("aria-label")).toBe(false);
});

it("keeps the shortcut on a label cut at its lines", async () => {
  const tip = await openWithShortcut("K", 2);

  expect(tip.querySelector(".line-clamp-\\(--tooltip-lines\\)")?.textContent).toBe("Undo");
  expect(chips(tip)).toEqual(["K"]);
});
