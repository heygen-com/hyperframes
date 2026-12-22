type VisibilityStep = {
  startTime(): number;
  duration(): number;
  vars: { visibility?: unknown };
  targets(): unknown[];
};

type CapturePage = {
  __player?: { getTime(): number };
  __timelines?: Record<
    string,
    {
      time(): number;
      getChildren(nested: boolean, tweens: boolean, timelines: boolean): VisibilityStep[];
    }
  >;
};

declare global {
  interface Window {
    __hfObserveCapture?: (ids: readonly string[]) => void;
  }
}

export function installCaptureVisibility(chunk: number, fps: number): void {
  const page = window as Window & CapturePage;
  const reported = new Set<string>();
  const checked = new WeakSet<Element>();
  const record = (reason: string, index: number) => {
    const key = reason + "/" + index;
    if (reported.has(key) || reported.size >= 16) return;
    reported.add(key);
    const time = reason === "observation_failed" ? undefined : page.__player?.getTime?.();
    console.info(
      "[hyperframes] capture_visibility",
      JSON.stringify({
        chunk,
        frame: time === undefined ? null : Math.round(time * fps),
        reason,
        index,
      }),
    );
  };

  const applyStep = (host: Element, visible: Set<Element>, time: number, step: VisibilityStep) => {
    const visibility = step.vars.visibility;
    if (step.startTime() > time || visibility === undefined) return;
    for (const target of step.targets()) {
      if (!(target instanceof Element) || !host.contains(target)) continue;
      if (step.duration() === 0 && visibility === "visible") visible.add(target);
      else visible.delete(target);
    }
  };
  const inspectImage = (video: Element, index: number) => {
    const image = video.nextElementSibling;
    if (
      !(image instanceof HTMLImageElement) ||
      !image.classList.contains("__render_frame__") ||
      !image.complete ||
      !image.naturalWidth ||
      image.style.visibility === "hidden"
    ) {
      record("missing_replacement", index);
    }
  };
  const expectedTargets = (host: Element) => {
    const timeline = page.__timelines?.[host.getAttribute("data-composition-id") ?? ""];
    if (!timeline?.getChildren) return;
    const visible = new Set<Element>();
    const time = timeline.time();
    for (const step of timeline.getChildren(false, true, false)) {
      applyStep(host, visible, time, step);
    }
    checked.add(host);
    return visible;
  };

  const inspectReveal = (host: Element, index: number) => {
    if (checked.has(host)) return;
    const visible = expectedTargets(host);
    if (!visible) return;
    for (const target of visible) {
      if (getComputedStyle(target).visibility === "hidden") {
        record("hidden_target", index);
        break;
      }
    }
  };

  const inspect = (id: string, index: number) => {
    const video = window.__hfMediaEl?.(id) ?? document.getElementById(id);
    if (!video) return record("missing_video", index);
    const host = video.closest("[data-composition-file],[data-composition-src]");
    if (!host || host.closest("[data-hidden]")) return;
    if (host.hasAttribute("data-hf-clip-hidden")) return record("hidden_host", index);
    inspectImage(video, index);
    inspectReveal(host, index);
  };

  window.__hfObserveCapture = (ids) => {
    try {
      ids.forEach(inspect);
    } catch {
      record("observation_failed", -1);
    }
  };
}
