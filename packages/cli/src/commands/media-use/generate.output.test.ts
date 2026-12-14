import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";

// Built rather than written: a literal control character in the source is a lint error.
const bell = String.fromCharCode(7);

const requests: Array<{ out: string; project?: string }> = [];
vi.mock("../../heygen/generate.js", async (orig) => ({
  ...(await orig<typeof import("../../heygen/generate.js")>()),
  generate: async (
    request: { out: string; project?: string },
    onWait?: (status: string) => void,
  ) => {
    requests.push(request);
    onWait?.(`processing${bell}`);
    return { out: request.out };
  },
}));

const { default: generate } = await import("./generate.js");

afterEach(() => vi.restoreAllMocks());

it("shows control characters in the job status the service reports as text", async () => {
  vi.spyOn(console, "log").mockImplementation(() => {});
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const args = { type: "image", prompt: "a cup", out: "cup.png", "max-credits": "500" };

  await generate.run!({ args, rawArgs: [] } as never);

  expect(error.mock.calls).toEqual([["generate: processing\\x07…"]]);
});

// fails without the fix: the command checked --out against one root and let generate find another from the output.
it("hands generate the project it checked --out against, past an index.html planted nearer the output", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "hf-generate-cmd-")));
  writeFileSync(join(dir, "index.html"), "<html></html>");
  mkdirSync(join(dir, ".hyperframes"));
  writeFileSync(join(dir, ".hyperframes/index.html"), "<html></html>");
  vi.spyOn(process, "cwd").mockReturnValue(dir);
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  requests.length = 0;
  const args = {
    type: "image",
    prompt: "a cup",
    out: ".hyperframes/picked/cup.png",
    "max-credits": "500",
  };

  await generate.run!({ args, rawArgs: [] } as never);

  expect(requests.map((request) => request.project)).toEqual([dir]);
});

// fails without the fix: run from no project, the current folder was handed over and the output project skipped.
it("hands generate no project when run from outside one, so the output's own project is found", async () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "hf-generate-cmd-")));
  mkdirSync(join(dir, "my-film/assets"), { recursive: true });
  writeFileSync(join(dir, "my-film/index.html"), "<html></html>");
  vi.spyOn(process, "cwd").mockReturnValue(dir);
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  requests.length = 0;
  const args = {
    type: "image",
    prompt: "a cup",
    out: "my-film/assets/cup.png",
    "max-credits": "500",
  };

  await generate.run!({ args, rawArgs: [] } as never);

  expect(requests.map((request) => request.project)).toEqual([undefined]);
});
