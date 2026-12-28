export function formatExportFrameName(index: number, ext: string): string {
  return `frame_${String(index + 1).padStart(6, "0")}.${ext}`;
}
