export const SECTIONS = ["agent", "comment", "sync", "library", "remix"] as const;
export const DUR = [3.0, 5.8, 4.1, 3.4, 7.6] as const;

export const EASE = {
  out: "cubic-bezier(.215,.61,.355,1)",
  inOut: "cubic-bezier(.645,.045,.355,1)",
  inOut2: "cubic-bezier(.455,.03,.515,.955)",
  in: "cubic-bezier(.55,.055,.675,.19)",
  back: "cubic-bezier(.34,1.45,.64,1)",
  sine: "cubic-bezier(.37,0,.63,1)",
} as const;

export const CARD_W = 404;
export const VIS_W = 376;
export const VIS_H = 235;
export const CW = 260;
export const CH = 189;
const GAP = 16;
const GX = 24;
const GY = 78;
export const PICK_SLOT = 4;
export const HOVER_S = 0.8;
export const PIN_POS = { x: 300, y: 256 };
export const BUB_POS = { x: 108, y: 276 };
export const TAB_FOR_YOU_CENTER = { x: 24 + 130.7 + 115.4 / 2, y: 18 + 22 };
export const PH = { w: 115, h: 205, gap: 34, top: 15 };
export const REF_X = (VIS_W - PH.w * 2 - PH.gap) / 2;
export const RES_X = REF_X + PH.w + PH.gap;

export const slotXY = (i: number) => ({
  x: GX + (i % 3) * (CW + GAP),
  y: GY + Math.floor(i / 3) * (CH + GAP),
});

export interface CardStageElements {
  layerP: HTMLDivElement | null;
  layerA: HTMLDivElement | null;
  layerB: HTMLDivElement | null;
  layerR: HTMLDivElement | null;
  cursor: SVGSVGElement | null;
  camA: HTMLDivElement | null;
  drawBtn: HTMLButtonElement | null;
  commentBtn: HTMLButtonElement | null;
  stroke: SVGPathElement | null;
  pin: HTMLDivElement | null;
  bubble: HTMLDivElement | null;
  bubbleText: HTMLElement | null;
  bubbleSend: HTMLSpanElement | null;
  camB: HTMLDivElement | null;
  tabProjects: HTMLButtonElement | null;
  tabForYou: HTMLButtonElement | null;
  projCards: (HTMLDivElement | null)[];
  syncCards: (HTMLDivElement | null)[];
  addBtn: HTMLDivElement | null;
  wipe: HTMLDivElement | null;
  wipeVideo: HTMLVideoElement | null;
  phRefBox: HTMLDivElement | null;
  phResBox: HTMLDivElement | null;
  arrow: HTMLSpanElement | null;
}

export function createEmptyStageElements(): CardStageElements {
  return {
    layerP: null,
    layerA: null,
    layerB: null,
    layerR: null,
    cursor: null,
    camA: null,
    drawBtn: null,
    commentBtn: null,
    stroke: null,
    pin: null,
    bubble: null,
    bubbleText: null,
    bubbleSend: null,
    camB: null,
    tabProjects: null,
    tabForYou: null,
    projCards: [],
    syncCards: [],
    addBtn: null,
    wipe: null,
    wipeVideo: null,
    phRefBox: null,
    phResBox: null,
    arrow: null,
  };
}
