import type { SerializedDockview } from "dockview-react";
import {
  readStudioUiPreferences,
  writeStudioUiPreferences,
  type StudioUiPreferences,
} from "../../utils/studioUiPreferences";
import { parseDockLayout } from "./dockLayoutSchema";
import type { ZonesPersonLeftVisible } from "./dockLayoutStore";
import { PANEL_DEFINITIONS, isPanelId, type PanelId } from "./panelRegistry";

// Each preview port has its own localStorage, but all of them share cookies. Every request carries it: names only.
const OPEN_PANELS_COOKIE = "hf-studio-open-panels";
const ONE_YEAR_S = 31_536_000;

/** Studio opens and closes this one itself, by whether the project is a slideshow. */
export const PROJECT_PANEL: PanelId = "slideshow";

export interface SavedDock {
  layout: SerializedDockview | null;
  /** The panels last left open on any port, when they are not the ones `layout` opens. */
  openElsewhere: { open: PanelId[]; hidden: PanelId[] } | null;
  fromAnotherProject: boolean;
}

type GridNode = SerializedDockview["grid"]["root"];

const HIDDEN = "-";
const bareName = (name: string) => (name.startsWith(HIDDEN) ? name.slice(1) : name);

/** The open panels by name; those in a side column hidden from the header start with `-`. */
function panelNames(node: GridNode, parentHidden = false): string[] {
  const hidden = parentHidden || node.visible === false;
  if (Array.isArray(node.data)) return node.data.flatMap((child) => panelNames(child, hidden));
  const lasting = node.data.views.filter((id) => id !== PROJECT_PANEL);
  return hidden ? lasting.map((id) => HIDDEN + id) : lasting;
}

const openIn = (layout: SerializedDockview) => panelNames(layout.grid.root).sort();

/** One name this version does not know makes the whole list unusable. */
function readOpenPanels(): string[] {
  try {
    const entry = document.cookie.split("; ").find((c) => c.startsWith(`${OPEN_PANELS_COOKIE}=`));
    const names = entry?.slice(OPEN_PANELS_COOKIE.length + 1).split(".") ?? [];
    return names.every((name) => isPanelId(bareName(name))) ? names.sort() : [];
  } catch {
    return []; // a sandboxed page may not read cookies
  }
}

function openAndHidden(names: readonly string[]) {
  const hidden = names.filter((name) => name.startsWith(HIDDEN));
  return {
    open: names.map(bareName).filter(isPanelId),
    hidden: hidden.map(bareName).filter(isPanelId),
  };
}

function writeOpenPanels(open: readonly string[]) {
  try {
    document.cookie = `${OPEN_PANELS_COOKIE}=${open.join(".")}; path=/; max-age=${ONE_YEAR_S}; samesite=lax`;
  } catch {
    /* a sandboxed page may not write cookies */
  }
}

function asPersonLeft(node: GridNode, zones: ZonesPersonLeftVisible): GridNode {
  if (Array.isArray(node.data)) {
    return { ...node, data: node.data.map((child) => asPersonLeft(child, zones)) };
  }
  const left = node.data.views.filter(isPanelId).map((id) => zones[PANEL_DEFINITIONS[id].zone]);
  const leftVisible = left.find((visible) => visible !== undefined);
  if (leftVisible === undefined) return node;
  const { visible: _now, ...shown } = node;
  return leftVisible ? shown : { ...shown, visible: false };
}

/** Studio keeps one layout for every project; a host that names its own `storageKey` keeps one per project. */
export function readSavedDock(
  projectId: string | null,
  panels: readonly PanelId[],
  storageKey?: string,
): SavedDock {
  const own = readStudioUiPreferences(undefined, projectId, storageKey);
  if (!storageKey) return readSharedDock(projectId, own);
  const layout = parseDockLayout(own.dockLayout, panels);
  return { layout, openElsewhere: null, fromAnotherProject: false };
}

function readSharedDock(projectId: string | null, own: StudioUiPreferences): SavedDock {
  const shared = readStudioUiPreferences();
  const sharedBefore = shared.dockLayoutSavedInProject !== undefined;
  const layout = shared.dockLayout ?? (sharedBefore ? undefined : own.dockLayout) ?? null;
  const open = readOpenPanels();
  const sameHere = layout && openIn(layout).join() === open.join();
  return {
    layout,
    openElsewhere: open.length > 0 && !sameHere ? openAndHidden(open) : null,
    fromAnotherProject: !!shared.dockLayout && shared.dockLayoutSavedInProject !== projectId,
  };
}

export function saveDock(
  dockLayout: SerializedDockview,
  projectId: string | null,
  zones: ZonesPersonLeftVisible,
  storageKey?: string,
) {
  if (storageKey) {
    writeStudioUiPreferences({ dockLayout }, undefined, projectId, storageKey);
    return;
  }
  const root = asPersonLeft(dockLayout.grid.root, zones);
  const left = { ...dockLayout, grid: { ...dockLayout.grid, root } };
  writeStudioUiPreferences({ dockLayout: left, dockLayoutSavedInProject: projectId ?? undefined });
  writeOpenPanels(openIn(left));
}
