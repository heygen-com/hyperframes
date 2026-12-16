import {
  forwardRef,
  useEffect,
  useId,
  useMemo,
  useRef,
  type AnchorHTMLAttributes,
  type ButtonHTMLAttributes,
  type ForwardedRef,
  type MutableRefObject,
  type ReactNode,
  type RefObject,
} from "react";
import { auroraColor, buildAuroraRing } from "../desktop-card/auroraRing";
import { cn } from "./cn";

// Hover electric crackle constants matching Jake's createTrim prototype 1:1.
const MORPH_MS = 180;
const GAP_MS = 120;
const SEG = 5;
const PAD = 12;

interface PillSize {
  W: number;
  H: number;
  P: number;
}

interface CrackleArc {
  k: number;
  t: number;
  span: number;
  born: number;
  life: number;
}

interface Pt {
  x: number;
  y: number;
}

function makeRng(seedInput: number): () => number {
  let seed = seedInput;
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let x = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
    return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
  };
}

/** Standard CSS Color 4 sRGB string without `rgb()` / `#hex` literals. */
function hueCss(u: number, white: number): string {
  const [r, g, b] = auroraColor(Math.min(1, Math.max(0, u)));
  const mix = (v: number) => ((v + (255 - v) * white) / 255).toFixed(4);
  return `color(srgb ${mix(r)} ${mix(g)} ${mix(b)})`;
}

function pointOnPill(size: PillSize, t: number, out: number): Pt {
  const { W, H, P } = size;
  const r = H / 2;
  const flat = Math.max(0, W - H);
  const per = 2 * flat + Math.PI * H;
  let d = (((t % 1) + 1) % 1) * per;
  if (d < flat) return { x: P + r + d, y: P - out };
  d -= flat;
  if (d < Math.PI * r) {
    const a = -Math.PI / 2 + d / r;
    return { x: P + W - r + (r + out) * Math.cos(a), y: P + r + (r + out) * Math.sin(a) };
  }
  d -= Math.PI * r;
  if (d < flat) return { x: P + W - r - d, y: P + H + out };
  d -= flat;
  const a = Math.PI / 2 + d / r;
  return { x: P + r + (r + out) * Math.cos(a), y: P + r + (r + out) * Math.sin(a) };
}

