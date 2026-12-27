import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { join, dirname } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { compileCutList } from "./cutlist.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
// These legacy wrappers remain under skills/media-use/scripts because the
// skill's public audio entrypoints still invoke them; the moved engine tests
// their implementation here while preserving that compatibility surface.
const SCRIPT = join(
  HERE,
  "..",
  "..",
  "..",
  "..",
  "..",
  "skills",
  "media-use",
  "scripts",
  "transcript-cut.mjs",
);

test("explicit --remove ranges invert to kept segments", () => {
  const transcript = [
    word("w0", "alpha", 0, 1),
    word("w1", "beta", 1.2, 2),
    word("w2", "gamma", 2.2, 5),
  ];

  assert.deepEqual(compileCutList(transcript, { remove: "1-2.5" }), [
    { start: 0, end: 1 },
    { start: 2.5, end: 5 },
  ]);
});

test("--remove-words resolves inclusive word-index ranges to time ranges", () => {
  const transcript = [
    word("w0", "zero", 0, 0.5),
    word("w1", "one", 0.6, 1),
    word("w2", "two", 1.1, 1.5),
    word("w3", "three", 2, 3),
  ];

  assert.deepEqual(compileCutList(transcript, { removeWords: "1-2" }), [
    { start: 0, end: 0.6 },
    { start: 1.5, end: 3 },
  ]);
});

test("--remove-fillers drops case-insensitive matching words", () => {
  const transcript = [
    word("w0", "Hello", 0, 0.5),
    word("w1", "Um", 0.5, 0.7),
    word("w2", "world", 0.8, 1.2),
    word("w3", "LIKE", 1.3, 1.5),
    word("w4", "done", 1.6, 2),
  ];

  assert.deepEqual(compileCutList(transcript, { removeFillers: "um,like" }), [
    { start: 0, end: 0.5 },
    { start: 0.7, end: 1.3 },
    { start: 1.5, end: 2 },
  ]);
});

test("--remove-fillers drops a filler of several words only where all of them follow", () => {
  const transcript = [
    word("w0", "So,", 0, 0.5),
    word("w1", "You", 0.6, 0.8),
    word("w2", "know,", 0.8, 1),
    word("w3", "you", 1.2, 1.4),
    word("w4", "you", 1.4, 1.6),
    word("w5", "know.", 1.6, 2),
    word("w6", "You", 2.2, 2.6),
  ];

  assert.deepEqual(compileCutList(transcript, { removeFillers: "um, you  know" }), [
    { start: 0, end: 0.6 },
    { start: 1, end: 1.4 },
    { start: 2, end: 2.6 },
  ]);
});

test("--cut-silence removes only the center of long inter-word gaps", () => {
  const transcript = [word("w0", "a", 0, 0.5), word("w1", "b", 2, 2.5), word("w2", "c", 2.7, 3)];

  assert.deepEqual(compileCutList(transcript, { cutSilence: 0.8 }), [
    { start: 0, end: 0.65 },
    { start: 1.85, end: 3 },
  ]);
});

test("overlapping removal sources merge before inversion", () => {
  const transcript = [
    word("w0", "start", 0, 0.5),
    word("w1", "um", 0.9, 1.1),
    word("w2", "middle", 2.5, 2.8),
    word("w3", "more", 3.1, 3.4),
    word("w4", "end", 5.5, 6),
  ];

  assert.deepEqual(
    compileCutList(transcript, {
      remove: "1-2.7",
      removeWords: "2-3",
      removeFillers: "um",
    }),
    [
      { start: 0, end: 0.9 },
      { start: 3.4, end: 6 },
    ],
  );
});

test("kept slivers shorter than 0.2s are dropped", () => {
  const transcript = [word("w0", "start", 0, 0.5), word("w1", "end", 2.5, 3)];

  assert.deepEqual(compileCutList(transcript, { remove: "0.1-2.95" }), []);
});

test("--keep is inverse mode and coalesces direct kept ranges", () => {
  const transcript = [word("w0", "start", 0, 0.5), word("w1", "end", 4.5, 5)];

  assert.deepEqual(compileCutList(transcript, { keep: "3-4,1-2,1.5-2.5,4.1-4.2" }), [
    { start: 1, end: 2.5 },
    { start: 3, end: 4 },
  ]);
});

test("kept ranges keep frame precision instead of rounding to the millisecond", () => {
  const transcript = [word("w0", "start", 0, 1), word("w1", "end", 14, 15)];

  // Frame 386 at 30 fps is 12.866666 s. These bounds become ffmpeg's -ss/-to, so
  // rounding them to 12.867 hands ffmpeg a time just past the frame and the
  // segment starts one frame late.
  assert.deepEqual(compileCutList(transcript, { keep: "0-1,12.866666666666667-14" }), [
    { start: 0, end: 1 },
    { start: 12.866667, end: 14 },
  ]);
});

