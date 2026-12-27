import {
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, onTestFinished } from "vitest";
import {
  findMotionSpec,
  findIgnoredMotionSpecs,
  parseMotionSpec,
  readMotionSpec,
  type MotionSpec,
} from "./motionSpec.js";

const RFC_SPEC = {
  duration: 6,
  assertions: [
    { kind: "appearsBy", selector: "#headline", bySec: 0.5 },
    { kind: "before", a: "#headline", b: "#cta" },
    { kind: "staysInFrame", selector: ".card" },
    { kind: "keepsMoving", withinSelector: ".scene" },
  ],
};

function expectOk(result: ReturnType<typeof parseMotionSpec>): MotionSpec {
  if (!result.ok) throw new Error(`expected ok, got errors: ${result.errors.join(", ")}`);
  return result.spec;
}

function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe("findIgnoredMotionSpecs", () => {
  it("reports sidecars next to sub-compositions but not the root sidecar", () => {
    const dir = tempDir("hf-motion-nested-");
    mkdirSync(join(dir, "compositions"));
    writeFileSync(join(dir, "index.motion.json"), "{}");
    writeFileSync(join(dir, "compositions", "scene-a.motion.json"), "{}");
    writeFileSync(join(dir, "compositions", "scene-b.motion.json"), "{}");

    expect(findIgnoredMotionSpecs(dir)).toEqual([
      join(dir, "compositions", "scene-a.motion.json"),
      join(dir, "compositions", "scene-b.motion.json"),
    ]);
  });

  it("lists every skipped root file alongside nested files when requested", () => {
    const dir = tempDir("motion-skipped-");
    mkdirSync(join(dir, "scenes"));
    const files = ["film.motion.json", "index.motion.json", "scenes/card.motion.json"];
    const paths = files.map((file) => join(dir, file));
    for (const path of paths) writeFileSync(path, "{}");
    expect(findIgnoredMotionSpecs(dir, { includeRoot: true })).toEqual(paths);
  });

  it.skipIf(process.platform === "win32")(
    "warns for the linked motion file a folder check would use",
    () => {
      const dir = tempDir("motion-link-");
      const link = join(dir, "film.motion.json");
      writeFileSync(join(dir, "spec.json"), JSON.stringify(RFC_SPEC));
      symlinkSync("spec.json", link);
      expect(findMotionSpec(dir)).toBe(link);
      expect(findIgnoredMotionSpecs(dir, { includeRoot: true })).toEqual([link]);
    },
  );

  it("does not warn about the selected file under another spelling", () => {
    const dir = tempDir("motion-case-");
    const folder = join(dir, "compositions");
    mkdirSync(folder);
    const listed = join(folder, "scene.motion.json");
    const selected = join(folder, "Scene.motion.json");
    const other = join(folder, "other.motion.json");
    writeFileSync(listed, "{}");
    writeFileSync(other, "{}");
    // On case-sensitive volumes give both spellings the same file identity.
    if (!existsSync(selected)) linkSync(listed, selected);
    expect(findIgnoredMotionSpecs(dir, { selected })).toEqual([other]);
  });

  it("still warns for a scene sharing its assertions with the root by hard link", () => {
    const dir = tempDir("motion-linked-");
    const root = join(dir, "index.motion.json");
    const scene = join(dir, "compositions", "scene.motion.json");
    mkdirSync(join(dir, "compositions"));
    writeFileSync(root, "{}");
    linkSync(root, scene);
    expect(findIgnoredMotionSpecs(dir, { selected: root })).toEqual([scene]);
  });

  it("skips sidecars inside a subfolder that has its own index.html project", () => {
    const dir = tempDir("hf-motion-subproject-");
    mkdirSync(join(dir, "compositions"));
    mkdirSync(join(dir, "subproject", "scenes"), { recursive: true });
    writeFileSync(join(dir, "index.html"), "<div></div>");
    writeFileSync(join(dir, "compositions", "scene-a.motion.json"), "{}");
    writeFileSync(join(dir, "subproject", "index.html"), "<div></div>");
    writeFileSync(join(dir, "subproject", "index.motion.json"), "{}");
    writeFileSync(join(dir, "subproject", "scenes", "intro.motion.json"), "{}");

    expect(findIgnoredMotionSpecs(dir)).toEqual([join(dir, "compositions", "scene-a.motion.json")]);
  });
});

