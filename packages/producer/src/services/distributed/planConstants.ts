// Keep validation and uploads independent of the renderer. Match skips relative to the project root.
export const PLAN_PROJECT_DIR_SKIP_SEGMENTS: ReadonlySet<string> = new Set([
  "node_modules",
  ".git",
  ".cache",
  "output",
  "failures",
  "dist",
  ".next",
  ".turbo",
]);

/**
 * Opt in to fixed chunks. Automatic sizing uses a minimum to amortize worker startup.
 */
export const DEFAULT_CHUNK_SIZE = 240;
export const DEFAULT_MAX_PARALLEL_CHUNKS = 16;
export const MIN_CHUNK_SIZE = 10;
export const MAX_CHUNK_SIZE = 3600;
export const MAX_PARALLEL_CHUNKS_CEILING = 256;

/**
 * Reserve Lambda storage for captured frames and temporary FFmpeg files.
 */
export const PLAN_DIR_SIZE_LIMIT_BYTES = 2 * 1024 * 1024 * 1024;
