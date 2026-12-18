// Aurora liquid fill canvas for the install pill and Catalog upsell card.
// Coordinates are normalized to pill width u (0..1) and height v (0..1) with a 3 s slosh period.

import { onPreviewGestureHeld } from "../../player/lib/previewGestureHold";
import { getAuroraTables, sampleTable, smoothStep } from "./auroraTables";

const PERIOD = 3;
const DRIFT = 0.04;
const BASE: readonly [number, number, number] = [13, 6, 33];
const MILK: readonly [number, number, number] = [152, 152, 154];
const WHITE: readonly [number, number, number] = [238, 240, 241];
const GLOW: readonly [number, number, number] = [54, 55, 60];

/** Sample the aurora's core RGB triplet at normalized horizontal position `u` (0..1). */
export function auroraColor(u: number): [number, number, number] {
  const out = sampleTable(getAuroraTables().core, Math.min(1, Math.max(0, u)), [0, 0, 0]);
  return [Math.round(out[0]!), Math.round(out[1]!), Math.round(out[2]!)];
}

interface AuroraFillState {
  level?: number;
  wave?: number;
  phase?: number;
}

export interface AuroraController {
  seek: (t: number, fill?: AuroraFillState) => void;
  play: () => void;
  setFill: (fill: AuroraFillState) => void;
  destroy: () => void;
}

const COL_KEYS = [
  "u",
  "s",
  "a",
  "b",
  "sig",
  "lam",
  "hold",
  "phi",
  "k0",
  "ka",
  "kb",
  "K",
  "S",
  "cr",
  "cg",
  "cb",
  "er",
  "eg",
  "eb",
  "mr",
  "mg",
  "mb",
] as const;

type AuroraCols = Record<(typeof COL_KEYS)[number], Float32Array>;

interface InternalState {
  host: HTMLElement;
  canvas: HTMLCanvasElement;
  ctx: CanvasRenderingContext2D;
  res?: number;
  radius?: number;
  level: number;
  wave: number;
  phase: number;
  W: number;
  H: number;
  t: number;
  raf: number;
  held: boolean;
  visible: boolean;
  previewDragging: boolean;
  img: ImageData | null;
  alpha: Uint8ClampedArray;
  add: Float32Array;
  mix: Float32Array;
  cols: AuroraCols;
}

function roundedRectDist(
  px: number,
  py: number,
  W: number,
  H: number,
  r: number,
  rr: number,
  len: number,
): [number, number] {
  if (rr === r) {
    const dist = r - len;
    return [dist, dist / H];
  }
  const qx = Math.abs(px - W / 2) - W / 2 + rr;
  const qy = Math.abs(py - H / 2) - H / 2 + rr;
  const dist = rr - Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) - Math.min(Math.max(qx, qy), 0);
  const k = 0.035 * H;
  const dh =
    (-k *
      Math.log(
        Math.exp(-px / k) + Math.exp(-(W - px) / k) + Math.exp(-py / k) + Math.exp(-(H - py) / k),
      )) /
    H;
  return [dist, dh];
}

function fillGeometryMasks(st: InternalState, W: number, H: number, dpr: number): void {
  const n = W * H;
  const r = H / 2;
  const rimW = Math.max(0.6 * dpr, 0.011 * H);
  const rr = st.radius == null ? r : Math.min(r, st.radius * dpr);
  st.alpha = new Uint8ClampedArray(n);
  st.add = new Float32Array(n);
  st.mix = new Float32Array(n);
  for (let y = 0, p = 0; y < H; y++) {
    const py = y + 0.5;
    for (let x = 0; x < W; x++, p++) {
      const px = x + 0.5;
      const dx = px - Math.min(W - r, Math.max(r, px));
      const dy = py - r;
      const len = Math.hypot(dx, dy);
      const nx = len ? dx / len : 0;
      const ny = len ? dy / len : 0;
      const [dist, dh] = roundedRectDist(px, py, W, H, r, rr, len);
      st.alpha[p] = Math.round(255 * Math.min(1, Math.max(0, dist + 0.5)));
      st.add[p] = Math.exp(-dh / 0.065) * (0.35 + 0.65 * Math.abs(nx));
      const bottom =
        0.85 * Math.exp(-Math.pow(Math.max(0, dh) / 0.09, 1.2)) * smoothStep(0.15, 0.8, ny);
      const key = Math.max(0, -0.8 * nx - 0.6 * ny);
      const lit = 0.07 + 0.3 * key * key + 0.82 * smoothStep(-0.5, 0.8, ny);
      const rim = lit * Math.exp(-Math.pow(Math.max(0, dist) / rimW, 2));
      st.mix[p] = 1 - (1 - bottom) * (1 - rim);
    }
  }
}

