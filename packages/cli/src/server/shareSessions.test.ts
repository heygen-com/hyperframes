import { expect, it, vi } from "vitest";
import type { ShareService } from "../share/service.js";
import { createShareSessions } from "./shareSessions.js";

it("keeps a newer start when an older one fails after a reset", async () => {
  let failFirst = (_error: Error) => {};
  const service = {} as ShareService;
  const create = vi
    .fn<() => Promise<ShareService>>()
    .mockImplementationOnce(() => new Promise((_, reject) => (failFirst = reject)))
    .mockResolvedValue(service);
  const sessions = createShareSessions(create);
  const session = sessions.get(sessions.open())!;

  const first = session.get();
  session.reset();
  const second = session.get();
  failFirst(new Error("connection reset"));

  await expect(first).rejects.toThrow("connection reset");
  expect(session.get()).toBe(second);
  expect(await second).toBe(service);
  expect(create).toHaveBeenCalledTimes(2);
});
