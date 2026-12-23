export const MAX_OPEN_MEDIA_RANGE_BYTES = 1024 * 1024;

type ParsedByteRange = { start: number; end: number } | { unsatisfiable: true };

export const isMedia = (contentType: string): boolean => /^(audio|video)\//i.test(contentType);

export function openRangeEnd(start: number, last: number, contentType: string): number {
  return isMedia(contentType) ? Math.min(last, start + MAX_OPEN_MEDIA_RANGE_BYTES - 1) : last;
}

function parseSuffixByteRange(endText: string, totalSize: number): ParsedByteRange | null {
  if (/^0+$/.test(endText)) return { unsatisfiable: true };
  if (totalSize === 0) return null;
  const suffix = Number.parseInt(endText, 10);
  const start = Number.isFinite(suffix) ? Math.max(0, totalSize - suffix) : 0;
  return { start, end: totalSize - 1 };
}

export function parseSingleByteRange(
  rangeHeader: string | undefined,
  totalSize: number,
): ParsedByteRange | null {
  if (!rangeHeader) return null;
  const match = /^bytes=[ \t]*(\d*)-(\d*)$/i.exec(rangeHeader.trim());
  if (!match) return null;
  const startText = match[1] ?? "";
  const endText = match[2] ?? "";
  if (!startText && !endText) return null;
  if (!startText) return parseSuffixByteRange(endText, totalSize);
  if (totalSize === 0) return { unsatisfiable: true };
  const start = Number.parseInt(startText, 10);
  if (!Number.isFinite(start) || start >= totalSize) return { unsatisfiable: true };
  const end = endText ? Math.min(Number.parseInt(endText, 10), totalSize - 1) : totalSize - 1;
  return start > end ? { unsatisfiable: true } : { start, end };
}
