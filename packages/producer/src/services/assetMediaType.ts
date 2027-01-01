import { existsSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import {
  fingerprintElementId,
  isHttpUrl,
  isInsideAssetRoots,
  isNotImagePayload,
  isNotMediaPayload,
  isPrivateUnderAssetRoots,
  isStructurallyIncompletePngError,
  isStreamingPlaylist,
  playlistLeavesItsFolder,
  StreamingPlaylistError,
  NotMediaPayloadError,
  probeMediaProfile,
  resolveProjectRelativeSrc,
  type AudioElement,
  type ImageElement,
  type MediaProbeProfile,
  type VideoElement,
  shownFile,
  withOwnerPaths,
} from "@hyperframes/engine";
import { withMediaProbeSlot } from "../utils/mediaProbeConcurrency.js";
import { isPathInside, leftOutOfRender, outsideAssetRefusal } from "../utils/paths.js";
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

type MediaTypePair = Pick<AssetMediaTypeMismatch, "expected" | "detected">;

export interface MismatchedProjectFile extends MediaTypePair {
  path: string;
}

function distinctMediaTypePairs(mismatches: readonly MediaTypePair[]): MediaTypePair[] {
  const byPair = new Map(
    mismatches.map(({ expected, detected }) => [`${expected}:${detected}`, { expected, detected }]),
  );
  return [...byPair.values()];
}

export class AssetMediaTypeMismatchError extends Error {
  // fallow-ignore-next-line unused-class-member
  readonly code = ASSET_MEDIA_TYPE_MISMATCH;
  // fallow-ignore-next-line unused-class-member
  readonly owner = "user" as const;
  // fallow-ignore-next-line unused-class-member
  readonly retryable = false as const;
  readonly mismatches: readonly AssetMediaTypeMismatch[];
  readonly publicMetadata: Readonly<{ mismatchedMediaTypes: readonly MediaTypePair[] }>;
  readonly #files: readonly MismatchedProjectFile[];

  constructor(
    mismatches: readonly AssetMediaTypeMismatch[],
    files: readonly MismatchedProjectFile[] = [],
  ) {
    const expectedKinds = [...new Set(mismatches.map((item) => item.expected))].sort().join(",");
    super(
      `${mismatches.length} composition asset(s) do not match their authored media element type` +
        (expectedKinds ? ` (expected: ${expectedKinds})` : ""),
    );
    this.name = "AssetMediaTypeMismatchError";
    this.mismatches = mismatches;
    this.publicMetadata = { mismatchedMediaTypes: distinctMediaTypePairs(mismatches) };
    this.#files = files;
  }

  /** Private, so an error logged or serialized whole carries no file name. */
  get files(): readonly MismatchedProjectFile[] {
    return this.#files;
  }
}

function detectedAssetMediaType(profile: MediaProbeProfile): DetectedAssetMediaType {
  if (profile.visualKind === "moving") return "video";
  if (profile.visualKind === "still") return "image";
  if (profile.hasAudioStream) return "audio";
  return "unknown";
}

export const playsSoundOnly = (profile: MediaProbeProfile): boolean =>
  profile.visualKind === "none" && profile.hasAudioStream;

export const playsPictureOnly = (profile: MediaProbeProfile): boolean =>
  profile.visualKind === "moving" && !profile.hasAudioStream && !profile.hasUndecodableAudio;

export function mediaProfileMatchesElementType(
  expected: AssetElementMediaType,
  profile: MediaProbeProfile,
): boolean {
  if (expected === "audio") return profile.hasAudioStream || playsPictureOnly(profile);
  if (expected === "image") return profile.visualKind === "still";
  return profile.visualKind === "moving" || playsSoundOnly(profile);
}

function projectPathOf(path: string, roots: readonly string[]): string | null {
  const root = roots.find((candidate) => isPathInside(path, candidate));
  return root === undefined ? null : relative(root, path).split(sep).join("/");
}

export function assertAssetMediaTypeProfile(
  expected: AssetElementMediaType,
  profile: MediaProbeProfile,
  elementIdentity: string,
  file: { path: string | null; projectDir: string },
): void {
  if (mediaProfileMatchesElementType(expected, profile)) return;
  const detected = detectedAssetMediaType(profile);
  const path = file.path === null ? null : projectPathOf(file.path, [file.projectDir]);
  throw new AssetMediaTypeMismatchError(
    [{ expected, detected, elementFingerprint: fingerprintElementId(elementIdentity) }],
    path === null ? [] : [{ path, expected, detected }],
  );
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
      log.warn(`[Render] Media "${id}" source is missing: it is a private project file`, {
        src: shownFile(src),
      });
      return false;
    }
    if (isInsideAssetRoots(path, roots)) return true;
    if (input.allowOutsideProjectAssets) {
      const refusal = outsideAssetRefusal(projectDir, path);
      if (refusal) log.warn(`[Render] ${leftOutOfRender(`Media "${id}"`, src, refusal)}`);
      return refusal === null;
    }
    log.warn(`[Render] Media "${id}" source is missing: it is outside the project folder`, {
      src: shownFile(src),
    });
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

function referencesCutShortPngFails(error: unknown, references: MediaReference[]) {
  if (!isStructurallyIncompletePngError(error)) return [];
  return references.filter((reference) => reference.expected === "video");
}

async function probeOrReport(
  source: string,
  signal: AbortSignal | undefined,
  reportUnreadable: (error: unknown) => void,
): Promise<MediaProbeProfile | null> {
  try {
    return await probeMediaProfile(source, { signal });
  } catch (error) {
    if (signal?.aborted) throw signal.reason ?? error;
    reportUnreadable(error);
    return null;
  }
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
  urlByAbsentLocalPath?: ReadonlyMap<string, string>;
  scriptsHaveRun?: { log: ProducerLogger };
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
    if (!input.urlByAbsentLocalPath?.has(resolvedPath) && !existsSync(resolvedPath)) continue;
    byPath.set(resolvedPath, [...(byPath.get(resolvedPath) ?? []), reference]);
  }

  const mismatches: AssetMediaTypeMismatch[] = [];
  const files: MismatchedProjectFile[] = [];
  const addMismatch = (
    resolvedPath: string,
    { id, expected }: MediaReference,
    detected: DetectedAssetMediaType,
  ) => {
    mismatches.push({ expected, detected, elementFingerprint: fingerprintElementId(id) });
    const path = projectPathOf(resolvedPath, [input.compiledDir, input.projectDir]);
    if (path !== null) files.push({ path, expected, detected });
  };
  const notMediaFingerprints: string[] = [];
  const notMediaFiles: string[] = [];
  const streamingPlaylists: boolean[] = [];
  const profiles = new Map<string, MediaProbeProfile>();
  const entries = [...byPath];
  await Promise.all(
    entries.map(([resolvedPath, pathReferences]) =>
      withMediaProbeSlot(async () => {
        const url = input.urlByAbsentLocalPath?.get(resolvedPath);
        const refused = url ? [] : await notMediaReferences(resolvedPath, pathReferences);
        if (refused.length > 0) {
          notMediaFingerprints.push(...refused.map((ref) => fingerprintElementId(ref.id)));
          streamingPlaylists.push(await isStreamingPlaylist(resolvedPath));
          const path = projectPathOf(resolvedPath, [input.compiledDir, input.projectDir]);
          if (path !== null) notMediaFiles.push(path);
          return;
        }

        const profile = await probeOrReport(url ?? resolvedPath, input.signal, (error) => {
          for (const reference of referencesCutShortPngFails(error, pathReferences))
            addMismatch(resolvedPath, reference, "image");
        });
        if (profile === null) return;
        profiles.set(resolvedPath, profile);
        for (const reference of pathReferences) {
          if (mediaProfileMatchesElementType(reference.expected, profile)) continue;
          addMismatch(resolvedPath, reference, detectedAssetMediaType(profile));
        }
      }),
    ),
  );

  // Thrown ahead of the mismatch aggregate: "this file is an HTML page" is the
  // actionable diagnosis, while the type mismatch it also produces is a symptom.
  if (notMediaFingerprints.length > 0) {
    const Refusal = streamingPlaylists.every(Boolean)
      ? StreamingPlaylistError
      : NotMediaPayloadError;
    throw withOwnerPaths(new Refusal(notMediaFingerprints), notMediaFiles);
  }
  if (mismatches.length > 0) throw new AssetMediaTypeMismatchError(mismatches, files);
  const { composition, projectDir, compiledDir } = input;
  const keepUnless =
    (hasNothingToPlay: (profile: MediaProbeProfile) => boolean) =>
    ({ src }: { src: string }) => {
      const profile = profiles.get(resolveProjectRelativeSrc(src, projectDir, compiledDir));
      return profile === undefined || !hasNothingToPlay(profile);
    };
  composition.videos = composition.videos.filter(keepUnless(playsSoundOnly));
  if (!input.scriptsHaveRun) return;
  const heard = composition.audios.filter(keepUnless(playsPictureOnly));
  const silent = composition.audios.filter((audio) => !heard.includes(audio));
  const authoredAsAudio = silent.filter(({ type }) => type === "audio");
  for (const { id } of authoredAsAudio)
    input.scriptsHaveRun.log.warn(
      `[Render] Audio "${id}" plays nothing: its source is a video with no sound track`,
    );
  composition.audios = heard;
}
