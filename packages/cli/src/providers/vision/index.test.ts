import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createVisionClient,
  missingVisionKeyMessage,
  selectVisionProvider,
  VISION_PROVIDERS,
} from "./index.js";

const VERTEX_TOKEN = {
  HYPERFRAMES_VERTEX_PROJECT_ID: "proj",
  HYPERFRAMES_VERTEX_ACCESS_TOKEN: "ya29.token",
};
const VERTEX_SA = {
  HYPERFRAMES_VERTEX_PROJECT_ID: "proj",
  HYPERFRAMES_VERTEX_SERVICE_ACCOUNT: "{}",
};

describe("selectVisionProvider", () => {
  it("picks nothing without a credential", () => {
    expect(selectVisionProvider({})).toBeUndefined();
  });

  it("treats an empty variable as unset", () => {
    expect(selectVisionProvider({ OPENROUTER_API_KEY: "", GEMINI_API_KEY: "" })).toBeUndefined();
  });

  it.each([
    [
      "OpenRouter over everything",
      { OPENROUTER_API_KEY: "k", ...VERTEX_TOKEN, GEMINI_API_KEY: "g" },
      "openrouter",
      ["OPENROUTER_API_KEY"],
    ],
    [
      "Vertex over a Gemini key",
      { ...VERTEX_SA, GEMINI_API_KEY: "g" },
      "vertex",
      ["HYPERFRAMES_VERTEX_PROJECT_ID", "HYPERFRAMES_VERTEX_SERVICE_ACCOUNT"],
    ],
    [
      "the Vertex access token over the service account",
      { ...VERTEX_TOKEN, ...VERTEX_SA },
      "vertex",
      ["HYPERFRAMES_VERTEX_PROJECT_ID", "HYPERFRAMES_VERTEX_ACCESS_TOKEN"],
    ],
    [
      "GEMINI_API_KEY over GOOGLE_API_KEY",
      { GEMINI_API_KEY: "g", GOOGLE_API_KEY: "o" },
      "gemini",
      ["GEMINI_API_KEY"],
    ],
    ["GOOGLE_API_KEY alone", { GOOGLE_API_KEY: "o" }, "gemini", ["GOOGLE_API_KEY"]],
    [
      "a Gemini key over DeepInfra",
      { GEMINI_API_KEY: "g", DEEPINFRA_API_KEY: "d" },
      "gemini",
      ["GEMINI_API_KEY"],
    ],
    ["DeepInfra alone", { DEEPINFRA_API_KEY: "d" }, "deepinfra", ["DEEPINFRA_API_KEY"]],
  ] as const)("prefers %s", (_name, env, id, credentialNames) => {
    const selection = selectVisionProvider(env);
    expect(selection?.id).toBe(id);
    expect(selection?.credentialNames).toEqual(credentialNames);
  });

  it("does not use Vertex with a project but no credential", () => {
    expect(selectVisionProvider({ HYPERFRAMES_VERTEX_PROJECT_ID: "proj" })).toBeUndefined();
  });

  it("uses each provider's default model unless its variable overrides it", () => {
    for (const provider of VISION_PROVIDERS) {
      const env = Object.fromEntries((provider.credentials[0] ?? []).map((name) => [name, "x"]));
      expect(selectVisionProvider(env)?.model).toBe(provider.defaultModel);
      expect(selectVisionProvider({ ...env, [provider.modelEnv]: "custom-model" })?.model).toBe(
        "custom-model",
      );
    }
  });
});

describe("createVisionClient", () => {
  it("reports a bad Google model id before loading @google/genai", async () => {
    const env = { GEMINI_API_KEY: "g", HYPERFRAMES_GEMINI_MODEL: "../escape" };
    const selection = selectVisionProvider(env);
    if (!selection) throw new Error("expected a Gemini selection");
    expect(await createVisionClient(selection, "test", env)).toEqual({
      ok: false,
      problem: "HYPERFRAMES_GEMINI_MODEL is not a model id; skipped vision captioning.",
    });
  });

  it("builds an OpenRouter client without loading any optional package", async () => {
    const env = { OPENROUTER_API_KEY: "k" };
    const selection = selectVisionProvider(env);
    if (!selection) throw new Error("expected an OpenRouter selection");
    const client = await createVisionClient(selection, "test", env);
    expect(client.ok).toBe(true);
  });
});

