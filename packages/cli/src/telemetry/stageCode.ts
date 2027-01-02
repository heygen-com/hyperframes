const KNOWN_STAGE_CODES: Readonly<Record<string, string>> = {
  Queued: "queued",
  "Compiling composition": "compiling_composition",
  "Extracting video frames": "extracting_video_frames",
  "Processing audio tracks": "processing_audio_tracks",
  "Starting frame capture": "starting_frame_capture",
  "Render complete": "render_complete",
  "Render cancelled": "render_cancelled",
  pipeline: "pipeline",
  "Starting browsers": "starting_browsers",
  // Was "Encoding video" before encode reported frames; keeps the same bucket.
  "Encoding frame": "encoding_video",
};

// Live counts in a progress label ("Capturing frame 120/600 (6 workers)") would make a code per render.
const STAGE_COUNTS = /\([^)]*\)|\d+\/\d+|\d+ of \d+/g;

export function normalizeStageCode(stage: string): string {
  const base = stage.replace(STAGE_COUNTS, "").trim();
  const known = KNOWN_STAGE_CODES[base];
  if (known) return known;
  const slug = base
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  return slug || "unknown";
}
