import { open } from "node:fs/promises";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { RemoteError, TooLargeError } from "./errors.js";
import { isIgnoredPath, isSafeRelativePath } from "./denylist.js";
import type { ProjectToken, RemoteFile } from "./types.js";

const DROPBOX_HOSTS = {
  api: "https://api.dropboxapi.com/2",
  content: "https://content.dropboxapi.com/2",
};

const MAX_THROTTLED = 10;
const SESSION_OVER = 64 * 1024 * 1024;
const CHUNK = 16 * 1024 * 1024;
const MAX_DOWNLOAD_BYTES = 4 * 1024 ** 3;

export interface TokenProvider {
  get(): Promise<string>;
  renew(): Promise<string>;
}

export interface RemoteDeps {
  fetchImpl: typeof fetch;
  signal?: AbortSignal;
  tokens: TokenProvider;
  root: string;
  wait: (ms: number) => Promise<void>;
  hosts?: typeof DROPBOX_HOSTS;
}

export interface UploadResult {
  rev: string;
  hash: string;
  size: number;
}

export function tokenProvider(
  mint: () => Promise<ProjectToken>,
  first?: ProjectToken,
): TokenProvider {
  let current: Promise<string> | null = first ? Promise.resolve(first.access_token) : null;
  const fresh = (): Promise<string> => {
    const next = mint().then((token) => token.access_token);
    current = next;
    next.catch(() => {
      if (current === next) current = null;
    });
    return next;
  };
  return { get: () => current ?? fresh(), renew: fresh };
}

