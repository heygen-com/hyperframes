import { spawn, spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { lintHyperframeHtml } from "@hyperframes/lint";
import { isClipVisibleAt } from "@hyperframes/core";
import { parseHTML } from "@hyperframes/parsers/linkedom";
import { beforeAll, describe, expect, it } from "vitest";
import { layLive } from "../auto/layout.js";
import { Work } from "../auto/work.js";
import { warmTestExecutable } from "../utils/processTestUtils.js";

const cliEntry = resolve(fileURLToPath(import.meta.url), "..", "..", "cli.ts");

beforeAll(
  () =>
    warmTestExecutable("bun", ["run", cliEntry, "timeline", "--help"], {
      env: { ...process.env, HYPERFRAMES_SKIP_UPDATE_CHECK: "1" },
    }),
  130_000,
);

function project(): string {
  const dir = mkdtempSync(join(tmpdir(), "hf-timeline-cli-"));
  writeFileSync(
    join(dir, "index.html"),
    `<div data-composition-id="main" data-duration="12"><div id="clip" data-hf-id="clip" data-start="1" data-duration="2" data-track-index="0"></div><div id="neighbour" data-hf-id="neighbour" data-start="5" data-duration="2" data-track-index="0"></div></div>`,
  );
  return dir;
}

function batchProject() {
  const dir = project();
  mkdirSync(join(dir, "compositions"));
  writeFileSync(
    join(dir, "index.html"),
    `<div data-composition-id="main" data-duration="12"><div id="clip" data-hf-id="clip" data-start="1" data-duration="2" data-track-index="0"></div><div id="scene" data-composition-id="scene" data-composition-src="compositions/scene.html" data-start="0" data-duration="4" data-track-index="1"></div></div>`,
  );
  writeFileSync(
    join(dir, "compositions/scene.html"),
    `<div data-composition-id="scene"><div id="nested" data-hf-id="nested" data-start="0" data-duration="2" data-track-index="0"></div></div>`,
  );
  const files = ["index.html", "compositions/scene.html"];
  const sources = () => files.map((file) => readFileSync(join(dir, file), "utf8"));
  const before = sources();
  const planPath = join(dir, "edits.json");
  writeFileSync(
    planPath,
    JSON.stringify([
      { verb: "set", ref: "#clip", volume: "0.25" },
      { verb: "set", ref: "#nested", volume: "0.5" },
    ]),
  );
  return { dir, files, sources, before, planPath };
}

const hasFfprobe = spawnSync("ffprobe", ["-version"]).status === 0;
const maxConcurrentCli = Math.min(4, Math.max(2, availableParallelism()));
let activeCli = 0;
const cliQueue: Array<() => void> = [];

function runCli(
  cwd: string,
  args: string[],
): Promise<{ status: number | null; stdout: string; stderr: string }> {
  return new Promise((resolveRun, rejectRun) => {
    const start = () => {
      activeCli += 1;
      const child = spawn("bun", ["run", cliEntry, "timeline", ...args], {
        cwd,
        env: { ...process.env, HYPERFRAMES_SKIP_UPDATE_CHECK: "1" },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.setEncoding("utf8");
      child.stderr.setEncoding("utf8");
      child.stdout.on("data", (chunk: string) => {
        stdout += chunk;
      });
      child.stderr.on("data", (chunk: string) => {
        stderr += chunk;
      });
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
      }, 30_000);
      const release = () => {
        clearTimeout(timer);
        activeCli -= 1;
        cliQueue.shift()?.();
      };
      child.once("error", (err) => {
        release();
        rejectRun(err);
      });
      child.once("close", (status) => {
        release();
        resolveRun({ status, stdout, stderr });
      });
    };
    if (activeCli < maxConcurrentCli) start();
    else cliQueue.push(start);
  });
}

function run(dir: string, ...args: string[]) {
  return runCli(dir, [args[0]!, "--dir", dir, "--json", ...args.slice(1)]);
}

describe.concurrent("timeline project inspection", () => {
  it.each([
    { name: "absolute", directory: "absolute", json: true, flagFirst: false },
    { name: "relative", directory: "relative", json: true, flagFirst: false },
    { name: "JSON before directory", directory: "absolute", json: true, flagFirst: true },
    { name: "text", directory: "relative", json: false, flagFirst: false },
    { name: "subcommand-named directory", directory: "move", json: true, flagFirst: false },
    { name: "literal subcommand name", directory: "literalMove", json: true, flagFirst: false },
  ])("inspects a $name project from another directory", async ({ directory, json, flagFirst }) => {
    const parent = mkdtempSync(join(tmpdir(), "hf-timeline-inspect-"));
    try {
      const name =
        directory === "move" || directory === "literalMove" ? "move" : "project with spaces";
      const target = join(parent, name);
      mkdirSync(target);
      const source =
        '<div data-composition-id="main" data-duration="7"><div id="chosen-project" data-start="1" data-duration="2"></div></div>';
      writeFileSync(join(target, "index.html"), source);
      const argument = directory === "absolute" ? target : `./${name}`;
      const args =
        directory === "literalMove"
          ? ["--json", "--", "move"]
          : json
            ? flagFirst
              ? ["--json", argument]
              : [argument, "--json"]
            : [argument];
      const result = await runCli(parent, args);
      expect(result.status, result.stderr).toBe(0);
      if (json) {
        const output: unknown = JSON.parse(result.stdout);
        expect(output).toMatchObject({
          timeline: { duration: 7, tracks: [{ rows: [{ id: "chosen-project" }] }] },
        });
      } else {
        expect(result.stdout).toContain("timeline 7s");
        expect(result.stdout).toContain("#chosen-project chosen-project 1-3s");
      }
      expect(readFileSync(join(target, "index.html"), "utf8")).toBe(source);
    } finally {
      rmSync(parent, { recursive: true, force: true });
    }
  });

  it.each([
    { args: ["--json", "--unknown-option"], diagnostic: "Unknown flag: --unknown-option" },
    { args: ["--json", "extra-project"], diagnostic: "Unexpected extra argument" },
    { args: ["--", "extra-project"], diagnostic: "Unexpected extra argument" },
  ])("keeps inspection argument validation for $diagnostic", async ({ args, diagnostic }) => {
    const dir = project();
    const source = readFileSync(join(dir, "index.html"), "utf8");
    try {
      const result = await runCli(dir, [dir, ...args]);
      expect(result.status).not.toBe(0);
      expect(result.stderr + result.stdout).toContain(diagnostic);
      expect(readFileSync(join(dir, "index.html"), "utf8")).toBe(source);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe.concurrent("timeline edit command", () => {
  it("moves a clip's animations with it, and leaves the other clips' where they are", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-timeline-move-"));
    const film = (start: number, enter: number, leave: number) =>
      `<div data-hf-id="hf-main" data-composition-id="main" data-duration="12"><h1 data-hf-id="hf-t" id="title" class="big" data-start="${start}" data-duration="3" data-track-index="0">Hi</h1><p data-hf-id="hf-n" id="note" data-start="1" data-duration="3" data-track-index="1">Note</p></div><script>
const tl = gsap.timeline({ paused: true });
tl.from("#title", { opacity: 0, duration: 0.5 }, ${enter});
tl.to(".big", { opacity: 0, duration: 0.5 }, ${leave});
tl.from("#note", { opacity: 0, duration: 0.5 }, 1);
window.__timelines = { main: tl };
</script>`;
    try {
      writeFileSync(join(dir, "index.html"), film(1, 1, 3.5));
      const result = await run(dir, "move", "#title", "+2");
      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout).warnings).toEqual([]);
      expect(readFileSync(join(dir, "index.html"), "utf8")).toBe(film(3, 3, 5.5));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("pins another clip's relative-positioned tweens so moving a clip does not drag them along", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-timeline-move-rel-"));
    const before = `<div data-hf-id="hf-main" data-composition-id="main" data-duration="12"><h1 data-hf-id="hf-t" id="title" data-start="1" data-duration="3" data-track-index="0">Hi</h1><p data-hf-id="hf-n" id="note" data-start="1" data-duration="3" data-track-index="1">Note</p><p data-hf-id="hf-o" id="other" data-start="2" data-duration="3" data-track-index="2">Other</p></div><script>
const tl = gsap.timeline({ paused: true });
tl.from("#title", { opacity: 0, duration: 0.5 }, 1)
  .from("#note", { opacity: 0, duration: 0.5 }, "-=0.3")
  .from("#other", { opacity: 0, duration: 0.5 }, "+=0.2");
window.__timelines = { main: tl };
</script>`;
    const expected = `<div data-hf-id="hf-main" data-composition-id="main" data-duration="12"><h1 data-hf-id="hf-t" id="title" data-start="3" data-duration="3" data-track-index="0">Hi</h1><p data-hf-id="hf-n" id="note" data-start="1" data-duration="3" data-track-index="1">Note</p><p data-hf-id="hf-o" id="other" data-start="2" data-duration="3" data-track-index="2">Other</p></div><script>
const tl = gsap.timeline({ paused: true });
tl.from("#title", { opacity: 0, duration: 0.5 }, 3)
  .from("#note", { opacity: 0, duration: 0.5 }, 1.2)
  .from("#other", { opacity: 0, duration: 0.5 }, 1.9);
window.__timelines = { main: tl };
</script>`;
    try {
      writeFileSync(join(dir, "index.html"), before);
      const result = await run(dir, "move", "#title", "+2");
      expect(result.status, result.stderr).toBe(0);
      expect(JSON.parse(result.stdout).warnings).toEqual([]);
      expect(readFileSync(join(dir, "index.html"), "utf8")).toBe(expected);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("warns in move and apply when animations on the moved clip cannot be shifted", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-timeline-move-warn-"));
    const film = `<div data-hf-id="hf-main" data-composition-id="main" data-duration="12"><h1 data-hf-id="hf-t" id="title" class="big" data-start="1" data-duration="3" data-track-index="0">Hi</h1><p data-hf-id="hf-n" id="note" class="big" data-start="1" data-duration="3" data-track-index="1">Note</p></div><script>
const tl = gsap.timeline({ paused: true });
tl.from("#note", { opacity: 0, duration: 0.5 }, 1);
tl.from("#title", { opacity: 0, duration: 0.5 }, "<");
tl.to(".big", { opacity: 0, duration: 0.5 }, 3.5);
for (let i = 0; i < 2; i++) tl.to("#title", { x: i * 10 }, 1 + i);
window.__timelines = { main: tl };
</script>`;
    const expectedWarnings = [
      '`#title` at 1s is positioned "<" and was not moved',
      "`.big` at 3.5s is shared with #note and was not moved",
      "`#title` at 1s has a dynamic time and was not moved",
      "`#title` at 2s has a dynamic time and was not moved",
    ];
    try {
      writeFileSync(join(dir, "index.html"), film);
      const moveResult = await run(dir, "move", "#title", "+2");
      expect(moveResult.status, moveResult.stderr).toBe(0);
      expect(JSON.parse(moveResult.stdout).warnings).toEqual(expectedWarnings);

      writeFileSync(join(dir, "index.html"), film);
      const planFile = join(dir, "plan.json");
      writeFileSync(planFile, JSON.stringify([{ verb: "move", ref: "#title", time: "+2" }]));
      const applyResult = await run(dir, "apply", planFile);
      expect(applyResult.status, applyResult.stderr).toBe(0);
      expect(JSON.parse(applyResult.stdout).warnings).toEqual(expectedWarnings);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([
    ["move", ["#clip", "+1"], 'data-start="2"'],
    ["trim", ["#clip", "--duration", "1"], 'data-duration="1"'],
    ["split", ["#clip", "2"], 'id="clip-2"'],
    ["delete", ["#clip"], 'id="clip"'],
  ])("executes %s against a temp project", async (verb, args, marker) => {
    const dir = project();
    try {
      const result = await run(dir, verb, ...args);
      expect(result.status, result.stderr).toBe(0);
      const output = JSON.parse(result.stdout) as {
        before: Array<{ ref: string }>;
        after: Array<{ ref: string; start: number; duration: number }>;
      };
      expect(output).toMatchObject({
        ok: true,
        receipt: expect.any(Object),
      });
      expect(output.before.some((row) => row.ref === "#clip")).toBe(true);
      const clipAfter = output.after.find((row) => row.ref === "#clip");
      if (verb === "move") expect(clipAfter).toMatchObject({ start: 2 });
      if (verb === "trim") expect(clipAfter).toMatchObject({ duration: 1 });
      if (verb === "split") expect(output.after).toHaveLength(3);
      if (verb === "delete") expect(clipAfter).toBeUndefined();
      const html = readFileSync(join(dir, "index.html"), "utf8");
      if (verb === "delete") expect(html).not.toContain('id="clip"');
      else expect(html).toContain(marker);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([
    ["move", ["#clip", "+1"], { start: 2, duration: 4 }, null],
    ["trim", ["#clip", "--duration", "1"], { start: 1, duration: 1 }, null],
    ["set", ["#clip", "track=3"], { start: 1, duration: 4, trackIndex: 3 }, null],
    ["split", ["#clip", "3"], { start: 1, duration: 2 }, { start: 3, duration: 2 }],
    ["duplicate", ["#clip"], { start: 1, duration: 4 }, { start: 5, duration: 4 }],
  ])("executes %s on a timed svg and a timed shape in one", async (verb, args, clip, copy) => {
    const timed = 'id="clip" data-start="1" data-duration="4" data-track-index="0"';
    for (const body of [`<svg ${timed}><rect></rect></svg>`, `<svg><rect ${timed}></rect></svg>`]) {
      const dir = project();
      try {
        const source = `<div data-composition-id="main" data-duration="12">${body}</div>`;
        writeFileSync(join(dir, "index.html"), source);
        const result = await run(dir, verb, ...args);
        expect(result.status, result.stdout).toBe(0);
        const { after } = JSON.parse(result.stdout) as { after: Array<{ ref: string }> };
        expect(after.find((row) => row.ref === "#clip")).toMatchObject(clip);
        const copies = after.filter((row) => /^#clip-(2|copy)$/.test(row.ref));
        expect(copies).toEqual(copy ? [expect.objectContaining(copy)] : []);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it("runs an edit subcommand whose clip reference follows an argument separator", async () => {
    const dir = project();
    try {
      const result = await run(dir, "move", "--plan", "--", "#clip", "+1");
      expect(result.status, result.stderr).toBe(0);
      const output: unknown = JSON.parse(result.stdout);
      expect(output).toMatchObject({
        ok: true,
        planned: true,
        after: expect.arrayContaining([expect.objectContaining({ ref: "#clip", start: 2 })]),
      });
      expect(readFileSync(join(dir, "index.html"), "utf8")).toContain('data-start="1"');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("names an id-less hf ref split from its stable id", async () => {
    const dir = project();
    try {
      const indexPath = join(dir, "index.html");
      writeFileSync(indexPath, readFileSync(indexPath, "utf8").replace('id="clip"', ""));
      const result = await run(dir, "split", "hf:clip", "2");
      expect(result.status, result.stderr).toBe(0);
      expect(readFileSync(indexPath, "utf8")).toContain('id="clip-2"');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // fails without the fix: two full-length treatments either appear as graphics or overlap on one lane.
  it("trims, splits and deletes Auto preset captions as one clip", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-preset-timeline-"));
    try {
      const tag =
        '<video id="clip" src="clip.mp4" data-start="0" data-duration="4" data-track-index="0">';
      const index = join(dir, "index.html");
      writeFileSync(
        index,
        `<html><head></head><body><div data-composition-id="main" data-duration="4" data-width="720" data-height="1280">${tag}</video></div></body></html>`,
      );
      const folder = join(dir, "presets", "bold");
      const effects = ["running", "pop"].map((id) => ({ id, kind: "caption" }));
      for (const { id } of effects) {
        mkdirSync(join(folder, id, "template"), { recursive: true });
        writeFileSync(join(folder, id, "effect.json"), JSON.stringify({ name: id }));
        writeFileSync(
          join(folder, id, "template", "index.html"),
          "<html><body><script>const p = window.__EFFECT_PARAMS || {};</script></body></html>",
        );
      }
      writeFileSync(
        join(folder, "preset.json"),
        JSON.stringify({ id: "bold", effects, captions: { running: "running" } }),
      );
      class LocalWork extends Work {
        override async clip() {
          return {
            tag,
            src: "clip.mp4",
            path: join(dir, "clip.mp4"),
            width: 720,
            height: 1280,
            seconds: 4,
            sound: false,
          };
        }
        override async words() {
          return [
            { text: "first", start: 0, end: 1 },
            { text: "second", start: 2, end: 3 },
          ];
        }
        override async motion() {
          return { said: "", hands: false, heads: [], moves: [], fingers: [] };
        }
        override async shots() {
          return [];
        }
      }
      const work = new LocalWork(dir, {
        project: dir,
        library: dir,
        clip: "clip.mp4",
        run_id: "test",
        style: "bold",
      });
      await work.write("captions.json", [{ treatment: "pop", from: 1, to: 1 }]);
      expect(await layLive([], [], work)).toBe(2);
      const html = () => readFileSync(index, "utf8");
      expect(html().match(/data-track-kind="captions"/g)).toHaveLength(1);
      expect(html().match(/data-composition-src=/g)).toHaveLength(1);
      const captions = readFileSync(join(dir, "compositions/auto-captions.html"), "utf8");
      expect(captions).toMatch(
        /id="running-template"[^]*?"text":"first"[^]*?id="pop-template"[^]*?"text":"second"/,
      );
      const { findings } = await lintHyperframeHtml(html());
      expect(
        findings.filter(
          ({ code }) => code === "multiple_caption_tracks" || code === "caption_track_kind_missing",
        ),
      ).toEqual([]);
      const edit = async (...args: string[]) => {
        const result = await run(dir, ...args);
        expect(result.status, result.stderr + result.stdout).toBe(0);
      };
      await edit("trim", "#auto-auto-captions", "--duration", "3");
      expect(html()).toContain('data-duration="3"');
      await edit("split", "#auto-auto-captions", "2");
      expect(html()).toContain('data-playback-start="2"');
      await edit("delete", "#auto-auto-captions-2");
      expect(html().match(/data-track-kind="captions"/g)).toHaveLength(1);
      expect(html()).toContain('data-duration="2"');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30000);

  it("keeps a sub-composition's place in both halves of a split", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-timeline-split-host-"));
    try {
      writeFileSync(
        join(dir, "index.html"),
        `<div data-composition-id="main" data-duration="12"><div id="host" data-composition-src="sub.html" data-start="1" data-duration="4" data-track-index="0"></div></div>`,
      );
      writeFileSync(
        join(dir, "sub.html"),
        `<div data-composition-id="sub" data-duration="4"><div id="inner" data-start="0" data-duration="4"></div></div>`,
      );
      const result = await run(dir, "split", "#host", "3");
      expect(result.status, result.stderr).toBe(0);
      const html = readFileSync(join(dir, "index.html"), "utf8");
      const tag = (id: string) => html.match(new RegExp(`<[^>]*\\sid="${id}"[^>]*>`))?.[0];
      expect(tag("host")).toContain('data-playback-start="0"');
      expect(tag("host-2")).toContain('data-playback-start="2"');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("deletes only the --start/--end range of a video clip, keeping both sides", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-timeline-range-delete-"));
    try {
      const indexPath = join(dir, "index.html");
      writeFileSync(
        indexPath,
        `<div data-composition-id="main" data-duration="12"><video id="clip" src="a.mp4" data-start="1" data-duration="4" data-track-index="0"></video></div>`,
      );
      const planned = await run(dir, "delete", "#clip", "--start", "2", "--end", "3", "--plan");
      expect(planned.status, planned.stderr).toBe(0);
      const kept = [
        expect.objectContaining({ ref: "#clip", start: 1, end: 2 }),
        expect.objectContaining({ ref: "#clip-2", start: 3, end: 5 }),
      ];
      expect(JSON.parse(planned.stdout).after).toEqual(kept);
      const applied = await run(dir, "delete", "#clip", "--start", "2", "--end", "3");
      expect(applied.status, applied.stderr).toBe(0);
      expect(JSON.parse(applied.stdout).after).toEqual(kept);
      const html = readFileSync(indexPath, "utf8");
      const tag = (id: string) => html.match(new RegExp(`<[^>]*\\sid="${id}"[^>]*>`))?.[0];
      expect(tag("clip-2")).toContain('data-media-start="2"');
      expect(html).not.toContain('id="clip-3"');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses a delete range that reaches outside the clip, without writing", async () => {
    const dir = project();
    try {
      const before = readFileSync(join(dir, "index.html"), "utf8");
      const result = await run(dir, "delete", "#clip", "--start", "2", "--end", "4");
      expect(result.status).toBe(2);
      expect(result.stdout).toContain("is not inside #clip");
      expect(readFileSync(join(dir, "index.html"), "utf8")).toBe(before);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([
    ["--at", ["delete", "#clip", "--at", "2"]],
    ["--start", ["split", "#clip", "2", "--start", "1"]],
    ["--duration", ["move", "#clip", "+1", "--duration", "1"]],
    ["--overwrite", ["duplicate", "#clip", "--overwrite"]],
    ["--end", ["set", "#clip", "volume=0.5", "--end", "2"]],
  ])("refuses a flag its verb does not use (%s), without writing", async (flag, args) => {
    const dir = project();
    try {
      const before = readFileSync(join(dir, "index.html"), "utf8");
      const result = await run(dir, ...args);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toContain(`Unknown flag: ${flag}`);
      expect(readFileSync(join(dir, "index.html"), "utf8")).toBe(before);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses an apply edit with a key its verb does not use, without writing", async () => {
    const dir = project();
    try {
      const before = readFileSync(join(dir, "index.html"), "utf8");
      const planPath = join(dir, "edits.json");
      writeFileSync(planPath, JSON.stringify([{ verb: "delete", ref: "#clip", at: "2" }]));
      const result = await run(dir, "apply", planPath);
      expect(result.status).toBe(2);
      expect(result.stdout).toContain("delete does not use at");
      expect(readFileSync(join(dir, "index.html"), "utf8")).toBe(before);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("reads a number in an apply edit as it reads the same value in text", async () => {
    const applied = async (start: unknown, end: unknown) => {
      const dir = project();
      try {
        const planPath = join(dir, "edits.json");
        writeFileSync(planPath, JSON.stringify([{ verb: "delete", ref: "#clip", start, end }]));
        const result = await run(dir, "apply", planPath);
        return { status: result.status, html: readFileSync(join(dir, "index.html"), "utf8") };
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };
    const asText = await applied("1.5", "2");
    expect(asText.status).toBe(0);
    expect(asText.html).toContain('id="clip"');
    expect(await applied(1.5, 2)).toEqual(asText);
    expect((await applied(null, 2)).status).toBe(2);
  });

  it("uses the next free numeric split suffix on repeat", async () => {
    const dir = project();
    try {
      const first = await run(dir, "split", "#clip", "1.5");
      expect(first.status, first.stderr).toBe(0);
      const second = await run(dir, "split", "#clip-2", "2.5");
      expect(second.status, second.stderr).toBe(0);
      const html = readFileSync(join(dir, "index.html"), "utf8");
      expect(html).toContain('id="clip-2"');
      expect(html).toContain('id="clip-3"');
      expect(html).not.toContain('id="clip-2-2"');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses overlap", async () => {
    const dir = project();
    try {
      const result = await run(dir, "move", "#clip", "4");
      expect(result.status).toBe(2);
      expect(result.stdout).toContain("--overwrite");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  const meeting = (aStart: string, aDuration: string, bStart: string, fps = "") =>
    `<div data-composition-id="main"${fps} data-duration="40"><div id="a" data-hf-id="a" data-start="${aStart}" data-duration="${aDuration}" data-track-index="0"></div><div id="b" data-hf-id="b" data-start="${bStart}" data-duration="2" data-track-index="0"></div></div>`;
  const clip = (html: string, id: string) => {
    const tag = new RegExp(`<div[^>]*\\sid="${id}"[^>]*>`).exec(html)?.[0] ?? "";
    const attr = (name: string) => new RegExp(`${name}="([^"]+)"`).exec(tag)?.[1];
    return { start: attr("data-start"), duration: attr("data-duration") };
  };
  const endOf = (html: string, id: string) =>
    Number(clip(html, id).start) + Number(clip(html, id).duration);

  it.each([
    ["moves a hidden clip into its wrapper's window", ["move", "#lost", "8"], "lost", "8"],
    ["moves a wrapper without colliding with its own clips", ["move", "#shot2", "4"], "shot2", "4"],
    ["duplicates a clip inside its wrapper", ["duplicate", "#seen"], "seen", "6"],
  ])("%s", async (_name, args, id, start) => {
    const dir = mkdtempSync(join(tmpdir(), "hf-timeline-nested-"));
    writeFileSync(
      join(dir, "index.html"),
      `<div data-composition-id="main" data-duration="12"><div id="shot2" data-hf-id="shot2" data-start="5" data-duration="5" data-track-index="0"><div id="seen" data-hf-id="seen" data-start="6" data-duration="2">In</div><div id="lost" data-hf-id="lost" data-start="0" data-duration="2">Out</div></div></div>`,
    );
    try {
      const result = await run(dir, ...args);
      expect(result.stderr).not.toContain("overlap");
      expect(result.status).toBe(0);
      expect(clip(readFileSync(join(dir, "index.html"), "utf8"), id).start).toBe(start);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  const visibleAt = (html: string, time: number, ids: string[]) =>
    ids.filter((id) => isClipVisibleAt(time, Number(clip(html, id).start), endOf(html, id), 40));

  const composition = (fps: string, ...clips: [string, string, string][]) =>
    `<div data-composition-id="main"${fps} data-duration="40">${clips
      .map(
        ([id, start, duration]) =>
          `<div id="${id}" data-hf-id="${id}" data-start="${start}" data-duration="${duration}" data-track-index="0"></div>`,
      )
      .join("")}</div>`;

  it.each([
    [
      "move",
      ["#b", "20f"],
      composition(' data-fps="24"', ["a", "0", String(20 / 24 + 5e-7)], ["b", "2", "0.25"]),
    ],
    ["duplicate", ["#c", "--at", "1"], composition("", ["a", "0", "1.0000005"], ["c", "3", "1"])],
  ])("refuses a %s that lands half a microsecond inside another clip", async (verb, args, html) => {
    const dir = project();
    try {
      writeFileSync(join(dir, "index.html"), html);
      expect((await run(dir, verb, ...args)).status).not.toBe(0);
      expect(readFileSync(join(dir, "index.html"), "utf8")).toBe(html);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([
    [
      "a clip wholly before the insertion point",
      ["#x", "--at", "5"],
      composition("", ["x", "0", "1"], ["t", "4.9999995", "0.0000002"]),
      4.9999995,
    ],
    [
      "a clip half a microsecond after it",
      ["#a"],
      composition("", ["a", "0", "1"], ["t", "1.0000005", "1"]),
      1.0000005 + 1,
    ],
  ])("duplicates without snapping %s to the copy", async (_, args, html, tStart) => {
    const dir = project();
    try {
      writeFileSync(join(dir, "index.html"), html);
      expect((await run(dir, "duplicate", ...args)).status).toBe(0);
      expect(Number(clip(readFileSync(join(dir, "index.html"), "utf8"), "t").start)).toBe(tStart);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("trims a clip that only meets the one before it, ending where asked", async () => {
    const dir = project();
    try {
      writeFileSync(join(dir, "index.html"), meeting("19.8", "6.4", "26.2"));
      expect((await run(dir, "trim", "#b", "--end", "29")).status).toBe(0);
      const html = readFileSync(join(dir, "index.html"), "utf8");
      expect(clip(html, "b")).toEqual({ start: "26.2", duration: "2.8000000000000007" });
      expect(endOf(html, "b")).toBe(29);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("trims up to the next clip's start without ending past it, where no duration lands exactly", async () => {
    const dir = project();
    try {
      writeFileSync(join(dir, "index.html"), meeting("4.74", "10", "25.74"));
      expect((await run(dir, "trim", "#a", "--end", "25.74")).status).toBe(0);
      const html = readFileSync(join(dir, "index.html"), "utf8");
      expect(endOf(html, "a")).toBeLessThanOrEqual(25.74);
      expect(visibleAt(html, 25.74, ["a", "b"])).toEqual(["b"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  const ramp = (t: number) =>
    JSON.stringify({ version: 1, lanes: [{ target: "volume", points: [{ t, v: 0.5 }] }] });
  it.each([
    ["a video", "video", 'data-media-start="0.5"', "2", { "data-media-start": "1.5" }],
    ["a video with no in-point", "video", "", "2", { "data-media-start": "1" }],
    [
      "a video at double speed",
      "video",
      'data-media-start="0.5" data-playback-rate="2"',
      "2",
      { "data-media-start": "2.5" },
    ],
    ["a scene", "div", 'data-composition-src="s.html"', "2", { "data-playback-start": "1" }],
    [
      "a sound's volume lane",
      "audio",
      `data-automation='${ramp(3)}'`,
      "2",
      { "data-media-start": "1", "data-automation": ramp(2) },
    ],
    [
      "a start moved earlier",
      "video",
      'data-media-start="0.5"',
      "0.5",
      { "data-media-start": "0" },
    ],
    ["a card", "div", "", "2", { "data-media-start": null, "data-playback-start": null }],
  ])("trims the start of %s, keeping its end and its content in place", async (...row) => {
    const [, tag, attrs, start, expected] = row;
    const dir = project();
    try {
      const file = join(dir, "index.html");
      writeFileSync(
        file,
        `<div data-composition-id="main" data-duration="12"><${tag} id="a" ${attrs} data-start="1" data-duration="4" data-track-index="0"></${tag}></div>`,
      );
      const result = await run(dir, "trim", "#a", "--start", start);
      expect(result.status, result.stdout).toBe(0);
      const html = readFileSync(file, "utf8");
      const el = parseHTML(html).document.getElementById("a")!;
      expect(el.getAttribute("data-start")).toBe(start);
      expect(Number(start) + Number(el.getAttribute("data-duration"))).toBe(5);
      for (const [name, value] of Object.entries(expected))
        expect(el.getAttribute(name), name).toBe(value);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses a start trim that would play from before the media's first frame", async () => {
    const dir = project();
    try {
      const file = join(dir, "index.html");
      const source = `<div data-composition-id="main" data-duration="12"><video id="a" data-media-start="0.5" data-start="2" data-duration="4"></video></div>`;
      writeFileSync(file, source);
      const result = await run(dir, "trim", "#a", "--start", "1");
      expect(result.status).toBe(2);
      expect(result.stdout).toContain("use move to shift the clip");
      expect(readFileSync(file, "utf8")).toBe(source);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("trims to frame 20 at 30 fps so that frame shows the next clip and not this one", async () => {
    const dir = project();
    try {
      writeFileSync(join(dir, "index.html"), meeting("0", "2", "2", ' data-fps="30"'));
      expect((await run(dir, "trim", "#a", "--end", "20f")).status).toBe(0);
      expect((await run(dir, "trim", "#b", "--start", "20f")).status).toBe(0);
      const html = readFileSync(join(dir, "index.html"), "utf8");
      expect([clip(html, "a").duration, clip(html, "b").start]).toEqual([
        "0.6666666666666666",
        "0.6666666666666666",
      ]);
      expect(visibleAt(html, 19 / 30, ["a", "b"])).toEqual(["a"]);
      expect(visibleAt(html, 20 / 30, ["a", "b"])).toEqual(["b"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([
    ["19.8", "6.4", "26.2"],
    ["0", "0.6666666666666666", "0.6666666666666666"],
    ["0.1", "1.1", "1.2"],
  ])(
    "duplicates a clip at %s lasting %s up against the clip at %s, each boundary exact",
    async (aStart, aDuration, bStart) => {
      const dir = project();
      try {
        writeFileSync(join(dir, "index.html"), meeting(aStart, aDuration, bStart));
        expect((await run(dir, "duplicate", "#a")).status).toBe(0);
        const html = readFileSync(join(dir, "index.html"), "utf8");
        const ids = ["a", "a-copy", "b"];
        expect(Number(clip(html, "a-copy").start)).toBe(endOf(html, "a"));
        expect(Number(clip(html, "b").start)).toBe(endOf(html, "a-copy"));
        expect(visibleAt(html, endOf(html, "a"), ids)).toEqual(["a-copy"]);
        expect(visibleAt(html, endOf(html, "a-copy"), ids)).toEqual(["b"]);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it("refuses an ambiguous reference", async () => {
    const dir = project();
    try {
      writeFileSync(
        join(dir, "index.html"),
        `<div data-composition-id="main"><div id="dup" data-start="1" data-duration="2" data-track-index="0"></div><div id="dup" data-start="5" data-duration="2" data-track-index="0"></div></div>`,
      );
      const result = await run(dir, "delete", "#dup");
      expect(result.status).toBe(2);
      expect(result.stdout).toContain("matches 2 rows");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses snap when the project fps is unknown", async () => {
    const dir = project();
    try {
      const result = await run(dir, "move", "#clip", "1.03", "--snap");
      expect(result.status).toBe(2);
      expect(result.stdout).toContain("set data-fps");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses a move whose clip would end beyond the composition", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-timeline-move-bound-"));
    try {
      const indexPath = join(dir, "index.html");
      writeFileSync(
        indexPath,
        `<div data-composition-id="main" data-duration="53"><div id="clip" data-start="1" data-duration="10" data-track-index="0"></div></div>`,
      );
      const result = await run(dir, "move", "#clip", "50");
      expect(result.status).toBe(2);
      expect(result.stdout).toContain("end at 60");
      expect(result.stdout).toContain("latest valid start 43");
      expect(readFileSync(indexPath, "utf8")).toContain('data-start="1"');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([
    {
      name: "moves a clip to end exactly with the film",
      start: "10",
      args: ["move", "#outro", "19.8"],
      after: { ref: "#outro", start: 19.8, duration: 6.4 },
    },
    {
      name: "duplicates the clip that ends the film",
      start: "19.8",
      args: ["duplicate", "#outro"],
      after: { ref: "#outro-copy", start: 19.8 + 6.4, duration: 6.4 },
    },
  ])("$name when the float sum lands just past it", async ({ start, args, after }) => {
    const dir = mkdtempSync(join(tmpdir(), "hf-timeline-film-end-"));
    try {
      writeFileSync(
        join(dir, "index.html"),
        `<div data-composition-id="main" data-duration="26.2"><div id="outro" data-start="${start}" data-duration="6.4" data-track-index="0"></div></div>`,
      );
      const result = await run(dir, ...args);
      expect(result.status, result.stdout).toBe(0);
      expect(JSON.parse(result.stdout).after).toContainEqual(expect.objectContaining(after));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("snaps a known project fps to one frame", async () => {
    const dir = project();
    try {
      const indexPath = join(dir, "index.html");
      writeFileSync(
        indexPath,
        readFileSync(indexPath, "utf8").replace(
          'data-composition-id="main"',
          'data-composition-id="main" data-fps="10"',
        ),
      );
      const result = await run(dir, "move", "#clip", "1.06", "--snap");
      expect(result.status, result.stderr).toBe(0);
      const output = JSON.parse(result.stdout) as {
        after: Array<{ ref: string; start: number }>;
      };
      expect(output.after.find((row) => row.ref === "#clip")).toMatchObject({
        start: 1.1,
      });
      expect(readFileSync(join(dir, "index.html"), "utf8")).toContain('data-start="1.1"');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("lines a clip up with a clip in another file at the time it plays in the film", async () => {
    const dir = batchProject().dir;
    writeFileSync(
      join(dir, "index.html"),
      `<div data-composition-id="main" data-duration="20"><div id="clip" data-start="12" data-duration="2" data-track-index="0"></div><div id="scene" data-composition-id="scene" data-composition-src="compositions/scene.html" data-start="4.1" data-duration="10" data-track-index="1"></div></div>`,
    );
    writeFileSync(
      join(dir, "compositions/scene.html"),
      `<div data-composition-id="scene"><div id="nested" data-start="3" data-duration="2" data-track-index="0"></div></div>`,
    );
    const timing = (file: string, id: string) => {
      const clip = parseHTML(readFileSync(join(dir, file), "utf8")).document.getElementById(id);
      return [clip?.getAttribute("data-start"), clip?.getAttribute("data-duration")];
    };
    try {
      expect((await run(dir, "move", "#clip", "after:#nested")).status).toBe(0);
      expect(timing("index.html", "clip")).toEqual(["9.1", "2"]);
      expect((await run(dir, "move", "#nested", "start-of:#clip")).status).toBe(0);
      expect(timing("compositions/scene.html", "nested")).toEqual(["5", "2"]);
      expect((await run(dir, "trim", "#nested", "--end", "end")).status).toBe(0);
      expect(timing("compositions/scene.html", "nested")).toEqual(["5", "5"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each([
    [
      "ends a clip where a scene that starts partway in ends",
      `data-start="4" data-media-start="5" data-duration="6"`,
      `<div id="nested" data-start="5" data-duration="3" data-track-index="0"></div>`,
      ["trim", "#nested", "--end", "end"],
      ["5", "6"],
    ],
    [
      "keeps a legacy video on the film's clock",
      `data-start="4" data-duration="20"`,
      `<video id="nested" src="a.mp4" data-hf-media-start-basis="global" data-start="6" data-duration="1" data-track-index="0"></video>`,
      ["move", "#nested", "after:#clip"],
      ["14", "1"],
    ],
  ])("%s", async (_, scene, nested, edit, expected) => {
    const dir = batchProject().dir;
    writeFileSync(
      join(dir, "index.html"),
      `<div data-composition-id="main" data-duration="30"><div id="clip" data-start="12" data-duration="2" data-track-index="0"></div><div id="scene" data-composition-id="scene" data-composition-src="compositions/scene.html" ${scene} data-track-index="1"></div></div>`,
    );
    const file = join(dir, "compositions/scene.html");
    writeFileSync(file, `<div data-composition-id="scene">${nested}</div>`);
    try {
      expect((await run(dir, ...edit)).status).toBe(0);
      const clip = parseHTML(readFileSync(file, "utf8")).document.getElementById("nested");
      expect(["data-start", "data-duration"].map((name) => clip?.getAttribute(name))).toEqual(
        expected,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("uses the nested composition duration for time bounds", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-timeline-nested-"));
    try {
      writeFileSync(
        join(dir, "index.html"),
        `<div data-composition-id="main" data-duration="60"><div id="host" data-composition-src="sub.html" data-start="10" data-duration="3" data-track-index="0"></div></div>`,
      );
      writeFileSync(
        join(dir, "sub.html"),
        `<div data-composition-id="sub" data-duration="3"><div id="inner" data-start="0" data-duration="1" data-track-index="0"></div></div>`,
      );
      const result = await run(dir, "move", "#inner", "45");
      expect(result.status).toBe(2);
      expect(result.stdout).toContain("composition duration");
      expect(readFileSync(join(dir, "sub.html"), "utf8")).toContain('data-start="0"');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps --plan JSON aligned with applied JSON and does not write", async () => {
    const plannedDir = project();
    const appliedDir = project();
    try {
      const before = readFileSync(join(plannedDir, "index.html"), "utf8");
      const planned = await run(plannedDir, "move", "#clip", "+1", "--plan");
      expect(planned.status, planned.stderr).toBe(0);
      const planJson = JSON.parse(planned.stdout) as Record<string, unknown>;
      expect(planJson.planned).toBe(true);
      expect(readFileSync(join(plannedDir, "index.html"), "utf8")).toBe(before);

      const applied = await run(appliedDir, "move", "#clip", "+1");
      expect(applied.status, applied.stderr).toBe(0);
      const appliedJson = JSON.parse(applied.stdout) as Record<string, unknown>;
      expect(appliedJson.planned).toBe(false);
      expect(Object.keys(planJson).sort()).toEqual(Object.keys(appliedJson).sort());
      expect(appliedJson.receipt).toMatchObject({ file: "index.html", changed: true });
    } finally {
      rmSync(plannedDir, { recursive: true, force: true });
      rmSync(appliedDir, { recursive: true, force: true });
    }
  });

  it("stamps stable ids with ids", async () => {
    const dir = project();
    try {
      const indexPath = join(dir, "index.html");
      writeFileSync(indexPath, readFileSync(indexPath, "utf8").replace(/ data-hf-id="[^"]+"/g, ""));
      const result = await run(dir, "ids");
      expect(result.status, result.stderr).toBe(0);
      expect(readFileSync(indexPath, "utf8")).toMatch(/data-hf-id=/);
      const output = JSON.parse(result.stdout) as { after: Array<{ ref: string }> };
      expect(output.after.some((row) => row.ref === "#clip")).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("sets clip attributes", async () => {
    const dir = project();
    try {
      const result = await run(dir, "set", "#clip", "volume=0.4", "rate=1.5", "track=2");
      expect(result.status, result.stderr).toBe(0);
      const html = readFileSync(join(dir, "index.html"), "utf8");
      expect(html).toContain('data-volume="0.4"');
      expect(html).toContain('data-playback-rate="1.5"');
      expect(html).toContain('data-track-index="2"');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("duplicates with insert-and-ripple", async () => {
    const dir = project();
    try {
      const result = await run(dir, "duplicate", "#clip", "--at", "3");
      expect(result.status, result.stderr).toBe(0);
      const html = readFileSync(join(dir, "index.html"), "utf8");
      expect(html).toContain('id="clip-copy"');
      expect(html.match(/data-hf-id=/g)).toHaveLength(4);
      expect(html).toContain('id="neighbour" data-hf-id="neighbour" data-start="7"');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.skipIf(!hasFfprobe).each([
    { name: "natural source", sourceDuration: "", neighbourDuration: 'data-duration="1"' },
    { name: "natural neighbour", sourceDuration: 'data-duration="1"', neighbourDuration: "" },
    { name: "both natural", sourceDuration: "", neighbourDuration: "" },
    {
      name: "explicit durations",
      sourceDuration: 'data-duration="1"',
      neighbourDuration: 'data-duration="1"',
    },
    {
      name: "absolute end shorter than the source",
      sourceDuration: 'data-end="1.5"',
      neighbourDuration: 'data-duration="1"',
      duration: 0.5,
    },
  ])(
    "duplicates with resolved timing and ripples a $name",
    async ({ sourceDuration, neighbourDuration, duration = 1 }) => {
      const dir = mkdtempSync(join(tmpdir(), "hf-timeline-duplicate-media-"));
      try {
        copyFileSync(
          resolve(cliEntry, "..", "commands", "__fixtures__", "silent.mp4"),
          join(dir, "silent.mp4"),
        );
        const indexPath = join(dir, "index.html");
        const source = `<div data-composition-id="main" data-duration="12">
        <video id="clip" src="silent.mp4" data-start="1" ${sourceDuration} data-track-index="0" muted></video>
        <video id="neighbour" src="silent.mp4" data-start="${1 + duration}" ${neighbourDuration} data-track-index="0" muted></video>
        <div id="other-track" data-start="2" data-duration="1" data-track-index="1"></div>
      </div>`;
        writeFileSync(indexPath, source);
        const planned = await run(dir, "duplicate", "#clip", "--plan");
        expect(planned.status, planned.stderr).toBe(0);
        expect(readFileSync(indexPath, "utf8")).toBe(source);
        const expectedRows = [
          expect.objectContaining({ ref: "#clip", start: 1, duration, end: 1 + duration }),
          expect.objectContaining({
            ref: "#clip-copy",
            start: 1 + duration,
            duration,
            end: 1 + 2 * duration,
          }),
          expect.objectContaining({
            ref: "#neighbour",
            start: 1 + 2 * duration,
            duration: 1,
            end: 2 + 2 * duration,
          }),
          expect.objectContaining({ ref: "#other-track", start: 2, duration: 1, end: 3 }),
        ];
        const plan = JSON.parse(planned.stdout);
        expect(plan.after).toEqual(expect.arrayContaining(expectedRows));
        const applied = await run(dir, "duplicate", "#clip");
        expect(applied.status, applied.stderr).toBe(0);
        expect(JSON.parse(applied.stdout).after).toEqual(plan.after);
        const reopened = await runCli(dir, [dir, "--json"]);
        expect(reopened.status, reopened.stderr).toBe(0);
        expect(JSON.parse(reopened.stdout)).toMatchObject({
          timeline: {
            tracks: expect.arrayContaining([
              expect.objectContaining({ rows: expect.arrayContaining(expectedRows.slice(0, 3)) }),
              expect.objectContaining({ rows: expect.arrayContaining([expectedRows[3]]) }),
            ]),
          },
        });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(!hasFfprobe)(
    "preserves a bounded neighbour's duration when rippling past a third clip",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "hf-timeline-duplicate-bounded-"));
      try {
        copyFileSync(
          resolve(cliEntry, "..", "commands", "__fixtures__", "silent.mp4"),
          join(dir, "silent.mp4"),
        );
        const indexPath = join(dir, "index.html");
        const source = `<div data-composition-id="main" data-duration="12">
          <video id="clip" src="silent.mp4" data-start="1" data-duration="1" data-track-index="0" muted></video>
          <video id="next" src="silent.mp4" data-start="2" data-end="2.5" data-track-index="0" muted></video>
          <video id="third" src="silent.mp4" data-start="2.5" data-duration="1" data-track-index="0" muted></video>
          <video id="other" src="silent.mp4" data-start="2" data-end="2.5" data-track-index="1" muted></video>
        </div>`;
        writeFileSync(indexPath, source);
        const expectedRows = [
          expect.objectContaining({ ref: "#clip-copy", start: 2, duration: 1, end: 3 }),
          expect.objectContaining({ ref: "#next", start: 3, duration: 0.5, end: 3.5 }),
          expect.objectContaining({ ref: "#third", start: 3.5, duration: 1, end: 4.5 }),
          expect.objectContaining({ ref: "#other", start: 2, duration: 0.5, end: 2.5 }),
        ];
        const planned = await run(dir, "duplicate", "#clip", "--plan");
        expect(planned.status, planned.stderr).toBe(0);
        expect(readFileSync(indexPath, "utf8")).toBe(source);
        expect(JSON.parse(planned.stdout).after).toEqual(expect.arrayContaining(expectedRows));

        const applied = await run(dir, "duplicate", "#clip");
        expect(applied.status, applied.stderr).toBe(0);
        expect(JSON.parse(applied.stdout).after).toEqual(JSON.parse(planned.stdout).after);
        const reopened = await runCli(dir, [dir, "--json"]);
        expect(reopened.status, reopened.stderr).toBe(0);
        const rows = JSON.parse(reopened.stdout).timeline.tracks.flatMap(
          (track: { rows: unknown[] }) => track.rows,
        );
        expect(rows).toEqual(expect.arrayContaining(expectedRows));
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it("refuses a trim that would leave a clip one float rounding step long", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-timeline-cli-"));
    try {
      const indexPath = join(dir, "index.html");
      writeFileSync(indexPath, meeting("19.8", "6.4", "26.2"));
      const result = await run(dir, "trim", "#b", "--end", "26.200000000000003");
      expect(result.status).toBe(2);
      expect(result.stdout).toContain("trim duration must be positive");
      expect(clip(readFileSync(indexPath, "utf8"), "b").duration).toBe("2");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("moves a clip over pending media, whose unknown length counts as zero", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-timeline-cli-"));
    try {
      const indexPath = join(dir, "index.html");
      writeFileSync(
        indexPath,
        `<div data-composition-id="main" data-duration="12"><div id="a" data-hf-id="a" data-start="3" data-duration="1" data-track-index="0"></div><video id="pending" data-hf-id="pending" src="https://example.com/v.mp4" data-start="1" data-track-index="0"></video></div>`,
      );
      const result = await run(dir, "move", "#a", "0.5");
      expect(result.status, result.stderr).toBe(0);
      expect(clip(readFileSync(indexPath, "utf8"), "a").start).toBe("0.5");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses duplicate insertion inside a spanning clip", async () => {
    const dir = project();
    try {
      const indexPath = join(dir, "index.html");
      writeFileSync(
        indexPath,
        readFileSync(indexPath, "utf8").replace('data-duration="2"', 'data-duration="4"'),
      );
      const result = await run(dir, "duplicate", "#clip", "--at", "3");
      expect(result.status).toBe(2);
      expect(result.stdout).toContain("split the spanning clip first");
      expect(readFileSync(indexPath, "utf8")).not.toContain('id="clip-copy"');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("revalidates each apply edit against the previous edit's source", async () => {
    const dir = project();
    try {
      const indexPath = join(dir, "index.html");
      writeFileSync(
        indexPath,
        readFileSync(indexPath, "utf8").replace('data-start="5"', 'data-start="7"'),
      );
      const planPath = join(dir, "edits.json");
      writeFileSync(
        planPath,
        JSON.stringify([
          { verb: "move", ref: "#clip", time: "+1" },
          { verb: "move", ref: "#clip", time: "+2" },
        ]),
      );
      const result = await run(dir, "apply", planPath);
      expect(result.status, result.stderr).toBe(0);
      expect(readFileSync(indexPath, "utf8")).toContain('data-start="4"');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  describe("a plan that shifts adjacent clips", () => {
    const row = (id: string, start: number) =>
      `<div id="${id}" data-hf-id="${id}" data-start="${start}" data-duration="2" data-track-index="0"></div>`;
    const track = () => {
      const dir = mkdtempSync(join(tmpdir(), "hf-timeline-shift-"));
      writeFileSync(
        join(dir, "index.html"),
        `<div data-composition-id="main" data-duration="12">${row("a", 0)}${row("b", 2)}${row("c", 4)}</div>`,
      );
      return dir;
    };
    const apply = (dir: string, edits: object[]) => {
      const planPath = join(dir, "edits.json");
      writeFileSync(planPath, JSON.stringify(edits));
      return run(dir, "apply", planPath);
    };

    it("applies when each clip moves forward ahead of the clip it passes", async () => {
      const dir = track();
      try {
        const result = await apply(dir, [
          { verb: "move", ref: "#a", time: "1" },
          { verb: "move", ref: "#b", time: "3" },
          { verb: "move", ref: "#c", time: "5" },
        ]);
        expect(result.status, result.stdout).toBe(0);
        const source = readFileSync(join(dir, "index.html"), "utf8");
        for (const [id, start] of [
          ["a", 1],
          ["b", 3],
          ["c", 5],
        ] as const)
          expect(source).toMatch(new RegExp(`id="${id}"[^>]*data-start="${start}"`));
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });

    it("refuses a plan whose end state overlaps, and writes nothing", async () => {
      const dir = track();
      try {
        const before = readFileSync(join(dir, "index.html"), "utf8");
        const result = await apply(dir, [
          { verb: "move", ref: "#a", time: "1" },
          { verb: "move", ref: "#b", time: "3" },
        ]);
        expect(result.status).toBe(2);
        expect(result.stdout).toContain("would overlap");
        expect(readFileSync(join(dir, "index.html"), "utf8")).toBe(before);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  it("applies a JSON plan atomically and undoes its receipt", async () => {
    const dir = project();
    try {
      const planPath = join(dir, "edits.json");
      writeFileSync(planPath, JSON.stringify([{ verb: "set", ref: "#clip", volume: "0.25" }]));
      const before = readFileSync(join(dir, "index.html"), "utf8");
      const planned = await run(dir, "apply", planPath, "--plan");
      expect(planned.status, planned.stderr).toBe(0);
      expect(JSON.parse(planned.stdout)).toMatchObject({ ok: true, planned: true });
      expect(readFileSync(join(dir, "index.html"), "utf8")).toBe(before);

      const applied = await run(dir, "apply", planPath);
      expect(applied.status, applied.stderr).toBe(0);
      const appliedJson = JSON.parse(applied.stdout) as { receipt: Array<Record<string, unknown>> };
      expect(readFileSync(join(dir, "index.html"), "utf8")).toContain('data-volume="0.25"');
      const undone = await run(dir, "undo", JSON.stringify(appliedJson.receipt[0]));
      expect(undone.status, undone.stderr).toBe(0);
      expect(readFileSync(join(dir, "index.html"), "utf8")).toBe(before);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each(["response", "array", "file"])(
    "undoes all files in an apply receipt passed as a %s and returns a redo receipt",
    async (format) => {
      const { dir, files, sources, before, planPath } = batchProject();
      try {
        const applied = await run(dir, "apply", planPath);
        expect(applied.status, applied.stderr).toBe(0);
        const appliedJson: { receipt: Array<Record<string, unknown>> } = JSON.parse(applied.stdout);
        expect(appliedJson.receipt).toHaveLength(2);
        const after = sources();
        expect(after[0]).toContain('data-volume="0.25"');
        expect(after[1]).toContain('data-volume="0.5"');
        let input = format === "array" ? JSON.stringify(appliedJson.receipt) : applied.stdout;
        if (format === "file") {
          input = join(dir, "receipt.json");
          writeFileSync(input, applied.stdout);
        }

        const undone = await run(dir, "undo", input);
        expect(undone.status, undone.stderr).toBe(0);
        expect(JSON.parse(undone.stdout)).toMatchObject({ ok: true, file: files });
        expect(sources()).toEqual(before);

        const redone = await run(dir, "undo", undone.stdout);
        expect(redone.status, redone.stderr).toBe(0);
        expect(sources()).toEqual(after);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it.each(["stale", "invalid"])(
    "leaves the whole undo batch untouched when a later receipt is %s",
    async (failure) => {
      const { dir, sources, planPath } = batchProject();
      try {
        const applied = await run(dir, "apply", planPath);
        expect(applied.status, applied.stderr).toBe(0);
        const appliedJson: { receipt: Array<Record<string, unknown>> } = JSON.parse(applied.stdout);
        if (failure === "stale") {
          const childPath = join(dir, "compositions/scene.html");
          writeFileSync(childPath, readFileSync(childPath, "utf8") + "<!-- newer edit -->");
        }
        const current = sources();
        const input =
          failure === "stale"
            ? applied.stdout
            : JSON.stringify([appliedJson.receipt[0], { file: "bad" }]);

        const undone = await run(dir, "undo", input);
        expect(undone.status).toBe(2);
        expect(JSON.parse(undone.stdout)).toMatchObject({
          ok: false,
          reason:
            failure === "stale"
              ? "file changed since the timeline was read"
              : "timeline undo: undo receipt is missing file, version, or backupPath",
        });
        expect(sources()).toEqual(current);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it.each([
    { format: "single", missing: "target", index: 1 },
    { format: "single", missing: "backup", index: 1 },
    { format: "batch", missing: "target", index: 1 },
    { format: "batch", missing: "backup", index: 1 },
    { format: "single", missing: "target", index: 0 },
    { format: "batch", missing: "target", index: 0 },
  ])(
    "refuses a $format undo when its $missing at index $index is missing",
    async ({ format, missing, index }) => {
      const { dir, files, planPath } = batchProject();
      try {
        const applied = await run(dir, "apply", planPath);
        expect(applied.status, applied.stderr).toBe(0);
        const receipt: { file: string; backupPath: string } = JSON.parse(applied.stdout).receipt[
          index
        ];
        const missingFile = missing === "target" ? receipt.file : receipt.backupPath;
        const missingPath = join(dir, missingFile);
        rmSync(missingPath);
        const remainingFiles = files.filter((file) => join(dir, file) !== missingPath);
        const sources = () => remainingFiles.map((file) => readFileSync(join(dir, file), "utf8"));
        const current = sources();
        const backupDir = join(dir, ".hyperframes", "backup");
        const backups = () =>
          readdirSync(backupDir)
            .sort()
            .map((file) => [file, readFileSync(join(backupDir, file), "utf8")]);
        const currentBackups = backups();
        const input = format === "single" ? JSON.stringify(receipt) : applied.stdout;

        const undone = await run(dir, "undo", input);

        expect(undone.status, undone.stderr).toBe(2);
        const reason = `timeline undo: undo file is missing: ${missingFile}`;
        const fix = "restore the missing target or backup file before retrying undo";
        expect(JSON.parse(undone.stdout)).toEqual({
          ok: false,
          error: { code: "refused", message: reason, hint: fix },
          reason,
          fix,
        });
        expect(sources()).toEqual(current);
        expect(backups()).toEqual(currentBackups);
        expect(existsSync(missingPath)).toBe(false);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it("undoes a complete timeline ids response", async () => {
    const dir = project();
    try {
      const indexPath = join(dir, "index.html");
      const before = readFileSync(indexPath, "utf8").replace(/ data-hf-id="[^"]*"/g, "");
      writeFileSync(indexPath, before);
      const stamped = await run(dir, "ids");
      expect(stamped.status, stamped.stderr).toBe(0);
      expect(readFileSync(indexPath, "utf8")).toContain("data-hf-id=");

      const undone = await run(dir, "undo", stamped.stdout);
      expect(undone.status, undone.stderr).toBe(0);
      expect(readFileSync(indexPath, "utf8")).toBe(before);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("accepts an empty receipt from an unchanged apply", async () => {
    const dir = project();
    try {
      const before = readFileSync(join(dir, "index.html"), "utf8");
      const planPath = join(dir, "edits.json");
      writeFileSync(planPath, "[]");
      const applied = await run(dir, "apply", planPath);
      expect(applied.status, applied.stderr).toBe(0);

      const undone = await run(dir, "undo", applied.stdout);
      expect(undone.status, undone.stderr).toBe(0);
      expect(JSON.parse(undone.stdout)).toMatchObject({ ok: true, receipt: [], file: [] });
      expect(readFileSync(join(dir, "index.html"), "utf8")).toBe(before);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe.concurrent("timeline move preserves clip length", () => {
  const cases = [
    {
      name: "end-authored clip moving forward",
      clip: '<div id="clip" data-hf-id="clip" data-start="1" data-end="3" data-track-index="0"></div>',
      start: 2,
      duration: 2,
    },
    {
      name: "end-authored clip moving backward",
      clip: '<div id="clip" data-hf-id="clip" data-start="4" data-end="6" data-track-index="0"></div>',
      start: 1,
      duration: 2,
    },
    {
      name: "duration-authored clip",
      clip: '<div id="clip" data-hf-id="clip" data-start="1" data-duration="2" data-track-index="0"></div>',
      start: 2,
      duration: 2,
    },
    {
      name: "image with its default duration",
      clip: '<img id="clip" data-hf-id="clip" data-start="1" data-track-index="0">',
      start: 2,
      duration: 3,
    },
  ];
  for (const planned of [false, true]) {
    it.each(cases)(
      `moves $name without changing its length (plan=${planned})`,
      async ({ clip, start, duration }) => {
        const dir = mkdtempSync(join(tmpdir(), "hf-timeline-move-length-"));
        const indexPath = join(dir, "index.html");
        const source = `<div data-composition-id="main" data-duration="12">${clip}</div>`;
        writeFileSync(indexPath, source);
        try {
          const result = await run(
            dir,
            "move",
            "#clip",
            String(start),
            ...(planned ? ["--plan"] : []),
          );
          expect(result.status, result.stderr).toBe(0);
          const output: unknown = JSON.parse(result.stdout);
          expect(output).toMatchObject({
            planned,
            before: expect.arrayContaining([expect.objectContaining({ ref: "#clip", duration })]),
            after: expect.arrayContaining([
              expect.objectContaining({ ref: "#clip", start, duration, end: start + duration }),
            ]),
          });
          if (planned) expect(readFileSync(indexPath, "utf8")).toBe(source);
          else {
            const inspected = await runCli(dir, [dir, "--json"]);
            expect(inspected.status, inspected.stderr).toBe(0);
            expect(JSON.parse(inspected.stdout)).toMatchObject({
              timeline: {
                tracks: expect.arrayContaining([
                  expect.objectContaining({
                    rows: expect.arrayContaining([
                      expect.objectContaining({
                        ref: "#clip",
                        start,
                        duration,
                        end: start + duration,
                      }),
                    ]),
                  }),
                ]),
              },
            });
          }
        } finally {
          rmSync(dir, { recursive: true, force: true });
        }
      },
    );
  }
});
