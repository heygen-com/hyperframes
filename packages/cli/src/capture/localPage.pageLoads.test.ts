import { afterEach, describe, expect, it } from "vitest";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  resolveLocalCaptureTarget,
  startLocalPageServer,
  type LocalPageServer,
} from "./localPage.js";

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

describe("startLocalPageServer page loads", () => {
  let projectDir: string;
  let server: LocalPageServer | undefined;

  afterEach(async () => {
    await server?.close();
    server = undefined;
    rmSync(projectDir, { recursive: true, force: true });
  });

  async function serve(): Promise<number> {
    projectDir = mkdtempSync(join(tmpdir(), "hf-capture-page-loads-"));
    writeFileSync(join(projectDir, "index.html"), "<!doctype html><html><body>page</body></html>");
    writeFileSync(join(projectDir, "style.css"), "body{}");
    server = await startLocalPageServer(resolveLocalCaptureTarget(join(projectDir, "index.html")));
    return Number(new URL(server.origin).port);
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
});
