// New media on HeyGen for `media-use generate`: a still, a shot, a shot's mouth redone to a voice, a person speaking
// from one photo, a voice, or music. Every call is priced first with --plan, keyed for idempotency, downloaded into
// the project and recorded in the media ledger as generated.
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { replaceFileAtomically } from "@hyperframes/core/atomic-file";
import { outputConflict } from "@hyperframes/core/file-id";
import { indexPath, manifestPath, recordInPlace } from "../media-use/lib/manifest.mjs";
import { makeOutputFolder } from "../utils/outputFolder.js";
import { tmpdir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type {
  AssetBase64,
  AssetId,
  CreateBackgroundRemovalRequest,
  CreateLipsyncRequest,
  CreateModelVideoRequest,
  CreateSpeechV3Request,
  CreateVideoV3RequestBody,
  ImageCreateRequest,
  MusicCreateRequest,
  NanoBanana21Request,
  TextToVideoRequest,
  VideoAspectRatio,
} from "../cloud/_gen/types.js";
import { findCuts, signatures } from "../measure/cuts.js";
import {
  Fix,
  assertSeparateOutput,
  ffmpegInput,
  ffmpegToFile,
  probeVideo,
  projectOf,
  round,
  runFfmpeg,
  streamTypes,
  videoClip,
} from "../measure/media.js";
import { loadSharp } from "../utils/optionalPackages.js";
import { refusePlaylistLeavingItsFolder } from "../utils/playlistInput.js";
import {
  chargedCredits,
  idempotencyKey,
  keepVoice,
  keptVoice,
  publicVoices,
  runJob,
  voiceById,
  senderScope,
  type Job,
  type JobRoute,
  type Voice,
} from "./v3.js";

export type GenerateType = "image" | "video" | "lipsync" | "avatar" | "cutout" | "voice" | "music";
export const GENERATE_TYPES: readonly GenerateType[] = [
  "image",
  "video",
  "lipsync",
  "avatar",
  "cutout",
  "voice",
  "music",
];

export interface GenerateRequest {
  type: GenerateType;
  out: string;
  project?: string;
  prompt?: string;
  /** image: pictures the result is edited from or styled after. video: the person or things to keep in the shot. */
  references?: string[];
  /** video: speech as a reference, which the model re-paces. lipsync and avatar: the exact voice, kept as it is. */
  audio?: string;
  /** lipsync: the shot whose mouth is redone. cutout: the shot whose background is removed. */
  video?: string;
  /** video: a clip whose camera and body motion the shot follows (the original's same stretch, up to 15 s). */
  motion?: string;
  /** video: skip the one-shot check of the motion clip (a guide a person has looked at). */
  allowCuts?: boolean;
  /** video: regions of the motion clip blanked before it is sent (its drawn text), so the shot does not copy them. */
  masks?: Mask[];
  /** video: the shot starts from this picture. */
  firstFrame?: string;
  /** avatar: the photo of the person who speaks. */
  photo?: string;
  /** avatar: the person's own HeyGen avatar look, instead of a photo. */
  avatar?: string;
  /** avatar and voice: what is said. */
  script?: string;
  voice?: string;
  seconds?: number;
  aspect?: string;
  model?: string;
  instrumental?: boolean;
  bpm?: number;
}

/** A region of the motion clip in its pixels, and optionally the seconds of the clip it covers. */
export interface Mask {
  box: [number, number, number, number];
  window?: [number, number];
}

type Size = { width: number; height: number };
const RING_MOVED = 6;

/** `x,y,w,h` or `x,y,w,h,a-b` (seconds of the motion clip). */
export function parseMask(text: string): Mask {
  const m =
    /^\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*(?:,\s*(\d+(?:\.\d+)?)\s*-\s*(\d+(?:\.\d+)?)\s*)?$/.exec(
      text,
    );
  if (!m || Number(m[3]) <= 0 || Number(m[4]) <= 0)
    throw new Fix(`--mask ${text} is not x,y,w,h[,a-b]`, "--mask 190,405,700,175,1.0-2.7");
  const box: Mask["box"] = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
  return m[5] ? { box, window: [Number(m[5]), Number(m[6])] } : { box };
}

/**
 * A box's temporal median over about a second either side: moving text becomes the picture behind it. A stale box
 * takes the colours of its own frame instead, shrunk until no letter survives.
 */
function maskFilters(masks: Mask[], fps: number, stale: Mask[]): string {
  const radius = Math.min(127, Math.max(2, Math.round(fps)));
  const steps = masks.map((mask, i) => {
    const [x, y, w, h] = mask.box;
    const when = mask.window ? `:enable='between(t,${mask.window[0]},${mask.window[1]})'` : "";
    const [w2, h2] = [w - (w % 2), h - (h % 2)];
    const fill = stale.includes(mask)
      ? `scale=3:3:flags=area,scale=${w2}:${h2}:flags=bicubic`
      : `tmedian=radius=${radius}`;
    return `[v${i}]split[a${i}][b${i}];[b${i}]crop=${w2}:${h2}:${x}:${y},${fill}[m${i}];[a${i}][m${i}]overlay=${x}:${y}${when}[v${i + 1}]`;
  });
  return `[0:v]null[v0];${steps.join(";")}`;
}

/** The middle pixel change between two grey frames in a ring round a box. */
export function ringChange(
  a: Uint8Array,
  b: Uint8Array,
  width: number,
  [x, y, w, h]: Mask["box"],
): number {
  const height = a.length / width;
  const pad = Math.max(w, h) >> 1;
  const changes: number[] = [];
  for (let py = Math.max(0, y - pad); py < Math.min(height, y + h + pad); py += 4)
    for (let px = Math.max(0, x - pad); px < Math.min(width, x + w + pad); px += 4) {
      if (px >= x && px < x + w && py >= y && py < y + h) continue;
      const i = py * width + px;
      changes.push(Math.abs(a[i]! - b[i]!));
    }
  return changes.sort((m, n) => m - n)[changes.length >> 1] ?? 0;
}

/** Mean absolute pixel step inside a box and in a ring around it: the box holds more edges when inside > ring. */
export function structureRatio(
  gray: Uint8Array,
  width: number,
  box: [number, number, number, number],
): { inside: number; ring: number } {
  const height = gray.length / width;
  const [x0, y0, x1, y1] = [box[0], box[1], box[0] + box[2], box[1] + box[3]];
  const pad = Math.max(box[2], box[3]) >> 1;
  const sum = [0, 0];
  const n = [0, 0];
  for (let y = Math.max(0, y0 - pad); y < Math.min(height - 1, y1 + pad); y++)
    for (let x = Math.max(0, x0 - pad); x < Math.min(width - 1, x1 + pad); x++) {
      const k = x >= x0 && x < x1 && y >= y0 && y < y1 ? 0 : 1;
      const i = y * width + x;
      sum[k]! += Math.abs(gray[i]! - gray[i + 1]!) + Math.abs(gray[i]! - gray[i + width]!);
      n[k]!++;
    }
  return { inside: sum[0]! / (n[0] || 1), ring: sum[1]! / (n[1] || 1) };
}

interface Route<Body> extends JobRoute<Body> {
  body: (r: GenerateRequest, media: Media) => Body;
  /** Where the finished job keeps the file's URL. */
  urls: string[];
  ledger: "image" | "video" | "voice" | "bgm";
  ext: string[];
}

type Asset = AssetId | AssetBase64;
type Media = (path: string, kind: "image" | "audio" | "video") => Asset;
const NO_FILE: Asset = { type: "base64", media_type: "", data: "" };
const uploadedId = (asset: Asset): AssetId =>
  asset.type === "asset_id" ? asset : { type: "asset_id", asset_id: "" };

interface RequestBodies {
  image: ImageCreateRequest;
  video: CreateModelVideoRequest;
  lipsync: CreateLipsyncRequest;
  cutout: CreateBackgroundRemovalRequest;
  avatar: CreateVideoV3RequestBody;
  voice: CreateSpeechV3Request;
  music: MusicCreateRequest;
}

const DEFAULTS = {
  image: "nano-banana-2.1",
  video: "heygen-video-1",
  music: "lyria-3-pro",
} as const;
export const VENDOR_PRICED_IMAGES = new Set([
  "gpt-image-2.6",
  "gpt-image-2.6-flare",
  "minimax-h3-image",
  "minimax-h3-image-4k",
]);
const GPT_ASPECTS = ["1:1", "16:9", "9:16", "4:3", "3:4"];
const GEMINI_ASPECTS = [...GPT_ASPECTS, "3:2", "2:3", "21:9"];
const MINIMAX_ASPECTS = [...GPT_ASPECTS, "21:9"];
/** What /v3/images accepts from each model: its aspect ratios and how many reference pictures. */
const IMAGE_MODELS: Record<string, { aspects: string[]; references: number }> = {
  "nano-banana-2.1": { aspects: GEMINI_ASPECTS, references: 14 },
  "gpt-image-2.6": { aspects: GPT_ASPECTS, references: 16 },
  "gpt-image-2.6-flare": { aspects: GPT_ASPECTS, references: 16 },
  "minimax-h3-image": { aspects: MINIMAX_ASPECTS, references: 16 },
  "minimax-h3-image-4k": { aspects: MINIMAX_ASPECTS, references: 16 },
};
const RETIRED_IMAGE_MODELS: Record<string, string> = {
  "nano-banana-2": "nano-banana-2.1",
  "gpt-image-2.5": "gpt-image-2.6",
};
export const isVendorPriced = (r: GenerateRequest): boolean =>
  r.type === "image" && VENDOR_PRICED_IMAGES.has(r.model ?? "");
const AVATAR_MODELS = ["heygen-avatar-6", "heygen-avatar-6-turbo", "avatar_iv"] as const;
export type AvatarModel = (typeof AVATAR_MODELS)[number];
// avatar_iv is HeyGen's own default, sent as no engine at all.
const AVATAR_DEFAULT: AvatarModel = "heygen-avatar-6";
const isAvatar6 = (model: AvatarModel): boolean => model !== "avatar_iv";
const isAvatarModel = (model: string): model is AvatarModel =>
  AVATAR_MODELS.some((m) => m === model);

export function avatarModel(r: Pick<GenerateRequest, "model">): AvatarModel {
  const model = r.model;
  if (model !== undefined && !isAvatarModel(model))
    throw new Fix(
      `--model ${model} is not an avatar engine`,
      `--model ${AVATAR_MODELS.join(", --model ")}`,
    );
  return model ?? AVATAR_DEFAULT;
}

const NAMED_MISSING = new Set(["avatar_not_found", "voice_not_found", "asset_not_found"]);

export function avatar6Refusal(r: GenerateRequest, err: unknown): Fix | undefined {
  if (r.type !== "avatar" || !isAvatar6(avatarModel(r))) return undefined;
  if (!(err instanceof Fix) || !("status" in err) || err.status !== 404) return undefined;
  if ("code" in err && NAMED_MISSING.has(String(err.code))) return undefined;
  return new Fix(
    "Avatar 6 is not on for this account yet (HeyGen answered 404); nothing was charged",
    "run the same command with --model avatar_iv",
  );
}

const avatarEngine = (model: AvatarModel) => (isAvatar6(model) ? { engine: { type: model } } : {});

// Avatar IV refuses a motion prompt on a look recorded from video.
function avatarLookBody(avatarId: string, model: AvatarModel, prompt: string | undefined) {
  return {
    type: "avatar" as const,
    avatar_id: avatarId,
    ...avatarEngine(model),
    ...(prompt && isAvatar6(model) ? { motion_prompt: prompt } : {}),
  };
}
const VIDEO_RESOLUTION = "768p" as const;
/** HeyGen follows at most this many seconds of a guide clip; the rest is not sent. */
export const GUIDE_MAX_S = 15;
const MUSIC_LENGTHS = [30, 60, 120, 180];
/** The tempo range `--bpm` documents; HeyGen's spec gives lyria-3-pro's `bpm` no bounds of its own. */
const MUSIC_BPM = [60, 180] as const;
const VIDEO_SECONDS = [5, 15] as const;

export function videoSeconds(r: Pick<GenerateRequest, "seconds">): number {
  const seconds = r.seconds ?? VIDEO_SECONDS[0];
  const [min, max] = VIDEO_SECONDS;
  if (!Number.isInteger(seconds) || seconds < min || seconds > max)
    throw new Fix(
      `--seconds ${seconds} is not a shot length: a shot is ${min} to ${max} whole seconds`,
      `--seconds ${Math.min(max, Math.max(min, Math.round(seconds)))}, and chain longer shots from each one's last frame`,
    );
  return seconds;
}

function musicSeconds(r: GenerateRequest): number {
  const seconds = r.seconds ?? MUSIC_LENGTHS[0]!;
  if (!MUSIC_LENGTHS.includes(seconds))
    throw new Fix(
      `--seconds ${seconds} is not a music length: a track is ${MUSIC_LENGTHS.join(", ")} seconds long`,
      `--seconds ${MUSIC_LENGTHS.find((s) => s >= seconds) ?? MUSIC_LENGTHS.at(-1)!}, and trim it in the composition`,
    );
  return seconds;
}

function musicBpm(r: GenerateRequest): number | undefined {
  if (r.bpm === undefined) return undefined;
  const [min, max] = MUSIC_BPM;
  if (!(r.bpm >= min && r.bpm <= max))
    throw new Fix(
      `--bpm ${r.bpm} is outside ${min}–${max}`,
      `--bpm ${min}–${max}, or leave it out`,
    );
  return Math.round(r.bpm);
}

const need = <T>(value: T | undefined, flag: string, example: string): T => {
  if (value === undefined || value === "")
    throw new Fix(`${flag} is required for this type`, example);
  return value;
};

const ownEntry = <T>(table: Record<string, T>, name: string): T | undefined =>
  Object.hasOwn(table, name) ? table[name] : undefined;

function imageModel(r: GenerateRequest): string {
  const model = r.model ?? DEFAULTS.image;
  const replacement = ownEntry(RETIRED_IMAGE_MODELS, model);
  if (replacement) throw new Fix(`${model} is no longer offered here`, `--model ${replacement}`);
  const spec = ownEntry(IMAGE_MODELS, model);
  if (!spec)
    throw new Fix(
      `--model ${model} is not an image model here`,
      `--model ${Object.keys(IMAGE_MODELS).join("|")}`,
    );
  if (r.aspect && !spec.aspects.includes(r.aspect))
    throw new Fix(`${model} does not make ${r.aspect}`, `--aspect ${spec.aspects.join("|")}`);
  const refs = r.references?.length ?? 0;
  if (refs > spec.references)
    throw new Fix(
      `${model} takes at most ${spec.references} --reference pictures, not ${refs}`,
      `pass the ${spec.references} that matter most`,
    );
  return model;
}

const ROUTES: { [T in GenerateType]: Route<RequestBodies[T]> } = {
  image: {
    path: "/v3/images",
    start: (c, body, key, signal) => c.createImage({ body, idempotencyKey: key, signal }),
    status: (c, id, signal) => c.getImage({ generation_id: id, signal }),
    body: (r, media) => ({
      model: imageModel(r) as NanoBanana21Request["model"],
      prompt: need(r.prompt, "--prompt", '--prompt "the same room, empty, no text"'),
      num_images: 1,
      ...(r.aspect ? { aspect_ratio: r.aspect as NanoBanana21Request["aspect_ratio"] } : {}),
      ...(r.references?.length
        ? { reference_images: r.references.map((p) => media(p, "image")) }
        : {}),
    }),
    urls: ["images.0.url", "image_url", "url"],
    ledger: "image",
    ext: [".png", ".jpg", ".jpeg", ".webp"],
  },
  video: {
    path: "/v3/models/videos",
    start: (c, body, key, signal) => c.createModelVideo({ body, idempotencyKey: key, signal }),
    status: (c, id, signal) => c.getModelVideo({ video_id: id, signal }),
    // fallow-ignore-next-line complexity
    body: (r, media) => {
      const spoken = !!r.audio || !!r.references?.length || !!r.motion;
      if (spoken && r.firstFrame)
        throw new Fix(
          "--first-frame cannot be used with --reference, --audio or --motion",
          "a speaking shot takes the person as --reference and the voice as --audio",
        );
      if (r.firstFrame && r.aspect)
        throw new Fix(
          `--aspect ${r.aspect} cannot be used with --first-frame: the shot takes the first frame's shape`,
          `crop the first frame to ${r.aspect} and drop --aspect`,
        );
      const model = (r.model ?? DEFAULTS.video) as CreateModelVideoRequest["model"];
      const shot = {
        prompt: need(r.prompt, "--prompt", '--prompt "slow push in on the desk"'),
        duration: videoSeconds(r),
        // 1080p bills about twice 768p (2026-10-23, 5 s 9:16 jobs: text $0.10 vs $0.20, a reference picture $0.25
        // vs $0.45, a 1 s guide clip $0.30 vs $0.55), so every shot stays at 768p whatever the source's size.
        resolution: VIDEO_RESOLUTION,
      };
      if (r.firstFrame)
        return { model, mode: "image_to_video", ...shot, image: media(r.firstFrame, "image") };
      const aspect_ratio = (r.aspect ?? "16:9") as TextToVideoRequest["aspect_ratio"];
      if (!spoken) return { model, mode: "text_to_video", ...shot, aspect_ratio };
      return {
        model,
        mode: "reference_to_video",
        ...shot,
        aspect_ratio,
        ...(r.references?.length
          ? { reference_images: r.references.map((p) => media(p, "image")) }
          : {}),
        ...(r.audio ? { reference_audio: [media(r.audio, "audio")] } : {}),
        // One guide clip: HeyGen follows its camera and body motion, and takes the face from the references.
        ...(r.motion ? { reference_videos: [media(r.motion, "video")] } : {}),
      };
    },
    urls: ["video_url", "output.video_url", "url"],
    ledger: "video",
    ext: [".mp4", ".mov", ".webm"],
  },
  lipsync: {
    path: "/v3/lipsyncs",
    start: (c, body, key, signal) => c.createLipsyncV3({ body, idempotencyKey: key, signal }),
    status: (c, id, signal) => c.getLipsyncV3({ lipsync_id: id, signal }),
    body: (r, media) => ({
      video: uploadedId(media(need(r.video, "--video", "--video work/s01.mp4"), "video")),
      audio: uploadedId(media(need(r.audio, "--audio", "--audio work/s01.mp3"), "audio")),
      mode: "speed",
      enable_dynamic_duration: false,
      fps_mode: "cfr",
      keep_the_same_format: true,
    }),
    urls: ["video_url"],
    ledger: "video",
    ext: [".mp4"],
  },
  cutout: {
    path: "/v3/background-removals",
    start: (c, body, key, signal) =>
      c.createBackgroundRemoval({ body: { ...body, request_id: key }, signal }),
    status: (c, id, signal) => c.getBackgroundRemoval({ job_id: id, signal }),
    body: (r, media) => ({
      video: media(need(r.video, "--video", "--video assets/presenter.mp4"), "video"),
      layers: ["foreground"],
    }),
    urls: ["layers.foreground"],
    ledger: "video",
    ext: [".webm", ".mov"],
  },
  avatar: {
    path: "/v3/videos",
    start: (c, body, key, signal) => c.createVideo({ body, idempotencyKey: key, signal }),
    status: (c, id, signal) => c.getVideoV3({ video_id: id, signal }),
    body: (r, media) => ({
      ...(r.avatar
        ? avatarLookBody(r.avatar, avatarModel(r), r.prompt)
        : {
            type: "image" as const,
            image: media(need(r.photo, "--photo", "--photo assets/presenter.png"), "image"),
            ...avatarEngine(avatarModel(r)),
            ...(r.prompt ? { motion_prompt: r.prompt } : {}),
          }),
      ...(r.audio
        ? { audio_asset_id: uploadedId(media(r.audio, "audio")).asset_id }
        : {
            script: need(r.script, "--script", '--script "What they say"'),
            voice_id: need(r.voice, "--voice", "--voice <voice id or language>"),
          }),
      ...(r.aspect ? { aspect_ratio: r.aspect as VideoAspectRatio } : {}),
      resolution: "1080p",
      output_format: "mp4",
    }),
    urls: ["video_url"],
    ledger: "video",
    ext: [".mp4"],
  },
  voice: {
    // Speech answers in the request and takes no Idempotency-Key, so there is no status to poll.
    path: "/v3/voices/speech",
    start: (c, body, _key, signal) => c.createSpeechV3({ body, signal }),
    body: (r) => ({
      text: need(r.script, "--script", '--script "What the voice says"'),
      voice_id: need(r.voice, "--voice", "--voice <voice id or language>"),
    }),
    urls: ["audio_url"],
    ledger: "voice",
    ext: [".mp3", ".wav", ".m4a"],
  },
  music: {
    path: "/v3/audio/music",
    start: (c, body, key, signal) => c.createMusic({ body, idempotencyKey: key, signal }),
    status: (c, id, signal) => c.getMusic({ music_id: id, signal }),
    body: (r) => ({
      model: (r.model ?? DEFAULTS.music) as MusicCreateRequest["model"],
      prompt: need(r.prompt, "--prompt", '--prompt "warm lo-fi beat, soft keys"'),
      duration_seconds: musicSeconds(r),
      instrumental: r.instrumental ?? true,
      ...(r.bpm !== undefined ? { bpm: musicBpm(r) } : {}),
    }),
    urls: ["audio_url"],
    ledger: "bgm",
    ext: [".mp3"],
  },
};

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** The first URL at any of these dotted paths of a job. */
export function urlOf(job: Job, paths: string[]): string | null {
  for (const p of paths) {
    let v: unknown = job;
    for (const key of p.split("."))
      v = Array.isArray(v) ? v[Number(key)] : isRecord(v) ? v[key] : undefined;
    if (typeof v === "string" && /^https?:\/\//.test(v)) return v;
  }
  return null;
}

function needFile(path: string): void {
  if (!existsSync(path))
    throw new Fix(`no file at ${path}`, "pass a picture or sound from the project");
}

const FIT_2048 = "scale='min(2048,iw)':'min(2048,ih)':force_original_aspect_ratio=decrease";

const routeOf = <T extends GenerateType>(type: T): Route<RequestBodies[T]> => ROUTES[type];

function picturesOf(route: Pick<Route<unknown>, "body">, r: GenerateRequest): string[] {
  const paths: string[] = [];
  route.body(r, (path, kind) => {
    if (kind === "image") paths.push(path);
    return NO_FILE;
  });
  return paths;
}

const sharpOrNone = () => loadSharp("media-use pictures").catch(() => null);

/** Each picture upright and at most 2048 px, as a JPEG in `work`. sharp, not ffmpeg: a picture alone never needs it. */
async function shrunk(paths: string[], work: string): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!paths.length) return out;
  const sharp = await sharpOrNone();
  for (const path of new Set(paths)) {
    needFile(path);
    const to = join(work, `picture-${out.size}.jpg`);
    const viaFfmpeg = () =>
      runFfmpeg(["-y", ...ffmpegInput(path), "-vf", FIT_2048, "-q:v", "3", "-frames:v", "1", to]);
    if (!sharp) viaFfmpeg();
    else
      await sharp(path)
        .rotate()
        .resize(2048, 2048, { fit: "inside", withoutEnlargement: true })
        .jpeg({ quality: 90 })
        .toFile(to)
        .catch(viaFfmpeg);
    out.set(path, to);
  }
  return out;
}

