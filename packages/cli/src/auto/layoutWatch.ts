// The layout of each effect checked as soon as it is in, while the others are still being made: what is out of the
// frame or drawn over its own words is put right in code first (moved, then made smaller twice), the fit is asked again
// only for what code could not put right and is not words over words (with the look round on, all of that is left to
// it), and only the effects that changed are looked at again.
import { rmSync } from "node:fs";
import { AskError } from "./ask.js";
import { OffOrigin } from "./sameOrigin.js";
import type { PrelaunchedBrowser } from "../capture/captureCompositionFrame.js";
import type { Finding } from "./layoutCheck.js";
import {
  type Again,
  againAsk,
  byEffect,
  captionsAway,
  checkedNow,
  type Kept,
  type LayoutDone,
  misplaced,
  placedNow,
  restyled,
  saved,
  SHOTS,
} from "./layoutFix.js";
import {
  coded,
  FONT_ROUND,
  onlyOverlaps,
  said,
  stillOut,
  swappedFonts,
  takenOff,
} from "./layoutCode.js";
import { defaultsOf } from "./defaults.js";
import { keptLayout } from "./layoutKept.js";
import { filledGaps } from "./gapFill.js";
import { dropFromHere } from "./look.js";
import { folderIn } from "./output.js";
import type { Placed } from "./plan.js";
import { layHere } from "./steps.js";
import type { Work } from "./work.js";

/** What was last done to an effect still to be looked at: a round of code, or the fit asked again. */
type Why = 1 | 2 | 3 | "asked";

const reasonOf = (err: unknown) => (err instanceof Error ? err.message : String(err)).slice(0, 400);

export class LayoutWatch {
  private readonly kept: Kept;
  private readonly waiting = new Set<string>();
  private readonly again = new Map<string, Why>();
  private readonly asking = new Set<Promise<void>>();
  private readonly dropped: { id: string; reason: string }[] = [];
  private running: Promise<void> | null = null;
  private fatal: unknown = null;
  private laidAgain = false;

  constructor(
    private readonly work: Work,
    /** The fit asked again for what code could not put right; null leaves that in `pending` for the look round. */
    private readonly fitAgain: ((again: Again) => Promise<boolean>) | null,
    private browser?: PrelaunchedBrowser,
  ) {
    this.kept = { checks: [], ...keptLayout(work), face_not_checked: [], pending: {}, asks: [] };
    rmSync(work.file(SHOTS), { recursive: true, force: true });
    folderIn(work.dir, work.file(SHOTS));
  }

  /** The effects now in, to be checked with the next look. */
  look(ids: string[]): void {
    for (const id of ids) this.waiting.add(id);
    this.kick();
  }

  private kick(): void {
    if (this.running || (!this.waiting.size && !this.again.size)) return;
    this.running = this.drain().finally(() => {
      this.running = null;
      this.kick();
    });
  }

  private async drain(): Promise<void> {
    while (this.waiting.size || this.again.size) {
      const first = [...this.waiting];
      const again = new Map(this.again);
      this.waiting.clear();
      this.again.clear();
      const ids = [...first, ...again.keys()];
      const placed = await placedNow(this.work);
      const ps = placed.filter((p) => ids.includes(p.id));
      if (!ps.length) continue;
      const browser = this.browser;
      this.browser = undefined;
      try {
        const { found } = await this.work.timed(`layout ${ps.map((p) => p.id).join(" ")}`, () =>
          checkedNow(this.work, this.kept, ps, browser),
        );
        await this.firstLook(first, found, placed);
        await this.lookedAgain(again, found);
      } catch (err) {
        if (err instanceof OffOrigin) {
          this.fatal ??= err;
          return;
        }
        this.kept.not_checked = [
          ...(this.kept.not_checked ?? []),
          ...ps.map((p) => ({ id: p.id, why: reasonOf(err) })),
        ];
      }
      await saved(this.work, this.kept);
    }
  }

