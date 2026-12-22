import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runCommand } from "citty";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resolveCloudFpsArg } from "./cloud/render.js";
import { resolveScope } from "./keyframes.js";
import { mediaTreatmentCommand } from "./media-treatment.js";
import publishCommand from "./publish.js";
import { createRenderPlan } from "./render/plan.js";
import { ensureDOMParser } from "../utils/dom.js";

// Nothing in here may reach the real upload, even if the check it tests is gone.
vi.mock("../utils/publishProject.js", () => ({}));

let dir: string;

beforeEach(() => {
  ensureDOMParser();
  dir = mkdtempSync(join(tmpdir(), "hf-empty-index-"));
  writeFileSync(join(dir, "index.html"), "");
  writeFileSync(
    join(dir, "scene.html"),
    '<div data-composition-id="scene" data-fps="24"><video id="v" src="v.mp4"></video></div>',
  );
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(dir, { recursive: true, force: true });
});

type RenderArgs = Parameters<typeof createRenderPlan>[0];
const source = () => ({ kind: "dir" as const, dir });
const treat = (...args: string[]) =>
  runCommand(mediaTreatmentCommand, {
    rawArgs: ["--project", dir, "--clear", "--dry-run", ...args],
  });

it.each([
  ["cloud render", async () => resolveCloudFpsArg(source(), undefined, undefined)],
  ["cloud render -c", async () => resolveCloudFpsArg(source(), undefined, "./index.html")],
  ["render", async () => createRenderPlan({ dir } as RenderArgs)],
  ["render -c", async () => createRenderPlan({ dir, composition: "index.html" } as RenderArgs)],
  ["keyframes on the page itself", async () => resolveScope({ target: join(dir, "index.html") })],
  ["media-treatment without --file", () => treat("--selector", "#v")],
  ["media-treatment --file", () => treat("--file", "index.html", "--selector", "#v")],
  ["publish", () => runCommand(publishCommand, { rawArgs: [dir, "--yes"] })],
])("%s refuses an empty index.html by name", async (_command, run) => {
  await expect(run()).rejects.toThrow();
  expect(vi.mocked(console.error).mock.calls.flat().join("\n")).toContain("index.html is empty");
});

it("a command aimed at another composition works beside an empty index.html", async () => {
  expect(resolveCloudFpsArg(source(), undefined, "scene.html")).toBe("24");
  expect(createRenderPlan({ dir, composition: "scene.html" } as RenderArgs)).toBeTruthy();
  expect(resolveScope({ target: join(dir, "scene.html") }).projectName).toBe("scene.html");
  await treat("--file", "scene.html", "--selector", "#v");
  expect(vi.mocked(console.error)).not.toHaveBeenCalled();
});
