/**
 * `packages/core/schemas/timeline-import.json` is the published definition of the file `hyperframes
 * init --timeline` reads; `parseTimelineImport` is the code that actually reads it. Two descriptions of
 * one format drift, so this pins them together:
 *
 * - a fixture typed `Required<...>` for every field the parser knows, so a field added to the code
 *   is a compile error here until it is listed, then a validation failure until the schema declares it;
 * - a table of valid and invalid files, each judged by BOTH, which must agree;
 * - the rules a JSON Schema cannot state, pinned as the places where they differ on purpose;
 */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Ajv2020 } from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";
import {
  parseTimelineImport,
  TIMELINE_IMPORT_SCHEMA,
  type ImportClip,
  type ImportSequence,
  type ImportTimeline,
  type ImportTransition,
} from "@hyperframes/core/timeline-import";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
const SCHEMA_PATH = resolve(REPO_ROOT, "packages/core/schemas/timeline-import.json");

const schema: Record<string, unknown> = JSON.parse(readFileSync(SCHEMA_PATH, "utf-8"));
const validate = new Ajv2020({ strict: false, validateFormats: false }).compile(schema);

const EVERY_SEQUENCE_FIELD: Required<ImportSequence> = {
  rate: 24,
  images: [
    "file:///show/shot/img.0001.exr",
    "file:///show/shot/img.0001.exr",
    "file:///show/shot/img.0003.exr",
  ],
};

const EVERY_CLIP_FIELD: Required<ImportClip> = {
  id: "c1-intro",
  label: "intro",
  kind: "video",
  start: 0,
  duration: 2,
  end: 2,
  trackIndex: 1,
  src: "file:///show/shot/img.0001.exr",
  mediaStart: 1.5,
  mediaOrigin: 0,
  volume: 0.5,
  playbackRate: 2,
  hasAudio: false,
  freeze: false,
  sequence: EVERY_SEQUENCE_FIELD,
};

const EVERY_TRANSITION_FIELD: Required<ImportTransition> = {
  from: "c1-intro",
  to: "c2-demo",
  duration: 1,
  inOffset: 0.5,
  outOffset: 0.5,
  kind: "dissolve",
};

/** What a converter writes: every top-level field the parser knows. */
const EVERY_TIMELINE_FIELD: Required<ImportTimeline> & { $schema: string } = {
  $schema: "https://hyperframes.heygen.com/schema/timeline-import.json",
  schema: TIMELINE_IMPORT_SCHEMA,
  fps: { num: 30000, den: 1001 },
  width: 1920,
  height: 1080,
  duration: 6,
  mediaRoot: "/unpacked",
  clips: [
    EVERY_CLIP_FIELD,
    { ...EVERY_CLIP_FIELD, id: "c2-demo", start: 2, end: 4, sequence: null },
  ],
  transitions: [EVERY_TRANSITION_FIELD],
  warnings: ["clip off is disabled (skipped)"],
};

const minimal = {
  schema: TIMELINE_IMPORT_SCHEMA,
  fps: { num: 30, den: 1 },
  clips: [{ id: "a", kind: "video", start: 0, duration: 2, src: "a.mp4" }],
};
const withClip = (extra: Record<string, unknown>) => ({
  ...minimal,
  clips: [{ ...minimal.clips[0], ...extra }],
});
const withTransition = (t: Record<string, unknown>) => ({
  ...minimal,
  clips: [...minimal.clips, { id: "b", kind: "video", start: 2, duration: 2, src: "b.mp4" }],
  transitions: [t],
});

const bySchema = (value: unknown) => validate(value);
const byParser = (value: unknown) => parseTimelineImport(value).ok;

