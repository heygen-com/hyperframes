import { afterEach, describe, expect, it } from "bun:test";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FFMPEG, FFPROBE, NO_FFMPEG } from "../../__test_utils__/ffmpeg.js";
import { plan } from "./plan.js";
import {
  always,
  CONFIG,
  type Fault,
  linkedFileStore,
  outcome,
} from "./__test_utils__/linkedFileStore.js";

const store = linkedFileStore();
const { planOf, chunkOf, perClip } = store;

const once = (fault: Fault) => (request: number) => (request === 1 ? fault : undefined);
/** Fails every read of the first second, since not every read of a plan is one it needs. */
const forASecond = (fault: Fault) => {
  let since: number | undefined;
  return () => (Date.now() - (since ??= Date.now()) < 1_000 ? fault : undefined);
};

describe.skipIf(NO_FFMPEG)("a linked file whose server fails for a moment", () => {
  // fails without the fix: the first failed answer ended the plan as a broken file.
  it.each([408, 429, 500, 503, "drop", "drop midway"] as const)(
    "is planned when the reads of its first second meet %s",
    async (fault) => {
      const { error } = await outcome(planOf(forASecond(fault)).planned);
      expect(error).toBeUndefined();
    },
    30_000,
  );

  // fails without the fix: the frames of a part ended as a file that cannot be decoded.
  it.each([429, 503, "drop", "drop midway"] as const)(
    "gives a chunk all its frames when its first read meets %s",
    async (fault) => {
      const [video] = await chunkOf(once(fault));
      expect(video!.framePaths.size).toBe(60);
    },
    30_000,
  );

  // fails without the fix: a run that lost its connection midway kept the frames it had, or failed for good.
  it("gives a chunk all its frames when a later read is refused for now", async () => {
    const midwayThenBusy = (request: number) => (["drop midway", 503, 503] as const)[request - 1];
    const [video] = await chunkOf(midwayThenBusy);
    expect(video!.framePaths.size).toBe(60);
  }, 30_000);

  // fails without the fix: every clip over the limit ended the plan as a broken file.
  it("plans more clips than the server serves at once", async () => {
    const atMostTwo = async (_: number, open: number) => {
      if (open > 2) return 503;
      await new Promise((resolve) => setTimeout(resolve, 150));
      return undefined;
    };
    const { error } = await outcome(planOf(atMostTwo, 12).planned);
    expect(error).toBeUndefined();
  }, 60_000);
});

describe.skipIf(NO_FFMPEG)("a linked file whose server keeps failing", () => {
  // Guards the limit of a whole plan: it must not grow with the number of clips.
  it("spends no longer on many clips than on one", async () => {
    const { error, seconds } = await outcome(planOf(always(503), 35).planned);
    expect(error).toMatchObject({ code: "VIDEO_EXTRACTION_FAILED", retryable: true });
    expect(perClip.size).toBe(35);
    expect(seconds).toBeLessThan(25);
  }, 60_000);

  // One broken clip decides the outcome, but the count for each cause must survive.
  it("still finds the broken file among them", async () => {
    const fault = (_: number, __: number, name: string) => (name.endsWith("/c11.mp4") ? 415 : 503);
    const { error } = await outcome(planOf(fault, 12).planned);
    expect(error).toMatchObject({
      code: "VIDEO_SOURCE_UNRENDERABLE",
      retryable: false,
      failures: [
        { kind: "download_transient", count: 11 },
        { kind: "invalid_media", count: 1 },
      ],
    });
  }, 60_000);
});