/** A picture, sound or motion clip as the routes take it inline: pictures from `shrunk`, clips with masks filled. */
function inline(work: string, pictures: Map<string, string>, masks: Mask[] = []): Media {
  return (path, kind) => {
    needFile(path);
    const out =
      kind === "image"
        ? pictures.get(path)!
        : join(
            work,
            `in-${Math.random().toString(36).slice(2)}.${{ audio: "mp3", video: "mp4" }[kind]}`,
          );
    if (kind === "audio")
      runFfmpeg([
        ...["-y", ...ffmpegInput(path), "-vn", "-ac", "1"],
        ...["-c:a", "libmp3lame", "-b:a", "128k", out],
      ]);
    // A guide clip only needs its motion: 720 px on the long side, no sound, at most 15 s.
    else if (kind === "video") {
      const guide = masks.length ? ["-i", fillMasks(path, masks, work)] : ffmpegInput(path);
      const scale = "scale='if(gt(iw,ih),min(720,iw),-2)':'if(gt(iw,ih),-2,min(720,ih))'";
      runFfmpeg([
        ...["-y", ...guide, "-t", "15", "-an", "-vf", scale],
        ...["-c:v", "libx264", "-crf", "28", "-preset", "veryfast", "-pix_fmt", "yuv420p", out],
      ]);
    }
    return {
      type: "base64",
      media_type: { image: "image/jpeg", audio: "audio/mpeg", video: "video/mp4" }[kind],
      data: readFileSync(out).toString("base64"),
    };
  };
}

