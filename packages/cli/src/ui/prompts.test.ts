import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { outlivesClosedStderr } from "../utils/stepLines.js";
import { CliUsageError } from "../utils/commandResult.js";

const state = vi.hoisted(() => ({ unattended: true }));
vi.mock("../utils/attendedTerminal.js", () => ({ isUnattended: () => state.unattended }));
const clack = vi.hoisted(() => ({
  confirm: vi.fn(async () => true),
  select: vi.fn(async () => "a"),
  text: vi.fn(async () => "t"),
  password: vi.fn(async () => "p"),
  spinner: vi.fn(() => ({ fromClack: true })),
}));
vi.mock("@clack/prompts", () => clack);

const prompts = await import("./prompts.js");

afterEach(() => {
  vi.clearAllMocks();
  state.unattended = true;
});

describe("prompt wrapper", () => {
  it.each([
    ["confirm", () => prompts.confirm({ message: "?" })],
    ["select", () => prompts.select({ message: "?", options: [{ value: "a" }] })],
    ["text", () => prompts.text({ message: "?" })],
    ["password", () => prompts.password({ message: "?" })],
  ])("%s refuses to prompt when unattended", (name, ask) => {
    expect(ask).toThrow(CliUsageError);
    expect(clack[name as keyof typeof clack]).not.toHaveBeenCalled();
  });

  it("asks when a person is at the terminal", async () => {
    state.unattended = false;
    await expect(prompts.confirm({ message: "?" })).resolves.toBe(true);
  });

  it.each([
    ["y", "yes", "y\r"],
    ["YES", "yes", "YES\r"],
    ["No", "no", "No\r"],
    ["Enter alone", "none", "\r"],
    ["another word", "none", "constructor\r"],
    ["end of input", "none", "\u0004"],
    ["Ctrl-C", "interrupted", "\u0003"],
    ["60 s without an answer", "none", ""],
    ["Ctrl-C just before it", "interrupted", undefined, "\u0003"],
    ["input that ends just before it", "none", undefined, ""],
  ])("a typed question: %s is %s", async (_, expected, typed, earlier = "y\ry") => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const stdin = Object.assign(new PassThrough(), { setRawMode: vi.fn() });
    vi.spyOn(process, "stdin", "get").mockReturnValue(stdin as never);
    const stderr = Object.assign(new PassThrough(), { isTTY: true });
    vi.spyOn(process, "stderr", "get").mockReturnValue(stderr as never);
    try {
      if (earlier) stdin.write(earlier);
      else stdin.end();
      const answer = prompts.askTypedYesOrNo("Share? ", 60_000);
      await vi.advanceTimersByTimeAsync(100);
      await new Promise(setImmediate);
      if (typed) stdin.write(typed);
      else if (typed === "") vi.advanceTimersByTime(60_000);
      await expect(answer).resolves.toBe(expected);
      expect(stdin.isPaused()).toBe(true);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.restoreAllMocks();
      vi.useRealTimers();
    }
  });

  it("confirmationRequired is a usage error that carries the hint", () => {
    try {
      prompts.confirmationRequired("hyperframes publish", "Pass --yes.");
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(CliUsageError);
      expect((error as CliUsageError).result.exitCode).toBe(2);
      expect((error as CliUsageError).hint).toBe("Pass --yes.");
    }
  });

  it("an unattended spinner writes a step on stderr at most every 30 s", () => {
    vi.useFakeTimers();
    const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const spin = prompts.spinner();
      spin.start("Working");
      for (let second = 1; second <= 70; second++) {
        vi.advanceTimersByTime(1000);
        spin.message(`Frame ${second}`);
      }
      spin.stop("Done");
      expect(write.mock.calls.flat()).toEqual(["Working\n", "Frame 30\n", "Frame 60\n", "Done\n"]);
    } finally {
      write.mockRestore();
      vi.useRealTimers();
    }
  });

  it("a spinner that has ended writes no more steps, and its work may outlive a closed stderr", () => {
    vi.useFakeTimers();
    const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const spin = prompts.lineSpinner();
      expect(outlivesClosedStderr()).toBe(true);
      spin.start("Working");
      spin.stop();
      vi.advanceTimersByTime(60_000);
      spin.message("Still downloading");
      expect(write.mock.calls.flat()).toEqual(["Working\n"]);
    } finally {
      write.mockRestore();
      vi.useRealTimers();
    }
  });

  it("an unattended spinner writes its start and outcome, not a step right after, on stderr", () => {
    const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const spin = prompts.spinner();
      spin.start("\u001b[36mTranscoding\u001b[39m clip.mov");
      spin.message("Still transcoding...");
      spin.stop("\u001b[32mDone\u001b[39m");
      expect(write.mock.calls).toEqual([["Transcoding clip.mov\n"], ["Done\n"]]);
      expect(clack.spinner).not.toHaveBeenCalled();
    } finally {
      write.mockRestore();
    }
  });

  // fails without the fix: a bell in the message reached stderr as it was given
  it("an unattended spinner shows control characters in its message as text", () => {
    const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      const spin = prompts.spinner();
      spin.start("Transcoding clip\u0007.mov");
      spin.stop("Done\u0007\nnext line");
      expect(write.mock.calls).toEqual([
        ["Transcoding clip\\x07.mov\n"],
        ["Done\\x07\nnext line\n"],
      ]);
    } finally {
      write.mockRestore();
    }
  });

  it("an attended spinner is clack's", () => {
    state.unattended = false;
    expect(prompts.spinner()).toEqual({ fromClack: true });
  });
});
