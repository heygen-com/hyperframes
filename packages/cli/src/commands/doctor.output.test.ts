import { afterEach, describe, expect, it, vi } from "vitest";
import { printDoctorOutcomes } from "./doctor.js";

const skippedPath = vi.hoisted(() => ({
  value: undefined as string | undefined,
  x86: undefined as string | undefined,
}));
vi.mock("@hyperframes/parsers/ff-binaries", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@hyperframes/parsers/ff-binaries")>()),
  skippedFfBinaryPath: () => skippedPath.value,
  getSkippedX86Binary: () => skippedPath.x86,
}));

const ESC = String.fromCharCode(27);
const ODD = `od${ESC}[2Jd\x07`;
const SHOWN = "od\\x1b[2Jd\\x07";

afterEach(() => {
  skippedPath.value = undefined;
  skippedPath.x86 = undefined;
  vi.restoreAllMocks();
});

describe("doctor output", () => {
  // fails without the fix: a check's name, detail and hint are printed as the check returned them.
  it("shows control characters in a check row as text", () => {
    const said: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      said.push(args.join(" "));
    });
    printDoctorOutcomes([
      {
        name: `Tool ${ODD}`,
        ok: false,
        detail: `not found at ${ODD}\nsecond line`,
        hint: `install ${ODD}`,
      },
    ]);
    const text = said.join("\n").replace(new RegExp(`${ESC}\\[[0-9;]*m`, "g"), "");
    expect(text).toContain(`Tool ${SHOWN}`);
    expect(text).toContain(`not found at ${SHOWN}\nsecond line`);
    expect(text).toContain(`install ${SHOWN}`);
    expect(text).not.toContain(ESC);
    expect(text).not.toContain("\x07");
  });

  // fails without the fix: a missing optional tool printed ✗ and "Some checks failed".
  it("prints an unmet optional check as a warning and still passes the required ones", () => {
    const said: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      said.push(args.join(" "));
    });
    printDoctorOutcomes([
      { name: "Node.js", ok: true, detail: "v22" },
      { name: "Docker", ok: false, detail: "Not found", hint: "get docker", optional: true },
    ]);
    const text = said.join("\n").replace(new RegExp(`${ESC}\\[[0-9;]*m`, "g"), "");
    expect(text).toMatch(/! Docker\s+Not found/);
    expect(text).toContain("get docker");
    expect(text).toContain("Required checks passed");
    expect(text).not.toContain("\u2717");
    expect(text).not.toContain("Some checks failed");
  });

  it("still fails when a required check fails", () => {
    const said: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      said.push(args.join(" "));
    });
    printDoctorOutcomes([{ name: "FFmpeg", ok: false, detail: "Not found" }]);
    expect(said.join("\n")).toContain("Some checks failed");
  });

  it("labels each copy it passed over with its own reason", () => {
    const said: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      said.push(args.join(" "));
    });
    skippedPath.value = "/work/video/node_modules/ffmpeg-static/ffmpeg";
    skippedPath.x86 = "/usr/local/bin/ffmpeg";

    printDoctorOutcomes([{ name: "FFmpeg", ok: false, detail: "Not found" }]);

    const text = said.join("\n").replace(new RegExp(`${ESC}\\[[0-9;]*m`, "g"), "");
    expect(text).toContain(
      'Skipped (not a trusted folder): "/work/video/node_modules/ffmpeg-static/ffmpeg"',
    );
    expect(text).toContain('Ignored (x86_64 only): "/usr/local/bin/ffmpeg"');
  });

  it("keeps a skipped copy's path on one line, even with a line break in a folder name", () => {
    const said: string[] = [];
    vi.spyOn(console, "log").mockImplementation((...args: unknown[]) => {
      said.push(args.join(" "));
    });
    skippedPath.value = "/work/odd\nname/node_modules/ffmpeg-static/ffmpeg";

    printDoctorOutcomes([{ name: "FFmpeg", ok: false, detail: "Not found" }]);

    const line = said.find((text) => text.includes("Skipped (")) ?? "";
    expect(line).not.toContain("\n");
    expect(line).toContain("odd\\x0aname");
  });
});
