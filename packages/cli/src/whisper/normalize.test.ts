import { describe, it, expect, afterEach } from "vitest";
import { writeFileSync, readFileSync, readdirSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { parseExpressionAt } from "acorn";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Script } from "node:vm";
import { Window } from "happy-dom";
import {
  loadTranscript,
  detectFormat,
  patchCaptionHtml,
  captionPatchLines,
  formatSrt,
  formatVtt,
  wordsToCues,
} from "./normalize.js";
import { detectSpeechOnset } from "./transcribe.js";

function tmpFile(name: string, content: string | Uint8Array): string {
  const dir = mkdtempSync(join(tmpdir(), "hf-normalize-test-"));
  dirs.push(dir);
  const path = join(dir, name);
  writeFileSync(path, content);
  return path;
}

let dirs: string[] = [];

afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});

describe("detectFormat", () => {
  it("detects SRT by extension", () => {
    const path = tmpFile("test.srt", "1\n00:00:01,000 --> 00:00:02,000\nHello\n");
    expect(detectFormat(path)).toBe("srt");
  });

  it("detects VTT by extension", () => {
    const path = tmpFile("test.vtt", "WEBVTT\n\n00:00:01.000 --> 00:00:02.000\nHello\n");
    expect(detectFormat(path)).toBe("vtt");
  });

  it("detects a JSON transcript saved with a UTF-8 BOM", () => {
    const path = tmpFile(
      "bom.json",
      `\uFEFF${JSON.stringify({ transcription: [{ offsets: { from: 0, to: 1000 }, text: " Hi", tokens: [{ text: " Hi", offsets: { from: 0, to: 1000 }, p: 0.9 }] }] })}`,
    );
    expect(detectFormat(path)).toBe("whisper-cpp");
  });

  it("detects whisper-cpp JSON", () => {
    const path = tmpFile(
      "transcript.json",
      JSON.stringify({
        transcription: [
          {
            offsets: { from: 0, to: 2000 },
            text: " Hello world.",
            tokens: [
              { text: " Hello", offsets: { from: 0, to: 1000 }, p: 0.98 },
              { text: " world", offsets: { from: 1000, to: 2000 }, p: 0.95 },
            ],
          },
        ],
      }),
    );
    expect(detectFormat(path)).toBe("whisper-cpp");
  });

  it("detects OpenAI JSON", () => {
    const path = tmpFile(
      "openai.json",
      JSON.stringify({
        words: [
          { word: "Hello", start: 0.0, end: 0.5 },
          { word: "world", start: 0.6, end: 1.2 },
        ],
      }),
    );
    expect(detectFormat(path)).toBe("openai");
  });

  it("detects normalized word array", () => {
    const path = tmpFile(
      "words.json",
      JSON.stringify([
        { text: "Hello", start: 0.0, end: 0.5 },
        { text: "world", start: 0.6, end: 1.2 },
      ]),
    );
    expect(detectFormat(path)).toBe("words-json");
  });
});

const KOREAN_SRT = "1\n00:00:00,500 --> 00:00:02,000\n안녕하세요, 여러분.\n";

