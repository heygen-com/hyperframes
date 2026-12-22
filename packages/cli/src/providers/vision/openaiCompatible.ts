import type { CaptionOne } from "./index.js";
import { runBoundedVisionRequest } from "./request.js";

/** Where an OpenAI-style chat-completions API lives, and what it calls itself in errors. */
export interface OpenAICompatibleEndpoint {
  label: string;
  url: string;
  /** Sent on every request besides the bearer key, e.g. OpenRouter's app attribution. */
  headers?: Record<string, string>;
}

export const OPENROUTER_ENDPOINT: OpenAICompatibleEndpoint = {
  label: "OpenRouter",
  url: "https://openrouter.ai/api/v1/chat/completions",
  headers: { "HTTP-Referer": "https://hyperframes.heygen.com", "X-Title": "HyperFrames" },
};

export const DEEPINFRA_ENDPOINT: OpenAICompatibleEndpoint = {
  label: "DeepInfra",
  url: "https://api.deepinfra.com/v1/openai/chat/completions",
};

/** One image per request through an OpenAI-style chat API (OpenRouter, DeepInfra). */
export function openAICompatibleCaptionOne(
  endpoint: OpenAICompatibleEndpoint,
  apiKey: string,
  model: string,
): CaptionOne {
  return async ({ mimeType, base64, prompt, maxTokens, timeoutMs }) =>
    runBoundedVisionRequest(async (signal) => {
      const res = await fetch(endpoint.url, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
          ...endpoint.headers,
        },
        signal,
        body: JSON.stringify({
          model,
          messages: [
            {
              role: "user",
              content: [
                { type: "text", text: prompt },
                {
                  type: "image_url",
                  image_url: { url: `data:${mimeType};base64,${base64}` },
                },
              ],
            },
          ],
          max_tokens: maxTokens,
        }),
      });
      if (!res.ok) {
        await res.text();
        throw new Error(`${endpoint.label} request failed with HTTP ${res.status}`);
      }
      const data = (await res.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      return data.choices?.[0]?.message?.content?.trim() || "";
    }, timeoutMs);
}
