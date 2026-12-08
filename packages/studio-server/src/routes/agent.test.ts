import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { Hono } from "hono";
import { defaultAgentSettingsPath, publicHttpsEndpoint } from "../agent/endpoint";
import { registerAgentRoutes } from "./agent";

const dirs: string[] = [];

afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function settingsPath(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "hf-agent-"));
  dirs.push(dir);
  return join(dir, "agent-settings.json");
}

function sseResponse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  return new Response(
    new ReadableStream({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
        controller.close();
      },
    }),
    { headers: { "content-type": "text/event-stream" } },
  );
}

describe("defaultAgentSettingsPath", () => {
  it("uses HYPERFRAMES_CONFIG_DIR and otherwise the home config directory", () => {
    const previous = process.env.HYPERFRAMES_CONFIG_DIR;
    process.env.HYPERFRAMES_CONFIG_DIR = join(tmpdir(), "hf-config");
    expect(defaultAgentSettingsPath()).toBe(
      join(process.env.HYPERFRAMES_CONFIG_DIR, "agent-settings.json"),
    );
    delete process.env.HYPERFRAMES_CONFIG_DIR;
    expect(defaultAgentSettingsPath()).toBe(join(homedir(), ".hyperframes", "agent-settings.json"));
    if (previous === undefined) delete process.env.HYPERFRAMES_CONFIG_DIR;
    else process.env.HYPERFRAMES_CONFIG_DIR = previous;
  });
});

describe("publicHttpsEndpoint", () => {
  it.each([
    "http://api.example.com/v1",
    "https://localhost/v1",
    "https://127.0.0.1/v1",
    "https://10.1.2.3/v1",
    "https://192.168.1.8/v1",
    "https://169.254.169.254/latest",
    "https://metadata.google.internal/",
    "https://user:secret@api.example.com/v1",
    "https://printer.local/v1",
    "https://[::ffff:127.0.0.1]/v1",
    "https://[::ffff:7f00:1]/v1",
    "https://[0:0:0:0:0:ffff:10.1.2.3]/v1",
    "not a url",
  ])("refuses %s", (value) => {
    expect(publicHttpsEndpoint(value).ok).toBe(false);
  });

  it("keeps a public https origin and drops a trailing slash", () => {
    expect(publicHttpsEndpoint("https://api.example.com/v1/")).toEqual({
      ok: true,
      url: "https://api.example.com/v1",
    });
  });
});

