import { expect, it, vi } from "vitest";
import { EXPORT_HELD_BY_EDIT, exportOnceSaved } from "./exportOnceSaved";

it("an export held back by an unsaved edit says so and never starts", async () => {
  const showToast = vi.fn();
  const start = vi.fn(async () => {});
  await exportOnceSaved(() => Promise.reject(new Error("disk full")), showToast, start);
  expect(start).not.toHaveBeenCalled();
  expect(showToast).toHaveBeenCalledExactlyOnceWith(EXPORT_HELD_BY_EDIT, "error");

  await exportOnceSaved(() => Promise.resolve(), showToast, start);
  expect(start).toHaveBeenCalledOnce();
  expect(showToast).toHaveBeenCalledOnce();
});