test("--plan on a fixture transcript prints the exact segment JSON", () => {
  const dir = mkdtempSync(join(tmpdir(), "media-use-cutlist-"));
  try {
    const transcriptPath = join(dir, "fixture.json");
    writeFileSync(
      transcriptPath,
      JSON.stringify([
        word("w0", "hello", 0, 0.4),
        word("w1", "um", 0.5, 0.65),
        word("w2", "there", 0.7, 1),
        word("w3", "pause", 2.2, 2.5),
        word("w4", "end", 2.7, 3.2),
      ]),
    );

    const out = execFileSync(
      process.execPath,
      [
        SCRIPT,
        "--input",
        "ignored.mp4",
        "--transcript",
        transcriptPath,
        "--remove",
        "0.9-1.2",
        "--remove-fillers",
        "um",
        "--cut-silence",
        "0.8",
        "--plan",
      ],
      { encoding: "utf8" },
    );

    assert.deepEqual(JSON.parse(out), [
      { start: 0, end: 0.5 },
      { start: 0.65, end: 0.9 },
      { start: 2.05, end: 3.2 },
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

function word(id, text, start, end) {
  return { id, text, start, end };
}

test("a source duration cannot turn untimed words into an unedited export", () => {
  assert.deepEqual(
    compileCutList([word("w0", "um", 0, 0)], { duration: 1, removeFillers: "um" }),
    [],
  );
});

function onAudio({ format, start, missingBytes, ...track }) {
  return { format, start, missingBytes, tracks: [{ ...track, audio: true }] };
}

test("a transport stream start offset is not extra playback time", () => {
  const recording = { duration: 4, header: 5, start: 1.4, frameSeconds: 0.02, format: "mpegts" };
  assert.throws(
    () => compileCutList([word("w0", "hi", 0, 3)], { recording: onAudio(recording), keep: "0-5" }),
    /header/,
  );
  assert.deepEqual(compileCutList([], { recording: onAudio(recording), keep: "0-4" }), [
    { start: 0, end: 4 },
  ]);
});

test("only transcript timing tolerates a 100 ms overshoot", () => {
  const recording = { duration: 1, header: 1, frameSeconds: 0.02, format: "wav" };
  const plan = (end, extra = {}) =>
    compileCutList([word("a", "hi", 0, end)], {
      recording: onAudio({ ...recording, ...extra }),
      cutSilence: 5,
    });
  for (const end of [1, 1.001, 1.04, 1.1]) assert.deepEqual(plan(end), [{ start: 0, end: 1 }]);
  assert.throws(() => plan(1.101), /speech track/);
  assert.throws(() => plan(1, { header: 1.01 }), /header/);
  assert.throws(() => plan(1, { missingBytes: 1 }), /WAV/);
});

for (const [format, duration, header, frameSeconds] of [
  ["ogg", 2, 2.007, 0.02],
  ["matroska,webm", 2.007, 2.008, 0.02],
]) {
  test(`a complete ${format} recording tolerates packet rounding without extending the cut`, () => {
    const recording = { duration, header, frameSeconds, format, start: 0 };
    const plan = (source) =>
      compileCutList([word("w0", "hi", 0, 0.6)], { recording: onAudio(source), cutSilence: 5 });
    assert.deepEqual(plan(recording), [{ start: 0, end: duration }]);
    assert.throws(() => plan({ ...recording, header: duration + frameSeconds + 0.002 }), /header/);
  });
}

test("Matroska timestamp rounding cannot excuse a missing AAC packet", () => {
  const recording = {
    duration: 1.98,
    header: 2,
    format: "matroska,webm",
    frameSeconds: 1024 / 44100,
  };
  assert.throws(
    () =>
      compileCutList([word("w0", "hi", 0, 0.6)], { recording: onAudio(recording), cutSilence: 5 }),
    /header/,
  );
});

for (const [codec, duration, header, audioPreroll, frameSeconds] of [
  ["AAC", 2.02, 2.023, 0.023, 1024 / 44100],
  ["Opus", 2, 2.008, 0.007, 0.02],
]) {
  test(`Matroska ${codec} accounts for skipped samples without extending playback`, () => {
    const recording = { format: "matroska,webm", duration, header, audioPreroll, frameSeconds };
    const cut = (source) =>
      compileCutList([word("w0", "hi", 0, 0.6)], { recording: onAudio(source), cutSilence: 5 });
    assert.deepEqual(cut(recording), [{ start: 0, end: duration }]);
    assert.throws(() => cut({ ...recording, audioPreroll: 0 }), /header/);
    assert.throws(() => cut({ ...recording, duration: duration - frameSeconds }), /header/);
  });
}

for (const [name, audio, frameSeconds] of [
  ["video", false, 0.04],
  ["audio", true, 0.02],
]) {
  test(`a late ${name} timestamp beyond one frame and the timing allowance is not a new tail`, () => {
    const plan = (duration, keep) =>
      compileCutList([word("w0", "hi", 0, 0.6)], {
        recording: {
          format: "matroska,webm",
          tracks: [{ audio, frameSeconds, header: 2, duration }],
        },
        ...(keep ? { keep } : { cutSilence: 5 }),
      });
    const boundary = 2 + frameSeconds + 0.1;
    assert.deepEqual(plan(boundary), [{ start: 0, end: Number(boundary.toFixed(2)) }]);
    assert.throws(() => plan(boundary + 0.001), /header/);
    assert.throws(() => plan(32, "0-3"), /header/);
    assert.deepEqual(plan(32, "0-1"), [{ start: 0, end: 1 }]);
  });
}
