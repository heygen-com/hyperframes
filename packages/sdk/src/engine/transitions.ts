import { readClipTiming } from "@hyperframes/parsers/composition-contract";
import { parseGsapScriptAcornForWrite } from "@hyperframes/parsers/gsap-parser-acorn";
import {
  addAnimationToScript,
  addLabelToScript,
  removeAnimationFromScript,
  removeLabelFromScript,
} from "@hyperframes/parsers/gsap-writer-acorn";
import { TRANSITION_LABEL_PREFIX } from "@hyperframes/core/studio-preview-mark";

export type TransitionPreset =
  | "fade-through"
  | "flash-through-white"
  | "transitions-blur"
  | "cinematic-zoom";

type Look = Record<string, number | string>;
type Half = { from: Look; to: Look };

const PRESETS: Record<TransitionPreset, { out: Half; in: Half }> = {
  "fade-through": {
    out: { from: { opacity: 1 }, to: { opacity: 0 } },
    in: { from: { opacity: 0 }, to: { opacity: 1 } },
  },
  "flash-through-white": {
    out: { from: { filter: "brightness(1)" }, to: { filter: "brightness(4)" } },
    in: { from: { filter: "brightness(4)" }, to: { filter: "brightness(1)" } },
  },
  "transitions-blur": {
    out: { from: { filter: "blur(0px)" }, to: { filter: "blur(16px)" } },
    in: { from: { filter: "blur(16px)" }, to: { filter: "blur(0px)" } },
  },
  "cinematic-zoom": {
    out: { from: { scale: 1 }, to: { scale: 1.25 } },
    in: { from: { scale: 1.25 }, to: { scale: 1 } },
  },
};

export const TRANSITION_PRESETS = Object.keys(PRESETS) as TransitionPreset[];

const SEAM_TOLERANCE_S = 1 / 60;

interface Seam {
  at: number;
  length: number;
}

function transitionLabel(from: string, to: string, preset: TransitionPreset): string {
  return `${TRANSITION_LABEL_PREFIX}${from}:${to}:${preset}`;
}

/** Where two clips meet, and Desktop's length there: a third of the shorter clip, 0.3 s to 1 s. */
export function seamBetween(outgoing: Element, incoming: Element): Seam | string {
  const a = readClipTiming(outgoing);
  const b = readClipTiming(incoming);
  if (a.start === null || !a.duration || b.start === null || !b.duration)
    return "Both clips need a start and a duration.";
  if (Math.abs(a.start + a.duration - b.start) > SEAM_TOLERANCE_S)
    return "The second clip must start where the first one ends.";
  return { at: b.start, length: Math.min(1, Math.max(0.3, Math.min(a.duration, b.duration) / 3)) };
}

export function scriptWithoutTransition(script: string, from: string, to: string): string {
  let next = script;
  for (const preset of TRANSITION_PRESETS) {
    const label = transitionLabel(from, to, preset);
    const tag = `__raw:${JSON.stringify(label)}`;
    for (;;) {
      const tagged = parseGsapScriptAcornForWrite(next)?.located.find(
        (entry) => entry.animation.extras?.id === tag,
      );
      if (!tagged) break;
      next = removeAnimationFromScript(next, tagged.id);
    }
    next = removeLabelFromScript(next, label);
  }
  return next;
}

export function scriptWithTransition(
  script: string,
  ends: { from: string; to: string; fromSelector: string; toSelector: string },
  preset: TransitionPreset,
  seam: Seam,
): string {
  const label = transitionLabel(ends.from, ends.to, preset);
  const half = seam.length / 2;
  const tween = (targetSelector: string, look: Half, position: number) => ({
    targetSelector,
    method: "fromTo" as const,
    position,
    duration: half,
    fromProperties: look.from,
    properties: look.to,
    extras: { id: `__raw:${JSON.stringify(label)}` },
  });
  let next = scriptWithoutTransition(script, ends.from, ends.to);
  next = addLabelToScript(next, label, seam.at);
  next = addAnimationToScript(
    next,
    tween(ends.fromSelector, PRESETS[preset].out, seam.at - half),
  ).script;
  return addAnimationToScript(next, tween(ends.toSelector, PRESETS[preset].in, seam.at)).script;
}
