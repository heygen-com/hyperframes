import { existsSync } from "node:fs";
import { relative } from "node:path";
import {
  extractMediaMetadata,
  FfprobeInvalidDataError,
  isStructurallyIncompletePngError,
  NotMediaPayloadError,
  probeMediaProfile,
  findHdrAutoPromotion,
  gradingKeepsSdr,
  sanitizeHdrAutoPromotionAsset,
  type HdrAutoPromotion,
} from "@hyperframes/engine";
import { loadProducer } from "./producer.js";
import type { ProjectDir } from "./project.js";
import { isRemoteMediaSrc, mediaPath, type ProjectMedia } from "./projectMedia.js";

type ExtractMetadata = typeof extractMediaMetadata;

type VideoInspection = { unreadable: string[]; unchecked: string[] };

async function movingVideo(
  path: string,
  dir: string,
  inspection: VideoInspection,
): Promise<boolean> {
  let profile;
  try {
    profile = await probeMediaProfile(path);
  } catch (error) {
    if (existsSync(path)) {
      const rejected =
        error instanceof FfprobeInvalidDataError ||
        error instanceof NotMediaPayloadError ||
        isStructurallyIncompletePngError(error);
      const files = rejected ? inspection.unreadable : inspection.unchecked;
      files.push(relative(dir, path));
    }
    return false;
  }
  if (profile.visualKind === "moving") return true;
  const { mediaProfileMatchesElementType } = await loadProducer();
  if (!mediaProfileMatchesElementType("video", profile))
    inspection.unreadable.push(relative(dir, path));
  return false;
}

export async function inspectHdrAutoPromotion(
  project: ProjectDir,
  media: Pick<ProjectMedia, "videos" | "images">,
  extractMetadata: ExtractMetadata = extractMediaMetadata,
  inspection?: VideoInspection,
): Promise<HdrAutoPromotion | null> {
  const graded = gradingKeepsSdr("auto", media);
  if (graded && !inspection) return null;
  const seen = new Set<string>();
  const assets: Array<{
    asset: string;
    colorSpace: Awaited<ReturnType<typeof extractMediaMetadata>>["colorSpace"];
  }> = [];
  for (const source of graded ? media.videos : [...media.videos, ...media.images]) {
    const { src } = source;
    const path = mediaPath(src, project.dir);
    if (path === null || seen.has(path)) continue;
    seen.add(path);
    if (inspection && "hasAudio" in source && !(await movingVideo(path, project.dir, inspection)))
      continue;
    if (graded) continue;
    try {
      assets.push({ asset: src, colorSpace: (await extractMetadata(path)).colorSpace });
    } catch {
      continue;
    }
  }
  return findHdrAutoPromotion(assets);
}

export function remoteMediaNotInspected(media: Pick<ProjectMedia, "videos" | "images">): string[] {
  if (gradingKeepsSdr("auto", media)) return [];
  const remote = [...media.videos, ...media.images].filter(({ src }) => isRemoteMediaSrc(src));
  return [
    ...new Set(remote.map(({ src }) => withoutCredentials(sanitizeHdrAutoPromotionAsset(src)))),
  ];
}

function withoutCredentials(url: string): string {
  return url.replace(/^(https?:\/\/)[^/@]*@/i, "$1");
}