describe("loadTranscript", () => {
  it.each([
    ["00:00:01.000", "00:00:03.500", "align:start"],
    ["00:01.000", "00:03.500", "align:start"],
    ["00:00:01.000", "00:00:03.500", "line:90% position:50%,center size:80% align:center"],
    ["00:01.000", "00:03.500", "\tvertical:rl\tline:0"],
    ["00:00:01.000", "00:00:03.500", "region:captions"],
  ])("retains VTT end time before cue settings: %s --> %s %s", (start, end, settings) => {
    const source = `WEBVTT\n\nfirst\n${start} --> ${end} ${settings}\nFirst phrase\n\nsecond\n00:04.000 --> 00:06.000\nSecond phrase\n`;
    const { words } = loadTranscript(tmpFile("settings.vtt", source));
    expect(words).toEqual([
      { text: "First phrase", start: 1, end: 3.5, id: "w0" },
      { text: "Second phrase", start: 4, end: 6, id: "w1" },
    ]);
    expect(formatSrt(words, { preGrouped: true })).toBe(
      "1\n00:00:01,000 --> 00:00:03,500\nFirst phrase\n\n2\n00:00:04,000 --> 00:00:06,000\nSecond phrase\n",
    );
  });

  it("reads an empty word list as a transcript with no words", () => {
    expect(loadTranscript(tmpFile("transcript.json", "[]"))).toEqual({
      words: [],
      format: "words-json",
    });
  });

  it.each([".srt", ".vtt"])("refuses a %s file that is not UTF-8 instead of garbling it", (ext) => {
    const header = ext === ".vtt" ? "WEBVTT\n\n" : "1\n";
    const time = ext === ".vtt" ? "00:00.500 --> 00:02.000" : "00:00:00,500 --> 00:00:02,000";
    // "안녕하세요" in CP949, the encoding of most Korean subtitles from older tools
    const korean = Buffer.from("bec8b3e7c7cfbcbcbfe4", "hex");
    const path = tmpFile(
      `subtitles.utf8${ext}`,
      Buffer.concat([Buffer.from(`${header}${time}\n`), korean, Buffer.from("\n")]),
    );
    expect(() => loadTranscript(path)).toThrow(/is not UTF-8 text.*CP949.*iconv -f CP949/s);
    // The suggested command must not redirect onto a fixed name: the shell would truncate
    // an input already called subtitles.utf8.srt before iconv reads it.
    expect(() => loadTranscript(path)).toThrow(
      `iconv -f CP949 -t UTF-8 "${path}" > <new-file>${ext}`,
    );
  });

  it.each([
    ["UTF-8 with a BOM", Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(KOREAN_SRT)])],
    [
      "UTF-16LE with a BOM",
      Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(KOREAN_SRT, "utf16le")]),
    ],
  ])("reads a Korean SRT saved as %s", (_, bytes) => {
    expect(loadTranscript(tmpFile("korean.srt", bytes)).words).toEqual([
      { text: "안녕하세요, 여러분.", start: 0.5, end: 2, id: "w0" },
    ]);
  });

  it("still rejects a JSON array that is not a word list", () => {
    expect(() => loadTranscript(tmpFile("transcript.json", '[{"foo":1}]'))).toThrow(
      /Unrecognized JSON transcript format/,
    );
  });

  it("reads whisper-cli output whose floats are nan, -nan, inf or MSVC's -nan(ind)", () => {
    // Token objects as whisper.cpp's cli.cpp writes them: tab-indented, floats via iostream.
    const token = (text: string, from: number, to: number, p: string) =>
      [
        "\t\t\t{",
        `\t\t\t\t"text": "${text}",`,
        `\t\t\t\t"timestamps": {`,
        `\t\t\t\t\t"from": "00:00:00.000",`,
        `\t\t\t\t\t"to": "00:00:00.500"`,
        `\t\t\t\t},`,
        `\t\t\t\t"offsets": {`,
        `\t\t\t\t\t"from": ${from},`,
        `\t\t\t\t\t"to": ${to}`,
        `\t\t\t\t},`,
        `\t\t\t\t"id": 50364,`,
        `\t\t\t\t"p": ${p},`,
        `\t\t\t\t"t_dtw": -1`,
        "\t\t\t}",
      ].join("\n");
    const raw = `{\n\t"transcription": [\n\t\t{\n\t\t\t"tokens": [\n${[
      token(" nan", 0, 500, "nan"),
      token(" world", 600, 1200, "-nan"),
      token(" again", 1300, 1800, "inf"),
      token(" later", 1900, 2400, "-nan(ind)"),
    ].join(",\n")}\n\t\t\t]\n\t\t}\n\t]\n}\n`;
    const { words, format } = loadTranscript(tmpFile("transcript.json", raw));
    expect(format).toBe("whisper-cpp");
    expect(words).toEqual([
      { text: "nan", start: 0, end: 0.5, id: "w0" },
      { text: "world", start: 0.6, end: 1.2, id: "w1" },
      { text: "again", start: 1.3, end: 1.8, id: "w2" },
      { text: "later", start: 1.9, end: 2.4, id: "w3" },
    ]);
  });

  it("keeps each timed segment from whisper-cli --output-json without word tokens", () => {
    const transcription = [
      { text: " Please open the window.", offsets: { from: 0, to: 1300 } },
      { text: " [BLANK_AUDIO]", offsets: { from: 1300, to: 3200 } },
      { text: "下雪了。", offsets: { from: 3260, to: 5320 } },
    ];
    const { words, format } = loadTranscript(
      tmpFile("plain.json", JSON.stringify({ transcription })),
    );
    expect(format).toBe("whisper-cpp");
    expect(words).toEqual([
      { id: "w0", text: "Please open the window.", start: 0, end: 1.3 },
      { id: "w1", text: "下雪了。", start: 3.26, end: 5.32 },
    ]);
  });

  it("does not invent timings for whisper-cpp segments with missing or invalid offsets", () => {
    const transcription = [
      { text: " No timing" },
      { text: " No end", offsets: { from: 100 } },
      { text: " Negative", offsets: { from: -100, to: 100 } },
      { text: " Empty", offsets: { from: 100, to: 100 } },
      { text: " Backwards", offsets: { from: 500, to: 300 } },
    ];
    expect(
      loadTranscript(tmpFile("untimed.json", JSON.stringify({ transcription }))).words,
    ).toEqual([]);
  });

  it("parses whisper-cpp JSON with punctuation merging", () => {
    const path = tmpFile(
      "transcript.json",
      JSON.stringify({
        transcription: [
          {
            text: " Hello, world.",
            offsets: { from: 0, to: 1300 },
            tokens: [
              { text: " Hello", offsets: { from: 0, to: 500 } },
              { text: ",", offsets: { from: 500, to: 550 } },
              { text: " world", offsets: { from: 600, to: 1200 } },
              { text: ".", offsets: { from: 1200, to: 1250 } },
            ],
          },
        ],
      }),
    );
    const { words, format } = loadTranscript(path);
    expect(format).toBe("whisper-cpp");
    expect(words).toEqual([
      { text: "Hello,", start: 0, end: 0.55, id: "w0" },
      { text: "world.", start: 0.6, end: 1.25, id: "w1" },
    ]);
  });

  it("filters whisper-cpp non-speech tokens", () => {
    const path = tmpFile(
      "transcript.json",
      JSON.stringify({
        transcription: [
          {
            tokens: [
              { text: "[_BEG_]", offsets: { from: 0, to: 0 } },
              { text: " Hello", offsets: { from: 100, to: 500 } },
              { text: "[BLANK_AUDIO]", offsets: { from: 500, to: 1000 } },
            ],
          },
        ],
      }),
    );
    const { words } = loadTranscript(path);
    expect(words).toHaveLength(1);
    expect(words[0]?.text).toBe("Hello");
  });

  it("parses OpenAI Whisper API response", () => {
    const path = tmpFile(
      "openai.json",
      JSON.stringify({
        text: "Hello world",
        words: [
          { word: "Hello", start: 0.0, end: 0.5 },
          { word: "world", start: 0.6, end: 1.2 },
        ],
      }),
    );
    const { words, format } = loadTranscript(path);
    expect(format).toBe("openai");
    expect(words).toEqual([
      { text: "Hello", start: 0, end: 0.5, id: "w0" },
      { text: "world", start: 0.6, end: 1.2, id: "w1" },
    ]);
  });

  it("keeps neighbouring captions apart when joining them would read as markup", () => {
    const words = [
      { id: "w0", text: "index<length", start: 1, end: 3 },
      { id: "w1", text: "count>0", start: 3, end: 4 },
      { id: "w2", text: "Then", start: 4, end: 4.4 },
      { id: "w3", text: "stop", start: 4.4, end: 5 },
    ];

    const again = loadTranscript(tmpFile("compared.srt", formatSrt(words))).words;

    expect(again.map(({ text, start, end }) => [text, start, end])).toEqual([
      ["index<length", 1, 3],
      ["count>0 Then stop", 3, 5],
    ]);
  });

  it("joins words that carry their own formatting as before", () => {
    const words = ["This", "is", "<i>really</i>", "good"].map((text, i) => ({
      text,
      start: i / 2,
      end: (i + 1) / 2,
    }));

    expect(wordsToCues(words).map(({ text }) => text)).toEqual(["This is <i>really</i> good"]);
  });

  it("shows the markup of one tag spread over two words, and loses no text", () => {
    const words = ["<font", 'color="red">hi</font>'].map((text, i) => ({
      id: `w${i}`,
      text,
      start: i,
      end: i + 1,
    }));

    const again = loadTranscript(tmpFile("spread.srt", formatSrt(words))).words;

    expect(again.map(({ text }) => text)).toEqual(["<font", 'color="red">hi']);
  });

  it.each(["{\\an8}", "<i>{\\an8}</i>"])("leaves out a caption that is only %j", (payload) => {
    const source = ["1", "00:00:01,000 --> 00:00:03,000", payload].join("\n");
    expect(loadTranscript(tmpFile("instruction.srt", source)).words).toEqual([]);
  });

  it.each([
    ["{\\an8}위쪽 자막", "위쪽 자막"],
    ["<i>{\\pos(20,40)\\b1}Hello{\\b0}</i> {world}", "Hello {world}"],
    ["{\\an8 unfinished", "{\\an8 unfinished"],
    ["{\\an8}2 < 3 &amp; 4", "2 < 3 &amp; 4"],
    ["e^{{\\i1}\\pi i{\\i0}} + 1 = 0", "e^{\\pi i} + 1 = 0"],
    ["{{\\b1}\\n{\\b0}}", "{\\n}"],
    ["{\\pi} {\\notAnOverride} {\\an99}", "{\\pi} {\\notAnOverride} {\\an99}"],
  ])("removes complete ASS override blocks from SRT text %j", (payload, expected) => {
    const source = ["1", "00:00:01,000 --> 00:00:03,000", payload].join("\n");
    const { words } = loadTranscript(tmpFile("overrides.srt", source));
    expect(loadTranscript(tmpFile("export.srt", formatSrt(words))).words).toEqual(words);
    expect(words).toEqual([{ id: "w0", text: expected, start: 1, end: 3 }]);
  });

  it.each([
    "{{\\b1}\\an8{\\b0}}",
    "x<{\\i1}y{\\i0} and z>0",
    "<{\\i1}Hello{\\i0}>",
    "2 <{\\i1}x{\\i0} && y > 3",
  ])("preserves %j when removing overrides would create markup", (payload) => {
    const source = ["1", "00:00:01,000 --> 00:00:03,000", payload].join("\n");
    const { words } = loadTranscript(tmpFile("literal.srt", source));
    expect(words[0]?.text).toBe(payload);
    expect(loadTranscript(tmpFile("again.srt", formatSrt(words))).words).toEqual(words);
  });

  it.each([
    ["Use {<i>\\an8</i>} here", "Use {\\an8} here"],
    ["{<i>\\b1</i>}", "{\\b1}"],
  ])("keeps braces that only read as an override without their HTML: %j", (payload, expected) => {
    const source = ["1", "00:00:01,000 --> 00:00:03,000", payload].join("\n");
    expect(loadTranscript(tmpFile("inside.srt", source)).words[0]?.text).toBe(expected);
  });

  it.each([
    ["srt", "00:00:01,125000", "00:00:02,875750"],
    ["vtt", "00:00:01.125000", "00:00:02.875750 align:start"],
    ["vtt", "00:01.125000", "00:02.875750"],
  ])("keeps extra fractional digits in %s timestamps below one second (%s)", (ext, start, end) => {
    const header = ext === "srt" ? "1" : "WEBVTT\n";
    const source = [header, start + " --> " + end, "First cue"].join("\n");
    const { words } = loadTranscript(tmpFile("precision." + ext, source));
    expect(words[0]?.start).toBeCloseTo(1.125, 6);
    expect(words[0]?.end).toBeCloseTo(2.87575, 6);
    expect(formatSrt(words)).toContain("00:00:01,125 --> 00:00:02,876");
  });

  it("reads short decimal fractions in SRT cues", () => {
    const source = "1\n00:00:01,5 --> 00:00:02,05\nFirst cue";
    const { words } = loadTranscript(tmpFile("short.srt", source));
    expect(words[0]).toMatchObject({ start: 1.5, end: 2.05 });
  });

  it.each([
    ["srt", "00:01:04", "00:01:06"],
    ["vtt", "00:01:04", "00:01:06"],
    ["vtt", "01:04", "01:06"],
  ])("reads whole-second times in %s cues (%s)", (ext, start, end) => {
    const header = ext === "srt" ? "1" : "WEBVTT\n";
    const source = [header, start + " --> " + end, "First cue"].join("\n");
    const { words } = loadTranscript(tmpFile("whole." + ext, source));
    expect(words[0]).toMatchObject({ text: "First cue", start: 64, end: 66 });
  });

  it("parses SRT files", () => {
    const srt = `1
00:00:01,000 --> 00:00:03,500
Hello world

2
00:00:04,000 --> 00:00:06,000
How are you
`;
    const path = tmpFile("captions.srt", srt);
    const { words, format } = loadTranscript(path);
    expect(format).toBe("srt");
    expect(words).toEqual([
      { text: "Hello world", start: 1.0, end: 3.5, id: "w0" },
      { text: "How are you", start: 4.0, end: 6.0, id: "w1" },
    ]);
  });

  it.each([
    ["   ", "2\r\n"],
    ["\t", "2\r\n"],
    [" \t ", ""],
  ])("keeps SRT cues separate across a %j line", (separator, index) => {
    const first = "1\r\n00:00:01,000 --> 00:00:02,000\r\nFirst\r\nline";
    const second = `${index}00:00:03,000 --> 00:00:04,000\r\nSecond`;
    const srt = [first, separator, second].join("\r\n");

    expect(loadTranscript(tmpFile("padded.srt", srt)).words).toEqual([
      { text: "First line", start: 1, end: 2, id: "w0" },
      { text: "Second", start: 3, end: 4, id: "w1" },
    ]);
  });

  it.each([
    ["srt", "1\n00:00:01 --> 00:00:02\nFirst\n \n2\n00:00:03 --> 00:00:04\nSecond"],
    ["srt", "00:00:01 --> 00:00:02\nFirst\n \n00:00:03 --> 00:00:04,000\nSecond"],
    ["vtt", "WEBVTT\n\n00:00:01 --> 00:00:02\nFirst\n \n00:00:03 --> 00:00:04\nSecond"],
    ["vtt", "WEBVTT\n\n00:01 --> 00:02\nFirst\n \n00:03 --> 00:04 align:start\nSecond"],
  ])("keeps %s cues without milliseconds separate across a padded line", (ext, source) => {
    expect(loadTranscript(tmpFile(`whole-seconds.${ext}`, source)).words).toEqual([
      { text: "First", start: 1, end: 2, id: "w0" },
      { text: "Second", start: 3, end: 4, id: "w1" },
    ]);
  });

  it("keeps text after a padded line inside the same SRT cue", () => {
    const srt = "1\n00:00:01,000 --> 00:00:02,000\nFirst\n \nline\n";
    expect(loadTranscript(tmpFile("multiline.srt", srt)).words[0]?.text).toMatch(/^First\s+line$/);
  });

  it("keeps a partial timestamp line and its tail in the original SRT cue", () => {
    const srt = "00:00:01,000 --> 00:00:02,000\nFirst\n \n00:00:03,000 --> a note\ntail";
    expect(loadTranscript(tmpFile("partial.srt", srt)).words).toEqual([
      {
        text: expect.stringMatching(/^First\s+00:00:03,000 --> a note tail$/),
        start: 1,
        end: 2,
        id: "w0",
      },
    ]);
  });

  it.each(["   ", "\t", " \t "])("separates VTT cues across %j without dropping text", (pad) => {
    const source = [
      "WEBVTT",
      "",
      "00:01.000 --> 00:03.000",
      "첫 번째 줄",
      pad,
      "continued",
      pad,
      "00:04.000 --> 00:06.000 align:start",
      "두 번째 줄",
      pad,
      "third",
      "00:07.000 --> 00:08.000",
      "끝",
    ].join("\r\n");
    const { words } = loadTranscript(tmpFile("padded.vtt", source));
    expect(
      words.map(({ text, start, end }) => [text.trim().replace(/\s+/g, " "), start, end]),
    ).toEqual([
      ["첫 번째 줄 continued", 1, 3],
      ["두 번째 줄", 4, 6],
      ["끝", 7, 8],
    ]);
  });

  it.each(["", "next"])("keeps incomplete VTT timing lines ending in %j as text", (end) => {
    const source = [
      "WEBVTT",
      "",
      "00:01.000 --> 00:03.000",
      "A",
      "  ",
      "00:04.000 --> " + end,
      "B",
    ].join("\n");
    const { words } = loadTranscript(tmpFile("incomplete.vtt", source));
    expect(words).toHaveLength(1);
    expect(words[0]?.text).toContain("00:04.000 -->");
    expect(words[0]?.text).toMatch(/B$/);
  });

  it("does not mistake an incomplete timing line for a VTT cue identifier", () => {
    const source = [
      "WEBVTT",
      "",
      "00:01.000 --> 00:03.000",
      "A",
      "  ",
      "00:04.000 -->",
      "00:07.000 --> 00:08.000",
      "B",
    ].join("\n");
    const { words } = loadTranscript(tmpFile("invalid-id.vtt", source));
    expect(words.map(({ text }) => text).join(" ")).toMatch(/B$/);
  });

  it.each(["00:05.000 --> 00:06.000", "00:60.000", "61:00.000", "00:01.000"])(
    "keeps continuation text before invalid VTT end %j",
    (end) => {
      const source = [
        "WEBVTT",
        "",
        "00:01.000 --> 00:03.000",
        "A",
        "  ",
        "continued",
        "00:04.000 --> " + end,
        "B",
      ].join("\n");
      const { words } = loadTranscript(tmpFile("invalid-end.vtt", source));
      expect(words[0]?.text).toContain("continued");
    },
  );

  it("parses VTT files", () => {
    const vtt = `WEBVTT

00:00:01.000 --> 00:00:03.500
Hello world

00:00:04.000 --> 00:00:06.000
How are you
`;
    const path = tmpFile("captions.vtt", vtt);
    const { words, format } = loadTranscript(path);
    expect(format).toBe("vtt");
    expect(words).toEqual([
      { text: "Hello world", start: 1.0, end: 3.5, id: "w0" },
      { text: "How are you", start: 4.0, end: 6.0, id: "w1" },
    ]);
  });

  it.each([
    ["ALICE: Hello there", "ALICE: Hello there"],
    ["ALICE: Hello\nBOB: Welcome", "ALICE: Hello BOB: Welcome"],
    ["Hello there\nALICE: Welcome", "Hello there ALICE: Welcome"],
    ["ALICE: Hello\nWelcome back", "ALICE: Hello Welcome back"],
    ["HOST-NAME: Welcome", "HOST-NAME: Welcome"],
    ["Alice: Hello there", "Alice: Hello there"],
  ])("preserves the VTT cue payload %j", (payload, text) => {
    const vtt = `WEBVTT\nX-TIMESTAMP-MAP:LOCAL:00:00:00.000,MPEGTS:900000\n\n00:00:01.000 --> 00:00:03.500\n${payload}\n\n00:00:04.000 --> 00:00:06.000\nHow are you\n`;
    const { words } = loadTranscript(tmpFile("speaker.vtt", vtt));
    expect(words).toEqual([
      { text, start: 1, end: 3.5, id: "w0" },
      { text: "How are you", start: 4, end: 6, id: "w1" },
    ]);
    expect(loadTranscript(tmpFile("speaker-roundtrip.vtt", formatVtt(words))).words).toEqual(words);
    expect(loadTranscript(tmpFile("speaker-roundtrip.srt", formatSrt(words))).words).toEqual(words);
  });

  it("parses VTT with short timestamps (MM:SS.mmm)", () => {
    const vtt = `WEBVTT

01:23.456 --> 02:00.000
Short format
`;
    const path = tmpFile("short.vtt", vtt);
    const { words } = loadTranscript(path);
    expect(words[0]?.start).toBeCloseTo(83.456, 2);
    expect(words[0]?.end).toBe(120.0);
  });

  it("strips HTML tags from SRT/VTT", () => {
    const srt = `1
00:00:01,000 --> 00:00:03,000
<b>Bold</b> and <i>italic</i>
`;
    const path = tmpFile("tags.srt", srt);
    const { words } = loadTranscript(path);
    expect(words[0]?.text).toBe("Bold and italic");
  });

  it.each([
    ["Score: 2 < 3 and 5 > 4.", "Score: 2 < 3 and 5 > 4."],
    ["2<3 and <i>5</i>>4", "2<3 and 5>4"],
    ['<b title="n > 2">index</b><length', "index<length"],
    ['<font color="red">x</font> <= 2 &amp; y >= 1', "x <= 2 &amp; y >= 1"],
  ])("keeps comparisons in SRT cue text: %s", (payload, text) => {
    const { words } = loadTranscript(
      tmpFile("math.srt", `1\n00:00:01,000 --> 00:00:02,100\n${payload}\n`),
    );
    expect(words).toEqual([{ id: "w0", start: 1, end: 2.1, text }]);
  });

  it("keeps SRT comment text out of exported cues, including a comment at end of input", () => {
    const srt = "1\n00:00:01,000 --> 00:00:02,000\n<i>2 < 3</i><!-- note --> &amp; 4<!-- draft";
    const { words } = loadTranscript(tmpFile("comments.srt", srt));
    expect(words[0]?.text).toBe("2 < 3 &amp; 4");
    expect(formatVtt(words)).toContain("2 &lt; 3 &amp;amp; 4");
  });

  it("assigns w{index} ids to normalized word arrays", () => {
    const input = [
      { text: "Hello", start: 0.0, end: 0.5 },
      { text: "world", start: 0.6, end: 1.2 },
    ];
    const path = tmpFile("normalized.json", JSON.stringify(input));
    const { words, format } = loadTranscript(path);
    expect(format).toBe("words-json");
    expect(words).toEqual([
      { text: "Hello", start: 0, end: 0.5, id: "w0" },
      { text: "world", start: 0.6, end: 1.2, id: "w1" },
    ]);
  });

  it("preserves existing ids and repairs empty-string ids from legacy files", () => {
    const input = [
      { text: "Hello", start: 0.0, end: 0.5, id: "keep-me" },
      { text: "world", start: 0.6, end: 1.2, id: "" },
      { text: "again", start: 1.3, end: 1.8 },
    ];
    const path = tmpFile("legacy.json", JSON.stringify(input));
    const { words } = loadTranscript(path);
    expect(words.map((w) => w.id)).toEqual(["keep-me", "w1", "w2"]);
  });

  it("keeps missing word ids distinct from ids on earlier and later words", () => {
    const input = ["w2", "", undefined, "w1", "w5"].map((id, i) => ({
      id,
      text: String(i),
      start: i,
      end: i + 1,
    }));
    const { words } = loadTranscript(tmpFile("edited.json", JSON.stringify(input)));
    const ids = words.map((word) => word.id);
    expect(new Set(ids).size).toBe(input.length);
    expect([ids[0], ids[3], ids[4]]).toEqual(["w2", "w1", "w5"]);
    expect(loadTranscript(tmpFile("again.json", JSON.stringify(words))).words).toEqual(words);
  });
});

