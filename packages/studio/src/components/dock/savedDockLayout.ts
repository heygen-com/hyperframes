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
const RIGHT_HIDDEN = "right-hidden";
const ONE_YEAR_S = 31_536_000;

/** Studio opens and closes this one itself, by whether the project is a slideshow. */
export const PROJECT_PANEL: PanelId = "slideshow";

export interface SavedDock {
  layout: SerializedDockview | null;
  /** The panels last left open on any port, when they are not the ones `layout` opens. */
  openElsewhere: PanelId[] | null;
  fromAnotherProject: boolean;
  rightHidden: boolean;
}

type GridNode = SerializedDockview["grid"]["root"];

/** Studio also hides sides by itself, so that is never saved; `rightHidden` is what the person chose. */
function withEverySideShown({ visible: _hidden, ...node }: GridNode): GridNode {
  return Array.isArray(node.data) ? { ...node, data: node.data.map(withEverySideShown) } : node;
}

const openIn = (layout: SerializedDockview) =>
  Object.keys(layout.panels)
    .filter((id) => id !== PROJECT_PANEL)
    .sort();

type Cookie = ReturnType<typeof readCookie>;

/** Null when nothing is stored, or when it names a panel this dock does not have. */
function readCookie(panels: readonly PanelId[]) {
  try {
    const entry = document.cookie.split("; ").find((c) => c.startsWith(`${OPEN_PANELS_COOKIE}=`));
    const names = entry?.slice(OPEN_PANELS_COOKIE.length + 1).split(".") ?? [];
    const stored = names.filter((name) => name !== RIGHT_HIDDEN);
    const open = stored.filter(isPanelId).filter((id) => panels.includes(id));
    if (open.length === 0 || open.length < stored.length) return null;
    return { open: open.sort(), rightHidden: names.includes(RIGHT_HIDDEN) };
  } catch {
    return null; // a sandboxed page may not read cookies
  }
}

function writeCookie(open: readonly string[], rightHidden: boolean) {
  const names = [...open, ...(rightHidden ? [RIGHT_HIDDEN] : [])].join(".");
  try {
    document.cookie = `${OPEN_PANELS_COOKIE}=${names}; path=/; max-age=${ONE_YEAR_S}; samesite=lax`;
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
  if (!storageKey) return readSharedDock(projectId, panels, own);
  const layout = parseDockLayout(own.dockLayout, panels);
  return { layout, openElsewhere: null, fromAnotherProject: false, rightHidden: false };
}

function readSharedDock(
  projectId: string | null,
  panels: readonly PanelId[],
  own: StudioUiPreferences,
): SavedDock {
  const shared = readStudioUiPreferences();
  const savedIn = shared.dockLayoutSavedInProject;
  const layout = parseDockLayout((savedIn === undefined ? own : shared).dockLayout, panels);
  const here: SavedDock = {
    layout,
    openElsewhere: null,
    fromAnotherProject: savedIn !== undefined && savedIn !== (projectId ?? ""),
    rightHidden: shared.dockRightHidden === true,
  };
  const cookie = readCookie(panels);
  return cookie ? withCookie(here, cookie) : here;
}

function withCookie(here: SavedDock, { open, rightHidden }: NonNullable<Cookie>): SavedDock {
  const sameHere = here.layout !== null && openIn(here.layout).join() === open.join();
  return { ...here, openElsewhere: sameHere ? null : open, rightHidden };
}

export function saveDock(
  dockLayout: SerializedDockview,
  projectId: string | null,
  rightHidden: boolean,
  storageKey?: string,
) {
  if (storageKey) {
    writeStudioUiPreferences({ dockLayout }, undefined, projectId, storageKey);
    return;
  }
  const { grid } = dockLayout;
  writeStudioUiPreferences({
    dockLayout: { ...dockLayout, grid: { ...grid, root: withEverySideShown(grid.root) } },
    dockLayoutSavedInProject: projectId ?? "",
    dockRightHidden: rightHidden,
  });
  writeCookie(openIn(dockLayout), rightHidden);
}
