import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type Answer,
  type Asker,
  type AskRequest,
  AskError,
  asked,
  autoBaseUrl,
  MOST_ASKS,
} from "./ask.js";
import { Refused } from "./refused.js";
import { placements } from "./placements.js";
import { type Clip, wordsOf } from "./clip.js";
import { captionPage } from "./captions.js";
import { cutOutQueue } from "./cutouts.js";
import { inPlace, livePage } from "./fit.js";
import { answerIn } from "./steps.js";
import { g, isObject, type Json, jsonIn, objectOf } from "./json.js";
import { Work } from "./work.js";
import { BodyReader } from "./body.js";
import type { Effect } from "./library.js";
import type { Motion } from "./motion.js";
import { emptied, partsOf, type Placed } from "./plan.js";
import { captionLayers, type CaptionPick, type Preset, styleWrong } from "./preset.js";
import { faceIn, fingersSaid, noFingers } from "./said.js";
import type { Word } from "./words.js";

const effect = (id: string, slots: string[] = ["main"]): Effect => ({
  id,
  name: id,
  folder: "",
  meta: {},
  skill: "",
  template: "",
  slots,
  needs: [],
  min: 0.5,
  usual: 2,
  max: 6,
});

const placed = (id: string, start: number, end: number, extra: Partial<Placed> = {}): Placed => ({
  id: `p${Math.round(start * 10)}`,
  effect: effect(id),
  start,
  end,
  params: {},
  slots: {},
  ...extra,
});

const words = (texts: string[], from = 0, step = 0.4): Word[] =>
  texts.map((text, k) => ({ text, start: from + k * step, end: from + k * step + 0.3 }));

describe("jsonIn", () => {
  it("finds the JSON in an answer with words around it", () => {
    expect(jsonIn('Here it is:\n```json\n{"a": 1}\n```\nDone.')).toEqual({ a: 1 });
    expect(jsonIn('ok [{"x": 2}] thanks')).toEqual([{ x: 2 }]);
  });

  it("takes the answer a model wrote again after correcting itself, not both", () => {
    const again =
      '[{"effect":"pull-back-reveal","start":29.8,"end":34,"params":{"outAt":1.28,"backAt":3,"backDur":0.5,"request":"make videos people want to post","status":"Edit ready \u00b7 0:04","filename":"final-video.mp4","attachments":[],"placeholder":"","pick":1}}]\n\nCorrection: the output must follow the required shape, so here is the final answer.\n\n[{"params":{"outAt":1.28,"backAt":3,"backDur":0.5,"request":"make videos people want to post","status":"Edit ready \u00b7 0:04","filename":"final-video.mp4","attachments":[],"placeholder":"","pick":1},"slots":{"request":"make videos people want to post","attachments":[],"status":"Edit ready \u00b7 0:04","filename":"final-video.mp4","placeholder":""}}]';
    expect(jsonIn(again)).toEqual([
      expect.objectContaining({ slots: expect.objectContaining({ filename: "final-video.mp4" }) }),
    ]);
    const corrected =
      '[{"params":{"count":"1","unit":"video","count_y":0.52,"count_size":0.16,"t_in":0.6,"t_count":0.63,"t_out":2.4},"slots":{"count":"1","unit":"video"}}]\n\nHmm, the clip never states a count of posts except "almost every day", so I\'m correcting this to a spoken number only if present. Final answer:\n\n[{"params":{"count":null,"unit":null,"t_in":0.6,"t_out":2.4},"slots":{"count":null,"unit":null}}]';
    expect(jsonIn(corrected)).toEqual([
      {
        params: { count: null, unit: null, t_in: 0.6, t_out: 2.4 },
        slots: { count: null, unit: null },
      },
    ]);
    expect(jsonIn('```json\n{"a": 1}\n```\nFixed:\n```json\n{"a": 2}\n```')).toEqual({ a: 2 });
    expect(jsonIn('[{"x": "a ] b"}] as asked (see [1])')).toEqual([{ x: "a ] b" }]);
  });

  it("throws when there is none", () => {
    expect(() => jsonIn("no json here")).toThrow();
  });
});

describe("g", () => {
  it("prints numbers as Python's :g does", () => {
    expect(g(0.5)).toBe("0.5");
    expect(g(3)).toBe("3");
    expect(g(0.00001)).toBe("1e-05");
    expect(g(1234567)).toBe("1.23457e+06");
  });
});

