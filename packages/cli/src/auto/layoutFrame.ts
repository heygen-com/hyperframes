// The person shown inside a frame an effect draws (a card, a circle, a phone): the face must be inside it. A picture
// that is bigger than its box can slide inside it, so code moves it first; one that cannot is left to the fit.
import type { Finding } from "./layoutCheck.js";

type Box = [number, number, number, number];

/** One video of the clip as an effect draws it, in page pixels. */
export interface Framed {
  selector: string;
  /** Seconds into the video, which starts at the effect's start. */
  time: number;
  /** The whole picture as drawn, which can be bigger than the box it is drawn in. */
  picture: Box;
  box: Box;
  /** What of the box shows: cut by every parent that clips it, and by a circle when one clips it round. */
  shown: Box;
  round?: [number, number, number];
  /** Page pixels to one CSS pixel of the video. */
  scale: number;
}

export interface FramedAt {
  id: string;
  at: number;
  start: number;
  framed: Framed[];
}

/** Runs in the page: the videos of the clip in effect `root` that a frame smaller than the page shows. */
// fallow-ignore-next-line complexity
export function framesInPage(root: string): Framed[] {
  const effect = document.querySelector(root);
  if (!effect) return [];
  const page = [0, 0, window.innerWidth, window.innerHeight] as Box;
  const cut = (a: Box, b: Box): Box => [
    Math.max(a[0], b[0]),
    Math.max(a[1], b[1]),
    Math.min(a[2], b[2]),
    Math.min(a[3], b[3]),
  ];
  const boxOf = (el: Element): Box => {
    const r = el.getBoundingClientRect();
    return [r.left, r.top, r.right, r.bottom];
  };
  const part = (value: string, whole: number, scale: number) =>
    value.endsWith("%") ? (whole * parseFloat(value)) / 100 : parseFloat(value) * scale;
  // Up to the nearest id, or the effect's own root, by place among the parent's children.
  const selectorOf = (el: Element): string => {
    const anchor = el.closest("[id]");
    const top = anchor && effect.contains(anchor) && anchor !== effect ? anchor : effect;
    const chain: Element[] = [];
    for (let at: Element | null = el; at && at !== top; at = at.parentElement) chain.unshift(at);
    const placed = chain.map(
      (at) =>
        `${CSS.escape(at.localName)}:nth-child(${Array.prototype.indexOf.call(at.parentElement?.children ?? [], at) + 1})`,
    );
    return (top === effect ? placed : [`#${CSS.escape(top.id)}`, ...placed]).join(" > ");
  };
  const out: Framed[] = [];
  const wide = window.innerWidth / window.innerHeight;
  for (const video of effect.querySelectorAll("video")) {
    if (
      !video.videoWidth ||
      !video.checkVisibility({ opacityProperty: true, visibilityProperty: true })
    )
      continue;
    if (Math.abs(video.videoWidth / video.videoHeight / wide - 1) > 0.03) continue;
    const box = boxOf(video);
    const [w, h] = [box[2] - box[0], box[3] - box[1]];
    if (w < 2 || h < 2) continue;
    const style = getComputedStyle(video);
    const scale = video.offsetWidth ? w / video.offsetWidth : 1;
    const [sx, sy] = [w / video.videoWidth, h / video.videoHeight];
    const fit = style.objectFit;
    const s = fit === "contain" ? Math.min(sx, sy) : fit === "none" ? scale : Math.max(sx, sy);
    const [pw, ph] = fit === "fill" ? [w, h] : [video.videoWidth * s, video.videoHeight * s];
    const [px = "50%", py = "50%"] = style.objectPosition.split(" ");
    const left = box[0] + (part(px, w - pw, scale) || 0);
    const top = box[1] + (part(py, h - ph, scale) || 0);
    let shown = cut(box, page);
    let round: [number, number, number] | undefined;
    for (
      let at: Element | null = video;
      at && at !== document.documentElement;
      at = at.parentElement
    ) {
      const css = getComputedStyle(at);
      const r = boxOf(at);
      const [rw, rh] = [r[2] - r[0], r[3] - r[1]];
      const clips = at !== video && (css.overflowX !== "visible" || css.overflowY !== "visible");
      if (clips) shown = cut(shown, r);
      const radius = parseFloat(css.borderTopLeftRadius);
      const full = css.borderTopLeftRadius.endsWith("%")
        ? radius >= 50
        : radius >= Math.min(rw, rh) / 2 - 1;
      if ((clips || at === video) && full && Math.abs(rw - rh) < 0.05 * rw)
        round = [(r[0] + r[2]) / 2, (r[1] + r[3]) / 2, rw / 2];
      const circle = /^circle\(([\d.]+)(%|px) at ([\d.]+)(%|px) ([\d.]+)(%|px)\)/.exec(
        css.clipPath,
      );
      if (circle) {
        const n = (k: number, whole: number) =>
          circle[k + 1] === "%" ? (whole * Number(circle[k])) / 100 : Number(circle[k]) * scale;
        round = [r[0] + n(3, rw), r[1] + n(5, rh), n(1, Math.hypot(rw, rh) / Math.SQRT2)];
      }
      const inset = /^inset\(([^)]*)\)/.exec(css.clipPath)?.[1]?.split(/\s+/);
      if (inset) {
        const [t = "0", rr = t, b = t, l = rr] = inset;
        shown = cut(shown, [
          r[0] + part(l, rw, scale),
          r[1] + part(t, rh, scale),
          r[2] - part(rr, rw, scale),
          r[3] - part(b, rh, scale),
        ]);
      }
    }
    const area = (one: Box) => Math.max(0, one[2] - one[0]) * Math.max(0, one[3] - one[1]);
    const showing = round ? Math.min(area(shown), Math.PI * round[2] ** 2) : area(shown);
    if (showing >= 0.85 * area(page)) continue;
    out.push({
      selector: selectorOf(video),
      time: video.currentTime,
      picture: [left, top, left + pw, top + ph],
      box,
      shown,
      ...(round ? { round } : {}),
      scale,
    });
  }
  return out;
}

