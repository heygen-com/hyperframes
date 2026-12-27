import { runCommand } from "citty";
import { once } from "node:events";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import render from "./render.js";
import { consumeCommandResult } from "../../utils/commandResult.js";

const RENDER_ID = "hfr_link_test";

let base: string;
let dir: string;
let outside: string;
let server: Server;

// A cloud API that takes the upload, finishes the render at once and serves the video bytes.
async function startCloud(): Promise<void> {
  let baseUrl = "";
  server = createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      const path = request.url ?? "";
      response.setHeader("content-type", "application/json");
      if (path === "/v3/assets/direct-uploads") {
        const data = { asset_id: "asst", upload_url: `${baseUrl}/upload`, upload_headers: {} };
        return response.end(JSON.stringify({ data }));
      }
      if (path === "/upload") return response.end("{}");
      if (path.endsWith("/complete")) {
        return response.end(JSON.stringify({ data: { asset_id: "asst", url: `${baseUrl}/zip` } }));
      }
      if (path === "/video") return response.end("rendered-video");
      if (request.method === "POST") {
        response.statusCode = 202;
        return response.end(JSON.stringify({ data: { render_id: RENDER_ID } }));
      }
      const data = {
        render_id: RENDER_ID,
        status: "completed",
        format: "mp4",
        video_url: `${baseUrl}/video`,
      };
      response.end(JSON.stringify({ data }));
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Expected a TCP listener");
  baseUrl = `http://127.0.0.1:${address.port}`;
  vi.stubEnv("HEYGEN_API_URL", baseUrl);
}

beforeEach(async () => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "hf-cloud-render-link-")));
  dir = join(base, "project");
  outside = join(base, "outside");
  mkdirSync(join(dir, "renders"), { recursive: true });
  mkdirSync(outside);
  writeFileSync(
    join(dir, "index.html"),
    `<!doctype html><html><body><div data-composition-id="main" data-width="1920" data-height="1080" data-duration="1"></div></body></html>`,
  );
  vi.stubEnv("HEYGEN_API_KEY", "fixture-key");
  vi.spyOn(process, "cwd").mockReturnValue(dir);
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  await startCloud();
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  consumeCommandResult();
  rmSync(base, { recursive: true, force: true });
});

const OUTPUTS = [
  ["an -o name", "out.mp4", ["--output", "out.mp4"]],
  ["the default renders/<id> name", `renders/${RENDER_ID}.mp4`, []],
] as const;

const LINKS = [
  [
    "a relative link to an existing file",
    "existing",
    (rel: string) => `${"../".repeat(rel.split("/").length)}outside/victim`,
  ],
  ["an absolute link to an existing file", "existing", () => join(base, "outside", "victim")],
  ["a dangling link", "missing", () => join(base, "outside", "victim")],
  [
    "a relative dangling link",
    "missing",
    (rel: string) => `${"../".repeat(rel.split("/").length)}outside/victim`,
  ],
] as const;

// Links need admin rights or developer mode on Windows.
describe.skipIf(process.platform === "win32")("cloud render with a link at the output name", () => {
  for (const [outputLabel, rel, args] of OUTPUTS) {
    for (const [linkLabel, target, linkTo] of LINKS) {
      // fails without the fix: the download followed the link and replaced or created its target
      it(`replaces ${linkLabel} at ${outputLabel} and leaves its target alone`, async () => {
        const victim = join(outside, "victim");
        if (target === "existing") writeFileSync(victim, "keep me");
        const output = join(dir, rel);
        symlinkSync(linkTo(rel), output);

        await runCommand(render, { rawArgs: [dir, "--poll-interval", "1", ...args] });

        if (target === "existing") expect(readFileSync(victim, "utf8")).toBe("keep me");
        else expect(existsSync(victim)).toBe(false);
        expect(readdirSync(outside)).toEqual(target === "existing" ? ["victim"] : []);
        // O_NOFOLLOW fails on a link, so the checks and the read all see the same regular file.
        const fd = openSync(output, constants.O_RDONLY | constants.O_NOFOLLOW);
        try {
          expect(fstatSync(fd).isFile()).toBe(true);
          expect(readFileSync(fd, "utf8")).toBe("rendered-video");
        } finally {
          closeSync(fd);
        }
      });
    }
  }
});
