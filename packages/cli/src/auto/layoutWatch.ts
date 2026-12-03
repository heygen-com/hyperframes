// The layout of each effect checked as soon as it is in, while the others are still being made: what is out of the
// frame is asked of the fit again at once, and only the effects that changed are looked at again.
import { rmSync } from "node:fs";
import { AskError } from "./ask.js";
import type { PrelaunchedBrowser } from "../capture/captureCompositionFrame.js";
import type { Finding } from "./layoutCheck.js";
import {
  type Again,
  againAsk,
  byEffect,
  checkedNow,
  type Kept,
  type LayoutDone,
  misplaced,
  placedNow,
  restyled,
  said,
  saved,
  SHOTS,
  SMALLER,
} from "./layoutFix.js";
import { keptLayout } from "./layoutKept.js";
import { dropFromHere } from "./look.js";
import { folderIn } from "./output.js";
import type { Placed } from "./plan.js";
import { layHere } from "./steps.js";
import type { Work } from "./work.js";

type Why = "fixed" | "shrunk";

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
    private readonly fitAgain: (again: Again) => Promise<boolean>,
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
    const quiet = [...byEffect(found, "over_captions").keys()];
    this.kept.quiet = [...new Set([...this.kept.quiet, ...quiet])];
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
    for (const [id, out] of misplaced(found)) {
      this.kept.pending[id] = out;
      const p = placed.find((one) => one.id === id);
      if (p) await this.ask(p, out);
    }
  }

  private async ask(p: Placed, found: Finding[]): Promise<void> {
    const again = await againAsk(this.work, p, found);
    if (!again) return this.shrinkOrDrop(p.id, found);
    this.kept.asks.push(again);
    const asked: Promise<void> = this.fitAgain(again)
      .catch((err: unknown) => {
        if (err instanceof AskError) this.fatal ??= err;
        return false;
      })
      .then(async (fixed) => {
        if (!fixed) return this.shrinkOrDrop(p.id, found);
        this.again.set(p.id, "fixed");
        this.kick();
      })
      .finally(() => this.asking.delete(asked));
    this.asking.add(asked);
  }

  private async shrinkOrDrop(id: string, found: Finding[]): Promise<void> {
    const rules = found
      .filter((one) => one.code === "out_of_place" && one.selector)
      .map((one) => `${one.selector} { zoom: ${SMALLER}; }`);
    if (!rules.length || found.some((one) => one.code === "face")) return this.drop(id, found);
    this.kept.styled[id] = [...new Set([...(this.kept.styled[id] ?? []), ...rules])];
    this.kept.shrunk = [...(this.kept.shrunk ?? []), id];
    await saved(this.work, this.kept);
    await restyled(this.work, await placedNow(this.work), [id]);
    this.again.set(id, "shrunk");
    this.kick();
  }

  private async lookedAgain(again: Map<string, Why>, found: Finding[]): Promise<void> {
    const still = misplaced(found.filter((one) => again.has(one.id)));
    for (const [id, why] of again) {
      const out = still.get(id);
      if (!out) delete this.kept.pending[id];
      else if (why === "fixed") await this.shrinkOrDrop(id, out);
      else this.drop(id, out);
    }
  }

  private drop(id: string, found: Finding[]): void {
    this.dropped.push({ id, reason: `it does not fit the frame: ${said(found)}` });
    this.kept.quiet = this.kept.quiet.filter((one) => one !== id);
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
    this.kept.pending = {};
    await saved(this.work, this.kept);
    if (this.dropped.length) await dropFromHere(this.work, this.dropped);
    else if (this.laidAgain || this.kept.asks.length) await layHere(this.work);
    return { dropped: this.dropped };
  }
}