describe("subtitle line endings", () => {
  it.each([
    ["srt", "\r\n"],
    ["srt", "\r"],
    ["vtt", "\r\n"],
    ["vtt", "\r"],
  ])("keeps separate %s cues with %j line endings", (ext, newline) => {
    const timestamp = ext === "srt" ? "," : ".";
    const lines = [
      ...(ext === "vtt" ? ["WEBVTT", ""] : []),
      "1",
      `00:00:01${timestamp}000 --> 00:00:03${timestamp}500`,
      "<b>Hello</b> world",
      "Again",
      "",
      "2",
      `00:00:04${timestamp}000 --> 00:00:06${timestamp}000`,
      "How are you",
      "",
    ];
    const { words, format } = loadTranscript(tmpFile(`captions.${ext}`, lines.join(newline)));
    expect(format).toBe(ext);
    expect(words).toEqual([
      { text: "Hello world Again", start: 1, end: 3.5, id: "w0" },
      { text: "How are you", start: 4, end: 6, id: "w1" },
    ]);
    expect(formatSrt(words, { preGrouped: true })).toBe(
      "1\n00:00:01,000 --> 00:00:03,500\nHello world Again\n\n2\n00:00:04,000 --> 00:00:06,000\nHow are you\n",
    );
  });

  it("preserves WebVTT cues when newline forms are mixed", () => {
    const source =
      "WEBVTT\r\n\r\n00:01.000 --> 00:02.000\rFirst phrase\r\r00:03.000 --> 00:04.000\nSecond phrase\n";
    expect(loadTranscript(tmpFile("mixed.vtt", source)).words).toEqual([
      { text: "First phrase", start: 1, end: 2, id: "w0" },
      { text: "Second phrase", start: 3, end: 4, id: "w1" },
    ]);
  });
});

