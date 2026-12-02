import { buildProjectApiPath } from "../../utils/projectRouting";
import { studioApiFetch } from "../../utils/studioApiFetch";

export const PREVIEW_PATH = /^(\/api\/projects\/[^/?#]+)\/preview(?:\/~[\w-]{43})?(?=[/?#]|$)/;

export const FRAME_TOKEN_DEADLINE_MS = 5_000;

function fetchStudioJson(path: string): Promise<Record<string, unknown> | null> {
  const abort = new AbortController();
  const deadline = setTimeout(() => abort.abort(), FRAME_TOKEN_DEADLINE_MS);
  const expired = new Promise<null>((done) =>
    abort.signal.addEventListener("abort", () => done(null)),
  );
  const lookup = studioApiFetch(path, { signal: abort.signal })
    .then((res) => (res.ok ? res.json() : null))
    .catch(() => null);
  return Promise.race([lookup, expired]).finally(() => clearTimeout(deadline));
}

export async function fetchFrameToken(frameTokenPath: string): Promise<string | null> {
  const body = await fetchStudioJson(frameTokenPath);
  return typeof body?.token === "string" ? body.token : null;
}

export interface DocumentTicket {
  ticket: string;
  secret: string;
}

export async function fetchDocumentTicket(src: string): Promise<DocumentTicket | null> {
  const { pathname } = new URL(src, window.location.origin);
  const project = PREVIEW_PATH.exec(pathname)?.[1];
  const body = project ? await fetchStudioJson(`${project}/preview-ticket`) : null;
  const { ticket, secret } = body ?? {};
  return typeof ticket === "string" && typeof secret === "string" ? { ticket, secret } : null;
}

export function underDocumentTicket(src: string, ticket: DocumentTicket | null): string {
  if (!ticket) return src;
  const url = new URL(src, window.location.origin);
  url.searchParams.set("hf-doc", ticket.ticket);
  return url.pathname + url.search + url.hash;
}

export function previewWithoutFrameToken(href: string): string {
  if (!URL.canParse(href)) return href.replace(PREVIEW_PATH, "$1/preview");
  const url = new URL(href);
  if (url.origin !== window.location.origin) return href;
  url.pathname = url.pathname.replace(PREVIEW_PATH, "$1/preview");
  return url.href;
}

let primed: { projectId: string; token: string } | null = null;

export function primeFrameToken(next: { projectId: string; token: string } | null): void {
  primed = next;
}

export async function underCurrentFrameToken(src: string): Promise<string> {
  const project = PREVIEW_PATH.exec(src)?.[1];
  if (!project) return src;
  const token = await fetchFrameToken(`${project}/frame-token`);
  return token ? src.replace(PREVIEW_PATH, `$1/preview/~${token}`) : src;
}

/** The preview path under its project's frame token, where an opaque frame's own loads are let through. */
export async function previewUnderFrameToken(
  src: string,
  onStale?: (fresh: string) => void,
): Promise<string> {
  const project = PREVIEW_PATH.exec(src)?.[1];
  if (!project) return src;
  const given = primed && buildProjectApiPath(primed.projectId) === project ? primed.token : null;
  primed = null;
  if (given === null) return underCurrentFrameToken(src);
  const under = src.replace(PREVIEW_PATH, `$1/preview/~${given}`);
  void underCurrentFrameToken(under).then((current) => {
    if (current !== under) onStale?.(current);
  });
  return under;
}
