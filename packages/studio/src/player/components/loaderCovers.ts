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
