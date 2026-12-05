import { buildProjectApiPath } from "../../utils/projectRouting";
import { studioApiFetch } from "../../utils/studioApiFetch";
import { retryStudioSave } from "../../utils/studioSaveDiagnostics";

export const PREVIEW_PATH = /^(\/api\/projects\/[^/?#]+)\/preview(?:\/~[\w-]{43})?(?=[/?#]|$)/;

export const FRAME_TOKEN_DEADLINE_MS = 5_000;

function fetchStudioJson(
  path: string,
  { untilDeadline = false } = {},
): Promise<Record<string, unknown> | null> {
  const abort = new AbortController();
  const { signal } = abort;
  const deadline = setTimeout(() => abort.abort(), FRAME_TOKEN_DEADLINE_MS);
  const expired = new Promise<null>((done) => signal.addEventListener("abort", () => done(null)));
  const read = async () => {
    const res = await studioApiFetch(path, { signal });
    if (!res.ok) throw new Error(`${path} answered ${res.status}`);
    return res.json();
  };
  const lookup = (
    untilDeadline
      ? retryStudioSave(read, { retries: Infinity, signal, shouldRetry: () => true })
      : read()
  ).catch(() => null);
  return Promise.race([lookup, expired]).finally(() => clearTimeout(deadline));
}

/** Asked again until it answers or the deadline passes. */
async function fetchFrameToken(frameTokenPath: string): Promise<string | null> {
  const body = await fetchStudioJson(frameTokenPath, { untilDeadline: true });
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

/** Null when no token came: a sealed frame never loads token-less. A path already under a token keeps it. */
export async function underCurrentFrameToken(src: string): Promise<string | null> {
  const [path, project] = PREVIEW_PATH.exec(src) ?? [];
  if (!path || !project) return src;
  const token = await fetchFrameToken(`${project}/frame-token`);
  if (token) return src.replace(PREVIEW_PATH, `$1/preview/~${token}`);
  return path.includes("/~") ? src : null;
}

/** The preview path under its project's frame token, where an opaque frame's own loads are let through. */
export async function previewUnderFrameToken(
  src: string,
  onStale?: (fresh: string) => void,
): Promise<string | null> {
  const project = PREVIEW_PATH.exec(src)?.[1];
  if (!project) return src;
  const given = primed && buildProjectApiPath(primed.projectId) === project ? primed.token : null;
  primed = null;
  if (given === null) return underCurrentFrameToken(src);
  const under = src.replace(PREVIEW_PATH, `$1/preview/~${given}`);
  void underCurrentFrameToken(under).then((current) => {
    if (current && current !== under) onStale?.(current);
  });
  return under;
}
