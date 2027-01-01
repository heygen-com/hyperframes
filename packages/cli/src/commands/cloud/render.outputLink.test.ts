import { runCommand } from "citty";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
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
  renameSync,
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
let calls: string[];
let onVideo: (() => void) | undefined;

// A cloud API that takes the upload, finishes the render at once and serves the video bytes.
async function startCloud(): Promise<void> {
  let baseUrl = "";
  calls = [];
  onVideo = undefined;
  server = createServer((request, response) => {
    request.resume();
    request.on("end", () => {
      const path = request.url ?? "";
      calls.push(path);
      if (path === "/video") onVideo?.();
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

it.each(["index.html", "clip.mp4"])("keeps %s and refuses before upload", async (file) => {
  const page = join(dir, "index.html");
  writeFileSync(
    page,
    readFileSync(page, "utf8").replace("</body>", '<video src="clip.mp4"></video></body>'),
  );
  writeFileSync(join(dir, "clip.mp4"), "source bytes");
  const output = join(dir, file);
  const before = readFileSync(output);
  const result = await runCommand(render, {
    rawArgs: [dir, "--poll-interval", "1", "--output", output],
  }).catch((error: unknown) => error);
  expect(readFileSync(output)).toEqual(before);
  expect(calls).toEqual([]);
  expect(result).toBeInstanceOf(Error);
});

it.each(["before upload", "during download", "decomposed name"])(
  "keeps a video loaded by a script %s",
  async (when) => {
    const page = join(dir, "index.html");
    const name = when === "decomposed name" ? "cafe\u0301.mp4" : "clip.mp4";
    const output = join(dir, name);
    const script = `<video id="v"></video><script>document.getElementById("v").src="${name}"</script>`;
    const edit = () => {
      writeFileSync(page, readFileSync(page, "utf8").replace("</body>", script + "</body>"));
      writeFileSync(output, "source");
    };
    if (when === "during download") onVideo = edit;
    else edit();
    const result = await runCommand(render, {
      rawArgs: [dir, "--poll-interval", "1", "--output", output],
    }).catch((error: unknown) => error);
    expect(readFileSync(output, "utf8")).toBe("source");
    if (when === "during download") expect(calls).toContain("/video");
    else expect(calls).toEqual([]);
    expect(result).toBeInstanceOf(Error);
  },
);

it("keeps a clip moved into the download path and returns the finished render id", async () => {
  const page = join(dir, "index.html");
  const clip = join(dir, "clip.mp4");
  const output = join(dir, "out.mp4");
  writeFileSync(
    page,
    readFileSync(page, "utf8").replace("</body>", '<video src="clip.mp4"></video></body>'),
  );
  writeFileSync(clip, "original");
  onVideo = () => renameSync(clip, output);
  const result = await runCommand(render, {
    rawArgs: [dir, "--json", "--poll-interval", "1", "--output", output],
  }).catch((error: unknown) => error);
  expect(calls).toContain("/video");
  expect(readFileSync(output, "utf8")).toBe("original");
  expect(result).toMatchObject({ details: { render_id: RENDER_ID } });
});

it("resolves the variables path like the reader when replacing an unrelated film", async () => {
  writeFileSync(join(dir, "values.json"), "{}");
  const output = join(dir, "out.mp4");
  writeFileSync(output, "previous");
  await runCommand(render, {
    rawArgs: [
      dir,
      "--poll-interval",
      "1",
      "--variables-file",
      "missing/../values.json",
      "--output",
      output,
    ],
  });
  expect(readFileSync(output, "utf8")).toBe("rendered-video");
});

it("keeps a newly referenced clip when the download is about to replace it", async () => {
  const page = join(dir, "index.html");
  const output = join(dir, "clip.mp4");
  onVideo = () => {
    writeFileSync(output, "new source");
    writeFileSync(
      page,
      readFileSync(page, "utf8").replace("</body>", '<video src="clip.mp4"></video></body>'),
    );
  };
  const result = await runCommand(render, {
    rawArgs: [dir, "--poll-interval", "1", "--output", output],
  }).catch((error: unknown) => error);
  expect(calls).toContain("/video");
  expect(readFileSync(output, "utf8")).toBe("new source");
  expect(result).toBeInstanceOf(Error);
});

it("keeps a picture used only by the selected composition", async () => {
  const page = readFileSync(join(dir, "index.html"), "utf8");
  writeFileSync(
    join(dir, "alternate.html"),
    page.replace("</body>", '<img src="logo.png"></body>'),
  );
  const output = join(dir, "logo.png");
  writeFileSync(output, "original");
  const result = await runCommand(render, {
    rawArgs: [dir, "--composition", "alternate.html", "--poll-interval", "1", "--output", output],
  }).catch((error: unknown) => error);
  expect(readFileSync(output, "utf8")).toBe("original");
  expect(calls).toEqual([]);
  expect(result).toBeInstanceOf(Error);
});

it("keeps the default download path when the page uses it as an input", async () => {
  const name = `renders/${RENDER_ID}.mp4`;
  const page = join(dir, "index.html");
  writeFileSync(
    page,
    readFileSync(page, "utf8").replace("</body>", `<video src="${name}"></video></body>`),
  );
  writeFileSync(join(dir, name), "original");
  const result = await runCommand(render, { rawArgs: [dir, "--poll-interval", "1"] }).catch(
    (error: unknown) => error,
  );
  expect(readFileSync(join(dir, name), "utf8")).toBe("original");
  expect(calls.length).toBeGreaterThan(0);
  expect(calls).not.toContain("/video");
  expect(result).toBeInstanceOf(Error);
});

it("does not reserve a download destination with --no-wait", async () => {
  const page = join(dir, "index.html");
  const before = readFileSync(page);
  await runCommand(render, { rawArgs: [dir, "--no-wait", "--output", page] });
  expect(readFileSync(page)).toEqual(before);
  expect(calls.length).toBeGreaterThan(0);
  expect(calls).not.toContain("/video");
});

it.each(["hyperframes.json", ".hyperframesignore"])("protects the project's %s", async (file) => {
  const output = join(dir, file);
  const content = file.endsWith(".json") ? "{}" : "*.mov";
  writeFileSync(output, content);
  const result = await runCommand(render, {
    rawArgs: [dir, "--poll-interval", "1", "--output", output],
  }).catch((error: unknown) => error);
  expect(readFileSync(output, "utf8")).toBe(content);
  expect(calls).toEqual([]);
  expect(result).toBeInstanceOf(Error);
});

it.each(["default", "submitted", "edited"])("protects the %s media variable", async (kind) => {
  const page = join(dir, "index.html");
  const source = readFileSync(page, "utf8")
    .replace(
      'data-composition-id="main"',
      `data-composition-id="main" data-composition-variables='[{"id":"clip","type":"string","default":"default.mp4"}]'`,
    )
    .replace("</body>", '<video data-var-src="clip" src="other.mp4"></video></body>');
  writeFileSync(page, source);
  const values = join(dir, "values.json");
  writeFileSync(values, JSON.stringify({ clip: "submitted.mp4" }));
  for (const name of ["other", "submitted", "default", "edited"])
    writeFileSync(join(dir, name + ".mp4"), name);
  const output = join(dir, kind + ".mp4");
  onVideo = () => writeFileSync(values, JSON.stringify({ clip: "edited.mp4" }));
  const result = await runCommand(render, {
    rawArgs: [dir, "--poll-interval", "1", "--variables-file", values, "--output", output],
  }).catch((error: unknown) => error);
  expect(readFileSync(output, "utf8")).toBe(kind);
  if (kind === "edited") expect(calls).toContain("/video");
  else expect(calls).toEqual([]);
  expect(result).toBeInstanceOf(Error);
});

it.skipIf(process.platform !== "linux")(
  "reads a variables pipe only once",
  async () => {
    const cli = fileURLToPath(new URL("../../cli.ts", import.meta.url));
    const output = join(dir, "result.mp4");
    const variables = join(outside, "variables.json");
    const run = promisify(execFile);
    await run("mkfifo", [variables]);
    const writer = run("tee", [variables], { timeout: 15000 });
    writer.child.stdin!.end("{}");
    const command = run(
      "bun",
      [
        "run",
        cli,
        "cloud",
        "render",
        dir,
        "--variables-file",
        variables,
        "--output",
        output,
        "--poll-interval",
        "1",
      ],
      {
        env: {
          ...process.env,
          CI: "1",
          HOME: outside,
          HYPERFRAMES_NO_UPDATE_CHECK: "1",
          HYPERFRAMES_NO_TELEMETRY: "1",
        },
        timeout: 15000,
      },
    );
    const jobs = [writer, command];
    try {
      await Promise.all(jobs);
    } catch (error) {
      // Either side can be blocked opening the pipe when its peer fails.
      for (const job of jobs) job.child.kill();
      await Promise.allSettled(jobs);
      throw error;
    }
    expect(readFileSync(output, "utf8")).toBe("rendered-video");
  },
  20000,
);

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
