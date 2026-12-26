import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { expect, it } from "vitest";

const html = readFileSync(
  new URL("../../../../registry/blocks/vfx-iphone-device/vfx-iphone-device.html", import.meta.url),
  "utf8",
);

it("draws the devices before the paused timeline becomes available at time zero", async () => {
  // Exercise the model-load handoff without downloading Three.js or running WebGL.
  const ready = html.match(/function onReady\(\) \{[\s\S]*?\n      \}/)?.[0];
  if (!ready) throw new Error("Missing device model handoff");
  const events: string[] = [];
  await new Promise<void>((resolve) => {
    runInNewContext(ready + "\nonReady()", {
      capPhoneCvs: {},
      capLapCvs: {},
      waitForPaint: () => Promise.resolve(),
      captureScreens: () => {},
      render: () => events.push("draw"),
      tl: {},
      window: {
        __timelines: {
          set "devices-canvas"(_timeline: unknown) {
            events.push("publish");
            resolve();
          },
        },
      },
    });
  });
  expect(events).toEqual(["draw", "publish"]);
});

it.each([
  ["iphone", "macbook"],
  ["macbook", "iphone"],
])("shows the %s when the %s load fails", (working, missing) => {
  const loads = html.slice(
    html.indexOf("function alignScreenToMinusZ"),
    html.indexOf("function waitForPaint"),
  );
  const events: string[] = [];
  const model = {
    scale: { setScalar() {} },
    position: { sub() {} },
    traverse() {},
    getObjectByName() {},
  };
  runInNewContext(loads, {
    ready: 0,
    loader: {
      load(
        path: string,
        success: (file: unknown) => void,
        _progress: unknown,
        failure?: (error: Error) => void,
      ) {
        if (path === "models/" + missing + ".glb") failure?.(new Error("missing model"));
        else success({ scene: model });
      },
    },
    THREE: {
      Vector3: class {},
      Box3: class {
        setFromObject() {
          return this;
        }
        getSize() {
          return { x: 1, y: 1, z: 1 };
        }
        getCenter() {
          return {};
        }
      },
    },
    scene: { add() {} },
    glassLens: {},
    phoneGrp: { add: () => events.push("iphone") },
    lapGrp: { add: () => events.push("macbook") },
    console: { error: (message: string) => events.push(message) },
    onReady: () => events.push("ready"),
  });
  expect(events.pop()).toBe("ready");
  expect(events).toContain(working);
  expect(events).toContainEqual(expect.stringContaining(missing + ".glb"));
});

it.each(["phoneGrp", "lapGrp"])("keeps a lone %s in view during the handoff", (working) => {
  const placement = html.slice(
    html.indexOf("phoneGrp.position.set("),
    html.indexOf("turntable.rotation.y ="),
  );
  const positions = new Map<string, number>();
  const group = (name: string) => ({
    children: working === name ? [{}] : [],
    position: { set: (x: number) => positions.set(name, x) },
    rotation: { set() {} },
  });
  runInNewContext(placement, {
    phoneGrp: group("phoneGrp"),
    lapGrp: group("lapGrp"),
    S: { phX: -6, lpX: 10 },
    d: 0,
  });
  expect(positions.get(working)).toBe(0);
});
