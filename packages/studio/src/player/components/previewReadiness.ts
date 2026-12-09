import type { AssetWaitState } from "./previewAssetWait";

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

export function getShaderTransitionLoading(event: Event): boolean | null {
  if (!(event instanceof CustomEvent)) return null;
  const detail: unknown = event.detail;
  if (!isRecord(detail)) return null;
  const state = detail.state;
  if (!isRecord(state)) return null;
  return state.loading === true && state.ready !== true;
}

export interface PreviewProgress {
  loaded: boolean;
  painted: boolean;
  compositionLoading: boolean;
  shaderTransitionLoading: boolean;
  previewError: string | null;
  assetsLoading: AssetWaitState;
  readyWhileShaderWarms?: boolean;
}

/** The first frame is up once the document painted with no loader left; it can show once its assets are in too. A
 * reload's player may also show while shader transitions warm, since the player draws its own card over them. */
export function previewReadiness(p: PreviewProgress) {
  const clear = p.loaded && !p.compositionLoading && !p.previewError;
  const firstFrameShown = clear && p.painted && !p.shaderTransitionLoading;
  const underShaderCard = clear && p.shaderTransitionLoading && p.readyWhileShaderWarms === true;
  return { firstFrameShown, readyToShow: (firstFrameShown || underShaderCard) && !p.assetsLoading };
}
