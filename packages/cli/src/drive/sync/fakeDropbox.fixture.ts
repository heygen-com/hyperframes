import { contentHashOfBytes } from "./contentHash.js";

interface Stored {
  display: string;
  bytes: Buffer;
  rev: string;
}

export interface FakeDropbox {
  fetch: typeof fetch;
  files: Map<string, Stored>;
  calls: string[];
  put(path: string, text: string | Buffer): void;
  text(path: string): string | undefined;
  hooks: { beforeCall?: (route: string) => Response | undefined };
}

const json = (body: unknown, status = 200, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

const refuse = (status: number, summary: string): Response =>
  json({ error_summary: summary, error: { retry_after: 1 } }, status);

export function createFakeDropbox(root: string, pageSize = 2): FakeDropbox {
  const files = new Map<string, Stored>();
  const sessions = new Map<string, Buffer[]>();
  const calls: string[] = [];
  let revs = 0;
  let sessionsMade = 0;
  const hooks: FakeDropbox["hooks"] = {};

  const store = (path: string, bytes: Buffer): Stored => {
    const entry = { display: path, bytes, rev: `rev${++revs}` };
    files.set(path.toLowerCase(), entry);
    return entry;
  };
  const meta = (entry: Stored) => ({
    ".tag": "file",
    path_display: entry.display,
    path_lower: entry.display.toLowerCase(),
    rev: entry.rev,
    size: entry.bytes.length,
    content_hash: contentHashOfBytes(entry.bytes),
  });
  const page = (names: string[], from: number) => ({
    entries: names.slice(from, from + pageSize).map((key) => meta(files.get(key) as Stored)),
    has_more: from + pageSize < names.length,
    cursor: String(from + pageSize),
  });
  const listing = (): string[] =>
    [...files.keys()].filter((key) => key.startsWith(`${root.toLowerCase()}/`)).sort();

  const commit = (
    arg: { path: string; mode: { ".tag": string; update?: string } },
    bytes: Buffer,
  ) => {
    const existing = files.get(arg.path.toLowerCase());
    if (arg.mode[".tag"] === "add" && existing) return refuse(409, "path/conflict/file/..");
    if (arg.mode[".tag"] === "update" && existing?.rev !== arg.mode.update) {
      return refuse(409, "path/conflict/file/..");
    }
    return json(meta(store(arg.path, bytes)));
  };

  // fallow-ignore-next-line complexity
  const handle = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(String(input));
    const route = url.pathname.replace(/^\/2\//, "");
    calls.push(route);
    const early = hooks.beforeCall?.(route);
    if (early) return early;
    const headers = new Headers(init?.headers);
    const arg = headers.get("dropbox-api-arg");
    const parsedArg = arg ? JSON.parse(arg) : null;
    const body = init?.body;
    const raw = typeof body === "string" ? body : null;
    const bytes =
      body && typeof body !== "string" ? Buffer.from(body as Uint8Array) : Buffer.alloc(0);
    const rpc = raw ? JSON.parse(raw) : null;
    switch (route) {
      case "files/list_folder":
        return json(page(listing(), 0));
      case "files/list_folder/continue":
        return json(page(listing(), Number(rpc.cursor)));
      case "files/get_metadata":
        return json({ ".tag": "folder", sharing_info: { shared_folder_id: "sf_1" } });
      case "files/upload":
        return commit(parsedArg, bytes);
      case "files/upload_session/start": {
        const id = `s${++sessionsMade}`;
        sessions.set(id, [bytes]);
        return json({ session_id: id });
      }
      case "files/upload_session/append_v2":
        sessions.get(parsedArg.cursor.session_id)?.push(bytes);
        return json(null);
      case "files/upload_session/finish": {
        const parts = sessions.get(parsedArg.cursor.session_id) ?? [];
        return commit(parsedArg.commit, Buffer.concat([...parts, bytes]));
      }
      case "files/download": {
        const entry = files.get(String(parsedArg.path).toLowerCase());
        if (!entry) return refuse(409, "path/not_found/..");
        return new Response(new Uint8Array(entry.bytes), {
          headers: { "dropbox-api-result": JSON.stringify(meta(entry)) },
        });
      }
      case "files/delete_v2": {
        const entry = files.get(String(rpc.path).toLowerCase());
        if (!entry) return refuse(409, "path_lookup/not_found/..");
        if (rpc.parent_rev !== entry.rev) return refuse(409, "path_write/conflict/..");
        files.delete(String(rpc.path).toLowerCase());
        return json({ metadata: meta(entry) });
      }
      default:
        return refuse(400, "unknown_route");
    }
  };

  return {
    fetch: handle as typeof fetch,
    files,
    calls,
    hooks,
    put: (path, text) => void store(path, Buffer.from(text)),
    text: (path) => files.get(path.toLowerCase())?.bytes.toString("utf8"),
  };
}
