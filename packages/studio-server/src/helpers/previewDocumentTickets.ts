import { randomBytes } from "node:crypto";

export const PREVIEW_DOCUMENT_PARAM = "hf-doc";
const TICKET_TTL_MS = 60_000;

const token = () => randomBytes(32).toString("base64url");

interface TicketEntry {
  secret: string;
  until: number;
  project: string;
  path: string | undefined;
}

/** One ticket per sealed preview write; the first page asked for with it, and no other, carries its secret. */
export function createPreviewDocumentTickets(now = () => Date.now()) {
  const open = new Map<string, TicketEntry>();
  const mint = (project: string, path?: string) => {
    for (const [ticket, entry] of open) if (entry.until < now()) open.delete(ticket);
    const ticket = token();
    const secret = token();
    open.set(ticket, { secret, until: now() + TICKET_TTL_MS, project, path });
    return { ticket, secret };
  };
  const spend = (ticket: string, project: string, path: string): string | null => {
    const entry = open.get(ticket);
    open.delete(ticket);
    if (!entry || entry.until < now() || entry.project !== project) return null;
    return entry.path === undefined || entry.path === path ? entry.secret : null;
  };
  return { mint, spend };
}

// A browser sends no Sec-Fetch headers to a plain-http LAN address; Accept tells a page from a read there.
export function frameDocumentLoad(headers: Headers): boolean {
  const dest = headers.get("sec-fetch-dest");
  return dest === null ? !!headers.get("accept")?.includes("text/html") : dest === "iframe";
}

// Studio's own frame load is same-origin; a plain-http LAN address sends no Sec-Fetch-Site to tell by.
export function loadAskedByStudio(headers: Headers): boolean {
  const site = headers.get("sec-fetch-site");
  return site === null || site === "same-origin";
}
