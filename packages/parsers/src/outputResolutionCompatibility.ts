/**
 * Shared "is this `outputResolution` preset compatible with the composition?"
 * check.
 *
 * The `--resolution` render flag (a `CanvasResolution` preset) is chosen
 * independently of the composition it renders, so a portrait composition
 * (1080×1920) rendered with `--resolution landscape` (1920×1080) is a common
 * mistake — especially from AI agents that pick a preset by habit rather than
 * by inspecting the composition. Historically this surfaced as a cryptic
 * `Error` thrown deep inside the render compiler (`resolveDeviceScaleFactor`
 * in `@hyperframes/producer`), after the browser and ffmpeg had already spun
 * up, with a message that named the mismatch but not the fix.
 *
 * This module gives every consumer (the render pre-flight in the CLI, the
 * producer's `resolveDeviceScaleFactor`, and any future lint rule) a single,
 * dependency-free definition of "is this preset usable for this composition"
 * — including a suggested preset when there's an unambiguously-correct swap —
 * so the same check can run *before* a render is attempted (loud, actionable,
 * cheap) and again as defense-in-depth inside the pipeline.
 *
 * It lives in `@hyperframes/parsers` (rather than `@hyperframes/core`) because
 * both `core`/`producer` and `lint` may need it, and `lint` cannot depend on
 * `core`. The geometry it needs (`CANVAS_DIMENSIONS`) already lives here.
 */

import { CANVAS_DIMENSIONS, VALID_CANVAS_RESOLUTIONS, type CanvasResolution } from "./types.js";

export type OutputResolutionIssueKind = "hdr-incompatible" | "aspect-mismatch";

export interface OutputResolutionCompatibility {
  ok: boolean;
  /** Present when `ok` is false. */
  kind?: OutputResolutionIssueKind;
  /** Human-readable, actionable message suitable for direct display. */
  message?: string;
  /**
   * A preset whose orientation/aspect ratio matches the composition, when one
   * exists and is an unambiguous swap for the user's intent. Present only for
   * `aspect-mismatch`. Consumers may surface this as a suggestion ("did you
   * mean `--resolution portrait`?"); it is intentionally *not* auto-applied —
   * silently swapping a user-supplied flag changes their stated intent.
   */
  suggestedResolution?: CanvasResolution;
}

const OK: OutputResolutionCompatibility = { ok: true };

/**
 * Find the preset that shares the composition's aspect ratio and resolution
 * tier (HD vs 4K) as the user's chosen preset. E.g. a portrait composition
 * with `--resolution landscape-4k` suggests `portrait-4k`, not `portrait`,
 * preserving the user's intent to render at 4K while fixing the orientation.
 *
 * Returns `undefined` when no preset matches the composition's aspect ratio
 * (e.g. a custom, non-preset composition aspect ratio) — in that case there
 * is no unambiguous swap to suggest.
 *
 * Exported so that consumers with permission to auto-apply the swap (see the
 * `--resolution 1080p` aspect-agnostic path in the CLI/producer) can share the
 * same sibling-lookup logic as this module's user-facing "did you mean?" hint,
 * without duplicating the tier-preserving fallback rules.
 */
export function suggestMatchingPreset(
  compositionWidth: number,
  compositionHeight: number,
  chosen: CanvasResolution,
): CanvasResolution | undefined {
  const aspectMatches: CanvasResolution[] = VALID_CANVAS_RESOLUTIONS.filter((preset) =>
    fitsAspect(CANVAS_DIMENSIONS[preset], compositionWidth, compositionHeight),
  );
  if (aspectMatches.length === 0) return undefined;

  // Only the aspect-matching preset in the chosen tier, never another tier: callers apply this
  // automatically, and a 4K request must not become HD or 480p. Tier is keyed off the suffix
  // (`-4k`, `-720p`, …) rather than long-side pixels: a 4K *square* (2160×2160) has a shorter long
  // side than 4K landscape (3840), so a pixel-based compare would miss `square-4k` as the 4K peer.
  return aspectMatches.find((preset) => tierOf(preset) === tierOf(chosen));
}

/** `landscape-4k` → `-4k`, `portrait` → `` (1080p). */
const tierOf = (preset: CanvasResolution) =>
  preset.includes("-") ? preset.slice(preset.indexOf("-")) : "";

/** Integer-safe aspect compare. A smaller preset may be under a pixel off on its long side (854×480 at 16:9). */
function fitsAspect(
  target: { width: number; height: number },
  compositionWidth: number,
  compositionHeight: number,
): boolean {
  const drift = Math.abs(target.width * compositionHeight - target.height * compositionWidth);
  if (drift === 0) return true;
  return target.width < compositionWidth && drift < Math.min(compositionWidth, compositionHeight);
}

