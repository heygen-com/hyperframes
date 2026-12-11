import { loadLimitMs } from "@hyperframes/player/load-limit";
import { buildProjectApiPath } from "../../utils/projectRouting";
import { studioApiFetch } from "../../utils/studioApiFetch";
import { retryStudioSave } from "../../utils/studioSaveDiagnostics";

export const PREVIEW_PATH = /^(\/api\/projects\/[^/?#]+)\/preview(?:\/~[\w-]{43})?(?=[/?#]|$)/;

// A sealed player adds its frame only once these reads answer, each within its own deadline.
let readsInFlight = 0;
export const frameReadsInFlight = () => readsInFlight > 0;

const minted = (value: unknown): value is string =>
  typeof value === "string" && /^[\w-]{43}$/.test(value);

function readUntilDeadline<T>(
  path: string,
  pick: (body: unknown) => T | null,
  signal?: AbortSignal,
): Promise<T | null> {
  const abort = new AbortController();
  const stop = () => abort.abort();
  const deadline = setTimeout(stop, loadLimitMs());
  signal?.addEventListener("abort", stop, { once: true });
  if (signal?.aborted) stop();
  const expired = new Promise<null>((done) =>
    abort.signal.addEventListener("abort", () => done(null)),
  );
  const read = async () => {
    const res = await studioApiFetch(path, { signal: abort.signal });
    const found = res.ok ? pick(await res.json()) : null;
    if (found === null)
      throw new Error(`${path} answered ${res.status} without what it is read for`);
    return found;
  };
  const lookup = retryStudioSave(read, {
    retries: Infinity,
    signal: abort.signal,
    shouldRetry: () => true,
  }).catch(() => null);
  readsInFlight += 1;
  return Promise.race([lookup, expired]).finally(() => {
    readsInFlight -= 1;
    clearTimeout(deadline);
    signal?.removeEventListener("abort", stop);
  });
}

const pickFrameToken = (body: unknown): string | null => {
  const token = (body as { token?: unknown } | null)?.token;
  return minted(token) ? token : null;
};

export interface DocumentTicket {
  ticket: string;
  secret: string;
}

const pickDocumentTicket = (body: unknown): DocumentTicket | null => {
  const { ticket, secret } = (body ?? {}) as Partial<Record<keyof DocumentTicket, unknown>>;
  return minted(ticket) && minted(secret) ? { ticket, secret } : null;
};

function projectOfPreview(src: string): string | undefined {
  return PREVIEW_PATH.exec(new URL(src, window.location.origin).pathname)?.[1];
}

export const documentTicketMissing = (src: string, ticket: DocumentTicket | null) =>
  ticket === null && projectOfPreview(src) !== undefined;

export const PRIMED_TICKET_MS = 30_000;

let primedTicket: { project: string; ticket: DocumentTicket; until: number } | null = null;
const handedTickets = new Set<string>();

export async function fetchDocumentTicket(
  src: string,
  signal?: AbortSignal,
): Promise<DocumentTicket | null> {
  const project = projectOfPreview(src);
  const held = primedTicket;
  primedTicket = null;
  const given =
    held &&
    held.project === project &&
    Date.now() < held.until &&
    !handedTickets.has(held.ticket.ticket)
      ? held.ticket
      : null;
  if (!project) return null;
  if (given) {
    handedTickets.add(given.ticket);
    return given;
  }
  return readUntilDeadline(`${project}/preview-ticket`, pickDocumentTicket, signal);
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

export function primeFrameToken(
  next: { projectId: string; token: string; ticket?: DocumentTicket } | null,
): void {
  primed = next && { projectId: next.projectId, token: next.token };
  const ticket = next?.ticket ? pickDocumentTicket(next.ticket) : null;
  primedTicket =
    next && ticket
      ? {
          project: buildProjectApiPath(next.projectId),
          ticket,
          until: Date.now() + PRIMED_TICKET_MS,
        }
      : null;
}

function underToken(src: string, path: string, token: string | null): string | null {
  if (token) return src.replace(PREVIEW_PATH, `$1/preview/~${token}`);
  return path.includes("/~") ? src : null;
}

export async function underCurrentFrameToken(
  src: string,
  signal?: AbortSignal,
): Promise<string | null> {
  const [path, project] = PREVIEW_PATH.exec(src) ?? [];
  if (!path || !project) return src;
  return underToken(
    src,
    path,
    await readUntilDeadline(`${project}/frame-token`, pickFrameToken, signal),
  );
}

/** The preview path under its project's frame token, where an opaque frame's own loads are let through. */
export async function previewUnderFrameToken(
  src: string,
  onStale?: (fresh: string) => void,
  signal?: AbortSignal,
): Promise<string | null> {
  const [path, project] = PREVIEW_PATH.exec(src) ?? [];
  if (!path || !project) return src;
  const given =
    primed && buildProjectApiPath(primed.projectId) === project && minted(primed.token)
      ? primed.token
      : null;
  primed = null;
  const under = underToken(src, path, given);
  if (under === null) return underCurrentFrameToken(src, signal);
  void underCurrentFrameToken(under, signal).then((current) => {
    if (current && current !== under) onStale?.(current);
  });
  return under;
}
