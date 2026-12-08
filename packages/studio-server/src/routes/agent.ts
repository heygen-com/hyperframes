import type { Hono } from "hono";
import {
  mergeAgentSettings,
  readAgentSettings,
  resolveChatEndpoint,
  toPublicSettings,
  writeAgentSettings,
  type AgentSettings,
} from "../agent/endpoint.js";

export interface AgentRouteOptions {
  settingsPath?: string;
  fetchImpl?: typeof fetch;
}

interface ToolCallDraft {
  id: string;
  name: string;
  arguments: string;
}

const encoder = new TextEncoder();

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sse(payload: unknown): Uint8Array {
  return encoder.encode(`data: ${JSON.stringify(payload)}\n\n`);
}

function stringField(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === "string" ? value : undefined;
}

export function registerAgentRoutes(api: Hono, options: AgentRouteOptions = {}): void {
  const fetchImpl = options.fetchImpl ?? fetch;

  api.get("/agent/settings", async (c) => {
    if (!options.settingsPath) return c.json({ error: "Agent settings are not configured." }, 503);
    const stored = await readAgentSettings(options.settingsPath);
    return c.json(toPublicSettings(stored ?? emptySettings(), stored !== null));
  });

  api.put("/agent/settings", async (c) => {
    if (!options.settingsPath) return c.json({ error: "Agent settings are not configured." }, 503);
    const body: unknown = await c.req.json().catch(() => null);
    const current = await readAgentSettings(options.settingsPath);
    const merged = mergeAgentSettings(current, body);
    if (!merged.ok) return c.json({ error: merged.error }, 400);
    if (isRecord(body) && typeof body.apiKey === "string" && body.apiKey !== "") {
      const accepted = await providerAcceptsKey(merged.settings, fetchImpl, c.req.raw.signal);
      if (!accepted.ok) return c.json({ error: accepted.error }, accepted.status);
    }
    await writeAgentSettings(options.settingsPath, merged.settings);
    return c.json(toPublicSettings(merged.settings, true));
  });

  api.get("/agent/models", async (c) => {
    const ready = await catalogSettings(options.settingsPath);
    if (!ready.ok) return c.json({ error: ready.error }, ready.status);
    if (ready.settings.provider === "openrouter") {
      const accepted = await providerAcceptsKey(ready.settings, fetchImpl, c.req.raw.signal);
      if (!accepted.ok) return c.json({ error: accepted.error }, accepted.status);
    }
    // OpenRouter's quickstart: GET /api/v1/models is the text/chat catalog. Extra
    // output_modalities would add image, audio, and video models this chat cannot call.
    const response = await fetchImpl(`${ready.endpoint}/models`, {
      method: "GET",
      headers: authHeaders(ready.settings),
      signal: c.req.raw.signal,
    });
    if (response.status === 401 || response.status === 403) {
      return c.json({ error: "The API key was rejected." }, 401);
    }
    if (!response.ok) return c.json({ error: "The provider did not list models." }, 502);
    const payload: unknown = await response.json().catch(() => null);
    return c.json({ models: modelIds(payload) });
  });

  api.post("/agent/chat", async (c) => {
    const ready = await readySettings(options.settingsPath);
    if (!ready.ok) return c.json({ error: ready.error }, ready.status);
    const body: unknown = await c.req.json().catch(() => null);
    const request = chatRequest(body, ready.settings.model);
    if (!request.ok) return c.json({ error: request.error }, 400);
    const upstream = await completeChat(ready, request, fetchImpl, c.req.raw.signal);
    if (!upstream.ok) return upstream.response;
    const stream = relayChat(upstream.body);
    const events = upstream.fallbackModel
      ? prefixSse(stream, {
          kind: "notice",
          message: `Switched to ${upstream.fallbackModel} after a rate limit.`,
        })
      : stream;
    return new Response(events, {
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-store",
      },
    });
  });
}

function emptySettings(): AgentSettings {
  return { provider: "openrouter", model: "", baseUrl: "", apiKey: "" };
}

async function readySettings(
  path: string | undefined,
): Promise<
  | { ok: true; settings: AgentSettings; endpoint: string }
  | { ok: false; error: string; status: 400 | 503 }
