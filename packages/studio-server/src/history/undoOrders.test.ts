import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import { START } from "./historyLog.js";
import { openProjectHistory } from "./projectHistory.js";

const PERSON = { kind: "person", name: "You" } as const;
const AGENT = { kind: "agent", name: "claude" } as const;
const STEPS = 24;
const OPS = [
  ...["putIn", "putIn", "import", "import", "agent", "edit", "edit", "edit", "remove", "reopen"],
  ...["undo", "undo", "undo", "redo", "redo", "goBack", "goBack", "byEntry", "byEntry", "byEntry"],
] as const;
/** An undo, redo or going back may say no; anything else it throws is a fault. */
const REFUSED = ["not_kept", "in_the_way", "removes_every_file", "changed_meanwhile"];

/** The same numbers for the same seed (mulberry32). */
function numbers(seed: number) {
  let at = seed;
  return () => {
    at = (at + 0x6d2b79f5) | 0;
    let mixed = Math.imul(at ^ (at >>> 15), 1 | at);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
}

const hashOf = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const filesIn = (dir: string) =>
  readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((file) => file.isFile())
    .map((file) => join(file.parentPath, file.name));

/** One random order over a history that may keep a single byte. After every step: a file put in by hand that nobody
 * deleted is in the folder, and any other file nobody deleted is in the folder or in the history's store. */
async function walkOrder(seed: number) {
  const random = numbers(seed);
  const pick = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)]!;
  const dir = mkdtempSync(join(tmpdir(), "hf-orders-project-"));
  const root = mkdtempSync(join(tmpdir(), "hf-orders-history-"));
  const page = join(dir, "index.html");
  writeFileSync(page, "0");
  const open = () =>
    openProjectHistory({
      projectDir: dir,
      historyRoot: root,
      undoScope: "everyone",
      budgetBytes: 1,
    });
  let history = await open();
  /** Every file nobody deleted, by its content. */
  const owed = new Map<string, { name: string; byHand: boolean }>();
  const media = () => readdirSync(dir).filter((name) => name.endsWith(".mp4"));
  const add = (step: number, byHand: boolean) => {
    const name = `${step}.mp4`;
    const bytes = Buffer.from(`${seed} ${step} `.repeat(50));
    writeFileSync(join(dir, name), bytes);
    owed.set(hashOf(bytes), { name, byHand });
    return name;
  };
  const ops: Record<(typeof OPS)[number], (step: number) => Promise<unknown>> = {
    async putIn(step) {
      add(step, true);
      await history.checkpoint();
    },
    async import(step) {
      const name = add(step, false);
      await history.claim(PERSON, `Added ${name}`, [name]);
      await history.flush();
    },
    async agent(step) {
      const turn = await history.beginWindow(AGENT, "Turn");
      add(step, false);
      await turn.close();
    },
    async edit(step) {
      writeFileSync(page, String(step));
      await history.claim(PERSON, "Edited", ["index.html"]);
      await history.flush();
    },
    async remove() {
      const name = pick(media());
      if (!name) return;
      owed.delete(hashOf(readFileSync(join(dir, name))));
      unlinkSync(join(dir, name));
      await history.claim(PERSON, `Removed ${name}`, [name]);
      await history.flush();
    },
    async reopen() {
      await history.close();
      history = await open();
    },
    undo: () => history.step("back", PERSON),
    redo: () => history.step("forward", PERSON),
    goBack: () => history.restore(pick([START, ...history.list().map(({ id }) => id)]), PERSON),
    async byEntry() {
      const entry = pick(history.list());
      const mode = pick([undefined, "just-this", "back-to-before", "keep-later-edits"] as const);
      if (entry) await history.undo(entry.id, { who: PERSON, ...(mode && { mode }) });
    },
  };
  const said: string[] = [];
  for (let step = 1; step <= STEPS; step += 1) {
    const op = pick(OPS);
    said.push(op);
    await ops[op](step).catch((error: { reason?: string }) => {
      if (!REFUSED.includes(error.reason ?? "")) throw error;
    });
    const folder = new Set(media().map((name) => hashOf(readFileSync(join(dir, name)))));
    const gone = [...owed].filter(([hash]) => !folder.has(hash));
    const stored = new Set(
      gone.length ? filesIn(root).map((file) => hashOf(readFileSync(file))) : [],
    );
    for (const [hash, { name, byHand }] of gone)
      expect(
        !byHand && stored.has(hash),
        `seed ${seed}: ${name} is lost after ${said.join(" ")}`,
      ).toBe(true);
  }
  await history.close();
  for (const made of [dir, root]) rmSync(made, { recursive: true, force: true });
}

// 47 and 187 lose a copy if the clean-up tells a redo from an undo. More: HF_UNDO_ORDER_SEEDS=1,2,3.
const SEEDS = (process.env.HF_UNDO_ORDER_SEEDS ?? "1,2,47,144,187,212").split(",").map(Number);
for (const seed of SEEDS)
  test(`no order of undo, redo and going back loses the last copy of a file (seed ${seed})`, () =>
    walkOrder(seed));
