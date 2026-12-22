import type { GoogleGenAIOptions } from "@google/genai";
import { loadOptionalPackage, type OptionalPackageModules } from "../../utils/optionalPackages.js";
import type { CaptionOne, VisionClient } from "./index.js";
import { runBoundedVisionRequest } from "./request.js";

const GOOGLE_TOKEN_URIS = new Set([
  "https://oauth2.googleapis.com/token",
  "https://accounts.google.com/o/oauth2/token",
]);
const CREDENTIAL_SOURCE_FIELDS = [
  "credential_source",
  "service_account_impersonation_url",
  "source_credentials",
  "executable",
];

// Only a plain service-account key is accepted. Other credential types (external_account,
// impersonated_service_account) make Google's auth library read files or URLs named in the
// JSON and send the result to the token endpoint the JSON names.
function isServiceAccountKey(credentials: Record<string, unknown>): boolean {
  if (!credentials || typeof credentials !== "object" || credentials.type !== "service_account")
    return false;
  const tokenUri = credentials.token_uri;
  if (tokenUri !== undefined && !GOOGLE_TOKEN_URIS.has(String(tokenUri))) return false;
  return !CREDENTIAL_SOURCE_FIELDS.some((field) => Object.hasOwn(credentials, field));
}

function vertexCredentials(raw: string): Record<string, unknown> | string {
  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(raw) as Record<string, unknown>;
  } catch {
    return "HYPERFRAMES_VERTEX_SERVICE_ACCOUNT is not valid JSON; skipped vision captioning.";
  }
  return isServiceAccountKey(parsed)
    ? parsed
    : "HYPERFRAMES_VERTEX_SERVICE_ACCOUNT is not a service-account key; skipped vision captioning.";
}

type VertexAuthClient = NonNullable<
  NonNullable<GoogleGenAIOptions["googleAuthOptions"]>["authClient"]
>;

// Visible ASCII only: a token is sent as a header value, so no whitespace or line breaks.
const BEARER_TOKEN = /^[\x21-\x7e]+$/;

// A caller that mints a short-lived token passes it instead of a key file. Google's auth library
// asks a supplied client only for request headers, so the token is used as given and never refreshed.
function vertexAccessTokenAuth(token: string): { authClient: VertexAuthClient } | string {
  if (!BEARER_TOKEN.test(token)) {
    return "HYPERFRAMES_VERTEX_ACCESS_TOKEN is not an access token; skipped vision captioning.";
  }
  const client = {
    getRequestHeaders: async () => new Headers({ authorization: `Bearer ${token}` }),
  };
  return { authClient: client as unknown as VertexAuthClient };
}

// The SDK builds the request host from the location and the request path from the model id.
// `:` stays legal inside a segment for endpoint paths in domain-scoped projects (`example.com:proj`).
const VERTEX_LOCATION = /^[a-z][a-z0-9-]*$/;
const GOOGLE_MODEL_ID = /^[A-Za-z0-9][\w.:@-]*(?:\/[A-Za-z0-9][\w.:@-]*)*$/;

function googleClientSettingsProblem(
  provider: "vertex" | "gemini",
  model: string,
  location: string,
): string | undefined {
  if (provider === "vertex" && !VERTEX_LOCATION.test(location)) {
    return "HYPERFRAMES_VERTEX_LOCATION is not a Google Cloud region; skipped vision captioning.";
  }
  if (!GOOGLE_MODEL_ID.test(model)) {
    const variable =
      provider === "vertex" ? "HYPERFRAMES_VERTEX_MODEL" : "HYPERFRAMES_GEMINI_MODEL";
    return `${variable} is not a model id; skipped vision captioning.`;
  }
  return undefined;
}

type GoogleGenAIClass = OptionalPackageModules["@google/genai"]["GoogleGenAI"];

function vertexClient(
  GoogleGenAI: GoogleGenAIClass,
  location: string,
  env: NodeJS.ProcessEnv,
): InstanceType<GoogleGenAIClass> | string {
  const project = env.HYPERFRAMES_VERTEX_PROJECT_ID;
  const accessToken = env.HYPERFRAMES_VERTEX_ACCESS_TOKEN;
  const serviceAccount = env.HYPERFRAMES_VERTEX_SERVICE_ACCOUNT;
  // The selector picked Vertex only with a project and one credential; re-narrow for TS.
  if (!project || !(accessToken || serviceAccount)) return "Vertex AI credentials are incomplete.";
  // The token wins when both are set: it is the narrower credential.
  let googleAuthOptions: { authClient: VertexAuthClient } | { credentials: object };
  if (accessToken) {
    const auth = vertexAccessTokenAuth(accessToken);
    if (typeof auth === "string") return auth;
    googleAuthOptions = auth;
  } else {
    const credentials = vertexCredentials(serviceAccount ?? "");
    if (typeof credentials === "string") return credentials;
    googleAuthOptions = { credentials };
  }
  return new GoogleGenAI({ vertexai: true, project, location, googleAuthOptions });
}

/**
 * Gemini (API key) or Vertex AI (project plus a service account or access token), both through
 * `@google/genai`. That package is installed on first use, so it loads only here, on demand.
 */
export async function googleVisionClient(
  provider: "vertex" | "gemini",
  model: string,
  feature: string,
  env: NodeJS.ProcessEnv,
): Promise<VisionClient> {
  const location = env.HYPERFRAMES_VERTEX_LOCATION || "us-central1";
  const settingsProblem = googleClientSettingsProblem(provider, model, location);
  if (settingsProblem) return { ok: false, problem: settingsProblem };

  let GoogleGenAI: GoogleGenAIClass;
  try {
    ({ GoogleGenAI } = await loadOptionalPackage("@google/genai", feature));
  } catch (err) {
    return { ok: false, problem: `Skipped vision captioning: ${(err as Error).message}` };
  }

  let ai: InstanceType<GoogleGenAIClass>;
  if (provider === "vertex") {
    const client = vertexClient(GoogleGenAI, location, env);
    if (typeof client === "string") return { ok: false, problem: client };
    ai = client;
  } else {
    const apiKey = env.GEMINI_API_KEY || env.GOOGLE_API_KEY;
    if (!apiKey) return { ok: false, problem: "GEMINI_API_KEY or GOOGLE_API_KEY is not set." };
    ai = new GoogleGenAI({ apiKey });
  }

  const captionOne: CaptionOne = async ({ mimeType, base64, prompt, maxTokens, timeoutMs }) => {
    const response = await runBoundedVisionRequest(
      (signal) =>
        ai.models.generateContent({
          model,
          contents: [
            {
              role: "user",
              parts: [{ inlineData: { mimeType, data: base64 } }, { text: prompt }],
            },
          ],
          config: {
            maxOutputTokens: maxTokens,
            // Thinking tokens are drawn from maxOutputTokens, so the model can spend the
            // whole budget and return a successful request with no caption text.
            thinkingConfig: { thinkingBudget: 0 },
            abortSignal: signal,
            httpOptions: { timeout: timeoutMs },
          },
        }),
      timeoutMs,
    );
    return response.text?.trim() || "";
  };
  return { ok: true, captionOne };
}
