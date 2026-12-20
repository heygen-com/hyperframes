// Prices before a paid call, from the HyperFrames app's creation pricing. HeyGen charges in units of $1/60, rounded
// up; the label rounds up to the cent. Routes HeyGen does not price ahead say so instead of guessing.
import { Fix, probeSeconds, probeVideo, round } from "../measure/media.js";
import {
  avatarModel,
  GUIDE_MAX_S,
  VENDOR_PRICED_IMAGES,
  videoSeconds,
  type AvatarModel,
  type GenerateRequest,
} from "./generate.js";
import { limitCheck } from "./v3.js";

export interface Price {
  usd: number | null;
  /** The list price before HeyGen's unit rounding. */
  list: number | null;
  /** What a HyperFrames plan charges, before rounding up to a whole credit. */
  credits: number | null;
  basis: string;
}

const UNIT = 1 / 60;
const charged = (usd: number) => Math.ceil(usd / UNIT - 1e-9) * UNIT;
const cents = (usd: number) => Math.ceil(charged(usd) * 100 - 1e-9) / 100;
const HF_CREDITS_PER_USD = 1000;
const at = (list: number, basis: string, credits = list * HF_CREDITS_PER_USD): Price => ({
  usd: cents(list),
  list,
  credits,
  basis,
});

const GPT_IMAGE: Record<string, number> = {
  "1:1": 0.05268,
  "16:9": 0.0396,
  "9:16": 0.0396,
  "4:3": 0.03612,
  "3:4": 0.03612,
};
const GPT_REFERENCE = 0.0125;
const NANO_2_1_IMAGE = 0.0336;
const NANO_2_1_REFERENCE = 0.00168;
const MINIMAX_IMAGE: Record<string, number> = {
  "minimax-h3-image": 0.025,
  "minimax-h3-image-4k": 0.07,
};
const MINIMAX_REFERENCE = 0.015;
// An API key pays 1.5x the vendor price; the price book's hf_image rows charge it x1.103 serving overhead x1.5.
const API_IMAGE_MARKUP = 1.5;
const HF_IMAGE_MARKUP = 1.103 * 1.5;
const MARKUPS = "x1.5 on an API key, x1.6545 in HyperFrames credits";
const image = (vendorUsd: number, basis: string): Price =>
  at(
    vendorUsd * API_IMAGE_MARKUP,
    `${basis}; vendor price ${MARKUPS}`,
    vendorUsd * HF_IMAGE_MARKUP * HF_CREDITS_PER_USD,
  );
const VIDEO_768P_PER_S = 0.018;
// A reference shot (pictures, voice or guide clip) bills more, and its guide clip's seconds bill too: measured
// 2026-10-23 from the wallet, 5 s with a picture $0.25, 10 s $0.50, 5 s with a 1 s guide $0.30, with a 3 s guide $0.40.
const VIDEO_REF_768P_PER_S = 0.05;
// A reference shot's first two pictures are included; each one after them bills on its own line.
const VIDEO_INCLUDED_IMAGES = 2;
const VIDEO_EXTRA_IMAGE = 0.02;
// The price book's HyperFrames rows (experiment-framework price_book rules.json, 2026-10-30).
const HF_VIDEO_768P_PER_S = 18;
const HF_VIDEO_REF_768P_PER_S = 50;
const HF_VIDEO_EXTRA_IMAGE = 20;
type AvatarRate = { photo: number; look: number };
const AVATAR_1080P_PER_MIN: Record<
  AvatarModel,
  { label: string; usd: AvatarRate; credits: AvatarRate }
> = {
  avatar_iv: {
    label: "Avatar IV",
    usd: { photo: 2.31, look: 4.83 },
    credits: { photo: 1155, look: 2415 },
  },
  "heygen-avatar-6": {
    label: "Avatar 6",
    usd: { photo: 6, look: 6 },
    credits: { photo: 3000, look: 3000 },
  },
  "heygen-avatar-6-turbo": {
    label: "Avatar 6 Turbo",
    usd: { photo: 3, look: 3 },
    credits: { photo: 1500, look: 1500 },
  },
};
// Billed on the whole video, not the voice: measured 2026-11-01, a 13.75 s shot took 97 credits.
const HF_LIPSYNC_SPEED_PER_S = 7;
const MUSIC_PER_TRACK = 0.08;
const SCRIPT_WORDS_PER_S = 2;
const HF_TTS_PER_S = 1;
const SPEECH_CHARS_PER_S = { zh: 5, en: 15 };
// Han, kana and Hangul are spoken about a syllable a character, at the zh rate. Chinese and
// Japanese put no spaces between words, so counting words would make a long script one word.
const SYLLABIC = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu;

function scriptLength(script: string) {
  const syllables = script.match(SYLLABIC)?.length ?? 0;
  const words = script
    .replace(SYLLABIC, " ")
    .split(/\s+/)
    .filter((word) => /[\p{L}\p{N}]/u.test(word)).length;
  const counted = [words ? `${words} words` : "", syllables ? `${syllables} syllables` : ""];
  return {
    syllables,
    words,
    other: script.length - syllables,
    label: counted.filter(Boolean).join(" and ") || "0 words",
  };
}

