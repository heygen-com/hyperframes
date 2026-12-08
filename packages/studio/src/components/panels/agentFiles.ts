import { studioApiFetch } from "../../utils/studioApiFetch";
import { studioWriteHeaders } from "../../utils/studioFileVersion";
import type { AgentFileClient } from "./agentChatLoop";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function readJson(response: Response): Promise<Record<string, unknown> | null> {
  const payload: unknown = await response.json().catch(() => null);
  return isRecord(payload) ? payload : null;
}

function fileUrl(projectId: string, path: string): string {
  return `/api/projects/${encodeURIComponent(projectId)}/files/${encodeURIComponent(path)}`;
}

async function writeProjectText(
  projectId: string,
  path: string,
  content: string,
): Promise<{ ok: true } | { ok: false; error: string; currentContent?: string }> {
  const current = await studioApiFetch(`${fileUrl(projectId, path)}?optional=1`);
  const payload = await readJson(current);
  if (!current.ok || !payload) return { ok: false, error: `Could not read ${path} before saving.` };
  const headers = writeHeaders(payload);
  if (!headers) return { ok: false, error: `Could not read the version of ${path}.` };
  const response = await studioApiFetch(fileUrl(projectId, path), {
    method: "PUT",
    headers,
    body: content,
  });
  if (response.status === 409) return conflictResult(response);
  if (!response.ok) return { ok: false, error: `Could not save ${path}.` };
  return { ok: true };
}

function writeHeaders(payload: Record<string, unknown>): Record<string, string> | null {
  const missing = payload.missing === true || typeof payload.content !== "string";
  const version = typeof payload.version === "string" ? payload.version : null;
  const headers: Record<string, string> = {
    "Content-Type": "text/plain",
    ...studioWriteHeaders(),
  };
  if (missing) headers["If-None-Match"] = "*";
  else if (version) headers["If-Match"] = version;
  else return null;
  return headers;
}

async function conflictResult(
  response: Response,
): Promise<{ ok: false; error: string; currentContent?: string }> {
  const conflict = await readJson(response);
  const currentContent =
    conflict && typeof conflict.currentContent === "string" ? conflict.currentContent : undefined;
  return {
    ok: false,
    error: "The file changed before this write. Read it again and edit that version.",
    ...(currentContent !== undefined ? { currentContent } : {}),
  };
}

/** Reads and writes through the same etag-guarded file routes the editor uses. */
export function createAgentFileClient(projectId: string): AgentFileClient {
  return {
    async list() {
      const response = await studioApiFetch(`/api/projects/${encodeURIComponent(projectId)}`);
      const payload = await readJson(response);
      if (!response.ok || !payload || !Array.isArray(payload.files)) {
        throw new Error("Could not list project files.");
      }
      return payload.files.filter((file): file is string => typeof file === "string");
    },
    async read(path) {
      const response = await studioApiFetch(`${fileUrl(projectId, path)}?optional=1`);
      const payload = await readJson(response);
      if (!response.ok || !payload) throw new Error(`Could not read ${path}.`);
      if (payload.missing === true || typeof payload.content !== "string") {
        return { content: "", missing: true };
      }
      return { content: payload.content, missing: false };
    },
    write(path, content) {
      return writeProjectText(projectId, path, content);
    },
  };
}
