import { useEffect, useState } from "react";
import type { AssetWaitState } from "./previewAssetWait";

export function shouldShowCompositionLoadingOverlay(compositionLoading: boolean): boolean {
  return compositionLoading;
}

export function loaderCovers(state: {
  suppressLoadingOverlay?: boolean;
  compositionOverlayDeferred: boolean;
  compositionLoading: boolean;
  assetOverlayVisible: boolean;
  shaderTransitionLoading: boolean;
  previewError: string | null;
  loadingUi?: "studio" | "host";
  shadow?: boolean;
}) {
  const compositionWaitShown =
    !state.suppressLoadingOverlay &&
    !state.compositionOverlayDeferred &&
    shouldShowCompositionLoadingOverlay(state.compositionLoading);
  const assetWaitShown =
    state.assetOverlayVisible &&
    !state.shaderTransitionLoading &&
    !compositionWaitShown &&
    !state.previewError;
  const studioDraws = !state.shadow && state.loadingUi !== "host";
  return {
    compositionWaitShown,
    assetWaitShown,
    showCompositionOverlay: compositionWaitShown && studioDraws,
    showAssetOverlay: assetWaitShown && studioDraws,
  };
}

export function useAssetCover(assetsLoading: AssetWaitState, shadow: boolean | undefined) {
  const [visible, setVisible] = useState(false);
  const [fading, setFading] = useState(false);
  useEffect(() => {
    if (shadow) return;
    if (assetsLoading === true) {
      setVisible(true);
      setFading(false);
      return;
    }
    setFading(true);
    const timer = setTimeout(() => {
      setVisible(false);
      setFading(false);
    }, 240);
    return () => clearTimeout(timer);
  }, [assetsLoading, shadow]);
  return { visible, fading };
}
