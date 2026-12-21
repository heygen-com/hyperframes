import { CARD_MEDIA } from "./cardMedia";
import type { DesktopCardSceneIndex } from "./desktopCardStore";
import {
  SCENE_PLAYERS,
  curT,
  fillHomeCard,
  placeSlot,
  type CamState,
  type HomeCardData,
  type LayerKey,
  type SceneContext,
} from "./cardScenePlayers";
import {
  DUR,
  EASE,
  PH,
  REF_X,
  SECTIONS,
  VIS_H,
  VIS_W,
  type CardStageElements,
} from "./cardStageTypes";

const camT = (c: CamState) => `translate(${-c.x * c.s}px,${-c.y * c.s}px) scale(${c.s})`;

const SEND_ARROW_SVG =
  '<svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M6 10V2M2.5 5.5 6 2l3.5 3.5"/></svg>';

function safeAnimate(
  el: Element | null,
  keyframes: Keyframe[],
  options: KeyframeAnimationOptions,
  bag: Animation[],
  persistEnd = true,
): Animation | null {
  if (!el) return null;
  const last = keyframes[keyframes.length - 1];
  const applyFinal = () => {
    if (!persistEnd || !last || !(el instanceof HTMLElement || el instanceof SVGElement)) return;
    for (const [k, v] of Object.entries(last)) {
      if (k !== "offset" && k !== "easing" && v !== undefined) {
        (el.style as unknown as Record<string, string>)[k] = String(v);
      }
    }
  };
  if (typeof el.animate !== "function") {
    applyFinal();
    return null;
  }
  try {
    const a = el.animate(keyframes, options);
    a.finished?.catch(() => {});
    bag.push(a);
    if (persistEnd) {
      a.onfinish = () => {
        applyFinal();
        a.cancel();
      };
    }
    return a;
  } catch {
    applyFinal();
    return null;
  }
}

function populateHomeGrid(
  cards: (HTMLDivElement | null)[],
  items: readonly HomeCardData[],
  slots: number[],
): void {
  items.forEach((item, i) => {
    const el = cards[i] ?? null;
    fillHomeCard(el, item);
    placeSlot(el, i);
    slots[i] = i;
    if (el) el.style.opacity = "1";
  });
}

function updateHeadline(
  box: HTMLDivElement | null,
  text: string,
  animate: boolean,
  reduce: boolean,
): void {
  if (!box) return;
  const spans = [...box.querySelectorAll("span")];
  spans.slice(0, -1).forEach((s) => s.remove());
  const old = spans[spans.length - 1];
  const next = document.createElement("span");
  next.textContent = text;
  box.appendChild(next);
  if (!old) return;
  if (!animate || reduce || typeof old.animate !== "function") {
    old.remove();
    return;
  }
  const out = old.animate(
    [
      { transform: "translateY(0)", opacity: 1 },
      { transform: "translateY(-6px)", opacity: 0 },
    ],
    { duration: 200, easing: EASE.in, fill: "forwards" },
  );
  out.finished?.catch(() => {});
  out.onfinish = () => old.remove();
  out.oncancel = () => old.remove();
  const enter = next.animate(
    [
      { transform: "translateY(8px)", opacity: 0 },
      { transform: "translateY(0)", opacity: 1 },
    ],
    {
      duration: 380,
      delay: 200,
      easing: "cubic-bezier(0.22, 1, 0.36, 1)",
      fill: "backwards",
    },
  );
  enter.finished?.catch(() => {});
}

export interface CardChoreographyController {
  jump: (idx: DesktopCardSceneIndex) => void;
  stop: () => void;
}