// fallow-ignore-next-line complexity
export function priceOf(r: GenerateRequest): Price {
  switch (r.type) {
    case "image": {
      const refs = r.references?.length ?? 0;
      const model = r.model ?? "nano-banana-2.1";
      if (model === "nano-banana-2.1")
        return image(
          NANO_2_1_IMAGE + refs * NANO_2_1_REFERENCE,
          "nano-banana-2.1, $0.0336 an image and $0.00168 a reference",
        );
      if (!VENDOR_PRICED_IMAGES.has(model))
        return { usd: null, list: null, credits: null, basis: `${model}, not priced ahead` };
      const aspect = r.aspect ?? "16:9";
      const minimax = MINIMAX_IMAGE[model];
      const each = minimax ?? GPT_IMAGE[aspect] ?? GPT_IMAGE["16:9"]!;
      const reference = minimax === undefined ? GPT_REFERENCE : MINIMAX_REFERENCE;
      const list = each + refs * reference;
      const about = Math.ceil(list * HF_IMAGE_MARKUP * HF_CREDITS_PER_USD - 1e-9);
      return image(
        list,
        `${model} at ${aspect}, about ${about} credits (charged on the vendor's bill), with about $${reference} a reference`,
      );
    }
    case "video": {
      const seconds = videoSeconds(r);
      if (r.audio || r.references?.length || r.motion) {
        const guide = r.motion ? Math.min(GUIDE_MAX_S, probeVideo(r.motion).pictureDuration) : 0;
        const extra = Math.max(0, (r.references?.length ?? 0) - VIDEO_INCLUDED_IMAGES);
        const billed = seconds + guide;
        return at(
          billed * VIDEO_REF_768P_PER_S + extra * VIDEO_EXTRA_IMAGE,
          `heygen-video-1 reference shot at 768p, ${seconds} s${guide ? ` and the ${round(guide, 2)} s guide` : ""} at $0.05 a second${extra ? `, ${extra} extra pictures at $0.02` : ""}`,
          billed * HF_VIDEO_REF_768P_PER_S + extra * HF_VIDEO_EXTRA_IMAGE,
        );
      }
      return at(
        seconds * VIDEO_768P_PER_S,
        `heygen-video-1 at 768p, ${seconds} s at $0.018 a second`,
        seconds * HF_VIDEO_768P_PER_S,
      );
    }
    case "lipsync": {
      const seconds = r.video ? probeVideo(r.video).pictureDuration : 0;
      return {
        usd: null,
        list: null,
        credits: seconds * HF_LIPSYNC_SPEED_PER_S,
        basis: `lipsync at speed, ${round(seconds, 2)} s at ${HF_LIPSYNC_SPEED_PER_S} credits a second`,
      };
    }
    case "avatar": {
      const script = scriptLength(r.script ?? "");
      const seconds = r.audio
        ? probeSeconds(r.audio)
        : Math.max(
            1,
            Math.floor(
              script.words / SCRIPT_WORDS_PER_S + script.syllables / SPEECH_CHARS_PER_S.zh,
            ),
          );
      const rate = AVATAR_1080P_PER_MIN[avatarModel(r)];
      const source = r.avatar ? "look" : "photo";
      return at(
        (seconds * rate.usd[source]) / 60,
        `${rate.label} avatar video at 1080p, about ${round(seconds, 1)} s${r.audio ? "" : ` from ${script.label}`} at $${rate.usd[source].toFixed(2)} a minute`,
        (seconds * rate.credits[source]) / 60,
      );
    }
    case "cutout":
      return {
        usd: null,
        list: null,
        credits: null,
        basis:
          "background removal is not priced ahead: HeyGen says what it charged only after the job, as charged_credits in the result",
      };
    case "music":
      return at(MUSIC_PER_TRACK, "lyria-3-pro, $0.08 a track");
    case "voice": {
      const script = scriptLength(r.script ?? "");
      const seconds =
        script.syllables / SPEECH_CHARS_PER_S.zh + script.other / SPEECH_CHARS_PER_S.en;
      return {
        usd: null,
        list: null,
        credits: seconds * HF_TTS_PER_S,
        basis: `about ${round(seconds, 1)} s of speech at ${HF_TTS_PER_S} credit a second, an estimate: it is charged per character`,
      };
    }
  }
}

// No HeyGen unit rounding here, only up to a whole credit: the price book rounds a call's lines once. Still an estimate.
export const creditsOf = (p: Price): number | null =>
  p.credits === null ? null : Math.ceil(p.credits - 1e-9);

/** Refuses, before anything is sent, a call past the limit; a vendor-priced image is checked at its estimate + 10%. */
export function checkLimit(
  credits: number | null,
  limit: number | undefined,
  vendorPriced = false,
): void {
  if (limit === undefined) return;
  const fix =
    "tell the person what their limit leaves out, then ask whether to raise it or make the video without this piece";
  if (credits === null)
    throw new Fix(
      `this call cannot be priced ahead, so it cannot be kept under --max-credits ${limit}; nothing was made`,
      fix,
    );
  const { checked, about } = limitCheck(credits, vendorPriced);
  if (checked > limit)
    throw new Fix(
      `this call is ${about}, over --max-credits ${limit}; nothing was made or charged`,
      fix,
    );
}
