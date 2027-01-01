import { failCommand } from "../utils/commandResult.js";
import { defineCommand } from "../utils/defineCommand.js";
import { existsSync, readFileSync, mkdirSync, rmSync, statSync } from "node:fs";
import { replaceFileAtomically } from "@hyperframes/core/atomic-file";
import { join, dirname, resolve } from "node:path";
import {
  analyzeMusicFromSignal,
  audioRelPathForSrc,
  findMusicAudioSrc,
  serializeBeats,
  type MusicBeatAnalysis,
} from "@hyperframes/core/beats";
import { parseHTMLContent } from "@hyperframes/core/compiler";
import { walkCompositionDescendants } from "@hyperframes/parsers";
import { isSafePath, resolveWithinProject, terminalText } from "@hyperframes/core";
import { printFailureLine } from "../utils/jsonError.js";
import type { Example } from "./_examples.js";
import { resolveProject, type ProjectDir } from "../utils/project.js";
import type { AudioSignal } from "@hyperframes/core/audio-analysis";
import { decodeAudio } from "../audio/analysis/decode.js";
import { c } from "../ui/colors.js";
import { pathArg } from "../utils/shellArg.js";

export const examples: Example[] = [
  ["Generate the beat file for the current project", "hyperframes beats"],
  ["Generate for a specific directory", "hyperframes beats ./my-video"],
  ["Beats of a single audio or video file", "hyperframes beats music.mp3 --json"],
];

function fail(message: string): never {
  printFailureLine((show) => c.error(show(message)));
  failCommand();
}

function mediaSrc(element: Element): string | null {
  return (
    Array.from(element.attributes).find((attribute) => attribute.name.toLowerCase() === "src")
      ?.value ?? null
  );
}

function findMusicSrc(html: string): string | null {
  const document = parseHTMLContent(html);
  walkCompositionDescendants(document, (element) => {
    const tag = element.tagName.toLowerCase();
    if ((tag !== "audio" && tag !== "video") || mediaSrc(element)) return;
    const sources = Array.from(element.querySelectorAll("source"))
      .map(mediaSrc)
      .filter((src): src is string => Boolean(src));
    const src = sources.find((value) => !/^https?:\/\//i.test(value)) ?? sources[0];
    if (src) element.setAttribute("src", src);
  });
  return findMusicAudioSrc(document.toString());
}

const NO_MUSIC_TRACK =
  'No music track found. Add data-timeline-role="music" to the <audio> element, or to a ' +
  '<video data-has-audio="true"> whose own sound is the music ' +
  "(or give it an id like music/bgm/soundtrack).";

/** Locate the music track + its on-disk audio: null when the composition has none, or fail with a clear message. */
function resolveMusicTarget(project: ProjectDir): { rel: string; audioPath: string } | null {
  const src = findMusicSrc(readFileSync(project.indexPath, "utf-8"));
  if (!src) return null;
  const rel = audioRelPathForSrc(src); // same derivation the Studio uses
  if (!rel) fail(`Cannot derive a beat-file path for music src: ${src}`);
  const audioPath = resolveWithinProject(project.dir, rel);
  if (!audioPath) fail(`Music src resolves outside the project: ${src}`);
  if (!existsSync(audioPath)) fail(`Audio file not found: ${rel}`);
  return { rel, audioPath };
}

function answerNoTrack(json: boolean): void {
  if (!json) fail(NO_MUSIC_TRACK);
  console.log(JSON.stringify({ ok: true, track: null, file: null, count: 0, bpm: null }, null, 2));
}

async function decode(audioPath: string): Promise<AudioSignal> {
  try {
    const decoded = await decodeAudio(audioPath);
    if (decoded) return decoded.signal;
  } catch (err) {
    fail(`Beat detection failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  fail(`Beat detection failed: ${audioPath} has no audio stream`);
}

function report(file: string, result: MusicBeatAnalysis, json: boolean): void {
  if (json) {
    console.log(
      JSON.stringify({ ok: true, file, count: result.beatTimes.length, bpm: result.bpm }, null, 2),
    );
    return;
  }
  console.log(
    c.success(
      `✓ Wrote ${result.beatTimes.length} beats → ${terminalText(file)} (bpm ${result.bpm ?? "?"}, ${result.bpmConfidence})`,
    ),
  );
}

function answerNoBeats(rel: string, removed: boolean, json: boolean): void {
  if (json) {
    console.log(JSON.stringify({ ok: true, track: rel, file: null, count: 0, bpm: null }, null, 2));
  } else if (removed) {
    console.log(
      c.dim(`No beats in ${terminalText(rel)}; removed beats/${terminalText(rel)}.json.`),
    );
  } else {
    console.log(c.dim(`No beats in ${terminalText(rel)}; nothing written.`));
  }
}

function saveBeatFile(projectDir: string, rel: string, result: MusicBeatAnalysis, json: boolean) {
  const outPath = join(projectDir, "beats", `${rel}.json`);
  if (!isSafePath(projectDir, outPath)) fail(`Beat file path resolves outside the project: ${rel}`);
  // The Studio ignores a 0-beat file (treats it as a stale seed), so don't write one. A grid
  // saved for an earlier track at this path would still win over detection, so remove it.
  if (result.beatTimes.length === 0) {
    const removed = existsSync(outPath);
    if (removed) rmSync(outPath);
    return answerNoBeats(rel, removed, json);
  }
  mkdirSync(dirname(outPath), { recursive: true });
  replaceFileAtomically(outPath, serializeBeats(result.beatTimes, result.beatStrengths, rel));
  report(`beats/${rel}.json`, result, json);
}

async function analyzeFile(audioPath: string, json: boolean): Promise<void> {
  const result = await analyzeMusicFromSignal(await decode(audioPath));
  if (json) {
    console.log(
      JSON.stringify(
        {
          ok: true,
          file: audioPath,
          count: result.beatTimes.length,
          bpm: result.bpm,
          beatTimes: result.beatTimes,
        },
        null,
        2,
      ),
    );
    return;
  }
  if (result.beatTimes.length === 0) {
    console.log(c.dim(`No beats in ${terminalText(audioPath)}.`));
    return;
  }
  console.log(
    c.success(
      `✓ ${result.beatTimes.length} beats in ${terminalText(audioPath)} (bpm ${result.bpm ?? "?"}, ${result.bpmConfidence})`,
    ),
  );
}

const folderNotFile = (file: string) =>
  `${file} is a file; beats takes the project folder: hyperframes beats ${pathArg(dirname(file)) ?? "<project folder>"}`;

export default defineCommand({
  meta: {
    name: "beats",
    description:
      "Detect beats in the project music track (writes beats/<audio>.json) or in one audio file",
  },
  args: {
    dir: {
      type: "positional",
      description: "Project directory, or one audio or video file to analyse",
      required: false,
    },
    json: { type: "boolean", description: "Output result as JSON", default: false },
  },
  async run({ args }) {
    if (args.dir && existsSync(resolve(args.dir)) && statSync(resolve(args.dir)).isFile()) {
      if (/\.html?$/i.test(args.dir)) {
        fail(folderNotFile(args.dir));
      }
      return await analyzeFile(resolve(args.dir), Boolean(args.json));
    }
    const project = resolveProject(args.dir);
    const target = resolveMusicTarget(project);
    if (!target) return answerNoTrack(Boolean(args.json));
    const { rel, audioPath } = target;
    if (!args.json) console.log(c.dim(`Analyzing ${terminalText(rel)}…`));

    const result = await analyzeMusicFromSignal(await decode(audioPath));
    saveBeatFile(project.dir, rel, result, Boolean(args.json));
  },
});