function buildHoverMarkup(
  size: PillSize,
  ms: number,
  base: number,
): { wisps: string; heat: string } {
  const perim = 2 * Math.max(0, size.W - size.H) + Math.PI * size.H;
  const flat = Math.max(0, size.W - size.H);
  const cap = (Math.PI * (size.H / 2)) / perim;

  const capT = (r: () => number) =>
    r() < 0.5 ? flat / perim + r() * cap : (2 * flat + (Math.PI * size.H) / 2) / perim + r() * cap;

  const makeArc = (k: number): CrackleArc => {
    const r = makeRng(base * 100003 + k * 7919 + 1);
    const span = 0.04 + r() * 0.1;
    const t = (r() < 0.45 ? capT(r) : r()) - span / 2;
    return { k, t, span, born: (k + r() * 0.8) * GAP_MS, life: 240 + r() * 400 };
  };

  const count = (w: CrackleArc) => Math.max(8, Math.round((w.span * perim) / 1.6));

  const rise = (t: number, off: number): Pt => {
    const p = pointOnPill(size, t, 0);
    const q = pointOnPill(size, t, 1);
    const nx = q.x - p.x;
    const ny = -Math.max(0.35, 1 - Math.abs(nx));
    const k = Math.hypot(nx, ny) || 1;
    return { x: p.x + (nx / k) * off, y: p.y + (ny / k) * off };
  };

  const pose = (n: number, seed: number): number[] => {
    const r = makeRng(seed);
    let walk = 0;
    return Array.from({ length: n + 1 }, (_, i) => {
      walk = Math.max(-1, Math.min(5, walk + (r() - 0.38) * 1.4));
      const spike = r() < 0.12 ? 2.5 + r() * 4.5 : 0;
      return (
        Math.pow(Math.max(0, Math.sin((Math.PI * i) / n)), 0.6) * (walk + (r() - 0.5) * 1.8 + spike)
      );
    });
  };

  const shape = (w: CrackleArc, s: number, age: number): Pt[] => {
    const n = count(w);
    const j = Math.floor(age / MORPH_MS);
    const k = (age - j * MORPH_MS) / MORPH_MS;
    const seed = (q: number) => base * 100003 + w.k * 7919 + s * 104729 + q * 1299709;
    const a = pose(n, seed(j));
    const b = pose(n, seed(j + 1));
    const e = k * k * (3 - 2 * k);
    return a.map((v, i) => rise(w.t + (w.span * i) / n, v + (b[i]! - v) * e));
  };

  const line = (ps: Pt[]) =>
    ps.map((q, i) => `${i ? "L" : "M"}${q.x.toFixed(1)} ${q.y.toFixed(1)}`).join("");

  const curve = (ps: Pt[]) => {
    let d = `M${ps[0]!.x.toFixed(1)} ${ps[0]!.y.toFixed(1)}`;
    for (let i = 1; i < ps.length - 1; i++) {
      const a = ps[i]!;
      const b = ps[i + 1]!;
      d += ` Q${a.x.toFixed(1)} ${a.y.toFixed(1)} ${((a.x + b.x) / 2).toFixed(1)} ${((a.y + b.y) / 2).toFixed(1)}`;
    }
    const z = ps[ps.length - 1]!;
    return `${d} L${z.x.toFixed(1)} ${z.y.toFixed(1)}`;
  };

  let wisps = "";
  let heat = "";
  const startK = Math.max(0, Math.floor((ms - 640) / GAP_MS) - 1);
  for (let k = startK; k * GAP_MS <= ms; k++) {
    const w = makeArc(k);
    const age = ms - w.born;
    if (age < 0 || age >= w.life) continue;
    const fade = Math.sin((Math.PI * age) / w.life);
    const u = (pointOnPill(size, w.t + w.span / 2, 0).x - size.P) / Math.max(1, size.W);
    const strands: readonly [number, number][] = [
      [0.8, 1],
      [0.5, 0.6],
    ];
    strands.forEach(([width, op], s) => {
      const ps = shape(w, s, age);
      const n = ps.length - 1;
      const o = op * (0.3 + 0.7 * fade);
      for (let j = 0; j < SEG; j++) {
        const c = hueCss((((u - 0.25 + s * 0.3 + (0.5 * j) / (SEG - 1)) % 1) + 1) % 1, 0.1);
        const a = 0.6 + 0.4 * Math.sin((Math.PI * (j + 0.5)) / SEG);
        const slice = ps.slice(Math.floor((n * j) / SEG), Math.ceil((n * (j + 1)) / SEG) + 1);
        wisps += `<path d="${curve(slice)}" fill="none" stroke="${c}" stroke-width="${width}" stroke-linejoin="round" stroke-linecap="round" stroke-opacity="${(o * a).toFixed(2)}"/>`;
      }
      if (s === 0) {
        const core = ps.slice(Math.floor(n * 0.35), Math.ceil(n * 0.65) + 1);
        wisps += `<path d="${curve(core)}" fill="none" stroke="${hueCss(u, 0.8)}" stroke-width=".6" stroke-linecap="round" stroke-opacity="${(o * 0.9).toFixed(2)}"/>`;
      }
    });
    const n = count(w);
    const edgePts: Pt[] = [];
    for (let i = 0; i <= n; i++) edgePts.push(pointOnPill(size, w.t + (w.span * i) / n, 0));
    heat += `<path d="${line(edgePts)}" fill="none" stroke="${hueCss(u, 0.7)}" stroke-width="1.3" stroke-linecap="round" stroke-opacity="${(0.95 * fade).toFixed(2)}"/>`;
  }
  return { wisps, heat };
}

