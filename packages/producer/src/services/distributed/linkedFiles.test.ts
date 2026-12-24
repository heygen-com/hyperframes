import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { FFMPEG, NO_FFMPEG } from "../../__test_utils__/ffmpeg.js";
import { serveFileByRange } from "../../__test_utils__/serveFileByRange.js";
import { MissingFileRequests } from "./linkedFiles.js";
import {
  isPlanV2DeferredSourceArtifact,
  materializePlanV2Target,
  type PlanV2Manifest,
  planV2WithPublisher,
} from "./planV2.js";
import { planV2BlobPath } from "./planV2Layout.js";
import type { PlanV2ArtifactPublisher, PlanV2PublishBlob } from "./planV2Publisher.js";
import { renderChunk } from "./renderChunk.js";

const CONFIG = { fps: 30, width: 160, height: 90, format: "mp4", chunkSize: 90 } as const;
let root: string;

function encode(name: string, codec: readonly string[], more: readonly string[] = []): void {
  const picture = ["-f", "lavfi", "-i", "testsrc2=size=160x90:rate=30:duration=3"];
  const sound = ["-f", "lavfi", "-i", "sine=duration=3"];
  const run = spawnSync(
    FFMPEG,
    [...picture, ...sound, ...codec, ...more, "-c:a", "aac", join(root, name)],
    { stdio: "pipe" },
  );
  if (run.status !== 0) throw new Error(run.stderr.toString());
}

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "hf-linked-files-"));
  if (NO_FFMPEG) return;
  for (const name of ["pic.gif", "pic.heic"]) writeFileSync(join(root, name), name);
  const h264 = ["-c:v", "libx264", "-pix_fmt", "yuv420p"];
  for (const name of ["sdr.mp4", "sound.mp4", "unused.mp4"])
    encode(name, h264, ["-metadata", `title=${name}`]);
  const sound = ["-f", "lavfi", "-i", "sine=duration=3", "-c:a", "aac", join(root, "voice.mp4")];
  if (spawnSync(FFMPEG, sound, { stdio: "pipe" }).status !== 0) throw new Error("no voice.mp4");
  encode("mute.mp4", h264, ["-an"]);
  encode("hdr.mp4", [
    ...["-c:v", "libx265", "-pix_fmt", "yuv420p10le", "-tag:v", "hvc1", "-x265-params"],
    "log-level=error:colorprim=bt2020:transfer=arib-std-b67:colormatrix=bt2020nc",
    ...["-color_primaries", "bt2020", "-color_trc", "arib-std-b67", "-colorspace", "bt2020nc"],
  ]);
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

class DirectoryPublisher implements PlanV2ArtifactPublisher {
  readonly referenced: string[] = [];
  constructor(readonly dir: string) {}
  async putBlob(blob: Readonly<PlanV2PublishBlob>): Promise<void> {
    const path = planV2BlobPath(this.dir, blob.sha256);
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, readFileSync(blob.sourcePath));
  }
  async referenceStoredBlob({ sha256 }: { sha256: string }): Promise<void> {
    this.referenced.push(sha256);
  }
  async commitManifest(manifest: string): Promise<void> {
    writeFileSync(join(this.dir, "plan.json"), manifest);
  }
  async abort(): Promise<void> {}
}

let runs = 0;
async function plan(
  body: string,
  names: readonly string[],
  linked = true,
  packed: readonly string[] = [],
) {
  const dir = join(root, `run-${++runs}`);
  const projectDir = join(dir, "project");
  mkdirSync(projectDir, { recursive: true });
  for (const name of packed) copyFileSync(join(root, name), join(projectDir, name));
  writeFileSync(
    join(projectDir, "index.html"),
    `<!doctype html><html><body><div data-composition-id="root" data-no-timeline data-width="160" data-height="90" data-duration="3">${body}</div></body></html>`,
  );
  const publisher = new DirectoryPublisher(join(dir, "v2"));
  const remoteFiles = Object.fromEntries(
    names.map((name) => {
      const bytes = readFileSync(join(root, name));
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      const url = pathToFileURL(join(root, name)).href;
      return [name, { url, sha256, sizeBytes: bytes.length, linked }];
    }),
  );
  const manifest = await planV2WithPublisher(projectDir, CONFIG, publisher, {
    stagingParentDir: dir,
    remoteFiles,
  });
  return { dir, manifest, publisher };
}

const listed = (manifest: PlanV2Manifest) =>
  manifest.artifacts.filter((a) => a.path.endsWith(".mp4")).map((a) => a.path);
const VIDEO = (name: string) =>
  `<video id="v" src="${name}" muted data-start="0" data-duration="3"></video>`;
const HEARD = `<video id="v" src="voice.mp4" data-start="0" data-duration="3"></video>`;
const TIMED = (tag: "video" | "audio", start: number, muted = "") =>
  `<${tag} id="late" src="unused.mp4" preload="auto" ${muted} data-start="${start}" data-duration="2"></${tag}>`;
