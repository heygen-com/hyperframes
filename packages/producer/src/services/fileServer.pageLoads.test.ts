import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createFileServer, type FileServerHandle } from "./fileServer.js";

interface Answer {
  status: number;
  type: string | undefined;
  body: string;
}

function get(port: number, path: string, headers: Record<string, string> = {}): Promise<Answer> {
  return new Promise((resolveAnswer, rejectAnswer) => {
    const req = request({ hostname: "127.0.0.1", port, path, headers }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => (body += chunk));
      res.on("end", () =>
        resolveAnswer({ status: res.statusCode ?? 0, type: res.headers["content-type"], body }),
      );
    });
    req.on("error", rejectAnswer);
    req.end();
  });
}

const from = (site: string, dest: string) => ({ "sec-fetch-site": site, "sec-fetch-dest": dest });
const REFUSED = { status: 404, type: "text/plain; charset=utf-8", body: "Not found" };

describe("createFileServer page loads", () => {
  let projectDir: string;
  let server: FileServerHandle | undefined;

  afterEach(() => {
    server?.close();
    server = undefined;
    rmSync(projectDir, { recursive: true, force: true });
  });

  async function serve(options: { fileNamesInErrors?: boolean } = {}): Promise<number> {
    projectDir = mkdtempSync(join(tmpdir(), "hf-producer-page-loads-"));
    writeFileSync(join(projectDir, "index.html"), "<!doctype html><html><body>page</body></html>");
    writeFileSync(join(projectDir, "style.css"), "body{}");
    server = await createFileServer({
      projectDir,
      preHeadScripts: [],
      headScripts: [],
      ...options,
    });
    return server.port;
  }

  // fails without the fix: these were answered with the page, like the capture browser's own load.
  it.each<Record<string, string>>([
    from("cross-site", "document"),
    from("same-site", "document"),
    from("cross-site", "iframe"),
    from("cross-site", "embed"),
    { "sec-fetch-site": "cross-site" },
    { referer: "http://elsewhere.example/" },
    { origin: "http://elsewhere.example" },
  ])("refuses a page load started by another origin: %j", async (headers) => {
    const port = await serve();
    expect(await get(port, "/index.html", headers)).toEqual(REFUSED);
  });

  // The companion to the refusals above: a reader that sends none of these headers, such as this
  // process reading its own page, must keep getting the page.
  it.each<Record<string, string>>([
    {},
    from("none", "document"),
    from("same-origin", "document"),
    from("same-origin", "iframe"),
    { referer: "own" },
  ])(
    "serves the page to its own origin and to a reader that names no origin: %j",
    async (headers) => {
      const port = await serve();
      const own = "referer" in headers ? { referer: `http://127.0.0.1:${port}/` } : undefined;
      const answer = await get(port, "/index.html", { ...headers, ...own });
      expect(answer.status).toBe(200);
      expect(answer.body).toContain("page");
    },
  );

  it.each<Record<string, string>>([
    from("cross-site", "style"),
    from("same-site", "empty"),
    { referer: "http://elsewhere.example/" },
  ])("leaves a file that is not a page as it was: %j", async (headers) => {
    const port = await serve();
    expect((await get(port, "/style.css", headers)).status).toBe(200);
  });

  // fails without the fix: a refusal left no line in the render log.
  it("logs one line for each refusal, with the path and never the query", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      const port = await serve();
      await get(port, "/index.html?x=SECRET", from("cross-site", "document"));
      await get(port, "/index.html?code=SECRET&state=s");
      await get(port, "/index.html", from("none", "document"));
      expect(warn.mock.calls.map(([line]) => line)).toEqual([
        "[FileServer] Refused /index.html: page load started by another origin",
        "[FileServer] Refused /index.html: the query carries sign-in return parameters",
      ]);
    } finally {
      warn.mockRestore();
    }
  });

  // fails without the fix: a refusal named the page whatever the host asked.
  it.each(["/index.html", "/index%0Aother.html"])(
    "logs a refusal of %s without the path when file names are off",
    async (path) => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
      try {
        const port = await serve({ fileNamesInErrors: false });
        await get(port, path, from("cross-site", "document"));
        expect(warn.mock.calls).toEqual([
          ["[FileServer] Refused a project file: page load started by another origin"],
        ]);
      } finally {
        warn.mockRestore();
      }
    },
  );
});
