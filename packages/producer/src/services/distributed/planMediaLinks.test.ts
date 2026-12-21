import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { buildLocalExecutionPlan, plan } from "./plan.js";
import { materializePlanV2Target, planV2 } from "./planV2.js";

const CLIP = Buffer.from("not decoded: no element on the page plays it");
const PAGE = `<!doctype html><html><head><meta charset="utf-8"></head><body>
  <div data-composition-id="root" data-no-timeline data-width="160" data-height="120" data-duration="0.2">
    <p>media link fixture</p>
  </div></body></html>`;
const CONFIG = { fps: 30, width: 160, height: 120, format: "png-sequence" } as const;

const made: string[] = [];
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function project(files: Record<string, string | Buffer>): { root: string; projectDir: string } {
  const root = mkdtempSync(join(tmpdir(), "hf-plan-media-"));
  made.push(root);
  const projectDir = join(root, "project");
  for (const [path, bytes] of Object.entries({ "index.html": PAGE, ...files })) {
    mkdirSync(dirname(join(projectDir, path)), { recursive: true });
    writeFileSync(join(projectDir, path), bytes);
  }
  return { root, projectDir };
}

const inode = (path: string) => statSync(path, { bigint: true }).ino;
const sha = (path: string) => createHash("sha256").update(readFileSync(path)).digest("hex");

async function planAndUnpack(root: string, projectDir: string): Promise<string> {
  await planV2(projectDir, CONFIG, join(root, "v2"));
  const chunkDir = join(root, "chunk");
  materializePlanV2Target(join(root, "v2"), { role: "chunk", chunkIndex: 0 }, chunkDir);
  return join(chunkDir, "compiled");
}

describe("project media in a v2 plan", () => {
  // fails without the fix: the plan and the chunk each held their own copy of every clip.
  it("keeps one inode for a clip across the project, the plan and a chunk", async () => {
    const { root, projectDir } = project({ "media/clip.MP4": CLIP });
    const compiled = await planAndUnpack(root, projectDir);
    expect(inode(join(compiled, "media/clip.MP4"))).toBe(inode(join(projectDir, "media/clip.MP4")));
  });

  // Guards the user's files: a page, style, script or data file that shared an inode could be rewritten by a render.
  it("gives every other kind its own copy", async () => {
    const paths = ["style.css", "main.js", "captions.ts", "data.json", "logo.svg", "font.woff2"];
    const { root, projectDir } = project(Object.fromEntries(paths.map((path) => [path, path])));
    const compiled = await planAndUnpack(root, projectDir);
    for (const path of [...paths, "index.html"]) {
      expect(inode(join(compiled, path))).not.toBe(inode(join(projectDir, path)));
      expect(statSync(join(projectDir, path)).nlink).toBe(1);
    }
  });

  // Guards the render: a volume without links, a refused link or a file at its link limit must not fail it.
  it.each(["EXDEV", "EPERM", "EMLINK", "EIO"])(
    "copies a clip when linking fails with %s",
    async (code) => {
      const { root, projectDir } = project({ "clip.mp4": CLIP });
      const realLink = fs.linkSync;
      const link = spyOn(fs, "linkSync").mockImplementation((from, to) => {
        if (String(to).endsWith("clip.mp4")) throw Object.assign(new Error(code), { code });
        realLink(from, to);
      });
      try {
        const compiled = await planAndUnpack(root, projectDir);
        expect(link.mock.calls.filter(([, to]) => String(to).endsWith("clip.mp4"))).toHaveLength(2);
        expect(readFileSync(join(compiled, "clip.mp4"))).toEqual(CLIP);
        expect(statSync(join(projectDir, "clip.mp4")).nlink).toBe(1);
      } finally {
        link.mockRestore();
      }
    },
  );

  // Guards the user's files: the plan's own ffmpeg overwrites frames in this folder in place.
  it("copies media in a project folder that has the name of one the plan writes", async () => {
    const path = "__hyperframes_video_frames/v1/frame_00001.jpg";
    const { root, projectDir } = project({ [path]: "the user's picture" });
    await buildLocalExecutionPlan(projectDir, CONFIG, join(root, "plan"), {
      linkProjectMedia: true,
    });
    const planned = join(root, "plan", "video-frames/v1/frame_00001.jpg");
    expect(inode(planned)).not.toBe(inode(join(projectDir, path)));
  });

  it("links the file a symlinked clip points at, never the symlink", async () => {
    const { root, projectDir } = project({ "raw/take.mp4": CLIP });
    fs.symlinkSync(join(projectDir, "raw/take.mp4"), join(projectDir, "clip.mp4"));
    const compiled = await planAndUnpack(root, projectDir);
    expect(fs.lstatSync(join(compiled, "clip.mp4")).isSymbolicLink()).toBe(false);
    expect(inode(join(compiled, "clip.mp4"))).toBe(inode(join(projectDir, "raw/take.mp4")));
  });

  it("still leaves out skipped folders and links that lead outside the project", async () => {
    const { root, projectDir } = project({ "output/old.mp4": CLIP });
    writeFileSync(join(root, "outside.mp4"), CLIP);
    fs.symlinkSync(join(root, "outside.mp4"), join(projectDir, "outside.mp4"));
    const compiled = await planAndUnpack(root, projectDir);
    expect(fs.existsSync(join(compiled, "output"))).toBe(false);
    expect(fs.existsSync(join(compiled, "outside.mp4"))).toBe(false);
  });

  // Guards the gap links open: a clip edited in place after the plan must stop the chunk, not render as the new bytes.
  it("refuses a clip that was edited in place after the plan", async () => {
    const { root, projectDir } = project({ "clip.mp4": CLIP });
    await planV2(projectDir, CONFIG, join(root, "v2"));
    writeFileSync(join(projectDir, "clip.mp4"), Buffer.alloc(CLIP.length, 1));
    expect(() =>
      materializePlanV2Target(
        join(root, "v2"),
        { role: "chunk", chunkIndex: 0 },
        join(root, "chunk"),
      ),
    ).toThrow("artifact hash mismatch");
  });

  it("leaves v1 plans with their own copy, which nothing checks later", async () => {
    const { root, projectDir } = project({ "clip.mp4": CLIP });
    await plan(projectDir, CONFIG, join(root, "v1"));
    expect(sha(join(root, "v1", "compiled/clip.mp4"))).toBe(sha(join(projectDir, "clip.mp4")));
    expect(statSync(join(projectDir, "clip.mp4")).nlink).toBe(1);
  });
});
