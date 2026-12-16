import { randomBytes } from "node:crypto";
import {
  closeSync,
  mkdtempSync,
  mkdirSync,
  openSync,
  rmSync,
  truncateSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, onTestFinished } from "vitest";
import { offloadHeavyMedia, type Reencoder } from "./offload.js";
import { stagePublishFiles } from "../utils/publishProject.js";

const cliEntry = resolve(fileURLToPath(import.meta.url), "..", "..", "cli.ts");
const MiB = 1024 * 1024;
const PNG_HEAD = Buffer.from([0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10]);

function makeOverLimitProject(extraHtml = ""): string {
  const dir = mkdtempSync(join(tmpdir(), "hf-size-before-upload-"));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  // hero.png is offloadable (<img src>); raw/stay.mov is mentioned in a comment so it stays in the zip.
  writeFileSync(
    join(dir, "index.html"),
    `<!doctype html><!-- raw/stay.mov --><html><body><div data-composition-id="main" data-width="1920" data-height="1080"><img src="hero.png">${extraHtml}</div></body></html>`,
    "utf-8",
  );
  writeFileSync(
    join(dir, "hero.png"),
    Buffer.concat([PNG_HEAD, Buffer.alloc(6 * MiB - PNG_HEAD.length, 1)]),
  );
  mkdirSync(join(dir, "raw"));
  writeFileSync(join(dir, "raw", "stay.mov"), "");
  truncateSync(join(dir, "raw", "stay.mov"), 210 * MiB);
  return dir;
}

