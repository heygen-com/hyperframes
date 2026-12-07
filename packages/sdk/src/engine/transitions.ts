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

/** The look each clip passes through at the seam: the outgoing clip tweens to it, the incoming one from it. */
const PRESETS: Record<TransitionPreset, Record<string, number | string>> = {
  "fade-through": { opacity: 0 },
  "flash-through-white": { filter: "brightness(4)" },
  "transitions-blur": { filter: "blur(16px)" },
  "cinematic-zoom": { scale: 1.25 },
};

/** A filter that changes nothing, set where a filter preset's half begins on a clip with no filter of its own: GSAP
 * reads no filter as zero, so the half would otherwise pass through black. */
const NEUTRAL_FILTER = `__raw:(_, el) => { const own = gsap.getProperty(el, "filter"); return typeof own === "string" && own !== "" && own !== "none" ? own : "brightness(1)"; }`;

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
  // `to` and `from` start and end on the clip's own look, so the clip keeps it away from the seam; the incoming `from`
  // waits for its half, so it reads a look earlier tweens set.
  const id = `__raw:${JSON.stringify(label)}`;
  const neutral = "filter" in PRESETS[preset];
  const steps = (targetSelector: string, method: "to" | "from", position: number) => [
    ...(neutral
      ? [
          {
            targetSelector,
            method: "set" as const,
            position,
            properties: { filter: NEUTRAL_FILTER },
            extras: { id },
          },
        ]
      : []),
    {
      targetSelector,
      method,
      position,
      duration: half,
      properties: PRESETS[preset],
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