> {
  if (!path) return { ok: false, error: "Agent settings are not configured.", status: 503 };
  const settings = await readAgentSettings(path);
  if (!settings || !settings.apiKey) {
    return { ok: false, error: "Add an API key in Settings.", status: 400 };
  }
  if (!settings.model) return { ok: false, error: "Choose a model.", status: 400 };
  const endpoint = resolveChatEndpoint(settings);
  if (!endpoint.ok) return { ok: false, error: endpoint.error, status: 400 };
  return { ok: true, settings, endpoint: endpoint.url };
}

const RATE_LIMIT_MESSAGE =
  "This model is rate-limited. Choose another model in Settings, or send again in a moment.";

interface ChatCall {
  settings: AgentSettings;
  endpoint: string;
}

interface ChatBody {
  model: string;
  messages: unknown[];
  tools: unknown[];
}

async function completeChat(
  ready: ChatCall,
  request: ChatBody,
  fetchImpl: typeof fetch,
  signal: AbortSignal,
): Promise<
  | { ok: true; body: ReadableStream<Uint8Array>; fallbackModel?: string }
  | { ok: false; response: Response }
> {
  const first = await postCompletion(ready, request, fetchImpl, signal);
  if (first.ok) return first;
  if (first.status === 429 && ready.settings.provider === "openrouter") {
    const models = await freeFallbackModels(ready, request.model, fetchImpl, signal);
    if (models.length > 0) {
      const second = await postCompletion(ready, request, fetchImpl, signal, models);
      if (second.ok) return { ...second, fallbackModel: models[0] };
      return { ok: false, response: providerFailure(second.status, second.detail) };
    }
  }
  return { ok: false, response: providerFailure(first.status, first.detail) };
}

async function postCompletion(
  ready: ChatCall,
  request: ChatBody,
  fetchImpl: typeof fetch,
  signal: AbortSignal,
  models?: string[],
): Promise<
  { ok: true; body: ReadableStream<Uint8Array> } | { ok: false; status: number; detail: string }
> {
  let upstream: Response;
  try {
    upstream = await fetchImpl(`${ready.endpoint}/chat/completions`, {
      method: "POST",
      headers: { ...authHeaders(ready.settings), "Content-Type": "application/json" },
      body: JSON.stringify(completionPayload(ready.settings, request, models)),
      signal,
    });
  } catch {
    return { ok: false, status: 502, detail: "The provider could not be reached." };
  }
  if (upstream.ok && upstream.body) return { ok: true, body: upstream.body };
  const detail = await providerDetail(upstream);
  return { ok: false, status: upstream.status, detail };
}

function completionPayload(
  settings: AgentSettings,
  request: ChatBody,
  models?: string[],
): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    model: models && models.length > 0 ? (models[0] ?? request.model) : request.model,
    messages: request.messages,
    stream: true,
  };
  if (request.tools.length > 0) payload.tools = request.tools;
  if (settings.provider === "openrouter") payload.provider = { allow_fallbacks: true };
  if (models && models.length > 1) payload.models = models.slice(1);
  return payload;
}

async function freeFallbackModels(
  ready: ChatCall,
  current: string,
  fetchImpl: typeof fetch,
  signal: AbortSignal,
): Promise<string[]> {
  let response: Response;
  try {
    response = await fetchImpl(`${ready.endpoint}/models`, {
      method: "GET",
      headers: authHeaders(ready.settings),
      signal,
    });
  } catch {
    return [];
  }
  if (!response.ok) return [];
  const payload: unknown = await response.json().catch(() => null);
  return modelIds(payload)
    .filter((model) => model.free && model.id !== current)
    .slice(0, 2)
    .map((model) => model.id);
}

function providerFailure(status: number, detail: string): Response {
  const code = status === 401 || status === 403 ? 401 : status === 429 ? 429 : 502;
  const error =
    code === 401
      ? "The API key was rejected."
      : code === 429
        ? RATE_LIMIT_MESSAGE
        : detail || "The provider rejected the chat request.";
  return Response.json({ error }, { status: code });
}

async function providerDetail(response: Response): Promise<string> {
  const payload: unknown = await response.json().catch(() => null);
  if (!isRecord(payload) || !isRecord(payload.error)) return "";
  const message = payload.error.message;
  return typeof message === "string" ? message.slice(0, 180) : "";
}

