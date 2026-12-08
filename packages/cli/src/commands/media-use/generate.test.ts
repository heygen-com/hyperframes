import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../cloud/auth.js", () => ({
  resolveCloudAuthHeaders: async () => ({ "x-api-key": "k" }),
  refreshIfNeeded: async <T>(credential: T) => credential,
  resolveCloudBaseUrl: () => "https://api.test",
}));

const { default: generate } = await import("./generate.js");

beforeEach(() => {
  vi.stubEnv("HYPERFRAMES_CONFIG_DIR", mkdtempSync(join(tmpdir(), "hf-generate-test-")));
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("media-use generate", () => {
  it.each([
    ["nano-banana-2", "nano-banana-2.1"],
    ["gpt-image-2.5", "gpt-image-2.6"],
  ])("names %s's replacement even with --max-credits, and sends nothing", async (model, next) => {
    const fetched = vi.fn();
    vi.stubGlobal("fetch", fetched);
    const out: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: string) => void out.push(line));
    const args = { type: "image", prompt: "a cup", out: "cup.png", model, "max-credits": "50" };
    await expect(generate.run!({ args, rawArgs: [] } as never)).rejects.toThrow("Command failed");
    const printed = JSON.parse(out.join("\n"));
    expect(printed.ok).toBe(false);
    expect(printed.error).toBe(`${model} is no longer offered here`);
    expect(printed.fix).toBe(`--model ${next}`);
    expect(fetched).not.toHaveBeenCalled();
  });

  const printedBy = async (args: Record<string, unknown>) => {
    const out: string[] = [];
    vi.spyOn(console, "log").mockImplementation((line: string) => void out.push(line));
    await generate.run!({ args, rawArgs: [] } as never).catch(() => undefined);
    return JSON.parse(out.join("\n"));
  };

  it("answers a missing --out in its JSON, like every other refusal", async () => {
    const fetched = vi.fn();
    vi.stubGlobal("fetch", fetched);
    expect(await printedBy({ type: "image", prompt: "a cup" })).toMatchObject({
      ok: false,
      error: "--out is required",
      fix: "--out assets/<name>.<ext>",
    });
    expect(fetched).not.toHaveBeenCalled();
  });

  it("refuses an --out outside the project before anything is priced or sent", async () => {
    const fetched = vi.fn();
    vi.stubGlobal("fetch", fetched);
    const printed = await printedBy({
      type: "image",
      prompt: "a cup",
      out: "../../cup.png",
      plan: true,
    });
    expect(printed).toMatchObject({
      ok: false,
      error: expect.stringContaining("is outside the project"),
    });
    expect(fetched).not.toHaveBeenCalled();
  });

  it("--plan names the voice it picked for a language and records no pick", async () => {
    vi.stubEnv("HEYGEN_API_KEY", "k");
    const config = mkdtempSync(join(tmpdir(), "hf-generate-plan-"));
    vi.stubEnv("HYPERFRAMES_CONFIG_DIR", config);
    vi.stubGlobal(
      "fetch",
      async () =>
        new Response(
          JSON.stringify({
            data: [{ voice_id: "a".repeat(32), name: "Lin", language: "English" }],
          }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    );
    const printed = await printedBy({
      type: "voice",
      script: "hello",
      voice: "English",
      out: "vo.mp3",
      plan: true,
    });
    expect(printed).toMatchObject({
      ok: true,
      plan: true,
      voice: { voice_id: "a".repeat(32), name: "Lin", picked: expect.stringContaining("English") },
    });
    expect(existsSync(join(config, "heygen-voice-picks.jsonl"))).toBe(false);
  });

  it("says a cutout's price is known only after the job", async () => {
    vi.stubGlobal("fetch", vi.fn());
    const printed = await printedBy({
      type: "cutout",
      video: "package.json",
      out: "cut.webm",
      plan: true,
    });
    expect(printed.ok).toBe(true);
    expect(printed.price.basis).toMatch(/only after the job/);
  });
});
