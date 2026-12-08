import { describe, expect, it } from "vitest";
import { signatureTouched } from "./signature.js";

describe("a channel component's signature", () => {
  it("lets words, numbers and colours change", () => {
    expect(signatureTouched({ old: '"Perfect"', new: '"Excuses"' })).toBeNull();
    expect(
      signatureTouched({
        old: "color: #f216bd; font-size: 144px",
        new: "color: #e07b2a; font-size: 144px",
      }),
    ).toBeNull();
    expect(
      signatureTouched({
        old: "background: linear-gradient(90deg, #f216bd, #ffd23a)",
        new: "background: linear-gradient(90deg, #e07b2a, #ffcf8a)",
      }),
    ).toBeNull();
  });
  it("refuses a new font, type size or motion", () => {
    expect(signatureTouched({ old: "font-size: 144px", new: "font-size: 60px" })).toMatch(
      /font-size/,
    );
    expect(signatureTouched({ old: "fontFamily: 'Inter'", new: "fontFamily: 'Arial'" })).toMatch(
      /fontFamily/,
    );
    expect(
      signatureTouched({
        old: "{ duration: 0.23, ease: 'power2.out' }",
        new: "{ duration: 0.6, ease: 'power2.out' }",
      }),
    ).toMatch(/duration/);
  });
});
