import type { SerializedDockview } from "dockview-react";
import {
  readStudioUiPreferences,
  writeStudioUiPreferences,
  type StudioUiPreferences,
} from "../../utils/studioUiPreferences";
import { parseDockLayout } from "./dockLayoutSchema";
import { isPanelId, type PanelId } from "./panelRegistry";

// Each preview port has its own localStorage, but all of them share cookies. Every request carries it: names only.
const OPEN_PANELS_COOKIE = "hf-studio-open-panels";
const ONE_YEAR_S = 31_536_000;

/** Studio opens and closes this one itself, by whether the project is a slideshow. */
export const PROJECT_PANEL: PanelId = "slideshow";

export interface SavedDock {
  layout: SerializedDockview | null;
  /** The panels last left open on any port, when they are not the ones `layout` opens. */
  openElsewhere: PanelId[] | null;
  fromAnotherProject: boolean;
}

const lastingPanels = (ids: readonly string[]) =>
  ids.filter((id): id is PanelId => isPanelId(id) && id !== PROJECT_PANEL).sort();

type GridNode = SerializedDockview["grid"]["root"];

/** The panels a person sees a tab of: a side column hidden from the header counts as closed. */
function shownPanels(node: GridNode): string[] {
  if (node.visible === false) return [];
  return Array.isArray(node.data) ? node.data.flatMap(shownPanels) : node.data.views;
}

const openIn = (layout: SerializedDockview) => lastingPanels(shownPanels(layout.grid.root));

function readOpenPanels(): PanelId[] {
  try {
    const entry = document.cookie.split("; ").find((c) => c.startsWith(`${OPEN_PANELS_COOKIE}=`));
    return lastingPanels(entry?.slice(OPEN_PANELS_COOKIE.length + 1).split(".") ?? []);
  } catch {
    return []; // a sandboxed page may not read cookies
  }
}

function writeOpenPanels(open: readonly PanelId[]) {
  try {
    document.cookie = `${OPEN_PANELS_COOKIE}=${open.join(".")}; path=/; max-age=${ONE_YEAR_S}; samesite=lax`;
  } catch {
    /* a sandboxed page may not write cookies */
  }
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
  const layout = shared.dockLayout ?? own.dockLayout ?? null;
  const open = readOpenPanels();
  const sameHere = layout && openIn(layout).join() === open.join();
  return {
    layout,
    openElsewhere: open.length > 0 && !sameHere ? open : null,
    fromAnotherProject: !!shared.dockLayout && shared.dockLayoutSavedInProject !== projectId,
  };
}

export function saveDock(
  dockLayout: SerializedDockview,
  projectId: string | null,
  storageKey?: string,
) {
  if (storageKey) {
    writeStudioUiPreferences({ dockLayout }, undefined, projectId, storageKey);
    return;
  }
  writeStudioUiPreferences({ dockLayout, dockLayoutSavedInProject: projectId ?? undefined });
  writeOpenPanels(openIn(dockLayout));
}
