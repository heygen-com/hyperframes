import { describe, expect, it } from "vitest";
import { COMPOSITION, TARGET } from "./grid.mjs";
import { ROUTES } from "./sequences.mjs";

// Matches `px` placement on root (`left: 560px; top: 300px; translate: 40px 30px;`) at a compact zoom-50 preview.
const START_COMP = { x: 600, y: 330 };

function finalPoint(steps) {
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    if (Array.isArray(steps[i])) return steps[i];
  }
  throw new Error("route produced no coordinate point");
}

function landedTargetBox(routeName, scale) {
  const origin = [200, 120];
  const v = {
    x0: origin[0],
    y0: origin[1],
    x1: origin[0] + COMPOSITION.width * scale,
    y1: origin[1] + COMPOSITION.height * scale,
    edge: origin[0] + COMPOSITION.width * scale,
  };
  const press = [
    origin[0] + (START_COMP.x + TARGET.width / 2) * scale,
    origin[1] + (START_COMP.y + TARGET.height / 2) * scale,
  ];
  const end = finalPoint(ROUTES[routeName](press, v));
  const dxComp = (end[0] - press[0]) / scale;
  const dyComp = (end[1] - press[1]) / scale;
  const left = START_COMP.x + dxComp;
  const top = START_COMP.y + dyComp;
  return { left, top, right: left + TARGET.width, bottom: top + TARGET.height };
}

describe("edit-accuracy drag routes", () => {
  const names = Object.keys(ROUTES);

  it.each(names)(
    "keeps %s inside the 1920x1080 render canvas even when a taller player bar shrinks zoom-50 scale",
    (name) => {
      for (const scale of [0.35, 0.15]) {
        const box = landedTargetBox(name, scale);
        expect(box.left).toBeGreaterThanOrEqual(0);
        expect(box.top).toBeGreaterThanOrEqual(0);
        expect(box.right).toBeLessThanOrEqual(COMPOSITION.width);
        expect(box.bottom).toBeLessThanOrEqual(COMPOSITION.height);
      }
    },
  );

  it("keeps the full (180, 90) screen-px move on pause and stray at zoom 100", () => {
    const v = { x0: 100, y0: 100, x1: 900, y1: 600, edge: 900 };
    const press = [300, 250];
    expect(finalPoint(ROUTES.pause(press, v))).toEqual([480, 340]);
    expect(finalPoint(ROUTES.stray(press, v))).toEqual([480, 340]);
  });
});
