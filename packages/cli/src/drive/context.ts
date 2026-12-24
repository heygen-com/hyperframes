import { setTimeout as sleep } from "node:timers/promises";
import { createDriveApi, type DriveApi } from "./api.js";
import { driveStateDir } from "./paths.js";
import { createBindingStore, type BindingStore } from "./sync/binding.js";
import type { Clock } from "./sync/types.js";

export interface DriveContext {
  backend: string;
  account: string;
  store: BindingStore;
  apiFor(projectId: string, spaceId?: string): DriveApi;
  fetchImpl: typeof fetch;
  wait: (ms: number) => Promise<void>;
  clock: Clock;
  now: () => Date;
}

const systemClock: Clock = {
  now: () => Date.now(),
  every(run, ms) {
    const timer = setInterval(run, ms);
    timer.unref();
    return () => clearInterval(timer);
  },
  after(run, ms) {
    const timer = setTimeout(run, ms);
    timer.unref();
    return () => clearTimeout(timer);
  },
};

export function createDriveContext(identity: { backend: string; account: string }): DriveContext {
  return {
    ...identity,
    store: createBindingStore(driveStateDir()),
    apiFor: (projectId, spaceId) => createDriveApi({ projectId, spaceId }),
    fetchImpl: fetch,
    wait: (ms) => sleep(ms),
    clock: systemClock,
    now: () => new Date(),
  };
}
