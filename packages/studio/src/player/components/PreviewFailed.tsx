import { useLayoutEffect } from "react";
import { usePlayerStore } from "../store/playerStore";

export function FilmPreviewFailed(props: { message: string; onRetry: () => void }) {
  useLayoutEffect(() => usePlayerStore.getState().showErrorCard(), []);
  return <PreviewFailed {...props} />;
}

/** A preview that could not load, over its frame, with the one way back. */
export function PreviewFailed({ message, onRetry }: { message?: string; onRetry: () => void }) {
  return (
    <div
      className="absolute inset-0 z-40 flex items-center justify-center bg-black/90 px-6 text-center"
      data-hyperframes-ignore=""
      data-testid="composition-preview-error"
    >
      <div className="max-w-sm">
        <p className="text-sm font-semibold text-white">Preview failed to load</p>
        {message && <p className="mt-1 text-xs text-neutral-400">{message}</p>}
        <button
          type="button"
          className="mt-4 rounded-md bg-white px-3 py-1.5 text-xs font-semibold text-black transition-colors hover:bg-neutral-200"
          onClick={onRetry}
        >
          Retry preview
        </button>
      </div>
    </div>
  );
}