export function createCardChoreography(params: {
  cardEl: HTMLDivElement;
  stage: CardStageElements;
  lineBox: HTMLDivElement | null;
  segBars: (HTMLElement | null)[];
  agentHeadline: string;
}): CardChoreographyController | null {
  const { cardEl, stage, lineBox, segBars, agentHeadline } = params;
  const { layerP, layerA, layerB, layerR, cursor } = stage;
  if (!layerP || !layerA || !layerB || !layerR || !cursor) return null;

  const layers: Record<LayerKey, HTMLDivElement> = { P: layerP, A: layerA, B: layerB, R: layerR };
  const lines = [
    agentHeadline,
    "Comment and draw on any frame",
    "All your projects, available instantly",
    "The motion library",
    "Remix any video",
  ];
  const reduce =
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  let timers: number[] = [];
  let anims: Animation[] = [];
  let curLayer: LayerKey = "P";
  let curPos = { x: 200, y: 300 };
  const cams: Record<"A" | "B", CamState> = {
    A: { x: 0, y: 410, s: 1 },
    B: { x: 0, y: 0, s: 0.6 },
  };
  const projSlots = CARD_MEDIA.projects.map((_, i) => i);
  const syncSlots = CARD_MEDIA.synced.map(() => 0);

  const at = (sec: number, fn: () => void) => {
    timers.push(window.setTimeout(fn, sec * 1000));
  };
  const anim: SceneContext["anim"] = (el, kf, durSec, ease = EASE.out, delaySec = 0) =>
    safeAnimate(
      el,
      kf,
      {
        duration: reduce ? 0 : durSec * 1000,
        easing: ease,
        delay: reduce ? 0 : delaySec * 1000,
        fill: "forwards",
      },
      anims,
    );
  const killAll = () => {
    for (const t of timers) window.clearTimeout(t);
    timers = [];
    for (const a of anims) {
      a.onfinish = null;
      a.cancel();
    }
    anims = [];
  };
  const pauseVideos = (keep: HTMLVideoElement[] = []) => {
    cardEl.querySelectorAll("video").forEach((v) => {
      if (keep.includes(v)) return;
      try {
        v.pause();
      } catch {
        // happy-dom stub
      }
    });
  };
  const setCam: SceneContext["setCam"] = (el, key, c) => {
    cams[key] = c;
    if (el) el.style.transform = camT(c);
  };
  const setHomeTab = (forYou: boolean) => {
    stage.tabProjects?.setAttribute("data-active", forYou ? "false" : "true");
    stage.tabForYou?.setAttribute("data-active", forYou ? "true" : "false");
  };

  const resetP = () => {
    layerP.querySelectorAll<HTMLElement>(".hf-dc-app-tile").forEach((t) => {
      t.style.opacity = "0";
      t.style.transform = "translateX(0px)";
    });
  };
  const resetA = () => {
    stage.drawBtn?.setAttribute("data-active", "false");
    stage.commentBtn?.setAttribute("data-active", "true");
    if (stage.stroke) stage.stroke.style.strokeDashoffset = "1";
    if (stage.pin) stage.pin.style.transform = "scale(0)";
    if (stage.bubble) {
      stage.bubble.style.transform = "scale(0)";
      stage.bubble.style.opacity = "1";
      stage.bubble.classList.remove("hf-dc-sent");
    }
    if (stage.bubbleText) stage.bubbleText.textContent = "";
    if (stage.bubbleSend) stage.bubbleSend.innerHTML = SEND_ARROW_SVG;
    setCam(stage.camA, "A", { x: 0, y: 410, s: 1 });
  };
  const resetB = (mode: "projects" | "library") => {
    setHomeTab(mode !== "projects");
    if (stage.wipe) stage.wipe.style.clipPath = "circle(0px at 50% 50%)";
    try {
      stage.wipeVideo?.pause();
    } catch {
      // ignore
    }
    if (stage.addBtn) stage.addBtn.style.opacity = "0";
    if (mode === "projects") {
      populateHomeGrid(stage.projCards, CARD_MEDIA.projects, projSlots);
      CARD_MEDIA.synced.forEach((item, i) => {
        const el = stage.syncCards[i] ?? null;
        fillHomeCard(el, item);
        placeSlot(el, 0);
        syncSlots[i] = 0;
        if (el) el.style.opacity = "0";
      });
      setCam(stage.camB, "B", { x: 0, y: 0, s: 0.6 });
    } else {
      stage.syncCards.forEach((el) => {
        if (el) el.style.opacity = "0";
      });
      populateHomeGrid(stage.projCards, CARD_MEDIA.library, projSlots);
    }
  };
  const resetR = () => {
    if (stage.phRefBox) stage.phRefBox.style.transform = `translate(${REF_X}px,${PH.top}px)`;
    if (stage.phResBox) {
      stage.phResBox.style.transform = `translate(${REF_X}px,${PH.top}px)`;
      stage.phResBox.style.opacity = "0";
    }
    if (stage.arrow) stage.arrow.style.transform = "scale(0)";
    layerR.querySelectorAll("video").forEach((v) => {
      try {
        v.pause();
        v.currentTime = 0;
      } catch {
        // ignore
      }
    });
  };

  const ctx: SceneContext = {
    cardEl,
    stage,
    layers,
    cursor,
    cams,
    projSlots,
    syncSlots,
    getCurPos: () => curPos,
    setCurPos: (p) => {
      curPos = p;
    },
    at,
    anim,
    pauseVideos,
    setCam,
    moveCam: (el, key, c, dur, ease = EASE.inOut2) => {
      anim(el, [{ transform: camT(cams[key]) }, { transform: camT(c) }], dur, ease);
      cams[key] = c;
    },
    setCursor: (p) => {
      curPos = p;
      cursor.style.transform = curT(p);
    },
    moveCursor: (p, dur, ease = EASE.out) => {
      anim(cursor, [{ transform: curT(curPos) }, { transform: curT(p) }], dur, ease);
      curPos = p;
    },
    tap: () => {
      anim(
        cursor,
        [
          { transform: curT(curPos) },
          { transform: curT(curPos, 0.84), offset: 0.31 },
          { transform: curT(curPos) },
        ],
        0.32,
        "linear",
      );
    },
    press: (el) => {
      anim(
        el,
        [
          { transform: "scale(1)" },
          { transform: "scale(.94)", offset: 0.3 },
          { transform: "scale(1)" },
        ],
        0.32,
        "linear",
      );
    },
    toScreen: (key, p) => ({
      x: (p.x - cams[key].x) * cams[key].s,
      y: (p.y - cams[key].y) * cams[key].s,
    }),
    setHomeTab,
    showLayer: (k) => {
      (Object.entries(layers) as [LayerKey, HTMLDivElement][]).forEach(([name, el]) => {
        el.style.transform = name === k ? "translate(0px,0px)" : `translate(${VIS_W}px,0px)`;
      });
      curLayer = k;
    },
    slide: (toK, dir = "left") => {
      const [ox, oy, ix, iy] = dir === "left" ? [-VIS_W, 0, VIS_W, 0] : [0, -VIS_H, 0, VIS_H];
      anim(
        layers[curLayer],
        [{ transform: "translate(0px,0px)" }, { transform: `translate(${ox}px,${oy}px)` }],
        0.8,
        EASE.inOut,
      );
      anim(
        layers[toK],
        [{ transform: `translate(${ix}px,${iy}px)` }, { transform: "translate(0px,0px)" }],
        0.8,
        EASE.inOut,
      );
      curLayer = toK;
    },
    resetP,
    resetA,
    resetB,
    resetR,
  };

  const fillSegs = (i: number) => {
    segBars.forEach((bar, k) => {
      if (!bar) return;
      bar.getAnimations?.().forEach((a) => a.cancel());
      bar.style.width = k < i ? "100%" : "0%";
    });
    const activeBar = segBars[i];
    if (activeBar) {
      safeAnimate(
        activeBar,
        [{ width: "0%" }, { width: "100%" }],
        { duration: DUR[i]! * 1000, easing: "linear", fill: "forwards" },
        anims,
      );
    }
  };

  const feature = (i: DesktopCardSceneIndex, fromSeam: boolean) => {
    fillSegs(i);
    updateHeadline(lineBox, lines[i] ?? "", fromSeam, reduce);
    const tileVideos = [...cardEl.querySelectorAll<HTMLVideoElement>(".hf-dc-tile-video")];
    pauseVideos(i >= 3 ? tileVideos : []);
    SCENE_PLAYERS[i]!(ctx, fromSeam);
    at(DUR[i]!, () => feature(((i + 1) % SECTIONS.length) as DesktopCardSceneIndex, true));
  };

  return {
    jump(idx: DesktopCardSceneIndex) {
      killAll();
      resetP();
      resetA();
      resetB("projects");
      resetR();
      feature(idx, false);
    },
    stop() {
      killAll();
      pauseVideos();
    },
  };
}