describe("caption formatting", () => {
  it.each([
    ["R&D <config> next", "R&amp;D &lt;config&gt; next"],
    ["Literal &lt; &amp; references", "Literal &amp;lt; &amp;amp; references"],
    ["3 < 4 and 5 > 2", "3 &lt; 4 and 5 &gt; 2"],
    ["R&D --> next", "R&amp;D --&gt; next"],
  ])("preserves literal WebVTT text %j on export and reimport", (text, payload) => {
    const words = [{ text, start: 1, end: 2, id: "w0" }];
    const output = formatVtt(words);
    expect(output).toBe(`WEBVTT\n\n00:00:01.000 --> 00:00:02.000\n${payload}\n`);
    expect(loadTranscript(tmpFile("literal.vtt", output)).words).toEqual(words);
  });

  it.each([
    ["R&amp;D &lt;config&gt; next", "R&D <config> next"],
    ["&quot;quoted&quot; &apos;text&apos;", "\"quoted\" 'text'"],
    ["&#38; &#x3c; &#60;", "& < <"],
    ["Literal &amp;lt; &amp;amp; references", "Literal &lt; &amp; references"],
    ["<b>R&amp;D</b> &lt;config&gt;", "R&D <config>"],
    ["A&nbsp;B&lrm;&rlm;", "A\u00a0B\u200e\u200f"],
    ["Keep &unknown;", "Keep &unknown;"],
  ])("decodes the WebVTT cue payload %j once", (payload, text) => {
    const input = `WEBVTT\n\n00:00:01.000 --> 00:00:02.000\n${payload}\n`;
    expect(loadTranscript(tmpFile("entities.vtt", input)).words).toEqual([
      { text, start: 1, end: 2, id: "w0" },
    ]);
  });

  it("round-trips SRT cues through normalized words", () => {
    const srt = `1
00:00:01,000 --> 00:00:03,500
Write HTML.

2
00:00:03,500 --> 00:00:06,000
Render video. Built for agents.
`;
    const path = tmpFile("captions.srt", srt);
    const { words } = loadTranscript(path);

    const output = formatSrt(words);
    expect(output).toBe(srt);

    const reparsed = loadTranscript(tmpFile("roundtrip.srt", output));
    expect(reparsed.words).toEqual(words);
  });

  it("round-trips VTT cues through normalized words", () => {
    const vtt = `WEBVTT

00:00:01.000 --> 00:00:03.500
Write HTML.

00:00:03.500 --> 00:00:06.000
Render video. Built for agents.
`;
    const path = tmpFile("captions.vtt", vtt);
    const { words } = loadTranscript(path);

    const output = formatVtt(words);
    expect(output).toBe(vtt);

    const reparsed = loadTranscript(tmpFile("roundtrip.vtt", output));
    expect(reparsed.words).toEqual(words);
  });

  it("groups word-level transcript entries into readable cues", () => {
    const cues = wordsToCues(
      [
        { text: "Write", start: 0, end: 0.2 },
        { text: "HTML.", start: 0.2, end: 0.5 },
        { text: "Render", start: 0.7, end: 0.9 },
        { text: "video", start: 0.9, end: 1.1 },
        { text: "for", start: 1.1, end: 1.2 },
        { text: "agents.", start: 1.2, end: 1.6 },
        { text: "Fresh", start: 2.5, end: 2.8 },
        { text: "tracks.", start: 3.9, end: 4.1 },
      ],
      { maxChars: 18, maxGap: 0.8 },
    );

    expect(cues).toEqual([
      { text: "Write HTML.", start: 0, end: 0.5 },
      { text: "Render video for", start: 0.7, end: 1.2 },
      { text: "agents.", start: 1.2, end: 1.6 },
      { text: "Fresh", start: 2.5, end: 2.8 },
      { text: "tracks.", start: 3.9, end: 4.1 },
    ]);
  });

  it("joins CJK word-level tokens without inserting spaces", () => {
    const cues = wordsToCues([
      { text: "你", start: 0, end: 0.3 },
      { text: "好", start: 0.3, end: 0.6 },
      { text: "世界", start: 0.6, end: 1.0 },
    ]);
    expect(cues).toEqual([{ text: "你好世界", start: 0, end: 1 }]);
  });

  it("counts Hangul, Han and kana as two columns of a cue's width budget", () => {
    // whisper.cpp small, --language ko, on macOS `say -v Yuna`; Korean gets no punctuation
    const korean = [
      ["안녕하세요", 0.01, 1.06],
      ["여러분", 1.06, 1.47],
      ["오늘은", 1.72, 2.06],
      ["서울", 2.16, 2.33],
      ["여행", 2.33, 2.57],
      ["코스를", 2.57, 2.9],
      ["소개해", 3.01, 3.23],
      ["드릴게요", 3.33, 4.32],
      ["첫", 4.57, 4.72],
      ["번째는", 4.72, 5.21],
      ["경복궁입니다", 5.21, 6.56],
    ].map(([text, start, end]) => ({
      text: text as string,
      start: start as number,
      end: end as number,
    }));
    expect(wordsToCues(korean).map((c) => c.text)).toEqual([
      "안녕하세요 여러분 오늘은 서울 여행 코스를",
      "소개해 드릴게요 첫 번째는 경복궁입니다",
    ]);

    const japanese = Array.from(
      "今日は東京の美術館を三つ回ってから夜は浅草で食事をしました",
      (ch, i) => ({
        text: ch,
        start: i * 0.2,
        end: i * 0.2 + 0.2,
      }),
    );
    const cues = wordsToCues(japanese);
    expect(cues.map((c) => c.text).join("")).toBe(japanese.map((w) => w.text).join(""));
    expect(cues.map((c) => [...c.text].length)).toEqual([21, 8]);
  });

  it("still fits 42 Latin characters in a cue", () => {
    const words = "one two three four five six seven eight nine ten eleven twelve".split(" ");
    const cues = wordsToCues(
      words.map((text, i) => ({ text, start: i * 0.3, end: i * 0.3 + 0.3 })),
    );
    expect(cues.map((c) => c.text)).toEqual([
      "one two three four five six seven eight", // 39 + " nine" = 44
      "nine ten eleven twelve",
    ]);
  });

  it("joins short supplementary Han tokens without spaces and keeps longer cues separate", () => {
    const tokens = [
      { text: "𠮷𠮷", start: 0, end: 0.4 },
      { text: "丽𠮷", start: 0.4, end: 1 },
    ];
    expect(wordsToCues(tokens)).toEqual([{ text: "𠮷𠮷丽𠮷", start: 0, end: 1 }]);
    const phrases = tokens.map((word) => ({ ...word, text: "𠮷𠮷𠮷𠮷" }));
    expect(wordsToCues(phrases)).toEqual(phrases);
  });

  it("keeps phrase-level CJK entries as separate cues", () => {
    // Chinese has no inter-word spaces, so the whitespace test cannot see
    // that these are phrases; they used to collapse into one cue spanning
    // the whole transcript.
    const cues = wordsToCues([
      { text: "这是第一个句子", start: 0, end: 2 },
      { text: "这是第二个句子", start: 2, end: 4 },
      { text: "这是第三个句子", start: 4, end: 6 },
    ]);
    expect(cues).toHaveLength(3);
    expect(cues[0]).toEqual({
      text: "这是第一个句子",
      start: 0,
      end: 2,
    });
  });

  it("keeps phrase-level Thai entries as separate cues", () => {
    const cues = wordsToCues([
      { text: "สวัสดีครับ", start: 0, end: 2 },
      { text: "ยินดีต้อนรับ", start: 2, end: 4 },
    ]);
    expect(cues).toHaveLength(2);
  });

  it("treats entries at the length threshold as phrases", () => {
    // Four characters is the boundary: at or above it the entries are read as
    // phrase-level cues, below it as word-level tokens.
    const cues = wordsToCues([
      { text: "你好世界", start: 0, end: 2 },
      { text: "谢谢大家", start: 2, end: 4 },
    ]);
    expect(cues).toHaveLength(2);
  });

  it("still groups word-level CJK tokens into cues", () => {
    // The mirror of the case above: short per-token entries are word-level
    // whisper output and must still be joined.
    const cues = wordsToCues([
      { text: "你", start: 0, end: 0.3 },
      { text: "好", start: 0.3, end: 0.6 },
      { text: "世", start: 0.6, end: 0.9 },
      { text: "界", start: 0.9, end: 1.2 },
    ]);
    expect(cues).toEqual([{ text: "你好世界", start: 0, end: 1.2 }]);
  });

  it("preserves single-word cue boundaries when preGrouped", () => {
    // Phrase-level cues without internal whitespace (one-word or CJK captions)
    // must not merge — auto-detection can't see them, so the caller forces it.
    const cues = wordsToCues(
      [
        { text: "Yes", start: 0, end: 1 },
        { text: "No", start: 1, end: 2 },
      ],
      { preGrouped: true },
    );
    expect(cues).toEqual([
      { text: "Yes", start: 0, end: 1 },
      { text: "No", start: 1, end: 2 },
    ]);
  });
});

