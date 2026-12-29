// @vitest-environment node
import { readFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";
import { afterEach, describe, expect, it } from "vitest";
import { fileContentVersion } from "../helpers/fileVersion";
import { registerFileRoutes } from "./files";
import { stubAdapter } from "./stubAdapter.test-helpers";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface Anim {
  id: string;
  targetSelector: string;
  resolvedStart?: number;
  method: string;
}

const notHold = (a: Anim) => a.method !== "set";

function app(script: string): Hono {
  const dir = mkdtempSync(join(tmpdir(), "hf-replace-in-place-"));
  dirs.push(dir);
  const html = `<!DOCTYPE html><html><body data-duration="10">
<div id="a"></div><div id="b"></div><div id="c"></div>
<script data-hyperframes-gsap>
const tl = gsap.timeline({ paused: true });
${script}
window.__timelines = { main: tl };
</script>
</body></html>`;
  writeFileSync(join(dir, "comp.html"), html);
  const hono = new Hono();
  registerFileRoutes(hono, stubAdapter(dir));
  return hono;
}

async function animations(hono: Hono): Promise<Anim[]> {
  const res = await hono.request("http://localhost/projects/demo/gsap-animations/comp.html");
  return ((await res.json()) as { animations: Anim[] }).animations;
}

// The script's calls, without the hold sets the server keeps before a first position keyframe.
const calls = (code: string) =>
  code.split("\n").filter((line) => line.startsWith("tl.") && !line.includes("hf-hold"));

/** A move on `selector` at the playhead, sent the way the playhead writer sends it. */
async function moveAtPlayhead(script: string, selector: string) {
  const hono = app(script);
  const before = await animations(hono);
  const edited = before.find((a) => a.targetSelector === selector)!;
  const res = await hono.request("http://localhost/projects/demo/gsap-mutations/comp.html", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      type: "replace-with-keyframes",
      animationId: edited.id,
      targetSelector: selector,
      position: edited.resolvedStart,
      duration: 1,
      keyframes: [
        { percentage: 0, properties: { x: 0 } },
        { percentage: 50, properties: { x: 40 } },
        { percentage: 100, properties: { x: 100 } },
      ],
      easeEach: "none",
    }),
  });
  const { after: html } = (await res.json()) as { after: string };
  const after = await animations(hono);
  const starts = (list: Anim[]) => list.map((a) => [a.targetSelector, a.resolvedStart]);
  return { html, starts: starts(after.filter(notHold)), was: starts(before) };
}

describe("an edit at the playhead rewrites its tween where it stands", () => {
  it.each([
    [
      "no position argument",
      `tl.to("#a", { x: 100, duration: 1 });\ntl.to("#b", { y: 50, duration: 1 });`,
    ],
    [
      "'<' and '+='",
      `tl.to("#a", { x: 100, duration: 1 }, 1);\ntl.to("#b", { y: 50, duration: 1 }, "<");\ntl.to("#c", { y: 9, duration: 1 }, "+=0.5");`,
    ],
    [
      "'>'",
      `tl.to("#a", { x: 100, duration: 1 }, 0.5);\ntl.to("#b", { y: 50, duration: 1 }, ">");`,
    ],
    [
      "a label",
      `tl.addLabel("intro", 2);\ntl.to("#a", { x: 100, duration: 1 }, "intro");\ntl.to("#b", { y: 50, duration: 1 }, "intro+=0.5");`,
    ],
    [
      "a from() entrance",
      `tl.from("#a", { x: -60, duration: 1 });\ntl.to("#b", { y: 50, duration: 1 });`,
    ],
  ])("leaves every other tween's source and start alone after %s", async (_, script) => {
    const { html, starts, was } = await moveAtPlayhead(script, "#a");

    expect(starts).toEqual(was);
    const others = calls(script).filter((line) => !line.includes('"#a"'));
    expect(calls(html).filter((line) => !line.includes('"#a"'))).toEqual(others);
    expect(calls(html).findIndex((line) => line.includes('"#a"'))).toBe(
      calls(script).findIndex((line) => line.includes('"#a"')),
    );
  });

  it("keeps a chained call's next link in place", async () => {
    const script = `tl.to("#a", { x: 100, duration: 1 }).to("#b", { y: 50, duration: 1 });`;
    const { html, starts, was } = await moveAtPlayhead(script, "#a");

    expect(starts).toEqual(was);
    expect(calls(html)).toHaveLength(1);
    expect(calls(html)[0]).toMatch(
      /^tl\.to\("#a", \{ keyframes: .*\}\)\.to\("#b", \{ y: 50, duration: 1 \}\);$/,
    );
  });

  it.each([
    [
      "a relative one",
      `tl.to("#b", { y: 50, duration: 1 }, 0);\ntl.to("#a", { x: 100, duration: 1 }, "<");`,
      `"<");`,
    ],
    [
      "a label",
      `tl.addLabel("intro", 2);\ntl.to("#a", { x: 100, duration: 1 }, "intro");`,
      `"intro");`,
    ],
    [
      "the last tween's number",
      `tl.to("#b", { y: 50, duration: 1 }, 0);\ntl.to("#a", { x: 100, duration: 1 }, 1);`,
      `}, 1);`,
    ],
  ])("keeps the edited tween's own position argument when it is %s", async (_, script, tail) => {
    const { html, starts, was } = await moveAtPlayhead(script, "#a");

    expect(starts).toEqual(was);
    const edited = calls(html).find((line) => line.includes('"#a"'))!;
    expect(edited.endsWith(tail)).toBe(true);
    expect(calls(html).indexOf(edited)).toBe(calls(script).findIndex((l) => l.includes('"#a"')));
  });
});