describe("parseMotionSpec", () => {
  it("parses the RFC four-assertion spec", () => {
    const spec = expectOk(parseMotionSpec(RFC_SPEC));
    expect(spec.duration).toBe(6);
    expect(spec.assertions).toHaveLength(4);
    expect(spec.assertions[0]).toEqual({ kind: "appearsBy", selector: "#headline", bySec: 0.5 });
    expect(spec.assertions[3]).toEqual({ kind: "keepsMoving", withinSelector: ".scene" });
  });

  it("allows a missing duration", () => {
    const spec = expectOk(
      parseMotionSpec({ assertions: [{ kind: "staysInFrame", selector: ".card" }] }),
    );
    expect(spec.duration).toBeUndefined();
  });

  it("rejects an unknown assertion kind", () => {
    const result = parseMotionSpec({ assertions: [{ kind: "onBeat", selector: "#x" }] });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors[0]).toContain("unknown assertion kind");
  });

  it("reports per-field errors for missing required fields", () => {
    const result = parseMotionSpec({
      assertions: [
        { kind: "appearsBy", selector: "#h" },
        { kind: "before", a: "#a" },
        { kind: "staysInFrame" },
      ],
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors).toHaveLength(3);
      expect(result.errors[0]).toContain("bySec");
      expect(result.errors[1]).toContain('"b"');
      expect(result.errors[2]).toContain("selector");
    }
  });

  it("rejects a non-object spec and an empty assertion list", () => {
    expect(parseMotionSpec(42).ok).toBe(false);
    expect(parseMotionSpec({ assertions: [] }).ok).toBe(false);
    expect(parseMotionSpec({}).ok).toBe(false);
  });

  it("rejects a non-positive maxStaticSec", () => {
    const result = parseMotionSpec({
      assertions: [{ kind: "keepsMoving", maxStaticSec: 0 }],
    });
    expect(result.ok).toBe(false);
  });

  it("rejects an unsupported spec version", () => {
    const result = parseMotionSpec({
      version: 2,
      assertions: [{ kind: "staysInFrame", selector: ".card" }],
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors[0]).toContain("version");
  });

  it("rejects NaN as duration", () => {
    const result = parseMotionSpec({
      duration: NaN,
      assertions: [{ kind: "staysInFrame", selector: ".card" }],
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors[0]).toContain("duration");
  });

  it('rejects "*" as withinSelector', () => {
    const result = parseMotionSpec({
      assertions: [{ kind: "keepsMoving", withinSelector: "*" }],
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors[0]).toContain('"*"');
  });

  it("parses a valid visibleDuring assertion", () => {
    const spec = expectOk(
      parseMotionSpec({
        assertions: [{ kind: "visibleDuring", selector: "#limit", fromSec: 2, toSec: 4.5 }],
      }),
    );
    expect(spec.assertions[0]).toEqual({
      kind: "visibleDuring",
      selector: "#limit",
      fromSec: 2,
      toSec: 4.5,
    });
  });

  it("rejects visibleDuring when toSec <= fromSec", () => {
    const result = parseMotionSpec({
      assertions: [{ kind: "visibleDuring", selector: "#limit", fromSec: 3, toSec: 2 }],
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors[0]).toContain("greater than");

    const equalResult = parseMotionSpec({
      assertions: [{ kind: "visibleDuring", selector: "#limit", fromSec: 2, toSec: 2 }],
    });
    expect(equalResult.ok).toBe(false);
    if (!equalResult.ok) expect(equalResult.errors[0]).toContain("greater than");
  });

  it("rejects visibleDuring when fromSec or toSec is negative or invalid", () => {
    const result = parseMotionSpec({
      assertions: [
        { kind: "visibleDuring", selector: "#limit", fromSec: -1, toSec: 3 },
        { kind: "visibleDuring", selector: "#limit", fromSec: 1, toSec: -2 },
        { kind: "visibleDuring", selector: "" },
      ],
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.errors).toHaveLength(3);
      expect(result.errors[0]).toContain("fromSec");
      expect(result.errors[1]).toContain("toSec");
      expect(result.errors[2]).toContain("selector");
    }
  });
});

describe("findMotionSpec", () => {
  it("pairs a nested HTML file with its own sidecar, even with a dotted name", () => {
    const dir = tempDir("motion-entry-");
    const entry = "compositions/scene.9x16.HTM";
    const sidecar = join(dir, "compositions/scene.9x16.motion.json");
    mkdirSync(join(dir, "compositions"));
    writeFileSync(join(dir, entry), "<div></div>");
    writeFileSync(join(dir, "index.motion.json"), "{}");
    expect(findMotionSpec(dir, entry)).toBeNull();
    writeFileSync(sidecar, "{}");
    expect(findMotionSpec(dir, entry)).toBe(sidecar);
    expect(findIgnoredMotionSpecs(dir, { selected: sidecar })).toEqual([]);
    expect(findMotionSpec(dir)).toBe(join(dir, "index.motion.json"));
  });

  it("returns null when no sidecar is present", () => {
    const dir = tempDir("motion-none-");
    writeFileSync(join(dir, "main.html"), "<div></div>");
    expect(findMotionSpec(dir)).toBeNull();
  });

  it("finds the single sidecar", () => {
    const dir = tempDir("motion-one-");
    writeFileSync(join(dir, "anything.motion.json"), "{}");
    expect(findMotionSpec(dir)).toBe(join(dir, "anything.motion.json"));
  });

  it("prefers the sidecar matching a composition html basename", () => {
    const dir = tempDir("motion-many-");
    writeFileSync(join(dir, "aaa.motion.json"), "{}");
    writeFileSync(join(dir, "main.motion.json"), "{}");
    writeFileSync(join(dir, "main.html"), "<div></div>");
    expect(findMotionSpec(dir)).toBe(join(dir, "main.motion.json"));
  });

  it("throws when multiple sidecars each match a different composition", () => {
    const dir = tempDir("motion-ambig-");
    writeFileSync(join(dir, "hero.motion.json"), "{}");
    writeFileSync(join(dir, "landing.motion.json"), "{}");
    writeFileSync(join(dir, "hero.html"), "<div></div>");
    writeFileSync(join(dir, "landing.html"), "<div></div>");
    expect(() => findMotionSpec(dir)).toThrow("ambiguous motion sidecars");
  });
});

describe("readMotionSpec", () => {
  it("returns error for a nonexistent file", () => {
    const result = readMotionSpec("/tmp/__nonexistent_motion_spec__.json");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors[0]).toContain("could not read");
  });

  it("reads a spec saved with a UTF-8 BOM", () => {
    const dir = tempDir("motion-bom-");
    const path = join(dir, "bom.motion.json");
    writeFileSync(path, `\uFEFF{"version":1}`);
    const result = readMotionSpec(path);
    expect((result.ok ? [] : result.errors).join()).not.toContain("could not read");
  });

  it("returns error for a file with invalid JSON", () => {
    const dir = tempDir("motion-bad-");
    const path = join(dir, "bad.motion.json");
    writeFileSync(path, "not json {{");
    const result = readMotionSpec(path);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors[0]).toContain("could not read");
  });

  it("returns error for a file with a valid JSON but invalid spec", () => {
    const dir = tempDir("motion-invalid-");
    const path = join(dir, "invalid.motion.json");
    writeFileSync(path, JSON.stringify({ assertions: [] }));
    const result = readMotionSpec(path);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.errors[0]).toContain("no assertions");
  });

  it("parses a valid sidecar file", () => {
    const dir = tempDir("motion-valid-");
    const path = join(dir, "main.motion.json");
    writeFileSync(
      path,
      JSON.stringify({ assertions: [{ kind: "staysInFrame", selector: ".card" }] }),
    );
    const result = readMotionSpec(path);
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.spec.assertions).toHaveLength(1);
  });
});
