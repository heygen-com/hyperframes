import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { writeLibrary } from "./__fixtures__/nextLibrary.js";
import type { Asker, AskRequest } from "./ask.js";
import { ANSWER_EVERY_MS } from "./mailbox.js";
import { type Line, nextRound } from "./next.js";

vi.mock("./clip.js", async (original) => ({
  ...(await original<typeof import("./clip.js")>()),
  clipFromPage: async () => ({ width: 540, height: 960, sound: true }),
}));

vi.mock("./run.js", () => ({
  run: async (_work: unknown, asker: Asker) => {
    const ask = (job: AskRequest["job"]) =>
      asker.ask(
        { run_id: "r1", job, attempt: 0, parts: [{ text: job }], refused: null },
        undefined,
        {
          label: job,
          withinMs: 3_600_000,
        },
      );
    const plan = await ask("plan");
    const fit = await ask("fit");
    return { type: "done", captions: 0, effects: [], left_out: [], said: [plan.text, fit.text] };
  },
}));

let root = "";
const realTimeout = globalThis.setTimeout;
const ROUND_LIMIT_MS = 20_000;
beforeEach(() => {
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
  });
});
afterEach(() => {
  vi.useRealTimers();
  rmSync(root, { recursive: true, force: true });
});

const project = () => {
  root = mkdtempSync(join(tmpdir(), "hf-next-stay-"));
  const at = join(root, "project");
  writeLibrary(at);
  writeFileSync(join(at, "index.html"), "<html></html>");
  writeFileSync(
    join(at, "words.json"),
    JSON.stringify({ words: [{ word: "Word", start: 0, end: 1 }] }),
  );
  return at;
};

const args = (at: string, stay: boolean) => ({
  work: ".hyperframes/auto",
  project: at,
  clip: "c.mp4",
  library: at,
  transcript: "words.json",
  runId: "r1",
  stay,
});

/** As the server does: each need's answer written under a temporary name, then renamed into place. */
const answerNeeds = (at: string, answered: string[]) => {
  const box = join(at, ".hyperframes", "auto", "mailbox");
  const needs = existsSync(join(box, "needs")) ? readdirSync(join(box, "needs")) : [];
  mkdirSync(join(box, "answers"), { recursive: true });
  for (const name of needs) {
    const id = name.replace(/\.json$/, "");
    if (answered.includes(id)) continue;
    const body = id.startsWith("render") ? { file: "out.mp4" } : { text: `answer to ${id}` };
    writeFileSync(join(box, "answers", `${name}.tmp`), JSON.stringify(body));
    renameSync(join(box, "answers", `${name}.tmp`), join(box, "answers", name));
    answered.push(id);
  }
};

/** The round, its clock moved on a poll at a time, the server answering between polls when `serve` is given. */
async function roundOf(at: string, stay: boolean, serve: string[] | null): Promise<Line> {
  let line: Line | null = null;
  let failed: unknown = null;
  nextRound(args(at, stay), () => {}).then(
    (out) => (line = out),
    (err: unknown) => (failed = err ?? new Error("failed")),
  );
  const limit = performance.now() + ROUND_LIMIT_MS;
  while (!line && !failed && performance.now() < limit) {
    if (serve) answerNeeds(at, serve);
    await vi.advanceTimersByTimeAsync(ANSWER_EVERY_MS);
    await new Promise<void>((go) => realTimeout(go, 5));
  }
  if (failed) throw failed;
  if (!line) throw new Error("the round never ended");
  return line;
}

it("without --stay ends the round on the first need it waits on", async () => {
  const line = await roundOf(project(), false, null);
  expect(line).toMatchObject({ type: "waiting", needs: [{ id: "ask-plan-a0", kind: "ask" }] });
}, 30_000);

it("with --stay takes each answer the server writes while it runs and reaches done in one round", async () => {
  const at = project();
  const answered: string[] = [];
  const line = await roundOf(at, true, answered);
  expect(answered).toEqual(["ask-plan-a0", "ask-fit-a0", "render-final"]);
  expect(line).toMatchObject({
    type: "done",
    said: ["answer to ask-plan-a0", "answer to ask-fit-a0"],
    render: { file: "out.mp4" },
  });
}, 30_000);