describe("agent routes", () => {
  it("stores the key on disk and never returns it", async () => {
    const path = await settingsPath();
    const fetchImpl: typeof fetch = async () => Response.json({ data: { label: "test" } });
    const api = new Hono();
    registerAgentRoutes(api, { settingsPath: path, fetchImpl });

    const saved = await api.request("http://localhost/agent/settings", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        provider: "openrouter",
        model: "openai/gpt-4o-mini",
        apiKey: "sk-test-secret",
      }),
    });
    expect(saved.status).toBe(200);
    const publicSettings = await saved.json();
    expect(publicSettings).toEqual({
      provider: "openrouter",
      model: "openai/gpt-4o-mini",
      baseUrl: "https://openrouter.ai/api/v1",
      hasKey: true,
      configured: true,
    });
    expect(JSON.stringify(publicSettings)).not.toContain("sk-test-secret");

    const file = await readFile(path, "utf8");
    expect(file).toContain("sk-test-secret");
    expect((await stat(path)).mode & 0o777).toBe(0o600);

    const kept = await api.request("http://localhost/agent/settings", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider: "nvidia", model: "meta/llama-3.1-8b-instruct" }),
    });
    expect(await kept.json()).toMatchObject({ provider: "nvidia", hasKey: true });
    expect(await readFile(path, "utf8")).toContain("sk-test-secret");
  });

  it("calls the saved provider and relays text and tool calls", async () => {
    const path = await settingsPath();
    const seen: Array<{ url: string; authorization: string | null; body: unknown }> = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const headers = new Headers(init?.headers);
      seen.push({
        url,
        authorization: headers.get("authorization"),
        body: typeof init?.body === "string" ? JSON.parse(init.body) : null,
      });
      if (url.endsWith("/key")) return Response.json({ data: { label: "test" } });
      if (url.endsWith("/models")) {
        return Response.json({ data: [{ id: "openai/gpt-4o-mini" }, { id: 3 }] });
      }
      return sseResponse([
        'data: {"choices":[{"delta":{"content":"Hello"}}]}\n\n',
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"read_project_file","arguments":""}}]}}]}\n\n',
        'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\\"path\\":\\"index.html\\"}"}}]}}]}\n\n',
        "data: [DONE]\n\n",
      ]);
    };
    const api = new Hono();
    registerAgentRoutes(api, { settingsPath: path, fetchImpl });
    await api.request("http://localhost/agent/settings", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        provider: "openrouter",
        model: "openai/gpt-4o-mini",
        apiKey: "sk-test-secret",
      }),
    });

    const models = await api.request("http://localhost/agent/models");
    expect(await models.json()).toEqual({
      models: [{ id: "openai/gpt-4o-mini", name: "openai/gpt-4o-mini", free: false }],
    });

    const chat = await api.request("http://localhost/agent/chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        messages: [{ role: "user", content: "Edit the title" }],
        tools: [
          {
            type: "function",
            function: { name: "read_project_file", parameters: { type: "object" } },
          },
        ],
      }),
    });
    expect(chat.status).toBe(200);
    const transcript = await chat.text();
    expect(transcript).toContain('"text":"Hello"');
    expect(transcript).toContain('"name":"read_project_file"');
    expect(transcript).toContain('{\\"path\\":\\"index.html\\"}');
    expect(transcript).not.toContain("sk-test-secret");
    expect(seen.map((call) => call.url)).toEqual([
      "https://openrouter.ai/api/v1/key",
      "https://openrouter.ai/api/v1/key",
      "https://openrouter.ai/api/v1/models",
      "https://openrouter.ai/api/v1/chat/completions",
    ]);
    expect(seen.every((call) => call.authorization === "Bearer sk-test-secret")).toBe(true);
    expect(seen[3]?.body).toMatchObject({
      model: "openai/gpt-4o-mini",
      stream: true,
      messages: [{ role: "user", content: "Edit the title" }],
    });
  });

  it("hides the model list and does not store a key the provider rejects", async () => {
    const path = await settingsPath();
    let called = false;
    const fetchImpl: typeof fetch = async () => {
      called = true;
      return new Response("no", { status: 401 });
    };
    const api = new Hono();
    registerAgentRoutes(api, { settingsPath: path, fetchImpl });
    const listed = await api.request("http://localhost/agent/models");
    expect(listed.status).toBe(400);
    expect(called).toBe(false);

    const saved = await api.request("http://localhost/agent/settings", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider: "openrouter", model: "", apiKey: "sk-bad" }),
    });
    expect(saved.status).toBe(401);
    expect(await saved.json()).toEqual({ error: "The API key was rejected." });
    await expect(readFile(path, "utf8")).rejects.toThrow();
  });

  it("lists the provider catalog with free models first", async () => {
    const path = await settingsPath();
    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/key")) return Response.json({ data: { label: "test" } });
      return Response.json({
        data: [
          {
            id: "openai/gpt-4o",
            name: "GPT-4o",
            pricing: { prompt: "0.0000025", completion: "0.00001" },
          },
          { id: "meta/llama:free", name: "Llama" },
          { id: "google/gemma", name: "Gemma", pricing: { prompt: "0", completion: "0" } },
        ],
      });
    };
    const api = new Hono();
    registerAgentRoutes(api, { settingsPath: path, fetchImpl });
    await api.request("http://localhost/agent/settings", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider: "openrouter", model: "", apiKey: "sk-test-secret" }),
    });
    const listed = await api.request("http://localhost/agent/models");
    expect(listed.status).toBe(200);
    expect(await listed.json()).toEqual({
      models: [
        { id: "google/gemma", name: "Gemma", free: true },
        { id: "meta/llama:free", name: "Llama", free: true },
        { id: "openai/gpt-4o", name: "GPT-4o", free: false },
      ],
    });
  });

  it("retries a rate-limited OpenRouter model on another free model", async () => {
    const path = await settingsPath();
    const bodies: unknown[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.endsWith("/key")) return Response.json({ data: { label: "test" } });
      if (url.endsWith("/models")) {
        return Response.json({
          data: [
            { id: "google/gemma:free", name: "Gemma" },
            { id: "meta/llama:free", name: "Llama" },
          ],
        });
      }
      bodies.push(typeof init?.body === "string" ? JSON.parse(init.body) : null);
      if (bodies.length === 1) {
        return Response.json(
          { error: { message: "google/gemma:free is temporarily rate-limited upstream." } },
          { status: 429 },
        );
      }
      return sseResponse([
        'data: {"choices":[{"delta":{"content":"ready"}}]}\n\n',
        "data: [DONE]\n\n",
      ]);
    };
    const api = new Hono();
    registerAgentRoutes(api, { settingsPath: path, fetchImpl });
    await api.request("http://localhost/agent/settings", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider: "openrouter", model: "google/gemma:free", apiKey: "sk" }),
    });
    const chat = await api.request("http://localhost/agent/chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages: [{ role: "user", content: "Say ready" }] }),
    });
    expect(chat.status).toBe(200);
    const body = await chat.text();
    expect(body).toContain("ready");
    expect(body).toContain("Switched to meta/llama:free after a rate limit.");
    expect(bodies[1]).toMatchObject({
      model: "meta/llama:free",
    });
    expect(bodies[1]).not.toMatchObject({ model: "google/gemma:free" });
    const retry = bodies[1] as { models?: unknown };
    expect(retry.models).toBeUndefined();
  });

  it("turns an OpenRouter stream error into a chat error event", async () => {
    const path = await settingsPath();
    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/key")) return Response.json({ data: { label: "test" } });
      return sseResponse([
        'data: {"error":{"message":"Provider returned error"}}\n\n',
        "data: [DONE]\n\n",
      ]);
    };
    const api = new Hono();
    registerAgentRoutes(api, { settingsPath: path, fetchImpl });
    await api.request("http://localhost/agent/settings", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider: "openrouter", model: "google/gemma:free", apiKey: "sk" }),
    });
    const chat = await api.request("http://localhost/agent/chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages: [{ role: "user", content: "Say ready" }] }),
    });
    expect(chat.status).toBe(200);
    expect(await chat.text()).toContain("Provider returned error");
  });

  it("tells the chat when every free model is rate-limited", async () => {
    const path = await settingsPath();
    const fetchImpl: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/key")) return Response.json({ data: { label: "test" } });
      if (url.endsWith("/models")) return Response.json({ data: [{ id: "google/gemma:free" }] });
      return Response.json({ error: { message: "rate-limited" } }, { status: 429 });
    };
    const api = new Hono();
    registerAgentRoutes(api, { settingsPath: path, fetchImpl });
    await api.request("http://localhost/agent/settings", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider: "openrouter", model: "google/gemma:free", apiKey: "sk" }),
    });
    const chat = await api.request("http://localhost/agent/chat", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ messages: [{ role: "user", content: "Say ready" }] }),
    });
    expect(chat.status).toBe(429);
    expect(await chat.json()).toEqual({
      error:
        "This model is rate-limited. Choose another model in Settings, or send again in a moment.",
    });
  });

  it("refuses a custom endpoint on a local host", async () => {
    const path = await settingsPath();
    const api = new Hono();
    registerAgentRoutes(api, { settingsPath: path });
    const saved = await api.request("http://localhost/agent/settings", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        provider: "custom",
        model: "local-model",
        baseUrl: "http://127.0.0.1:11434/v1",
        apiKey: "local",
      }),
    });
    expect(saved.status).toBe(400);
    expect(await readFile(path, "utf8").catch(() => "")).toBe("");
  });
});
