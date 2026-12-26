import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { expect, it } from "vitest";

it("draws the devices before the paused timeline becomes available at time zero", async () => {
  const html = readFileSync(
    new URL(
      "../../../../registry/blocks/vfx-iphone-device/vfx-iphone-device.html",
      import.meta.url,
    ),
    "utf8",
  );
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
