/** The binding a render's page-busy watchdog adds; a call means a step of the page's script finished. */
export const HF_PAGE_PROGRESS_BINDING = "__hfPageProgress";

/** Tells the render that the page is working, not stuck; a no-op where no watchdog listens (preview). */
export function reportPageProgress(): void {
  const report: unknown = Reflect.get(window, HF_PAGE_PROGRESS_BINDING);
  if (typeof report === "function") report("");
}
