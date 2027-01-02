import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { narrationAudioHash, narrationTextHash } from "./narrationHash.js";

const sha256 = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");

describe("narration hashes", () => {
  it("hashes a line's text as it is compared, so reflowing or recomposing it is no change", () => {
    expect(narrationTextHash("  Hello\n  there. ")).toBe(sha256("Hello there."));
    expect(narrationTextHash("cafe\u0301")).toBe(narrationTextHash("caf\u00e9"));
    expect(narrationTextHash("Hello there.")).not.toBe(narrationTextHash("Hello there!"));
  });

  it("hashes an audio file's bytes", () => {
    const bytes = new Uint8Array([82, 73, 70, 70]);
    expect(narrationAudioHash(bytes)).toBe(sha256(bytes));
  });
});
