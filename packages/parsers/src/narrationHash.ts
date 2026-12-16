// Node only: `@hyperframes/parsers/narration` stays browser-safe.
import { createHash } from "node:crypto";
import { normalizeNarrationText } from "./narration.js";

/** `voiced.textHash` */
export const narrationTextHash = (text: string): string =>
  createHash("sha256").update(normalizeNarrationText(text)).digest("hex");

/** `voiced.audioHash` */
export const narrationAudioHash = (bytes: Uint8Array): string =>
  createHash("sha256").update(bytes).digest("hex");
