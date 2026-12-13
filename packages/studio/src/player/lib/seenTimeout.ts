// A deadline that counts only time the preview could be seen. A hidden document draws nothing and a suspended or
// throttled window draws no frames, so neither may spend a wait that readiness needs frames to meet.

let stageUnseen: () => boolean = () => false;

/** The host's answer to "is the preview's stage hidden or covered now"; returns what removes it. */
export function setPreviewStageUnseen(probe: () => boolean): () => void {
  stageUnseen = probe;
  return () => {
    if (stageUnseen === probe) stageUnseen = () => false;
  };
}

const documentHidden = () =>
  typeof document !== "undefined" && document.visibilityState === "hidden";

export type SeenWait = "starved" | "unseen";

/** Calls `spent` once `ms` pass while the preview could be seen, and returns what stops it. Hidden, it waits and
 * starts the full `ms` again on showing; a timer that fires before any frame drew waits for one and starts over; an
 * unseen stage starts it over. */
export function seenTimeout(
  ms: number,
  spent: () => void,
  onWait?: (why: SeenWait) => void,
): () => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let frame: number | undefined;
  let stopped = false;
  const arm = () => {
    clearTimeout(timer);
    if (frame !== undefined) cancelAnimationFrame(frame);
    if (stopped || documentHidden()) return;
    let drew = false;
    let starved = false;
    frame = requestAnimationFrame(() => {
      frame = undefined;
      if (!starved) drew = true;
      else arm();
    });
    timer = setTimeout(() => {
      if (!drew) {
        starved = true;
        onWait?.("starved");
        return;
      }
      if (stageUnseen()) {
        onWait?.("unseen");
        arm();
        return;
      }
      stop();
      spent();
    }, ms);
  };
  const onVisibility = () => (documentHidden() ? clearTimeout(timer) : arm());
  const stop = () => {
    stopped = true;
    clearTimeout(timer);
    if (frame !== undefined) cancelAnimationFrame(frame);
    document.removeEventListener("visibilitychange", onVisibility);
  };
  document.addEventListener("visibilitychange", onVisibility);
  arm();
  return stop;
}
