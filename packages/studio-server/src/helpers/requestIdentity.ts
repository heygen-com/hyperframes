// The one answer to "is this write same origin" for the CLI server and the studio API. The Host checks here are a DNS-rebinding mitigation for browsers, not access control: a browser cannot forge Host, a local client can set it freely.
import { hostname, networkInterfaces } from "node:os";

export function isLoopbackHost(host: string | undefined): boolean {
  if (!host) return false;
  const bracketed = /^\[([^\]]+)\]/.exec(host);
  const hostname = (bracketed ? bracketed[1] : host.split(":")[0])?.toLowerCase() ?? "";
  if (hostname === "localhost" || hostname === "::1" || hostname === "0:0:0:0:0:0:0:1") return true;
  return /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(hostname);
}

function hostnameOf(host: string | undefined): string {
  if (!host) return "";
  const bracketed = /^\[([^\]]+)\]/.exec(host);
  return (bracketed ? bracketed[1] : host.split(":")[0])?.toLowerCase() ?? "";
}

// Names this machine answers to on a wildcard bind: interface addresses, its own hostname, the .local mDNS form, and short forms of each.
function localNames(): Set<string> {
  const names = new Set<string>();
  try {
    for (const entries of Object.values(networkInterfaces())) {
      for (const entry of entries ?? []) names.add(entry.address.toLowerCase());
    }
    const self = hostname().toLowerCase();
    if (self !== "") {
      names.add(self);
      names.add(`${self}.local`);
      const short = self.split(".")[0];
      if (short !== undefined && short !== "") {
        names.add(short);
        names.add(`${short}.local`);
      }
    }
  } catch {
    /* fail closed */
  }
  return names;
}

function hostMatchesBind(host: string | undefined, bind: string): boolean {
  const requested = hostnameOf(host);
  if (requested === "") return false;
  const bound = bind.toLowerCase();
  if (requested === bound) return true;
  return bound === "0.0.0.0" || bound === "::" || bound === "*"
    ? localNames().has(requested)
    : false;
}

// Extra hosts (Codespaces, tunnels) the preview server and studio API accept, comma separated.
export const PREVIEW_ALLOWED_HOSTS_ENV = "HYPERFRAMES_PREVIEW_ALLOWED_HOSTS";

export function previewAllowedHostsFromEnv(
  env: { [key: string]: string | undefined } = process.env,
): string[] {
  return (env[PREVIEW_ALLOWED_HOSTS_ENV] ?? "")
    .split(",")
    .map((host) => host.trim())
    .filter((host) => host !== "");
}

// The first forwarded host wins: it is the name the browser used.
export function requestHost(headers: {
  host?: string;
  forwardedHost?: string;
}): string | undefined {
  return firstForwarded(headers.forwardedHost) ?? headers.host;
}

// A loopback Host always passes. Any other Host passes only when the bind (HYPERFRAMES_PREVIEW_HOST) names it, or is a wildcard and the Host is a local name.
export function identityAllowed(host: string | undefined): boolean {
  if (isLoopbackHost(host)) return true;
  const bind = (process.env["HYPERFRAMES_PREVIEW_HOST"] ?? "").trim();
  if (bind === "" || isLoopbackHost(bind)) return false;
  return hostMatchesBind(host, bind);
}

function inAllowedHosts(host: string, allowedHosts: readonly string[] | undefined): boolean {
  if (!allowedHosts) return false;
  const name = hostnameOf(host);
  return name !== "" && allowedHosts.some((allowed) => hostnameOf(allowed) === name);
}

function hostAllowed(host: string, allowedHosts: readonly string[] | undefined): boolean {
  return identityAllowed(host) || inAllowedHosts(host, allowedHosts);
}

// Reads included. Only Host counts: a page can set X-Forwarded-Host, and a read has no Origin to check.
export function hostHeaderAllowed(
  host: string | undefined,
  allowedHosts?: readonly string[],
): boolean {
  return host !== undefined && host !== "" && hostAllowed(host, allowedHosts);
}

export function wildcardBindHostAllowed(
  host: string | undefined,
  allowedHosts?: readonly string[],
): boolean {
  if (host === undefined || host === "") return false;
  return (
    isLoopbackHost(host) || hostMatchesBind(host, "0.0.0.0") || inAllowedHosts(host, allowedHosts)
  );
}

export const PAGE_DESTS: ReadonlySet<string> = new Set([
  "document",
  "iframe",
  "frame",
  "embed",
  "object",
  "fencedframe",
]);

