import { useEffect, type RefObject } from "react";
import { usePlayerStore } from "../store/playerStore";
import { postRuntimeControlMessage } from "../lib/runtimeProtocol";
import { onPreviewPromoted } from "../sceneSwap";

/** Sends quality, Retry capability and each retry to the live preview; replays on reload or promotion. */
export function usePreviewQualityForwarding(iframeRef: RefObject<HTMLIFrameElement | null>): void {
  const level = usePlayerStore((state) => state.previewQuality);
  const canRetryCopies = usePlayerStore((state) => state.previewCopiesCanRetry);
  const retries = usePlayerStore((state) => state.previewCopiesRetry);
  useEffect(() => {
    const frame = iframeRef.current;
    if (frame)
      postRuntimeControlMessage(frame.contentWindow, "set-preview-quality", {
        level,
        canRetryCopies,
      });
  }, [iframeRef, level, canRetryCopies]);
  useEffect(() => {
    return onPreviewPromoted(document, ({ live }) => {
      if (live !== iframeRef.current) return;
      const state = usePlayerStore.getState();
      state.setPreviewCopies(null);
      postRuntimeControlMessage(live.contentWindow, "set-preview-quality", {
        level: state.previewQuality,
        canRetryCopies: state.previewCopiesCanRetry,
      });
    });
  }, [iframeRef]);
  const factsRequests = usePlayerStore((state) => state.previewFactsRequests);
  useEffect(() => {
    const frame = iframeRef.current;
    if (frame && factsRequests > 0)
      postRuntimeControlMessage(frame.contentWindow, "request-preview-facts");
  }, [iframeRef, factsRequests]);
  useEffect(() => {
    const frame = iframeRef.current;
    if (frame && retries > 0)
      postRuntimeControlMessage(frame.contentWindow, "retry-preview-copies");
  }, [iframeRef, retries]);
}
