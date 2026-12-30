import { memo } from "react";
import { RenderQueue } from "./RenderQueue";
import type { RenderJob } from "./useRenderQueue";
import { exportPreviewOnceSaved } from "./exportOnceSaved";
import { useStudioShellContext } from "../../contexts/StudioContext";

/**
 * The Renders tab, wired to the shell context.
 *
 * Split out of StudioRightPanels because every field it needs already lives in
 * that context, so routing them through the panel only made the panel longer
 * without giving anything a second reader.
 */
export const RenderQueuePanel = memo(function RenderQueuePanel() {
  const shell = useStudioShellContext();
  const { projectId, compositionDimensions, renderQueue } = shell;

  return (
    <RenderQueue
      jobs={renderQueue.jobs as RenderJob[]}
      projectId={projectId}
      onDelete={renderQueue.deleteRender}
      onCancel={renderQueue.cancelRender}
      loadError={renderQueue.loadError}
      onRetryLoad={renderQueue.reloadRenders}
      actionError={renderQueue.actionError}
      onDismissActionError={renderQueue.dismissActionError}
      onClearCompleted={renderQueue.clearCompleted}
      ffmpeg={renderQueue.ffmpeg}
      ffmpegChecking={renderQueue.ffmpegChecking}
      onRecheckFfmpeg={renderQueue.recheckFfmpeg}
      onStartRender={(format, quality, resolution, fps, gpu, gifLoop) =>
        exportPreviewOnceSaved(shell, { fps, quality, format, resolution, gpu, gifLoop })
      }
      compositionDimensions={compositionDimensions}
      isRendering={renderQueue.isRendering}
    />
  );
});