  private async firstLook(ids: string[], all: Finding[], placed: Placed[]): Promise<void> {
    const found = all.filter((one) => ids.includes(one.id));
    const quiet = await captionsAway(this.work, this.kept, placed, [
      ...byEffect(found, "over_captions").keys(),
    ]);
    const hidden: string[] = [];
    for (const [id, covered] of byEffect(found, "occluded")) {
      const rules = covered
        .filter((one) => one.selector)
        .map((one) => `${one.selector} { visibility: hidden !important; }`);
      if (!rules.length) continue;
      this.kept.styled[id] = [...new Set([...(this.kept.styled[id] ?? []), ...rules])];
      hidden.push(id);
    }
    if (quiet.length || hidden.length) {
      this.laidAgain = true;
      await saved(this.work, this.kept);
      await restyled(this.work, placed, hidden);
    }
    for (const [id, all] of misplaced(found)) {
      const p = placed.find((one) => one.id === id);
      if (p) await this.next(p, all, 0);
    }
  }

  /** The next thing to try for an effect `done` steps in that still has `all` wrong. */
  private async next(p: Placed, all: Finding[], done: 0 | Why): Promise<void> {
    const out = stillOut(this.kept, p.id, all);
    if (!out.length) {
      delete this.kept.pending[p.id];
      return;
    }
    this.kept.pending[p.id] = out;
    const round = done === "asked" ? FONT_ROUND + 1 : done + 1;
    const swapped = swappedFonts(p.params, defaultsOf(p.effect.template)).length > 0;
    if (coded(this.kept, p.id, out, round, swapped)) return this.restyle(p.id, round as Why);
    if (!this.fitAgain) return;
    if (done !== "asked" && !onlyOverlaps(out)) return this.ask(p, out);
    this.drop(p.id, out);
  }

  private async restyle(id: string, round: Why): Promise<void> {
    await saved(this.work, this.kept);
    await restyled(this.work, await placedNow(this.work), [id]);
    this.again.set(id, round);
    this.kick();
  }

  private async ask(p: Placed, found: Finding[]): Promise<void> {
    const again = await againAsk(this.work, p, found);
    if (!again) return this.drop(p.id, found);
    this.kept.asks.push(again);
    this.kept.fixes?.[p.id]?.tried.push("asked the fit");
    const asked: Promise<void> = (this.fitAgain?.(again) ?? Promise.resolve(false))
      .catch((err: unknown) => {
        if (err instanceof AskError) this.fatal ??= err;
        return false;
      })
      .then(async (fixed) => {
        if (!fixed) return this.drop(p.id, found);
        this.again.set(p.id, "asked");
        this.kick();
      })
      .finally(() => this.asking.delete(asked));
    this.asking.add(asked);
  }

  private async lookedAgain(again: Map<string, Why>, found: Finding[]): Promise<void> {
    const still = misplaced(found.filter((one) => again.has(one.id)));
    const placed = await placedNow(this.work);
    for (const [id, why] of again) {
      const p = placed.find((one) => one.id === id);
      if (p) await this.next(p, still.get(id) ?? [], why);
    }
  }

  private drop(id: string, found: Finding[]): void {
    takenOff(this.kept, id);
    this.dropped.push({ id, reason: `it is still wrong on screen: ${said(found)}` });
    this.kept.quiet = this.kept.quiet.filter((one) => one !== id);
    if (this.kept.moved) delete this.kept.moved[id];
    delete this.kept.pending[id];
  }

  /** Waits for every look and every fit asked again, then takes off what still does not fit. */
  async done(): Promise<LayoutDone> {
    while (this.running || this.asking.size) {
      await this.running;
      await Promise.all([...this.asking]);
    }
    await this.browser?.discard();
    if (this.fatal) throw this.fatal;
    this.kept.dropped = this.dropped;
    // Without the fit asked again, what is still wrong waits for the look round.
    if (this.fitAgain) this.kept.pending = {};
    await saved(this.work, this.kept);
    if (this.dropped.length) {
      await dropFromHere(this.work, this.dropped);
      await filledGaps(this.work).catch(() => []);
    } else if (this.laidAgain || this.kept.asks.length) await layHere(this.work);
    return { dropped: this.dropped };
  }
}