describe("whisper-cpp contraction merging", () => {
  it("merges didn + 't into didn't", () => {
    const path = tmpFile(
      "contractions.json",
      JSON.stringify({
        transcription: [
          {
            tokens: [
              { text: " I", offsets: { from: 0, to: 200 } },
              { text: " didn", offsets: { from: 200, to: 500 } },
              { text: "'t", offsets: { from: 500, to: 700 } },
              { text: " know", offsets: { from: 700, to: 1000 } },
            ],
          },
        ],
      }),
    );
    const { words } = loadTranscript(path);
    expect(words).toEqual([
      { text: "I", start: 0, end: 0.2, id: "w0" },
      { text: "didn't", start: 0.2, end: 0.7, id: "w1" },
      { text: "know", start: 0.7, end: 1, id: "w2" },
    ]);
  });

  it("merges I + 'm into I'm", () => {
    const path = tmpFile(
      "im.json",
      JSON.stringify({
        transcription: [
          {
            tokens: [
              { text: " I", offsets: { from: 0, to: 100 } },
              { text: "'m", offsets: { from: 100, to: 300 } },
              { text: " done", offsets: { from: 300, to: 600 } },
            ],
          },
        ],
      }),
    );
    const { words } = loadTranscript(path);
    expect(words[0]?.text).toBe("I'm");
    expect(words[0]?.end).toBe(0.3);
  });

  it("merges could + 've into could've", () => {
    const path = tmpFile(
      "couldve.json",
      JSON.stringify({
        transcription: [
          {
            tokens: [
              { text: " could", offsets: { from: 0, to: 400 } },
              { text: "'ve", offsets: { from: 400, to: 600 } },
              { text: " been", offsets: { from: 600, to: 900 } },
            ],
          },
        ],
      }),
    );
    const { words } = loadTranscript(path);
    expect(words[0]?.text).toBe("could've");
  });
});

describe("whisper-cpp fragment merging", () => {
  it("merges single capital + lowercase: C + aught -> Caught", () => {
    const path = tmpFile(
      "fragments.json",
      JSON.stringify({
        transcription: [
          {
            tokens: [
              { text: " C", offsets: { from: 0, to: 100 } },
              { text: "aught", offsets: { from: 100, to: 500 } },
              { text: " a", offsets: { from: 500, to: 600 } },
            ],
          },
        ],
      }),
    );
    const { words } = loadTranscript(path);
    expect(words[0]?.text).toBe("Caught");
    expect(words[0]?.end).toBe(0.5);
    expect(words).toHaveLength(2);
  });

  it("merges consonant + in': shin + in' -> shinin'", () => {
    const path = tmpFile(
      "dropg.json",
      JSON.stringify({
        transcription: [
          {
            tokens: [
              { text: " shin", offsets: { from: 0, to: 300 } },
              { text: "in'", offsets: { from: 300, to: 500 } },
            ],
          },
        ],
      }),
    );
    const { words } = loadTranscript(path);
    expect(words).toHaveLength(1);
    expect(words[0]?.text).toBe("shinin'");
  });

  it.each([
    [[" 17", " M", " figures"], "17 M figures"],
    [[" Plan", " B", " was", " better"], "Plan B was better"],
    [[" Vitamin", " C", " is", " good"], "Vitamin C is good"],
    [[" '", "Let", " him", " in", "'"], "'Let him in'"],
  ])("keeps spaced tokens as separate words: %j", (tokens, expected) => {
    const path = tmpFile(
      "spaced.json",
      JSON.stringify({
        transcription: [
          {
            tokens: tokens.map((text, i) => ({
              text,
              offsets: { from: i * 100, to: i * 100 + 100 },
            })),
          },
        ],
      }),
    );
    const { words } = loadTranscript(path);
    expect(words.map((word) => word.text).join(" ")).toBe(expected);
  });
});

describe("whisper-cpp opening punctuation", () => {
  const load = (tokens: string[]) => {
    const timed = tokens.map((text, i) => ({
      text,
      offsets: { from: i * 100, to: (i + 1) * 100 },
    }));
    const json = JSON.stringify({ transcription: [{ tokens: timed }] });
    return loadTranscript(tmpFile("opening.json", json)).words;
  };

  it.each([
    [
      [" said", ' "', "hello", " there", '"', " and"],
      ["said", '"hello', 'there"', "and"],
    ],
    [
      [" Rock", " '", "n", "'", " roll"],
      ["Rock", "'n'", "roll"],
    ],
    [
      [" is", " -", "5", " degrees"],
      ["is", "-5", "degrees"],
    ],
    [
      [" or", " .", "5"],
      ["or", ".5"],
    ],
  ])("starts a word at punctuation attached to the next token: %j", (tokens, expected) => {
    expect(load(tokens).map((w) => w.text)).toEqual(expected);
  });

  it.each([
    [
      [" well", " -", " maybe"],
      ["well-", "maybe"],
    ],
    [
      [" there", ' "', " and"],
      ['there"', "and"],
    ],
    [[" there", ' "', "."], ['there".']],
    [[" there", ' "', "[_TT_150]"], ['there"']],
    [[" there", ' "'], ['there"']],
    [
      [" said", ' "', "你好"],
      ['said"', "你好"],
    ],
  ])("keeps other spaced punctuation on the previous word: %j", (tokens, expected) => {
    expect(load(tokens).map((w) => w.text)).toEqual(expected);
  });

  it("times a quoted word from its opening quote and exports the space before it", () => {
    const words = load([" said", ' "', "hello", '"']);
    expect(words).toEqual([
      { text: "said", start: 0, end: 0.1, id: "w0" },
      { text: '"hello"', start: 0.1, end: 0.4, id: "w1" },
    ]);
    expect(formatSrt(words)).toBe('1\n00:00:00,000 --> 00:00:00,400\nsaid "hello"\n');
  });
});