function fillColumnTables(cols: AuroraCols, W: number): void {
  const T = getAuroraTables();
  const tmp3 = [0, 0, 0];
  const tmp1 = [0];
  for (const key of COL_KEYS) cols[key] = new Float32Array(W);
  for (let i = 0; i < W; i++) {
    const u = (i + 0.5) / W;
    cols.u[i] = u;
    sampleTable(T.surf, u, tmp3);
    cols.s[i] = tmp3[0]!;
    cols.a[i] = tmp3[1]!;
    cols.b[i] = tmp3[2]!;
    cols.sig[i] = sampleTable(T.sigma, u, tmp1)[0]!;
    cols.lam[i] = sampleTable(T.lambda, u, tmp1)[0]!;
    cols.hold[i] = sampleTable(T.hold, u, tmp1)[0]!;
    sampleTable(T.depth, u, tmp3);
    cols.k0[i] = tmp3[0]!;
    cols.ka[i] = tmp3[1]!;
    cols.kb[i] = tmp3[2]!;
    cols.phi[i] = sampleTable(T.phi, u, tmp1)[0]!;
  }
}

function measure(st: InternalState): boolean {
  const w = st.host.offsetWidth;
  const h = st.host.offsetHeight;
  if (w <= 0 || h <= 0) return false;
  const dpr = st.res ?? Math.min(3, Math.max(1, window.devicePixelRatio || 1));
  const W = Math.max(1, Math.round(w * dpr));
  const H = Math.max(1, Math.round(h * dpr));
  if (W === st.W && H === st.H) return false;
  st.W = W;
  st.H = H;
  st.canvas.width = W;
  st.canvas.height = H;
  st.img = st.ctx.createImageData(W, H);
  fillGeometryMasks(st, W, H, dpr);
  fillColumnTables(st.cols, W);
  return true;
}

function updateColumnFrame(st: InternalState, t: number): void {
  const { W, cols, level, wave, phase } = st;
  const T = getAuroraTables();
  const tmp = [0, 0, 0];
  const w = (2 * Math.PI) / PERIOD;
  const sn = Math.sin(w * t);
  const cs = 1 - Math.cos(w * t);
  const drift = (DRIFT * cs) / 2;
  const applyPour = level !== 1 || wave !== 0;
  for (let i = 0; i < W; i++) {
    const u = cols.u[i]!;
    let sv = cols.s[i]! + cols.a[i]! * sn + cols.b[i]! * cs;
    if (applyPour) {
      sv = 1.12 + (sv - 1.12) * level + wave * Math.sin(2 * Math.PI * (1.5 * u + phase));
    }
    cols.S[i] = sv;
    cols.K[i] = Math.max(0.25, cols.k0[i]! + cols.ka[i]! * sn + cols.kb[i]! * cs);
    const uc = u - drift * Math.max(0, 1 - Math.abs(u - 0.68) / 0.12);
    sampleTable(T.core, uc, tmp);
    cols.cr[i] = tmp[0]!;
    cols.cg[i] = tmp[1]!;
    cols.cb[i] = tmp[2]!;
    sampleTable(T.edge, uc, tmp);
    cols.er[i] = tmp[0]!;
    cols.eg[i] = tmp[1]!;
    cols.eb[i] = tmp[2]!;
    sampleTable(T.mid, uc, tmp);
    cols.mr[i] = tmp[0]! * cols.cr[i]!;
    cols.mg[i] = tmp[1]! * cols.cg[i]!;
    cols.mb[i] = tmp[2]! * cols.cb[i]!;
  }
}

function sampleLiquidRgb(
  cols: AuroraCols,
  x: number,
  d: number,
  out: [number, number, number],
): void {
  if (d < 0) {
    const k = Math.exp(d / cols.phi[x]!);
    out[0] = BASE[0] + (cols.er[x]! - BASE[0]) * k;
    out[1] = BASE[1] + (cols.eg[x]! - BASE[1]) * k;
    out[2] = BASE[2] + (cols.eb[x]! - BASE[2]) * k;
    return;
  }
  const sig = cols.sig[x]!;
  if (d < sig) {
    let k = d / sig;
    k = k * k * (3 - 2 * k);
    const k0 = (1 - k) * (1 - k);
    const k1 = 2 * k * (1 - k);
    const k2 = k * k;
    out[0] = k0 * cols.er[x]! + k1 * cols.mr[x]! + k2 * cols.cr[x]!;
    out[1] = k0 * cols.eg[x]! + k1 * cols.mg[x]! + k2 * cols.cg[x]!;
    out[2] = k0 * cols.eb[x]! + k1 * cols.mb[x]! + k2 * cols.cb[x]!;
    return;
  }
  const e = d - sig - cols.hold[x]! * cols.K[x]!;
  const k = e <= 0 ? 1 : Math.exp(-e / (cols.lam[x]! * cols.K[x]!));
  out[0] = MILK[0] + (cols.cr[x]! - MILK[0]) * k;
  out[1] = MILK[1] + (cols.cg[x]! - MILK[1]) * k;
  out[2] = MILK[2] + (cols.cb[x]! - MILK[2]) * k;
}