/** Files a route takes as asset ids, not inline. */
function assetsOf(r: GenerateRequest): string[] {
  if (r.type === "lipsync") return [r.video!, r.audio!];
  if (r.type === "cutout") return [r.video!];
  return r.type === "avatar" && r.audio ? [r.audio] : [];
}

/** Uploads them whole; the asset id of each path. */
async function uploaded(paths: string[]): Promise<Map<string, string>> {
  const ids = new Map<string, string>();
  if (!paths.length) return ids;
  const { createCloudClient } = await import("../cloud/index.js");
  const { uploadAssetViaDirectUpload } = await import("../cloud/upload.js");
  const { getMimeType } = await import("@hyperframes/studio-server");
  const client = await createCloudClient();
  for (const path of paths) {
    const asset = await uploadAssetViaDirectUpload({
      client,
      bytes: new Uint8Array(readFileSync(path)),
      filename: basename(path),
      contentType: getMimeType(path),
      idempotencyKey: randomUUID(),
    });
    ids.set(path, asset.asset_id);
  }
  return ids;
}

/**
 * The seconds where a new shot starts in a video's first `seconds`, and the length read. A cut within a frame of
 * either end leaves a stray frame, not a second shot, and does not count.
 */
function cutsInside(path: string, seconds?: number): { cuts: number[]; length: number } {
  const info = probeVideo(path);
  const clip = videoClip(info.path, 0, seconds, info);
  const { frames } = signatures(clip.input, clip.filters);
  const cuts = findCuts(frames)
    .filter((c) => c.frame > 1 && c.frame < frames.length - 1)
    .map((c) => round(c.frame / info.fps, 3));
  return { cuts, length: round(frames.length / info.fps, 3) };
}

