import { describe, expect, it, vi } from "vitest";
import { Hono } from "hono";
import { mkdtempSync, writeFileSync, rmSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { registerTtsRoutes } from "./tts.js";
import type { StudioApiAdapter } from "../types.js";

describe("speech generation", () => {
  it("validates requests, returns WAV, and handles failed and invalid output", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tts-test-"));
    const script = join(dir, "fake.cjs");
    const app = new Hono();
    registerTtsRoutes(
      app,
      {
        resolveProject: (id: string) => (id === "demo" ? { dir } : null),
      } as StudioApiAdapter,
      { executable: process.execPath, args: [script] },
    );
    const post = (id: string, body: unknown) =>
      app.request(`/projects/${id}/tts`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect((await post("missing", { text: "hello" })).status).toBe(404);
      expect((await post("demo", { text: " " })).status).toBe(400);
      expect((await post("demo", { text: 1 })).status).toBe(400);
      expect((await post("demo", { text: "x".repeat(65536) })).status).toBe(413);
      writeFileSync(
        script,
        'const fs = require("node:fs"); const a = process.argv; if (a[2] !== "tts" || fs.readFileSync(a[a.indexOf("--text-file") + 1], "utf8") !== "hello") process.exit(2); fs.writeFileSync(a[a.indexOf("--output") + 1], "RIFF0000WAVE")',
      );
      const result = await post("demo", { text: " hello " });
      expect(result.status).toBe(200);
      expect(result.headers.get("content-type")).toBe("audio/wav");
      expect(Buffer.from(await result.arrayBuffer()).toString()).toBe("RIFF0000WAVE");
      expect(readdirSync(dir)).toEqual(["fake.cjs"]);
      writeFileSync(script, "process.exit(1)");
      expect((await post("demo", { text: "hello" })).status).toBe(500);
      writeFileSync(
        script,
        'require("node:fs").writeFileSync(process.argv[process.argv.indexOf("--output") + 1], "bad")',
      );
      expect((await post("demo", { text: "hello" })).status).toBe(500);
    } finally {
      log.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
