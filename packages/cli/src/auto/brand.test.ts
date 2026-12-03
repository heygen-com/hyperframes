import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  brandFaces,
  brandOf,
  brandSpecOf,
  kitIn,
  ownStyle,
  withBrandFaces,
  withLogo,
} from "./brand.js";
import type { Style } from "./plan.js";

let project = "";
beforeEach(() => {
  project = mkdtempSync(join(tmpdir(), "hf-brand-"));
});
afterEach(() => rmSync(project, { recursive: true, force: true }));

const style = (id: string, accent: string): Style => ({
  id,
  look: `${id} look`,
  fonts: ["Inter"],
  colours: { words: "#ffffff", accent, paper: "#f6f5f1", ink: "#17191f" },
  motion: `${id} motion`,
  captions: {
    lead: { font: "Inter", weight: 600, size: 56 },
    key: { font: "Inter", weight: 900, size: 100, colour: "accent" },
  },
  faces: [
    ["Inter", 600, "normal", "Inter-600.woff2"],
    ["Inter", 900, "normal", "Inter-900.woff2"],
  ],
});
const styles = [style("clean", "#ffd23f"), style("bold", "#e11d48")];

const spec = {
  name: "Acme",
  colors: [{ hex: "#E0245E", role: "primary" }],
  fonts: [
    { family: "Acme Display", hosted_url: "https://cdn.example/f/Display-Bold.woff2" },
    { family: "Acme Sans", hosted_url: "https://cdn.example/f/sans.ttf" },
    { family: "Gone", hosted_url: "https://cdn.example/f/gone.woff2" },
  ],
  marks: [
    { kind: "favicon", asset_path: "x/favicon.png" },
    { kind: "symbol", asset_path: "x/mark.svg" },
  ],
};

function kitFiles(id: string, names: string[]): string {
  const folder = join(project, "assets", "brand-kit", id);
  for (const name of names) {
    mkdirSync(join(folder, name, ".."), { recursive: true });
    writeFileSync(join(folder, name), "x");
  }
  return folder;
}

const writeKit = (kit: unknown) => {
  mkdirSync(join(project, ".hyperframes"), { recursive: true });
  writeFileSync(join(project, ".hyperframes", "brand-kit.json"), JSON.stringify(kit));
};

describe("kitIn", () => {
  it("is null without a kit, and the id alone when the host wrote only that", () => {
    expect(kitIn(project)).toBeNull();
    writeKit({ brand_kit_id: "k1" });
    expect(kitIn(project)).toEqual({ id: "k1", spec: null });
  });

  it("takes the spec the host wrote beside the id, leaving out what says nothing of style", () => {
    writeKit({ brand_kit_id: "k1", spec: { ...spec, components: [{ big: true }] } });
    expect(kitIn(project)).toEqual({ id: "k1", spec });
    writeKit({ brand_kit_id: "k1", doc: { spec } });
    expect(kitIn(project)?.spec).toEqual(spec);
    writeKit({ brand_kit_id: "../k1", spec });
    expect(kitIn(project)).toBeNull();
  });
});

describe("brandSpecOf", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("reads the kit from the host's gateway with its key, never a login, and takes no kit from a refusal", async () => {
    vi.stubEnv("HEYGEN_API_URL", "http://127.0.0.1:4599");
    vi.stubEnv("HEYGEN_API_KEY", "host-key");
    vi.stubEnv("HF_AUTO_API_URL", "");
    vi.stubEnv("HEYGEN_ACCESS_TOKEN", "");
    const asked: { url: string; headers: Headers }[] = [];
    let status = 200;
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      asked.push({ url, headers: new Headers(init.headers) });
      return new Response(JSON.stringify({ doc: { spec: { ...spec, audio: [1] } } }), { status });
    });
    expect(await brandSpecOf("k1")).toEqual(spec);
    expect(asked[0]?.url).toBe("http://127.0.0.1:4599/v1/brand-kits/k1");
    expect(asked[0]?.headers.get("x-api-key")).toBe("host-key");
    expect(asked[0]?.headers.get("authorization")).toBeNull();
    status = 401;
    expect(await brandSpecOf("k1")).toBeNull();
  });
});

describe("brandOf", () => {
  it("finds the fonts and the logo among the files the host copied, by their names", () => {
    const folder = kitFiles("k1", [
      "fonts/Display-Bold.woff2",
      "fonts/acme-sans.ttf",
      "logos/favicon.png",
      "logos/mark.svg",
    ]);
    const brand = brandOf(project, "k1", spec);
    expect([...brand.fonts]).toEqual([
      ["Acme Display", join(folder, "fonts/Display-Bold.woff2")],
      ["Acme Sans", join(folder, "fonts/acme-sans.ttf")],
    ]);
    expect(brand.logo).toBe(join(folder, "logos/mark.svg"));
  });
});

describe("ownStyle", () => {
  const brand = () => {
    kitFiles("k1", ["Display-Bold.woff2", "sans.ttf"]);
    return brandOf(project, "k1", spec);
  };

  it("takes the plan's colours and the brand's fonts it has files for, and the rest from the nearest style", () => {
    const own = ownStyle(
      {
        look: "Acme look",
        fonts: ["Acme Display", "Acme Sans", "Gone"],
        colours: { words: "#FFFFFF", accent: "#e0245e", paper: "nope", ink: "#111111" },
        captions: { lead: { font: "Acme Sans", weight: 500 }, key: { font: "Gone", size: 90 } },
      },
      brand(),
      styles,
    );
    expect(own?.motion).toBe("bold motion");
    expect(own?.look).toBe("Acme look");
    expect(own?.fonts).toEqual(["Acme Display", "Acme Sans"]);
    expect(own?.colours).toEqual({
      words: "#ffffff",
      accent: "#e0245e",
      paper: "#f6f5f1",
      ink: "#111111",
    });
    expect(own?.captions.lead).toEqual({ font: "Acme Sans", weight: 500, size: 56 });
    expect(own?.captions.key).toEqual({ font: "Inter", weight: 900, size: 90, colour: "accent" });
    expect(own?.faces).toEqual([
      ["Acme Sans", 500, "normal", join(project, "assets/brand-kit/k1/sans.ttf")],
      ["Inter", 900, "normal", "Inter-900.woff2"],
    ]);
  });

  it("is the nearest base style when the plan gave no object", () => {
    expect(ownStyle("clean", brand(), styles)?.id).toBe("bold");
  });
});

describe("effect pages", () => {
  it("declare the brand's fonts from the effect's folder, and only the closing image value takes the logo", () => {
    const folder = kitFiles("k1", ["Display-Bold.woff2", "mark.svg"]);
    const brand = brandOf(project, "k1", spec);
    expect(brandFaces(brand)).toBe(
      '@font-face { font-family: "Acme Display"; src: url("brand-fonts/Display-Bold.woff2") format("woff2"); font-display: block; }',
    );
    expect(withBrandFaces("<head></head>", "x")).toBe("<head><style>\nx\n</style>\n</head>");
    expect(brand.logo).toBe(join(folder, "mark.svg"));
    const meta = { params: { logo: { type: "image" }, photo: { type: "image" } } };
    expect(withLogo({}, meta, brand)).toEqual({ logo: "assets/brand-logo.svg" });
    expect(withLogo({}, { params: { photo: { type: "image" } } }, brand)).toEqual({});
    expect(withLogo({}, undefined, brand)).toEqual({});
  });
});
