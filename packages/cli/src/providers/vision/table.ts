import type { ApiProvider } from "../types.js";

export type VisionProviderId = "openrouter" | "vertex" | "gemini" | "deepinfra";

export interface VisionProvider extends ApiProvider<VisionProviderId> {
  /** Environment variable that overrides the model. */
  readonly modelEnv: string;
  readonly defaultModel: string;
}

/**
 * Vision providers, in the order they are picked. This table is the only place the order lives:
 * capture's image captions, `snapshot --describe` and the project `.env` key notes all read it.
 *
 * OpenRouter comes first: it is the explicit opt-in for users without Google access. Vertex
 * outranks the bare Gemini key because it is the credential a server deployment actually holds,
 * and within Vertex the short-lived access token wins over a service-account key. DeepInfra
 * comes last, so adding it changed no existing setup's provider.
 *
 * Pure data, with no adapter code, so `utils/dotEnv.ts` can import it at startup.
 */
export const VISION_PROVIDERS: readonly VisionProvider[] = [
  {
    id: "openrouter",
    label: "OpenRouter",
    credentials: [["OPENROUTER_API_KEY"]],
    modelEnv: "HYPERFRAMES_OPENROUTER_MODEL",
    defaultModel: "google/gemini-3.1-flash-lite",
  },
  {
    id: "vertex",
    label: "Vertex AI",
    credentials: [
      ["HYPERFRAMES_VERTEX_PROJECT_ID", "HYPERFRAMES_VERTEX_ACCESS_TOKEN"],
      ["HYPERFRAMES_VERTEX_PROJECT_ID", "HYPERFRAMES_VERTEX_SERVICE_ACCOUNT"],
    ],
    // Vertex publishes a different model set than the Gemini API, so it carries its own default.
    modelEnv: "HYPERFRAMES_VERTEX_MODEL",
    defaultModel: "gemini-2.5-flash",
  },
  {
    id: "gemini",
    label: "Gemini",
    credentials: [["GEMINI_API_KEY"], ["GOOGLE_API_KEY"]],
    modelEnv: "HYPERFRAMES_GEMINI_MODEL",
    defaultModel: "gemini-3.1-flash-lite",
  },
  {
    id: "deepinfra",
    label: "DeepInfra",
    credentials: [["DEEPINFRA_API_KEY"]],
    modelEnv: "HYPERFRAMES_DEEPINFRA_MODEL",
    defaultModel: "Qwen/Qwen3-VL-30B-A3B-Instruct",
  },
];