function useAuroraTrim(innerRef: RefObject<HTMLElement | null>, disabled: boolean) {
  const uid = `hf-trim-${useId().replace(/:/g, "")}`;
  const liveRef = useRef<{
    aurora: ReturnType<typeof buildAuroraRing>;
    onEnter: () => void;
    onLeave: () => void;
  } | null>(null);
  const wasDisabled = useRef(false);

  useEffect(() => {
    const btn = innerRef.current;
    if (!btn) return;
    const aurora = buildAuroraRing(btn);
    let size: PillSize | null = null;
    let timer = 0;
    let live = true;

    const motion =
      typeof window.matchMedia === "function"
        ? window.matchMedia("(prefers-reduced-motion: reduce)")
        : null;
    const still = () => motion?.matches === true;

    const buildChrome = () => {
      if (!live) return;
      btn.querySelectorAll(".hf-trim-edge, .hf-trim-wisps").forEach((el) => el.remove());
      const W = btn.offsetWidth;
      const H = btn.offsetHeight;
      if (W <= 0 || H <= 0) return;
      const FW = W + 2 * PAD;
      const FH = H + 2 * PAD;
      size = { W, H, P: PAD };
      const stops = Array.from(
        { length: 11 },
        (_, i) => `<stop offset="${i / 10}" stop-color="${hueCss(i / 10, 0.15)}"/>`,
      ).join("");
      btn.insertAdjacentHTML(
        "beforeend",
        `<svg class="hf-trim-edge" width="${FW}" height="${FH}" style="left:-${PAD}px;top:-${PAD}px" aria-hidden="true">
            <defs>
              <filter id="${uid}-heat" filterUnits="userSpaceOnUse" x="0" y="0" width="${FW}" height="${FH}">
                <feGaussianBlur in="SourceGraphic" stdDeviation="1.1" result="g"/>
                <feComponentTransfer in="g" result="g"><feFuncA type="linear" slope=".7"/></feComponentTransfer>
                <feMerge><feMergeNode in="g"/><feMergeNode in="SourceGraphic"/></feMerge>
              </filter>
              <linearGradient id="${uid}-hue" gradientUnits="userSpaceOnUse" x1="${PAD}" y1="0" x2="${PAD + W}" y2="0">${stops}</linearGradient>
            </defs>
            <g class="hf-trim-heat"><rect x="${PAD}" y="${PAD}" width="${W}" height="${H}" rx="${H / 2}" fill="none" stroke="url(#${uid}-hue)" stroke-width="1.15" filter="url(#${uid}-heat)"/></g>
          </svg>
          <svg class="hf-trim-wisps" width="${FW}" height="${FH}" style="left:-${PAD}px;top:-${PAD}px" aria-hidden="true">
            <defs>
              <filter id="${uid}-wisp" filterUnits="userSpaceOnUse" x="0" y="0" width="${FW}" height="${FH}">
                <feGaussianBlur in="SourceGraphic" stdDeviation=".7" result="g"/>
                <feMerge><feMergeNode in="g"/><feMergeNode in="SourceGraphic"/></feMerge>
              </filter>
            </defs>
            <g class="hf-trim-hot" filter="url(#${uid}-wisp)"></g>
            <g class="hf-trim-w" filter="url(#${uid}-wisp)"></g>
          </svg>`,
      );
    };

    const drawHover = (ms: number, base: number) => {
      if (!size) return;
      const g = btn.querySelector(".hf-trim-wisps .hf-trim-w");
      const hot = btn.querySelector(".hf-trim-wisps .hf-trim-hot");
      if (!g || !hot) return;
      const { wisps, heat } = buildHoverMarkup(size, ms, base);
      g.innerHTML = wisps;
      hot.innerHTML = heat;
    };

    const onEnter = () => {
      if (still() || btn.matches(":disabled") || btn.getAttribute("aria-disabled") === "true")
        return;
      window.clearInterval(timer);
      if (!size) buildChrome();
      const start = performance.now();
      const base = Math.floor(Math.random() * 1e6);
      drawHover(0, base);
      timer = window.setInterval(() => drawHover(performance.now() - start, base), 40);
    };

    const onLeave = () => {
      window.clearInterval(timer);
      timer = 0;
      btn.querySelectorAll(".hf-trim-wisps g").forEach((g) => {
        g.innerHTML = "";
      });
    };

    const onMotion = () => {
      if (still()) onLeave();
    };
    btn.addEventListener("mouseenter", onEnter);
    btn.addEventListener("mouseleave", onLeave);
    motion?.addEventListener?.("change", onMotion);
    liveRef.current = { aurora, onEnter, onLeave };
    buildChrome();
    void document.fonts?.ready?.then(buildChrome);

    const ro =
      typeof ResizeObserver === "function" ? new ResizeObserver(() => buildChrome()) : null;
    ro?.observe(btn);

    return () => {
      live = false;
      window.clearInterval(timer);
      ro?.disconnect();
      btn.removeEventListener("mouseenter", onEnter);
      btn.removeEventListener("mouseleave", onLeave);
      motion?.removeEventListener?.("change", onMotion);
      btn.querySelectorAll(".hf-trim-edge, .hf-trim-wisps").forEach((el) => el.remove());
      aurora.destroy();
      liveRef.current = null;
    };
  }, [uid, innerRef]);

  useEffect(() => {
    const live = liveRef.current;
    if (disabled) {
      live?.aurora.seek(0);
      live?.onLeave();
    } else if (live && wasDisabled.current) {
      live.aurora.play();
      if (innerRef.current?.matches(":hover")) live.onEnter();
    }
    wasDisabled.current = disabled;
  }, [disabled, innerRef]);
}

