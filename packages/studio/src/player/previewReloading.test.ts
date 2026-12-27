// @vitest-environment happy-dom

import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  giveUpOnPreviewChange,
  isPreviewChanging,
  previewReloadBegun,
  requestPreviewReload,
  setPreviewReloading,
  whileScriptWrites,
} from "./previewReloading";

afterEach(() => {
  previewReloadBegun();
  setPreviewReloading(false);
});

describe("the preview is changing", () => {
  it("from a script write's send until it lands", async () => {
    let land: () => void = () => {};
    const write = whileScriptWrites(() => new Promise<void>((resolve) => (land = resolve)));
    expect(isPreviewChanging()).toBe(true);
    land();
    await write;
    expect(isPreviewChanging()).toBe(false);
  });

  it("until a write that fails gives up, so a press never hangs on it", async () => {
    await expect(whileScriptWrites(() => Promise.reject(new Error("rejected")))).rejects.toThrow();
    expect(isPreviewChanging()).toBe(false);
  });

  it("from a reload's request until it has begun", () => {
    requestPreviewReload();
    expect(isPreviewChanging()).toBe(true);
    previewReloadBegun();
    expect(isPreviewChanging()).toBe(false);
  });

  it("stops counting a change a press gave up on, until the preview goes idle", async () => {
    let land: () => void = () => {};
    const stuck = whileScriptWrites(() => new Promise<void>((resolve) => (land = resolve)));
    giveUpOnPreviewChange(0);
    expect(isPreviewChanging()).toBe(false);
    land();
    await stuck;
    requestPreviewReload();
    expect(isPreviewChanging(), "the next change counts again").toBe(true);
  });

  it("counts a write sent after a press gave up on one that is still open", async () => {
    let [landStuck, landNext] = [() => {}, () => {}];
    const stuck = whileScriptWrites(() => new Promise<void>((resolve) => (landStuck = resolve)));
    giveUpOnPreviewChange(0);
    const next = whileScriptWrites(() => new Promise<void>((resolve) => (landNext = resolve)));
    expect(isPreviewChanging()).toBe(true);
    landNext();
    await next;
    expect(isPreviewChanging(), "the stuck one stays given up").toBe(false);
    landStuck();
    await stuck;
  });

  it("gives up only on what has been open that long", async () => {
    let now = 1_000;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
    let [landStuck, landNext] = [() => {}, () => {}];
    const stuck = whileScriptWrites(() => new Promise<void>((resolve) => (landStuck = resolve)));
    now += 10_000;
    const next = whileScriptWrites(() => new Promise<void>((resolve) => (landNext = resolve)));
    giveUpOnPreviewChange(10_000);
    expect(isPreviewChanging(), "the newer write").toBe(true);
    landNext();
    await next;
    expect(isPreviewChanging(), "the stuck one").toBe(false);
    requestPreviewReload();
    now += 9_000;
    giveUpOnPreviewChange(10_000);
    expect(isPreviewChanging(), "a reload still in time").toBe(true);
    now += 1_000;
    giveUpOnPreviewChange(10_000);
    expect(isPreviewChanging(), "a reload that never comes").toBe(false);
    clock.mockRestore();
    landStuck();
    await stuck;
  });

  it.each([
    ["before", false],
    ["after", true],
  ])("counts a reload that replaces a stuck one %s a press gave up", (_, gaveUpFirst) => {
    let now = 1_000;
    const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
    onTestFinished(() => clock.mockRestore());
    setPreviewReloading(true);
    now += 10_000;
    if (gaveUpFirst) giveUpOnPreviewChange(10_000);
    setPreviewReloading(true);
    giveUpOnPreviewChange(10_000);
    expect(isPreviewChanging(), "the new reload").toBe(true);
    now += 10_000;
    giveUpOnPreviewChange(10_000);
    expect(isPreviewChanging(), "a reload that never ends").toBe(false);
  });

  it("is mirrored on the page for a tool that watches the preview from outside", async () => {
    const shown = () => document.documentElement.hasAttribute("data-preview-changing");
    expect(shown()).toBe(false);
    requestPreviewReload();
    expect(shown()).toBe(true);
    previewReloadBegun();
    expect(shown()).toBe(false);
    let land: () => void = () => {};
    const write = whileScriptWrites(() => new Promise<void>((resolve) => (land = resolve)));
    expect(shown()).toBe(true);
    land();
    await write;
    expect(shown()).toBe(false);
  });
});
