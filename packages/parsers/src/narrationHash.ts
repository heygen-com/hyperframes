import { createHash } from "node:crypto";
import { normalizeNarrationText } from "./narration.js";

export const narrationTextHash = (text: string): string =>
  createHash("sha256").update(normalizeNarrationText(text)).digest("hex");

export const narrationAudioHash = (bytes: Uint8Array): string =>
  createHash("sha256").update(bytes).digest("hex");