const CUT = 0.2;
const SAMPLES = 24;
// Room left between a face moved in and the frame's edge.
const EDGE = 12;

/** The face box, as parts of the clip's frame, in page pixels on a picture drawn at `picture`. */
const onPicture = (face: Box, picture: Box): Box => {
  const [w, h] = [picture[2] - picture[0], picture[3] - picture[1]];
  return [
    picture[0] + face[0] * w,
    picture[1] + face[1] * h,
    picture[0] + face[2] * w,
    picture[1] + face[3] * h,
  ];
};

/** How much of `face` (page pixels) the frame does not show. */
export function faceOutside(face: Box, one: Pick<Framed, "shown" | "round">): number {
  let out = 0;
  for (let i = 0; i < SAMPLES; i++)
    for (let j = 0; j < SAMPLES; j++) {
      const x = face[0] + ((i + 0.5) / SAMPLES) * (face[2] - face[0]);
      const y = face[1] + ((j + 0.5) / SAMPLES) * (face[3] - face[1]);
      const inBox =
        x >= one.shown[0] && x <= one.shown[2] && y >= one.shown[1] && y <= one.shown[3];
      const inRound = !one.round || Math.hypot(x - one.round[0], y - one.round[1]) <= one.round[2];
      if (!(inBox && inRound)) out++;
    }
  return out / SAMPLES ** 2;
}

const clamp = (v: number, a: number, b: number) =>
  Math.min(Math.max(v, Math.min(a, b)), Math.max(a, b));

/** The slide on one axis that brings [lo, hi] inside [from, to], or toward its middle when it is too big for it. */
function slide(lo: number, hi: number, from: number, to: number): number {
  if (hi - lo > to - from - 2 * EDGE) return (from + to) / 2 - (lo + hi) / 2;
  if (lo < from + EDGE) return from + EDGE - lo;
  if (hi > to - EDGE) return to - EDGE - hi;
  return 0;
}

/** Where the picture can be slid to inside its box so the face shows, as an object-position; null when it cannot. */
function slidIn(one: Framed, face: Box): { x: number; y: number } | null {
  const target: Box = one.round
    ? [
        Math.max(one.shown[0], one.round[0] - one.round[2] * 0.7),
        Math.max(one.shown[1], one.round[1] - one.round[2] * 0.7),
        Math.min(one.shown[2], one.round[0] + one.round[2] * 0.7),
        Math.min(one.shown[3], one.round[1] + one.round[2] * 0.7),
      ]
    : one.shown;
  const [pw, ph] = [one.picture[2] - one.picture[0], one.picture[3] - one.picture[1]];
  const left = clamp(
    one.picture[0] + slide(face[0], face[2], target[0], target[2]),
    one.box[0],
    one.box[2] - pw,
  );
  const top = clamp(
    one.picture[1] + slide(face[1], face[3], target[1], target[3]),
    one.box[1],
    one.box[3] - ph,
  );
  const [dx, dy] = [left - one.picture[0], top - one.picture[1]];
  if (Math.abs(dx) < 1 && Math.abs(dy) < 1) return null;
  const moved: Box = [face[0] + dx, face[1] + dy, face[2] + dx, face[3] + dy];
  if (faceOutside(moved, one) > CUT / 2) return null;
  return {
    x: Math.round((left - one.box[0]) / one.scale),
    y: Math.round((top - one.box[1]) / one.scale),
  };
}

/**
 * A finding for each effect whose frame cuts off the face, from the face box at each video's time (parts of the clip's
 * frame, or null where no face was found). Its rules slide every video in the same box so the face shows, when the
 * picture has the room; without rules, code has nothing to try.
 */
export function facesCut(seen: FramedAt[], faceAt: (t: number) => Box | null): Finding[] {
  const out: Finding[] = [];
  for (const { id, at, start, framed } of seen) {
    let worst: { one: Framed; face: Box; part: number } | null = null;
    for (const one of framed) {
      const box = faceAt(start + one.time);
      if (!box) continue;
      const face = onPicture(box, one.picture);
      const part = faceOutside(face, one);
      if (part > CUT && (!worst || part > worst.part)) worst = { one, face, part };
    }
    if (!worst) continue;
    const to = slidIn(worst.one, worst.face);
    const same = framed.filter((one) =>
      one.box.every((v, k) => Math.abs(v - (worst?.one.box[k] ?? 0)) < 2),
    );
    out.push({
      id,
      at,
      code: "face_cut",
      kind: `the frame it shows the person in cuts off ${Math.round(worst.part * 100)}% of the face`,
      text: "",
      ...(to
        ? {
            rules: same.map(
              (one) => `${one.selector} { object-position: ${to.x}px ${to.y}px !important; }`,
            ),
          }
        : {}),
    });
  }
  return out;
}
