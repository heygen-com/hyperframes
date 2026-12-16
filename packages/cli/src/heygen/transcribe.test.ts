import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { findFFmpeg } from "../browser/ffmpeg.js";

vi.mock("../cloud/auth.js", () => ({
  resolveCloudAuthHeaders: async () => ({ "x-api-key": "k" }),
  refreshIfNeeded: async <T>(credential: T) => credential,
  resolveCloudBaseUrl: () => "https://api.test",
}));
vi.stubEnv("HEYGEN_API_KEY", "k");

const { transcribeWithHeygen, wordsOf } = await import("./transcribe.js");
const ffmpeg = findFFmpeg();
const dir = mkdtempSync(join(tmpdir(), "hf-heygen-asr-test-"));
writeFileSync(join(dir, "index.html"), "");
afterAll(() => rmSync(dir, { recursive: true, force: true }));
afterEach(() => vi.unstubAllGlobals());

const job = {
  id: "t1",
  status: "completed",
  model: "scribe-v2",
  language: "en",
  duration_seconds: 1.5,
  segments: [
    {
      speaker: "speaker_0",
      start: 0.1,
      end: 1.2,
      words: [
        { word: "Hello", start: 0.1, end: 0.5 },
        { word: "there", start: 0.6, end: 1.2, speaker: "speaker_1" },
        { word: " ", start: 1.2, end: 1.3 },
      ],
    },
  ],
};

