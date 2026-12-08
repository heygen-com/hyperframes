import { describe, expect, it } from "vitest";
import { parityModes } from "./parityModes";

describe("parityModes", () => {
  it("runs both modes unless one is named", () => {
    expect(parityModes(undefined)).toEqual(["unsealed", "sealed"]);
    expect(parityModes("sealed")).toEqual(["sealed"]);
    expect(parityModes("unsealed")).toEqual(["unsealed"]);
  });

  it("refuses a mode it does not know, which would otherwise run as unsealed", () => {
    expect(() => parityModes("seal")).toThrow(/HF_PARITY_MODE must be one of unsealed, sealed/);
  });
});
