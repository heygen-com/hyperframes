import { responseBody } from "@hyperframes/core/failed-response";
import { fileInAnyUnicodeFormOff } from "@hyperframes/parsers/asset-resolution";
import { spawn, type ChildProcess } from "node:child_process";
import { stat } from "node:fs/promises";
import { resolve } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { requireFfBinary } from "@hyperframes/parsers/ff-binaries";
import type { Hono } from "hono";
import type { StudioApiAdapter } from "../types.js";
import { probeAudioTrack } from "../helpers/mediaMetadata.js";
import { mediaInputArgs } from "../helpers/mediaExtensions.js";
import { inAudioDecodeSlot } from "../helpers/audioDecodes.js";
import { requestSubPath } from "../helpers/requestSubPath.js";
import { servesProjectMedia } from "../helpers/outsideFile.js";
import { endOnAbort, readWhileOpen } from "../helpers/servedFiles.js";

const RATES = new Set([48_000, 24_000]);

/** The file at `sub` inside the project, or null for no path, one outside it or one missing. */
async function projectFile(
  adapter: StudioApiAdapter,
  dir: string,
  sub: string | null,
): Promise<string | null> {
  if (sub === null) return null;
  const path = await fileInAnyUnicodeFormOff(dir, resolve(dir, sub));
  if (!(await servesProjectMedia(adapter, dir, path))) return null;
  return (await stat(path).catch(() => null)) ? path : null;
}

/** ffmpeg's output, ending only once ffmpeg has: a decode that fails partway errors the body, never a 200 cut short. */
function endsWithFfmpeg(proc: ChildProcess, stdout: Readable): PassThrough {
  const body = new PassThrough();
  stdout.pipe(body, { end: false });
  const letFfmpegCloseWithUnreadOutput = () => stdout.destroy();
  body.once("close", letFfmpegCloseWithUnreadOutput);
  proc.once("close", (code) =>
    code === 0 ? body.end() : body.destroy(new Error(`ffmpeg exited ${code}`)),
  );
  proc.once("error", (error) => body.destroy(error));
  return body;
}

function startDecode(
  audioPath: string,
  { rate, all }: { rate: number; all: boolean },
  asked: AbortSignal,
): Promise<{ body: PassThrough; channels: number } | "no audio" | "ended"> {
  return new Promise((answer, fail) => {
    const decode = async (signal: AbortSignal): Promise<void> => {
      const track = await probeAudioTrack(audioPath, undefined, signal).catch((error: unknown) => {
        if (signal.aborted) return "ended" as const;
        throw error;
      });
      if (track === "ended") return answer("ended");
      if (!track) return answer("no audio");
      const args = [...mediaInputArgs(audioPath), "-i", audioPath, "-map", `0:a:${track.stream}`];
      const out = [...(all ? [] : ["-af", "pan=mono|c0=c0"]), "-ar", String(rate), "-f", "f32le"];
      const run = async () => {
        const ffmpeg = spawn(requireFfBinary("ffmpeg"), [...args, ...out, "-vn", "pipe:1"], {
          stdio: ["ignore", "pipe", "ignore"],
          windowsHide: true,
        });
        endOnAbort(ffmpeg, signal);
        const body = endsWithFfmpeg(ffmpeg, ffmpeg.stdout);
        // A full body holds ffmpeg's last samples back, and ffmpeg does not close while they are unread.
        const stopBody = () => body.destroy(new Error("the read was ended"));
        signal.addEventListener("abort", stopBody, { once: true });
        answer({ body, channels: track.channels });
        await new Promise((closed) => ffmpeg.once("close", closed));
      };
      await inAudioDecodeSlot(run, signal).catch(() => answer("ended"));
    };
    readWhileOpen(audioPath, decode, asked).catch(fail);
  });
}

/** A project file's audio for analysis as float32 PCM, streamed, so no page decodes it whole: its first channel (what
 * the fx read), or with `channels=all` every channel interleaved (beat detection, which sums each one's power). */
export function registerPcmRoutes(api: Hono, adapter: StudioApiAdapter): void {
  api.get("/projects/:id/pcm/*", async (c) => {
    const rate = Number(c.req.query("rate"));
    const all = c.req.query("channels") === "all";
    if (!RATES.has(rate)) return c.json({ error: "rate must be 48000 or 24000" }, 400);
    const project = await adapter.resolveProject(c.req.param("id"));
    if (!project) return c.json({ error: "not found" }, 404);
    const audioPath = await projectFile(
      adapter,
      project.dir,
      requestSubPath(c.req.url, "projects/:id/pcm"),
    );
    if (!audioPath) return c.json({ error: "file not found" }, 404);
    const sound = await startDecode(audioPath, { rate, all }, c.req.raw.signal);
    if (sound === "no audio") return c.json({ error: "no audio stream" }, 422);
    if (sound === "ended") return new Response(null, { status: 499 });
    return new Response(responseBody(sound.body), {
      headers: {
        "content-type": "application/octet-stream",
        "x-sample-rate": String(rate),
        "x-channels": String(all ? sound.channels : 1),
      },
    });
  });
}
