// @vitest-environment happy-dom

import React, { act, createRef } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resolveDesktopCardAgent } from "./agentBrands";
import { CatalogDesktopUpsell } from "./CatalogDesktopUpsell";
import { DesktopAppCard } from "./DesktopAppCard";
import {
  canAutoOpenDesktopCard,
  DESKTOP_CARD_LAST_AUTO_KEY,
  getDesktopCardSnapshot,
  maybeAutoOpenDesktopCard,
  ONE_WEEK_MS,
  openDesktopCard,
  resetDesktopCardStore,
  setDesktopCardRoute,
} from "./desktopCardStore";
import { PropertyPanelEmptyState } from "../editor/PropertyPanelEmptyState";
import type { DesktopRoute } from "../DesktopGuideCard";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const DOWNLOAD = "https://hyperframes.studio/studio/download?src=browser-editor";

const notInstalledRoute = (os: "darwin" | "win32" | "linux" = "darwin"): DesktopRoute => ({
  handoff: false,
  downloadUrl: DOWNLOAD,
  context: {
    os,
    app_installed: false,
    download_available: true,
    placement: "header",
  },
});

const installedRoute: DesktopRoute = {
  handoff: true,
  downloadUrl: DOWNLOAD,
  context: {
    os: "darwin",
    app_installed: true,
    download_available: true,
    placement: "header",
  },
};

function makeStorage(): Pick<Storage, "getItem" | "setItem"> {
  const map = new Map<string, string>();
  return {
    getItem: (key) => map.get(key) ?? null,
    setItem: (key, val) => {
      map.set(key, val);
    },
  };
}

let mounted: { root: Root; host: HTMLElement } | null = null;

function renderInto(node: React.ReactElement): HTMLElement {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  mounted = { root, host };
  act(() => root.render(node));
  return host;
}

beforeEach(() => {
  resetDesktopCardStore();
});

afterEach(() => {
  vi.unstubAllGlobals();
  if (mounted) {
    const { root, host } = mounted;
    mounted = null;
    act(() => root.unmount());
    host.remove();
  }
  resetDesktopCardStore();
});

describe("once-a-week auto-open rule", () => {
  it("opens once after watching or exporting, then suppresses auto-open for 7 full days", () => {
    const storage = makeStorage();
    const t0 = 1_700_000_000_000;
    setDesktopCardRoute(notInstalledRoute("darwin"));

    expect(canAutoOpenDesktopCard(t0, storage)).toBe(true);
    expect(maybeAutoOpenDesktopCard("auto_watch", t0, storage)).toBe(true);
    expect(getDesktopCardSnapshot()).toMatchObject({ open: true, scene: 0, source: "auto_watch" });
    expect(storage.getItem(DESKTOP_CARD_LAST_AUTO_KEY)).toBe(String(t0));

    // Close and try again 6 days later: must NOT auto-open.
    resetDesktopCardStore();
    setDesktopCardRoute(notInstalledRoute("darwin"));
    expect(maybeAutoOpenDesktopCard("auto_export", t0 + ONE_WEEK_MS - 1000, storage)).toBe(false);
    expect(getDesktopCardSnapshot().open).toBe(false);

    // Exactly 7 days later: auto-open is allowed again.
    expect(maybeAutoOpenDesktopCard("auto_export", t0 + ONE_WEEK_MS, storage)).toBe(true);
    expect(getDesktopCardSnapshot()).toMatchObject({ open: true, scene: 0, source: "auto_export" });
  });

  it("never auto-opens when Desktop is already installed or no route is offered", () => {
    const storage = makeStorage();
    expect(maybeAutoOpenDesktopCard("auto_watch", 1000, storage)).toBe(false);
    setDesktopCardRoute(installedRoute);
    expect(maybeAutoOpenDesktopCard("auto_export", 1000, storage)).toBe(false);
    expect(storage.getItem(DESKTOP_CARD_LAST_AUTO_KEY)).toBeNull();
  });
});

describe("agent-tailored Scene 0 copy and mark", () => {
  it("names known coding agents and falls back to generic coding agent for cursor/unknown", () => {
    expect(resolveDesktopCardAgent("claude_code")).toEqual({
      name: "Claude Code",
      logo: "Claude Code",
      headline: "Keep using your Claude Code subscription",
    });
    expect(resolveDesktopCardAgent("codex")).toEqual({
      name: "Codex",
      logo: "Codex",
      headline: "Keep using your Codex subscription",
    });
    expect(resolveDesktopCardAgent("antigravity")).toEqual({
      name: "Antigravity",
      logo: "Antigravity",
      headline: "Keep using your Antigravity subscription",
    });
    expect(resolveDesktopCardAgent("cursor")).toEqual({
      name: null,
      logo: null,
      headline: "Keep using your coding agent",
    });
    expect(resolveDesktopCardAgent("human")).toEqual({
      name: null,
      logo: null,
      headline: "Keep using your coding agent",
    });
  });
});

