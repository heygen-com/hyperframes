// The captions over one effect's seconds as its own loop chose them: they stay, go to the bottom of the frame, or are
// off. Code only carries the choice out, and moves them no more over that effect.
import { readFileSync } from "node:fs";
import { isObject, type Json, type JsonObject, listOf, objectOf } from "./json.js";
import { type Captions, CAPTIONS, LAYOUT_FILE } from "./layoutKept.js";
import type { Work } from "./work.js";

/** The choice in an answer, {"captions": "stay" | "low" | "off", ...}, or null when it makes none. */
export const captionsIn = (given: Json): Captions | null => {
  if (!isObject(given) || typeof given.captions !== "string") return null;
  const said = given.captions.trim().toLowerCase();
  return CAPTIONS.find((one) => one === said) ?? null;
};

// Every effect's loop runs at once: one choice is written at a time, so none is lost.
let writing: Promise<unknown> = Promise.resolve();

/** The choice kept in the layout; true when it changed what the captions do. */
export function captionsChosen(work: Work, id: string, choice: Captions): Promise<boolean> {
  const next = writing.then(async () => {
    const kept = work.has(LAYOUT_FILE)
      ? objectOf(JSON.parse(readFileSync(work.file(LAYOUT_FILE), "utf8")))
      : {};
    const chosen = objectOf(kept.chosen);
    if (chosen[id] === choice) return false;
    const moved: JsonObject = { ...objectOf(kept.moved) };
    delete moved[id];
    if (choice === "low") moved[id] = "low";
    const quiet = listOf(kept.quiet)
      .map(String)
      .filter((one) => one !== id);
    if (choice === "off") quiet.push(id);
    await work.write(
      LAYOUT_FILE,
      JSON.stringify({ ...kept, chosen: { ...chosen, [id]: choice }, moved, quiet }),
    );
    return true;
  });
  writing = next.catch(() => undefined);
  return next;
}
