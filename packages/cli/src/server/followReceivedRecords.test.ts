import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { afterEach, describe, expect, it } from "vitest";
import { followReceivedRecords } from "./followReceivedRecords.js";

let projectDir: string;

afterEach(() => rmSync(projectDir, { recursive: true, force: true }));

function project(): string {
  projectDir = realpathSync.native(mkdtempSync(join(tmpdir(), "hf-follow-records-")));
  mkdirSync(join(projectDir, ".hyperframes"));
  writeFileSync(
    join(projectDir, ".hyperframes", "received-files.json"),
    JSON.stringify({ files: ["intro.html", "clip.png"] }),
  );
  writeFileSync(join(projectDir, "intro.html"), "<p>received</p>");
  writeFileSync(join(projectDir, "clip.png"), "png");
  return projectDir;
}

const listed = (dir: string): string[] =>
  JSON.parse(readFileSync(join(dir, ".hyperframes", "received-files.json"), "utf-8")).files;

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const move = (app: Hono, from: string, newPath: string) =>
  app.request(`/api/projects/film/files/${encodeURIComponent(from)}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ newPath }),
  });

describe("following overlapping Studio moves", () => {
  it("settles one move before the next one plans, so a refused move cannot unlist a file another move put there", async () => {
    const dir = project();
    const app = new Hono();
    followReceivedRecords(app, dir);
    const firstHeld = deferred();
    const firstRouted = deferred();
    const routed: string[] = [];
    app.patch("/api/projects/:id/files/*", async (c) => {
      const from = decodeURIComponent(c.req.path.split("/files/")[1] ?? "");
      routed.push(from);
      if (from === "clip.png") {
        firstRouted.resolve();
        await firstHeld.promise;
        return c.json({ error: "held" }, 423);
      }
      renameSync(join(dir, from), join(dir, "opening.html"));
      return c.json({ ok: true });
    });

    const refused = move(app, "clip.png", "opening.html");
    await firstRouted.promise;
    const moved = move(app, "intro.html", "opening.html");
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(routed).toEqual(["clip.png"]);
    firstHeld.resolve();

    expect((await refused).status).toBe(423);
    expect((await moved).status).toBe(200);
    expect(existsSync(join(dir, "opening.html"))).toBe(true);
    expect(listed(dir)).toContain("opening.html");
    expect(listed(dir)).toContain("clip.png");
    expect(listed(dir)).not.toContain("intro.html");
  });
});
