import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ArgsDef } from "citty";
import { runCommand } from "citty";
import { consumeCommandResult } from "../utils/commandResult.js";
import { homedir } from "node:os";
import init, { confirmSkillInstall } from "./init.js";

vi.mock("../telemetry/events.js", () => ({ trackInitTemplate: vi.fn() }));
const asked = vi.hoisted(() => ({
  answer: true as boolean | symbol,
  said: [] as boolean[],
  cancel: Symbol("cancel"),
}));
vi.mock("./skills.js", () => ({
  updateSkills: vi.fn(async (opts: { confirm?: (plan: object) => Promise<boolean> }) => {
    const said = await opts.confirm?.({
      skills: ["hyperframes", "media-use"],
      folders: [join(homedir(), ".agents", "skills"), "/elsewhere/.cursor/skills"],
    });
    if (said !== undefined) asked.said.push(said);
    return {
      installed: said === false ? [] : ["hyperframes"],
      presenceOnly: false,
      declined: said === false,
    };
  }),
}));
vi.mock("../ui/prompts.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../ui/prompts.js")>()),
  confirm: vi.fn(async () => asked.answer),
  isCancel: (value: unknown) => value === asked.cancel,
}));

let dir: string;
let printed: string[];

beforeEach(() => {
  asked.answer = true;
  asked.said = [];
  dir = mkdtempSync(join(tmpdir(), "hf-init-skills-"));
  printed = [];
  vi.stubEnv("HYPERFRAMES_SKIP_SKILLS", "");
  vi.spyOn(console, "log").mockImplementation((...args) => void printed.push(args.join(" ")));
  vi.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  consumeCommandResult();
});

it("says the skills it installed are global and how to leave them alone", async () => {
  await runCommand(init, {
    rawArgs: [join(dir, "proj"), "--example", "blank", "--non-interactive"],
  });
  const output = printed.join("\n");
  expect(output).toContain("These skills are global");
  expect(output).toContain("--skip-skills");
});

it("names the global skill folders in the --skip-skills help", () => {
  const args = init.args as ArgsDef;
  const skip = args["skip-skills"];
  const description = skip && typeof skip === "object" ? String(skip.description) : "";
  expect(description).toContain("~/.claude/skills");
  expect(description).toContain("HYPERFRAMES_SKIP_SKILLS=1");
});

it("lists the skills and every folder before installing, and goes ahead without a terminal", async () => {
  await runCommand(init, {
    rawArgs: [join(dir, "proj"), "--example", "blank", "--non-interactive"],
  });
  const output = printed.join("\n");
  expect(output).toContain("Skills to install for your AI coding agents: hyperframes, media-use");
  expect(output).toContain(`Into: ${join("~", ".agents", "skills")}, /elsewhere/.cursor/skills`);
  expect(asked.said).toEqual([true]);
});

it("asks in a terminal, and a no or a cancel leaves skills alone", async () => {
  const plan = { skills: ["hyperframes"], folders: ["/h/.agents/skills"] };
  expect(await confirmSkillInstall(true)(plan)).toBe(true);
  asked.answer = false;
  expect(await confirmSkillInstall(true)(plan)).toBe(false);
  asked.answer = asked.cancel;
  expect(await confirmSkillInstall(true)(plan)).toBe(false);
});
