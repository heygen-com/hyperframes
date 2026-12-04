import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const round = vi.hoisted(() => ({ line: {} as Record<string, unknown>, given: [] as unknown[] }));
const exits = vi.hoisted(() => [] as number[]);

vi.mock("../../auto/next.js", () => ({
  nextRound: async (args: unknown, emit: (event: unknown) => void) => {
    round.given.push(args);
    emit({ type: "step", step: "plan" });
    return round.line;
  },
}));
vi.mock("../../utils/commandResult.js", async (original) => ({
  ...(await original<typeof import("../../utils/commandResult.js")>()),
  requestCliExit: (code: number) => exits.push(code),
}));

const { default: nextCommand } = await import("./next.js");

describe("auto next as an installed command", () => {
  let printed: string[];
  beforeEach(() => {
    printed = [];
    round.given = [];
    exits.length = 0;
    vi.spyOn(console, "log").mockImplementation((text: string) => void printed.push(text));
  });
  afterEach(() => vi.restoreAllMocks());

  const run = (args: Record<string, unknown>) => nextCommand.run!({ args } as never);

  // fails without the fix: a round that stops on `continue` leaves its own work running, so the process
  // must end with the last line rather than when that work drains, or the next round starts beside it.
  it.each([
    ["continue", 0],
    ["waiting", 0],
    ["done", 0],
    ["error", 1],
  ])("ends the process right after a %s line", async (type, code) => {
    round.line = { type, needs: [], code: "refused", message: "no" };
    await run({ work: "w" });
    expect(JSON.parse(printed.at(-1)!)).toMatchObject({ type });
    expect(printed[0]).toBe(JSON.stringify({ type: "step", step: "plan" }));
    expect(exits).toEqual([code]);
  });

  it("answers a missing --work with an error line, as the steps bundle does", async () => {
    await run({});
    expect(JSON.parse(printed.at(-1)!)).toEqual({
      type: "error",
      code: "usage",
      message: "--work is needed",
    });
    expect(exits).toEqual([1]);
    expect(round.given).toEqual([]);
  });

  it.each(["0", "-5", "soon"])("ignores --until-ms=%s, as the steps bundle does", async (until) => {
    round.line = { type: "waiting", needs: [] };
    await run({ work: "w", "until-ms": until });
    expect(round.given).toEqual([expect.not.objectContaining({ untilMs: expect.anything() })]);
    expect(exits).toEqual([0]);
  });
});