function refererNamesHost(referer: string | undefined, host: string): boolean {
  if (!referer) return false;
  try {
    return new URL(referer).host.toLowerCase() === host.toLowerCase();
  } catch {
    return false;
  }
}

export function requestFromAnotherSite(headers: {
  fetchSite?: string;
  host?: string;
  referer?: string;
}): boolean {
  const site = headers.fetchSite;
  if (site !== undefined) return site === "cross-site" || site === "same-site";
  const { host } = headers;
  if (!host || isLoopbackHost(host)) return false;
  return !refererNamesHost(headers.referer, host);
}

export function fileLoadFromAnotherSite(headers: {
  fetchSite?: string;
  fetchDest?: string;
  host?: string;
  referer?: string;
}): boolean {
  const { fetchSite, fetchDest, host } = headers;
  if (fetchSite !== "cross-site" && fetchSite !== "same-site") return false;
  if (fetchDest === undefined || PAGE_DESTS.has(fetchDest)) return false;
  return !host || !refererNamesHost(headers.referer, host);
}

const EMBED_DESTS: ReadonlySet<string> = new Set(["embed", "object"]);

export function embeddedLoadFromAnotherSite(headers: {
  fetchSite?: string;
  fetchDest?: string;
  host?: string;
  referer?: string;
}): boolean {
  const { fetchSite, fetchDest, host } = headers;
  if (fetchSite !== "cross-site" && fetchSite !== "same-site") return false;
  if (fetchDest === undefined || !EMBED_DESTS.has(fetchDest)) return false;
  return !host || !refererNamesHost(headers.referer, host);
}

export function unlabelledFileLoadFromAnotherSite(headers: {
  fetchSite?: string;
  host?: string;
  referer?: string;
}): boolean {
  return headers.fetchSite === undefined && requestFromAnotherSite(headers);
}

export function namesPage(contentType: string | null | undefined): boolean {
  if (!contentType || contentType.includes(",")) return false;
  return contentType.split(";")[0]?.trim().toLowerCase() === "text/html";
}

export function carriesFileNotPage(res: Response): boolean {
  return res.ok && !namesPage(res.headers.get("content-type"));
}

export function dropUnsent(res: Response): void {
  void res.body?.cancel().catch(() => undefined);
}

export function proxyWorkFromAnotherSite(headers: {
  fetchSite?: string;
  host?: string;
  referer?: string;
}): boolean {
  const site = headers.fetchSite;
  if (site !== undefined) return site !== "same-origin" && site !== "none";
  return !headers.host || !refererNamesHost(headers.referer, headers.host);
}

export function urlHost(url: string): string | undefined {
  try {
    return new URL(url).host || undefined;
  } catch {
    return undefined;
  }
}

export function urlScheme(url: string): string | undefined {
  try {
    return new URL(url).protocol.replace(/:$/, "") || undefined;
  } catch {
    return undefined;
  }
}

export const siteHeadersOf = (request: Request) => ({
  fetchSite: request.headers.get("sec-fetch-site") ?? undefined,
  host: request.headers.get("host") ?? urlHost(request.url),
  referer: request.headers.get("referer") ?? undefined,
});

export function documentFromAnotherSite(headers: {
  fetchSite?: string;
  host?: string;
  referer?: string;
}): boolean {
  if (headers.fetchSite !== undefined || !headers.host) return requestFromAnotherSite(headers);
  return !refererNamesHost(headers.referer, headers.host);
}

export function firstForwarded(value: string | undefined): string | undefined {
  const first = value?.split(",")[0]?.trim();
  return first === "" ? undefined : first;
}

function originMatches(origin: string, host: string, proto: string | undefined): boolean {
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  if (proto !== undefined && parsed.protocol !== `${proto}:`) return false;
  return parsed.host.toLowerCase() === host.toLowerCase();
}

// proto is the scheme on the request URL the caller saw. The forwarded pair wins when a proxy supplies it: that is the origin the browser actually used. With no scheme known, an http or https origin passes.
export function sameOriginPost(headers: {
  host?: string;
  origin?: string;
  fetchSite?: string;
  proto?: string;
  forwardedProto?: string;
  forwardedHost?: string;
  allowedHosts?: readonly string[];
}): boolean {
  const host = firstForwarded(headers.forwardedHost) ?? headers.host;
  if (!host || !hostAllowed(host, headers.allowedHosts)) return false;
  if (headers.fetchSite && headers.fetchSite !== "same-origin") return false;
  if (headers.origin === undefined) return true;
  const proto = firstForwarded(headers.forwardedProto) ?? headers.proto;
  return originMatches(headers.origin, host, proto);
}