const disabledBy = (props: { disabled?: boolean; "aria-disabled"?: boolean | "true" | "false" }) =>
  Boolean(props.disabled) || props["aria-disabled"] === true || props["aria-disabled"] === "true";

function useBothRefs<T>(innerRef: MutableRefObject<T | null>, forwardedRef: ForwardedRef<T>) {
  return useMemo(() => bothRefs(innerRef, forwardedRef), [innerRef, forwardedRef]);
}

function bothRefs<T>(innerRef: MutableRefObject<T | null>, forwardedRef: ForwardedRef<T>) {
  return (node: T | null) => {
    innerRef.current = node;
    if (typeof forwardedRef !== "function") {
      if (forwardedRef) forwardedRef.current = node;
      return;
    }
    const cleanup: unknown = forwardedRef(node);
    if (typeof cleanup !== "function") return;
    return () => {
      innerRef.current = null;
      cleanup();
    };
  };
}

const PillFace = ({ children, shine }: { children: ReactNode; shine: string | undefined }) => (
  <span className="hf-trim-label">
    {children}
    {shine && (
      <span className="hf-trim-shine" aria-hidden="true">
        {shine}
      </span>
    )}
  </span>
);

export interface AuroraPillProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  /** The words the hover's green sweep runs over: the pill's own text, when its face is one line of it. */
  shine?: string;
}

/** A glowing liquid-glass aurora pill button (the header's "Make editing easier" look), for any button's face. */
export const AuroraPill = forwardRef<HTMLButtonElement, AuroraPillProps>(function AuroraPill(
  { shine, className, children, type = "button", ...rest },
  forwardedRef,
) {
  const innerRef = useRef<HTMLButtonElement | null>(null);
  const ref = useBothRefs(innerRef, forwardedRef);
  useAuroraTrim(innerRef, disabledBy(rest));
  return (
    <button ref={ref} type={type} className={cn("hf-trim hf-aurora", className)} {...rest}>
      <PillFace shine={shine}>{children}</PillFace>
    </button>
  );
});

const inert = <T extends object>(props: T) =>
  Object.fromEntries(Object.entries(props).filter(([name]) => !/^on[A-Z]/.test(name)));

export interface AuroraPillLinkProps extends AnchorHTMLAttributes<HTMLAnchorElement> {
  href: string;
  shine?: string;
}

export const AuroraPillLink = forwardRef<HTMLAnchorElement, AuroraPillLinkProps>(
  function AuroraPillLink({ shine, className, children, href, ...rest }, forwardedRef) {
    const innerRef = useRef<HTMLAnchorElement | null>(null);
    const ref = useBothRefs(innerRef, forwardedRef);
    const off = disabledBy(rest);
    useAuroraTrim(innerRef, off);
    return (
      <a
        ref={ref}
        className={cn("hf-trim hf-aurora", className)}
        {...(off ? { ...inert(rest), role: "link", "aria-disabled": "true" } : { href, ...rest })}
      >
        <PillFace shine={shine}>{children}</PillFace>
      </a>
    );
  },
);