describe("emptied", () => {
  it("returns the widest stretch without an effect when it is too long", () => {
    expect(
      emptied(
        [
          { start: 1, end: 3 },
          { start: 20, end: 22 },
        ],
        30,
        10,
      ),
    ).toEqual([3, 20]);
    expect(
      emptied(
        [
          { start: 1, end: 3 },
          { start: 8, end: 12 },
        ],
        20,
        10,
      ),
    ).toBeNull();
  });
});

describe("partsOf", () => {
  it("keeps a series in one part and puts the effects that wait for a cut-out last", () => {
    const made = [
      { ...placed("cut", 1, 3), effect: effect("cut", ["main", "main_matte"]) },
      placed("a", 4, 6, { series: "s" }),
      placed("b", 7, 8),
      placed("a", 9, 11, { series: "s" }),
    ];
    expect(partsOf(made, 10)).toEqual([[1, 3], [2], [0]]);
  });
});

describe("cutOutQueue", () => {
  it("calls a job stuck only after it has waited longer than the others took", () => {
    let now = 0;
    const queue = cutOutQueue(() => now);
    queue.taken("a", 2);
    queue.taken("b", 2);
    now = 140_000;
    expect(queue.stuck("a")).toBe(false);
    now = 151_000;
    expect(queue.stuck("a")).toBe(true);
    queue.gone("a", true);
    expect(queue.stuck("a")).toBe(false);
    // b is measured from the moment a answered.
    now = 290_000;
    expect(queue.stuck("b")).toBe(false);
  });

  it("does not let jobs HeyGen had already made cut short a new one", () => {
    let now = 0;
    const queue = cutOutQueue(() => now);
    for (const id of ["old1", "old2", "old3", "new"]) queue.taken(id, 4);
    now = 10_000;
    for (const id of ["old1", "old2", "old3"]) queue.gone(id, true);
    now = 90_000;
    expect(queue.stuck("new")).toBe(false);
    now = 140_000;
    expect(queue.stuck("new")).toBe(false);
  });
});

const preset: Preset = {
  id: "test",
  name: "Test",
  look: "",
  folder: "",
  pace: { graphics_a_minute: [6, 12], alone_most_s: 6, cover_share_most: 0.4, same_again_s: 5 },
  captions: { running: "run-word", filler: "small", short: "xl", sits: "chest" },
  effects: [
    { id: "run-word", kind: "caption" },
    { id: "serif", kind: "caption", words: [1, 3] },
    { id: "red", kind: "caption", words: [1, 1], most: 1 },
    { id: "card", kind: "cover", own_words: true },
    { id: "pop", kind: "overlay" },
  ],
};

describe("styleWrong", () => {
  const said = words(["one", "two", "three", "four", "five", "six"], 1);

  it("accepts a plan in the style", () => {
    const made = [placed("pop", 0.5, 2), placed("card", 5, 7), placed("pop", 9, 10)];
    const captions: CaptionPick[] = [{ treatment: "serif", from: 0, to: 1 }];
    expect(styleWrong(preset, made, captions, said, 14)).toEqual([]);
  });

  it("refuses a gap, a running caption picked, and a treatment used too often", () => {
    const made = [placed("pop", 0.5, 2)];
    const captions: CaptionPick[] = [
      { treatment: "run-word", from: 0, to: 0 },
      { treatment: "red", from: 1, to: 1 },
      { treatment: "red", from: 3, to: 3 },
    ];
    const wrong = styleWrong(preset, made, captions, said, 14);
    expect(wrong).toContain("no graphic from 2 s to the end (14 s)");
    expect(wrong).toContain('"run-word" is not a treatment to choose');
    expect(wrong).toContain("red: at most 1 a video");
  });
});

describe("captionLayers", () => {
  it("puts every word in the running caption or its treatment, and none under a cover with its own words", () => {
    const said = words(["a", "b", "c", "d"], 0, 1);
    const made = [placed("card", 2.9, 3.6)];
    const layers = captionLayers(preset, made, [{ treatment: "serif", from: 0, to: 1 }], said, 5);
    expect(layers.serif?.map((w) => w.text)).toEqual(["a", "b"]);
    expect(layers["run-word"]?.map((w) => w.text)).toEqual(["c"]);
  });

  it("keeps the running words off a graphic over the speaker that shows its own words, and leaves the cues to a template that groups them itself", () => {
    const pack: Preset = {
      ...preset,
      captions: { ...preset.captions, own_cues: true },
      effects: [
        { id: "run-word", kind: "caption" },
        { id: "key-line", kind: "overlay", own_words: true },
        { id: "pop", kind: "overlay" },
      ],
    };
    const said = words(["a", "b", "c", "d"], 0, 1);
    const layers = captionLayers(
      pack,
      [placed("pop", 0.9, 1.6), placed("key-line", 2.9, 3.6)],
      [],
      said,
      5,
    );
    expect(layers["run-word"]?.map((w) => w.text)).toEqual(["a", "b", "c"]);
    expect(layers["run-word"]?.every((w) => w.cue === undefined)).toBe(true);
  });
});

