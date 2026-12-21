import { CARD_MEDIA } from "./cardMedia";
import {
  BUB_POS,
  CH,
  CW,
  EASE,
  HOVER_S,
  PH,
  PICK_SLOT,
  PIN_POS,
  REF_X,
  RES_X,
  TAB_FOR_YOU_CENTER,
  VIS_H,
  VIS_W,
  slotXY,
  type CardStageElements,
} from "./cardStageTypes";

export interface CamState {
  x: number;
  y: number;
  s: number;
}

export type LayerKey = "P" | "A" | "B" | "R";
export type HomeCardData = { src: string; title: string; meta: string; video?: string };

export const curT = (p: { x: number; y: number }, s = 1) =>
  `translate(${p.x - 4.2}px,${p.y - 2.8}px) scale(${s})`;

const SEND_CHECK_SVG =
  '<svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 6.2 5 8.5l4.5-5"/></svg>';

function safePlay(v: HTMLVideoElement | null): void {
  if (!v) return;
  try {
    v.muted = true;
    const p = v.play();
    if (p && typeof p.catch === "function") p.catch(() => {});
  } catch {
    // happy-dom stub
  }
}

export function placeSlot(el: HTMLDivElement | null, slot: number): void {
  if (!el) return;
  const p = slotXY(slot);
  el.style.transform = `translate(${p.x}px,${p.y}px)`;
}

export function fillHomeCard(el: HTMLDivElement | null, data: HomeCardData): void {
  if (!el) return;
  const img = el.querySelector<HTMLImageElement>("img");
  if (img) img.src = data.src;
  el.querySelectorAll(".hf-dc-tile-video").forEach((v) => v.remove());
  if (data.video) {
    const frame = el.querySelector<HTMLElement>(".hf-dc-home-thumb");
    if (frame) {
      const v = document.createElement("video");
      v.className = "hf-dc-tile-video";
      v.src = data.video;
      v.muted = true;
      v.loop = true;
      v.playsInline = true;
      v.autoplay = true;
      frame.appendChild(v);
      safePlay(v);
    }
  }
  const titleEl = el.querySelector<HTMLElement>(".hf-dc-home-title");
  const metaEl = el.querySelector<HTMLElement>(".hf-dc-home-meta");
  if (titleEl) titleEl.textContent = data.title;
  if (metaEl) metaEl.textContent = data.meta;
}

const picRectOfPick = () => {
  const slot = slotXY(PICK_SLOT);
  return { x: slot.x, y: slot.y, w: CW, h: 146, radius: "10px" };
};

const pickCam = (): CamState => {
  const g = slotXY(PICK_SLOT);
  return {
    x: g.x + CW / 2 - VIS_W / HOVER_S / 2,
    y: g.y + CH / 2 - VIS_H / HOVER_S / 2,
    s: HOVER_S,
  };
};

const hoverSpot = () => {
  const r = picRectOfPick();
  return { x: r.x + 10, y: r.y + r.h - 36, cx: r.x + 78, cy: r.y + r.h - 23 };
};

export interface SceneContext {
  cardEl: HTMLDivElement;
  stage: CardStageElements;
  layers: Record<LayerKey, HTMLDivElement>;
  cursor: SVGSVGElement;
  cams: Record<"A" | "B", CamState>;
  projSlots: number[];
  syncSlots: number[];
  getCurPos: () => { x: number; y: number };
  setCurPos: (p: { x: number; y: number }) => void;
  at: (sec: number, fn: () => void) => void;
  anim: (
    el: Element | null,
    kf: Keyframe[],
    durSec: number,
    ease?: string,
    delaySec?: number,
  ) => Animation | null;
  pauseVideos: (keep?: HTMLVideoElement[]) => void;
  setCam: (el: HTMLDivElement | null, key: "A" | "B", c: CamState) => void;
  moveCam: (
    el: HTMLDivElement | null,
    key: "A" | "B",
    c: CamState,
    dur: number,
    ease?: string,
  ) => void;
  setCursor: (p: { x: number; y: number }) => void;
  moveCursor: (p: { x: number; y: number }, dur: number, ease?: string) => void;
  tap: () => void;
  press: (el: Element | null) => void;
  toScreen: (key: "A" | "B", p: { x: number; y: number }) => { x: number; y: number };
  setHomeTab: (forYou: boolean) => void;
  showLayer: (k: LayerKey) => void;
  slide: (toK: LayerKey, dir?: "left" | "up") => void;
  resetP: () => void;
  resetA: () => void;
  resetB: (mode: "projects" | "library") => void;
  resetR: () => void;
}

