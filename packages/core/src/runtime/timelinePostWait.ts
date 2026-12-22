import { hasPendingSeekCompletion, seekCompletionsSettled } from "./adapters/seek-dispatch";
import { wallSetTimeout } from "./wallClock";

export function createTimelinePostWait(
  needsCopy: (video: HTMLVideoElement) => boolean,
  post: () => void,
) {
  let pending: AbortController | undefined;

  const cancel = () => {
    pending?.abort();
    pending = undefined;
  };

  const wait = async (request: AbortController) => {
    await seekCompletionsSettled(needsCopy, request.signal);
    if (request.signal.aborted) return;
    window.requestAnimationFrame(() =>
      wallSetTimeout(() => {
        if (request.signal.aborted) return;
        pending = undefined;
        post();
      }),
    );
  };

  const schedule = () => {
    const request = new AbortController();
    pending = request;
    queueMicrotask(() => void wait(request));
  };

  return {
    cancel,
    refresh() {
      if (!pending) return;
      cancel();
      schedule();
    },
    defer() {
      if (!hasPendingSeekCompletion(needsCopy)) return false;
      if (!pending) schedule();
      return true;
    },
  };
}
