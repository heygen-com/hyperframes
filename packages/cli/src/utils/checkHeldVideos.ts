import { relative } from "node:path";
import type { Page } from "puppeteer-core";
import { parseHTML } from "@hyperframes/parsers/linkedom";
import {
  decideMediaProxyEligibility,
  scanProjectMediaCodecMap,
  shouldPrewarmProxy,
  type AssetCodecFacts,
} from "@hyperframes/studio-server/media-codec-map";
import { findFFmpeg, findFFprobe } from "../browser/ffmpeg.js";
import {
  heldVideoHints,
  localVideos,
  projectLocalFile,
  type HeldVideoProbe,
} from "../commands/snapshotHeldVideos.js";

/** Videos Chrome cannot play, drawn from FFmpeg into check's screenshots, so check waits for no browser copy. */
export interface HeldVideos {
  beforeNavigate(page: Page): Promise<void>;
  onLoaded(page: Page): Promise<void>;
  /** Takes `shot` with the frames of `time` on the page, then puts the page back as the audits know it. */
  shoot<T>(page: Page, time: number, shot: () => Promise<T>): Promise<T>;
  missedAt(time: number): boolean;
  /** The first frame of each file that could not be drawn, and why. */
  unread(): { time: number; message: string }[];
  /** Drops what Chrome only says because a video is held, such as a texture upload that finds no frame. */
  withoutEchoes<T extends { message: string }>(drafts: T[]): T[];
}

/** For a film whose videos all play in Chrome, or go through browser copies. */
export const NO_HELD_VIDEOS: HeldVideos = {
  beforeNavigate: async () => {},
  onLoaded: async () => {},
  shoot: (_page, _time, shot) => shot(),
  missedAt: () => false,
  unread: () => [],
  withoutEchoes: (drafts) => drafts,
};

/** Chrome never shows these as the render does: no decoder for them anywhere, or HDR it would not tone-map. */
const needsDrawing = (facts: AssetCodecFacts): boolean =>
  decideMediaProxyEligibility(facts).eligible &&
  (shouldPrewarmProxy(facts) || facts.representativeMime === null);

/** The ids to draw, or null when a film uses such a file in a way FFmpeg frames cannot stand in for. */
function drawableIds(
  projectDir: string,
  html: string,
  files: ReadonlySet<string>,
): string[] | null {
  const fileOf = (src: string) => projectLocalFile(projectDir, src);
  const drawn = localVideos(html).filter(({ src }) => files.has(fileOf(src) ?? ""));
  const { document } = parseHTML(html);
  const srcsOf = (tag: string) =>
    [...document.querySelectorAll(tag)].flatMap((el) => {
      const src = el.getAttribute("src") ?? el.querySelector("source")?.getAttribute("src");
      return src && files.has(fileOf(src) ?? "") ? [fileOf(src)!] : [];
    });
  const videos = srcsOf("video");
  const used = new Set([...videos, ...srcsOf("audio")]);
  return videos.length === drawn.length && used.size === files.size ? drawn.map((v) => v.id) : null;
}

// Both run in the page. The engine hides a <video> it draws over; the audits must not see that, nor the picture.
function rememberVideoStyles(ids: string[]): void {
  const held = new Set(ids);
  const styles = new Map<Element, string | null>();
  for (const video of document.querySelectorAll("video")) {
    const id = (window as { __hfMediaId?: (el: Element) => string }).__hfMediaId?.(video);
    if (held.has(id || video.id)) styles.set(video, video.getAttribute("style"));
  }
  Reflect.set(window, "__hyperframesVideoStyles", styles);
}

function removeDrawnFrames(): void {
  const styles = Reflect.get(window, "__hyperframesVideoStyles") as
    | Map<Element, string | null>
    | undefined;
  for (const [video, style] of styles ?? []) {
    const frame = video.nextElementSibling;
    if (frame?.classList.contains("__render_frame__")) frame.remove();
    if (style === null) video.removeAttribute("style");
    else video.setAttribute("style", style);
  }
}

/** Holds every video Chrome cannot play, or undefined when there is none, or one that needs a browser copy. */
export async function holdUnplayableVideos(
  projectDir: string,
  html: string,
  durationOf: (page: Page) => Promise<number>,
  onFrame?: () => void,
): Promise<HeldVideos | undefined> {
  const codecMap = await scanProjectMediaCodecMap(projectDir, [{ html }]).catch(() => ({}));
  const unplayable = Object.entries(codecMap).filter(([, facts]) => needsDrawing(facts));
  // ponytail: an audit reads a see-through video's own pixels, so one sends the whole film to browser copies.
  if (unplayable.length === 0 || unplayable.some(([, facts]) => facts.hasAlpha)) return undefined;
  const files = new Set(unplayable.map(([path]) => projectLocalFile(projectDir, path) ?? path));
  const ids = drawableIds(projectDir, html, files);
  if (!ids || !findFFmpeg() || !findFFprobe()) return undefined;

  const { MEDIA_RENDER_ID_ATTR } = await import("@hyperframes/core");
  const { applyVideoMetadataHints, holdRenderFrameVideos } = await import("@hyperframes/engine");
  const { compositionFps, createVideoFrameSource } = await import("../commands/snapshot.js");
  const probes = new Map<string, Promise<HeldVideoProbe>>();
  const drawn = new Set(ids);
  const videos = localVideos(html).filter(({ id }) => drawn.has(id));
  const hints = await heldVideoHints(projectDir, videos, probes);
  const sizes = Object.fromEntries(hints.map(({ id, width, height }) => [id, { width, height }]));
  const missed = new Set<number>();
  const unread = new Map<string, { time: number; message: string }>();
  let source: ReturnType<typeof createVideoFrameSource> | undefined;
  const sourceFor = async (page: Page) =>
    createVideoFrameSource({
      serveDir: projectDir,
      onlyIds: drawn,
      heldVideoIds: ids,
      heldProbes: probes,
      duration: await durationOf(page),
      fps: compositionFps(html),
      warnings: [],
      onFrame,
      onUnread: (path, time, why) => {
        missed.add(time);
        const file = relative(projectDir, path);
        const message = `A frame of ${file} could not be read, so check did not see that video there: ${why.replaceAll(path, file)}`;
        if (!unread.has(path)) unread.set(path, { time, message });
      },
    });
  return {
    async beforeNavigate(page) {
      await page.evaluateOnNewDocument(holdRenderFrameVideos, ids, MEDIA_RENDER_ID_ATTR);
      await page.evaluateOnNewDocument((held) => {
        Reflect.set(window, "__hyperframesHeldVideos", held);
        // Present but empty: a video only a script names still asks for its copy when it fails to play.
        Reflect.set(window, "__HF_MEDIA_CODEC_MAP__", {});
      }, sizes);
    },
    onLoaded: (page) => applyVideoMetadataHints(page, hints),
    async shoot(page, time, shot) {
      source ??= sourceFor(page);
      source.catch(() => (source = undefined));
      const frames = await source;
      await page.evaluate(rememberVideoStyles, ids);
      try {
        missed.delete(time);
        await frames.paint(page, time, [time]);
        return await shot();
      } finally {
        // expected: a page that died mid-shot cannot be put back, and the shot's own error says why
        await page.evaluate(removeDrawnFrames).catch(() => undefined);
      }
    },
    missedAt: (time) => missed.has(time),
    unread: () => [...unread.values()],
    withoutEchoes: (drafts) => drafts.filter(({ message }) => !/Image2D: no video$/.test(message)),
  };
}
