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

/** The look each clip passes through at the seam (the outgoing clip tweens to it, the incoming one from it), and the
 * value of its property that changes nothing. */
const PRESETS: Record<
  TransitionPreset,
  { property: string; look: number | string; identity: number | string }
> = {
  "fade-through": { property: "opacity", look: 0, identity: 1 },
  "flash-through-white": { property: "filter", look: "brightness(4)", identity: "brightness(1)" },
  "transitions-blur": { property: "filter", look: "blur(16px)", identity: "blur(0px)" },
  "cinematic-zoom": { property: "scale", look: 1.25, identity: 1 },
};

/** A clip's resting value: its own, when GSAP reads one of the property's kind, else the identity. GSAP reads a clip
 * with no filter as the number 0, which a tween would pass through as black. */
function restingValue({ property, identity }: (typeof PRESETS)[TransitionPreset]): string {
  const [p, i] = [JSON.stringify(property), JSON.stringify(identity)];
  return `__raw:(_, el) => { const own = gsap.getProperty(el, ${p}); return typeof own === typeof ${i} && own !== "" && own !== "none" ? own : ${i}; }`;
}

export const TRANSITION_PRESETS = Object.keys(PRESETS) as TransitionPreset[];

const SEAM_TOLERANCE_S = 1 / 60;

interface Seam {
  at: number;
  length: number;
}

function transitionLabel(from: string, to: string, preset: TransitionPreset): string {
  return `${TRANSITION_LABEL_PREFIX}${from}:${to}:${preset}`;
}

/** Desktop's picker length: a third of the shorter clip, 0.3 s to 1 s, never over half of it, to 0.01 s. */
function transitionLength(shorter: number): number {
  return Math.round(Math.min(shorter / 2, Math.max(0.3, Math.min(1, shorter / 3))) * 100) / 100;
}

/** Where two clips on one track meet, and the transition's length there. */
export function seamBetween(outgoing: Element, incoming: Element): Seam | string {
  const a = readClipTiming(outgoing);
  const b = readClipTiming(incoming);
  if (a.start === null || !a.duration || b.start === null || !b.duration)
    return "Both clips need a start and a duration.";
  if (a.trackIndex !== b.trackIndex) return "Both clips must be on the same track.";
  if (Math.abs(a.start + a.duration - b.start) > SEAM_TOLERANCE_S)
    return "The second clip must start where the first one ends.";
  return { at: b.start, length: transitionLength(Math.min(a.duration, b.duration)) };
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
  // Each clip rests on its resting value from time 0, never rewound past; a look set later still wins. Its half tweens
  // between that and the preset's look; the incoming `from` waits for its half, to read a look set earlier.
  const id = `__raw:${JSON.stringify(label)}`;
  const { property, look } = PRESETS[preset];
  const steps = (targetSelector: string, method: "to" | "from", position: number) => [
    {
      targetSelector,
      method: "set" as const,
      position: 0,
      properties: { [property]: restingValue(PRESETS[preset]) },
      extras: { id },
    },
    {
      targetSelector,
      method,
      position,
      duration: half,
      properties: { [property]: look },
      extras: { id, ...(method === "from" && { immediateRender: "__raw:false" }) },
    },
  ];
  let next = scriptWithoutTransition(script, ends.from, ends.to);
  next = addLabelToScript(next, label, seam.at);
  for (const step of [
    ...steps(ends.fromSelector, "to", seam.at - half),
    ...steps(ends.toSelector, "from", seam.at),
  ])
    next = addAnimationToScript(next, step).script;
  return next;
}
