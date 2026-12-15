import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { lintProject } from "./project.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

// A Mac names files in NFD; a page links them as typed (NFC). Windows and Linux match names exactly.
it("does not call an audio file missing when its name is in another Unicode form than the link", async () => {
  const dir = mkdtempSync(join(tmpdir(), "hf-lint-unicode-"));
  dirs.push(dir);
  writeFileSync(join(dir, "Canción.mp3".normalize("NFD")), "audio");
  const audio = (name: string) => `<audio src="${name}" data-start="0"></audio>`;
  writeFileSync(
    join(dir, "index.html"),
    `<!DOCTYPE html><html><head></head><body><div data-composition-id="main" data-width="320" data-height="180" data-start="0" data-duration="2">${audio("Canción.mp3".normalize("NFC"))}${audio("Missing.mp3")}</div></body></html>`,
  );
  const { results } = await lintProject(dir);
  const missing = results
    .flatMap((entry) => entry.result.findings)
    .filter((finding) => finding.code === "audio_src_not_found")
    .map((finding) => finding.message);
  expect(missing.join("\n")).toContain("Missing.mp3");
  expect(missing.join("\n")).not.toContain("Canci");
});
