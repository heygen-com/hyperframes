// @vitest-environment happy-dom

import React, { act, type ComponentProps } from "react";
import type { DockviewApi } from "dockview-react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as dockLayout from "./dockLayout";
import { Dock } from "./Dock";
import { parseDockLayout } from "./dockLayoutSchema";
import { useDockLayoutStore } from "./dockLayoutStore";
import { PANEL_IDS, type PanelId } from "./panelRegistry";
import { readStudioUiPreferences } from "../../utils/studioUiPreferences";

(globalThis as unknown as { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let dockApi: DockviewApi | null = null;
vi.mock("dockview-react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("dockview-react")>();
  return {
    ...actual,
    DockviewReact: (props: ComponentProps<typeof actual.DockviewReact>) =>
      React.createElement(actual.DockviewReact, {
        ...props,
        onReady: (event) => {
          dockApi = event.api;
          props.onReady(event);
        },
      }),
  };
});

const liveObservers = new Set<{ callback: () => void; target?: Element }>();
class ResizeObserverStub {
  private readonly entry: { callback: () => void; target?: Element };
  constructor(callback: () => void) {
    this.entry = { callback };
  }
  observe(target: Element) {
    this.entry.target = target;
    liveObservers.add(this.entry);
  }
  unobserve() {}
  disconnect() {
    liveObservers.delete(this.entry);
  }
}
(globalThis as unknown as { ResizeObserver: unknown }).ResizeObserver = ResizeObserverStub;

vi.mock("./dockLayout", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./dockLayout")>();
  return {
    ...actual,
    applySideMinimums: vi.fn(actual.applySideMinimums),
    addRegisteredPanel: vi.fn(actual.addRegisteredPanel),
  };
});
const applySideMinimums = vi.mocked(dockLayout.applySideMinimums);
const addRegisteredPanel = vi.mocked(dockLayout.addRegisteredPanel);

let root: Root | null = null;

function mount(
  projectId: string | null,
  titles: Partial<Record<(typeof PANEL_IDS)[number], string>> = {},
  options: Omit<ComponentProps<typeof Dock.Root>, "projectId" | "children"> = {},
) {
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => {
    root?.render(
      <Dock.Root projectId={projectId} {...options}>
        <Dock.WindowMenu />
        {(options.panels ?? PANEL_IDS).map((id) => (
          <Dock.Panel key={id} id={id} title={titles[id]}>
            <div data-testid={`content-${id}`}>{id}</div>
          </Dock.Panel>
        ))}
      </Dock.Root>,
    );
  });
  return host;
}

/** The persisted views of the group holding `id`, after the debounced write lands. */
function persistedGroupOf(id: string): string | undefined {
  act(() => {
    vi.advanceTimersByTime(1000);
  });
  const grid = JSON.stringify(readStudioUiPreferences().dockLayout?.grid);
  const groups = [...grid.matchAll(/"views":\[([^\]]*)\]/g)].map((m) => m[1]);
  return groups.find((views) => views.includes(`"${id}"`));
}

const settle = () => act(() => vi.advanceTimersByTime(1000));

/** Leaves the open project the way a person does, after its layout was saved. */
function leave() {
  settle();
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = "";
}

function closeAllBut(...kept: string[]) {
  for (const id of PANEL_IDS.filter((id) => !kept.includes(id)))
    act(() => useDockLayoutStore.getState().closePanel(id));
}

const openPanels = () => [...useDockLayoutStore.getState().openPanels].sort();

const forgetOpenPanels = () => {
  document.cookie = "hf-studio-open-panels=; path=/; max-age=0";
};

beforeEach(() => {
  localStorage.clear();
  forgetOpenPanels();
  vi.useFakeTimers();
});

afterEach(() => {
  act(() => root?.unmount());
  root = null;
  document.body.innerHTML = "";
  vi.useRealTimers();
});

// The default Edit layout tabs [compositions|assets|code|catalog] into one
// group and [design|layers|renders|variables] into another; dockview shows
// only the active tab's content per group. `slideshow` is never part of the
// default build — StudioRightPanels opens it itself when the file is one.
const DEFAULT_OPEN = PANEL_IDS.filter((id) => id !== "slideshow");
const DEFAULT_VISIBLE = ["preview", "timeline", "compositions", "design"];