describe("asked", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "hf-auto-"));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  const answering = (texts: string[], lastFrom: number): { asker: Asker; seen: AskRequest[] } => {
    const seen: AskRequest[] = [];
    const asker: Asker = {
      ask: async (request) => {
        seen.push(request);
        const text = texts[request.attempt] ?? "";
        const answer: Answer = {
          text,
          model: "m",
          attempt: request.attempt,
          last: request.attempt >= lastFrom,
          usage: { input_tokens: 1, output_tokens: 1 },
          credits: null,
          asked_twice: false,
          stop_reason: text ? "end_turn" : "max_tokens",
        };
        return answer;
      },
    };
    return { asker, seen };
  };

  it("asks again with the refused answer and its reason", async () => {
    const { asker, seen } = answering(['{"n": 1}', '{"n": 2}'], 5);
    const got = await asked(
      asker,
      "run",
      dir,
      "plan",
      { job: "plan", parts: [{ text: "q" }] },
      async (given) => {
        if (isObject(given) && Number(given.n) < 2) throw new Refused("too small");
        return given;
      },
    );
    expect(got).toEqual({ n: 2 });
    expect(seen.map((r) => r.attempt)).toEqual([0, 1]);
    expect(seen[1]?.refused).toEqual({ answer: '{"n": 1}', reason: "too small" });
    expect(readFileSync(join(dir, "asks.jsonl"), "utf8").trim().split("\n")).toHaveLength(2);
  });

  it("tells read when the answer is the last there is, and stops after it", async () => {
    const { asker } = answering(["not json", '{"n": 1}'], 1);
    const lasts: boolean[] = [];
    await expect(
      asked(asker, "run", dir, "fit", { job: "fit", parts: [] }, async (_, last) => {
        lasts.push(last);
        throw new Refused("still wrong");
      }),
    ).rejects.toThrow("still wrong");
    expect(lasts).toEqual([true]);
  });

  it("asks the next model when an answer was cut off before it began, and gives up on the last", async () => {
    const { asker, seen } = answering(["", '{"n": 1}'], 5);
    expect(
      await asked(asker, "run", dir, "plan", { job: "plan", parts: [] }, async (given) => given),
    ).toEqual({ n: 1 });
    expect(seen.map((r) => r.attempt)).toEqual([0, 1]);
    expect(seen[1]?.refused?.reason).toContain("cut off");
    const last = answering([""], 0);
    await expect(
      asked(last.asker, "run", dir, "fit", { job: "fit", parts: [] }, async (given) => given),
    ).rejects.toThrow("cut off");
  });

  it("stops at its own limit when the service never says an answer is the last", async () => {
    const { asker, seen } = answering([], Number.POSITIVE_INFINITY);
    await expect(
      asked(asker, "run", dir, "fit", { job: "fit", parts: [] }, async (given) => given),
    ).rejects.toBeInstanceOf(Refused);
    expect(seen).toHaveLength(MOST_ASKS);
  });

  it("does not ask again for a failure that is not the model's", async () => {
    const { asker, seen } = answering(['{"n": 1}'], 5);
    await expect(
      asked(asker, "run", dir, "fit", { job: "fit", parts: [] }, async () => {
        throw new Error("ffmpeg failed");
      }),
    ).rejects.toThrow("ffmpeg failed");
    expect(seen).toHaveLength(1);
  });

  it("stops the run on a failure the person must act on", async () => {
    const asker: Asker = {
      ask: async () => {
        throw new AskError("insufficient_credits", "no credits");
      },
    };
    await expect(
      asked(asker, "run", dir, "plan", { job: "plan", parts: [] }, async (given) => given),
    ).rejects.toBeInstanceOf(AskError);
  });
});

