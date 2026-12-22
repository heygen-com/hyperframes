import { hasPendingSeekCompletion, seekCompletionsSettled } from "./adapters/seek-dispatch";
import { wallSetTimeout } from "./wallClock";

export function createTimelinePostWait(
  needsCopy: (video: HTMLVideoElement) => boolean,
  post: () => void,
) {
  type Request = { controller: AbortController; phase: "waiting" | "scheduled" };
  let pending: Request | undefined;

  const cancel = () => {
    pending?.controller.abort();
    pending = undefined;
  };

  const wait = async (request: Request) => {
    await seekCompletionsSettled(needsCopy, request.controller.signal);
    if (request.controller.signal.aborted) return;
    request.phase = "scheduled";
    window.requestAnimationFrame(() =>
      wallSetTimeout(() => {
        if (request.controller.signal.aborted) return;
        pending = undefined;
        post();
      }),
    );
  };

  const schedule = () => {
    const request: Request = { controller: new AbortController(), phase: "waiting" };
    pending = request;
    queueMicrotask(() => void wait(request));
  };

  return {
    cancel,
    refresh() {
      if (pending?.phase !== "waiting") return;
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
