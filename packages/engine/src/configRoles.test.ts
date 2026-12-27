import { describe, expect, it } from "vitest";
import { resolveConfig } from "./config.js";
import {
  capturePlanOf,
  ENGINE_CONFIG_ROLES,
  isKeyedSetting,
  withCapturePlan,
} from "./configRoles.js";

const byRole = (role: string) =>
  Object.entries(ENGINE_CONFIG_ROLES)
    .filter(([, r]) => r === role)
    .map(([key]) => key)
    .sort();

describe("engine setting roles", () => {
  it("puts exactly the capture settings in a capture plan", () => {
    expect(Object.keys(capturePlanOf(resolveConfig())).sort()).toEqual(byRole("capture"));
  });

  it("applies every capture setting, unset ones too, and keeps the worker's machine and host settings", () => {
    const controller = { ...resolveConfig(), staticFrameDedup: false, vp9CpuUsed: undefined };
    const worker = {
      ...resolveConfig(),
      staticFrameDedup: true,
      vp9CpuUsed: 4,
      chromePath: "/worker/chrome",
      concurrency: 9,
    };
    const sent = JSON.parse(JSON.stringify(capturePlanOf(controller)));
    const chunk = withCapturePlan(worker, sent);
    expect([chunk.staticFrameDedup, chunk.vp9CpuUsed]).toEqual([false, undefined]);
    expect([chunk.chromePath, chunk.concurrency]).toEqual(["/worker/chrome", 9]);
  });

  it("keys capture and machine settings and any setting without a role, never a host one", () => {
    expect(byRole("host").filter(isKeyedSetting)).toEqual([]);
    expect([...byRole("capture"), ...byRole("machine")].every(isKeyedSetting)).toBe(true);
    expect(isKeyedSetting("aSettingACallerAdded")).toBe(true);
  });
});