describe("whisper-cpp CJK tokens", () => {
  const token = (text: string, from: number, to: number) => ({ text, offsets: { from, to } });

  // Shaped like whisper-cli --output-json-full on Mandarin speech: no token
  // carries a leading space, not even the first one of a segment.
  function chineseTranscript(): string {
    return tmpFile(
      "transcript.json",
      JSON.stringify({
        transcription: [
          {
            offsets: { from: 0, to: 3990 },
            text: "大家好,今天用AI剪輯。",
            tokens: [
              token("[_BEG_]", 0, 0),
              token("大家好", 10, 730),
              token(",", 1110, 1290),
              token("今天", 1360, 1680),
              token("用", 1680, 2010),
              token("AI", 2010, 2500),
              token("剪", 2970, 3460),
              token("輯", 3460, 3830),
              token("。", 3830, 3990),
            ],
          },
          {
            offsets: { from: 4000, to: 5600 },
            text: "謝謝觀看。",
            tokens: [
              token("謝謝", 4000, 4500),
              token("觀", 4500, 4900),
              token("看", 4900, 5300),
              token("。", 5300, 5600),
              token("[_TT_280]", 5600, 5600),
            ],
          },
        ],
      }),
    );
  }

  it("keeps each CJK token as its own timed word", () => {
    const { words } = loadTranscript(chineseTranscript());
    expect(words.map((w) => [w.text, w.start, w.end])).toEqual([
      ["大家好,", 0.01, 1.29],
      ["今天", 1.36, 1.68],
      ["用", 1.68, 2.01],
      ["AI", 2.01, 2.5],
      ["剪", 2.97, 3.46],
      ["輯。", 3.46, 3.99],
      ["謝謝", 4, 4.5],
      ["觀", 4.5, 4.9],
      ["看。", 4.9, 5.6],
    ]);
  });

  it("preserves token timing on both sides of supplementary Han characters", () => {
    const tokens = [token("AI", 0, 400), token("𠮷", 400, 700), token("2", 700, 900)];
    const path = tmpFile("transcript.json", JSON.stringify({ transcription: [{ tokens }] }));
    const { words } = loadTranscript(path);
    expect(words.map((w) => [w.text, w.start, w.end])).toEqual([
      ["AI", 0, 0.4],
      ["𠮷", 0.4, 0.7],
      ["2", 0.7, 0.9],
    ]);
    expect(wordsToCues(words)).toEqual([{ text: "AI𠮷2", start: 0, end: 0.9 }]);
  });

  it("splits Japanese kana tokens and merges full-width punctuation", () => {
    const path = tmpFile(
      "transcript.json",
      JSON.stringify({
        transcription: [
          {
            tokens: [
              token("こんにち", 0, 400),
              token("は", 400, 600),
              token("、", 600, 700),
              token("世界", 700, 1200),
              token("！", 1200, 1300),
            ],
          },
        ],
      }),
    );
    const { words } = loadTranscript(path);
    expect(words.map((w) => w.text)).toEqual(["こんにち", "は、", "世界！"]);
  });

  it("ends a cue at a CJK sentence mark", () => {
    const { words } = loadTranscript(chineseTranscript());
    expect(wordsToCues(words).map((c) => c.text)).toEqual(["大家好,今天用AI剪輯。", "謝謝觀看。"]);
  });
});

describe("whisper-cpp zero-duration interpolation", () => {
  it("interpolates a cluster of zero-duration words", () => {
    const path = tmpFile(
      "zerodur.json",
      JSON.stringify({
        transcription: [
          {
            tokens: [
              { text: " hello", offsets: { from: 0, to: 500 } },
              { text: " we", offsets: { from: 1000, to: 1000 } },
              { text: " are", offsets: { from: 1000, to: 1000 } },
              { text: " here", offsets: { from: 1000, to: 1000 } },
              { text: " now", offsets: { from: 1500, to: 2000 } },
            ],
          },
        ],
      }),
    );
    const { words } = loadTranscript(path);
    expect(words).toHaveLength(5);
    // The three zero-duration words should be spread between 0.5 and 1.5
    const we = words[1] ?? { start: 0, end: 0, text: "" };
    const are = words[2] ?? { start: 0, end: 0, text: "" };
    const here = words[3] ?? { start: 0, end: 0, text: "" };
    expect(we.start).toBeCloseTo(0.5, 1);
    expect(we.end).toBeCloseTo(0.833, 1);
    expect(are.start).toBeCloseTo(0.833, 1);
    expect(are.end).toBeCloseTo(1.167, 1);
    expect(here.start).toBeCloseTo(1.167, 1);
    expect(here.end).toBeCloseTo(1.5, 1);
    // Each should have positive duration
    expect(we.end).toBeGreaterThan(we.start);
    expect(are.end).toBeGreaterThan(are.start);
    expect(here.end).toBeGreaterThan(here.start);
  });

  it("handles isolated zero-duration word", () => {
    const path = tmpFile(
      "singlezero.json",
      JSON.stringify({
        transcription: [
          {
            tokens: [
              { text: " hello", offsets: { from: 0, to: 500 } },
              { text: " I", offsets: { from: 800, to: 800 } },
              { text: " know", offsets: { from: 1000, to: 1500 } },
            ],
          },
        ],
      }),
    );
    const { words } = loadTranscript(path);
    const iWord = words[1] ?? { start: 0, end: 0, text: "" };
    expect(iWord.end).toBeGreaterThan(iWord.start);
    expect(iWord.start).toBeCloseTo(0.5, 1);
    expect(iWord.end).toBeCloseTo(1, 1);
  });

  it.each([
    {
      name: "touching neighbors",
      tokens: [
        [" hello", 0, 500],
        [" I", 500, 500],
        [" know", 500, 1000],
      ],
      expected: [
        [0, 0.5],
        [0.5, 0.75],
        [0.75, 1],
      ],
    },
    {
      name: "a cluster between touching neighbors",
      tokens: [
        [" hello", 0, 500],
        [" we", 500, 500],
        [" are", 500, 500],
        [" here", 500, 500],
        [" now", 500, 1500],
      ],
      expected: [
        [0, 0.5],
        [0.5, 0.75],
        [0.75, 1],
        [1, 1.25],
        [1.25, 1.5],
      ],
    },
    {
      name: "overlapping neighbors",
      tokens: [
        [" hello", 0, 1200],
        [" I", 1100, 1100],
        [" know", 1000, 1500],
      ],
      expected: [
        [0, 1.2],
        [1.2, 1.35],
        [1.35, 1.5],
      ],
    },
    {
      name: "a next word entirely inside the previous word",
      tokens: [
        [" a", 0, 2000],
        [" b", 1100, 1100],
        [" c", 1000, 1500],
        [" d", 2000, 2500],
      ],
      expected: [
        [0, 2],
        [1, 1.25],
        [1.25, 1.5],
        [2, 2.5],
      ],
    },
    {
      name: "a next word ending just after the previous word",
      tokens: [
        [" a", 0, 2000],
        [" b", 1100, 1100],
        [" c", 1000, 2001],
      ],
      expected: [
        [0, 2],
        [1, 1.501],
        [1.501, 2.001],
      ],
    },
    {
      name: "a gap shorter than a frame",
      tokens: [
        [" hello", 0, 500],
        [" I", 500, 500],
        [" know", 510, 1000],
      ],
      expected: [
        [0, 0.5],
        [0.5, 0.75],
        [0.75, 1],
      ],
    },
    {
      name: "the first word",
      tokens: [
        [" I", 0, 0],
        [" know", 0, 900],
      ],
      expected: [
        [0, 0.45],
        [0.45, 0.9],
      ],
    },
  ])("shares the next word's time with $name", ({ tokens, expected }) => {
    const path = tmpFile(
      "nogap.json",
      JSON.stringify({
        transcription: [
          { tokens: tokens.map(([text, from, to]) => ({ text, offsets: { from, to } })) },
        ],
      }),
    );
    const { words } = loadTranscript(path);
    expect(words.map((word) => [word.start, word.end])).toEqual(expected);
  });
});

