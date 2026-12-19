// The model calls of a run, through the Auto service: one question per job, asked again with the reason when the answer is
// refused, until the service says its list of models is spent. Which model answers, and when a slow one is asked beside a
// second, is the service's to choose.
import { join } from "node:path";
import { buildAuthHeaders } from "../auth/client.js";
import { resolveCredential } from "../auth/resolver.js";
import { forceRefreshCredentials, refreshIfNeeded, resolveCloudBaseUrl } from "../cloud/auth.js";
import { Gate, OPEN_CALLS, whenFree } from "./busy.js";
import { appendTo } from "./output.js";
import { Refused } from "./refused.js";
import { isNumber, isObject, type Json, jsonIn, type JsonObject, objectOf } from "./json.js";
import type { Ask, AskPart } from "./read.js";

export interface AskRequest {
  run_id: string;
  job: Ask["job"];
  attempt: number;
  parts: AskPart[];
  refused: { answer: string; reason: string } | null;
}

export interface Answer {
  text: string;
  model: string;
  attempt: number;
  last: boolean;
  usage: { input_tokens: number; output_tokens: number };
  credits: number | null;
  /** The service asked a second model beside a slow first one; usage and credits are the answering one's only. */
  asked_twice: boolean;
  /** Why the model stopped: "max_tokens" with no text is an answer cut off before it began. */
  stop_reason: string | null;
}

/** Where a run's questions go: the service over HTTP, or a stand-in in tests. */
export interface Asker {
  ask(
    request: AskRequest,
    signal?: AbortSignal,
    about?: { label: string; withinMs?: number },
  ): Promise<Answer>;
}

/** A failure the person has to act on: the run stops with it. */
export class AskError extends Error {
  constructor(
    readonly code:
      | "insufficient_credits"
      | "rate_limited"
      | "forbidden"
      | "unauthorized"
      | "service_error",
    message: string,
  ) {
    super(message);
  }
}

const CODES: Record<number, AskError["code"]> = {
  401: "unauthorized",
  402: "insufficient_credits",
  403: "forbidden",
  429: "rate_limited",
};

const TIMEOUT_MS = 300_000;
/** A service that never says `last` still stops here: every ask is paid. */
export const MOST_ASKS = 6;

const textOr = (value: unknown): string | null => (typeof value === "string" ? value : null);
const numberOr = <T extends number | null>(value: unknown, fallback: T): number | T =>
  isNumber(value) ? value : fallback;

export function answerOf(body: unknown): Answer {
  if (!isObject(body) || typeof body.text !== "string")
    throw new AskError("service_error", "the Auto service answered without text");
  const usage = objectOf(body.usage);
  return {
    text: body.text,
    model: textOr(body.model) ?? "",
    attempt: numberOr(body.attempt, 0),
    last: body.last === true,
    usage: {
      input_tokens: numberOr(usage.input_tokens, 0),
      output_tokens: numberOr(usage.output_tokens, 0),
    },
    credits: numberOr(body.credits, null),
    asked_twice: body.asked_twice === true,
    stop_reason: textOr(body.stop_reason),
  };
}

export function autoBaseUrl(
  given = process.env.HF_AUTO_API_URL,
  api = resolveCloudBaseUrl(),
): string {
  if (given) return given.replace(/\/+$/, "");
  const url = new URL(api);
  if (url.hostname.startsWith("api.")) url.hostname = `cutroom-${url.hostname}`;
  return url.href.replace(/\/+$/, "");
}

/** What a person on an API key is told, for the service's code for one; any other answer is repeated as it came. */
function refusalText(status: number, said: string): string {
  let error: JsonObject = {};
  try {
    error = objectOf(objectOf(JSON.parse(said)).error);
  } catch {
    // Not JSON: a proxy's page, repeated below.
  }
  if (error.code === "hyperframes_subscription_required")
    return `Auto needs a HyperFrames sign-in, and this run used an API key. Run \`hyperframes auth login\`, then run Auto again. ${textOr(error.message) ?? ""}`.trim();
  const shown = said.slice(0, 300);
  return `the Auto service answered ${status}${shown ? `: ${shown}` : ""}`;
}

/** The service, with the person's own login, as the CLI's other cloud commands use it. */
export class HttpAsker implements Asker {
  private readonly gate = new Gate(OPEN_CALLS);
  constructor(private readonly base = autoBaseUrl()) {}

