// @vitest-environment node
import { createHash } from "node:crypto";
import { dirname, join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
  createWriteToken,
  fileContentVersion,
  recordFileWriteReceipt,
} from "../helpers/fileVersion";
import { agent, createHistoryHarness, you } from "./__fixtures__/projectHistoryHarness";

const disk = vi.hoisted(() => ({ full: new Set<string>() }));
vi.mock("./historyLog", async (importOriginal) => {
  const real = await importOriginal<typeof import("./historyLog")>();
  return {
    ...real,
    saveRecord: ((...args) => {
      if (disk.full.has(dirname(dirname(args[0])))) throw new Error("The disk is full.");
      return real.saveRecord(...args);
    }) satisfies typeof real.saveRecord,
  };
});

const { project, reset } = createHistoryHarness();
afterEach(reset);

const START = { "a.html": "A", "b.html": "B" };
const PAGES = Object.keys(START);
const other = { kind: "agent" as const, name: "Other" };

function randomFrom(seed: number) {
  let state = Math.imul(seed, 2654435761) >>> 0;
  return (count: number) => {
    state = (Math.imul(state ^ (state >>> 15), 2246822519) + 0x9e3779b9) >>> 0;
    return (state >>> 8) % count;
  };
}

type Opened = Awaited<ReturnType<typeof project>>;
type Turn = Awaited<ReturnType<Opened["history"]["beginWindow"]>>;

/** What can happen in an order: Studio saves whose claims come late, drops, two agents, and writes nobody claims. */
function writers(
  { history, projectDir, read, write }: Opened,
  pick: (count: number) => number,
  filedToo: boolean,
) {
  const trace: string[] = [];
  const claims: (() => Promise<unknown>)[] = [];
  const turns: Turn[] = [];
  let [made, drop]: [number, string | null] = [0, null];
  const page = () => PAGES[pick(3) ? 0 : 1]!;
  const serve = (path: string, token?: string) => {
    const was = read(path);
    const text = `${token ?? "no token"} ${++made}`;
    write(path, text);
    const version = fileContentVersion(text);
    recordFileWriteReceipt(join(projectDir, path), {
      path,
      version,
      writeToken: createWriteToken(token),
      overwrote: was,
    });
    trace.push(`${path}: ${text}`);
    return { overwrote: { [path]: fileContentVersion(was) } };
  };
  const endDrop = async () => {
    const coalesceKey = drop!;
    drop = null;
    trace.push("drop ends");
    await history.claim(you, "Drop", [], { coalesceKey });
  };
  const beginDrop = async () => {
    drop = `${++made}.png`;
    trace.push(`drop ${drop}`);
    write(drop, `picture ${made}`);
    await history.claim(you, "Drop", [drop], {
      coalesceKey: drop,
      idleMs: Infinity,
      whole: true,
    });
  };
  const save = async () => {
    const path = page();
    const key = drop && pick(2) && { coalesceKey: drop };
    const options = { ...serve(path, "studio"), ...key, filedToo };
    claims.push(() => {
      trace.push(`claim ${path}`);
      return history.claim(you, "Save", [path], options);
    });
  };
  const claimAny = async () => claims.splice(pick(claims.length || 1), 1)[0]?.();
  const claimOldest = async () => claims.shift()?.();
  const turn = async () => {
    trace.push("turn begins or ends");
    if (turns.length === 2 || (turns.length && pick(2)))
      return turns.splice(pick(turns.length), 1)[0]!.close();
    return turns.push(await history.beginWindow(turns.length ? other : agent, "Turn"));
  };
  const anotherApp = async () => {
    const path = page();
    write(path, `another app ${++made}`);
    trace.push(`${path}: another app ${made}`);
    if (pick(2)) await history.checkpoint();
  };
  const dropBeginsOrEnds = () => (drop ? endDrop() : beginDrop());
  const settle = async () => {
    for (const claim of claims.splice(0)) await claim();
    if (drop) await endDrop();
    for (const open of turns) await open.close();
    await history.flush();
  };
  const unclaimed = async () => serve(page());
  const acts = [dropBeginsOrEnds, save, claimAny, claimOldest, turn, anotherApp, unclaimed];
  return { trace, settle, act: () => acts[pick(acts.length)]!() };
}

async function inOrder(seed: number, diskFills: boolean, filedToo: boolean) {
  const pick = randomFrom(seed);
  const opened = await project(START, { quietMs: 60_000, undoScope: "everyone" });
  const { trace, act, settle } = writers(opened, pick, filedToo);
  for (let i = 0; i < 14; i++) {
    const full = diskFills && pick(4) === 0;
    if (!full) await act();
    else {
      trace.push("the disk is full");
      disk.full.add(opened.historyRoot);
      await act().catch((error: Error) => expect(error.message).toBe("The disk is full."));
      disk.full.delete(opened.historyRoot);
      trace.push("the disk has room");
    }
  }
  await settle();
  return { ...opened, order: `seed ${seed}: ${trace.join(", ")}` };
}

/** Each step follows the last, the last is what is on disk, and every undo leads back to the start. */
async function holds(seed: number, diskFills: boolean, filedToo: boolean) {
  const { history, read, order } = await inOrder(seed, diskFills, filedToo);
  const last = new Map<string, string | null>();
  for (const { path, before, after } of history.list().flatMap(({ files }) => files)) {
    if (last.has(path)) expect(before, `${path}, ${order}`).toBe(last.get(path));
    last.set(path, after);
  }
  const hash = (path: string) => createHash("sha256").update(read(path)).digest("hex");
  for (const path of PAGES.filter((page) => last.has(page)))
    expect(last.get(path), `${path}, ${order}`).toBe(hash(path));
  while (history.next("back", you))
    expect(await history.step("back", you), order).toMatchObject({ ok: true });
  expect(PAGES.map(read), order).toEqual(Object.values(START));
}

it.each([
  [1, false, false],
  [9, false, false],
  [17, false, false],
  [1, true, false],
  [9, true, false],
  [17, true, false],
  [1, false, true],
  [9, false, true],
  [1, true, true],
  [9, true, true],
])(
  "late claims in any order hold, seeds from %d, the disk full at times: %s, taking filed changes too: %s",
  async (from, diskFills, filedToo) => {
    await Promise.all(
      Array.from({ length: 8 }, (_, more) => holds(from + more, diskFills, filedToo)),
    );
  },
);