function playAgentScene(ctx: SceneContext, fromSeam: boolean): void {
  ctx.resetP();
  if (fromSeam) ctx.slide("P");
  else ctx.showLayer("P");
  ctx.setCursor({ x: 420, y: 300 });
  ctx.layers.P.querySelectorAll<HTMLElement>(".hf-dc-app-tile").forEach((tile, k) =>
    ctx.at(0.25 + k * 0.08, () => {
      tile.style.opacity = "1";
      ctx.anim(
        tile,
        [
          { transform: "translateX(240px)", opacity: 0 },
          { transform: "translateX(0px)", opacity: 1 },
        ],
        0.9,
        EASE.back,
      );
    }),
  );
}

function playCommentScene(ctx: SceneContext, fromSeam: boolean): void {
  const { stage, cursor } = ctx;
  ctx.resetA();
  if (fromSeam) ctx.slide("A");
  else ctx.showLayer("A");
  ctx.setCursor({ x: 150, y: 290 });
  ctx.at(0.15, () => ctx.moveCursor(ctx.toScreen("A", { x: 117, y: 611 }), 0.8));
  ctx.at(0.95, () => {
    ctx.tap();
    ctx.press(stage.drawBtn);
    stage.drawBtn?.setAttribute("data-active", "true");
    stage.commentBtn?.setAttribute("data-active", "false");
  });
  ctx.at(1.25, () => {
    ctx.moveCam(stage.camA, "A", { x: 0, y: 96, s: 1 }, 0.9);
    ctx.moveCursor({ x: 44, y: 262 - 96 }, 0.9, EASE.inOut2);
  });
  ctx.at(2.25, () => {
    ctx.anim(stage.stroke, [{ strokeDashoffset: 1 }, { strokeDashoffset: 0 }], 0.9, EASE.sine);
    const sp = stage.stroke;
    if (sp && typeof sp.getTotalLength === "function") {
      const total = sp.getTotalLength();
      const kf: Keyframe[] = [];
      for (let k = 0; k <= 16; k++) {
        const pt = sp.getPointAtLength((total * k) / 16);
        kf.push({ transform: curT({ x: pt.x, y: pt.y - 96 }) });
      }
      ctx.anim(cursor, kf, 0.9, EASE.sine);
    } else {
      ctx.moveCursor({ x: PIN_POS.x, y: PIN_POS.y - 96 }, 0.9, EASE.sine);
    }
    ctx.setCurPos({ x: PIN_POS.x, y: PIN_POS.y - 96 });
  });
  ctx.at(3.2, () => {
    ctx.anim(stage.pin, [{ transform: "scale(0)" }, { transform: "scale(1)" }], 0.35, EASE.back);
    ctx.anim(
      stage.bubble,
      [
        { transform: "scale(.6)", opacity: 0 },
        { transform: "scale(1)", opacity: 1 },
      ],
      0.45,
      EASE.back,
    );
    ctx.moveCursor({ x: 352, y: 214 }, 0.6, EASE.out);
  });
  const words = "Make this bolder";
  for (let k = 1; k <= words.length; k++) {
    ctx.at(3.5 + k * 0.055, () => {
      if (stage.bubbleText) stage.bubbleText.textContent = words.slice(0, k);
    });
  }
  const sendAt = ctx.toScreen("A", { x: BUB_POS.x + 196 - 18, y: BUB_POS.y + 15 });
  ctx.at(4.65, () => ctx.moveCursor(sendAt, 0.45, EASE.out));
  ctx.at(5.15, () => {
    ctx.tap();
    ctx.press(stage.bubbleSend);
    stage.bubble?.classList.add("hf-dc-sent");
    if (stage.bubbleSend) stage.bubbleSend.innerHTML = SEND_CHECK_SVG;
  });
  ctx.at(5.45, () => ctx.moveCursor({ x: 430, y: 300 }, 0.5, EASE.in));
}

