// A run with no network (Cut Room's sandbox) writes each model call or cut-out down as a need the server answers. Every
// round runs run() again from the start, answers known needs from their files, and ends with the needs it waits on.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join, relative } from "node:path";
import { type Answer, answerOf, AskError, type Asker, type AskRequest } from "./ask.js";
import { isObject, type JsonObject, objectOf } from "./json.js";
import { writeOver } from "./output.js";

export type NeedKind = "ask" | "cutout" | "render";
export const ANSWER_EVERY_MS = 200;

const FATAL = new Set<string>([
  "insufficient_credits",
  "rate_limited",
  "forbidden",
  "unauthorized",
  "service_error",
]);

const slug = (label: string) =>
  label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 60);

/** Local work a round is still doing: while any is going, the round is not over even if a need waits. */
let going = 0;
let lastMoved = Date.now();
const moved = () => {
  lastMoved = Date.now();
};

export async function busyWith<T>(work: () => Promise<T>): Promise<T> {
  going += 1;
  moved();
  try {
    return await work();
  } finally {
    going -= 1;
    moved();
  }
}

/** The folder a run and its server talk through: needs/<id>.json from the run, answers/<id>.json from the server. */
export class Mailbox {
  private readonly seen = new Map<string, number>();
  readonly waiting = new Map<string, NeedKind>();

  constructor(
    readonly dir: string,
    private readonly project: string,
    private readonly stays = false,
  ) {}

  inProject(path: string): string {
    return relative(this.project, path);
  }

  /** The need's answer once written; else, in a round that stays, the answer when it comes, and in one that does not,
   * a promise that does not settle this round. Its id is its label and count. */
  async need(
    kind: NeedKind,
    label: string,
    body: JsonObject,
    budget?: { job: string; ms: number },
    made?: () => Promise<JsonObject>,
  ): Promise<JsonObject> {
    const id = this.nextId(kind, label);
    moved();
    const answer = join(this.dir, "answers", `${id}.json`);
    if (existsSync(answer)) return answerIn(id, answer);
    const within = await this.timeLeft(budget);
    // Made here rather than by the server, and kept as its answer, so a later round reads it back like any other.
    if (made) return this.keep(answer, made);
    const need = {
      id,
      kind,
      label,
      ...body,
      ...(within !== null ? { within_ms: within } : {}),
    };
    await mkdir(join(this.dir, "needs"), { recursive: true });
    await writeOver(join(this.dir, "needs", `${id}.json`), JSON.stringify(need));
    this.waiting.set(id, kind);
    if (!this.stays) return new Promise<JsonObject>(() => {});
    return this.answerWhenWritten(
      id,
      answer,
      within === null ? null : { at: Date.now() + within, budget },
    );
  }

  private nextId(kind: NeedKind, label: string): string {
    const base = `${kind}-${slug(label)}`;
    const n = (this.seen.get(base) ?? 0) + 1;
    this.seen.set(base, n);
    return n === 1 ? base : `${base}-${n}`;
  }

  /** A job's time runs over all its attempts, as Desktop's does: each need is given what is left of it. */
  private async timeLeft(budget?: { job: string; ms: number }): Promise<number | null> {
    if (!budget) return null;
    const within = budget.ms - (Date.now() - (await this.since(budget.job)));
    if (within <= 0) throw lateFor(budget);
    return within;
  }

  private async keep(answer: string, made: () => Promise<JsonObject>): Promise<JsonObject> {
    const given = await busyWith(made);
    await mkdir(join(this.dir, "answers"), { recursive: true });
    await writeOver(answer, JSON.stringify(given));
    return given;
  }

  private async answerWhenWritten(
    id: string,
    file: string,
    late: { at: number; budget?: { ms: number } } | null,
  ): Promise<JsonObject> {
    for (;;) {
      const given = existsSync(file) ? whollyWritten(id, file) : null;
      if (given) {
        this.waiting.delete(id);
        moved();
        return given;
      }
      if (late && Date.now() >= late.at) throw lateFor(late.budget);
      await new Promise<void>((go) => setTimeout(go, ANSWER_EVERY_MS));
    }
  }

  /** When `job` was first asked, kept across rounds. */
  private async since(job: string): Promise<number> {
    const key = createHash("sha256").update(job).digest("hex").slice(0, 16);
    const file = join(this.dir, "since", `${slug(job).slice(0, 40)}-${key}.txt`);
    if (existsSync(file)) return Number(readFileSync(file, "utf8"));
    const now = Date.now();
    await mkdir(join(this.dir, "since"), { recursive: true });
    await writeOver(file, String(now));
    return now;
  }

  /** Whether the round can move no further: something waits on the server and no local work has gone on for `quietMs`. */
  stuck(quietMs: number): boolean {
    return this.waiting.size > 0 && going === 0 && Date.now() - lastMoved >= quietMs;
  }
}

const lateFor = (budget?: { ms: number }) =>
  new Error(`no answer came within ${(budget?.ms ?? 0) / 1000} s`);

function answerIn(id: string, file: string): JsonObject {
  const given: unknown = JSON.parse(readFileSync(file, "utf8"));
  if (!isObject(given)) throw new Error(`the answer to ${id} is not an object`);
  return given;
}

function whollyWritten(id: string, file: string): JsonObject | null {
  try {
    return answerIn(id, file);
  } catch (err) {
    if (err instanceof SyntaxError) return null;
    throw err;
  }
}

/** The error an answer carries, as the run treats the same failure from the service. */
export function failureIn(answer: JsonObject): Error | null {
  if (!isObject(answer.error)) return null;
  const error = objectOf(answer.error);
  const code = String(error.code ?? "service_error");
  const message = String(error.message ?? code).slice(0, 400);
  return FATAL.has(code) ? new AskError(code as AskError["code"], message) : new Error(message);
}

// One job is one ask and its attempts; a label asked again with other words is another job. Pictures are left out.
const jobOf = (label: string, request: AskRequest) =>
  `${label}\n${request.parts.map((part) => ("text" in part ? part.text : "")).join("\n")}`;

/** Model calls through the mailbox: the server makes them with the same function the Auto service answers with, or,
 * with `direct`, the run asks the service itself and keeps each answer in the mailbox for the rounds after. */
export class MailboxAsker implements Asker {
  constructor(
    private readonly mailbox: Mailbox,
    private readonly direct: Asker | null = null,
  ) {}

  async ask(
    request: AskRequest,
    signal?: AbortSignal,
    about?: { label: string; withinMs?: number },
  ): Promise<Answer> {
    const answer = await this.mailbox.need(
      "ask",
      `${about?.label ?? request.job} a${request.attempt}`,
      { request: request as unknown as JsonObject },
      about?.withinMs ? { job: jobOf(about.label, request), ms: about.withinMs } : undefined,
      this.direct
        ? async () => (await this.direct!.ask(request, signal, about)) as unknown as JsonObject
        : undefined,
    );
    const failed = failureIn(answer);
    if (failed) throw failed;
    return answerOf(answer);
  }
}
