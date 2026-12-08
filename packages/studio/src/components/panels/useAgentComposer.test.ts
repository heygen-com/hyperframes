import { describe, expect, it, vi } from "vitest";
import { sendTurn } from "./useAgentComposer";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((next) => {
    resolve = next;
  });
  return { promise, resolve };
}

describe("sendTurn", () => {
  it("does not start a second turn while attachments are still being read", async () => {
    const gate = deferred<string>();
    const original = File.prototype.text;
    File.prototype.text = function text() {
      return gate.promise;
    };
    const submits: string[] = [];
    const locked = { current: false };
    const note = new File(["fade in"], "note.txt", { type: "text/plain" });
    const input = {
      running: false,
      recording: false,
      stopVoice: () => undefined,
      value: "Tighten the title",
      files: [note],
      think: false,
      deepSearch: false,
      onSubmit: (text: string) => {
        submits.push(text);
      },
      onChange: () => undefined,
      clearFiles: () => undefined,
      onEmpty: () => undefined,
      locked,
    };
    try {
      sendTurn(input);
      sendTurn(input);
      expect(locked.current).toBe(true);
      expect(submits).toEqual([]);
      gate.resolve("fade in");
      await vi.waitFor(() => {
        expect(submits).toHaveLength(1);
        expect(locked.current).toBe(false);
      });
      expect(submits[0]).toContain("Tighten the title");
      expect(submits[0]).toContain("Attached note.txt:\nfade in");
    } finally {
      File.prototype.text = original;
    }
  });
});
