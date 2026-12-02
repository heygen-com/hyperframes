import { describe, expect, it, vi } from "vitest";

const calls = vi.hoisted(() => [] as Array<{ stdio?: unknown }>);
vi.mock("node:child_process", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:child_process")>()),
  execFileSync: (_file: string, _args: string[], options: { stdio?: unknown }) => {
    calls.push(options);
    return Buffer.from("");
  },
}));

const { runFfmpeg } = await import("./media.js");

describe("runFfmpeg", () => {
  // fails without the fix: with no `stdio`, execFileSync echoes ffmpeg's stderr (decoder chatter
  // on a damaged frame, a failure's own lines) into the terminal around measure's JSON.
  it("pipes ffmpeg's stderr instead of letting it reach the terminal", () => {
    runFfmpeg(["-f", "lavfi", "-i", "nullsrc", "-f", "null", "-"]);
    runFfmpeg(["-f", "rawvideo", "-i", "-", "-f", "null", "-"], Buffer.from([0]));
    expect(calls).toHaveLength(2);
    for (const options of calls) expect(options.stdio).toEqual(["pipe", "pipe", "pipe"]);
  });
});
