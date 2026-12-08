import { describe, expect, it, vi } from "vitest";
import { sendTurn } from "./useAgentComposer";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((next) => {
    resolve = next;
  });
  return { promise, resolve };
}

function baseInput(over: Partial<Parameters<typeof sendTurn>[0]> = {}) {
  const locked = { current: false };
  const cancelled = { current: false };
  const submits: string[] = [];
  const cancelledCalls: number[] = [];
  const input = {
    running: false,
    recording: false,
    stopVoice: () => undefined,
    value: "Tighten the title",
    files: [] as File[],
    think: false,
    deepSearch: false,
    onSubmit: (text: string) => {
      submits.push(text);
    },
    onChange: () => undefined,
    clearFiles: () => undefined,
    onEmpty: () => undefined,
    locked,
    cancelled,
    onCancelled: () => {
      cancelledCalls.push(1);
    },
    ...over,
  };
  return { input, locked, cancelled, submits, cancelledCalls };
}

describe("sendTurn", () => {
  it("does not start a second turn while attachments are still being read", async () => {
    const gate = deferred<string>();
    const original = File.prototype.text;
    File.prototype.text = function text() {
      return gate.promise;
    };
    const note = new File(["fade in"], "note.txt", { type: "text/plain" });
    const { input, locked, submits } = baseInput({ files: [note] });
    try {
      sendTurn(input);
      sendTurn(input);
      expect(locked.current).toBe(true);
      expect(submits).toEqual([]);
      gate.resolve("fade in");
      await vi.waitFor(() => {
        expect(submits).toHaveLength(1);
      });
      expect(locked.current).toBe(true);
      expect(submits[0]).toContain("Tighten the title");
      expect(submits[0]).toContain("Attached note.txt:\nfade in");
    } finally {
      File.prototype.text = original;
    }
  });

  it("does not submit after Clear cancels a pending attachment read", async () => {
    const gate = deferred<string>();
    const original = File.prototype.text;
    File.prototype.text = function text() {
      return gate.promise;
    };
    const note = new File(["fade in"], "note.txt", { type: "text/plain" });
    const { input, locked, cancelled, submits, cancelledCalls } = baseInput({ files: [note] });
    try {
      sendTurn(input);
      cancelled.current = true;
      gate.resolve("fade in");
      await vi.waitFor(() => {
        expect(cancelledCalls).toHaveLength(1);
      });
      expect(submits).toEqual([]);
      expect(locked.current).toBe(false);
    } finally {
      File.prototype.text = original;
    }
  });
});
