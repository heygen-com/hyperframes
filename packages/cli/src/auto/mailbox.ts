// A run with no network of its own (Cut Room's sandbox): what Desktop does itself over the network, a model call or a
// cut-out, is written down as a need, and the server that started the run does it and writes the answer back. Each
// round runs the whole of run() again from the start; a need already answered is answered at once from its file, and one
// that is not stays waiting. When nothing more can move, the round ends with the needs it is waiting on. The run is the
// same run() Desktop runs; only who makes these calls differs.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { join, relative } from "node:path";
import { type Answer, answerOf, AskError, type Asker, type AskRequest } from "./ask.js";
import { isObject, type JsonObject, objectOf } from "./json.js";
import { writeOver } from "./output.js";

export type NeedKind = "ask" | "cutout" | "render";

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
  ) {}

  /** A path as the server names it: from the project's folder. */
  inProject(path: string): string {
    return relative(this.project, path);
  }

  /**
   * The need's answer once the server wrote it; until then a promise that does not settle this round. Its id is its
   * label and how many times this round asked under that label, so the same need has the same id every round.
   */
  async need(
    kind: NeedKind,
    label: string,
    body: JsonObject,
    budget?: { job: string; ms: number },
  ): Promise<JsonObject> {
    const base = `${kind}-${slug(label)}`;
    const n = (this.seen.get(base) ?? 0) + 1;
    this.seen.set(base, n);
    const id = n === 1 ? base : `${base}-${n}`;
    moved();
    const answer = join(this.dir, "answers", `${id}.json`);
    if (existsSync(answer)) {
      const given: unknown = JSON.parse(readFileSync(answer, "utf8"));
      if (!isObject(given)) throw new Error(`the answer to ${id} is not an object`);
      return given;
    }
    // A job's time runs over all its attempts, as Desktop's does: each need is given what is left of it.
    const within = budget ? budget.ms - (Date.now() - (await this.since(budget.job))) : null;
    if (within !== null && within <= 0)
      throw new Error(`no answer came within ${(budget?.ms ?? 0) / 1000} s`);
    await mkdir(join(this.dir, "needs"), { recursive: true });
    await writeOver(
      join(this.dir, "needs", `${id}.json`),
      JSON.stringify({
        id,
        kind,
        label,
        ...body,
        ...(within !== null ? { within_ms: within } : {}),
      }),
    );
    this.waiting.set(id, kind);
    return new Promise<JsonObject>(() => {});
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

/** The error an answer carries, as the run treats the same failure from the service. */
export function failureIn(answer: JsonObject): Error | null {
  if (!isObject(answer.error)) return null;
  const error = objectOf(answer.error);
  const code = String(error.code ?? "service_error");
  const message = String(error.message ?? code).slice(0, 400);
  return FATAL.has(code) ? new AskError(code as AskError["code"], message) : new Error(message);
}

// One job is one ask and its attempts, which share its words; a label asked again with other words (an effect's loop)
// is another job. Pictures are left out: a frame shot again need not come out the same bytes.
const jobOf = (label: string, request: AskRequest) =>
  `${label}\n${request.parts.map((part) => ("text" in part ? part.text : "")).join("\n")}`;

/** Model calls through the mailbox: the server makes them with the same function the Auto service answers with. */
export class MailboxAsker implements Asker {
  constructor(private readonly mailbox: Mailbox) {}

  async ask(
    request: AskRequest,
    _signal?: AbortSignal,
    about?: { label: string; withinMs?: number },
  ): Promise<Answer> {
    const answer = await this.mailbox.need(
      "ask",
      `${about?.label ?? request.job} a${request.attempt}`,
      { request: request as unknown as JsonObject },
      about?.withinMs ? { job: jobOf(about.label, request), ms: about.withinMs } : undefined,
    );
    const failed = failureIn(answer);
    if (failed) throw failed;
    return answerOf(answer);
  }
}
