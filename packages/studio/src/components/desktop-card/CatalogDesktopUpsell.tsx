import { useEffect, useRef, useState } from "react";
import { useStudioShellContextOptional } from "../../contexts/StudioContext";
import { PlatformMark } from "./agentBrands";
import { buildAuroraRing } from "./auroraRing";
import { CARD_MEDIA } from "./cardMedia";
import {
  canShowDesktopUpsell,
  launchDesktopDownload,
  resolveDownloadOs,
  useDesktopCardStore,
} from "./desktopCardStore";

const FAN = [
  {
    src: CARD_MEDIA.kimiRefVideo,
    poster: CARD_MEDIA.kimiRefPoster,
    x: -50,
    y: 7,
    r: -8,
    mid: false,
  },
  { src: CARD_MEDIA.arollRefVideo, poster: CARD_MEDIA.arollRefPoster, x: 0, y: 0, r: 0, mid: true },
  {
    src: CARD_MEDIA.momentM1949Video,
    poster: CARD_MEDIA.momentM1949Poster,
    x: 50,
    y: 7,
    r: 8,
    mid: false,
  },
] as const;

const LEVEL = 0.91;
const inOut2 = (k: number) => (k < 0.5 ? 2 * k * k : 1 - (-2 * k + 2) ** 2 / 2);
const pose = (f: (typeof FAN)[number]) => `translate(${f.x}px,${f.y}px) rotate(${f.r}deg)`;

/** First item in the Catalog tab: dark glass poured halfway with aurora liquid and 3 fanned reels. */
export function CatalogDesktopUpsell() {
  const { route, downloaded } = useDesktopCardStore();
  const shell = useStudioShellContextOptional();
  const cardRef = useRef<HTMLDivElement | null>(null);
  const headRef = useRef<HTMLHeadingElement | null>(null);
  const ctaRef = useRef<HTMLButtonElement | null>(null);
  const tileRefs = useRef<(HTMLDivElement | null)[]>([]);
  const videoRefs = useRef<(HTMLVideoElement | null)[]>([]);
  const [open, setOpen] = useState(false);

  const visible = canShowDesktopUpsell(route);

  useEffect(() => {
    if (!visible) return;
    const card = cardRef.current;
    if (!card) return;

    const reduce =
      typeof window.matchMedia === "function" &&
      window.matchMedia("(prefers-reduced-motion: reduce)").matches;

    const liquid = buildAuroraRing(card, { radius: 12, res: 0.5 });
    liquid.seek(0, { level: 0 });

    let pourRaf = 0;
    const anims: Animation[] = [];
    const safeAnim = (el: Element | null, kf: Keyframe[], ms: number, delay = 0) => {
      if (!el || typeof el.animate !== "function") return;
      try {
        const a = el.animate(kf, {
          duration: ms,
          delay,
          easing: "cubic-bezier(0.22, 1, 0.36, 1)",
          fill: "backwards",
        });
        a.finished?.catch(() => {});
        anims.push(a);
      } catch {
        // happy-dom stub
      }
    };

    const videos = videoRefs.current;
    const tiles = tileRefs.current;
    const head = headRef.current;
    const cta = ctaRef.current;

    const startEntrance = () => {
      setOpen(true);
      videos.forEach((v) => {
        if (!v) return;
        v.muted = true;
        try {
          const p = v.play();
          if (p && typeof p.catch === "function") p.catch(() => {});
        } catch {
          // ignore
        }
      });

      if (reduce) {
        liquid.seek(0, { level: LEVEL });
        return;
      }

      const t0 = performance.now();
      liquid.setFill({ level: 0, wave: 0, phase: 0 });
      liquid.play();
      const step = (now: number) => {
        const s = (now - t0) / 1000;
        const k = Math.min(1, Math.max(0, (s - 0.06) / 1.3));
        liquid.setFill({
          level: LEVEL * inOut2(k),
          wave: 0.05 * Math.sin(Math.PI * Math.min(1, s / 1.8)),
          phase: 0.55 * s,
        });
        if (s < 1.8) {
          pourRaf = requestAnimationFrame(step);
        } else {
          liquid.setFill({ level: LEVEL, wave: 0 });
          pourRaf = 0;
        }
      };
      pourRaf = requestAnimationFrame(step);

      safeAnim(
        head,
        [
          { opacity: 0, transform: "translateY(8px)" },
          { opacity: 1, transform: "none" },
        ],
        500,
        120,
      );
      [1, 0, 2].forEach((idx, order) => {
        const f = FAN[idx]!;
        const from = `translate(0px,${f.mid ? 44 : 26}px) rotate(0deg)`;
        safeAnim(
          tiles[idx] ?? null,
          [
            { opacity: 0, transform: from, offset: 0 },
            { opacity: 1, offset: 0.35 },
            { opacity: 1, transform: pose(f) },
          ],
          900,
          300 + order * 90,
        );
      });
      safeAnim(
        cta,
        [
          { opacity: 0, transform: "translateY(6px)" },
          { opacity: 1, transform: "none" },
        ],
        450,
        520,
      );
    };

    const rafStart = requestAnimationFrame(startEntrance);

    const io =
      typeof IntersectionObserver === "function"
        ? new IntersectionObserver((entries) => {
            const entry = entries[0];
            if (!entry) return;
            videos.forEach((v) => {
              if (!v) return;
              try {
                if (entry.isIntersecting) {
                  const p = v.play();
                  if (p && typeof p.catch === "function") p.catch(() => {});
                } else {
                  v.pause();
                }
              } catch {
                // ignore
              }
            });
          })
        : null;
    io?.observe(card);

    return () => {
      cancelAnimationFrame(rafStart);
      cancelAnimationFrame(pourRaf);
      io?.disconnect();
      anims.forEach((a) => a.cancel());
      videos.forEach((v) => {
        try {
          v?.pause();
        } catch {
          // ignore
        }
      });
      liquid.destroy();
    };
  }, [visible]);

  if (!visible || !route) return null;

  const { key: osKey, label: osLabel } = resolveDownloadOs(route.context.os);

  return (
    <div
      ref={cardRef}
      className="hf-up"
      data-testid="catalog-desktop-upsell"
      data-open={open ? "true" : "false"}
      role="region"
      aria-labelledby="hf-up-title"
    >
      <h2 ref={headRef} id="hf-up-title" className="hf-up-title">
        Download the desktop app to give your agent access to thousands of videos.
      </h2>
      <div className="hf-up-fan">
        {FAN.map((item, idx) => (
          <div
            key={item.src}
            ref={(el) => {
              tileRefs.current[idx] = el;
            }}
            className={item.mid ? "hf-up-tile hf-up-tile-mid" : "hf-up-tile"}
            style={{ transform: pose(item) }}
          >
            <video
              ref={(el) => {
                videoRefs.current[idx] = el;
              }}
              muted
              loop
              playsInline
              preload="metadata"
              src={item.src}
              poster={item.poster}
            />
          </div>
        ))}
      </div>
      <button
        ref={ctaRef}
        type="button"
        className="hf-up-cta"
        data-testid="catalog-desktop-upsell-cta"
        onClick={() => launchDesktopDownload(route, "catalog", shell?.showToast)}
      >
        <PlatformMark os={osKey} />
        <span>{downloaded ? "Download started" : osLabel}</span>
      </button>
    </div>
  );
}