describe("Dock on React 19", () => {
  it("mounts the default layout's ten panels, showing only each group's active tab", () => {
    const host = mount("p1");
    for (const id of DEFAULT_VISIBLE) {
      expect(host.querySelector(`[data-testid="content-${id}"]`)).not.toBeNull();
    }
    for (const id of DEFAULT_OPEN.filter((id) => !DEFAULT_VISIBLE.includes(id))) {
      expect(host.querySelector(`[data-testid="content-${id}"]`)).toBeNull();
    }
    expect(host.querySelector('[data-testid="content-slideshow"]')).toBeNull();
    expect(useDockLayoutStore.getState().openPanels).toEqual(new Set(DEFAULT_OPEN));
  });

  it("closes a panel and reopens it from the store, becoming its group's visible tab", async () => {
    const host = mount("p1");
    act(() => useDockLayoutStore.getState().closePanel("renders"));
    expect(useDockLayoutStore.getState().openPanels.has("renders")).toBe(false);
    expect(host.querySelector('[data-testid="content-renders"]')).toBeNull();
    // dockview's own panel-active event dispatch resolves on a microtask, one
    // tick after the synchronous store call returns; `act(async ...)` is what
    // actually waits for it instead of asserting against pre-flush DOM.
    await act(async () => {
      useDockLayoutStore.getState().togglePanel("renders");
      await Promise.resolve();
    });
    expect(useDockLayoutStore.getState().openPanels.has("renders")).toBe(true);
    expect(host.querySelector('[data-testid="content-renders"]')).not.toBeNull();
  });

  it("keeps a panel's custom title when it is closed and reopened", async () => {
    const host = mount("p1", { renders: "Renders (2)" });
    expect(host.textContent).toContain("Renders (2)");
    act(() => useDockLayoutStore.getState().closePanel("renders"));
    await act(async () => {
      useDockLayoutStore.getState().togglePanel("renders");
      await Promise.resolve();
    });
    expect(host.textContent).toContain("Renders (2)");
  });

  it("reopens a closed panel as a tab of its zone's group, not a new group", () => {
    mount("p1");
    act(() => useDockLayoutStore.getState().closePanel("compositions"));
    act(() => useDockLayoutStore.getState().togglePanel("compositions"));
    expect(persistedGroupOf("compositions")).toContain('"assets"');
  });

  it("reopens a side panel next to the preview when its whole column was closed", () => {
    mount("p1");
    const { closePanel, togglePanel } = useDockLayoutStore.getState();
    for (const id of ["compositions", "assets", "code", "catalog"] as const)
      act(() => closePanel(id));
    act(() => togglePanel("compositions"));
    expect(useDockLayoutStore.getState().openPanels.has("compositions")).toBe(true);
    expect(useDockLayoutStore.getState().visiblePanels.has("compositions")).toBe(true);
  });

  it("reopens a panel whose usual neighbour is only closed exactly as before: no new position", () => {
    mount("p1");
    const { closePanel, togglePanel } = useDockLayoutStore.getState();
    for (const id of ["compositions", "assets", "code", "catalog"] as const)
      act(() => closePanel(id));
    addRegisteredPanel.mockClear();
    act(() => togglePanel("assets"));
    expect(addRegisteredPanel).toHaveBeenCalledWith(expect.anything(), "assets", undefined);
  });

  it("reopens the timeline as its own group, never as a tab of the preview", () => {
    mount("p1");
    act(() => useDockLayoutStore.getState().closePanel("timeline"));
    act(() => useDockLayoutStore.getState().togglePanel("timeline"));
    expect(persistedGroupOf("timeline")).not.toContain('"preview"');
  });

  it("restores the stored layout on the next mount instead of rebuilding the default", () => {
    mount("p1");
    act(() => useDockLayoutStore.getState().closePanel("renders"));
    act(() => {
      vi.advanceTimersByTime(1000);
    });
    act(() => root?.unmount());
    root = null;
    document.body.innerHTML = "";

    mount("p1");
    expect(useDockLayoutStore.getState().openPanels.has("renders")).toBe(false);
  });

  it("falls back to the default layout when the stored one names an unknown panel", () => {
    localStorage.setItem(
      "hf-studio-ui-preferences:p1",
      JSON.stringify({ dockLayout: { grid: {}, panels: { nope: {} } } }),
    );
    const host = mount("p1");
    expect(host.querySelector('[data-testid="content-preview"]')).not.toBeNull();
  });
});