describe("timeline-import schema", () => {
  it("is a valid draft 2020-12 schema with the id the docs serve it at", () => {
    expect(schema.$schema).toBe("https://json-schema.org/draft/2020-12/schema");
    expect(schema.$id).toBe("https://hyperframes.heygen.com/schema/timeline-import.json");
    expect(schema.type).toBe("object");
  });

  it("accepts a file using every field the parser knows, in the schema and in the parser", () => {
    expect(validate(EVERY_TIMELINE_FIELD), JSON.stringify(validate.errors)).toBe(true);
    const parsed = parseTimelineImport(EVERY_TIMELINE_FIELD);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.value.clips[0]).toMatchObject(EVERY_CLIP_FIELD);
      expect(parsed.value.transitions[0]).toMatchObject(EVERY_TRANSITION_FIELD);
    }
  });

  it("declares every field the parser knows, at every level", () => {
    const declared = (node: Record<string, unknown>) =>
      Object.keys((node.properties ?? {}) as object).sort();
    const defs = schema.$defs as Record<string, Record<string, unknown>>;
    expect(declared(schema)).toEqual(Object.keys(EVERY_TIMELINE_FIELD).sort());
    expect(declared(defs.clip!)).toEqual(Object.keys(EVERY_CLIP_FIELD).sort());
    expect(declared(defs.sequence!)).toEqual(Object.keys(EVERY_SEQUENCE_FIELD).sort());
    expect(declared(defs.transition!)).toEqual(Object.keys(EVERY_TRANSITION_FIELD).sort());
  });

  // Proves the checks above can fail, rather than passing because ajv was handed something it
  // never rejects.
  it("rejects a file that is plainly wrong", () => {
    expect(validate({})).toBe(false);
    expect(validate({ ...minimal, clips: [] })).toBe(false);
    expect(validate({ ...minimal, schema: "hyperframes-timeline/2" })).toBe(false);
  });
});