function describeOrientation(width: number, height: number): string {
  if (width > height) return "landscape";
  if (width < height) return "portrait";
  return "square";
}

/** Build the aspect-ratio-mismatch result, including a preset suggestion. */
function buildAspectMismatch(
  compositionWidth: number,
  compositionHeight: number,
  outputResolution: CanvasResolution,
  target: { width: number; height: number },
): OutputResolutionCompatibility {
  const suggestedResolution = suggestMatchingPreset(
    compositionWidth,
    compositionHeight,
    outputResolution,
  );
  const suggestion = suggestedResolution
    ? ` The composition is ${describeOrientation(compositionWidth, compositionHeight)}, so ` +
      `use --resolution ${suggestedResolution} instead.`
    : ` Pick a preset whose orientation matches, or omit --resolution to render at the composition's native dimensions.`;
  return {
    ok: false,
    kind: "aspect-mismatch",
    suggestedResolution,
    message:
      `outputResolution ${outputResolution} (${target.width}×${target.height}) ` +
      `does not match the aspect ratio of the composition ` +
      `(${compositionWidth}×${compositionHeight}).` +
      suggestion,
  };
}

/**
 * Check whether rendering a composition of the given dimensions with the given
 * `outputResolution` preset (and HDR mode) is supported.
 *
 * Pure and dependency-free — the single source of truth for the constraints
 * `resolveDeviceScaleFactor` enforces, so the CLI can run the exact same check
 * as a pre-flight before any browser/ffmpeg work.
 *
 * @param outputResolution The chosen preset, or `undefined` when the render
 *   uses the composition's native dimensions (always compatible).
 */
export function checkOutputResolutionCompatibility(input: {
  compositionWidth: number;
  compositionHeight: number;
  outputResolution: CanvasResolution | undefined;
  alphaRequested?: boolean;
  hdrRequested?: boolean;
}): OutputResolutionCompatibility {
  const { compositionWidth, compositionHeight, outputResolution } = input;
  if (!outputResolution) return OK;

  if (input.hdrRequested) {
    return {
      ok: false,
      kind: "hdr-incompatible",
      message:
        `outputResolution cannot be combined with hdrMode='force-hdr'. ` +
        `HDR rendering composites at composition dimensions and does not yet ` +
        `support supersampling. Pick one or render in two passes.`,
    };
  }

  // Chrome lays the page out at composition size and rasterizes it at the preset's, by any scale factor
  // (1920×1080 to 2560×1440 is 4/3). A larger preset matches the aspect exactly, so it lands on whole pixels.
  const target = CANVAS_DIMENSIONS[outputResolution];
  if (!fitsAspect(target, compositionWidth, compositionHeight)) {
    return buildAspectMismatch(compositionWidth, compositionHeight, outputResolution, target);
  }
  return OK;
}

export type OutputSizeResolution =
  | { ok: true; outputResolution: CanvasResolution | undefined }
  | { ok: false; message: string };

/**
 * The preset a requested pixel size stands for on a composition: none when it is the composition's own size,
 * else the preset of exactly that size when it has the composition's aspect (2560×1440 on 1920×1080).
 */
export function outputResolutionForSize(input: {
  compositionWidth: number;
  compositionHeight: number;
  width: number;
  height: number;
}): OutputSizeResolution {
  const { compositionWidth, compositionHeight, width, height } = input;
  if (width === compositionWidth && height === compositionHeight) {
    return { ok: true, outputResolution: undefined };
  }
  const composition = `${compositionWidth}×${compositionHeight}`;
  if (width < compositionWidth || height < compositionHeight) {
    return {
      ok: false,
      message: `${width}×${height} is smaller than the composition (${composition}). Use the composition's size, or a larger preset size of the same aspect.`,
    };
  }
  const preset = VALID_CANVAS_RESOLUTIONS.find(
    (name) => CANVAS_DIMENSIONS[name].width === width && CANVAS_DIMENSIONS[name].height === height,
  );
  if (
    width * compositionHeight !== height * compositionWidth ||
    !preset ||
    !checkOutputResolutionCompatibility({
      compositionWidth,
      compositionHeight,
      outputResolution: preset,
    }).ok
  ) {
    return {
      ok: false,
      message: `${width}×${height} is not a preset size with the composition's aspect (${composition}). Use ${composition}, or a preset size of the same aspect (${VALID_CANVAS_RESOLUTIONS.map((name) => `${CANVAS_DIMENSIONS[name].width}×${CANVAS_DIMENSIONS[name].height}`).join(", ")}).`,
    };
  }
  return { ok: true, outputResolution: preset };
}
