/**
 * Which voice / music engine a workflow will actually use, and whether
 * its local dependencies are present. Mirrors the resolution order the
 * media-use skill scripts use, so `auth status` and `doctor`
 * report the same engine the render pipeline would pick:
 *
 *   voice: HeyGen Starfish → ElevenLabs (key + `elevenlabs`) → Kokoro (local)
 *   music: HeyGen library  → Lyria (key + `google.genai`)   → MusicGen (local)
 *
 * Keep this order in step with the media-use scripts (`skills/media-use`):
 * a reorder here without one there makes `auth status` name an engine the
 * render never uses.
 *
 * The decision is split from the probing: `decide*` is pure (unit-tested
 * without spawning Python); `gather*` collects the live facts.
 */

import { hasPythonModules } from "../../tts/python.js";
import { usableCredential, type ApiProvider } from "../types.js";

/** Cloud voice API keyed by the environment (HeyGen has its own sign-in, see `auth/`). */
const ELEVENLABS_PROVIDER: ApiProvider<"elevenlabs"> = {
  id: "elevenlabs",
  label: "ElevenLabs",
  credentials: [["ELEVENLABS_API_KEY"]],
};

/** Cloud music API keyed by the environment; the two Google key names are aliases. */
const LYRIA_PROVIDER: ApiProvider<"lyria"> = {
  id: "lyria",
  label: "Lyria (Gemini)",
  credentials: [["GEMINI_API_KEY"], ["GOOGLE_API_KEY"]],
};

/** Python import names probed for each local engine. */
export const KOKORO_MODULES = ["kokoro_onnx", "soundfile"];
export const MUSICGEN_MODULES = ["transformers", "torch", "soundfile", "numpy"];

/** pip one-liners shown when a local engine's deps are missing. */
export const KOKORO_PIP = "pip install kokoro-onnx soundfile";
export const MUSICGEN_PIP = "pip install transformers torch soundfile numpy";

export type VoiceEngine = "heygen" | "elevenlabs" | "kokoro";
export type MusicEngine = "heygen" | "lyria" | "musicgen";

export interface EngineReadiness<E> {
  engine: E;
  /** Human label, e.g. "Kokoro". */
  label: string;
  /** A local engine (no account needed) vs a cloud provider keyed by env. */
  local: boolean;
  /** Usable right now: cloud key present, or local deps installed. */
  ready: boolean;
  /** Shown when `ready` is false — how to make it ready. */
  setupHint?: string;
}

export interface VoiceFacts {
  hasHeygen: boolean;
  /** ELEVENLABS_API_KEY set AND the `elevenlabs` module importable. */
  elevenlabs: boolean;
  /** Kokoro's local deps importable. */
  kokoro: boolean;
}

export interface MusicFacts {
  hasHeygen: boolean;
  /** A Gemini/Google key set AND `google.genai` importable. */
  lyria: boolean;
  /** MusicGen's local deps importable. */
  musicgen: boolean;
}

export function decideVoice(f: VoiceFacts): EngineReadiness<VoiceEngine> {
  if (f.hasHeygen) return { engine: "heygen", label: "HeyGen Starfish", local: false, ready: true };
  if (f.elevenlabs)
    return { engine: "elevenlabs", label: ELEVENLABS_PROVIDER.label, local: false, ready: true };
  return {
    engine: "kokoro",
    label: "Kokoro",
    local: true,
    ready: f.kokoro,
    ...(f.kokoro ? {} : { setupHint: KOKORO_PIP }),
  };
}

export function decideMusic(f: MusicFacts): EngineReadiness<MusicEngine> {
  if (f.hasHeygen) return { engine: "heygen", label: "HeyGen library", local: false, ready: true };
  if (f.lyria) return { engine: "lyria", label: LYRIA_PROVIDER.label, local: false, ready: true };
  return {
    engine: "musicgen",
    label: "MusicGen",
    local: true,
    ready: f.musicgen,
    ...(f.musicgen ? {} : { setupHint: MUSICGEN_PIP }),
  };
}

/** Collect live voice facts. Skips Python probes when HeyGen is configured. */
function gatherVoiceFacts(hasHeygen: boolean): VoiceFacts {
  if (hasHeygen) return { hasHeygen, elevenlabs: false, kokoro: false };
  const elevenlabs =
    usableCredential(ELEVENLABS_PROVIDER) !== undefined && hasPythonModules(["elevenlabs"]);
  const kokoro = hasPythonModules(KOKORO_MODULES);
  return { hasHeygen, elevenlabs, kokoro };
}

/** Collect live music facts. Skips Python probes when HeyGen is configured. */
function gatherMusicFacts(hasHeygen: boolean): MusicFacts {
  if (hasHeygen) return { hasHeygen, lyria: false, musicgen: false };
  const hasLyriaKey = usableCredential(LYRIA_PROVIDER) !== undefined;
  const lyria = hasLyriaKey && hasPythonModules(["google.genai"]);
  const musicgen = hasPythonModules(MUSICGEN_MODULES);
  return { hasHeygen, lyria, musicgen };
}

export function resolveVoice(hasHeygen: boolean): EngineReadiness<VoiceEngine> {
  return decideVoice(gatherVoiceFacts(hasHeygen));
}

export function resolveMusic(hasHeygen: boolean): EngineReadiness<MusicEngine> {
  return decideMusic(gatherMusicFacts(hasHeygen));
}