describe("CatalogDesktopUpsell", () => {
  it("renders the dark aurora upsell with 3 fanned videos and OS-aware CTA when Desktop is not installed", () => {
    const opened: string[] = [];
    vi.stubGlobal("open", (url: string) => (opened.push(url), { opener: {} }));
    setDesktopCardRoute(notInstalledRoute("win32"));
    const host = renderInto(<CatalogDesktopUpsell />);

    const card = host.querySelector('[data-testid="catalog-desktop-upsell"]');
    expect(card).not.toBeNull();
    expect(card!.textContent).toContain(
      "Download the desktop app to give your agent access to thousands of videos.",
    );
    expect(card!.querySelectorAll(".hf-up-tile video")).toHaveLength(3);
    const cta = host.querySelector<HTMLButtonElement>('[data-testid="catalog-desktop-upsell-cta"]');
    expect(cta!.textContent).toBe("Download free for Windows");

    act(() => cta!.click());
    expect(opened).toHaveLength(1);
    expect(opened[0]).toContain("hf_cta=");
    expect(cta!.textContent).toBe("Download started");
  });

  it("stays hidden when Desktop is already installed or no preview server route exists", () => {
    const host = renderInto(<CatalogDesktopUpsell />);
    expect(host.querySelector('[data-testid="catalog-desktop-upsell"]')).toBeNull();

    act(() => setDesktopCardRoute(installedRoute));
    expect(host.querySelector('[data-testid="catalog-desktop-upsell"]')).toBeNull();
  });
});

describe("PropertyPanelEmptyState Desktop-only options", () => {
  it("shows the 5 Desktop-only rows (excluding Record a gesture) and opens each row's card scene", () => {
    setDesktopCardRoute(notInstalledRoute("darwin"));
    const host = renderInto(<PropertyPanelEmptyState flat multiSelectCount={0} />);

    const list = host.querySelector('[data-testid="empty-inspector-desktop-options"]');
    expect(list).not.toBeNull();
    expect(list!.textContent).not.toContain("Record a gesture");

    const expected: readonly [string, number][] = [
      ["agent", 0],
      ["draw", 1],
      ["comment", 1],
      ["library", 3],
      ["remix", 4],
    ];
    expect(list!.querySelectorAll("button")).toHaveLength(5);

    for (const [id, scene] of expected) {
      const btn = list!.querySelector<HTMLButtonElement>(`[data-desktop-option="${id}"]`);
      expect(btn, `missing option ${id}`).not.toBeNull();
      act(() => btn!.click());
      expect(getDesktopCardSnapshot()).toMatchObject({
        open: true,
        scene,
        source: "empty_inspector",
      });
    }
  });

  it("stays hidden when Desktop is installed so Desktop's own Studio never sees upsell rows", () => {
    setDesktopCardRoute(installedRoute);
    const host = renderInto(<PropertyPanelEmptyState flat multiSelectCount={0} />);
    expect(host.querySelector('[data-testid="empty-inspector-desktop-options"]')).toBeNull();
  });
});

describe("DesktopAppCard focusability, lazy stage, and install-close", () => {
  it("keeps closed card inert out of keyboard tab order and skips mounting stage media until first open", () => {
    const anchorRef = createRef<HTMLElement>();
    const host = document.createElement("div");
    document.body.append(host);
    const root = createRoot(host);
    mounted = { root, host };

    act(() => {
      root.render(
        <DesktopAppCard
          open={false}
          initialScene={0}
          openSeq={0}
          anchorRef={anchorRef}
          osKey="mac"
          osLabel="Download free for Mac"
          downloaded={false}
          onDownload={() => {}}
          onClose={() => {}}
        />,
      );
    });

    const card = document.body.querySelector<HTMLElement>('[data-testid="desktop-app-card"]');
    expect(card).not.toBeNull();
    expect(card!.hasAttribute("inert")).toBe(true);
    expect(card!.getAttribute("aria-hidden")).toBe("true");
    // Stage media must not load on startup before the card is opened at least once.
    expect(card!.querySelectorAll("img, video")).toHaveLength(0);

    // Opening clears inert, enables focusable controls, and mounts stage media.
    act(() => {
      root.render(
        <DesktopAppCard
          open={true}
          initialScene={0}
          openSeq={1}
          anchorRef={anchorRef}
          osKey="mac"
          osLabel="Download free for Mac"
          downloaded={false}
          onDownload={() => {}}
          onClose={() => {}}
        />,
      );
    });
    expect(card!.hasAttribute("inert")).toBe(false);
    expect(card!.getAttribute("aria-hidden")).toBe("false");
    expect(card!.querySelectorAll("img, video").length).toBeGreaterThan(0);

    // Closing re-applies inert so Close, 5 scene segments, and Download CTA are skipped by Tab.
    act(() => {
      root.render(
        <DesktopAppCard
          open={false}
          initialScene={0}
          openSeq={1}
          anchorRef={anchorRef}
          osKey="mac"
          osLabel="Download free for Mac"
          downloaded={false}
          onDownload={() => {}}
          onClose={() => {}}
        />,
      );
    });
    expect(card!.hasAttribute("inert")).toBe(true);
    expect(card!.getAttribute("aria-hidden")).toBe("true");
  });

  it("closes an open showcase card when the route transitions to Desktop installed", () => {
    setDesktopCardRoute(notInstalledRoute("darwin"));
    openDesktopCard(0, "header");
    expect(getDesktopCardSnapshot().open).toBe(true);

    setDesktopCardRoute(installedRoute);
    expect(getDesktopCardSnapshot().open).toBe(false);
  });
});