describe("cloud render size check before upload", () => {
  it("runs beforeUpload against the projected archive before uploading or encoding any media", async () => {
    const dir = makeOverLimitProject('<video src="take.mkv"></video>');
    writeFileSync(join(dir, "take.mkv"), Buffer.alloc(6 * MiB, 2));
    const fileMap = stagePublishFiles(dir, 5 * MiB);
    const uploads: string[] = [];
    const reencodes: string[] = [];
    const seenProjected: string[][] = [];
    const reencoder: Reencoder = {
      choose: async () => "video",
      hasVideo: async () => true,
      run: async (sourcePath) => {
        reencodes.push(sourcePath);
        return { bytes: Buffer.from("encoded"), filename: "take.mp4", contentType: "video/mp4" };
      },
    };

    await expect(
      offloadHeavyMedia(dir, fileMap, {
        apiBaseUrl: "https://api.example.test",
        cachePath: join(dir, "cache.json"),
        zipBudgetBytes: 190 * MiB,
        reencoder,
        upload: async (file) => {
          uploads.push(file.filename);
          return { asset_id: "asst_1", url: `https://assets.example.test/${file.filename}` };
        },
        beforeUpload: (projected) => {
          seenProjected.push([...projected.keys()].sort());
          throw new Error("archive over limit");
        },
      }),
    ).rejects.toThrow("archive over limit");

    expect(uploads).toEqual([]);
    expect(reencodes).toEqual([]);
    // hero.png and take.mkv would be offloaded, while raw/stay.mov stays in the projected archive.
    expect(seenProjected).toEqual([["index.html", "raw/stay.mov"]]);
  });

  it("uploads normally when beforeUpload passes", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-size-before-upload-ok-"));
    onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(
      join(dir, "index.html"),
      `<!doctype html><html><body><div data-composition-id="main" data-width="1920" data-height="1080"><img src="hero.png"></div></body></html>`,
      "utf-8",
    );
    writeFileSync(
      join(dir, "hero.png"),
      Buffer.concat([PNG_HEAD, Buffer.alloc(6 * MiB - PNG_HEAD.length, 1)]),
    );
    const fileMap = stagePublishFiles(dir, 5 * MiB);
    const events: string[] = [];

    const offloaded = await offloadHeavyMedia(dir, fileMap, {
      apiBaseUrl: "https://api.example.test",
      cachePath: join(dir, "cache.json"),
      zipBudgetBytes: 1 * MiB,
      beforeUpload: () => void events.push("beforeUpload"),
      upload: async (file) => {
        events.push(`upload:${file.filename}`);
        return { asset_id: "asst_1", url: "https://assets.example.test/hero.png" };
      },
    });

    expect(events).toEqual(["beforeUpload", "upload:hero.png"]);
    expect(offloaded.map((entry) => entry.path)).toEqual(["hero.png"]);
    expect(fileMap.has("hero.png")).toBe(false);
  });

  it("refuses an over-limit project before making any upload HTTP call", async () => {
    const { result, requests } = await renderJson(makeOverLimitProject());

    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Project too large for cloud render");
    expect(result.stderr).toContain("raw/stay.mov");
    expect(result.stderr).not.toContain("Media upload failed");
    expect(requests).toEqual([]);
    const { error } = JSON.parse(result.stdout);
    expect(error.details.size_basis).toBe("staged_media");
    expect(error.hint).toContain("The large files kept on disk alone come to");
  }, 60_000);

  it.each([
    ["moves out", ""],
    ["moves out and stays in the zip", "<!-- hero.png -->"],
  ])(
    "labels a dry run's size as an estimate when media %s",
    async (_name, extraHtml) => {
      const dir = makeOverLimitProject(extraHtml);
      const stay = openSync(join(dir, "raw", "stay.mov"), "w");
      for (let written = 0; written < 186 * MiB; written += 2 * MiB)
        writeSync(stay, randomBytes(2 * MiB));
      closeSync(stay);

      const { result, requests } = await renderJson(dir, ["--dry-run"]);

      expect(requests).toEqual([]);
      expect(result.status).toBe(0);
      const { archive } = JSON.parse(result.stdout);
      expect(archive.offloaded_media.map((item: { path: string }) => item.path)).toEqual([
        "hero.png",
      ]);
      expect(archive.size_basis).toBe("projected_zip");
    },
    60_000,
  );

  it.each([
    ["projected_zip", "media to move, checked before moving it", "The zip would be"],
    ["zip", "nothing to move, checked on the final zip", "The zip is"],
  ])(
    "labels a built zip over the limit %s (%s)",
    async (basis, _checked, words) => {
      const dir = makeOverLimitProject();
      if (basis === "zip") {
        rmSync(join(dir, "hero.png"));
        writeFileSync(join(dir, "index.html"), "<!doctype html><!-- raw/stay.mov --><html></html>");
      }
      const stay = openSync(join(dir, "raw", "stay.mov"), "w");
      for (let written = 0; written < 200 * MiB; written += 8 * MiB)
        writeSync(stay, randomBytes(8 * MiB));
      closeSync(stay);

      const { result, requests } = await renderJson(dir);

      expect(requests).toEqual([]);
      const { error } = JSON.parse(result.stdout);
      expect(error.code).toBe("archive_too_large");
      expect(error.details.size_basis).toBe(basis);
      expect(error.details.size_bytes).toBeGreaterThan(200 * MiB);
      expect(error.hint).toContain(words);
      expect(error.hint).toContain("Largest files left to upload:");
    },
    60_000,
  );
});

/** `cloud render --json` of `dir` against a local API that records every request it gets. */
async function renderJson(dir: string, extra: string[] = []) {
  const requests: string[] = [];
  const server = createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    res.writeHead(500).end("should not be called");
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  onTestFinished(() => void server.close());
  const { port } = server.address() as { port: number };

  // Run without blocking this process, so the recorder above can take a request while the CLI runs.
  const child = spawn("bun", ["run", cliEntry, "cloud", "render", dir, "--json", ...extra], {
    timeout: 30_000,
    env: {
      ...process.env,
      CI: "1",
      HEYGEN_API_KEY: "test_key",
      HEYGEN_API_URL: `http://127.0.0.1:${port}`,
      // Every HeyGen address the CLI reads, so one inherited from a shell can't take a request past the recorder.
      HEYGEN_API_BASE: `http://127.0.0.1:${port}`,
      HYPERFRAMES_PUBLISHED_PROJECTS_API_URL: `http://127.0.0.1:${port}`,
      HYPERFRAMES_NO_UPDATE_CHECK: "1",
      HOME: dir,
    },
  });
  const out = { stdout: "", stderr: "" };
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => (out.stdout += chunk));
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => (out.stderr += chunk));
  const [status] = (await once(child, "close")) as [number | null];
  return { result: { status, ...out }, requests };
}
