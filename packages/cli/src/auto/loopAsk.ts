import type { Placed } from "./plan.js";

export const MOST_ROUNDS = 4;

export const seconds = (value: number) => String(Math.round(value * 100) / 100);

export const CAPTIONS_SAID = `The video has its own captions. Over this effect's seconds they are yours to set, in any answer, as "captions": "stay" (where they run now), "low" (at the bottom of the frame) or "off" (none while it plays); code does as you say and moves them no more. Captions never cover the effect's words and are never moved onto the effect: where they would be, set them low, or off when low is on it too. An effect that shows in large type the words being said (a quote, a sentence typed out) has them off; a label of a word or two leaves them on. Set nothing and they stay, unless code finds them over the effect's words.`;

/** The ask of one round: the goal, the facts (the effect's book: handbook, timed words, stills, head, light, its own
 * texts and where they sit in params, style), what has happened so far, and the page as it is now. */
export function loopAsk(
  p: Placed,
  facts: string,
  page: string,
  history: string[] = [],
  left = MOST_ROUNDS,
): string {
  return [
    `This effect ("${p.effect.name}") plays from ${seconds(p.start)} to ${seconds(p.end)} s of the clip, ${seconds(p.end - p.start)} s long; the file's timeline starts at 0 with it.`,
    `Goal: fill this effect so it shows what the speaker says in these seconds, fitted to the person on screen.`,
    facts,
    CAPTIONS_SAID,
    `You work in rounds, one action a round; ${left === 1 ? "this is your last round" : `${left} rounds are left, this one included`}. Answer only one JSON object:
{"params": {...}, "edits": [{"old": "...", "new": "..."}, ...]} : values for the effect's params as its handbook names them (values that follow the face or a hand are set by code from tracking), and/or edits to the file, applied in order, each "old" copied exactly from the file and found there once. Either may be left out. After your first answer you are shown how it plays.
{"look": []} : the film again as it plays now, a frame every half second across the effect with its captions, the person and the effects beside it, and what code measures in each: where each line is and how readable, words on the captions, over the head or past the frame, black frames, how long each line stays against how long it takes to read, the template's own words and pictures still shown.
{"done": true} : it is right as it is now.
{"skip": "why"} : these words cannot carry this effect; it is taken off and its seconds are filled.
Any of these may also carry "captions", as above.`,
    history.length ? `So far:\n${history.join("\n")}` : null,
    `The file${history.length ? ", as it is now (params are applied when it is composed)" : ""}:\n${page}`,
  ]
    .filter(Boolean)
    .join("\n\n");
}