describe("answerIn", () => {
  it("refuses an answer file with no JSON in it, so the model is asked again", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-auto-"));
    try {
      writeFileSync(join(dir, "fit-1.json"), "Sorry, I cannot help with that.");
      await expect(answerIn(join(dir, "fit-1.json"))).rejects.toBeInstanceOf(Refused);
      writeFileSync(join(dir, "fit-2.json"), 'Here:\n[{"params": {}}]');
      expect(await answerIn(join(dir, "fit-2.json"))).toEqual([{ params: {} }]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("inPlace", () => {
  const defaults = { words: [{ text: "a" }, { text: "b" }], title: { text: "t", size: 2 } };

  it("puts a dotted name and a name kept inside one object where the template keeps them", () => {
    expect(inPlace({ "words.1.text": "B", size: 3 }, {}, defaults).params).toEqual({
      words: [{ text: "a" }, { text: "B" }],
      title: { size: 3 },
    });
  });

  it.each([
    ["__proto__.reached"],
    ["__proto__.toString"],
    ["constructor.prototype.reached"],
    ["words.length"],
    ["words.5.text"],
    ["title.colour"],
  ])("refuses %s, which the template does not have, and touches nothing", (name) => {
    expect(() => inPlace({ [name]: 4294967295 }, {}, defaults)).toThrow(Refused);
    expect(Object.keys(Object.prototype)).toEqual([]);
    expect("reached" in {}).toBe(false);
  });
});

describe("livePage", () => {
  const page = `<!doctype html><html><HEAD><style>.a{}</style>
<script src="https://cdn/gsap.min.js"></script></HEAD><body>
<!-- <script>example()</script> -->
<svg><filter id="f"></filter></svg>
<div data-composition-id="main" data-duration="4"><p>hi</p></div>
<SCRIPT>window.__timelines["main"] = root.dataset.duration;</SCRIPT >
</body></html>`;

  it("mounts the root with what stood beside it, its own scripts only, under its new id", () => {
    const live = livePage(page, "auto-p1", "effects/p1", []) ?? "";
    expect(live).toContain('data-composition-id="auto-p1"');
    expect(live).toContain('__timelines["auto-p1"] = (4)');
    expect(live).not.toContain("gsap");
    expect(live).not.toContain("example()");
    expect(live.indexOf('<filter id="f"')).toBeGreaterThan(
      live.indexOf('data-composition-id="auto-p1"'),
    );
    expect(live.indexOf('<filter id="f"')).toBeLessThan(live.indexOf("<p>hi</p>"));
  });

  it("gives a root with an id its length and size back, for a script that reads them through a name", () => {
    const named = `<!doctype html><html><head></head><body>
<div id="root" data-composition-id="main" data-duration="2.5" data-fps="30"></div>
<script>const frame = document.getElementById("root").dataset; window.__timelines["main"] = frame.fps;</script>
</body></html>`;
    const live = livePage(named, "auto-p2", "effects/p2", []) ?? "";
    const restore = live.indexOf('Object.entries({"duration":"2.5","fps":"30"})');
    expect(restore).toBeGreaterThan(-1);
    expect(restore).toBeLessThan(live.indexOf("const frame"));
  });

  it("ends with a script that gives the filters its own script made ids of this placement, not the authored ones", () => {
    const made = `<!doctype html><html><head></head><body>
<div id="root" data-composition-id="main"><svg><filter id="grain"></filter></svg></div>
<script>window.__timelines["main"] = 1;</script>
</body></html>`;
    const live = livePage(made, "auto-p3", "effects/p3", []) ?? "";
    const own = live.lastIndexOf("<script>");
    expect(live.slice(own)).toContain('new Set(["grain"])');
    expect(live.slice(own)).toContain('"auto-p3-" + one.id');
  });

  it("leaves a child clip's own length alone when the script sets it", () => {
    const sets = `<!doctype html><html><head></head><body>
<div id="root" data-composition-id="main" data-duration="2.81"><video id="v"></video></div>
<script>const v = document.getElementById("v"); v.dataset.duration = Math.max(0.1, 2); window.__timelines["main"] = v.dataset.duration == 2;</script>
</body></html>`;
    const live = livePage(sets, "auto-p4", "effects/p4", []) ?? "";
    expect(live).toContain("v.dataset.duration = Math.max(0.1, 2)");
    expect(live).toContain("v.dataset.duration == 2");
  });

  it("is null for a page whose root is not the body's own", () => {
    expect(
      livePage("<body><main><div data-composition-id='x'></div></main></body>", "a", "f", []),
    ).toBeNull();
  });
});

describe("captionPage", () => {
  it("takes the template's bare styles and its last bare script, whatever case its tags are in", () => {
    const template = `<STYLE>.w{}</STYLE><style media="x">.no{}</style><script>first()</script><script src="a.js"></script><SCRIPT>const p = window.__EFFECT_PARAMS || {};</SCRIPT >`;
    const out = captionPage(
      template,
      "auto-c",
      { words: [] },
      { width: 10, height: 10, seconds: 2 },
      (n) => n,
    );
    expect(out).toContain("<style>.w{}</style>");
    expect(out).not.toContain(".no{}");
    expect(out).not.toContain("first()");
    expect(out).toContain('const p = {"words":[]};');
  });
});

describe("autoBaseUrl", () => {
  it("asks the API's cutroom-api host, a gateway as it is, and HF_AUTO_API_URL over both", () => {
    expect(autoBaseUrl(undefined, "https://api.heygen.com")).toBe("https://cutroom-api.heygen.com");
    expect(autoBaseUrl(undefined, "https://api.dev.heygen.com")).toBe(
      "https://cutroom-api.dev.heygen.com",
    );
    expect(autoBaseUrl(undefined, "http://127.0.0.1:4100/")).toBe("http://127.0.0.1:4100");
    expect(autoBaseUrl(undefined, "http://127.0.0.1:4100/heygen/")).toBe(
      "http://127.0.0.1:4100/heygen",
    );
    expect(autoBaseUrl("https://elsewhere.test/", "https://api.heygen.com")).toBe(
      "https://elsewhere.test",
    );
  });
});

describe("hands read only where a chosen effect follows them", () => {
  const motion = (extra: Partial<Motion>): Motion => ({
    said: "",
    hands: true,
    heads: [],
    moves: [],
    fingers: [],
    ...extra,
  });
  const counting = { ...effect("count"), meta: { follows: { a: { of: "index" } } } };

  it("reads the hands in a finger effect's own seconds and no others", async () => {
    const asked: number[][] = [];
    const fingers = await noFingers(
      [
        { effect: counting, start: 4, end: 6 },
        { effect: effect("title"), start: 10, end: 12 },
      ],
      async (from, to) => {
        asked.push([from, to]);
        return motion({
          fingers: [
            [4.2, 2],
            [4.6, 2],
            [5, 2],
          ],
        });
      },
    );
    expect(asked).toEqual([[4, 6]]);
    expect(fingers(counting, 4, 6)).toBe(false);
    expect(fingers(effect("title"), 10, 12)).toBe(false);
  });

  it("refuses a finger effect where its seconds were read and none is up, and leaves seconds not read alone", async () => {
    const fingers = await noFingers([{ effect: counting, start: 4, end: 6 }], async () =>
      motion({}),
    );
    expect(fingers(counting, 4, 6)).toBe(true);
    expect(fingers(counting, 20, 22)).toBe(false);
  });

  it("finds the head from a sample a second apart, and says nothing of fingers before they are read", () => {
    const heads = motion({
      hands: false,
      heads: [
        [3, 0.5, 0.3, 0.2],
        [4, 0.5, 0.3, 0.2],
      ],
    });
    expect(faceIn(heads, { width: 1080, height: 1920 }, 3.4, 3.6)).not.toBeNull();
    expect(faceIn(heads, { width: 1080, height: 1920 }, 6, 7)).toBeNull();
    expect(fingersSaid(heads)).toBe("");
  });
});

describe("asks.jsonl", () => {
  it("keeps a call that failed, with what was said", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-auto-"));
    try {
      const asker: Asker = {
        ask: async () => {
          throw new AskError("service_error", "the Auto service answered 404: not found");
        },
      };
      await expect(
        asked(asker, "run", dir, "plan", { job: "plan", parts: [] }, async (given) => given),
      ).rejects.toBeInstanceOf(AskError);
      const line = JSON.parse(readFileSync(join(dir, "asks.jsonl"), "utf8").trim());
      expect(line).toMatchObject({ job: "plan", attempt: 0, ok: false, error: "service_error" });
      expect(line.said).toContain("404");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("asked within a time", () => {
  it("gives up on an answer that does not come in time, says so, and logs it as late", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-auto-"));
    try {
      const asker = {
        ask: (_request: unknown, signal?: AbortSignal) =>
          new Promise<never>((_, fail) =>
            signal?.addEventListener("abort", () => fail(new Error("aborted"))),
          ),
      };
      await expect(
        asked(asker, "run", dir, "fit 3", { job: "fit", parts: [] }, async (given) => given, 50),
      ).rejects.toThrow("no answer came within 0.05 s");
      const line = JSON.parse(readFileSync(join(dir, "asks.jsonl"), "utf8").trim());
      expect(line).toMatchObject({ job: "fit 3", ok: false, error: "late" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("wordsOf", () => {
  it("transcribes the clip even when a transcript lies beside it", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-auto-"));
    try {
      const clip = { path: join(dir, "c.mp4"), sound: true } as Clip;
      writeFileSync(
        join(dir, "c.transcript.json"),
        JSON.stringify([{ text: "old", start: 0, end: 1 }]),
      );
      writeFileSync(
        join(dir, "transcript.json"),
        JSON.stringify([{ text: "old", start: 0, end: 1 }]),
      );
      mkdirSync(join(dir, "work"));
      const words = await wordsOf(clip, join(dir, "work", "kept.json"), async (_from, into) => {
        writeFileSync(
          join(into, "transcript.json"),
          JSON.stringify([{ text: "hi", start: 0.1, end: 0.4 }]),
        );
      });
      expect(words.map((w) => w.text)).toEqual(["hi"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Work.checked", () => {
  it("checks a plan file again only when it has changed", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-auto-"));
    try {
      const work = await Work.create(dir, {
        project: dir,
        library: dir,
        clip: "c.mp4",
        run_id: "r",
      });
      let checks = 0;
      const check = async (given: Json) => {
        checks += 1;
        return [{ id: String(objectOf(given).id) }] as unknown as Placed[];
      };
      writeFileSync(join(dir, "auto-plan-1.json"), JSON.stringify({ id: "a" }));
      await work.checked("auto-plan-1.json", check);
      await work.checked("auto-plan-1.json", check);
      expect(checks).toBe(1);
      writeFileSync(join(dir, "auto-plan-1.json"), JSON.stringify({ id: "b" }));
      const made = await work.checked("auto-plan-1.json", check);
      expect(checks).toBe(2);
      expect(made[0]?.id).toBe("b");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("BodyReader.read", () => {
  it("reads two stretches at a time at most, and a stretch asked twice once", async () => {
    const reader = new BodyReader();
    let open = 0;
    let most = 0;
    let reads = 0;
    // The frames are made and read in Chrome by these two; neither is wanted here.
    const inside = reader as unknown as {
      framesOf: () => Promise<string[]>;
      readIn: () => Promise<unknown>;
    };
    inside.framesOf = async () => [];
    inside.readIn = async () => {
      open += 1;
      reads += 1;
      most = Math.max(most, open);
      await new Promise((done) => setTimeout(done, 10));
      open -= 1;
      return { hands: [], pose: [] };
    };
    const asked = [0, 1, 2, 3, 4, 2, 2.001].map((k) => reader.read("c.mp4", k, k + 1, 15));
    await Promise.all(asked);
    expect(most).toBe(2);
    expect(reads).toBe(5);
    expect(await asked[5]).toBe(await asked[2]);
  });
});

describe("placements with a finger effect on seconds the hands cannot be read on", () => {
  it("refuses with the fault in the seconds, for the model to put right", async () => {
    const count: Effect = {
      id: "count",
      name: "Count",
      folder: "",
      meta: { follows: { label: { of: "index" } } },
      skill: "",
      template: "",
      slots: [],
      needs: [],
      min: 1,
      usual: 2,
      max: 5,
    };
    const work = {
      clip: async () => ({ path: "c.mp4", seconds: 20, width: 1920, height: 1080 }),
      words: async () => [],
      effects: async () => new Map([["count", count]]),
      shots: async () => [],
      styles: async () => [],
      has: () => false,
      preset: null,
      handsIn: async () => {
        throw new Error("the body is read 15 s at a time at 5 frames a second");
      },
    } as unknown as Work;
    const given = { placements: [{ effect: "count", start: 12, end: 10 }] };
    const thrown = await placements(given, work, true).catch((err: unknown) => err);
    expect(thrown).toBeInstanceOf(Refused);
    expect(String((thrown as Error).message)).toContain("outside the clip");
  });
});