/** The masks whose box, in `clip`'s frames, holds more edges than the picture around it at some sampled time. */
function structured(clip: string, guide: { width: number; height: number }, masks: Mask[]) {
  const { width: w, height: h } = probeVideo(clip);
  const gray = runFfmpeg([
    ...ffmpegInput(clip),
    "-vf",
    "fps=2",
    "-pix_fmt",
    "gray",
    "-f",
    "rawvideo",
    "-",
  ]);
  // The box as a fraction of the guide's frame, in the clip's pixels (its size and aspect may differ).
  const [kx, ky] = [w / guide.width, h / guide.height];
  return masks.flatMap((mask) => {
    const [bx, by, bw, bh] = mask.box;
    const box = [bx * kx, by * ky, bw * kx, bh * ky].map(Math.round) as Mask["box"];
    let worst = 0;
    for (let i = 0; (i + 1) * w * h <= gray.length; i++) {
      if (mask.window && (i / 2 < mask.window[0] || i / 2 > mask.window[1])) continue;
      const { inside, ring } = structureRatio(gray.subarray(i * w * h, (i + 1) * w * h), w, box);
      if (inside > 6 && inside > 1.5 * ring) worst = Math.max(worst, inside / (ring || 1));
    }
    return worst ? [{ mask, worst }] : [];
  });
}

