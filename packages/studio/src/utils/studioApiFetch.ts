import { projectScopedUrl } from "./previewProjects";
import { parseUrl } from "@hyperframes/core/parse-url";
import { STUDIO_API_SAME_ORIGIN_CREDENTIALS } from "../components/editor/manualEditingAvailability";

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]"]);

function studioApiCredentials(): RequestCredentials {
  if (STUDIO_API_SAME_ORIGIN_CREDENTIALS) return "same-origin";
  const host = globalThis.location?.hostname;
  return !host || LOOPBACK_HOSTS.has(host) ? "omit" : "same-origin";
}

const STUDIO_KEY_HEADER = "x-hyperframes-studio-key";

function studioKey(): string | null {
  return (
    globalThis.document
      ?.querySelector(`meta[name="${STUDIO_KEY_HEADER}"]`)
      ?.getAttribute("content") ?? null
  );
}

function sameOriginTarget(input: RequestInfo | URL): boolean {
  const origin = globalThis.location?.origin;
  if (!origin) return false;
  const href = input instanceof Request ? input.url : String(input);
  return parseUrl(href, origin)?.origin === origin;
}

function withStudioKey(input: RequestInfo | URL, init?: RequestInit): RequestInit | undefined {
  const key = studioKey();
  if (!key || !sameOriginTarget(input)) return init;
  const headers = new Headers(
    init?.headers ?? (input instanceof Request ? input.headers : undefined),
  );
  headers.set(STUDIO_KEY_HEADER, key);
  return { ...init, headers };
}

export function studioApiFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  return globalThis.fetch(typeof input === "string" ? projectScopedUrl(input) : input, {
    ...withStudioKey(input, init),
    credentials: studioApiCredentials(),
  });
}

export function fetchWithoutCredentials(input: RequestInfo | URL): Promise<Response> {
  return globalThis.fetch(typeof input === "string" ? projectScopedUrl(input) : input, {
    ...withStudioKey(input),
    credentials: "omit",
  });
}