function shiftSlot(
  ctx: SceneContext,
  el: HTMLDivElement | null,
  slots: number[],
  idx: number,
): void {
  const from = slotXY(slots[idx]!);
  slots[idx] = slots[idx]! + 1;
  const to = slotXY(slots[idx]!);
  ctx.anim(
    el,
    [
      { transform: `translate(${from.x}px,${from.y}px)` },
      { transform: `translate(${to.x}px,${to.y}px)` },
    ],
    0.7,
    EASE.inOut,
  );
}

function playSyncScene(ctx: SceneContext, fromSeam: boolean): void {
  const { stage, projSlots, syncSlots } = ctx;
  ctx.resetB("projects");
  if (fromSeam) ctx.slide("B");
  else ctx.showLayer("B");
  ctx.setCursor({ x: 150, y: 300 });
  CARD_MEDIA.synced.forEach((_, k) =>
    ctx.at(0.6 + k * 0.6, () => {
      stage.projCards.forEach((el, idx) => shiftSlot(ctx, el, projSlots, idx));
      for (let s = 0; s < k; s++) shiftSlot(ctx, stage.syncCards[s] ?? null, syncSlots, s);
      const el = stage.syncCards[k] ?? null;
      const p = slotXY(0);
      syncSlots[k] = 0;
      if (el) el.style.opacity = "1";
      ctx.anim(
        el,
        [
          { transform: `translate(${p.x}px,${p.y - 18}px)`, opacity: 0 },
          { transform: `translate(${p.x}px,${p.y}px)`, opacity: 1 },
        ],
        0.75,
        EASE.back,
      );
    }),
  );
  ctx.at(0.6, () => ctx.moveCam(stage.camB, "B", { x: 0, y: 30, s: 0.68 }, 1.8));
  ctx.at(3.2, () => ctx.moveCursor(ctx.toScreen("B", TAB_FOR_YOU_CENTER), 0.8));
}

function playLibraryScene(ctx: SceneContext, fromSeam: boolean): void {
  const { stage, projSlots } = ctx;
  if (!fromSeam) {
    ctx.resetB("library");
    ctx.showLayer("B");
    ctx.setCam(stage.camB, "B", { x: 0, y: 30, s: 0.68 });
    ctx.setCursor(ctx.toScreen("B", { x: TAB_FOR_YOU_CENTER.x, y: 40 }));
  } else {
    ctx.tap();
    ctx.press(stage.tabForYou);
    ctx.setHomeTab(true);
    stage.syncCards.forEach((el) => ctx.anim(el, [{ opacity: 1 }, { opacity: 0 }], 0.2, EASE.in));
    CARD_MEDIA.library.forEach((item, k) => {
      const el = stage.projCards[k] ?? null;
      placeSlot(el, k);
      projSlots[k] = k;
      ctx.at(0.05 + k * 0.06, () => {
        fillHomeCard(el, item);
        const p = slotXY(k);
        ctx.anim(
          el,
          [
            { transform: `translate(${p.x}px,${p.y + 14}px)`, opacity: 0 },
            { transform: `translate(${p.x}px,${p.y}px)`, opacity: 1 },
          ],
          0.5,
          EASE.back,
        );
      });
    });
  }
  ctx.at(0.35, () => ctx.moveCam(stage.camB, "B", pickCam(), 2.2));
  ctx.at(0.6, () => ctx.moveCursor({ x: 300, y: 250 }, 0.9, EASE.out));
  ctx.at(1.9, () => {
    const h = hoverSpot();
    const c = pickCam();
    ctx.moveCursor({ x: (h.cx - c.x) * c.s, y: (h.cy - c.y) * c.s }, 0.8, EASE.out);
  });
  ctx.at(2.6, () => {
    const h = hoverSpot();
    if (stage.addBtn) {
      stage.addBtn.style.left = `${h.x}px`;
      stage.addBtn.style.top = `${h.y}px`;
    }
    ctx.anim(
      stage.addBtn,
      [
        { opacity: 0, transform: "translateY(4px)" },
        { opacity: 1, transform: "translateY(0)" },
      ],
      0.3,
      EASE.out,
    );
  });
}