/** The masks whose surroundings change, where the camera moves: a median over time would freeze old frames in them. */
function staleMasks(path: string, { width, height }: Size, masks: Mask[]): Mask[] {
  const gray = runFfmpeg([
    ...["-t", String(GUIDE_MAX_S), ...ffmpegInput(path)],
    ...["-vf", "fps=2", "-pix_fmt", "gray", "-f", "rawvideo", "-"],
  ]);
  const frame = (i: number) => gray.subarray(i * width * height, (i + 1) * width * height);
  const count = Math.floor(gray.length / (width * height));
  return masks.filter(({ box, window }) => {
    const seconds = Array.from({ length: Math.max(0, count - 1) }, (_, i) => i).filter(
      (i) => !window || (i / 2 >= window[0] - 1 && i / 2 <= window[1] + 1),
    );
    return seconds.some((i) => ringChange(frame(i), frame(i + 1), width, box) >= RING_MOVED);
  });
}

/** A copy of the guide with each mask's box filled: the temporal median, then the frame's colours where text stays put. */
function fillMasks(path: string, masks: Mask[], work: string): string {
  const info = probeVideo(path);
  const stale = staleMasks(path, info, masks);
  const encode = (input: string[], name: string, filter: string[]) => {
    const out = join(work, name);
    runFfmpeg([
      ...["-y", ...input, "-an"],
      ...filter,
      ...["-crf", "14", "-pix_fmt", "yuv420p", out],
    ]);
    return out;
  };
  const median = encode(ffmpegInput(path), "median.mp4", [
    ...["-t", "15", "-filter_complex", maskFilters(masks, info.fps, stale)],
    ...["-map", `[v${masks.length}]`],
  ]);
  const left = structured(median, info, masks).map((s) => s.mask);
  if (!left.length) return median;
  return encode(ffmpegInput(median), "filled.mp4", [
    ...["-filter_complex", maskFilters(left, info.fps, left)],
    ...["-map", `[v${left.length}]`],
  ]);
}