describe("the schema and the parser agree", () => {
  const valid: Array<[string, unknown]> = [
    ["the smallest file", minimal],
    ["a canvas size", { ...minimal, width: 1280, height: 720 }],
    ["a null canvas size", { ...minimal, width: null, height: null }],
    [
      "a $schema pointer",
      { ...minimal, $schema: "https://hyperframes.heygen.com/schema/timeline-import.json" },
    ],
    ["a key neither declares", { ...minimal, producedBy: "my-converter" }],
    ["null volume and speed", withClip({ volume: null, playbackRate: null })],
    ["a null label", withClip({ label: null })],
    ["an image clip", withClip({ kind: "image" })],
    ["a written end that matches", withClip({ end: 2 })],
    ["a written end off by float rounding", withClip({ start: 0.1, duration: 0.2, end: 0.3 })],
    ["a null sequence", withClip({ sequence: null })],
    ["a sequence on a video clip", withClip({ sequence: EVERY_SEQUENCE_FIELD })],
    [
      "a dissolve with offsets",
      withTransition({ from: "a", to: "b", inOffset: 0.5, outOffset: 0.5 }),
    ],
    ["a dissolve with only a duration", withTransition({ from: "a", to: "b", duration: 1 })],
    ["a fade from nothing", withTransition({ from: null, to: "b", inOffset: 0, outOffset: 1 })],
    ["a fade to nothing", withTransition({ from: "a", to: null, inOffset: 1, outOffset: 0 })],
    ["a transition with one side left out", withTransition({ to: "b", outOffset: 1 })],
    ["a wipe", withTransition({ from: "a", to: "b", duration: 1, kind: "wipe" })],
    ["a null transitions-free file", { ...minimal, transitions: [] }],
  ];

  const invalid: Array<[string, unknown]> = [
    ["no schema key", { fps: minimal.fps, clips: minimal.clips }],
    ["another schema version", { ...minimal, schema: "hyperframes-timeline/2" }],
    ["no fps", { schema: minimal.schema, clips: minimal.clips }],
    ["a zero frame rate numerator", { ...minimal, fps: { num: 0, den: 1 } }],
    ["a zero frame rate denominator", { ...minimal, fps: { num: 30, den: 0 } }],
    ["a fractional frame rate numerator", { ...minimal, fps: { num: 29.97, den: 1 } }],
    ["a fractional frame rate denominator", { ...minimal, fps: { num: 30, den: 1.001 } }],
    ["an fps that is not an object", { ...minimal, fps: 30 }],
    ["no clips", { ...minimal, clips: [] }],
    ["clips that are not an array", { ...minimal, clips: "a.mp4" }],
    ["a zero canvas width", { ...minimal, width: 0 }],
    ["a negative canvas height", { ...minimal, height: -5 }],
    ["a string canvas width", { ...minimal, width: "1920" }],
    ["a zero duration", { ...minimal, duration: 0 }],
    ["a null duration", { ...minimal, duration: null }],
    ["a numeric media root", { ...minimal, mediaRoot: 5 }],
    ["warnings that are not strings", { ...minimal, warnings: [1] }],
    ["null warnings", { ...minimal, warnings: null }],
    ["null transitions", { ...minimal, transitions: null }],
    ["a clip with no id", withClip({ id: undefined })],
    ["a clip with an empty id", withClip({ id: "" })],
    ["a clip with no src", withClip({ src: undefined })],
    ["a clip with an empty src", withClip({ src: "" })],
    ["an unknown kind", withClip({ kind: "text" })],
    ["a negative start", withClip({ start: -1 })],
    ["a zero duration clip", withClip({ duration: 0 })],
    ["a fractional lane", withClip({ trackIndex: 1.5 })],
    ["a negative lane", withClip({ trackIndex: -1 })],
    ["a negative in-point", withClip({ mediaStart: -1 })],
    ["a negative volume", withClip({ volume: -1 })],
    ["a zero speed", withClip({ playbackRate: 0 })],
    ["a string label", withClip({ label: 7 })],
    ["a string end", withClip({ end: "2" })],
    ["hasAudio as a string", withClip({ hasAudio: "true" })],
    ["freeze as a number", withClip({ freeze: 1 })],
    ["a sequence on an audio clip", withClip({ kind: "audio", sequence: EVERY_SEQUENCE_FIELD })],
    ["a sequence on an image clip", withClip({ kind: "image", sequence: EVERY_SEQUENCE_FIELD })],
    ["a sequence that is not an object", withClip({ sequence: "img.0001.png" })],
    ["a sequence with no images", withClip({ sequence: { ...EVERY_SEQUENCE_FIELD, images: [] } })],
    [
      "a sequence image that is not a string",
      withClip({ sequence: { ...EVERY_SEQUENCE_FIELD, images: ["a.png", 3] } }),
    ],
    [
      "a sequence image that is empty",
      withClip({ sequence: { ...EVERY_SEQUENCE_FIELD, images: ["a.png", ""] } }),
    ],
    [
      "a sequence image list that is not a list",
      withClip({ sequence: { ...EVERY_SEQUENCE_FIELD, images: "a.png" } }),
    ],
    ["a zero sequence rate", withClip({ sequence: { ...EVERY_SEQUENCE_FIELD, rate: 0 } })],
    ["a sequence with no rate", withClip({ sequence: { images: ["a.png"] } })],
    [
      "a transition with a clip on neither side",
      withTransition({ from: null, to: null, duration: 1 }),
    ],
    ["a transition with no sides", withTransition({ duration: 1 })],
    ["a transition with no length", withTransition({ from: "a", to: "b" })],
    ["a negative offset", withTransition({ from: "a", to: "b", inOffset: -1, outOffset: 1 })],
    ["a negative duration", withTransition({ from: "a", to: "b", duration: -1 })],
    [
      "a negative duration beside offsets",
      withTransition({ from: "a", to: "b", duration: -1, outOffset: 1 }),
    ],
    [
      "a transition kind that is not a string",
      withTransition({ from: "a", to: "b", duration: 1, kind: 3 }),
    ],
    ["a transition that is not an object", { ...minimal, transitions: ["a-b"] }],
  ];

  it.each(valid)("both accept %s", (_name, value) => {
    expect(bySchema(value), JSON.stringify(validate.errors)).toBe(true);
    expect(byParser(value)).toBe(true);
  });

  it.each(invalid)("both reject %s", (_name, value) => {
    expect(bySchema(value)).toBe(false);
    expect(byParser(value)).toBe(false);
  });

  // The rules a JSON Schema cannot state. They are where the two differ on purpose, so a change to
  // either is a decision, not an accident. The schema's own description lists them.
  describe("rules only the parser enforces", () => {
    it("repeated clip ids", () => {
      const twice = { ...minimal, clips: [minimal.clips[0], minimal.clips[0]] };
      expect(bySchema(twice)).toBe(true);
      expect(byParser(twice)).toBe(false);
    });

    it("a frame rate outside 1 to 240", () => {
      for (const fps of [
        { num: 1000, den: 1 },
        { num: 1, den: 100 },
      ]) {
        expect(bySchema({ ...minimal, fps })).toBe(true);
        expect(byParser({ ...minimal, fps })).toBe(false);
      }
    });

    it("a written end that contradicts start + duration", () => {
      for (const clip of [
        { start: 0, duration: 2, end: 100 },
        { start: 5, duration: 2, end: 1 },
        { start: 0, duration: 2, end: 2.00001 },
      ]) {
        expect(bySchema(withClip(clip))).toBe(true);
        expect(byParser(withClip(clip))).toBe(false);
      }
    });

    it("says so in the schema's description", () => {
      const text = String(schema.description);
      expect(text).toContain("unique");
      expect(text).toContain("`start + duration`");
      expect(text).toContain("1 to 240");
    });
  });
});