it.each(["add", "replace", "undo", "later", "removed"])(
  "replays a lost gesture reply once for %s",
  async (kind) => {
    const replace = kind === "replace" || kind === "removed";
    const hono = app(replace ? 'tl.set("#b",{x:30},2);' : 'tl.to("#a",{x:30,duration:1},0);');
    const hold = (await animations(hono)).find((a) => a.method === "set");
    const currentVersion = () =>
      fileContentVersion(readFileSync(join(dirs.at(-1)!, "comp.html"), "utf8"));
    const firstVersion = currentVersion();
    const add = (gestureId: string) =>
      hono.request("http://localhost/projects/demo/gsap-mutations/comp.html", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          type: replace ? "replace-with-keyframes" : "add-with-keyframes",
          animationId: hold?.id,
          gestureId,
          gestureVersion: gestureId === "first" ? firstVersion : currentVersion(),
          targetSelector: "#b",
          duration: 1,
          position: 2,
          keyframes: [
            { percentage: 0, properties: { x: 0 } },
            { percentage: 100, properties: { x: 80 } },
          ],
        }),
      });
    const count = async () =>
      (await animations(hono)).filter((a) => notHold(a) && a.targetSelector === "#b").length;
    const initial = await add("first");
    expect(initial.status).toBe(200);
    expect(await count()).toBe(1);
    if (kind === "later") expect((await add("second")).status).toBe(200);
    if (kind === "removed")
      writeFileSync(join(dirs.at(-1)!, "comp.html"), "<html><body>new page</body></html>");
    const replay = await add("first");
    expect(replay.status).toBe(200);
    if (kind === "removed") {
      expect(await replay.json()).toMatchObject({ gestureSaved: true, changed: false });
      return;
    }
    expect(await count()).toBe(kind === "later" ? 2 : 1);
    if (kind === "undo") {
      const original = (await initial.json()) as { before: string; scriptText: string };
      expect(await replay.json()).toMatchObject({
        before: original.before,
        scriptText: original.scriptText,
      });
    }
  },
);

it.each(['tl.set("#b",{x:777},2);', "", 'tl.set("#b",{x:30},3);'])(
  "refuses to replay an unsaved recording over %s",
  async (replacement) => {
    const old = 'tl.set("#b",{x:30},2);';
    const hono = app(old);
    const path = join(dirs.at(-1)!, "comp.html");
    const initial = readFileSync(path, "utf8");
    const hold = (await animations(hono)).find((a) => a.method === "set")!;
    const updated = initial.replace(old, replacement);
    writeFileSync(path, updated);
    const reply = await hono.request("http://localhost/projects/demo/gsap-mutations/comp.html", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        type: "replace-with-keyframes",
        animationId: hold.id,
        gestureId: "retry",
        gestureVersion: fileContentVersion(initial),
        targetSelector: "#b",
        duration: 1,
        position: 2,
        keyframes: [
          { percentage: 0, properties: { x: 0 } },
          { percentage: 100, properties: { x: 80 } },
        ],
      }),
    });
    expect(reply.status).toBe(412);
    expect(readFileSync(path, "utf8")).toBe(updated);
  },
);