/**
 * HeyGen answers a 16:9 request at 1344x768 (1.75:1). The result is cropped, centred, to the requested ratio
 * (1344x756) rather than stretched; returns a note on what was done, or nothing when it already fits.
 */
function fitAspect(out: string, aspect: string): string | undefined {
  const [aw, ah] = aspect.split(":").map(Number);
  if (!aw || !ah) return;
  const { width, height } = probeVideo(out);
  const want = aw / ah;
  if (Math.abs(width / height - want) / want < 0.002) return;
  const even = (n: number) => n - (n % 2);
  const [w, h] =
    width / height > want ? [even(height * want), height] : [width, even(width / want)];
  ffmpegToFile(
    [
      ...["-y", ...ffmpegInput(out), "-vf", `crop=${w}:${h}`, "-c:v", "libx264", "-crf", "12"],
      ...["-preset", "slow", "-pix_fmt", "yuv420p", "-c:a", "copy"],
    ],
    out,
    [],
  );
  return `HeyGen returned ${width}x${height} for ${aspect}; cropped to ${w}x${h} (centre), not stretched`;
}

/** ffmpeg args copying picture and sound and dropping every other stream of `types`; none when there is no other. */
export function strayStreamRemux(input: string, types: readonly string[]): string[] | undefined {
  if (types.every((t) => t === "video" || t === "audio")) return;
  return ["-y", ...ffmpegInput(input), "-map", "0:v", "-map", "0:a?", "-c", "copy"];
}

/** Drops, in place by copy, the empty mov_text subtitle HeyGen's lipsync MP4 carries, which players trip on. */
export function dropStrayStreams(out: string): string | undefined {
  let types: string[];
  try {
    types = streamTypes(out);
  } catch {
    return;
  }
  const args = strayStreamRemux(out, types);
  if (!args) return;
  ffmpegToFile(args, out, []);
  const dropped = types.filter((t) => t !== "video" && t !== "audio");
  const kinds = [...new Set(dropped)].join(" and ");
  return `dropped ${dropped.length} ${kinds} stream${dropped.length > 1 ? "s" : ""} HeyGen added; picture and sound copied as they were`;
}

async function aspectOf(r: GenerateRequest, pictures: Map<string, string>): Promise<string> {
  if (r.aspect || !r.firstFrame) return r.aspect ?? "16:9";
  const sent = pictures.get(r.firstFrame)!;
  const sharp = await sharpOrNone();
  const { width, height } = sharp ? await sharp(sent).metadata() : probeVideo(sent);
  return `${width}:${height}`;
}

const MIN_SHOT_S = 0.15;

export function foldShort(cuts: number[], length: number): number[] {
  const kept = [...cuts];
  for (;;) {
    const edges = [0, ...kept, length];
    const short = edges.slice(1).findIndex((e, i) => e - edges[i]! < MIN_SHOT_S);
    if (short < 0 || !kept.length) return kept;
    kept.splice(short ? short - 1 : 0, 1);
  }
}

const COUNT = ["", "one", "two", "three", "four", "five", "six"];

/**
 * Refuses a --motion clip holding more than one shot before anything is sent: HeyGen follows the guide's cut into
 * a cut of its own, so each shot is its own generation.
 */
function checkGuide(r: Pick<GenerateRequest, "motion" | "allowCuts">): void {
  if (!r.motion || r.allowCuts) return;
  const found = cutsInside(r.motion, GUIDE_MAX_S);
  const { length } = found;
  const cuts = foldShort(found.cuts, length);
  if (!cuts.length) return;
  const s = (t: number) => t.toFixed(2);
  const and = (items: string[]) => `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`;
  const at =
    cuts.length > 1 ? `cuts at ${and(cuts.map((t) => `${s(t)} s`))}` : `a cut at ${s(cuts[0]!)} s`;
  const edges = [0, ...cuts, length];
  const shots = edges.slice(1).map((e, i) => `${i ? s(edges[i]!) : "0"}–${s(e)} s`);
  throw new Fix(
    `--motion ${r.motion} has ${at}`,
    `guide has ${at}: generate ${and(shots)} as ${COUNT[shots.length] ?? shots.length} shots, each with its own --motion clip, or pass --allow-cuts for a guide you have checked`,
  );
}

export type PickedVoice = Voice & { picked?: string };

export interface PickOptions {
  /** Record a language pick in the ledger so a re-run sends the same voice; false for --plan, which writes nothing. */
  keep?: boolean;
}

export async function voiceFor(
  r: GenerateRequest,
  opts: PickOptions = {},
): Promise<PickedVoice | undefined> {
  return r.type === "voice" || (r.type === "avatar" && !r.audio) ? pickVoice(r, opts) : undefined;
}

const VOICES_FIX =
  "run `npx hyperframes media-use voices` for the voice ids this account can use, or pass a language: --voice English";