describe("the panels left open", () => {
  it("are open in the next project too, also one with an older layout of its own", () => {
    mount("p2");
    leave();
    const older = localStorage.getItem("hf-studio-ui-preferences");
    localStorage.clear();
    forgetOpenPanels();
    localStorage.setItem("hf-studio-ui-preferences:p2", older ?? "");

    mount("p1");
    closeAllBut("preview", "timeline");
    leave();
    mount("p2");
    expect(openPanels()).toEqual(["preview", "timeline"]);
    leave();
    mount("p3");
    expect(openPanels()).toEqual(["preview", "timeline"]);
  });

  it("are open on another port, which starts with an empty storage", () => {
    mount("p1");
    closeAllBut("preview", "timeline", "layers");
    leave();
    localStorage.clear();
    mount("p2");
    expect(openPanels()).toEqual(["layers", "preview", "timeline"]);
  });

  it("win over what another port had saved before", () => {
    mount("p1");
    leave();
    const thisPort = localStorage.getItem("hf-studio-ui-preferences") ?? "";
    mount("p2");
    closeAllBut("preview");
    leave();
    localStorage.setItem("hf-studio-ui-preferences", thisPort);
    mount("p1");
    expect(openPanels()).toEqual(["preview"]);
  });

  it("keep their places when nothing changed on another port", () => {
    mount("p1");
    const preview = dockApi?.getPanel("preview");
    if (!preview) throw new Error("default layout is missing the preview");
    act(() => dockApi?.getPanel("layers")?.api.moveTo({ group: preview.group }));
    leave();
    mount("p2");
    expect(persistedGroupOf("layers")).toContain('"preview"');
  });

  it("open a project whose layout from before this was only its own", () => {
    mount("p1");
    closeAllBut("preview", "timeline");
    leave();
    const own = localStorage.getItem("hf-studio-ui-preferences") ?? "";
    localStorage.clear();
    forgetOpenPanels();
    localStorage.setItem("hf-studio-ui-preferences:p1", own);
    mount("p1");
    expect(openPanels()).toEqual(["preview", "timeline"]);
  });

  it("come back in full after Reset layout, in every project", () => {
    mount("p1");
    closeAllBut("preview", "design");
    act(() => useDockLayoutStore.getState().leaveRightHidden(true));
    act(() => useDockLayoutStore.getState().setZoneVisible("right", false));
    act(() => useDockLayoutStore.getState().resetLayout());
    leave();
    mount("p2");
    expect(openPanels()).toEqual([...DEFAULT_OPEN].sort());
    expect(useDockLayoutStore.getState().visiblePanels.has("design")).toBe(true);
  });

  it("leave out the slideshow panel in another project, and keep its place in its own", () => {
    mount("deck");
    act(() => useDockLayoutStore.getState().togglePanel("slideshow"));
    const preview = dockApi?.getPanel("preview");
    if (!preview) throw new Error("default layout is missing the preview");
    act(() => dockApi?.getPanel("slideshow")?.api.moveTo({ group: preview.group }));
    leave();
    mount("deck");
    expect(persistedGroupOf("slideshow")).toContain('"preview"');
    leave();
    mount("film");
    expect(openPanels()).toEqual([...DEFAULT_OPEN].sort());
  });

  it("are the default when the slideshow panel was the only one another project left open", () => {
    mount("deck");
    act(() => useDockLayoutStore.getState().togglePanel("slideshow"));
    closeAllBut("slideshow");
    leave();
    mount("film");
    expect(openPanels()).toEqual([...DEFAULT_OPEN].sort());
  });

  const sees = (id: PanelId) => useDockLayoutStore.getState().visiblePanels.has(id);
  const store = () => useDockLayoutStore.getState();
  const pressInspector = (hide: boolean) =>
    act(() => {
      store().leaveRightHidden(hide);
      store().setZoneVisible("right", !hide);
    });
  const splitRightSide = () => {
    const design = dockApi?.getPanel("design");
    if (!design) throw new Error("default layout is missing design");
    act(() => dockApi?.getPanel("layers")?.api.moveTo({ group: design.group, position: "bottom" }));
  };

  it("stay without the right side the person hid, here and on another port, until shown again", () => {
    mount("p1");
    splitRightSide();
    pressInspector(true);
    leave();
    mount("p2");
    expect([sees("design"), sees("layers"), sees("compositions")]).toEqual([false, false, true]);
    leave();
    localStorage.clear();
    mount("p2");
    expect([sees("design"), sees("compositions")]).toEqual([false, true]);
    expect(openPanels()).toEqual([...DEFAULT_OPEN].sort());
    pressInspector(false);
    leave();
    mount("p1");
    expect(sees("design")).toBe(true);
  });

  it("keep a right side that only Studio hid, as it does while captions are edited", () => {
    mount("captions");
    splitRightSide();
    act(() => store().setZoneVisible("right", false));
    leave();
    mount("film");
    expect([sees("design"), sees("layers")]).toEqual([true, true]);
    for (const id of ["design", "layers"] as const)
      expect(dockApi?.getPanel(id)?.group.width).toBeGreaterThan(0);
    leave();
    localStorage.clear();
    mount("film");
    expect(sees("design")).toBe(true);
  });

  it("keep their widths however often projects open with the right side hidden", () => {
    const width = (id: PanelId) => dockApi?.getPanel(id)?.group.width;
    const sized = (["clientWidth", "offsetWidth", "clientHeight", "offsetHeight"] as const).map(
      (side) =>
        vi
          .spyOn(HTMLElement.prototype, side, "get")
          .mockReturnValue(side.endsWith("Width") ? 1600 : 900),
    );
    try {
      mount("p1");
      act(() => dockApi?.getPanel("assets")?.group.api.setSize({ width: 380 }));
      const before = [width("assets"), width("design")];
      pressInspector(true);
      for (const project of ["p2", "p3", "p4"]) {
        leave();
        mount(project);
      }
      expect(width("assets")).toBe(before[0]);
      pressInspector(false);
      expect([width("assets"), width("design")]).toEqual(before);
    } finally {
      for (const spy of sized) spy.mockRestore();
    }
  });

  it("hide the right side also when a left panel was dragged into it first", () => {
    mount("p1");
    const design = dockApi?.getPanel("design");
    if (!design) throw new Error("default layout is missing design");
    act(() => dockApi?.getPanel("assets")?.api.moveTo({ group: design.group, index: 0 }));
    pressInspector(true);
    leave();
    mount("p2");
    expect(sees("design")).toBe(false);
  });

  it("still open the dock on a page that may not use cookies", () => {
    const refuse = () => {
      throw new DOMException("no cookies here", "SecurityError");
    };
    Object.defineProperty(document, "cookie", { get: refuse, set: refuse, configurable: true });
    try {
      mount("p1");
      closeAllBut("preview", "design");
      pressInspector(true);
      leave();
      mount("p2");
      expect(openPanels()).toEqual(["design", "preview"]);
      expect(sees("design")).toBe(false);
    } finally {
      Reflect.deleteProperty(document, "cookie");
    }
  });

  it("fall back to the default when the saved layout has a panel this version lacks", () => {
    mount("p1");
    closeAllBut("preview");
    settle();
    const older = localStorage.getItem("hf-studio-ui-preferences") ?? "";
    act(() => useDockLayoutStore.getState().resetLayout());
    leave();
    const saved = localStorage.getItem("hf-studio-ui-preferences") ?? "";
    localStorage.setItem("hf-studio-ui-preferences", saved.replaceAll('"assets"', '"gone"'));
    localStorage.setItem("hf-studio-ui-preferences:p1", older);
    document.cookie = "hf-studio-open-panels=gone.preview.timeline; path=/";
    mount("p1");
    expect(openPanels()).toEqual([...DEFAULT_OPEN].sort());
  });
});