function playRemixScene(ctx: SceneContext, fromSeam: boolean): void {
  const { stage } = ctx;
  ctx.resetR();
  if (!fromSeam) {
    ctx.resetB("library");
    ctx.showLayer("B");
    const c = pickCam();
    ctx.setCam(stage.camB, "B", c);
    const h = hoverSpot();
    if (stage.addBtn) {
      stage.addBtn.style.left = `${h.x}px`;
      stage.addBtn.style.top = `${h.y}px`;
      stage.addBtn.style.opacity = "1";
    }
    ctx.setCursor({ x: (h.cx - c.x) * c.s, y: (h.cy - c.y) * c.s });
  }
  ctx.tap();
  ctx.press(stage.addBtn);
  const ir = picRectOfPick();
  if (stage.wipe) {
    Object.assign(stage.wipe.style, {
      left: `${ir.x}px`,
      top: `${ir.y}px`,
      width: `${ir.w}px`,
      height: `${ir.h}px`,
      borderRadius: ir.radius,
      clipPath: "circle(0px at 20% 85%)",
    });
  }
  ctx.at(0.2, () => ctx.moveCursor({ x: ctx.getCurPos().x + 30, y: 300 }, 0.5, EASE.in));
  ctx.at(0.45, () => {
    const s = Math.max(VIS_W / ir.w, VIS_H / ir.h);
    ctx.moveCam(
      stage.camB,
      "B",
      { x: ir.x + ir.w / 2 - VIS_W / s / 2, y: ir.y + ir.h / 2 - VIS_H / s / 2, s },
      0.9,
    );
    if (stage.wipeVideo) {
      stage.wipeVideo.currentTime = 0;
      safePlay(stage.wipeVideo);
    }
    ctx.anim(
      stage.wipe,
      [
        { clipPath: "circle(0px at 20% 85%)" },
        { clipPath: `circle(${Math.hypot(ir.w, ir.h) * 1.1}px at 20% 85%)` },
      ],
      0.9,
      EASE.inOut2,
    );
    ctx.anim(stage.addBtn, [{ opacity: 1 }, { opacity: 0 }], 0.2, EASE.in);
  });
  ctx.at(2.9, () => {
    ctx.slide("R", "up");
    safePlay(stage.phRefBox?.querySelector("video") ?? null);
  });
  ctx.at(3.75, () => {
    const refV = stage.phRefBox?.querySelector("video") ?? null;
    const resV = stage.phResBox?.querySelector("video") ?? null;
    ctx.pauseVideos([refV, resV].filter((v): v is HTMLVideoElement => v !== null));
  });
  ctx.at(4.0, () => {
    if (stage.phResBox) stage.phResBox.style.opacity = "1";
    const resV = stage.phResBox?.querySelector("video") ?? null;
    if (resV) {
      resV.currentTime = 0;
      safePlay(resV);
    }
    ctx.anim(
      stage.phResBox,
      [
        { transform: `translate(${REF_X}px,${PH.top}px)` },
        { transform: `translate(${RES_X}px,${PH.top}px)` },
      ],
      0.75,
      EASE.back,
    );
    ctx.anim(
      stage.arrow,
      [{ transform: "scale(0)" }, { transform: "scale(1)" }],
      0.35,
      EASE.back,
      0.45,
    );
  });
}

export const SCENE_PLAYERS: readonly ((ctx: SceneContext, fromSeam: boolean) => void)[] = [
  playAgentScene,
  playCommentScene,
  playSyncScene,
  playLibraryScene,
  playRemixScene,
];
