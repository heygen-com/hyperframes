import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  fingerprintElementId,
  isHttpUrl,
  isInsideAssetRoots,
  isNotImagePayload,
  isNotMediaPayload,
  isPrivateUnderAssetRoots,
  isStructurallyIncompletePngError,
  playlistLeavesItsFolder,
  NotMediaPayloadError,
  probeMediaProfile,
  resolveProjectRelativeSrc,
  type AudioElement,
  type ImageElement,
  type MediaProbeProfile,
  type VideoElement,
} from "@hyperframes/engine";
import { withMediaProbeSlot } from "../utils/mediaProbeConcurrency.js";
import { leftOutOfRender, outsideAssetRefusal } from "../utils/paths.js";
import type { ProducerLogger } from "../logger.js";

export const ASSET_MEDIA_TYPE_MISMATCH = "ASSET_MEDIA_TYPE_MISMATCH" as const;

export type AssetElementMediaType = "audio" | "image" | "video";
export type DetectedAssetMediaType = AssetElementMediaType | "unknown";

export interface AssetMediaTypeMismatch {
  expected: AssetElementMediaType;
  detected: DetectedAssetMediaType;
  /** Stable, bounded correlation key. Never the raw element id or source. */
  elementFingerprint: string;
}

export class AssetMediaTypeMismatchError extends Error {
  // fallow-ignore-next-line unused-class-member
  readonly code = ASSET_MEDIA_TYPE_MISMATCH;
  // fallow-ignore-next-line unused-class-member
  readonly owner = "user" as const;
  // fallow-ignore-next-line unused-class-member
  readonly retryable = false as const;
  readonly mismatches: readonly AssetMediaTypeMismatch[];

  constructor(mismatches: readonly AssetMediaTypeMismatch[]) {
    const expectedKinds = [...new Set(mismatches.map((item) => item.expected))].sort().join(",");
    super(
      `${mismatches.length} composition asset(s) do not match their authored media element type` +
        (expectedKinds ? ` (expected: ${expectedKinds})` : ""),
    );
    this.name = "AssetMediaTypeMismatchError";
    this.mismatches = mismatches;
  }
}

function detectedAssetMediaType(profile: MediaProbeProfile): DetectedAssetMediaType {
  if (profile.visualKind === "moving") return "video";
  if (profile.visualKind === "still") return "image";
  if (profile.hasAudioStream) return "audio";
  return "unknown";
}

/** A video with no picture (an audio-only .mov): it plays its sound and draws nothing, as the preview does. */
export const playsSoundOnly = (profile: MediaProbeProfile): boolean =>
  profile.visualKind === "none" && profile.hasAudioStream;

export function mediaProfileMatchesElementType(
  expected: AssetElementMediaType,
  profile: MediaProbeProfile,
): boolean {
  if (expected === "audio") return profile.hasAudioStream;
  if (expected === "image") return profile.visualKind === "still";
  return profile.visualKind === "moving" || playsSoundOnly(profile);
}

export function assertAssetMediaTypeProfile(
  expected: AssetElementMediaType,
  profile: MediaProbeProfile,
  elementIdentity: string,
): void {
  if (mediaProfileMatchesElementType(expected, profile)) return;
  throw new AssetMediaTypeMismatchError([
    {
      expected,
      detected: detectedAssetMediaType(profile),
      elementFingerprint: fingerprintElementId(elementIdentity),
    },
  ]);
}

interface CompositionMediaAssets {
  videos: readonly VideoElement[];
  audios: readonly AudioElement[];
  images: readonly ImageElement[];
}

interface MediaReference {
  id: string;
  src: string;
  expected: AssetElementMediaType;
}

export function mediaAssetRoots(projectDir: string, compiledDir: string): string[] {
  return [projectDir, compiledDir, join(dirname(compiledDir), "downloads")];
}

/** Treats local media outside the project, compiled and download dirs, or private there, as missing: none is opened. */
export function dropMediaOutsideProject(input: {
  projectDir: string;
  workDir: string;
  composition: { videos: VideoElement[]; audios: AudioElement[]; images: ImageElement[] };
  log: ProducerLogger;
  allowOutsideProjectAssets?: boolean;
}): void {
  const { projectDir, workDir, composition, log } = input;
  const compiledDir = join(workDir, "compiled");
  const roots = mediaAssetRoots(projectDir, compiledDir);
  const staysInside = ({ id, src }: { id: string; src: string }) => {
    if (!src || isHttpUrl(src)) return true;
    const path = resolveProjectRelativeSrc(src, projectDir, compiledDir);
    if (isPrivateUnderAssetRoots(path, roots, input.allowOutsideProjectAssets)) {
      log.warn(`[Render] Media "${id}" source is missing: it is a private project file`, { src });
      return false;
    }
    if (isInsideAssetRoots(path, roots)) return true;
    if (input.allowOutsideProjectAssets) {
      const refusal = outsideAssetRefusal(projectDir, path);
      if (refusal) log.warn(`[Render] ${leftOutOfRender(`Media "${id}"`, src, refusal)}`);
      return refusal === null;
    }
    log.warn(`[Render] Media "${id}" source is missing: it is outside the project folder`, { src });
    return false;
  };
  composition.videos = composition.videos.filter(staysInside);
  composition.audios = composition.audios.filter(staysInside);
  composition.images = composition.images.filter(staysInside);
}