  async ask(request: AskRequest, signal?: AbortSignal): Promise<Answer> {
    for (const retry of [false, true]) {
      if (retry) await forceRefreshCredentials();
      const headers = buildAuthHeaders(await refreshIfNeeded(await resolveCredential()));
      const res = await whenFree(
        this.gate,
        () =>
          fetch(`${this.base}/v1/hyperframes/auto/ask`, {
            method: "POST",
            headers: { ...headers, "content-type": "application/json" },
            body: JSON.stringify(request),
            signal: AbortSignal.any([AbortSignal.timeout(TIMEOUT_MS), ...(signal ? [signal] : [])]),
          }),
        signal,
      );
      if (res.status === 401 && !retry) continue;
      if (res.ok) return answerOf(await res.json());
      const said = await res.text().catch(() => "");
      throw new AskError(CODES[res.status] ?? "service_error", refusalText(res.status, said));
    }
    throw new AskError("unauthorized", "the Auto service refused the login");
  }
}

/** The JSON an answer gives; an answer cut off or without JSON is refused, so the next model is asked. */
function givenIn(answer: Answer): Json {
  const cut = answer.stop_reason === "max_tokens";
  if (!answer.text.trim())
    throw new Refused(
      cut
        ? "the answer was cut off before any of it was written: answer shorter"
        : "the answer was empty",
      "bad_answer",
    );
  if (/^\W*SKIP\W*$/i.test(answer.text.trim())) return "SKIP";
  if (/^\W*OK\W*$/i.test(answer.text.trim())) return "OK";
  try {
    return jsonIn(answer.text);
  } catch {
    throw new Refused(
      cut ? "the answer was cut off before it ended: answer shorter" : "the answer holds no JSON",
      "bad_answer",
    );
  }
}

/** One job asked until `read` takes the answer: what it refuses goes back with the next attempt. On the service's last
 * model, `read` is told so and may take what it would refuse; if it still throws, the job is refused. */
export async function asked<T>(
  asker: Asker,
  runId: string,
  workDir: string,
  label: string,
  ask: Ask,
  read: (given: Json, last: boolean) => Promise<T>,
  withinMs?: number,
): Promise<T> {
  let refused: AskRequest["refused"] = null;
  const signal = withinMs ? AbortSignal.timeout(withinMs) : undefined;
  for (let attempt = 0; ; attempt += 1) {
    const from = Date.now();
    const failed = (line: JsonObject) =>
      appendTo(
        join(workDir, "asks.jsonl"),
        `${JSON.stringify({ job: label, attempt, ...line, ok: false })}\n`,
      );
    const answer: Answer = await asker
      .ask({ run_id: runId, job: ask.job, attempt, parts: ask.parts, refused }, signal, {
        label,
        ...(withinMs ? { withinMs } : {}),
      })
      .catch(async (err: unknown) => {
        const late = signal?.aborted && !(err instanceof AskError);
        const thrown = late ? new Error(`no answer came within ${(withinMs ?? 0) / 1000} s`) : err;
        await failed({
          error: err instanceof AskError ? err.code : late ? "late" : "error",
          said: (thrown instanceof Error ? thrown.message : String(thrown)).slice(0, 300),
          seconds: (Date.now() - from) / 1000,
        });
        throw thrown;
      });
    const last = answer.last || attempt + 1 >= MOST_ASKS;
    const line = {
      job: label,
      attempt,
      model: answer.model,
      last,
      usage: answer.usage,
      credits: answer.credits,
      asked_twice: answer.asked_twice,
      stop_reason: answer.stop_reason,
      seconds: (Date.now() - from) / 1000,
    };
    try {
      const got = await read(givenIn(answer), last);
      await appendTo(join(workDir, "asks.jsonl"), `${JSON.stringify({ ...line, ok: true })}\n`);
      return got;
    } catch (err) {
      const reason = (err instanceof Error ? err.message : String(err)).slice(0, 1500);
      await appendTo(
        join(workDir, "asks.jsonl"),
        `${JSON.stringify({ ...line, ok: false, wrong: reason })}\n`,
      );
      // Only a refusal is the model's to put right; anything else failed here, and asking again would not mend it.
      if (!(err instanceof Refused) || last) throw err;
      refused = { answer: answer.text, reason };
    }
  }
}
