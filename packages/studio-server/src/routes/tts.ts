import type { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { StudioApiAdapter } from "../types.js";

const run = promisify(execFile);

export function registerTtsRoutes(
  api: Hono,
  adapter: StudioApiAdapter,
  cli?: { executable: string; args: string[] },
) {
  api.post("/projects/:id/tts", bodyLimit({ maxSize: 65536 }), async (c) => {
    if (!(await adapter.resolveProject(c.req.param("id"))))
      return c.json({ error: "not found" }, 404);
    const body = await c.req.json().catch(() => null);
    if (!body || typeof body.text !== "string" || !body.text.trim())
      return c.json({ error: "Text is required" }, 400);
    const dir = await mkdtemp(join(tmpdir(), "hyperframes-tts-"));
    try {
      const input = join(dir, "input.txt");
      const output = join(dir, "speech.wav");
      await writeFile(input, body.text.trim(), { mode: 0o600 });
      await run(
        cli?.executable ?? "hyperframes",
        [...(cli?.args ?? []), "tts", "--text-file", input, "--output", output, "--json"],
        { timeout: 300000 },
      );
      const wav = await readFile(output);
      if (wav.toString("ascii", 0, 4) !== "RIFF" || wav.toString("ascii", 8, 12) !== "WAVE")
        throw new Error("Kokoro returned invalid WAV");
      return new Response(wav, {
        headers: { "Content-Type": "audio/wav", "Cache-Control": "no-store" },
      });
    } catch (error) {
      console.error("Kokoro speech generation failed:", error);
      return c.json(
        { error: "Speech generation failed. Check the HyperFrames CLI and Kokoro installation." },
        500,
      );
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
}