// STUDIO-5433: the one place every local src is seen whatever its timing. Documents are refused under <video> only
// (a bad audio track is per-element in audioMixer), and non-SVG markup or JSON under <img>; a leaving playlist, under any.
async function notMediaReferences(
  path: string,
  references: MediaReference[],
): Promise<MediaReference[]> {
  const videos = references.filter((ref) => ref.expected === "video");
  if (videos.length > 0 && (await isNotMediaPayload(path))) return videos;
  const images = references.filter((ref) => ref.expected === "image");
  if (images.length > 0 && (await isNotImagePayload(path))) return images;
  return (await playlistLeavesItsFolder(path)) ? references : [];
}

function pngCutShort(references: MediaReference[]): AssetMediaTypeMismatch[] {
  return references
    .filter((reference) => reference.expected === "video")
    .map((reference) => ({
      expected: "video",
      detected: "image",
      elementFingerprint: fingerprintElementId(reference.id),
    }));
}

/**
 * Fail early when a probed local asset cannot satisfy its HTML element, a PNG
 * cut short under a <video> included. Other missing, corrupt, remote-at-runtime
 * and unprobeable inputs deliberately remain untouched so their existing
 * source/download/invalid-media classification is preserved downstream.
 */
export async function preflightCompositionAssetMediaTypes(input: {
  projectDir: string;
  compiledDir: string;
  composition: CompositionMediaAssets;
  signal?: AbortSignal;
}): Promise<void> {
  const references: MediaReference[] = [
    ...input.composition.videos.map((asset) => ({
      id: asset.id,
      src: asset.src,
      expected: "video" as const,
    })),
    ...input.composition.audios.map((asset) => ({
      id: asset.id,
      src: asset.src,
      expected: "audio" as const,
    })),
    ...input.composition.images.map((asset) => ({
      id: asset.id,
      src: asset.src,
      expected: "image" as const,
    })),
  ];

  const byPath = new Map<string, MediaReference[]>();
  for (const reference of references) {
    if (!reference.src || isHttpUrl(reference.src)) continue;
    const resolvedPath = resolveProjectRelativeSrc(
      reference.src,
      input.projectDir,
      input.compiledDir,
    );
    if (!existsSync(resolvedPath)) continue;
    byPath.set(resolvedPath, [...(byPath.get(resolvedPath) ?? []), reference]);
  }

  const mismatches: AssetMediaTypeMismatch[] = [];
  const notMediaFingerprints: string[] = [];
  const profiles = new Map<string, MediaProbeProfile>();
  const entries = [...byPath];
  await Promise.all(
    entries.map(([resolvedPath, pathReferences]) =>
      withMediaProbeSlot(async () => {
        const refused = await notMediaReferences(resolvedPath, pathReferences);
        if (refused.length > 0) {
          notMediaFingerprints.push(...refused.map((ref) => fingerprintElementId(ref.id)));
          return;
        }

        let profile: MediaProbeProfile;
        try {
          profile = await probeMediaProfile(resolvedPath, { signal: input.signal });
        } catch (error) {
          if (input.signal?.aborted) throw input.signal.reason ?? error;
          if (isStructurallyIncompletePngError(error))
            mismatches.push(...pngCutShort(pathReferences));
          return;
        }
        profiles.set(resolvedPath, profile);
        for (const reference of pathReferences) {
          if (mediaProfileMatchesElementType(reference.expected, profile)) continue;
          mismatches.push({
            expected: reference.expected,
            detected: detectedAssetMediaType(profile),
            elementFingerprint: fingerprintElementId(reference.id),
          });
        }
      }),
    ),
  );

  // Thrown ahead of the mismatch aggregate: "this file is an HTML page" is the
  // actionable diagnosis, while the type mismatch it also produces is a symptom.
  if (notMediaFingerprints.length > 0) throw new NotMediaPayloadError(notMediaFingerprints);
  if (mismatches.length > 0) throw new AssetMediaTypeMismatchError(mismatches);
  // A video that plays sound only has no frames to extract or colour to probe: it leaves the video list, as a hidden
  // clip does, and its sound stays in the audio list for the mixer.
  const soundOnly = new Set(
    [...profiles]
      .filter(([, profile]) => playsSoundOnly(profile))
      .flatMap(([path]) => byPath.get(path)!.map((reference) => reference.id)),
  );
  input.composition.videos = input.composition.videos.filter((video) => !soundOnly.has(video.id));
}
