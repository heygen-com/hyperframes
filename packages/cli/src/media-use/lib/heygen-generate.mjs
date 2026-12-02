import { execFileSync } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { join } from "node:path";
import { resolveSpawnCommand } from "../../audio/scripts/lib/tts.mjs";
import { discardPrivateOutput, privateOutputPathIn } from "./private-output.mjs";
import { probe } from "./probe.mjs";
import { terminalLines } from "./terminal-text.mjs";

// HeyGen voice and avatar video for `resolve`, made by the CLI's own `media-use generate`: the same
// HyperFrames sign-in, models (Avatar 6 by default), pricing, credit limit, billing refusals and job
// log (.hyperframes/heygen-jobs.jsonl) as a direct `generate` call. The engine runs it as a child of
// the CLI that started it (HYPERFRAMES_CLI_ENTRY), never a `hyperframes` found on PATH.

export const DEFAULT_HEYGEN_VOICE = "English";
const GENERATE_TIMEOUT_MS = 35 * 60_000;
const AVATARS_COMMAND = "npx hyperframes media-use avatars";

/** A HeyGen generation that made nothing: what generate said, and the one fix it named. */
export class HeygenGenerateError extends Error {
  constructor(message, fix) {
    super(message);
    this.name = "HeygenGenerateError";
    this.code = "heygen_generate_failed";
    this.fix = fix || "";
  }
}

// resolve runs one request per process; the miss path reads the last failure once.
let lastFailure = null;

export function consumeHeygenGenerateFailure() {
  const failure = lastFailure;
  lastFailure = null;
  return failure;
}

function failed(message, fix) {
  lastFailure = new HeygenGenerateError(message, fix);
  console.error(terminalLines(`media-use: ${message}${fix ? ` — ${fix}` : ""}`));
  return null;
}

/** `media-use generate` flags for a resolve request. Values ride on `=` so a script starting with dashes stays text. */
export function generateArgv(kind, intent, ctx, out) {
  const voice = ctx?.voiceId || DEFAULT_HEYGEN_VOICE;
  const look = kind === "avatar" ? [`--avatar=${ctx?.avatarId}`] : [];
  return [`--type=${kind}`, ...look, `--script=${intent}`, `--voice=${voice}`, `--out=${out}`];
}

function parseAnswer(text) {
  const body = String(text ?? "").trim();
  if (!body) return null;
  try {
    return JSON.parse(body.slice(body.indexOf("{")));
  } catch {
    return null;
  }
}

/**
 * Runs `hyperframes media-use generate <argv> --json` in the project and returns its JSON answer:
 * `{ ok: true, out, job, route, ... }` or `{ ok: false, error, fix? }`. Progress stays on stderr.
 */
export function runHyperframesGenerate(
  argv,
  { cwd, exec = execFileSync, env = process.env, platform = process.platform } = {},
) {
  let command;
  try {
    command = resolveSpawnCommand(
      "npx",
      ["hyperframes", "media-use", "generate", ...argv, "--json"],
      { encoding: "utf8", timeout: GENERATE_TIMEOUT_MS, stdio: ["ignore", "pipe", "inherit"], cwd },
      platform,
      env,
    );
  } catch (err) {
    return { ok: false, error: err.message };
  }
  if (!command) return { ok: false, error: "cannot run the HyperFrames CLI here (npx not found)" };
  let stdout;
  try {
    stdout = exec(command.cmd, command.args, command.opts);
  } catch (err) {
    const answer = parseAnswer(err?.stdout?.toString());
    return answer?.ok === false
      ? answer
      : { ok: false, error: `media-use generate failed: ${err?.message ?? String(err)}` };
  }
  return parseAnswer(stdout) ?? { ok: false, error: "media-use generate printed no JSON answer" };
}

// generate refuses an --out outside the project, so its file is made in a private folder under
// the project's .hyperframes/ (where generate keeps its job log) and moved into .media/ after.
function projectOutputPath(provider, ext, ctx) {
  return privateOutputPathIn(join(ctx?.projectDir ?? process.cwd(), ".hyperframes"), provider, ext);
}

function made(answer, out, provider, intent) {
  if (!answer?.ok) {
    discardPrivateOutput(out);
    return failed(
      `HeyGen ${provider === "heygen.tts" ? "voice" : "avatar video"} not made: ${answer?.error ?? "no answer"}`,
      answer?.fix,
    );
  }
  if (!existsSync(out) || statSync(out).size === 0) {
    discardPrivateOutput(out);
    return failed(`HeyGen job${answer.job ? ` ${answer.job}` : ""} finished without a file`);
  }
  const { duration } = probe(out);
  return {
    localPath: out,
    ext: out.slice(out.lastIndexOf(".")),
    source: "generated",
    metadata: {
      description: intent,
      provider,
      ...(duration != null && { duration }),
      provenance: {
        prompt: intent,
        via: "media-use generate",
        ...(answer.route && { route: answer.route }),
        ...(answer.job && { job: answer.job }),
        ...(answer.voice?.voice_id && { voice: answer.voice.voice_id }),
        ...(answer.charged_credits != null && { charged_credits: answer.charged_credits }),
      },
    },
  };
}

/** heygen.tts: the intent is the line spoken, in --voice-id or HeyGen's first English voice. */
export async function heygenTtsGenerate(intent, ctx, run = runHyperframesGenerate) {
  const out = projectOutputPath("heygen-tts", ".mp3", ctx);
  const answer = run(generateArgv("voice", intent, ctx, out), { cwd: ctx?.projectDir });
  return made(answer, out, "heygen.tts", intent);
}

/** heygen.video: the intent is the script, said by the person's own avatar look (--avatar-id). */
export async function heygenVideoGenerate(intent, ctx, run = runHyperframesGenerate) {
  if (!ctx?.avatarId)
    return failed(
      "HeyGen avatar video needs the person's own avatar look; nothing was made",
      `pass --avatar-id <look id> from \`${AVATARS_COMMAND}\`, or make it from a photo with \`npx hyperframes media-use generate --type avatar --photo <picture> --script "<words>" --voice English --out assets/<name>.mp4\``,
    );
  const out = projectOutputPath("heygen-video", ".mp4", ctx);
  const answer = run(generateArgv("avatar", intent, ctx, out), { cwd: ctx?.projectDir });
  return made(answer, out, "heygen.video", intent);
}