function draw(st: InternalState, t: number): void {
  if (!st.img || st.W <= 0 || st.H <= 0) return;
  const { W, H, img, alpha, add, mix, cols } = st;
  const d8 = img.data;
  updateColumnFrame(st, t);
  const rgb: [number, number, number] = [0, 0, 0];
  for (let y = 0, p = 0; y < H; y++) {
    const v = (y + 0.5) / H;
    for (let x = 0; x < W; x++, p++) {
      const q = p * 4;
      const al = alpha[p]!;
      if (!al) {
        d8[q + 3] = 0;
        continue;
      }
      sampleLiquidRgb(cols, x, v - cols.S[x]!, rgb);
      const ad = add[p]!;
      const m = mix[p]!;
      const r = Math.max(rgb[0], BASE[0] + ad * GLOW[0]);
      const g = Math.max(rgb[1], BASE[1] + ad * GLOW[1]);
      const b = Math.max(rgb[2], BASE[2] + ad * GLOW[2]);
      d8[q] = r + (WHITE[0] - r) * m;
      d8[q + 1] = g + (WHITE[1] - g) * m;
      d8[q + 2] = b + (WHITE[2] - b) * m;
      d8[q + 3] = al;
    }
  }
  st.ctx.putImageData(img, 0, 0);
  st.t = t;
}

const NOOP_CONTROLLER: AuroraController = {
  seek: () => {},
  play: () => {},
  setFill: () => {},
  destroy: () => {},
};

/** Attach the animated aurora canvas inside `host` (a pill button or rounded card). */
export function buildAuroraRing(
  host: HTMLElement,
  opts: { res?: number; radius?: number; time?: number } = {},
): AuroraController {
  const canvas = document.createElement("canvas");
  canvas.className = "hf-aurora-fill";
  canvas.style.cssText = "position:absolute;inset:0;width:100%;height:100%";
  canvas.setAttribute("aria-hidden", "true");
  let ctx: CanvasRenderingContext2D | null = null;
  try {
    ctx = canvas.getContext("2d");
  } catch {
    ctx = null;
  }
  if (!ctx) return NOOP_CONTROLLER;

  host.classList.add("hf-aurora");
  if (typeof getComputedStyle === "function" && getComputedStyle(host).position === "static") {
    host.classList.add("hf-aurora-anchor");
  }
  host.prepend(canvas);

  const reduce =
    typeof window.matchMedia === "function"
      ? window.matchMedia("(prefers-reduced-motion: reduce)")
      : null;

  const emptyCols = Object.fromEntries(COL_KEYS.map((k) => [k, new Float32Array(0)])) as AuroraCols;

  const st: InternalState = {
    host,
    canvas,
    ctx,
    res: opts.res,
    radius: opts.radius,
    level: 1,
    wave: 0,
    phase: 0,
    W: 0,
    H: 0,
    t: 0,
    raf: 0,
    held: false,
    visible: true,
    previewDragging: false,
    img: null,
    alpha: new Uint8ClampedArray(0),
    add: new Float32Array(0),
    mix: new Float32Array(0),
    cols: emptyCols,
  };

  const start = performance.now() - (opts.time ?? 0) * 1000;
  const stop = () => {
    cancelAnimationFrame(st.raf);
    st.raf = 0;
  };
  const loop = () => {
    if (!st.raf && !st.held && st.visible && !st.previewDragging && !(reduce?.matches ?? false)) {
      st.raf = requestAnimationFrame(frame);
    }
  };
  const frame = (now: number) => {
    st.raf = 0;
    if (st.W === 0) measure(st);
    draw(st, (now - start) / 1000);
    loop();
  };

  if (measure(st)) draw(st, opts.time ?? 0);
  loop();

  const ro =
    typeof ResizeObserver === "function"
      ? new ResizeObserver(() => {
          if (measure(st)) draw(st, st.t);
        })
      : null;
  ro?.observe(host);

  const io =
    typeof IntersectionObserver === "function"
      ? new IntersectionObserver((entries) => {
          const entry = entries[0];
          if (!entry) return;
          st.visible = entry.isIntersecting;
          if (st.visible) loop();
          else stop();
        })
      : null;
  io?.observe(host);

  const onMotion = () => {
    if (reduce?.matches) {
      stop();
      draw(st, 0);
    } else {
      loop();
    }
  };
  reduce?.addEventListener?.("change", onMotion);

  const unhear = onPreviewGestureHeld((held) => {
    st.previewDragging = held;
    if (held) stop();
    else loop();
  });

  return {
    seek(t: number, fill: AuroraFillState = {}) {
      st.held = true;
      stop();
      st.level = fill.level ?? 1;
      st.wave = fill.wave ?? 0;
      st.phase = fill.phase ?? 0;
      if (st.W === 0) measure(st);
      draw(st, t);
    },
    play() {
      st.held = false;
      loop();
    },
    setFill(fill: AuroraFillState) {
      if (fill.level !== undefined) st.level = fill.level;
      if (fill.wave !== undefined) st.wave = fill.wave;
      if (fill.phase !== undefined) st.phase = fill.phase;
    },
    destroy() {
      stop();
      ro?.disconnect();
      io?.disconnect();
      reduce?.removeEventListener?.("change", onMotion);
      unhear();
      canvas.remove();
      host.classList.remove("hf-aurora", "hf-aurora-anchor");
    },
  };
}