const headerArg = (arg: unknown): string =>
  JSON.stringify(arg).replace(
    /[\u007f-￿]/g,
    (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );

interface RefusalBody {
  error_summary?: string;
  error?: { retry_after?: number };
}

async function refusalOf(reply: Response): Promise<{ error: RemoteError; retryAfter: number }> {
  const text = await reply.text().catch(() => "");
  let body: RefusalBody | null = null;
  try {
    body = JSON.parse(text) as RefusalBody;
  } catch {
    body = null;
  }
  const header = Number(reply.headers.get("retry-after"));
  const after = Number(body?.error?.retry_after ?? header);
  return {
    error: new RemoteError(reply.status, body?.error_summary ?? "refused"),
    retryAfter: Number.isFinite(after) && after > 0 ? after : 1,
  };
}

export function createRemote(deps: RemoteDeps) {
  const hosts = deps.hosts ?? DROPBOX_HOSTS;
  const root = deps.root.replace(/\/+$/, "");
  const remotePath = (rel: string): string => `${root}/${rel}`;

  async function send(
    url: string,
    headers: Record<string, string>,
    body: () => BodyInit | null,
  ): Promise<Response> {
    let renewed = false;
    let throttled = 0;
    let bearer = await deps.tokens.get();
    for (;;) {
      deps.signal?.throwIfAborted();
      const reply = await deps.fetchImpl(url, {
        method: "POST",
        headers: { ...headers, authorization: `Bearer ${bearer}` },
        body: body(),
        redirect: "error",
        ...(deps.signal ? { signal: deps.signal } : {}),
      });
      if (reply.ok) return reply;
      const { error, retryAfter } = await refusalOf(reply);
      if (reply.status === 401 && !renewed) {
        renewed = true;
        bearer = await deps.tokens.renew();
      } else if (reply.status === 429 && ++throttled <= MAX_THROTTLED) {
        await deps.wait(retryAfter * 1000);
      } else throw error;
    }
  }

  const rpc = async (route: string, arg: unknown): Promise<any> =>
    (
      await send(`${hosts.api}/${route}`, { "content-type": "application/json" }, () =>
        JSON.stringify(arg ?? null),
      )
    ).json();

  const content = async (route: string, arg: unknown, bytes: Uint8Array): Promise<any> =>
    (
      await send(
        `${hosts.content}/${route}`,
        { "dropbox-api-arg": headerArg(arg), "content-type": "application/octet-stream" },
        () => bytes as BodyInit,
      )
    ).json();

  const relativeOf = (entry: { path_lower?: string; path_display?: string }): string | null => {
    const lower = entry.path_lower ?? "";
    const prefix = `${root.toLowerCase()}/`;
    if (!lower.startsWith(prefix) || !entry.path_display) return null;
    return entry.path_display.slice(prefix.length);
  };

  // fallow-ignore-next-line complexity
  async function list(): Promise<Map<string, RemoteFile>> {
    const files = new Map<string, RemoteFile>();
    let page = await rpc("files/list_folder", { path: root, recursive: true });
    for (;;) {
      deps.signal?.throwIfAborted();
      for (const entry of page.entries ?? []) {
        if (entry[".tag"] !== "file") continue;
        const rel = relativeOf(entry);
        if (!rel || !isSafeRelativePath(rel) || isIgnoredPath(rel)) continue;
        files.set(rel, { rev: entry.rev, hash: entry.content_hash ?? "", size: entry.size ?? 0 });
      }
      if (!page.has_more) return files;
      page = await rpc("files/list_folder/continue", { cursor: page.cursor });
    }
  }

  async function folderId(): Promise<string | null> {
    try {
      const meta = await rpc("files/get_metadata", { path: root });
      const id = meta?.sharing_info?.shared_folder_id ?? meta?.shared_folder_id;
      return typeof id === "string" ? id : null;
    } catch {
      return null;
    }
  }

  async function download(rel: string, dest: string): Promise<{ hash: string; size: number }> {
    const reply = await send(
      `${hosts.content}/files/download`,
      { "dropbox-api-arg": headerArg({ path: remotePath(rel) }) },
      () => null,
    );
    const meta = JSON.parse(reply.headers.get("dropbox-api-result") ?? "{}");
    if (Number(meta.size) > MAX_DOWNLOAD_BYTES) {
      await reply.body?.cancel().catch(() => undefined);
      throw new TooLargeError(rel);
    }
    const file = await open(dest, "wx", 0o644);
    await pipeline(
      reply.body ? Readable.fromWeb(reply.body as never) : Readable.from([]),
      file.createWriteStream(),
    );
    return { hash: String(meta.content_hash ?? ""), size: Number(meta.size ?? 0) };
  }

  async function upload(
    rel: string,
    local: string,
    size: number,
    rev: string | null,
  ): Promise<UploadResult> {
    const mode = rev ? { ".tag": "update", update: rev } : { ".tag": "add" };
    const commit = { path: remotePath(rel), mode, mute: true };
    const handle = await open(local, "r");
    try {
      const meta =
        size <= SESSION_OVER
          ? await content("files/upload", commit, await handle.readFile())
          : await uploadInSessions(handle, size, commit);
      return { rev: meta.rev, hash: meta.content_hash ?? "", size: meta.size ?? size };
    } finally {
      await handle.close();
    }
  }

  async function uploadInSessions(
    handle: Awaited<ReturnType<typeof open>>,
    size: number,
    commit: object,
  ): Promise<any> {
    const started = await content("files/upload_session/start", { close: false }, new Uint8Array());
    let offset = 0;
    while (size - offset > CHUNK) {
      deps.signal?.throwIfAborted();
      const block = Buffer.alloc(CHUNK);
      await handle.read(block, 0, CHUNK, offset);
      await content(
        "files/upload_session/append_v2",
        { cursor: { session_id: started.session_id, offset }, close: false },
        block,
      );
      offset += CHUNK;
    }
    deps.signal?.throwIfAborted();
    const tail = Buffer.alloc(size - offset);
    await handle.read(tail, 0, tail.length, offset);
    return content(
      "files/upload_session/finish",
      { cursor: { session_id: started.session_id, offset }, commit },
      tail,
    );
  }

  const remove = (rel: string, rev: string): Promise<unknown> =>
    rpc("files/delete_v2", { path: remotePath(rel), parent_rev: rev });

  return { list, folderId, download, upload, remove };
}

export type Remote = ReturnType<typeof createRemote>;
