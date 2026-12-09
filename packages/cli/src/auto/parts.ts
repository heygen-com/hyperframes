import { isObject, type JsonObject, listOf } from "./json.js";
import type { Placed } from "./plan.js";
import { placements } from "./placements.js";
import { Refused } from "./refused.js";
import type { Work } from "./work.js";

const ROW_ID = /^p\d+$/;

export interface PartRow extends JsonObject {
  id: string;
  effect: string;
  start: number;
  end: number;
  said: string;
}

export async function partsOfWork(work: Work): Promise<PartRow[][]> {
  return listOf(await work.json("parts.json")).map((rows) =>
    listOf(rows)
      .filter(isObject)
      .map((r) => ({
        ...r,
        id: rowId(r.id),
        effect: String(r.effect),
        start: Number(r.start),
        end: Number(r.end),
        said: String(r.said ?? ""),
      })),
  );
}

function rowId(given: unknown): string {
  const id = String(given);
  if (!ROW_ID.test(id))
    throw new Refused(`parts.json names a part ${JSON.stringify(id)} that Auto did not write.`);
  return id;
}

/** The planned placements, as checked when the plan was taken. */
export async function planned(work: Work): Promise<Placed[]> {
  return work.checked("auto-plan.json", async (given) => (await placements(given, work)).made);
}

export async function roomOf(
  work: Work,
  row: { id: string; start: number; end: number },
): Promise<number> {
  const later = (await partsOfWork(work))
    .flat()
    .filter((r) => r.id !== row.id && r.start >= row.end - 1e-3)
    .map((r) => r.start);
  const shot = (await work.shots()).find((t) => t > row.start + 0.1);
  return Math.min(...later, shot ?? Infinity, (await work.clip()).seconds);
}

/** The last effect of the plan, which carries the logo when the brand has one. */
export async function closingOf(work: Work): Promise<string | null> {
  if (!work.brand?.logo) return null;
  const all = await planned(work);
  return (
    all.reduce<Placed | null>((last, p) => (!last || p.start > last.start ? p : last), null)?.id ??
    null
  );
}