function authHeaders(settings: AgentSettings): Record<string, string> {
  const headers: Record<string, string> = {};
  if (settings.apiKey) headers.Authorization = `Bearer ${settings.apiKey}`;
  if (settings.provider === "openrouter") {
    headers["HTTP-Referer"] = "http://localhost:5190";
    headers["X-Title"] = "HyperFrames Studio";
  }
  return headers;
}

/** The model list needs a key, not a chosen model. The provider must accept that key. */
async function catalogSettings(
  path: string | undefined,
): Promise<
  | { ok: true; settings: AgentSettings; endpoint: string }
  | { ok: false; error: string; status: 400 | 503 }
> {
  if (!path) return { ok: false, error: "Agent settings are not configured.", status: 503 };
  const settings = await readAgentSettings(path);
  if (!settings?.apiKey) return { ok: false, error: "Add an API key in Settings.", status: 400 };
  const endpoint = resolveChatEndpoint(settings);
  if (!endpoint.ok) return { ok: false, error: endpoint.error, status: 400 };
  return { ok: true, settings, endpoint: endpoint.url };
}

async function providerAcceptsKey(
  settings: AgentSettings,
  fetchImpl: typeof fetch,
  signal: AbortSignal,
): Promise<{ ok: true } | { ok: false; error: string; status: 400 | 401 | 502 }> {
  const endpoint = resolveChatEndpoint(settings);
  if (!endpoint.ok) return { ok: false, error: endpoint.error, status: 400 };
  const url = settings.provider === "openrouter" ? `${endpoint.url}/key` : `${endpoint.url}/models`;
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: "GET",
      headers: authHeaders(settings),
      signal,
    });
  } catch {
    return { ok: false, error: "The provider could not be reached.", status: 502 };
  }
  if (response.status === 401 || response.status === 403) {
    return { ok: false, error: "The API key was rejected.", status: 401 };
  }
  if (!response.ok) {
    return { ok: false, error: "The provider did not accept the API key.", status: 502 };
  }
  return { ok: true };
}

function chatRequest(
  body: unknown,
  savedModel: string,
):
  | { ok: true; model: string; messages: unknown[]; tools: unknown[] }
  | { ok: false; error: string } {
  if (!isRecord(body) || !Array.isArray(body.messages)) {
    return { ok: false, error: "Send a messages array." };
  }
  if (body.messages.length > 80 || !body.messages.every(isChatMessage)) {
    return { ok: false, error: "The conversation is not a valid chat payload." };
  }
  const tools = Array.isArray(body.tools) ? body.tools.filter(isToolDefinition).slice(0, 32) : [];
  const requested = typeof body.model === "string" ? body.model.trim() : "";
  return { ok: true, model: requested || savedModel, messages: body.messages, tools };
}

const CHAT_ROLES = new Set(["system", "user", "assistant", "tool"]);

function isChatMessage(value: unknown): boolean {
  return isRecord(value) && isChatRole(value.role) && chatContentOk(value.content);
}

function isChatRole(value: unknown): value is string {
  return typeof value === "string" && CHAT_ROLES.has(value);
}

function chatContentOk(content: unknown): boolean {
  if (content === null) return true;
  return typeof content === "string" && content.length <= 400_000;
}

function isToolDefinition(value: unknown): boolean {
  if (!isRecord(value) || value.type !== "function" || !isRecord(value.function)) return false;
  return typeof value.function.name === "string" && value.function.name.length > 0;
}

interface ListedModel {
  id: string;
  name: string;
  free: boolean;
}

function modelIds(payload: unknown): ListedModel[] {
  if (!isRecord(payload) || !Array.isArray(payload.data)) return [];
  const models: ListedModel[] = [];
  for (const item of payload.data) {
    if (!isRecord(item)) continue;
    const id = stringField(item, "id");
    if (!id) continue;
    models.push({ id, name: stringField(item, "name") || id, free: modelIsFree(item, id) });
  }
  return models.sort((left, right) => {
    if (left.free !== right.free) return left.free ? -1 : 1;
    return left.name.localeCompare(right.name);
  });
}

/** OpenRouter marks a free variant with `:free` or with zero prompt and completion prices. */
function modelIsFree(item: Record<string, unknown>, id: string): boolean {
  if (id.endsWith(":free")) return true;
  if (!isRecord(item.pricing)) return false;
  return priceIsZero(item.pricing.prompt) && priceIsZero(item.pricing.completion);
}

