import type { CaptureVideoMetadataHint } from "../types.js";

/** In-page, before any script: holds replaced videos at preload none from parse (Chrome ignores a later none). */
export function holdRenderFrameVideos(
  ids: readonly string[],
  renderIdAttr: string,
  sizes: readonly CaptureVideoMetadataHint[] = [],
  pageReadsVideoAttr = "",
): void {
  const held = new Set(ids);
  const sizeOf = new Map(sizes.map((size) => [size.id, size]));
  const sized = new Set<HTMLVideoElement>();
  const isSized = (target: unknown): target is HTMLVideoElement =>
    sized.has(target as HTMLVideoElement);
  /** Videos told to load again whose `loadstart` has not come yet. */
  const reloading = new WeakSet<HTMLVideoElement>();
  const win = window as Window & {
    __HF_RENDER_FRAME_VIDEO_IDS?: readonly string[];
    __hfHeldVideosLoaded?: () => void;
  };
  win.__HF_RENDER_FRAME_VIDEO_IDS = ids;
  const hold = (el: Element) => {
    if (!(el instanceof HTMLVideoElement)) return;
    const id = el.getAttribute(renderIdAttr) || el.id;
    if (!held.has(id)) return;
    el.preload = "none";
    const size = sizeOf.get(id);
    if (!size || sized.has(el) || !document.documentElement.hasAttribute(pageReadsVideoAttr))
      return;
    sized.add(el);
    const unheldFacts = { videoWidth: size.width, videoHeight: size.height, readyState: 4 };
    for (const [name, value] of Object.entries(unheldFacts))
      Object.defineProperty(el, name, { value, configurable: true });
    const load = () => {
      reloading.add(el);
      HTMLMediaElement.prototype.load.call(el);
    };
    Object.defineProperty(el, "load", { value: load, configurable: true, writable: true });
  };
  new MutationObserver((records) => {
    for (const record of records) {
      const { target } = record;
      if (record.type === "attributes" && isSized(target) && target.hasAttribute("src"))
        reloading.add(target);
      for (const node of record.addedNodes) {
        if (node.nodeType !== 1) continue;
        hold(node as Element);
        for (const video of (node as Element).querySelectorAll("video")) hold(video);
      }
    }
  }).observe(document, { childList: true, subtree: true, attributeFilter: ["src"] });
  const loadEvents = ["loadedmetadata", "loadeddata", "canplay", "canplaythrough"];
  const told = new WeakMap<EventTarget, Set<string>>();
  let telling = false;
  const tell = (video: HTMLVideoElement) => {
    for (const type of loadEvents)
      if (!reloading.has(video) && !told.get(video)?.has(type))
        video.dispatchEvent(new Event(type));
  };
  // A page whose handler calls play() makes Chrome load the held video too, so each event passes once.
  const passOnce = (event: Event) => {
    const video = event.target;
    if (!isSized(video)) return;
    const types = told.get(video) ?? new Set<string>();
    if (telling && types.has(event.type)) event.stopImmediatePropagation();
    told.set(video, types.add(event.type));
  };
  for (const type of loadEvents) window.addEventListener(type, passOnce, true);
  // A reload gets its events after the page's own loadstart handlers, where a browser sends them.
  const onLoadStart = ({ target: video }: Event) => {
    if (!isSized(video) || !reloading.delete(video)) return;
    told.delete(video);
    if (telling) video.addEventListener("loadstart", () => tell(video), { once: true });
  };
  window.addEventListener("loadstart", onLoadStart, true);
  win.__hfHeldVideosLoaded = () => {
    telling = true;
    for (const video of sized) tell(video);
  };
}
