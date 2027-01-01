import { heygenSounds } from "./heygen-search.mjs";
import { OpenverseUnavailableError, searchOpenverseSfx } from "./openverse.mjs";
import { terminalText } from "./terminal-text.mjs";

export const OPENVERSE_SFX_PROVIDER = "openverse.audio";

// Good effects score about 0.6-0.8, many under the server's default floor of 0.7, so the floor is lowered; a
// match under SFX_CONFIDENT_SCORE is still returned, flagged so the caller listens before placing it. Nonsense
// words still come back at 0.48-0.59 (2026-12 sample: "xqzv blorptank frumious" 0.585, "asdf qwer zxcv" 0.568),
// so the confident score sits above them; a few real but vague asks ("rain" 0.53) are flagged too.
export const SFX_MIN_SCORE = 0.4;
export const SFX_CONFIDENT_SCORE = 0.6;

export function scoreMatch(score) {
  const known = typeof score === "number" ? score : null;
  return {
    score: known,
    min_score: SFX_MIN_SCORE,
    low_confidence: known === null || known < SFX_CONFIDENT_SCORE,
  };
}

export const heygenSfxProvider = {
  async search(intent) {
    const results = await heygenSounds(intent, {
      type: "sound_effects",
      minScore: SFX_MIN_SCORE,
      onEmpty: () =>
        console.error(
          terminalText(
            `media-use: HeyGen sound search matched nothing for "${intent}" at min score ${SFX_MIN_SCORE}; trying the next source`,
          ),
        ),
    });
    if (!results) return null;
    const [best, ...rest] = results.map((row) => soundResult(row, intent));
    return { ...best, alternatives: rest };
  },
};

function soundResult(row, intent) {
  return {
    url: row.audio_url,
    source: "search",
    match: scoreMatch(row.score),
    metadata: {
      description: row.description || intent,
      duration: row.duration || null,
      provider: "heygen.audio.sounds",
      provenance: { track_id: row.id, score: row.score, query: intent },
    },
  };
}

export const sfxProvider = {
  async search(intent) {
    let sound;
    try {
      sound = await searchOpenverseSfx(intent);
    } catch (error) {
      if (!(error instanceof OpenverseUnavailableError)) throw error;
      console.error(terminalText(`media-use: ${error.message}; using the bundled sound effects`));
      return null;
    }
    if (!sound) return null;
    return {
      url: sound.url,
      ext: sound.ext,
      source: "search",
      metadata: {
        description: sound.title || intent,
        duration: sound.durationS,
        provider: OPENVERSE_SFX_PROVIDER,
        provenance: {
          openverse_id: sound.id,
          license: sound.license,
          credit: sound.credit,
          source_url: sound.sourceUrl,
        },
      },
    };
  },
};