/** A language `--voice` (English, zh-CN) picks HeyGen's first public voice in it, kept per account, type, language
 *  and project outside the project; anything else is a voice id looked up first, and refused, never swapped, if unknown. */
export async function pickVoice(r: GenerateRequest, opts: PickOptions = {}): Promise<PickedVoice> {
  if (!r.voice) {
    const listed = (await publicVoices("English", 6))
      .map((v) => `${v.voice_id} (${v.name}, ${v.gender ?? "?"})`)
      .join("; ");
    throw new Fix(
      "--voice is missing",
      `--voice <language>, e.g. --voice English, for HeyGen's first voice in it, or a voice id: ${listed}`,
    );
  }
  const language = knownLanguage(r.voice);
  if (!language) {
    const voice = await voiceById(r.voice.trim());
    if (!voice)
      throw new Fix(
        `--voice ${r.voice} is neither a language nor a HeyGen voice this account can use; nothing was charged`,
        VOICES_FIX,
      );
    return voice;
  }
  const scope = await senderScope();
  if (!scope)
    throw new Fix(
      "HeyGen did not say which account this sign-in is, so a voice picked now could differ on a re-run",
      "run the same command again in a minute; pass --voice <voice id> to skip the pick",
    );
  const project = r.project ?? projectOf(dirname(resolve(r.out)));
  const request = idempotencyKey("voice-pick", [r.type, language.toLowerCase(), scope]);
  const another = "pass --voice <voice id> to choose another";
  const kept = keptVoice(project, request);
  if (kept)
    return {
      ...kept,
      picked: `the voice this account picked earlier for --voice ${language} in this project, kept in its own config folder; ${another}`,
    };
  const picked = `the first public ${language} voice HeyGen listed, kept for --voice ${language} in this project; ${another}`;
  const [voice] = await publicVoices(language, 1);
  const named = voice?.language?.toLowerCase() === language.toLowerCase();
  if (!voice || (!named && voice.language?.toLowerCase() === "multilingual"))
    throw new Fix(
      `HeyGen has no public voice for ${r.voice}${voice ? ` (it offered a ${voice.language} one)` : ""}`,
      "--voice <the language's English name, e.g. English or Chinese>, or --voice <voice id>",
    );
  if (opts.keep !== false) keepVoice(project, request, voice);
  return { ...voice, picked };
}

const LANGUAGE_TAG = /^([a-z]{2,3})(?:[-_][a-z0-9]{2,8})*$/i;
const LANGUAGE_NAMES = new Intl.DisplayNames(["en"], { type: "language", fallback: "none" });
const HEYGEN_ONLY_LANGUAGES = ["Multilingual"];
const CODES_WITHOUT_TWO_LETTER_FORM = ["fil", "yue", "haw", "ceb", "hmn", "nan", "wuu"];
let languageNames: Map<string, string> | undefined;

function namesOfLanguages(): Map<string, string> {
  if (languageNames) return languageNames;
  const names = new Map<string, string>();
  const letters = [..."abcdefghijklmnopqrstuvwxyz"];
  const codes = letters.flatMap((a) => letters.map((b) => a + b));
  for (const code of [...codes, ...CODES_WITHOUT_TWO_LETTER_FORM]) {
    const name = LANGUAGE_NAMES.of(code);
    if (name) names.set(name.toLowerCase(), name);
  }
  for (const name of HEYGEN_ONLY_LANGUAGES) names.set(name.toLowerCase(), name);
  return (languageNames = names);
}

function knownLanguage(spelled: string): string | undefined {
  const text = spelled.trim();
  const tag = LANGUAGE_TAG.exec(text);
  const coded = tag ? LANGUAGE_NAMES.of(tag[1]!.toLowerCase()) : undefined;
  return coded ?? namesOfLanguages().get(text.toLowerCase());
}

export function checkOutInside(out: string, cwd = process.cwd()): string | undefined {
  const project = projectOf(cwd) ?? undefined;
  const root = project ?? resolve(cwd);
  const rel = relative(root, resolve(cwd, out));
  if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel))
    throw new Fix(
      `--out ${out} is outside the project (${root}); nothing was made`,
      `--out assets/<name>${extname(out) || ".<ext>"}, a path inside the project`,
    );
  return project;
}

function checkGenerationFiles(out: string, project: string | null, inputs: string[]): void {
  assertSeparateOutput(out, inputs);
  if (
    project &&
    [manifestPath(project), indexPath(project)].some((path) => outputConflict(path, inputs, "file"))
  ) {
    throw new Fix(
      "A project record would overwrite an input file",
      "keep the inputs separate from the project's manifest and index",
    );
  }
}

/** What the real call would refuse, checked without sending anything: `--plan` prices only a request that would run.
 *  The route's body runs with a stand-in for the media, so its required flags and conflicts are checked as sent. */
export function checkRequest(r: GenerateRequest) {
  const route = routeOf(r.type);
  if (!route.ext.includes(extname(r.out).toLowerCase()))
    throw new Fix(`--out ${r.out} does not fit a ${r.type}`, `--out assets/name${route.ext[0]}`);
  if (r.masks?.length && !r.motion)
    throw new Fix("--mask blanks regions of the --motion clip", "pass --motion with --mask");
  route.body(r, (path) => {
    needFile(path);
    return NO_FILE;
  });
  // The project record lists supplied files even when the selected route ignores them.
  const inputs = [
    r.video,
    r.audio,
    r.motion,
    r.photo,
    r.firstFrame,
    ...(r.references ?? []),
  ].filter((path): path is string => !!path);
  const out = resolve(r.out);
  const project = r.project ?? projectOf(dirname(out));
  checkGenerationFiles(out, project, inputs);
  checkGuide(r);
  return { inputs, out, project };
}

