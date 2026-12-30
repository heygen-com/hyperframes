type VisibilityTimeline = {
  parent: VisibilityTimeline | null;
  startTime(): number;
  timeScale(): number;
  paused(): boolean;
  repeat(): number;
  time(): number;
  getChildren(nested: boolean, tweens: boolean, timelines: boolean): VisibilityStep[];
};

type VisibilityStep = {
  parent: VisibilityTimeline;
  startTime(): number;
  endTime(): number;
  duration(): number;
  vars: { visibility?: unknown; autoAlpha?: unknown; clearProps?: unknown; runBackwards?: boolean };
  targets(): unknown[];
};

type CapturePage = {
  __player?: { getTime(): number };
  __timelines?: Record<string, VisibilityTimeline>;
};

type ObserveCapture = (
  ids: readonly string[],
  isVisualAncestorHidden: (element: Element) => boolean,
) => void;

declare global {
  interface Window {
    __hfObserveCapture?: ObserveCapture;
  }
}

export function installCaptureVisibility(chunk: number, fps: number): void {
  const page = window as Window & CapturePage;
  type Change = { at: number; visible: boolean };
  const schedules = new WeakMap<object, Map<Element, Change[]>>();
  const reported = new Map<string, Set<Element | string>>();
  let count = 0;
  const record = (reason: string, index: number, identity: Element | string) => {
    const seen = reported.get(reason) ?? new Set<Element | string>();
    if (seen.has(identity) || count >= 16) return;
    seen.add(identity);
    reported.set(reason, seen);
    count++;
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

  const clearsVisibility = (props: unknown) =>
    props === true ||
    props === "all" ||
    (typeof props === "string" && props.split(",").includes("visibility"));

  const inSceneTime = (changes: Change[], step: VisibilityStep, scene: VisibilityTimeline) => {
    for (
      let parent: VisibilityTimeline | null = step.parent;
      parent && parent !== scene;
      parent = parent.parent
    ) {
      const start = parent.startTime();
      const scale = parent.timeScale();
      if (parent.paused() || parent.repeat() || scale <= 0) {
        changes = [{ at: start, visible: false }];
        continue;
      }
      for (const change of changes) change.at = start + change.at / scale;
    }
    for (const change of changes) change.at = Math.round(change.at * 1e7) / 1e7;
    return changes;
  };
  const fadesToZero = (step: VisibilityStep) =>
    step.vars.autoAlpha === 0 && !step.vars.runBackwards && step.duration() > 0;

  const visibilityChanges = (step: VisibilityStep): Change[] => {
    const { visibility, autoAlpha, clearProps } = step.vars;
    const changes: Change[] = [];
    if (visibility !== undefined || autoAlpha !== undefined) {
      changes.push({
        at: step.startTime(),
        visible: autoAlpha === undefined && step.duration() === 0 && visibility === "visible",
      });
    }
    if (fadesToZero(step) || clearsVisibility(clearProps)) {
      changes.push({ at: step.endTime(), visible: false });
    }
    return changes;
  };
  const scheduleFor = (timeline: VisibilityTimeline) => {
    const cached = schedules.get(timeline);
    if (cached) return cached;
    const schedule = new Map<Element, Change[]>();
    for (const step of timeline.getChildren(true, true, false)) {
      const local = visibilityChanges(step);
      if (!local.length) continue;
      const events = inSceneTime(local, step, timeline);
      for (const target of step.targets()) {
        if (!(target instanceof Element)) continue;
        const changes = schedule.get(target) ?? [];
        changes.push(...events);
        schedule.set(target, changes);
      }
    }
    for (const changes of schedule.values()) changes.sort((a, b) => a.at - b.at).reverse();
    schedules.set(timeline, schedule);
    return schedule;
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
      record("missing_replacement", index, video);
    }
  };
  const hostSelector = "[data-composition-file],[data-composition-src]";
  let timedHosts: { host: Element; start: number; end: number }[] | undefined;
  let remaining = 0;
  const expectsVisible = (changes: Change[], time: number) =>
    changes.find((change) => change.at <= time)?.visible;
  const timelineFor = (host: Element) =>
    page.__timelines?.[host.getAttribute("data-composition-id") ?? ""];
  const inspectReveal = (host: Element, index: number) => {
    const timeline = timelineFor(host);
    if (!timeline?.getChildren) return;
    const time = timeline.time();
    for (const [target, changes] of scheduleFor(timeline)) {
      if (remaining <= 0) break;
      if (!expectsVisible(changes, time) || !host.contains(target)) continue;
      if (target.closest("[data-hidden],[data-hf-clip-hidden]")) continue;
      remaining--;
      if (getComputedStyle(target).visibility === "hidden") {
        record("hidden_target", index, target);
      }
    }
  };
  const addTimedHosts = (hosts: Map<Element, number>) => {
    const time = page.__player?.getTime();
    if (time !== undefined) {
      timedHosts ??= Array.from(document.querySelectorAll(hostSelector), (host) => {
        const start = Number(host.getAttribute("data-start"));
        return { host, start, end: start + Number(host.getAttribute("data-duration")) };
      }).filter(({ start, end }) => end > start);
      for (const { host, start, end } of timedHosts) {
        if (time < start || time >= end || hosts.has(host) || !host.isConnected) continue;
        if (!host.closest("[data-hidden],[data-hf-clip-hidden]")) hosts.set(host, -1);
      }
    }
  };
  const inspect: ObserveCapture = (ids, isVisualAncestorHidden) => {
    const hosts = new Map<Element, number>();
    ids.forEach((id, index) => {
      const video = window.__hfMediaEl?.(id) ?? document.getElementById(id);
      if (!video) return record("missing_video", index, id);
      const host = video.closest(hostSelector);
      if (!host || host.closest("[data-hidden]")) return;
      if (host.hasAttribute("data-hf-clip-hidden")) return record("hidden_host", index, host);
      if (!isVisualAncestorHidden(video)) inspectImage(video, index);
      if (!hosts.has(host)) hosts.set(host, index);
    });
    addTimedHosts(hosts);
    remaining = 64;
    for (const [host, index] of hosts) inspectReveal(host, index);
  };

  window.__hfObserveCapture = (ids, isVisualAncestorHidden) => {
    if (count >= 16) return;
    try {
      inspect(ids, isVisualAncestorHidden);
    } catch {
      record("observation_failed", -1, "page");
    }
  };
}