describe.skipIf(NO_FFMPEG || process.platform === "win32")("an ffprobe the machine kills", () => {
  const ENV = "HYPERFRAMES_FFPROBE_PATH";
  const configured = process.env[ENV];
  const INTERRUPTED = { code: "ENCODER_INTERRUPTED", retryable: true };
  afterEach(() => {
    if (configured === undefined) delete process.env[ENV];
    else process.env[ENV] = configured;
  });

  const killProbes = (signal = "KILL") => {
    const path = join(store.root, "killed-ffprobe");
    const probe = `case "$*" in *-version*) exec "${FFPROBE}" "$@";; *) kill -${signal} $$;; esac`;
    writeFileSync(path, `#!/bin/sh\n${probe}\n`, { mode: 0o755 });
    process.env[ENV] = path;
  };

  // fails without the fix: an error with no code whose words are those of a broken file.
  it.each([
    ["KILL", 'data-duration="2"'],
    ["TERM", 'data-duration="2"'],
    ["KILL", ""],
  ])("ends the plan of a packed clip as an interruption: SIG%s %s", async (signal, duration) => {
    const dir = mkdtempSync(join(store.root, "packed-"));
    copyFileSync(join(store.root, "clip.mp4"), join(dir, "clip.mp4"));
    writeFileSync(
      join(dir, "index.html"),
      `<!doctype html><html><body><div data-composition-id="root" data-no-timeline data-width="160"
        data-height="90" data-duration="2"><video id="v" src="clip.mp4" data-start="0" ${duration}
        data-track-index="0" muted></video></div></body></html>`,
    );
    killProbes(signal);
    const { error } = await outcome(plan(dir, CONFIG, `${dir}-plan`));
    expect(error).toMatchObject(INTERRUPTED);
  });

  // fails without the fix: VIDEO_SOURCE_UNRENDERABLE with invalid_media, which no caller tries again.
  it("ends the plan of a linked clip as an interruption", async () => {
    killProbes();
    const { error } = await outcome(planOf(always(undefined)).planned);
    expect(error).toMatchObject(INTERRUPTED);
  });

  // fails without the fix: invalid_media, retryable false.
  it("ends a chunk as an interruption", async () => {
    const { error } = await outcome(chunkOf(always(undefined), killProbes));
    expect(error).toMatchObject({ kind: "external_interruption", retryable: true });
  });
});

describe.skipIf(NO_FFMPEG)("a failure that no retry can cure", () => {
  // Guards the codes callers already act on, and that none of them waits.
  it.each([
    [403, "SOURCE_URL_REFUSED"],
    [404, "SOURCE_FILE_MISSING"],
    [412, "SOURCE_FILE_CHANGED"],
  ] as const)("keeps its code and is not waited for: %s", async (status, code) => {
    const plan = await outcome(planOf(always(status)).planned);
    expect(plan.error).toMatchObject({ code, retryable: false });
    expect(plan.seconds).toBeLessThan(5);
    const chunk = await outcome(chunkOf(always(status)));
    expect(chunk.error).toMatchObject({ code, retryable: false });
  });

  // Guards a file that is broken: cut short, some containers end in the words a lost connection ends in.
  it.each(["text", "cut.mp4", "cut.mkv"])("stays a broken file: %s", async (name) => {
    const whole = store.clip;
    try {
      if (name === "text") store.clip = Buffer.alloc(4_000, "not a video ");
      else {
        const path = join(store.root, name);
        const container =
          name === "cut.mkv" ? ["-c", "copy"] : ["-c", "copy", "-movflags", "+faststart"];
        const made = spawnSync(FFMPEG, [
          "-nostdin",
          "-y",
          "-i",
          join(store.root, "clip.mp4"),
          ...container,
          path,
        ]);
        if (made.status !== 0) throw new Error(made.stderr.toString());
        store.clip = readFileSync(path).subarray(0, 700);
      }
      const { error } = await outcome(planOf(always(undefined)).planned);
      expect(error).toMatchObject({
        code: "VIDEO_SOURCE_UNRENDERABLE",
        retryable: false,
        failures: [{ kind: "invalid_media", count: 1 }],
      });
      expect(perClip.size).toBe(1);
    } finally {
      store.clip = whole;
    }
  });
});
