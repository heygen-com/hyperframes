import { heygenSounds } from "./heygen-search.mjs";

export const bgmProvider = {
  async search(intent) {
    const results = await heygenSounds(intent, { type: "music" });
    if (!results) return null;
    const [best, ...rest] = results.map((row) => trackResult(row, intent));
    return { ...best, alternatives: rest };
  },
};

function trackResult(row, intent) {
  return {
    url: row.audio_url,
    source: "search",
    // ext derived from audio_url by resolve.mjs — catalog tracks are .mp3 or .wav
    metadata: {
      description: row.description || intent,
      duration: row.duration || null,
      provider: "heygen.audio.sounds",
      provenance: { track_id: row.id, score: row.score, query: intent },
    },
  };
}
