import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const AGENT_PROVIDERS = ["openrouter", "nvidia", "custom"] as const;

export type AgentProvider = (typeof AGENT_PROVIDERS)[number];

export interface AgentSettings {
  provider: AgentProvider;
  model: string;
  /** Used only when provider is custom. Known providers ignore this. */
  baseUrl: string;
  apiKey: string;
}

export interface PublicAgentSettings {
  provider: AgentProvider;
  model: string;
  baseUrl: string;
  hasKey: boolean;
  configured: boolean;
}

/** Same directory as the CLI config (`HYPERFRAMES_CONFIG_DIR` or `~/.hyperframes`). */
export function defaultAgentSettingsPath(): string {
  const root = process.env["HYPERFRAMES_CONFIG_DIR"] || join(homedir(), ".hyperframes");
  return join(root, "agent-settings.json");
}

const OPENROUTER_BASE = "https://openrouter.ai/api/v1";
const NVIDIA_BASE = "https://integrate.api.nvidia.com/v1";

const EMPTY_SETTINGS: AgentSettings = {
  provider: "openrouter",
  model: "",
  baseUrl: "",
  apiKey: "",
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isProvider(value: unknown): value is AgentProvider {
  return value === "openrouter" || value === "nvidia" || value === "custom";
}

function providerBaseUrl(provider: Exclude<AgentProvider, "custom">): string {
  return provider === "openrouter" ? OPENROUTER_BASE : NVIDIA_BASE;
}

export function toPublicSettings(
  settings: AgentSettings,
  configured: boolean,
): PublicAgentSettings {
  return {
    provider: settings.provider,
    model: settings.model,
    baseUrl: settings.provider === "custom" ? settings.baseUrl : providerBaseUrl(settings.provider),
    hasKey: settings.apiKey.length > 0,
    configured,
  };
}

export async function readAgentSettings(path: string): Promise<AgentSettings | null> {
  let raw: string;
  try {
    raw = await readFile(path, "utf8");
  } catch (error) {
    if (isRecord(error) && error.code === "ENOENT") return null;
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(parsed) || !isProvider(parsed.provider)) return null;
  return {
    provider: parsed.provider,
    model: typeof parsed.model === "string" ? parsed.model.slice(0, 200) : "",
    baseUrl: typeof parsed.baseUrl === "string" ? parsed.baseUrl.slice(0, 300) : "",
    apiKey: typeof parsed.apiKey === "string" ? parsed.apiKey : "",
  };
}

export async function writeAgentSettings(path: string, settings: AgentSettings): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const next = `${path}.tmp`;
  const body = `${JSON.stringify({
    provider: settings.provider,
    model: settings.model,
    baseUrl: settings.baseUrl,
    apiKey: settings.apiKey,
  })}\n`;
  await writeFile(next, body, { mode: 0o600 });
  await rename(next, path);
  await chmod(path, 0o600);
}

export function mergeAgentSettings(
  current: AgentSettings | null,
  patch: unknown,
): { ok: true; settings: AgentSettings } | { ok: false; error: string } {
  if (!isRecord(patch) || !isProvider(patch.provider)) {
    return { ok: false, error: "Choose OpenRouter, NVIDIA, or a custom endpoint." };
  }
  const model = typeof patch.model === "string" ? patch.model.trim().slice(0, 200) : "";
  const baseUrl = typeof patch.baseUrl === "string" ? patch.baseUrl.trim().slice(0, 300) : "";
  const previous = current ?? EMPTY_SETTINGS;
  let apiKey = previous.apiKey;
  if ("apiKey" in patch) {
    if (typeof patch.apiKey !== "string") return { ok: false, error: "The API key must be text." };
    apiKey = patch.apiKey;
  }
  if (patch.provider === "custom") {
    const endpoint = publicHttpsEndpoint(baseUrl);
    if (!endpoint.ok) return endpoint;
  }
  return { ok: true, settings: { provider: patch.provider, model, baseUrl, apiKey } };
}

export function resolveChatEndpoint(
  settings: AgentSettings,
): { ok: true; url: string } | { ok: false; error: string } {
  if (settings.provider === "custom") return publicHttpsEndpoint(settings.baseUrl);
  return { ok: true, url: providerBaseUrl(settings.provider) };
}

/** A custom endpoint the proxy may call: public https, no userinfo, no local or private host. */
export function publicHttpsEndpoint(
  value: string,
): { ok: true; url: string } | { ok: false; error: string } {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return { ok: false, error: "The custom endpoint must be a public https URL." };
  }
  if (parsed.protocol !== "https:") {
    return { ok: false, error: "The custom endpoint must be a public https URL." };
  }
  if (parsed.username !== "" || parsed.password !== "") {
    return { ok: false, error: "The custom endpoint must be a public https URL." };
  }
  if (blockedHost(parsed.hostname)) {
    return { ok: false, error: "The custom endpoint must be a public https URL." };
  }
  const path = parsed.pathname.replace(/\/+$/, "");
  return { ok: true, url: `${parsed.origin}${path}` };
}

const BLOCKED_HOSTS = new Set([
  "",
  "localhost",
  "0.0.0.0",
  "::",
  "::1",
  "metadata.google.internal",
]);

const PRIVATE_V4: ReadonlyArray<{ a: number; from: number; to: number }> = [
  { a: 0, from: 0, to: 255 },
  { a: 10, from: 0, to: 255 },
  { a: 127, from: 0, to: 255 },
  { a: 169, from: 254, to: 254 },
  { a: 172, from: 16, to: 31 },
  { a: 192, from: 168, to: 168 },
  { a: 100, from: 64, to: 127 },
];

function blockedHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (BLOCKED_HOSTS.has(host) || host.endsWith(".localhost") || host.endsWith(".local"))
    return true;
  return blockedAddress(host);
}

function blockedAddress(host: string): boolean {
  const mapped = mappedIPv4(host);
  if (mapped) return privateIPv4(mapped.a, mapped.b);
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!v4) return blockedIPv6(host);
  const parts = [v4[1], v4[2], v4[3], v4[4]].map((part) => Number(part));
  const [a, b] = parts;
  if (a === undefined || b === undefined || parts.some((part) => part > 255)) return true;
  return privateIPv4(a, b);
}

function privateIPv4(a: number, b: number): boolean {
  return PRIVATE_V4.some((range) => a === range.a && b >= range.from && b <= range.to);
}

/** `::ffff:7f00:1` is the canonical form of `::ffff:127.0.0.1`. */
function mappedIPv4(host: string): { a: number; b: number } | null {
  const match = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/i.exec(host);
  if (!match?.[1] || !match[2]) return null;
  const hi = Number.parseInt(match[1], 16);
  return { a: hi >> 8, b: hi & 0xff };
}

function blockedIPv6(host: string): boolean {
  if (!host.includes(":")) return false;
  const head = host.split(":")[0] ?? "";
  return head.startsWith("fc") || head.startsWith("fd") || head === "fe80";
}