describe("the right side while captions are edited", () => {
  const store = () => useDockLayoutStore.getState();
  const sees = (id: PanelId) => store().visiblePanels.has(id);
  // dockview reports a changed visibility one microtask later.
  const step = (change: () => void) =>
    act(async () => {
      change();
      await Promise.resolve();
    });
  const captionsHide = () => step(() => store().hideRightForCaptions());
  const captionsReturn = () => step(() => store().returnRightFromCaptions());
  const pressInspector = (hide: boolean) =>
    step(() => {
      store().setZoneVisible("right", !hide);
      store().leaveRightHidden(hide);
    });

  it("comes back after Export had shown a side the person hid", async () => {
    mount("p1");
    await pressInspector(true);
    await step(() => store().activatePanel("renders"));
    await captionsHide();
    expect(sees("renders")).toBe(false);
    await captionsReturn();
    expect(sees("renders")).toBe(true);
  });

  it("comes back with its other panels when Design was closed meanwhile", async () => {
    mount("p1");
    await captionsHide();
    await step(() => store().closePanel("design"));
    await captionsReturn();
    expect(store().openPanels.has("design")).toBe(false);
    expect(["layers", "renders", "variables", "motionBlur"].some((id) => sees(id as PanelId))).toBe(
      true,
    );
  });

  it("is no longer remembered as hidden once anything showed it again", async () => {
    mount("p1");
    await pressInspector(true);
    expect(store().personHidRight).toBe(true);
    await step(() => store().activatePanel("renders"));
    leave();
    mount("p2");
    expect(store().personHidRight).toBe(false);
    expect(sees("renders")).toBe(true);
  });

  it("stays hidden once the person hid it with Inspector", async () => {
    mount("p1");
    await captionsHide();
    await pressInspector(false);
    await pressInspector(true);
    await captionsReturn();
    expect(sees("design")).toBe(false);
  });

  it("is left alone when the person closed Design", async () => {
    mount("p1");
    await step(() => store().closePanel("design"));
    await step(() => store().activatePanel("layers"));
    await captionsHide();
    expect(sees("layers")).toBe(true);
  });
});

