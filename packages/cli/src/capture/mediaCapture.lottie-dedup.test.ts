import AdmZip from "adm-zip";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { saveLottieAnimations } from "./mediaCapture.js";
import { publicRequest } from "@hyperframes/engine/public-network";

vi.mock("@hyperframes/engine/public-network", () => ({ publicRequest: vi.fn() }));

function iconAnimation(color: number[]) {
  return {
    v: "5.12.2",
    fr: 30,
    ip: 0,
    op: 60,
    w: 80,
    h: 80,
    nm: "Icon",
    ddd: 0,
    assets: [],
    layers: [
      {
        ddd: 0,
        ind: 1,
        ty: 4,
        nm: "Icon",
        sr: 1,
        ks: {
          o: { a: 0, k: 100 },
          r: { a: 0, k: 0 },
          p: { a: 0, k: [40, 40, 0] },
          a: { a: 0, k: [0, 0, 0] },
          s: { a: 0, k: [100, 100, 100] },
        },
        shapes: [
          { ty: "rc", d: 1, s: { a: 0, k: [60, 60] }, p: { a: 0, k: [0, 0] }, r: { a: 0, k: 8 } },
          { ty: "fl", c: { a: 0, k: color }, o: { a: 0, k: 100 }, r: 1 },
        ],
        ip: 0,
        op: 60,
        st: 0,
        bm: 0,
      },
    ],
  };
}

afterEach(() => vi.mocked(publicRequest).mockReset());

describe("Lottie content deduplication", () => {
  it.each(["intercepted", "json", "archive"])(
    "keeps color variants and deduplicates exact copies from %s discovery",
    async (mode) => {
      const dir = mkdtempSync(join(tmpdir(), "hf-lottie-dedup-"));
      const icons = [iconAnimation([1, 0, 0, 1]), iconAnimation([0, 0, 1, 1])];
      const sources = icons.map((icon) => JSON.stringify(icon));
      expect(sources[0]?.slice(0, 200)).toBe(sources[1]?.slice(0, 200));
      const extension = mode === "archive" ? "lottie" : "json";
      const urls = [0, 1, 0].map((index, n) => `https://icons.example/${index}-${n}.${extension}`);
      vi.mocked(publicRequest).mockImplementation(async (url: string | URL) => {
        const source = sources[String(url).includes("/1-") ? 1 : 0] ?? "";
        if (mode !== "archive") return new Response(source);
        const zip = new AdmZip();
        zip.addFile("a/icon.json", Buffer.from(source));
        return new Response(new Uint8Array(zip.toBuffer()));
      });

      try {
        const discovered = urls.map((url, n) => ({
          url,
          ...(mode === "intercepted" ? { data: icons[n === 1 ? 1 : 0] } : {}),
        }));
        expect(await saveLottieAnimations(discovered, dir, dir)).toBe(2);
        expect(readdirSync(dir).sort()).toEqual(["animation-0.json", "animation-1.json"]);
        for (let n = 0; n < sources.length; n++) {
          expect(readFileSync(join(dir, `animation-${n}.json`), "utf8")).toBe(sources[n]);
        }
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it.each(["intercepted", "json", "archive"])(
    "saves plain keyframe data with embedded assets only from %s discovery",
    async (mode) => {
      const dir = mkdtempSync(join(tmpdir(), "hf-lottie-plain-"));
      const embedded = "data:image/png;base64,iVBORw0KGgo=";
      const icon = {
        ...iconAnimation([1, 0, 0, 1]),
        assets: [
          { id: "image_0", w: 8, h: 8, u: "https://cdn.example/img/", p: "a.png", e: 0 },
          { id: "image_1", w: 8, h: 8, u: "", p: embedded, e: 1 },
        ],
        fonts: {
          list: [{ fName: "A", fFamily: "A", fPath: "https://cdn.example/a.css", origin: 1 }],
        },
      };
      const layer = icon.layers[0]!;
      Object.assign(layer.ks.r, { x: "var $bm_rt; $bm_rt = time * 360;" });
      const source = JSON.stringify(icon);
      vi.mocked(publicRequest).mockImplementation(async () => {
        if (mode !== "archive") return new Response(source);
        const zip = new AdmZip();
        zip.addFile("a/icon.json", Buffer.from(source));
        return new Response(new Uint8Array(zip.toBuffer()));
      });

      try {
        const url = `https://icons.example/icon.${mode === "archive" ? "lottie" : "json"}`;
        const discovered = [{ url, ...(mode === "intercepted" ? { data: icon } : {}) }];
        expect(await saveLottieAnimations(discovered, dir, dir)).toBe(1);
        const text = readFileSync(join(dir, "animation-0.json"), "utf8");
        expect(text).not.toContain("$bm_rt");
        expect(text).not.toContain("cdn.example");
        const saved = JSON.parse(text);
        expect(saved.assets).toEqual([
          { id: "image_0", w: 8, h: 8, u: "", p: "", e: 1 },
          { id: "image_1", w: 8, h: 8, u: "", p: embedded, e: 1 },
        ]);
        expect(saved.fonts.list[0]).toEqual({ fName: "A", fFamily: "A", fPath: "", origin: 1 });
        expect(saved.layers[0].ks.r).toEqual({ a: 0, k: 0 });
        expect(saved.layers[0].shapes).toEqual(layer.shapes);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
  it("counts two animations that differ only in what is dropped as one", async () => {
    const dir = mkdtempSync(join(tmpdir(), "hf-lottie-plain-"));
    const twin = (expression: string) => {
      const icon = iconAnimation([1, 0, 0, 1]);
      Object.assign(icon.layers[0]!.ks.r, { x: expression });
      return icon;
    };
    try {
      const discovered = ["time", "time * 2"].map((x, n) => ({
        url: `https://icons.example/${n}.json`,
        data: twin(x),
      }));
      expect(await saveLottieAnimations(discovered, dir, dir)).toBe(1);
      expect(readdirSync(dir)).toEqual(["animation-0.json"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
