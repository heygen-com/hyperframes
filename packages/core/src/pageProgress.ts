export const HF_PAGE_PROGRESS_BINDING = "__hfPageProgress";

export function reportPageProgress(): void {
  const report: unknown = Reflect.get(globalThis, HF_PAGE_PROGRESS_BINDING);
  if (typeof report === "function") report("");
}
