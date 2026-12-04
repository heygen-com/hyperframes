import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { patchCaptionHtml } from "../whisper/normalize.js";
import { type Clip, wordsOf } from "./clip.js";

const CAPTIONED = `<html><body><script>
  const script = [{ "text": "theirs", "start": 0, "end": 1 }];
</script></body></html>`;

describe("wordsOf", () => {
  const made: string[] = [];
  afterEach(() => made.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

  it("finds the transcript it had written for a clip below the project's root, and leaves the project's captions alone", async () => {
    const project = mkdtempSync(join(tmpdir(), "hf-auto-words-"));
    made.push(project);
    mkdirSync(join(project, "uploads"));
    mkdirSync(join(project, ".auto"));
    writeFileSync(join(project, "index.html"), CAPTIONED);
    writeFileSync(join(project, "uploads", "other.html"), CAPTIONED);
    const clip: Clip = {
      src: "uploads/clip.mp4",
      path: join(project, "uploads", "clip.mp4"),
      tag: "",
      seconds: 3,
      width: 1080,
      height: 1920,
      sound: true,
    };
    const said = [{ text: "hello", start: 0.5, end: 0.9 }];
    // As `hyperframes transcribe` does: transcript.json in --dir, else the input's folder, and the
    // caption scripts of every .html under that same folder patched.
    const transcribe = async (path: string, into?: string) => {
      const dir = into ?? dirname(path);
      writeFileSync(join(dir, "transcript.json"), JSON.stringify(said));
      patchCaptionHtml(dir, said);
    };
    const words = await wordsOf(
      project,
      clip,
      join(project, ".auto", "transcript.json"),
      transcribe,
    );
    expect(words).toEqual(said);
    expect(readFileSync(join(project, "index.html"), "utf8")).toBe(CAPTIONED);
    expect(readFileSync(join(project, "uploads", "other.html"), "utf8")).toBe(CAPTIONED);
  });
});
