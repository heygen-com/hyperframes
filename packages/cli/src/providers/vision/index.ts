/**
 * Vision providers: one image in, one short text out.
 *
 * `selectVisionProvider` reads the order from `VISION_PROVIDERS`; `createVisionClient` loads only
 * the chosen adapter, by dynamic import, so neither the OpenAI-style nor the `@google/genai` code lands in
 * the CLI's startup chunk. Capture's image captions and `snapshot --describe` both go through here.
 */
import { firstUsableProvider } from "../types.js";
import { noteProjectProviderKey } from "../../utils/dotEnv.js";
import { VISION_PROVIDERS, type VisionProviderId } from "./table.js";

export { VISION_PROVIDERS } from "./table.js";
export { resolveVisionRequestTimeoutMs, VisionRequestTimeoutError } from "./request.js";

/** One image in, one caption out. Every provider implements this contract. */
export type CaptionOne = (args: {
  mimeType: string;
  base64: string;
  prompt: string;
  maxTokens: number;
  timeoutMs: number;
}) => Promise<string>;

/** A ready client, or the reason the chosen provider cannot be used, worded for a warning. */
export type VisionClient = { ok: true; captionOne: CaptionOne } | { ok: false; problem: string };

export interface VisionSelection {
  id: VisionProviderId;
  label: string;
  model: string;
  /** The environment variables that made this provider usable. */
  credentialNames: readonly string[];
}

/** Names one provider to use instead of the first usable one in `VISION_PROVIDERS`. */
const FORCE_ENV = "HYPERFRAMES_VISION_PROVIDER";

/** The providers to try: the one `HYPERFRAMES_VISION_PROVIDER` names, or all of them in order. */
function candidates(env: NodeJS.ProcessEnv): readonly (typeof VISION_PROVIDERS)[number][] {
  const forced = env[FORCE_ENV]?.trim().toLowerCase();
  if (!forced) return VISION_PROVIDERS;
  return VISION_PROVIDERS.filter((provider) => provider.id === forced);
}

/**
 * The vision provider to use, or undefined when there is none: the one `HYPERFRAMES_VISION_PROVIDER`
 * names if its credentials are set (never another one in its place), else the first provider the
 * environment has credentials for.
 */
export function selectVisionProvider(
  env: NodeJS.ProcessEnv = process.env,
): VisionSelection | undefined {
  const usable = firstUsableProvider(candidates(env), env);
  if (!usable) return undefined;
  const { provider, credentialNames } = usable;
  return {
    id: provider.id,
    label: provider.label,
    model: env[provider.modelEnv] || provider.defaultModel,
    credentialNames,
  };
}

/** Why `selectVisionProvider` found nothing, worded for a skip line: what to set. */
export function missingVisionKeyMessage(env: NodeJS.ProcessEnv = process.env): string {
  const forced = env[FORCE_ENV]?.trim();
  const credentialText = (provider: (typeof VISION_PROVIDERS)[number]) =>
    provider.credentials.map((parts) => parts.join(" + ")).join(" or ");
  if (forced) {
    const provider = candidates(env)[0];
    if (!provider) {
      const ids = VISION_PROVIDERS.map((p) => p.id).join(", ");
      return `${FORCE_ENV}=${forced} is not a vision provider (use one of: ${ids})`;
    }
    return `${FORCE_ENV}=${provider.id} needs ${credentialText(provider)}`;
  }
  return `no vision key set (${VISION_PROVIDERS.map(credentialText).join(", or ")})`;
}

/** Says, once per key, when a key the selection uses came from a project `.env`. */
export async function noteVisionKeys(selection: VisionSelection, use: string): Promise<void> {
  for (const name of selection.credentialNames) await noteProjectProviderKey(name, use);
}

/**
 * Builds the client for `selection`. `feature` names the command in the message shown when
 * `@google/genai` has to be installed first.
 */
export async function createVisionClient(
  selection: VisionSelection,
  feature: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<VisionClient> {
  switch (selection.id) {
    case "openrouter":
    case "deepinfra": {
      const keyName = selection.id === "openrouter" ? "OPENROUTER_API_KEY" : "DEEPINFRA_API_KEY";
      const apiKey = env[keyName];
      if (!apiKey) return { ok: false, problem: `${keyName} is not set.` };
      const { openAICompatibleCaptionOne, OPENROUTER_ENDPOINT, DEEPINFRA_ENDPOINT } =
        await import("./openaiCompatible.js");
      const endpoint = selection.id === "openrouter" ? OPENROUTER_ENDPOINT : DEEPINFRA_ENDPOINT;
      return {
        ok: true,
        captionOne: openAICompatibleCaptionOne(endpoint, apiKey, selection.model),
      };
    }
    case "vertex":
    case "gemini": {
      const { googleVisionClient } = await import("./google.js");
      return googleVisionClient(selection.id, selection.model, feature, env);
    }
  }
}
