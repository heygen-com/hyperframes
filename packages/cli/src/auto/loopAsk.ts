import type { Placed } from "./plan.js";

export const MOST_ROUNDS = 4;

export const seconds = (value: number) => String(Math.round(value * 100) / 100);

const CAPTIONS_SAID = `The video has its own captions. Over this effect's seconds they are yours to set, in any answer, as "captions": "stay" (where they run now), "low" (at the bottom of the frame) or "off" (none while it plays); code does as you say and moves them no more. Captions never cover the effect's words and are never moved onto the effect: where they would be, set them low, or off when low is on it too. An effect that shows in large type the words being said (a quote, a sentence typed out) has them off; a label of a word or two leaves them on. Set nothing and they stay, unless code finds them over the effect's words.`;

const GOAL = `Goal: this effect on this clip as good as in its own reference picture: it shows what the speaker says in these seconds, big, bold and clear enough to read at a glance on a phone, and as striking as the effect is made to be. Its handbook was written for its reference film, and this frame can differ (landscape, a head high in the frame, little wall above it): set sizes, places and line breaks for this frame as a designer would, using the free room around the person. Move or size the effect as a whole, with one transform on its outermost element: its parts are drawn to meet each other (what falls lands in its field, a line joins its cards), and moving some of them apart breaks it; words the person is cut out in front of may be large and pass behind the head, as the effect is made to. Never shrink the words or squeeze the effect into a gap to make it fit: lay it out again, or skip it when no layout of it can look right here.`;

const LENT = `This effect was made for a line of another creator's video, and its file still holds that line's words, figures and labels: rewrite them so they say this line (a list takes this line's items, a card this line's key words and its number, a comparison this line's two sides), with none of the sample left. That its sample words are about something else is no reason to skip it. Each new text is about as long as the sample it replaces (as many words and lines): a line that cannot be said that short is cut to its key words. Keep the effect's look exactly as it is (its font, type size, boxes, motion, blur and glow): only words, numbers, colours and where it sits change. Colours are the film's one set (the brand kit's, else the main channel's), and a recolour keeps the effect's own way of using colour: a gradient stays a gradient of two of those colours, a glow stays a glow.`;

/** The ask of one round: the goal, the facts (the effect's book: handbook, timed words, stills, head, light, its own
 * texts and where they sit in params, style), what has happened so far, and the page as it is now. */
const STYLED = `This is one piece of a style: the plan put it on these seconds because the style's recipe calls for it here, so it is not skipped for being unlike a title. A piece that shows no words of its own (a camera move, a light, a transition) is judged by what its handbook says it does on this footage, not by words; give it the moves its handbook lists for a moment like this. A piece with words takes them from what is said in its seconds, as said. Its words must read on this footage: put a light line where the picture is dark enough for it (over the clothes at the chest when the wall is pale) and a line behind the head only where enough of it stays clear of the head to be read.`;

export function loopAsk(
  p: Placed,
  facts: string,
  page: string,
  history: string[] = [],
  left = MOST_ROUNDS,
  lent = false,
  styled = false,
): string {
  return [
    `This effect ("${p.effect.name}") plays from ${seconds(p.start)} to ${seconds(p.end)} s of the clip, ${seconds(p.end - p.start)} s long; the file's timeline starts at 0 with it.`,
    GOAL,
    lent ? LENT : null,
    styled ? STYLED : null,
    facts,
    CAPTIONS_SAID,
    `You work in rounds, one action a round; ${left === 1 ? "this is your last round" : `${left} rounds are left, this one included`}. Answer only one JSON object:
{"params": {...}, "edits": [{"old": "...", "new": "..."}, ...]${lent ? ', "pictures": {...}' : ""}} : values for the effect's params as its handbook names them (values that follow the face or a hand are set by code from tracking), and/or edits to the file, applied in order, each "old" copied exactly from the file and found there once. Either may be left out. After your first answer you are shown how it plays.
{"look": []} : the film again as it plays now, a frame every half second across the effect with its captions, the person and the effects beside it, and what code measures in each: where each line is and how readable, words on the captions, over the head or past the frame, black frames, how long each line stays against how long it takes to read, the template's own words and pictures still shown.
{"done": true} : it looks right and striking as it is now: its words big and clear, nothing cramped or running into another, nothing crowded against the head or the frame's edge.
{"skip": "why"} : ${styled ? "the frame cannot take it at all (it needs a real screenshot, logo or app screen, or there is no room for it anywhere)" : lent ? "what it shows cannot be made from these words at all (it needs a real screenshot, screen recording or app screen, or nothing is said here)" : "these words cannot carry this effect"}; it is taken off and its seconds are filled.
Any of these may also carry "captions", as above.`,
    history.length ? `So far:\n${history.join("\n")}` : null,
    `The file${history.length ? ", as it is now (params are applied when it is composed)" : ""}:\n${page}`,
  ]
    .filter(Boolean)
    .join("\n\n");
}