describe("DeepInfra client", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("posts an OpenAI-style vision request to DeepInfra with only the bearer key", async () => {
    const fetchMock = vi.fn(
      async () =>
        new Response(JSON.stringify({ choices: [{ message: { content: " A frame. " } }] }), {
          status: 200,
        }),
    );
    vi.stubGlobal("fetch", fetchMock);
    const env = { DEEPINFRA_API_KEY: "di-key" };
    const selection = selectVisionProvider(env);
    if (!selection) throw new Error("expected a DeepInfra selection");
    const client = await createVisionClient(selection, "test", env);
    if (!client.ok) throw new Error(client.problem);

    const caption = await client.captionOne({
      mimeType: "image/png",
      base64: "AAAA",
      prompt: "What is this?",
      maxTokens: 50,
      timeoutMs: 1000,
    });

    expect(caption).toBe("A frame.");
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe("https://api.deepinfra.com/v1/openai/chat/completions");
    expect(init.headers).toEqual({
      Authorization: "Bearer di-key",
      "Content-Type": "application/json",
    });
    expect(JSON.parse(String(init.body))).toMatchObject({
      model: "Qwen/Qwen3-VL-30B-A3B-Instruct",
      max_tokens: 50,
    });
  });

  it("names DeepInfra when a request fails", async () => {
    vi.stubGlobal("fetch", async () => new Response("no", { status: 401 }));
    const env = { DEEPINFRA_API_KEY: "bad" };
    const selection = selectVisionProvider(env);
    if (!selection) throw new Error("expected a DeepInfra selection");
    const client = await createVisionClient(selection, "test", env);
    if (!client.ok) throw new Error(client.problem);
    await expect(
      client.captionOne({
        mimeType: "image/png",
        base64: "",
        prompt: "",
        maxTokens: 1,
        timeoutMs: 1000,
      }),
    ).rejects.toThrow("DeepInfra request failed with HTTP 401");
  });
});

describe("HYPERFRAMES_VISION_PROVIDER", () => {
  const ALL = { OPENROUTER_API_KEY: "k", GEMINI_API_KEY: "g", DEEPINFRA_API_KEY: "d" };

  it("forces the named provider over the order", () => {
    expect(selectVisionProvider({ ...ALL, HYPERFRAMES_VISION_PROVIDER: "deepinfra" })?.id).toBe(
      "deepinfra",
    );
  });

  it("ignores case and surrounding space", () => {
    expect(selectVisionProvider({ ...ALL, HYPERFRAMES_VISION_PROVIDER: " Gemini " })?.id).toBe(
      "gemini",
    );
  });

  it("never falls back to another provider when the forced one has no key", () => {
    const env = { GEMINI_API_KEY: "g", HYPERFRAMES_VISION_PROVIDER: "deepinfra" };
    expect(selectVisionProvider(env)).toBeUndefined();
    expect(missingVisionKeyMessage(env)).toBe(
      "HYPERFRAMES_VISION_PROVIDER=deepinfra needs DEEPINFRA_API_KEY",
    );
  });

  it("names the valid ids for an unknown provider", () => {
    const env = { ...ALL, HYPERFRAMES_VISION_PROVIDER: "claude" };
    expect(selectVisionProvider(env)).toBeUndefined();
    expect(missingVisionKeyMessage(env)).toBe(
      "HYPERFRAMES_VISION_PROVIDER=claude is not a vision provider (use one of: openrouter, vertex, gemini, deepinfra)",
    );
  });

  it("lists every credential from the table when nothing is set", () => {
    expect(missingVisionKeyMessage({})).toBe(
      "no vision key set (OPENROUTER_API_KEY, or HYPERFRAMES_VERTEX_PROJECT_ID + HYPERFRAMES_VERTEX_ACCESS_TOKEN or HYPERFRAMES_VERTEX_PROJECT_ID + HYPERFRAMES_VERTEX_SERVICE_ACCOUNT, or GEMINI_API_KEY or GOOGLE_API_KEY, or DEEPINFRA_API_KEY)",
    );
  });
});
