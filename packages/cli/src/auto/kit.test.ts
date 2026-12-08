import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  borrowedOf,
  type Channel,
  chooseKit,
  type Component,
  fitting,
  kitLibrary,
  kitOf,
  kitTag,
  kitText,
  MOST_BORROWED,
  pairOf,
} from "./kit.js";
import { Refused } from "./refused.js";

const root = mkdtempSync(join(tmpdir(), "kit-"));

function component(id: string, kind: string, extra: Partial<Component> = {}): Component {
  const folder = join(root, "packs", id);
  mkdirSync(join(folder, "template"), { recursive: true });
  writeFileSync(join(folder, "effect.json"), JSON.stringify({ id, name: id, why: `why ${id}` }));
  writeFileSync(join(folder, "SKILL.md"), `# ${id}`);
  writeFileSync(join(folder, "template", "index.html"), '<video data-footage-slot="main"></video>');
  return {
    id,
    folder,
    kind,
    name: id,
    shows: `shows ${id}`,
    needs: [],
    aspect: ["9:16"],
    running: false,
    ...extra,
  };
}

function channel(id: string, count: number, selectable = true): Channel {
  return {
    id,
    name: id.toUpperCase(),
    videos: 5,
    selectable,
    tags: ["talk"],
    looks: [`${id} look`],
    style: null,
    components: Array.from({ length: count }, (_, k) =>
      component(`${id}-${k}`, k % 2 ? "cover" : "caption"),
    ),
  };
}

describe("a run's channel kit", () => {
  it("refuses a pair that is not two offered channels", () => {
    expect(pairOf({ main: "a", aux: "b", why: "w" }, ["a", "b"])).toEqual({
      main: "a",
      aux: "b",
      why: "w",
    });
    expect(() => pairOf({ main: "a", aux: "a" }, ["a", "b"])).toThrow(Refused);
    expect(() => pairOf({ main: "a", aux: "z" }, ["a", "b"])).toThrow(Refused);
  });

  it("borrows only components that exist, each once, never more than the most", () => {
    const ids = Array.from({ length: MOST_BORROWED + 2 }, (_, k) => `x${k}`);
    const others = ids.map((id) => component(id, "content"));
    const named = { borrow: ["x0", "x0", "nope", ...ids].map((id) => ({ id, line: `for ${id}` })) };
    const lent = borrowedOf(named, others);
    expect(lent.map((one) => one.id)).toEqual(ids.slice(0, MOST_BORROWED));
  });

  it("keeps a channel's running captions out of what a clip can use", () => {
    const one = channel("r", 2);
    one.components.push(component("r-running", "caption", { running: true }));
    expect(fitting(one, "9:16", true).map((c) => c.id)).toEqual(["r-0", "r-1"]);
  });

  it("offers a clip only the components of its shape, and those that need no speech when it has none", () => {
    const one = channel("s", 2);
    one.components[0] = { ...one.components[0]!, needs: ["speech"] };
    one.components[1] = { ...one.components[1]!, aspect: ["1:1"] };
    expect(fitting(one, "9:16", true).map((c) => c.id)).toEqual(["s-0"]);
    expect(fitting(one, "9:16", false)).toEqual([]);
  });

  it("lays out the two channels and what was borrowed as a library that says whose each effect is", async () => {
    const channels = [channel("a", 9), channel("b", 9), channel("c", 9), channel("thin", 3, false)];
    const asked: string[] = [];
    const chosen = await chooseKit(
      channels,
      { shape: "9:16", speech: true },
      [{ text: "hello", start: 0, end: 1 }],
      async (label, _question, read) => {
        asked.push(label);
        return read(
          label === "kit"
            ? { main: "b", aux: "a", why: "b shows it" }
            : {
                borrow: [
                  { id: "c-1", line: "hello" },
                  { id: "thin-1", line: "hello" },
                  { id: "c-3", line: "x" },
                ],
              },
        );
      },
    );
    expect(asked).toEqual(["kit", "borrow"]);
    // At most two are borrowed, the first two named.
    expect(chosen.kit.borrowed.map((one) => one.id)).toEqual(["c-1", "thin-1"]);
    expect(chosen.components).toHaveLength(9 + 9 + 2);

    const base = join(root, "base");
    mkdirSync(join(base, "styles", "captions", "fonts"), { recursive: true });
    writeFileSync(join(base, "styles", "styles.json"), "[]");
    const library = kitLibrary(base, chosen, join(root, "project", ".hyperframes", "effects-kit"));
    const kit = kitOf(library)!;
    expect(kit.main.id).toBe("b");
    expect(kitTag(kit, "b-0")).toBe(" [main]");
    expect(kitTag(kit, "a-0")).toBe(" [second]");
    expect(kitTag(kit, "c-1")).toBe(" [borrowed]");
    expect(kit.kinds["b-1"]).toMatch(/^takeovers/);
    expect(kitText(kit)).toContain('c-1 for "hello"');
    expect(JSON.parse(readFileSync(join(library, "b-0", "effect.json"), "utf8")).what).toBe(
      "shows b-0",
    );
    // A second layout replaces the first; a folder that is not a kit library is refused untouched.
    expect(kitLibrary(base, chosen, library)).toBe(library);
    expect(() => kitLibrary(base, chosen, base)).toThrow(Refused);
    expect(kitOf(base)).toBeNull();
    expect(kitText(null)).toBe("");
  });

  it("lays out the main channel's caption video as the kit's style preset", async () => {
    const pack = join(root, "packs", "scrubs");
    const run = component("scrubs-stack", "caption", {
      folder: join(pack, "scrubs-stack"),
      pack: "scrubs",
    });
    mkdirSync(run.folder, { recursive: true });
    writeFileSync(join(run.folder, "effect.json"), JSON.stringify({ id: run.id, name: run.id }));
    writeFileSync(join(pack, "preset.json"), JSON.stringify({ id: "scrubs", effects: [] }));
    const main = { ...channel("m", 9), components: [run, ...channel("m", 9).components] };
    const chosen = await chooseKit(
      [main, channel("n", 9)],
      { shape: "9:16", speech: true },
      [{ text: "hello", start: 0, end: 1 }],
      async (label, _question, read) =>
        read(
          label === "kit" ? { main: "m", aux: "n", captions: "scrubs", why: "m" } : { borrow: [] },
        ),
    );
    expect(chosen.captions).toEqual({ id: "scrubs", folder: pack });
    const base = join(root, "base-captions");
    mkdirSync(join(base, "styles"), { recursive: true });
    writeFileSync(join(base, "styles", "styles.json"), "[]");
    const library = kitLibrary(base, chosen, join(root, "project-captions", "effects-kit"));
    expect(
      JSON.parse(readFileSync(join(library, "presets", "scrubs", "preset.json"), "utf8")).id,
    ).toBe("scrubs");
  });

  it("goes on with nothing borrowed when the borrow call fails", async () => {
    const chosen = await chooseKit(
      [channel("a", 9), channel("b", 9)],
      { shape: "9:16", speech: true },
      [],
      async (label, _question, read) => {
        if (label === "borrow") throw new Error("late");
        return read({ main: "a", aux: "b", why: "" });
      },
    );
    expect(chosen.kit.borrowed).toEqual([]);
  });
});
