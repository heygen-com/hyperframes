import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { Refused, refusalOf } from "../../auto/refused.js";

const { default: runCommand } = await import("./run.js");

describe("auto run as an installed command", () => {
  let printed: string[];
  let project: string;
  beforeEach(() => {
    printed = [];
    project = mkdtempSync(join(tmpdir(), "hf-auto-run-"));
    mkdirSync(join(project, "library"));
    vi.spyOn(console, "log").mockImplementation((text: string) => void printed.push(text));
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(project, { recursive: true, force: true });
  });

  it("names why it refused on the error line", async () => {
    const ran = runCommand.run!({
      args: { clip: "clip.mp4", library: join(project, "library"), project, json: true },
    } as never);
    await expect(ran).rejects.toThrow("Command failed");
    expect(JSON.parse(printed.at(-1)!)).toMatchObject({
      type: "error",
      code: "refused",
      refusal: "no_page",
    });
  });

  it("leaves the field off a refusal without a kind, and off any other failure", () => {
    expect(refusalOf(new Refused("no"))).toEqual({});
    expect(refusalOf(new Error("no"))).toEqual({});
    expect(refusalOf(new Refused("no", "too_long"))).toEqual({ refusal: "too_long" });
  });
});
