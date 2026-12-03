// The plan's first ask goes to Sonnet by name through the HyperFrames model proxy, with the same system prompt, ceiling
// and effort the Auto service would send. Anything short of an answer with text there goes to the service as it was,
// whose own list of models then answers; later attempts are the service's alone.
import { buildAuthHeaders } from "../auth/client.js";
import { resolveCredential } from "../auth/resolver.js";
import { refreshIfNeeded } from "../cloud/auth.js";
import { type Answer, type Asker, type AskRequest, autoBaseUrl } from "./ask.js";
import { isNumber, isObject, objectOf } from "./json.js";

export const PLAN_MODEL = "claude-sonnet-5-5";
const PLAN_EFFORT = "low";
const PLAN_MAX_TOKENS = 16_384;
const TIMEOUT_MS = 120_000;

export const PLAN_SYSTEM =
  "You plan effects and captions across a whole talking-head clip. Everything you need is in the message: the first picture is the clip's stills, the others what the effects look like. Answer with the JSON of auto-plan.json only: no words around it.";

export type Post = (url: string, init: RequestInit) => Promise<Response>;

/** The proxy's request for the plan, as the service builds its own. */
export function planBody(request: AskRequest): Record<string, unknown> {
  return {
    model: PLAN_MODEL,
    max_tokens: PLAN_MAX_TOKENS,
    system: PLAN_SYSTEM,
    messages: [
      {
        role: "user",
        content: request.parts.map((part) =>
          part.text !== undefined
            ? { type: "text", text: part.text }
            : { type: "image", source: { type: "base64", media_type: "image/jpeg", data: part.image } },
        ),
      },
    ],
    stream: false,
    output_config: { effort: PLAN_EFFORT },
  };
}

/** A Messages answer as the run reads one, or null when it holds no text. */
export function planAnswer(body: unknown): Answer | null {
  if (!isObject(body) || !Array.isArray(body.content)) return null;
  const text = body.content
    .map((block) => objectOf(block))
    .filter((block) => block.type === "text" && typeof block.text === "string")
    .map((block) => String(block.text))
    .join("");
  if (!text) return null;
  const usage = objectOf(body.usage);
  return {
    text,
    model: typeof body.model === "string" ? body.model : PLAN_MODEL,
    attempt: 0,
    last: false,
    usage: {
      input_tokens: isNumber(usage.input_tokens) ? usage.input_tokens : 0,
      output_tokens: isNumber(usage.output_tokens) ? usage.output_tokens : 0,
    },
    credits: null,
    asked_twice: false,
    stop_reason: typeof body.stop_reason === "string" ? body.stop_reason : null,
  };
}

async function headers(): Promise<Record<string, string>> {
  return buildAuthHeaders(await refreshIfNeeded(await resolveCredential()));
}

/** The service, with the plan's first ask put to Sonnet by name. */
export class PlanDirectAsker implements Asker {
  constructor(
    private readonly service: Asker,
    private readonly post: Post = fetch,
    private readonly auth: () => Promise<Record<string, string>> = headers,
    private readonly base = autoBaseUrl(),
  ) {}

  async ask(request: AskRequest, signal?: AbortSignal): Promise<Answer> {
    if (request.job !== "plan" || request.attempt !== 0 || request.refused) return this.service.ask(request, signal);
    const direct = await this.direct(request, signal);
    return direct ?? this.service.ask(request, signal);
  }

  private async direct(request: AskRequest, signal?: AbortSignal): Promise<Answer | null> {
    try {
      const res = await this.post(`${this.base}/v1/hyperframes/llm/messages`, {
        method: "POST",
        headers: { ...(await this.auth()), "content-type": "application/json", "anthropic-version": "2023-06-01" },
        body: JSON.stringify(planBody(request)),
        signal: AbortSignal.any([AbortSignal.timeout(TIMEOUT_MS), ...(signal ? [signal] : [])]),
      });
      if (!res.ok) return null;
      return planAnswer(await res.json());
    } catch (error) {
      if (signal?.aborted) throw error;
      return null;
    }
  }
}