export interface Generated {
  out: string;
  type: GenerateType;
  job: string;
  route: string;
  ledger?: string;
  /** video: seconds where HeyGen cut inside the returned shot; null when the file could not be read. */
  cuts_inside?: number[] | null;
  /** What was changed or looks wrong in the result: a crop to the requested aspect, text that may have come back. */
  notes?: string[];
  charged_credits?: number;
  ms?: { upload: number; heygen: number; download: number };
}

// fallow-ignore-next-line complexity
export async function generate(
  r: GenerateRequest,
  onWait?: (status: string) => void,
  credits?: number,
): Promise<Generated> {
  const { inputs, out, project } = checkRequest(r);
  const route = routeOf(r.type);
  await refusePlaylistLeavingItsFolder([
    ...assetsOf(r),
    ...picturesOf(route, r),
    r.motion,
    r.audio,
  ]);
  makeOutputFolder(dirname(out));
  const work = mkdtempSync(join(tmpdir(), "hf-generate-"));
  try {
    const sources = assetsOf(r);
    const began = Date.now();
    const ids = await uploaded(sources);
    const sentAt = Date.now();
    const pictures = await shrunk(picturesOf(route, r), work);
    const local = inline(work, pictures, r.masks);
    const body = route.body(r, (path, kind) =>
      ids.has(path) ? { type: "asset_id", asset_id: ids.get(path)! } : local(path, kind),
    );
    // An asset id is new on every upload; the files say whether this is the same job.
    const sent = [...ids.values()].reduce((t, id) => t.replaceAll(id, ""), JSON.stringify(body));
    const key = idempotencyKey(route.path, [...sources.map((p) => readFileSync(p)), sent]);
    const job = await runJob(route, body, key, {
      log: {
        projectDir: project ?? process.cwd(),
        what: `generate ${r.type} ${relative(project ?? ".", out)}`,
        outputFolder: dirname(out),
      },
      onWait: (j) => onWait?.(j.status),
      timeoutMs: 30 * 60_000,
      credits,
      vendorPriced: isVendorPriced(r),
    }).catch((err: unknown) => {
      throw avatar6Refusal(r, err) ?? err;
    });
    const doneAt = Date.now();
    const url = urlOf(job, route.urls);
    if (!url)
      throw new Fix(
        `HeyGen finished job ${job.id} without a file URL`,
        "run the same command again; it re-reads the job",
      );
    const res = await fetch(url, { signal: AbortSignal.timeout(300_000) });
    if (!res.ok)
      throw new Fix(
        `could not download the result (${res.status})`,
        "run the same command again; it re-reads the job",
      );
    const downloaded = Buffer.from(await res.arrayBuffer());
    checkGenerationFiles(out, project, inputs);
    replaceFileAtomically(out, downloaded);
    const ms = { upload: sentAt - began, heygen: doneAt - sentAt, download: Date.now() - doneAt };
    const charged = chargedCredits(job);
    const notes: string[] = [];
    if (route.ledger === "video")
      try {
        const note = dropStrayStreams(out);
        if (note) notes.push(note);
      } catch (e) {
        notes.push(
          `kept HeyGen's extra streams, could not drop them: ${e instanceof Error ? e.message : e}`,
        );
      }
    // HeyGen sometimes cuts inside a shot on its own; the shot is paid for and kept, the cuts are reported.
    let cuts: number[] | null | undefined;
    if (r.type === "video")
      try {
        cuts = cutsInside(out).cuts;
      } catch {
        cuts = null;
      }
    if (r.type === "video")
      try {
        const note = fitAspect(out, await aspectOf(r, pictures));
        if (note) notes.push(note);
      } catch (e) {
        notes.push(`kept HeyGen's size, could not crop: ${e instanceof Error ? e.message : e}`);
      }
    if (r.masks?.length && r.motion)
      try {
        for (const { mask, worst } of structured(out, probeVideo(r.motion), r.masks))
          notes.push(
            `mask ${mask.box.join(",")} still shows structure in the result (${worst.toFixed(1)}x its surroundings): the text may have come back, regenerate without the guide`,
          );
      } catch {
        notes.push("could not check the masked boxes of the result");
      }
    let ledger: string | undefined;
    if (project) {
      const { regenerateIndex } = await import("../media-use/lib/index-gen.mjs");
      const describe = (p?: string) =>
        p ? relative(project, resolve(p)).split("\\").join("/") : undefined;
      ledger = recordInPlace(project, {
        type: route.ledger,
        path: relative(project, out).split("\\").join("/"),
        source: "generated",
        description: r.prompt ?? r.script ?? r.type,
        provenance: {
          provider: "heygen",
          route: route.path,
          model:
            ("model" in body ? body.model : null) ?? (r.type === "avatar" ? avatarModel(r) : null),
          job: job.id,
          prompt: r.prompt ?? null,
          ...(r.references?.length ? { references: r.references.map(describe) } : {}),
          ...(r.firstFrame ? { first_frame: describe(r.firstFrame) } : {}),
          ...(r.photo ? { photo: describe(r.photo) } : {}),
          ...(r.avatar ? { avatar: r.avatar } : {}),
          ...(r.audio ? { audio: describe(r.audio) } : {}),
          ...(r.video ? { video: describe(r.video) } : {}),
          ...(r.motion ? { motion: describe(r.motion) } : {}),
          ...(r.masks?.length
            ? { motion_masks: r.masks.map((m) => [...m.box, ...(m.window ?? [])]) }
            : {}),
          ...(r.voice ? { voice: r.voice } : {}),
          ...(cuts !== undefined ? { cuts_inside: cuts } : {}),
          ...(charged !== undefined ? { charged_credits: charged } : {}),
        },
      }).id;
      regenerateIndex(project);
    }
    return {
      out,
      type: r.type,
      job: job.id,
      route: route.path,
      ms,
      ...(ledger ? { ledger } : {}),
      ...(cuts !== undefined ? { cuts_inside: cuts } : {}),
      ...(notes.length ? { notes } : {}),
      ...(charged !== undefined ? { charged_credits: charged } : {}),
    };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