describe("Dock wiring", () => {
  it("re-applies the side minimums when a panel is dragged to another group", () => {
    mount(null);
    applySideMinimums.mockClear();
    const preview = dockApi?.getPanel("preview");
    const design = dockApi?.getPanel("design");
    if (!preview || !design) throw new Error("default layout is missing panels");
    act(() => design.api.moveTo({ group: preview.group }));
    expect(applySideMinimums).toHaveBeenCalled();
  });

  it("makes the sashes keyboard-focusable separators", () => {
    const host = mount(null);
    const sashes = host.querySelectorAll<HTMLElement>('.dv-sash[role="separator"]');
    expect(sashes.length).toBeGreaterThan(0);
    for (const sash of sashes) expect(sash.tabIndex).toBe(0);
  });

  it("re-fits the side columns to the window width when it resizes", () => {
    mount(null);
    const innerWidth = window.innerWidth;
    Object.defineProperty(window, "innerWidth", { value: 560, configurable: true });
    try {
      applySideMinimums.mockClear();
      const dockObservers = [...liveObservers].filter(({ target }) =>
        target?.classList.contains("hf-dock"),
      );
      act(() => dockObservers.forEach(({ callback }) => callback()));
      expect(applySideMinimums).toHaveBeenCalledWith(expect.anything(), 560);
    } finally {
      Object.defineProperty(window, "innerWidth", { value: innerWidth, configurable: true });
    }
  });
});