const ADDS_MEDIA = `<script>document.body.append(document.createElement("video"))</script>`;
const FETCH = (name: string) => `<script>fetch("${name}").catch(() => {})</script>`;
const AUDIO = `<audio id="a" src="sound.mp4" data-start="0" data-duration="3"></audio>`;
// The name is built half a second in, so neither the page's text nor its first frame shows that it needs the file.
const LATE_REQUEST = `<script>(function look() {
  if (performance.now() > 500) new Image().src = ["unu", "sed.mp4"].join("");
  else requestAnimationFrame(look);
})()</script>`;

async function renderFirstChunk(dir: string, remoteSources: Record<string, string> = {}) {
  const chunk = join(dir, "chunk");
  materializePlanV2Target(join(dir, "v2"), { role: "chunk", chunkIndex: 0 }, chunk, {
    remoteSources,
  });
  return renderChunk(chunk, 0, join(dir, "out.mp4")).catch((error: unknown) => error);
}

describe.skipIf(NO_FFMPEG)("linked files in a v2 plan", () => {
  // Guards a chunk against needing a copy that does not exist. fails without the fix: all three were listed for every chunk.
  it.each([
    ["a clip shown for a second", VIDEO("hdr.mp4").replace('"3"', '"1"'), "hdr.mp4"],
    ["a sound-only clip", AUDIO, "sound.mp4"],
    ["an unused clip", "", "unused.mp4"],
  ])(
    "leaves out %s, and its chunk renders",
    async (_what, body, name) => {
      const { dir, manifest, publisher } = await plan(body, [name]);
      expect(listed(manifest)).toEqual([]);
      expect(publisher.referenced).toEqual([]);
      expect(await renderFirstChunk(dir)).toMatchObject({ framesEncoded: 90 });
    },
    60_000,
  );

  // Guards a clip with no picture placed as a video, which plays its sound from a copy in the project.
  // fails without the fix: VIDEO_SOURCE_UNRENDERABLE, because only files on disk were checked for a picture.
  it.each([
    ["linked and muted", ["voice.mp4"], VIDEO("voice.mp4"), false],
    ["linked and heard", ["voice.mp4"], HEARD, true],
    ["packed and heard", [], HEARD, true],
  ])(
    "renders a clip that has no picture, %s",
    async (_what, linked, body, sounds) => {
      const { dir, manifest } = await plan(body, linked, true, linked.length ? [] : ["voice.mp4"]);
      expect(manifest.artifacts.some(({ path }) => path.startsWith("audio"))).toBe(sounds);
      expect(await renderFirstChunk(dir)).toMatchObject({ framesEncoded: 90 });
    },
    60_000,
  );

  // Guards a film against its silent clips: they add no sound, and the picture still renders.
  // fails without the fix: ASSET_MEDIA_TYPE_MISMATCH, linked and packed alike.
  const ON_MUTE = (tag: string, id: string, length: string) =>
    `<${tag} id="${id}" src="mute.mp4" data-start="0" ${length}></${tag}>`;
  const LENGTH = `data-duration="3"`;
  it.each([
    ["an audio element, linked", true, VIDEO("mute.mp4") + ON_MUTE("audio", "a", LENGTH)],
    [
      "an audio element with no length, linked",
      true,
      VIDEO("mute.mp4") + ON_MUTE("audio", "a", ""),
    ],
    ["an audio element alone, linked", true, ON_MUTE("audio", "a", "")],
    ["an audio element, packed", false, VIDEO("mute.mp4") + ON_MUTE("audio", "a", LENGTH)],
    [
      "an audio element with no length, packed",
      false,
      VIDEO("mute.mp4") + ON_MUTE("audio", "a", ""),
    ],
    ["a video element without muted, linked", true, ON_MUTE("video", "v", LENGTH)],
    ["a video element without muted or a length, linked", true, ON_MUTE("video", "v", "")],
    ["a video element without muted, packed", false, ON_MUTE("video", "v", LENGTH)],
  ])(
    "renders a clip without sound under %s",
    async (_what, linked, body) => {
      const { dir, manifest } = await plan(
        body,
        linked ? ["mute.mp4"] : [],
        true,
        linked ? [] : ["mute.mp4"],
      );
      expect(manifest.artifacts.some(({ path }) => path.startsWith("audio"))).toBe(false);
      const server = await serveFileByRange(join(root, "mute.mp4"));
      const shown = linked && body.includes("<video") ? { "compiled/mute.mp4": server.url } : {};
      const chunk = await renderFirstChunk(dir, shown).finally(server.close);
      expect(chunk).toMatchObject({ framesEncoded: 90 });
    },
    60_000,
  );

  // fails without the fix: it failed as a file the page needs whole, which named no reason a person could act on.
  it("names a linked video under an image tag", async () => {
    const error = await plan(`<img id="i" src="sdr.mp4" data-start="0" data-duration="3">`, [
      "sdr.mp4",
    ]).catch((e: unknown) => e);
    expect(error).toMatchObject({
      code: "ASSET_MEDIA_TYPE_MISMATCH",
      files: [{ path: "sdr.mp4", expected: "image", detected: "video" }],
    });
  }, 60_000);

  // Guards the clips chunks do read by URL.
  it.each(["sdr.mp4", "hdr.mp4"])(
    "lists %s for the chunks that show it, which render it from its URL",
    async (name) => {
      const { dir, manifest } = await plan(VIDEO(name), [name]);
      const artifact = manifest.artifacts.find((a) => a.path === `compiled/${name}`)!;
      expect(isPlanV2DeferredSourceArtifact(artifact)).toBe(true);
      const server = await serveFileByRange(join(root, name));
      const chunk = await renderFirstChunk(dir, { [artifact.path]: server.url }).finally(
        server.close,
      );
      expect(chunk).toMatchObject({ framesEncoded: 90 });
    },
    60_000,
  );

  // Guards against a blank picture: the page loads the file itself. fails without the fix, last two:
  // the page also plays the file, so its own request for the bytes was taken for the player's.
  it.each([
    ["a background", `<div style="height:90px;background:url(unused.mp4)"></div>`, "unused.mp4"],
    ["a GIF image", `<img src="pic.gif">`, "pic.gif"],
    ["a HEIC image", `<img src="pic.heic">`, "pic.heic"],
    ["a script that reads a sound it plays", AUDIO + FETCH("sound.mp4"), "sound.mp4"],
    ["a script that reads a clip it shows", VIDEO("sdr.mp4") + FETCH("sdr.mp4"), "sdr.mp4"],
  ])(
    "fails the plan when the page needs the whole file for %s",
    async (_what, body, name) => {
      const error = await plan(body, [name]).catch((e: unknown) => e);
      expect(error).toMatchObject({ code: "LINKED_FILE_NEEDED_WHOLE", retryable: false });
      expect((error as Error).message).toContain(name);
    },
    60_000,
  );

  // Guards an untimed audio element: the browser asks for its file in every normal render.
  it("lets an audio element ask for a file no chunk has", async () => {
    const { dir } = await plan(`<audio src="unused.mp4" preload="auto"></audio>`, ["unused.mp4"]);
    expect(await renderFirstChunk(dir)).toMatchObject({ framesEncoded: 90 });
  }, 60_000);

  // Guards a clip no frame shows and no mix plays, though the page still loads it. fails without the fix: each muted clip, and the muted sound the probe drops.
  it.each([
    ["a muted clip that starts at the end", TIMED("video", 3, "muted")],
    ["a muted clip that starts after the end", TIMED("video", 5, "muted")],
    ["a muted sound the browser probe drops", TIMED("audio", 0, "muted") + ADDS_MEDIA],
    [
      "a muted clip past the end, read by the browser probe",
      TIMED("video", 5, "muted") + ADDS_MEDIA,
    ],
    ["a muted sound that starts after the end", TIMED("audio", 5, "muted")],
    ["a clip that starts at the end", TIMED("video", 3)],
    ["a clip that starts after the end", TIMED("video", 5)],
    ["a sound that starts at the end", TIMED("audio", 3)],
    ["a sound that starts after the end", TIMED("audio", 5)],
  ])(
    "plans and renders with %s",
    async (_what, body) => {
      const { dir, manifest } = await plan(body, ["unused.mp4"]);
      expect(listed(manifest)).toEqual([]);
      expect(await renderFirstChunk(dir)).toMatchObject({ framesEncoded: 90 });
    },
    60_000,
  );

  // Guards against a silent pass: a request that does not say who asks counts as the page's own.
  it("fails on a missing clip asked for without a destination", () => {
    const requests = new MissingFileRequests();
    requests.note("clip.mp4", "video");
    expect(() => requests.throwIfNeeded([["clip.mp4", "video"]])).not.toThrow();
    requests.note("clip.mp4", undefined);
    expect(() => requests.throwIfNeeded([["clip.mp4", "video"]])).toThrow("clip.mp4");
  });

  // Guards against blank frames when a script builds the name after the plan has read the page.
  it("fails the chunk whose page asks for a clip the plan found unused", async () => {
    const { dir } = await plan(LATE_REQUEST, ["unused.mp4"]);
    const error = await renderFirstChunk(dir);
    expect(error).toMatchObject({ code: "LINKED_FILE_NEEDED_WHOLE", retryable: false });
    expect((error as Error).message).toContain("unused.mp4");
  }, 60_000);

  // Guards stored files: they are listed for every chunk, as before.
  it("changes nothing for files that are not linked", async () => {
    const names = ["hdr.mp4", "sound.mp4", "unused.mp4"];
    const { manifest, publisher } = await plan(VIDEO("hdr.mp4") + AUDIO, names, false);
    expect(listed(manifest).sort()).toEqual(names.map((name) => `compiled/${name}`));
    expect(publisher.referenced).toHaveLength(3);
  }, 60_000);
});
