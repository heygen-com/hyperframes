export const HF_PAGE_PROGRESS_BINDING = "__hfPageProgress";

export function reportPageProgress(): void {
  try {
    const report: unknown = Reflect.get(globalThis, HF_PAGE_PROGRESS_BINDING);
    if (typeof report === "function") report("");
  } catch {
    // Reporting is best-effort: a host's callback must never fail a draw that already completed.
  }
}
