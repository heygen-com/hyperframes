// @vitest-environment node
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { backgroundPreviewOpens, recordStudioOpened, studioOpenedBefore } from "./studioOpened.js";

let configDir: string;
let projectDir: string;
const previous = process.env.HYPERFRAMES_CONFIG_DIR;

beforeEach(() => {
  configDir = mkdtempSync(join(tmpdir(), "hf-opened-config-"));
  projectDir = mkdtempSync(join(tmpdir(), "hf-opened-project-"));
  process.env.HYPERFRAMES_CONFIG_DIR = configDir;
});

afterEach(() => {
  if (previous === undefined) delete process.env.HYPERFRAMES_CONFIG_DIR;
  else process.env.HYPERFRAMES_CONFIG_DIR = previous;
  rmSync(configDir, { recursive: true, force: true });
  rmSync(projectDir, { recursive: true, force: true });
});

describe("studio opened per folder", () => {
  it("is false for a folder until Studio has opened there", () => {
    expect(studioOpenedBefore(projectDir)).toBe(false);
    recordStudioOpened(projectDir);
    expect(studioOpenedBefore(projectDir)).toBe(true);
    expect(studioOpenedBefore(`${projectDir}/.`)).toBe(true);
  });

  it("keeps each folder apart", () => {
    const other = mkdtempSync(join(tmpdir(), "hf-opened-other-"));
    try {
      recordStudioOpened(projectDir);
      expect(studioOpenedBefore(other)).toBe(false);
    } finally {
      rmSync(other, { recursive: true, force: true });
    }
  });

  it("reads a damaged record as nothing opened yet", () => {
    writeFileSync(join(configDir, "studio-opened.json"), "{not json");
    expect(studioOpenedBefore(projectDir)).toBe(false);
    recordStudioOpened(projectDir);
    expect(studioOpenedBefore(projectDir)).toBe(true);
  });
});

describe("whether a background preview opens the browser", () => {
  const decide = (open: boolean | undefined, openedBefore: boolean, browserPath?: string) =>
    backgroundPreviewOpens({ open, openedBefore, browserPath });

  it("opens the first time for a folder and only hands over the link after", () => {
    expect(decide(undefined, false)).toBe(true);
    expect(decide(undefined, true)).toBe(false);
  });

  it("follows --open and --no-open over the record", () => {
    expect(decide(true, true)).toBe(true);
    expect(decide(false, false)).toBe(false);
  });

  it("opens the browser named with --browser-path", () => {
    expect(decide(undefined, true, "/usr/bin/chromium")).toBe(true);
    expect(decide(false, true, "/usr/bin/chromium")).toBe(false);
  });
});