function priceIsZero(value: unknown): boolean {
  if (typeof value === "number") return value === 0;
  if (typeof value !== "string" || value.trim() === "") return false;
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed === 0;
}

function prefixSse(
  body: ReadableStream<Uint8Array>,
  payload: Record<string, unknown>,
): ReadableStream<Uint8Array> {
  const notice = sse(payload);
  return new ReadableStream({
    async start(controller) {
      const reader = body.getReader();
      try {
        controller.enqueue(notice);
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) break;
          controller.enqueue(chunk.value);
        }
        controller.close();
      } catch (error) {
        controller.error(error);
      }
    },
  });
}

function relayChat(body: ReadableStream<Uint8Array>): ReadableStream<Uint8Array> {
  const content = { text: "" };
  const calls = new Map<number, ToolCallDraft>();
  let pending = "";
  const decoder = new TextDecoder();
  return new ReadableStream({
    async start(controller) {
      const reader = body.getReader();
      try {
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) break;
          pending += decoder.decode(chunk.value, { stream: true });
          pending = consumeSse(pending, (data) => applyDelta(data, content, calls, controller));
        }
        pending += decoder.decode();
        if (pending.trim())
          consumeSse(`${pending}\n`, (data) => applyDelta(data, content, calls, controller));
        controller.enqueue(
          sse({ kind: "done", content: content.text, toolCalls: assembledCalls(calls) }),
        );
        controller.close();
      } catch (error) {
        controller.error(error);
      }
    },
  });
}

function consumeSse(buffer: string, onData: (data: string) => void): string {
  const lines = buffer.split("\n");
  const rest = lines.pop() ?? "";
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith("data:")) onData(trimmed.slice(5).trim());
  }
  return rest;
}

function applyDelta(
  data: string,
  content: { text: string },
  calls: Map<number, ToolCallDraft>,
  controller: ReadableStreamDefaultController<Uint8Array>,
): void {
  const parsed = parseSseJson(data);
  if (!parsed) return;
  if (enqueueProviderError(parsed, controller)) return;
  const delta = firstDelta(parsed);
  if (!delta) return;
  const text = stringField(delta, "content");
  if (text) {
    content.text += text;
    controller.enqueue(sse({ kind: "delta", text }));
  }
  if (!Array.isArray(delta.tool_calls)) return;
  delta.tool_calls.forEach((call, position) => mergeToolCall(call, position, calls));
}

function parseSseJson(data: string): Record<string, unknown> | null {
  if (data === "" || data === "[DONE]") return null;
  try {
    const parsed: unknown = JSON.parse(data);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function enqueueProviderError(
  parsed: Record<string, unknown>,
  controller: ReadableStreamDefaultController<Uint8Array>,
): boolean {
  if (!parsed.error) return false;
  const record = isRecord(parsed.error) ? parsed.error : null;
  const message =
    record && typeof record.message === "string"
      ? record.message.slice(0, 180)
      : "The provider rejected the chat request.";
  controller.enqueue(sse({ kind: "error", message }));
  return true;
}

function firstDelta(payload: unknown): Record<string, unknown> | null {
  if (!isRecord(payload) || !Array.isArray(payload.choices)) return null;
  const choice = payload.choices[0];
  if (!isRecord(choice)) return null;
  if (isRecord(choice.delta)) return choice.delta;
  if (isRecord(choice.message)) return choice.message;
  return null;
}

function mergeToolCall(value: unknown, position: number, calls: Map<number, ToolCallDraft>): void {
  if (!isRecord(value)) return;
  const index = typeof value.index === "number" ? value.index : position;
  const current = calls.get(index) ?? { id: "", name: "", arguments: "" };
  const id = stringField(value, "id");
  if (id) current.id = id;
  if (isRecord(value.function)) {
    const name = stringField(value.function, "name");
    const args = stringField(value.function, "arguments");
    if (name) current.name += name;
    if (args) current.arguments += args;
  }
  calls.set(index, current);
}

function assembledCalls(calls: Map<number, ToolCallDraft>): ToolCallDraft[] {
  return [...calls.entries()]
    .sort(([left], [right]) => left - right)
    .map(([, call]) => call)
    .filter((call) => call.name !== "");
}
