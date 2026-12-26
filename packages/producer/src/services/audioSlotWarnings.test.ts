import { afterEach, describe, expect, it, vi } from "vitest";
import { shortenedAudioSlotWarnings } from "./audioSlotWarnings.js";

const pop = (id: string) => ({
  id,
  src: "assets/audio/pop_a.wav",
  duration: 0.5,
  maxDuration: 0.26,
});

describe("shortenedAudioSlotWarnings", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("keeps the one-clip warning as it was", () => {
    expect(shortenedAudioSlotWarnings([pop("fx0")])).toEqual([
      '[compile] Audio "fx0" (assets/audio/pop_a.wav) is 0.26s but its data-duration is 0.50s, ' +
        "so the slot is shortened to the media length. Set data-duration to ~0.26s, trim " +
        "data-media-start, or use a longer/looping source if that isn't intended.",
    ]);
  });

  it("prints one line for a sound placed on many clips with the same slot", () => {
    const warnings = shortenedAudioSlotWarnings(
      Array.from({ length: 52 }, (_, i) => pop(`fx${i}`)),
    );
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContain(
      'Audio "fx0", "fx1", "fx2" and 49 more (assets/audio/pop_a.wav) is 0.26s but the ' +
        "data-duration of all 52 is 0.50s, so each slot is shortened",
    );
  });

  it("keeps a separate line per source and per slot length, in first-seen order", () => {
    const warnings = shortenedAudioSlotWarnings([
      pop("fx0"),
      { id: "bed", src: "assets/audio/bed.mp3", duration: 30, maxDuration: 22.1 },
      { ...pop("fx1"), duration: 1 },
      pop("fx2"),
    ]);
    expect(warnings.map((line) => line.slice(0, 40))).toEqual([
      '[compile] Audio "fx0", "fx2" (assets/aud',
      '[compile] Audio "bed" (assets/audio/bed.',
      '[compile] Audio "fx1" (assets/audio/pop_',
    ]);
  });

  it("leaves the query string of a signed source URL out of the warning", () => {
    const [warning] = shortenedAudioSlotWarnings([
      { ...pop("fx0"), src: "https://cdn.example.com/pop.wav?token=secret" },
    ]);
    expect(warning).toContain("https://cdn.example.com/pop.wav");
    expect(warning).not.toContain("secret");
  });

  it("leaves the file name out when the host turned file names off", () => {
    vi.stubEnv("PRODUCER_FILE_NAMES_IN_ERRORS", "false");
    const [warning] = shortenedAudioSlotWarnings([pop("fx0"), pop("fx1")]);
    expect(warning).toContain('Audio "fx0", "fx1" (….wav) is 0.26s');
  });
});