describe("patchCaptionHtml", () => {
  it.each(["script", "TRANSCRIPT"])(
    "replaces the complete %s array when old caption text contains an array terminator",
    (name) => {
      const dir = mkdtempSync(join(tmpdir(), "hf-patch-test-"));
      dirs.push(dir);
      const file = join(dir, "captions.html");
      const oldWords = [{ text: "items[i];", start: 0, end: 1 }];
      const prefix = `const ${name} = `;
      const suffix = ";\nconst sentinel = true;";
      writeFileSync(file, `<script>${prefix}${JSON.stringify(oldWords)}${suffix}</script>`);
      const words = [{ id: "w0", text: "Replacement caption", start: 0, end: 1 }];

      patchCaptionHtml(dir, words);

      const html = readFileSync(file, "utf8");
      const source = html.slice("<script>".length, -"</script>".length);
      expect(() => new Script(source)).not.toThrow();
      expect(source.endsWith(suffix)).toBe(true);
      expect(JSON.parse(source.slice(prefix.length, -suffix.length))).toEqual(words);
    },
  );

  it.each([
    "</ScRiPt><span data-unexpected>caption</span>",
    "</script\t><span data-unexpected>caption</span>",
    "</script/><span data-unexpected>caption</span>",
    "<!--<script>caption",
    "$&",
    "$`",
    "$'",
    "$$",
    'quotes " and \\ and > & \u2028 \u2029 🎥',
  ])("preserves literal caption text in the HTML script: %s", (text) => {
    const dir = mkdtempSync(join(tmpdir(), "hf-patch-test-"));
    dirs.push(dir);
    const file = join(dir, "captions.html");
    const html =
      '<html><body><span id="caption"></span><script>const TRANSCRIPT = [];</script></body></html>';
    writeFileSync(file, html);
    const words = [{ id: `word-${text}`, text, start: 0, end: 1 }];

    patchCaptionHtml(dir, words);

    const template = new Window().document.createElement("template");
    template.innerHTML = readFileSync(file, "utf-8");
    expect(template.content.querySelectorAll("script")).toHaveLength(1);
    expect(template.content.querySelector("[data-unexpected]")).toBeNull();
    const source = template.content.querySelector("script")?.textContent ?? "";
    const json = source.slice("const TRANSCRIPT = ".length, -1);
    expect(JSON.parse(json)).toEqual(words);
  });

  it("replaces const script = [] in HTML files", () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-patch-test-"));
    dirs.push(dir);

    const html = `<html><body><script>
      const script = [];
      console.log(script);
    </script></body></html>`;
    writeFileSync(join(dir, "captions.html"), html);

    const words = [
      { text: "Hello", start: 1.0, end: 1.5 },
      { text: "world", start: 2.0, end: 2.5 },
    ];
    patchCaptionHtml(dir, words);

    const result = readFileSync(join(dir, "captions.html"), "utf-8");
    expect(result).toContain('"Hello"');
    expect(result).toContain('"world"');
    expect(result).not.toContain("const script = [];");
  });

  it("replaces const TRANSCRIPT = [] variant", () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-patch-test-"));
    dirs.push(dir);

    const html = `<script>const TRANSCRIPT = [];</script>`;
    writeFileSync(join(dir, "index.html"), html);

    patchCaptionHtml(dir, [{ text: "Hi", start: 0, end: 1 }]);

    const result = readFileSync(join(dir, "index.html"), "utf-8");
    expect(result).toContain("const TRANSCRIPT = ");
    expect(result).toContain('"Hi"');
  });

  describe("caption-* components", () => {
    const words = [
      { id: "w0", text: "Hello", start: 0.25, end: 0.5 },
      { id: "w1", text: "there", start: 0.5, end: 0.9 },
    ];
    const write = (name: string, html: string) => {
      const dir = mkdtempSync(join(tmpdir(), "hf-patch-test-"));
      dirs.push(dir);
      writeFileSync(join(dir, name), html);
      return dir;
    };

    it("fills a timed `var WORDS` with { text, start, end } only, and names the file", () => {
      const html = `<script>var WORDS = [{ text: "Every", start: 0.0, end: 0.3 }, { text: "great", start: 0.3, end: 0.6 }];\nvar after = 1;</script>`;
      const dir = write("caption-x.html", html);

      expect(patchCaptionHtml(dir, words)).toEqual({ filled: ["caption-x.html"], skipped: [] });

      const source = readFileSync(join(dir, "caption-x.html"), "utf8").slice(
        "<script>".length,
        -"</script>".length,
      );
      expect(() => new Script(source)).not.toThrow();
      expect(source).toContain("var after = 1;");
      const json = source.slice("var WORDS = ".length, source.indexOf(";\nvar after"));
      expect(JSON.parse(json)).toEqual([
        { text: "Hello", start: 0.25, end: 0.5 },
        { text: "there", start: 0.5, end: 0.9 },
      ]);
    });

    it("fills a timed `var TRANSCRIPT`, keeping the declaration as the component wrote it", () => {
      const dir = write(
        "caption-y.html",
        `<script>var TRANSCRIPT = [{ text: "a", start: 0, end: 1, emoji: "x" }];</script>`,
      );
      expect(patchCaptionHtml(dir, words).filled).toEqual(["caption-y.html"]);
      const html = readFileSync(join(dir, "caption-y.html"), "utf8");
      expect(html).toContain("var TRANSCRIPT = [");
      expect(html).toContain('"Hello"');
      expect(html).not.toContain("emoji");
    });

    it("still writes full words (with ids) into the examples' `const script`", () => {
      const dir = write("captions.html", `<script>const script = [];</script>`);
      expect(patchCaptionHtml(dir, words).filled).toEqual(["captions.html"]);
      expect(readFileSync(join(dir, "captions.html"), "utf8")).toContain('"id": "w0"');
    });

    it.each([
      ["upper-case tags", `<SCRIPT>var WORDS = [{ text: "a", start: 0, end: 1 }];</SCRIPT>`],
      [
        "attributes",
        `<script type="text/javascript">var WORDS = [{ text: "a", start: 0, end: 1 }];</script>`,
      ],
      ["a spaced closing tag", `<script>var WORDS = [{ text: "a", start: 0, end: 1 }];</script >`],
    ])("finds the words array behind %s", (_label, html) => {
      const dir = write("caption-z.html", html);
      expect(patchCaptionHtml(dir, words).filled).toEqual(["caption-z.html"]);
      expect(readFileSync(join(dir, "caption-z.html"), "utf8")).toContain('"Hello"');
    });

    const COMPONENT = (name: string) =>
      readFileSync(
        new URL(`../../../../registry/components/${name}/${name}.html`, import.meta.url),
        "utf8",
      );

    it.each([
      ["caption-camera-follow", "its words are untimed lines"],
      ["caption-editorial-emphasis", "its line layout is written for the demo words"],
      ["caption-parallax-layers", "its line layout is written for the demo words"],
    ])("skips %s, says why, and never counts it as filled", (name, reason) => {
      const html = COMPONENT(name);
      const dir = write(`${name}.html`, html);
      expect(patchCaptionHtml(dir, words)).toEqual({
        filled: [],
        skipped: [{ file: `${name}.html`, reason }],
      });
      expect(readFileSync(join(dir, `${name}.html`), "utf8")).toBe(html);
    });

    it("fills the real components that group their own words, but not an untouched non-caption page", () => {
      const dir = write("caption-gradient-fill.html", COMPONENT("caption-gradient-fill"));
      writeFileSync(join(dir, "caption-neon-glow.html"), COMPONENT("caption-neon-glow"));
      writeFileSync(join(dir, "page.html"), `<script>console.log(1);</script>`);
      const patch = patchCaptionHtml(dir, words);
      expect([...patch.filled].sort()).toEqual([
        "caption-gradient-fill.html",
        "caption-neon-glow.html",
      ]);
      expect(patch.skipped).toEqual([]);
    });

    it("raises a component's `var DURATION` to a longer transcript, and never lowers it", () => {
      const html = `<script>var DURATION = 8;\nvar WORDS = [{ text: "a", start: 0, end: 1 }];</script>`;
      const long = [
        { text: "a", start: 0, end: 1 },
        { text: "b", start: 13, end: 13.97 },
      ];
      const dir = write("caption-d.html", html);
      patchCaptionHtml(dir, long);
      expect(readFileSync(join(dir, "caption-d.html"), "utf8")).toContain("var DURATION = 14;");
      const again = write("caption-e.html", html);
      patchCaptionHtml(again, words);
      expect(readFileSync(join(again, "caption-e.html"), "utf8")).toContain("var DURATION = 8;");
    });

    it("finds scripts inside <template>, nested ones included, and fills a timed component wrapped in one", () => {
      const nested = write(
        "captions.html",
        `<template id="a"><div><template><script>const script = [];</script></template></div></template>`,
      );
      expect(patchCaptionHtml(nested, words).filled).toEqual(["captions.html"]);
      expect(readFileSync(join(nested, "captions.html"), "utf8")).toContain('"Hello"');

      const wrapped = write(
        "caption-w.html",
        `<template><script>var WORDS = [{ text: "a", start: 0, end: 1 }];</script></template>`,
      );
      expect(patchCaptionHtml(wrapped, words).filled).toEqual(["caption-w.html"]);

      const untimed = write(
        "caption-camera-follow.html",
        `<template><script>var WORDS = [{ text: "a" }];</script></template>`,
      );
      expect(patchCaptionHtml(untimed, words).skipped).toEqual([
        { file: "caption-camera-follow.html", reason: "its words are untimed lines" },
      ]);
    });

    it("fills the script in a nested template without changing an identical HTML comment", () => {
      const backup = "<!-- <script>const script = [];</script> -->";
      const before = `<meta name="viewport" content="width=1920">\r\n${backup}\r\n<template><template><script>\r\nconst script = `;
      const after = ";\r\n</script></template></template>";
      const html = before + "[]" + after;
      const dir = write("captions.html", html);
      expect(patchCaptionHtml(dir, words).filled).toEqual(["captions.html"]);
      const result = readFileSync(join(dir, "captions.html"), "utf8");
      expect(result.startsWith(before)).toBe(true);
      expect(result.endsWith(after)).toBe(true);
      expect(JSON.parse(result.slice(before.length, -after.length))).toEqual(words);
    });

    const demo = 'var WORDS = [{ text: "demo", start: 0, end: 1 }];';
    it.each([`// ${demo}`, `/* ${demo} */`, `const example = '${demo}';`])(
      "leaves a copy in %s intact and updates the live words",
      (example) => {
        const dir = write("caption-x.html", `<script>${example}\n${demo}</script>`);
        expect(patchCaptionHtml(dir, words).filled).toEqual(["caption-x.html"]);
        const html = readFileSync(join(dir, "caption-x.html"), "utf8");
        expect(html.startsWith(`<script>${example}\n`)).toBe(true);
        const code = html.slice("<script>".length, -"</script>".length);
        expect(new Script(code + "\nWORDS.map(w => w.text)").runInNewContext()).toEqual([
          "Hello",
          "there",
        ]);
      },
    );

    it("skips inert and external scripts before a module", () => {
      const ignored =
        '<script type="text/plain">const script = [];</script><script src="app.js">const script = [];</script>';
      const dir = write(
        "captions.html",
        ignored + '<script type="module">const script = [];</script>',
      );
      expect(patchCaptionHtml(dir, words).filled).toEqual(["captions.html"]);
      const result = readFileSync(join(dir, "captions.html"), "utf8");
      expect(result.startsWith(ignored)).toBe(true);
      expect(result.slice(ignored.length)).toContain('"Hello"');
    });

    it("does not report a commented-out list as filled", () => {
      const html = "<script>// const script = [];\n</script>";
      const dir = write("caption-x.html", html);
      const patch = patchCaptionHtml(dir, words);
      expect(patch.filled).toEqual([]);
      expect(patch.skipped.map(({ file }) => file)).toEqual(["caption-x.html"]);
      expect(readFileSync(join(dir, "caption-x.html"), "utf8")).toBe(html);
    });

    it("raises the declared duration without changing examples or caption text", () => {
      const dir = write(
        "caption-x.html",
        `<script>var DURATION = 5;</script><script>// var DURATION = 8;\n${demo}\nvar DURATION = 8;</script>`,
      );
      patchCaptionHtml(dir, [{ text: "var DURATION = 8;", start: 0, end: 12 }]);
      const result = readFileSync(join(dir, "caption-x.html"), "utf8");
      expect(result).toContain("<script>var DURATION = 5;</script>");
      expect(result).toContain("// var DURATION = 8;");
      expect(result).toContain('"text": "var DURATION = 8;"');
      expect(result).toContain("\nvar DURATION = 12;</script>");
    });

    // fails without it: a parser that skips <template> content stopped filling every shipped example with captions
    it("fills every shipped example file that has a const script or TRANSCRIPT array, replacing only that array", () => {
      const root = fileURLToPath(new URL("../../../../registry/examples", import.meta.url));
      const shipped = readdirSync(root, { recursive: true, withFileTypes: true })
        .filter((e) => e.isFile() && e.name.endsWith(".html"))
        .map((e) => join(e.parentPath, e.name))
        .filter((file) => /const (script|TRANSCRIPT) = \[/.test(readFileSync(file, "utf8")));
      expect(shipped.length).toBeGreaterThanOrEqual(6);

      const json = JSON.stringify(words, null, 2)
        .replace(/</g, "\\u003c")
        .replace(/\n/g, "\n          ");
      for (const file of shipped) {
        const original = readFileSync(file, "utf8");
        const name = original.includes("const script = [") ? "script" : "TRANSCRIPT";
        const start = original.indexOf(`const ${name} = [`);
        const array = parseExpressionAt(original, start + `const ${name} = `.length, {
          ecmaVersion: "latest",
        });
        const end = original.indexOf(";", array.end) + 1;
        const expected = `${original.slice(0, start)}const ${name} = ${json};${original.slice(end)}`;

        const dir = mkdtempSync(join(tmpdir(), "hf-patch-test-"));
        dirs.push(dir);
        writeFileSync(join(dir, "page.html"), original);
        expect(patchCaptionHtml(dir, words), file).toEqual({ filled: ["page.html"], skipped: [] });
        expect(readFileSync(join(dir, "page.html"), "utf8"), file).toBe(expected);
      }
    });

    it("reports a project with no captions at all as an empty result", () => {
      const dir = write("none.html", "<p>no script</p>");
      expect(patchCaptionHtml(dir, words)).toEqual({ filled: [], skipped: [] });
      expect(patchCaptionHtml(dir, [])).toEqual({ filled: [], skipped: [] });
    });

    it("reports the path inside the project, with forward slashes", () => {
      const dir = write("index.html", "<p>x</p>");
      mkdirSync(join(dir, "compositions", "components"), { recursive: true });
      writeFileSync(
        join(dir, "compositions", "components", "caption-q.html"),
        `<script>var WORDS = [{ text: "a", start: 0, end: 1 }];</script>`,
      );
      expect(patchCaptionHtml(dir, words).filled).toEqual([
        "compositions/components/caption-q.html",
      ]);
    });

    it("says what happened: files filled, files skipped, or nothing to fill", () => {
      expect(captionPatchLines(20, { filled: [], skipped: [] })).toEqual([
        "transcribed 20 words; no captions composition to fill: add one with hyperframes add caption-<style>",
      ]);
      expect(captionPatchLines(3, { filled: [], skipped: [] }, "imported")[0]).toMatch(
        /^imported 3 words; no captions composition/,
      );
      expect(captionPatchLines(5, { filled: ["a.html", "b.html"], skipped: [] })).toEqual([
        "filled the words in a.html, b.html (words already there are replaced)",
      ]);
      const onlySkipped = captionPatchLines(5, {
        filled: [],
        skipped: [{ file: "caption-camera-follow.html", reason: "its words are untimed lines" }],
      });
      expect(onlySkipped[0]).toMatch(/no caption component here can be filled automatically/);
      expect(onlySkipped[0]).not.toMatch(/no captions composition to fill/);
      expect(onlySkipped[1]).toBe(
        "not filled: caption-camera-follow.html, its words are untimed lines; write its words by hand",
      );
    });
  });

  it("does not modify HTML files without matching script patterns", () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-patch-test-"));
    dirs.push(dir);

    const html = `<html><body><script>console.log("hello");</script></body></html>`;
    writeFileSync(join(dir, "page.html"), html);

    patchCaptionHtml(dir, [{ text: "Hi", start: 0, end: 1 }]);

    const result = readFileSync(join(dir, "page.html"), "utf-8");
    expect(result).toBe(html);
  });

  it("skips empty word arrays", () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-patch-test-"));
    dirs.push(dir);

    const html = `<script>const script = [];</script>`;
    writeFileSync(join(dir, "captions.html"), html);

    patchCaptionHtml(dir, []);

    const result = readFileSync(join(dir, "captions.html"), "utf-8");
    expect(result).toBe(html);
  });
});

