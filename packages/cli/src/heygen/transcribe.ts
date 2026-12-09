// Transcription on HeyGen (`transcribe --engine heygen`): word times from its speech model, with speakers when asked.
// The route runs inside the POST and takes an API key; the Idempotency-Key makes a re-run free.
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { replaceFileAtomically } from "@hyperframes/core/atomic-file";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { TranscriptionCreateRequest } from "../cloud/_gen/types.js";
import { ffmpegInput, projectOf, runFfmpeg } from "../measure/media.js";
import { idempotencyKey, Refused, runJob, type JobRoute } from "./v3.js";

const ROUTE: JobRoute<TranscriptionCreateRequest> = {
  path: "/v3/audio/transcriptions",
  start: (c, body, key, signal) => c.createTranscription({ body, idempotencyKey: key, signal }),
  status: (c, id, signal) => c.getTranscription({ transcription_id: id, signal }),
};
const MODEL = "scribe-v2";

export interface HeygenTranscript {
  transcriptPath: string;
  model: string;
  detectedLanguage: string | null;
  durationSeconds: number;
  speechOnsetSeconds: number | null;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const list = (v: unknown) => (Array.isArray(v) ? v.filter(isRecord) : []);

/** Words in the transcript file's own shape, `speaker` kept when the model labelled one. */
export function wordsOf(job: Record<string, unknown>) {
  return list(job.segments).flatMap((segment) =>
    list(segment.words).flatMap((w) => {
      const text = String(w.word ?? w.text ?? "").trim();
      if (!text || typeof w.start !== "number" || typeof w.end !== "number") return [];
      const speaker = w.speaker ?? segment.speaker;
      return [
        {
          text,
          start: w.start,
          end: w.end,
          ...(speaker !== undefined ? { speaker: String(speaker) } : {}),
        },
      ];
    }),
  );
}

// HeyGen refuses a clip whose audio is silent with a 400 and these words; that clip has no speech, not a failure.
const SILENT = "The audio is silent, so there is nothing to transcribe.";
const isSilent = (err: unknown) =>
  err instanceof Refused && err.status === 400 && err.said === SILENT;

export async function transcribeWithHeygen(
  inputPath: string,
  transcriptPath: string,
  opts: { diarize?: boolean; onStatus?: (message: string) => void } = {},
): Promise<HeygenTranscript> {
  const work = mkdtempSync(join(tmpdir(), "hf-heygen-asr-"));
  try {
    opts.onStatus?.("Preparing audio for HeyGen...");
    const mp3 = join(work, "audio.mp3");
    runFfmpeg([
      "-y",
      ...ffmpegInput(inputPath),
      "-vn",
      "-ac",
      "1",
      "-ar",
      "16000",
      "-c:a",
      "libmp3lame",
      "-b:a",
      "64k",
      mp3,
    ]);
    const audio = readFileSync(mp3);
    const diarize = opts.diarize === true;
    opts.onStatus?.("Transcribing on HeyGen...");
    const job: Record<string, unknown> = await runJob(
      ROUTE,
      {
        model: MODEL,
        audio: { type: "base64", media_type: "audio/mpeg", data: audio.toString("base64") },
        diarize,
      },
      idempotencyKey(ROUTE.path, [audio, String(diarize)]),
      {
        log: {
          projectDir:
            projectOf(process.cwd()) ?? projectOf(dirname(transcriptPath)) ?? process.cwd(),
          what: `transcribe ${inputPath}`,
        },
        timeoutMs: 10 * 60_000,
      },
    ).catch((err: unknown) => {
      if (isSilent(err)) return {};
      throw err;
    });
    const words = wordsOf(job);
    replaceFileAtomically(transcriptPath, JSON.stringify(words, null, 2));
    return {
      transcriptPath,
      model: typeof job.model === "string" ? job.model : MODEL,
      detectedLanguage: typeof job.language === "string" ? job.language : null,
      durationSeconds:
        typeof job.duration_seconds === "number" ? job.duration_seconds : (words.at(-1)?.end ?? 0),
      speechOnsetSeconds: words[0]?.start ?? null,
    };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
