import { create } from "zustand";
import {
  PANEL_DEFINITIONS,
  PANEL_IDS,
  panelsInZone,
  type PanelId,
  type PanelZone,
} from "./panelRegistry";

/** The narrow surface Dock.Root exposes; dockview types never leave the dock folder. */
export interface DockController {
  /** Adds the panel at its default place if it is closed; never moves focus. */
  open: (id: PanelId) => void;
  /** Focuses the panel, reopening it at its default place if it was closed. */
  activate: (id: PanelId) => void;
  setTitle: (id: PanelId, title: string) => void;
  close: (id: PanelId) => void;
  /** Hides or shows the panel's whole tab group without closing it. */
  setGroupVisible: (id: PanelId, visible: boolean) => void;
  reset: () => void;
}

export interface DockSnapshot {
  openPanels: ReadonlySet<PanelId>;
  /** Open panels whose tab is showing and whose group is not hidden. */
  visiblePanels: ReadonlySet<PanelId>;
  activePanel: PanelId | null;
  /** The tab each group shows, so a restored layout still records what every side column last showed. */
  groupActivePanels?: readonly PanelId[];
}

type LastActive = Partial<Record<PanelZone, PanelId>>;
export type ZonesPersonLeftVisible = Partial<Record<PanelZone, boolean | undefined>>;

interface DockLayoutState extends DockSnapshot {
  controller: DockController | null;
  panels: readonly PanelId[];
  lastActive: LastActive;
  zonesPersonLeftVisible: ZonesPersonLeftVisible;
  /** An activation requested before the dock mounted; Dock.Root applies it on ready. */
  pendingActivation: PanelId | null;
  attach: (controller: DockController, panels?: readonly PanelId[]) => void;
  detach: () => void;
  sync: (snapshot: DockSnapshot) => void;
  takePendingActivation: () => PanelId | null;
  activatePanel: (id: PanelId) => void;
  closePanel: (id: PanelId) => void;
  togglePanel: (id: PanelId) => void;
  setZoneVisible: (zone: PanelZone, visible: boolean, byStudio?: boolean) => void;
  resetLayout: () => void;
}

export const useDockLayoutStore = create<DockLayoutState>((set, get) => ({
  controller: null,
  panels: PANEL_IDS,
  openPanels: new Set(PANEL_IDS),
  visiblePanels: new Set(PANEL_IDS),
  activePanel: null,
  lastActive: {},
  zonesPersonLeftVisible: {},
  pendingActivation: null,
  attach: (controller, panels = PANEL_IDS) => set({ controller, panels }),
  detach: () => set({ controller: null, lastActive: {}, zonesPersonLeftVisible: {} }),
  sync: (snapshot) =>
    set((state) => {
      const lastActive = { ...state.lastActive };
      for (const id of snapshot.groupActivePanels ?? []) {
        const zone = PANEL_DEFINITIONS[id].zone;
        if (zone !== "center") lastActive[zone] = id;
      }
      const { activePanel } = snapshot;
      if (activePanel) lastActive[PANEL_DEFINITIONS[activePanel].zone] = activePanel;
      return { ...snapshot, lastActive };
    }),
  takePendingActivation: () => {
    const { pendingActivation } = get();
    set({ pendingActivation: null });
    return pendingActivation;
  },
  activatePanel: (id) => {
    const { controller } = get();
    if (!controller) {
      set({ pendingActivation: id });
      return;
    }
    set((state) => ({
      zonesPersonLeftVisible: {
        ...state.zonesPersonLeftVisible,
        [PANEL_DEFINITIONS[id].zone]: undefined,
      },
    }));
    controller.setGroupVisible(id, true);
    controller.activate(id);
  },
  closePanel: (id) => get().controller?.close(id),
  togglePanel: (id) => {
    const { openPanels, activatePanel, closePanel } = get();
    if (openPanels.has(id)) closePanel(id);
    else activatePanel(id);
  },
  setZoneVisible: (zone, visible, byStudio = false) => {
    const { controller, openPanels, visiblePanels, zonesPersonLeftVisible } = get();
    const open = panelsInZone(zone).filter((id) => openPanels.has(id));
    if (open.length === 0) return;
    const before = zonesPersonLeftVisible[zone] ?? open.some((id) => visiblePanels.has(id));
    set({
      zonesPersonLeftVisible: { ...zonesPersonLeftVisible, [zone]: byStudio ? before : undefined },
    });
    for (const id of open) controller?.setGroupVisible(id, visible);
  },
  resetLayout: () => {
    set({ zonesPersonLeftVisible: {} });
    get().controller?.reset();
  },
}));

/** The panel of `zone` the user is looking at: the last one focused if still showing, else any showing. */
export function visiblePanelInZone(
  zone: PanelZone,
  lastActive: LastActive,
  visiblePanels: ReadonlySet<PanelId>,
): PanelId | null {
  const last = lastActive[zone];
  if (last && visiblePanels.has(last)) return last;
  return panelsInZone(zone).find((id) => visiblePanels.has(id)) ?? null;
}
