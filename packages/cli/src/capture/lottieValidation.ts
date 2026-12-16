import AdmZip from "adm-zip";
import { preflightLottieArchive, safeLottieArchivePath } from "./lottieArchivePreflight.js";

export const MAX_LOTTIE_BYTES = 10 * 1024 * 1024;

/** Read animation JSON without extracting remote archive paths onto the filesystem. */
export function readLottieArchive(bytes: Buffer): string | null {
  if (bytes.length > MAX_LOTTIE_BYTES) return null;
  if (!preflightLottieArchive(bytes)) return null;
  try {
    const zip = new AdmZip(bytes);
    if (zip.getEntryCount() > 256) return null;
    const entries = zip.getEntries();
    if (entries.length > 256) return null;
    if (!validArchiveEntries(entries)) return null;
    const animation = entries.find((entry) =>
      /^(?:a|animations)\/[^/]+\.json$/.test(entry.entryName),
    );
    // adm-zip uses a positive expected size as zlib's maxOutputLength.
    if (!animation || animation.header.size <= 0) return null;
    const data = animation.getData();
    if (data.length !== animation.header.size || data.length > MAX_LOTTIE_BYTES) return null;
    return data.toString("utf8");
  } catch {
    return null;
  }
}

function validArchiveEntries(entries: { entryName: string; header: { size: number } }[]): boolean {
  let total = 0;
  for (const entry of entries) {
    if (!safeLottieArchivePath(entry.entryName)) return false;
    const size = entry.header.size;
    if (!Number.isSafeInteger(size) || size < 0 || size > MAX_LOTTIE_BYTES) return false;
    total += size;
    if (total > 50 * 1024 * 1024) return false;
  }
  return true;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function dimension(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 && value <= 16384;
}

/** Keep original valid animation JSON while bounding the data consumed by lottie-web. */
export function validLottieJson(source: string): boolean {
  if (Buffer.byteLength(source) > MAX_LOTTIE_BYTES) return false;
  try {
    const value: unknown = JSON.parse(source);
    if (!record(value) || !dimension(value.w) || !dimension(value.h)) return false;
    if (value.w * value.h > 40_000_000 || !Array.isArray(value.layers)) return false;
    return validLottieTiming(value) && boundedLottieTree(value);
  } catch {
    return false;
  }
}

export function plainLottieJson(source: string): string | null {
  if (!validLottieJson(source)) return null;
  const value: unknown = JSON.parse(source);
  if (!record(value)) return null;
  delete value.segments;
  dropExpressions(value);
  embeddedAssetsOnly(value);
  if (record(value.fonts)) dropFontFiles(value.fonts);
  return JSON.stringify(value);
}

function embeddedAssetsOnly(animation: Record<string, unknown>): void {
  if ("assets" in animation) animation.assets = records(animation.assets);
  for (const asset of records(animation.assets)) embeddedDataOnly(asset);
  for (const [, slot] of jsonChildren(animation.slots)) {
    if (record(slot) && record(slot.p)) embeddedDataOnly(slot.p);
  }
}

function dropFontFiles(fonts: Record<string, unknown>): void {
  if ("list" in fonts) fonts.list = records(fonts.list);
  for (const font of records(fonts.list)) if ("fPath" in font) font.fPath = "";
}

function records(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter(record) : [];
}

function keyframeNumbers(value: unknown): boolean {
  return (
    typeof value === "number" ||
    record(value) ||
    (Array.isArray(value) && value.every((item) => typeof item === "number"))
  );
}

function dropExpressions(root: unknown): void {
  const pending = [root];
  while (pending.length) {
    const value = pending.pop();
    if (record(value) && "x" in value && !keyframeNumbers(value.x)) delete value.x;
    for (const [, child] of jsonChildren(value)) pending.push(child);
  }
}

const EMPTY_DATA_FILE = "data:application/json,{}";

function embeddedDataOnly(asset: Record<string, unknown>): void {
  if (asset.t === 3) asset.p = EMPTY_DATA_FILE;
  if (!("p" in asset) && !("u" in asset)) return;
  asset.u = "";
  asset.e = 1;
  if (typeof asset.p !== "string" || !/^data:/i.test(asset.p)) asset.p = "";
}

function validLottieTiming(value: Record<string, unknown>): boolean {
  if (value.fr !== undefined && (typeof value.fr !== "number" || value.fr <= 0 || value.fr > 240))
    return false;
  if (![value.ip, value.op].every(validOptionalFrame)) return false;
  const start = numberOr(value.ip, 0);
  const end = numberOr(value.op, 0);
  const rate = numberOr(value.fr, 30);
  const duration = (end - start) / rate;
  return Number.isFinite(duration) && duration >= 0 && duration <= 3600;
}

function numberOr(value: unknown, fallback: number): number {
  return typeof value === "number" ? value : fallback;
}

function validOptionalFrame(frame: unknown): boolean {
  return (
    frame === undefined ||
    (typeof frame === "number" && Number.isFinite(frame) && Math.abs(frame) <= 10_000_000)
  );
}

function jsonChildren(value: unknown): [string, unknown][] {
  return value !== null && typeof value === "object" ? Object.entries(value) : [];
}

function boundedLottieTree(root: unknown): boolean {
  const pending = [{ value: root, depth: 0 }];
  let count = 0;
  while (pending.length) {
    const item = pending.pop()!;
    if (++count > 100000 || item.depth > 128) return false;
    if (typeof item.value === "number" && !Number.isFinite(item.value)) return false;
    for (const [key, value] of jsonChildren(item.value)) {
      if (!validLottieEntry(key, value)) return false;
      if (count + pending.length >= 100000) return false;
      pending.push({ value, depth: item.depth + 1 });
    }
  }
  return true;
}

function validLottieEntry(key: string, value: unknown): boolean {
  if (["__proto__", "constructor", "prototype"].includes(key)) return false;
  return key !== "layers" || (Array.isArray(value) && value.every(record));
}
