import { beforeEach, expect, it, vi } from "vitest";
import type { Bound } from "./layoutBounds.js";

const view = vi.hoisted(() => ({
  t: 0,
  css: new Map<string, string[]>(),
  scene: (_root: string, _t: number, _css: string[]): Bound[] => [],
}));

vi.mock("../capture/captureCompositionFrame.js", () => ({
  AUDIT_SEEK_OPTIONS: {},
  openSettledCompositionPage: vi.fn(async () => ({
    browser: { close: async () => undefined },
    renderReadyTimedOut: false,
    page: {
      // No args: the frame; (mark, root, rules): the effect's CSS; (root): its words now.
      evaluate: async (_fn: unknown, ...args: unknown[]) => {
        if (!args.length) return { width: 1000, height: 1000 };
        const root = String(args.length === 3 ? args[1] : args[0]);
        const rules = args[2];
        if (Array.isArray(rules)) return void view.css.set(root, rules.map(String));
        return view.scene(root, view.t, view.css.get(root) ?? []);
      },
    },
  })),
  seekCompositionTimeline: vi.fn(async (_page: unknown, t: number) => {
    view.t = t;
  }),
}));
vi.mock("../utils/bundleWithLocalizedFonts.js", () => ({
  bundleWithLocalizedFonts: vi.fn(async () => "<html></html>"),
}));
vi.mock("../utils/staticProjectServer.js", () => ({
  serveStaticProjectHtml: vi.fn(async () => ({
    url: "http://127.0.0.1:1",
    close: async () => undefined,
  })),
}));
vi.mock("./layoutCheck.js", () => ({ momentsOf: () => [1] }));

const { fixedBounds } = await import("./layoutBounds.js");

const rootOf = (id: string) => `[data-composition-id="auto-${id}"]`;
const line = (selector: string, text: string, left: number): Bound => {
  const words = { left, top: 100, right: left + 200, bottom: 170 };
  return { selector, text, font: 40, words, box: null, block: selector, blockRect: words };
};

beforeEach(() => {
  view.t = 0;
  view.css.clear();
});

it("judges words past the frame only at rest: words flying in are left as made", async () => {
  view.scene = (_root, t) => [line("#a", "FLY", t < 1.05 ? -300 : -150)];
  const flying = await fixedBounds("/project", [{ id: "p1", start: 0, end: 2 }]);
  expect(flying.rules.has("p1")).toBe(false);
  expect(flying.out.has("p1")).toBe(false);

  view.scene = (_root, _t, css) => [line("#a", "REST", css.length ? 50 : -300)];
  const resting = await fixedBounds("/project", [{ id: "p2", start: 0, end: 2 }]);
  expect(resting.rules.get("p2")?.join("\n")).toContain("translate");
  expect(resting.out.has("p2")).toBe(false);
});

it("takes back a move into the frame that puts words over other words", async () => {
  view.scene = (_root, _t, css) => [
    line("#a", "A", css.some((rule) => rule.includes("translate")) ? 50 : -300),
    line("#b", "B", 50),
  ];
  const bounded = await fixedBounds("/project", [{ id: "p3", start: 0, end: 2 }]);
  expect(bounded.crowded.has("p3")).toBe(true);
  expect(bounded.rules.has("p3")).toBe(false);
  expect(view.css.get(rootOf("p3"))).toEqual([]);
  expect(bounded.out.get("p3")).toEqual({ text: "A", px: 300 });
});

it("takes back a move into the frame that puts words over another effect's on screen then", async () => {
  view.scene = (root, _t, css) =>
    root === rootOf("p1")
      ? [line("#a", "A", css.some((rule) => rule.includes("translate")) ? 50 : -300)]
      : [line("#b", "B", 50)];
  const bounded = await fixedBounds("/project", [
    { id: "p1", start: 0, end: 2 },
    { id: "p2", start: 0, end: 2 },
  ]);
  expect(bounded.crowded.get("p1")).toBe('"A" over "B"');
  expect(bounded.rules.has("p1")).toBe(false);
});

it("keeps that move when the other effect is not on screen at the moment judged", async () => {
  view.scene = (root, _t, css) =>
    root === rootOf("p1")
      ? [line("#a", "A", css.some((rule) => rule.includes("translate")) ? 50 : -300)]
      : [line("#b", "B", 50)];
  const bounded = await fixedBounds("/project", [
    { id: "p1", start: 0, end: 2 },
    { id: "p2", start: 5, end: 6 },
  ]);
  expect(bounded.crowded.has("p1")).toBe(false);
  expect(bounded.rules.get("p1")?.join("\n")).toContain("translate");
});