// A host app mounts a subset of Studio's panels under its own storage key and width.
describe("a host's dock", () => {
  const panels = ["preview", "timeline", "assets", "renders"] as const;
  const hostDock = { panels, storageKey: "host-dock" };

  it("builds only its panels, a side column each, and its Window menu lists only them", () => {
    const host = mount("p1", {}, hostDock);
    expect(useDockLayoutStore.getState().openPanels).toEqual(new Set(panels));
    expect(useDockLayoutStore.getState().visiblePanels).toEqual(new Set(panels));
    expect(dockApi?.getPanel("assets")?.group.id).not.toBe(dockApi?.getPanel("renders")?.group.id);
    const menu = [...host.querySelectorAll("button")].find((b) => b.textContent === "Window");
    act(() => menu?.click());
    const items = [...host.querySelectorAll('[role="menuitemcheckbox"]')].map((i) => i.textContent);
    expect(items).toEqual(["✓Preview", "✓Timeline", "✓Assets", "✓Renders"]);
  });

  it("keeps its layout alone under its own key, never in Studio's preferences", () => {
    mount("p1", {}, hostDock);
    act(() => useDockLayoutStore.getState().closePanel("renders"));
    act(() => {
      vi.advanceTimersByTime(400);
    });
    const stored = readStudioUiPreferences(undefined, "p1", "host-dock").dockLayout;
    expect(Object.keys(stored?.panels ?? {}).sort()).toEqual(["assets", "preview", "timeline"]);
    expect(readStudioUiPreferences(undefined, "p1").dockLayout).toBeUndefined();
    expect(readStudioUiPreferences().dockLayout).toBeUndefined();
    expect(document.cookie).not.toContain("hf-studio-open-panels");
  });

  it("opens a side that was hidden as hidden again", () => {
    mount("p1", {}, hostDock);
    act(() => useDockLayoutStore.getState().setZoneVisible("right", false));
    leave();
    mount("p1", {}, hostDock);
    expect(useDockLayoutStore.getState().openPanels).toEqual(new Set(panels));
    expect(useDockLayoutStore.getState().visiblePanels.has("renders")).toBe(false);
  });

  it("opens its own default and stores nothing of Studio's, whatever Studio left open", () => {
    mount("p1");
    closeAllBut("preview");
    leave();
    const studio = [localStorage.getItem("hf-studio-ui-preferences"), document.cookie];
    mount("p1", {}, hostDock);
    expect(useDockLayoutStore.getState().openPanels).toEqual(new Set(panels));
    leave();
    expect([localStorage.getItem("hf-studio-ui-preferences"), document.cookie]).toEqual(studio);
  });

  it("falls back to its default when a stored layout names a panel it lacks", () => {
    mount("p1");
    act(() => {
      vi.advanceTimersByTime(400);
    });
    const studio = readStudioUiPreferences().dockLayout;
    act(() => root?.unmount());
    root = null;
    localStorage.setItem("host-dock:p1", JSON.stringify({ dockLayout: studio }));
    mount("p1", {}, hostDock);
    expect(useDockLayoutStore.getState().openPanels).toEqual(new Set(panels));
  });

  it("reopens a panel beside the preview when the panel it reopens near is not in the dock", () => {
    mount("p1", {}, hostDock);
    act(() => useDockLayoutStore.getState().closePanel("assets"));
    act(() => useDockLayoutStore.getState().togglePanel("assets"));
    expect(useDockLayoutStore.getState().visiblePanels.has("assets")).toBe(true);
  });

  it("sizes its sides against its own width, not the window's", () => {
    mount(null, {}, { ...hostDock, dockWidth: () => 700 });
    applySideMinimums.mockClear();
    const dockObservers = [...liveObservers].filter(({ target }) =>
      target?.classList.contains("hf-dock"),
    );
    act(() => dockObservers.forEach(({ callback }) => callback()));
    expect(applySideMinimums).toHaveBeenCalledWith(expect.anything(), 700);
  });
});

describe("parseDockLayout", () => {
  it("rejects shapes that are not a dock layout", () => {
    expect(parseDockLayout(null)).toBeNull();
    expect(parseDockLayout({ grid: {}, panels: {} })).toBeNull();
    expect(
      parseDockLayout({
        grid: {
          width: 1,
          height: 1,
          orientation: "HORIZONTAL",
          root: { type: "leaf", data: { views: ["ghost"] } },
        },
        panels: { ghost: { id: "ghost", contentComponent: "panel" } },
      }),
    ).toBeNull();
  });

  const placed = (views: string[], panelIds: string[]) => ({
    grid: {
      width: 1,
      height: 1,
      orientation: "HORIZONTAL",
      root: { type: "leaf", data: { views } },
    },
    panels: Object.fromEntries(panelIds.map((id) => [id, { id, contentComponent: "panel" }])),
  });

  it("rejects a view that has no panel entry and a panel that no view places", () => {
    expect(parseDockLayout(placed(["preview", "design"], ["preview"]))).toBeNull();
    expect(parseDockLayout(placed(["preview"], ["preview", "design"]))).toBeNull();
    expect(parseDockLayout(placed(["preview", "design"], ["preview", "design"]))).not.toBeNull();
  });
});