describe("HeyGen transcription", () => {
  it("keeps each word's time and speaker, and drops blanks", () => {
    expect(wordsOf(job)).toEqual([
      { text: "Hello", start: 0.1, end: 0.5, speaker: "speaker_0" },
      { text: "there", start: 0.6, end: 1.2, speaker: "speaker_1" },
    ]);
  });

  it.skipIf(!ffmpeg)("sends the audio once and writes the transcript", async () => {
    const audio = join(dir, "a.wav");
    execFileSync(ffmpeg!, ["-v", "error", "-y", "-f", "lavfi", "-i", "sine=f=300:d=1.5", audio]);
    const bodies: Record<string, unknown>[] = [];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify({ data: job }), { status: 200 });
    });
    const out = join(dir, "transcript.json");
    const r = await transcribeWithHeygen(audio, out, { diarize: true });
    expect(bodies).toHaveLength(1);
    expect(bodies[0]).toMatchObject({
      model: "scribe-v2",
      diarize: true,
      audio: { type: "base64", media_type: "audio/mpeg" },
    });
    expect(r).toMatchObject({
      detectedLanguage: "en",
      durationSeconds: 1.5,
      speechOnsetSeconds: 0.1,
    });
    expect(JSON.parse(readFileSync(out, "utf8"))).toHaveLength(2);
  });

  const refusing = (message: string) => async () =>
    new Response(
      JSON.stringify({
        error: {
          code: "invalid_parameter",
          param: "audio",
          message,
          doc_url: "https://docs.heygen.com",
          request_id: "req_1",
        },
      }),
      { status: 400 },
    );

  it.skipIf(!ffmpeg)(
    "a clip whose audio is silent gets an empty transcript, not a failure",
    async () => {
      const audio = join(dir, "silent.wav");
      execFileSync(ffmpeg!, ["-v", "error", "-y", "-f", "lavfi", "-i", "anullsrc=d=1", audio]);
      vi.stubGlobal("fetch", refusing("The audio is silent, so there is nothing to transcribe."));
      const out = join(dir, "silent.json");
      const r = await transcribeWithHeygen(audio, out);
      expect(JSON.parse(readFileSync(out, "utf8"))).toEqual([]);
      expect(r).toMatchObject({ durationSeconds: 0, speechOnsetSeconds: null });
    },
  );

  it.skipIf(!ffmpeg)("any other refusal of the audio still fails", async () => {
    const audio = join(dir, "short.wav");
    execFileSync(ffmpeg!, ["-v", "error", "-y", "-f", "lavfi", "-i", "anullsrc=d=1", audio]);
    vi.stubGlobal("fetch", refusing("The audio is too short to transcribe."));
    await expect(transcribeWithHeygen(audio, join(dir, "short.json"))).rejects.toThrow(
      /HeyGen 400 invalid_parameter: The audio is too short/,
    );
  });

  it.skipIf(!ffmpeg)(
    "replaces a link at transcript.json instead of writing through it",
    async () => {
      const audio = join(dir, "c.wav");
      execFileSync(ffmpeg!, ["-v", "error", "-y", "-f", "lavfi", "-i", "sine=f=300:d=1", audio]);
      vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ data: job })));
      const outside = mkdtempSync(join(tmpdir(), "hf-heygen-outside-"));
      const target = join(outside, "profile");
      writeFileSync(target, "keep me\n");
      mkdirSync(join(dir, "linked"));
      const out = join(dir, "linked", "transcript.json");
      symlinkSync(target, out);
      try {
        await transcribeWithHeygen(audio, out);
        expect(readFileSync(target, "utf8")).toBe("keep me\n");
        expect(JSON.parse(readFileSync(out, "utf8"))).toHaveLength(2);
      } finally {
        rmSync(outside, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(!ffmpeg)("logs the job in the project, wherever the transcript goes", async () => {
    const audio = join(dir, "a.wav");
    execFileSync(ffmpeg!, ["-v", "error", "-y", "-f", "lavfi", "-i", "sine=f=300:d=1.5", audio]);
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ data: job })));
    mkdirSync(join(dir, "work"));
    await transcribeWithHeygen(audio, join(dir, "work", "transcript.json"));
    const rows = readFileSync(join(dir, ".hyperframes/heygen-jobs.jsonl"), "utf8");
    const whats = rows
      .trim()
      .split("\n")
      .map((row) => JSON.parse(row).what);
    expect(whats).toContain(`transcribe ${audio}`);
  });

  // fails without the fix: an index.html beside the transcript moved the project, so its credit limit was never read.
  it.skipIf(!ffmpeg)(
    "reads the credit limit of the project it runs in, past an index.html nearer the transcript",
    async () => {
      const audio = join(dir, "d.wav");
      execFileSync(ffmpeg!, ["-v", "error", "-y", "-f", "lavfi", "-i", "sine=f=300:d=1", audio]);
      const sent: string[] = [];
      vi.stubGlobal("fetch", async (url: string) => {
        sent.push(url);
        return new Response(JSON.stringify({ data: job }));
      });
      mkdirSync(join(dir, ".hyperframes"), { recursive: true });
      writeFileSync(join(dir, ".hyperframes/credit-limit.json"), JSON.stringify({ credits: 0 }));
      mkdirSync(join(dir, "planted"));
      writeFileSync(join(dir, "planted/index.html"), "");
      vi.spyOn(process, "cwd").mockReturnValue(dir);
      try {
        await expect(transcribeWithHeygen(audio, join(dir, "planted/d.json"))).rejects.toThrow(
          "credit limit",
        );
        expect(sent).toEqual([]);
      } finally {
        rmSync(join(dir, ".hyperframes/credit-limit.json"));
        vi.restoreAllMocks();
      }
    },
  );

  it.skipIf(!ffmpeg)("keys the request and polls a pending transcription to the end", async () => {
    const audio = join(dir, "b.wav");
    execFileSync(ffmpeg!, ["-v", "error", "-y", "-f", "lavfi", "-i", "sine=f=200:d=1", audio]);
    const calls: { url: string; method?: string; key: string | null }[] = [];
    const answers = [{ id: "t1", status: "pending" }, job];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      calls.push({
        url,
        method: init.method,
        key: new Headers(init.headers).get("Idempotency-Key"),
      });
      return new Response(JSON.stringify({ data: answers.shift() }), { status: 200 });
    });
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    let done = false;
    const pending = transcribeWithHeygen(audio, join(dir, "b.json")).finally(() => (done = true));
    while (!done) {
      await new Promise((r) => setImmediate(r));
      await vi.advanceTimersByTimeAsync(5000);
    }
    const r = await pending;
    vi.useRealTimers();
    expect(calls).toEqual([
      {
        url: "https://api.test/v3/audio/transcriptions",
        method: "POST",
        key: expect.stringMatching(/^hf-[0-9a-f]{40}$/),
      },
      { url: "https://api.test/v3/audio/transcriptions/t1", method: "GET", key: null },
    ]);
    expect(r.detectedLanguage).toBe("en");
  });

  it.skipIf(!ffmpeg)("turns a refusal into what to do next", async () => {
    const audio = join(dir, "c.wav");
    execFileSync(ffmpeg!, ["-v", "error", "-y", "-f", "lavfi", "-i", "sine=f=250:d=1", audio]);
    vi.stubGlobal(
      "fetch",
      async () =>
        new Response(JSON.stringify({ error: { code: "api_key_required" } }), { status: 403 }),
    );
    await expect(transcribeWithHeygen(audio, join(dir, "c.json"))).rejects.toMatchObject({
      fix: expect.stringContaining("continue without this step"),
    });
  });
});
