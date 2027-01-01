import { describe, expect, it } from "vitest";
import {
  AUDIO_FX_TYPES,
  audioAttributeShapeError,
  MAX_AUDIO_FX_CHAIN_NODES as LINT_MAX_AUDIO_FX_CHAIN_NODES,
} from "@hyperframes/lint";
import { parseAutomation } from "./audioAutomation";
import { HF_AUDIO_FX_IDS, MAX_AUDIO_FX_CHAIN_NODES, parseAudioFxChain } from "./audioFx";

const PARSERS = { "data-automation": parseAutomation, "data-fx-chain": parseAudioFxChain } as const;

const accepts = (attr: keyof typeof PARSERS, json: string) => {
  try {
    PARSERS[attr](json);
    return true;
  } catch {
    return false;
  }
};

describe("lint's audio attribute envelope matches the renderer's parsers", () => {
  it("shares the same chain node limit between lint and parser", () => {
    expect(LINT_MAX_AUDIO_FX_CHAIN_NODES).toBe(MAX_AUDIO_FX_CHAIN_NODES);
  });

  it.each([
    "volume",
    "rate",
    "fx.n1.frequency",
    "fx.preset.warm",
    "",
    "Volume",
    "voiceover",
    "#amusic",
    "hf-a-music",
    "#bed.volume",
    "fx",
    "fx.n1",
    "fx..frequency",
    "fx.n1.",
    "fx.preset.",
    "fx.n1.frequency.x",
    "gx.n1.frequency",
  ])("lane target %j: lint flags it exactly when the render refuses it", (target) => {
    const json = JSON.stringify({ version: 1, lanes: [{ target, points: [] }] });
    expect(audioAttributeShapeError("data-automation", json) === null).toBe(
      accepts("data-automation", json),
    );
  });

  it("knows every effect the renderer has, and no other", () => {
    expect([...AUDIO_FX_TYPES].sort()).toEqual([...HF_AUDIO_FX_IDS].sort());
  });

  it.each([
    [
      "data-automation",
      '{"version": 1, "lanes": [{"target": "volume", "points": [{"t": 0, "v": 1}]}]}',
    ],
    ["data-automation", '{"version": 1, "lanes": []}'],
    ["data-automation", '{"lanes": [{"target": "volume", "points": [{"t": 0, "v": 1}]}]}'],
    ["data-automation", '{"version": null, "lanes": []}'],
    ["data-automation", '{"lanes": [{"target": "volume"}]}'],
    ["data-automation", '{"lanes": []}'],
    ["data-automation", '{"version": 2, "lanes": []}'],
    ["data-automation", '{"version": "1", "lanes": []}'],
    ["data-automation", "{version: 1}"],
    ["data-automation", "null"],
    ["data-automation", '{"version": 1}'],
    ["data-automation", '{"version": 1, "lanes": [null]}'],
    ["data-automation", '{"version": 1, "lanes": [{"target": "volume"}]}'],
    ["data-automation", '{"version": 1, "lanes": [{"points": []}]}'],
    ["data-fx-chain", '{"version": 1, "nodes": [{"type": "highpass", "params": {}}]}'],
    ["data-fx-chain", '{"version": 1, "nodes": []}'],
    ["data-fx-chain", '{"nodes": []}'],
    ["data-fx-chain", '{"version": 1}'],
    ["data-fx-chain", '{"version": 1, "nodes": ["x"]}'],
    ["data-fx-chain", '{"version": 1, "nodes": [{"id": "n1"}]}'],
    ["data-fx-chain", '{"version": 1, "nodes": [{"type": "sparkle"}]}'],
    [
      "data-fx-chain",
      JSON.stringify({ version: 1, nodes: Array.from({ length: 64 }, () => ({ type: "gain" })) }),
    ],
    [
      "data-fx-chain",
      JSON.stringify({ version: 1, nodes: Array.from({ length: 65 }, () => ({ type: "gain" })) }),
    ],
  ] as const)("%s %s: lint flags it exactly when the render refuses it", (attr, json) => {
    expect(audioAttributeShapeError(attr, json) === null).toBe(accepts(attr, json));
  });
});