describe("detectSpeechOnset", () => {
  function makeSyntheticWav(
    sampleRate: number,
    durationSeconds: number,
    energyFn: (t: number) => number,
  ): string {
    const numSamples = Math.floor(sampleRate * durationSeconds);
    const dataSize = numSamples * 2;
    const buf = Buffer.alloc(44 + dataSize);
    // RIFF header
    buf.write("RIFF", 0);
    buf.writeUInt32LE(36 + dataSize, 4);
    buf.write("WAVE", 8);
    buf.write("fmt ", 12);
    buf.writeUInt32LE(16, 16); // chunk size
    buf.writeUInt16LE(1, 20); // PCM
    buf.writeUInt16LE(1, 22); // mono
    buf.writeUInt32LE(sampleRate, 24);
    buf.writeUInt32LE(sampleRate * 2, 28); // byte rate
    buf.writeUInt16LE(2, 32); // block align
    buf.writeUInt16LE(16, 34); // bits per sample
    buf.write("data", 36);
    buf.writeUInt32LE(dataSize, 40);
    for (let i = 0; i < numSamples; i++) {
      const t = i / sampleRate;
      const amplitude = energyFn(t);
      buf.writeInt16LE(Math.round(amplitude * 32767), 44 + i * 2);
    }
    const dir = mkdtempSync(join(tmpdir(), "hf-wav-test-"));
    dirs.push(dir);
    const path = join(dir, "tone.wav");
    writeFileSync(path, buf);
    return path;
  }

  it("detects onset when silence transitions to loud", () => {
    const wavPath = makeSyntheticWav(16000, 15, (t) => (t < 5 ? 0.01 : 0.8));
    const onset = detectSpeechOnset(wavPath);
    expect(onset).not.toBeNull();
    expect(onset!).toBeGreaterThanOrEqual(4);
    expect(onset!).toBeLessThanOrEqual(7);
  });

  it("returns null for consistent energy throughout", () => {
    const wavPath = makeSyntheticWav(16000, 10, () => 0.5);
    const onset = detectSpeechOnset(wavPath);
    expect(onset).toBeNull();
  });

  it("returns null for very short audio", () => {
    const wavPath = makeSyntheticWav(16000, 2, () => 0.5);
    const onset = detectSpeechOnset(wavPath);
    expect(onset).toBeNull();
  });

  it("returns null when onset is too early (< 3s)", () => {
    const wavPath = makeSyntheticWav(16000, 10, (t) => (t < 1 ? 0.01 : 0.8));
    const onset = detectSpeechOnset(wavPath);
    expect(onset).toBeNull();
  });
});
