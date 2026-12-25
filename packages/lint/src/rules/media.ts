import type { LintContext, HyperframeLintFinding, OpenTag } from "../context";
import {
  readAttr,
  readDecodedAttr,
  stripJsComments,
  stripJsCode,
  truncateSnippet,
  isMediaTag,
  hasAttrName,
  isAudibleVideoTag,
  mediaTimeWindow,
  mediaWindowsOverlap,
} from "../utils";
import {
  COLOR_GRADING_SOURCE_TAGS,
  COLOR_GROUP_TAG,
  validateColorGradingContract,
} from "@hyperframes/parsers/color-grading-contract";
import { extractMediaSrcMutations } from "@hyperframes/parsers/composition";
import { parseHTML } from "@hyperframes/parsers/linkedom";
import { findLinkedClipFindings } from "./linkedClips";
import { findUnreadableAudioAttributeFindings } from "./audioAttributes";

/**
 * Does the GSAP call that names `#id` also set `volume` in the same call?
 *
 * Depth-counted rather than regex-bounded: the selector opens somewhere inside a
 * call, and the interesting region ends when THAT call closes — a nested
 * `fadeTime(2)` opens and closes on the way and must not end the scan. A regex
 * cannot count parens, and both fixed bounds were wrong in opposite directions:
 * unbounded blamed a later element, first-paren missed a whole ordinary shape.
 */
function tweensVolumeInSameCall(script: string, id: string): boolean {
  const selector = new RegExp(`#${escapeRegExp(id)}(?![\\w-])`, "g");
  for (let hit = selector.exec(script); hit; hit = selector.exec(script)) {
    let depth = 0;
    // Cap the scan so a malformed script cannot walk the whole file.
    const limit = Math.min(script.length, hit.index + 2000);
    for (let i = hit.index; i < limit; i += 1) {
      const ch = script[i];
      if (ch === "(") depth += 1;
      else if (ch === ")") {
        // Past the end of the call the selector sits in.
        if (depth === 0) break;
        depth -= 1;
      } else if (ch === ";" && depth === 0) break;
      else if (ch === "v" && /^volume\s*:/.test(script.slice(i))) return true;
    }
  }
  return false;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

const IMAGE_SRC_EXT = new Set([
  "jpg",
  "jpeg",
  "png",
  "gif",
  "bmp",
  "webp",
  "svg",
  "heic",
  "heif",
  "tiff",
  "ico",
  "avif",
]);
const VIDEO_SRC_EXT = new Set([
  "mp4",
  "mov",
  "avi",
  "webm",
  "mkv",
  "flv",
  "wmv",
  "m4v",
  "mpg",
  "mpeg",
]);

const AUDIO_SRC_EXT = new Set(["mp3", "wav", "aac", "flac", "opus", "aiff", "wma", "m4a"]);

type SrcKind = "image" | "video" | "audio";

const SRC_KIND_NOUN: Record<SrcKind, string> = {
  image: "an image",
  video: "a video",
  audio: "an audio file",
};

function srcKind(src: string): SrcKind | null {
  const stripped = src.trim();
  if (!stripped) return null;
  const lower = stripped.toLowerCase();
  if (lower.startsWith("data:")) {
    const mime = /^data:([^;,]+)/i.exec(stripped)?.[1]?.toLowerCase();
    if (!mime) return null;
    if (mime.startsWith("image/")) return "image";
    if (mime.startsWith("video/")) return "video";
    if (mime.startsWith("audio/")) return "audio";
    return null;
  }
  if (lower.startsWith("blob:")) return null;
  let pathname = stripped;
  try {
    if (/^https?:/i.test(stripped)) {
      pathname = decodeURIComponent(new URL(stripped).pathname);
    } else {
      pathname = stripped.split("?")[0]?.split("#")[0] ?? stripped;
    }
  } catch {
    pathname = stripped.split("?")[0]?.split("#")[0] ?? stripped;
  }
  const base = pathname.split("/").pop() ?? "";
  const dot = base.lastIndexOf(".");
  if (dot < 0) return null;
  const ext = base.slice(dot + 1).toLowerCase();
  if (IMAGE_SRC_EXT.has(ext)) return "image";
  if (VIDEO_SRC_EXT.has(ext)) return "video";
  if (AUDIO_SRC_EXT.has(ext)) return "audio";
  return null;
}

function findMediaSrcKindMismatchFindings(ctx: LintContext): HyperframeLintFinding[] {
  const findings: HyperframeLintFinding[] = [];
  for (const tag of ctx.tags) {
    if (tag.name !== "video" && tag.name !== "img") continue;
    const src = readAttr(tag.raw, "src");
    if (!src) continue;
    const kind = srcKind(src);
    if (kind === null) continue;
    const expected = tag.name === "video" ? "video" : "image";
    if (kind === expected) continue;
    const elementId = readAttr(tag.raw, "id") || undefined;
    findings.push({
      code: "media_src_kind_mismatch",
      severity: "error",
      message: `<${tag.name}${elementId ? ` id="${elementId}"` : ""}> src is ${SRC_KIND_NOUN[kind]}, not ${SRC_KIND_NOUN[expected]}. The producer fail-closes when the tag and file kind disagree.`,
      elementId,
      fixHint:
        tag.name === "video"
          ? "Use <img> for a still, <audio> for sound, or point <video> at a video URL (mp4/webm/mov/…)."
          : "Use <video> for a video URL, <audio> for sound, or point <img> at a still (png/jpg/webp/…).",
      snippet: truncateSnippet(tag.raw),
    });
  }
  return findings;
}

function findNestedMediaStartBasisFindings(ctx: LintContext): HyperframeLintFinding[] {
  if (!ctx.options.isSubComposition) return [];
  const findings: HyperframeLintFinding[] = [];
  for (const tag of ctx.tags) {
    if (tag.name !== "video" && tag.name !== "audio") continue;
    const rawStart = readAttr(tag.raw, "data-start");
    const start = rawStart == null || rawStart.trim() === "" ? NaN : Number(rawStart);
    if (!Number.isFinite(start) || start <= 0) continue;
    const basis = readAttr(tag.raw, "data-hf-media-start-basis");
    if (basis === "local" || basis === "global") continue;
    const elementId = readAttr(tag.raw, "id") || undefined;
    findings.push({
      code: "nested_media_start_basis_ambiguous",
      severity: "warning",
      message: `<${tag.name}${elementId ? ` id="${elementId}"` : ""}> has data-start="${rawStart}" inside a sub-composition. Nested media timing is local to its composition by default; a nonzero value can be confused with a legacy root-global timestamp.`,
      elementId,
      fixHint: `Add data-hf-media-start-basis="local" to mark data-start="${rawStart}" as composition-local and clear this warning, or add data-hf-media-start-basis="global" if it is a legacy root-global timestamp.`,
      snippet: truncateSnippet(tag.raw),
    });
  }
  return findings;
}

/** Parent `src`, else a descendant `<source src>` (matches engine resolveMediaElementSrc). */
function mediaHasResolvableSrc(tag: OpenTag, tags: readonly OpenTag[]): boolean {
  if (readAttr(tag.raw, "src")) return true;
  const end = tag.closeIndex ?? tag.endIndex;
  if (end == null) return false;
  return tags.some(
    (child) =>
      child.name === "source" &&
      child.index > tag.index &&
      child.index < end &&
      Boolean(readAttr(child.raw, "src")),
  );
}

function classNamesFromAttr(classAttr: string | null): string[] {
  if (!classAttr) return [];
  return classAttr.split(/\s+/).filter(Boolean);
}

type MediaSelectorIndex = {
  ids: Set<string>;
  classes: Set<string>;
  hasVideo: boolean;
  hasAudio: boolean;
};

function selectorTargetsManagedMedia(selector: string, mediaIndex: MediaSelectorIndex): boolean {
  const normalized = selector.trim();
  if (!normalized) return false;
  if (mediaIndex.hasVideo && /\bvideo\b/i.test(normalized)) return true;
  if (mediaIndex.hasAudio && /\baudio\b/i.test(normalized)) return true;
  for (const mediaId of mediaIndex.ids) {
    const escapedId = escapeRegExp(mediaId);
    if (
      new RegExp(`#${escapedId}(?![\\w-])`).test(normalized) ||
      normalized.includes(`[id="${mediaId}"]`) ||
      normalized.includes(`[id='${mediaId}']`)
    ) {
      return true;
    }
  }
  for (const className of mediaIndex.classes) {
    if (new RegExp(`\\.${escapeRegExp(className)}(?![\\w-])`).test(normalized)) {
      return true;
    }
  }
  return false;
}

function findImperativeMediaControlFindings(ctx: LintContext): HyperframeLintFinding[] {
  const findings: HyperframeLintFinding[] = [];
  const mediaTags = ctx.tags.filter((tag) => tag.name === "video" || tag.name === "audio");
  const mediaIndex: MediaSelectorIndex = {
    ids: new Set(
      mediaTags.map((tag) => readAttr(tag.raw, "id")).filter((id): id is string => Boolean(id)),
    ),
    classes: new Set(mediaTags.flatMap((tag) => classNamesFromAttr(readAttr(tag.raw, "class")))),
    hasVideo: mediaTags.some((tag) => tag.name === "video"),
    hasAudio: mediaTags.some((tag) => tag.name === "audio"),
  };

  if (mediaTags.length === 0 || ctx.scripts.length === 0) return findings;

  const imperativeHint = /\b(?:play|pause|currentTime|muted)\b/;
  for (const script of ctx.scripts) {
    if (!imperativeHint.test(script.content)) continue;
    const code = stripJsCode(script.content);
    const mediaVars = new Map<string, string | undefined>();
    const assignmentPatterns = [
      {
        pattern:
          /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:document|window\.document)\.getElementById\(\s*["']([^"']+)["']\s*\)/g,
        variableIndex: 1,
        targetIndex: 2,
      },
      {
        pattern:
          /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:document|window\.document)\.querySelector\(\s*(["'])([\s\S]*?)\2\s*\)/g,
        variableIndex: 1,
        targetIndex: 3,
      },
    ];

    for (const { pattern, variableIndex, targetIndex } of assignmentPatterns) {
      let match: RegExpExecArray | null;
      while ((match = pattern.exec(script.content)) !== null) {
        if (code[match.index] !== script.content[match.index]) continue;
        const variableName = match[variableIndex];
        const target = match[targetIndex];
        if (!variableName || !target) continue;
        if (mediaIndex.ids.has(target) || selectorTargetsManagedMedia(target, mediaIndex)) {
          mediaVars.set(variableName, mediaIndex.ids.has(target) ? target : undefined);
        }
      }
    }

    const directIdPatterns = [
      {
        pattern:
          /\b(?:document|window\.document)\.getElementById\(\s*["']([^"']+)["']\s*\)\s*(?:\?\.|\.)\s*play\s*(?:\?\.\s*)?\(/g,
        kind: "play()",
        targetIndex: 1,
      },
      {
        pattern:
          /\b(?:document|window\.document)\.getElementById\(\s*["']([^"']+)["']\s*\)\s*(?:\?\.|\.)\s*pause\s*(?:\?\.\s*)?\(/g,
        kind: "pause()",
        targetIndex: 1,
      },
      {
        pattern:
          /\b(?:document|window\.document)\.getElementById\(\s*["']([^"']+)["']\s*\)\.currentTime\s*=/g,
        kind: "currentTime",
        targetIndex: 1,
      },
      {
        pattern:
          /\b(?:document|window\.document)\.getElementById\(\s*["']([^"']+)["']\s*\)\.muted\s*=/g,
        kind: "muted assignment",
        targetIndex: 1,
      },
      {
        pattern:
          /\b(?:document|window\.document)\.querySelector\(\s*(["'])([\s\S]*?)\1\s*\)\s*(?:\?\.|\.)\s*play\s*(?:\?\.\s*)?\(/g,
        kind: "play()",
        targetIndex: 2,
      },
      {
        pattern:
          /\b(?:document|window\.document)\.querySelector\(\s*(["'])([\s\S]*?)\1\s*\)\s*(?:\?\.|\.)\s*pause\s*(?:\?\.\s*)?\(/g,
        kind: "pause()",
        targetIndex: 2,
      },
      {
        pattern:
          /\b(?:document|window\.document)\.querySelector\(\s*(["'])([\s\S]*?)\1\s*\)\.currentTime\s*=/g,
        kind: "currentTime",
        targetIndex: 2,
      },
      {
        pattern:
          /\b(?:document|window\.document)\.querySelector\(\s*(["'])([\s\S]*?)\1\s*\)\.muted\s*=/g,
        kind: "muted assignment",
        targetIndex: 2,
      },
    ];

    for (const { pattern, kind, targetIndex } of directIdPatterns) {
      let match: RegExpExecArray | null;
      while ((match = pattern.exec(script.content)) !== null) {
        if (code[match.index] !== script.content[match.index]) continue;
        const target = match[targetIndex];
        if (!target) continue;
        const elementId = mediaIndex.ids.has(target)
          ? target
          : selectorTargetsManagedMedia(target, mediaIndex)
            ? undefined
            : null;
        if (elementId === null) continue;
        findings.push({
          code: "imperative_media_control",
          severity: "error",
          message: `Inline <script> imperatively controls managed media via ${kind}. HyperFrames must own media play/pause/seek to keep preview, timeline, and renders deterministic.`,
          elementId: elementId || undefined,
          fixHint:
            "Remove imperative media play/pause/currentTime/muted control. Express timing with data-start/data-duration and media offsets like data-media-start or data-playback-start instead.",
          snippet: truncateSnippet(match[0]),
        });
      }
    }

    for (const [variableName, elementId] of mediaVars) {
      const escapedVar = escapeRegExp(variableName);
      const variablePatterns = [
        {
          pattern: new RegExp(
            `\\b${escapedVar}\\s*(?:\\?\\.|\\.)\\s*play\\s*(?:\\?\\.\\s*)?\\(`,
            "g",
          ),
          kind: "play()",
        },
        {
          pattern: new RegExp(
            `\\b${escapedVar}\\s*(?:\\?\\.|\\.)\\s*pause\\s*(?:\\?\\.\\s*)?\\(`,
            "g",
          ),
          kind: "pause()",
        },
        { pattern: new RegExp(`\\b${escapedVar}\\.currentTime\\s*=`, "g"), kind: "currentTime" },
        {
          pattern: new RegExp(`\\b${escapedVar}\\.muted\\s*=`, "g"),
          kind: "muted assignment",
        },
      ];
      for (const { pattern, kind } of variablePatterns) {
        let match: RegExpExecArray | null;
        while ((match = pattern.exec(script.content)) !== null) {
          if (code[match.index] !== script.content[match.index]) continue;
          findings.push({
            code: "imperative_media_control",
            severity: "error",
            message: `Inline <script> imperatively controls managed media via ${kind}. HyperFrames must own media play/pause/seek to keep preview, timeline, and renders deterministic.`,
            elementId,
            fixHint:
              "Remove imperative media play/pause/currentTime/muted control. Express timing with data-start/data-duration and media offsets like data-media-start or data-playback-start instead.",
            snippet: truncateSnippet(match[0]),
          });
        }
      }
    }
  }

  return findings;
}

function findRuntimeMediaSrcMutationFindings(ctx: LintContext): HyperframeLintFinding[] {
  let document: Document | null = null;
  const findings: HyperframeLintFinding[] = [];
  for (const script of ctx.scripts) {
    const mutations = extractMediaSrcMutations(script.content);
    if (mutations.length === 0) continue;
    document ??= parseHTML(ctx.source).document;
    for (const mutation of mutations) {
      let targets: Element[];
      try {
        const id = /^#[A-Za-z_][\w-]*$/.test(mutation.selector) ? mutation.selector.slice(1) : null;
        const idTarget = id ? document.getElementById(id) : null;
        targets = id
          ? idTarget
            ? [idTarget]
            : []
          : [...document.querySelectorAll(mutation.selector)];
      } catch {
        continue;
      }
      const mediaTargets = targets
        .map((element) => {
          const name = element.tagName.toLowerCase();
          if (name === "video" || name === "audio") return element;
          return name === "source" ? element.closest("video, audio") : null;
        })
        .filter((element): element is Element => element !== null);
      if (mediaTargets.length === 0) continue;
      findings.push({
        code: "media_runtime_src_mutation",
        severity: "warning",
        message: `Inline script mutates the source of existing managed media via ${mutation.operation === "src_assignment" ? ".src assignment" : "setAttribute('src', ...)"}. Browser probing can reconcile synchronous writes, but external or delayed writes can still diverge between preview and extraction.`,
        elementId: mediaTargets[0]?.getAttribute("id") || undefined,
        selector: mutation.selector,
        fixHint:
          "Author the final static src, or bind data-var-src to a declared image/string variable so the selected source is applied before media discovery and extraction.",
        snippet: truncateSnippet(mutation.raw),
      });
    }
  }
  return findings;
}

// HTML5 void elements cannot contain children, so they can never be a parent
// of a nested <video>. Skipping them avoids false positives where the linter
// looks for `</img>` and never finds it.
const VOID_ELEMENTS = new Set([
  "area",
  "base",
  "br",
  "col",
  "embed",
  "hr",
  "img",
  "input",
  "link",
  "meta",
  "source",
  "track",
  "wbr",
]);

type TimedWrapper = { name: string; id?: string; start: string; duration: string | null };

function timedWrapper(tag: OpenTag): TimedWrapper | null {
  if (tag.name === "video" || tag.name === "audio" || VOID_ELEMENTS.has(tag.name)) return null;
  // The composition root uses data-start as a playback anchor, not as a clip timer
  if (readDecodedAttr(tag.raw, "data-composition-id")) return null;
  const start = readAttr(tag.raw, "data-start");
  if (!start) return null;
  return {
    name: tag.name,
    id: readAttr(tag.raw, "id") || undefined,
    start,
    duration: readAttr(tag.raw, "data-duration"),
  };
}

function timedWrappersOfVideos(source: string, tags: OpenTag[]): Map<OpenTag, TimedWrapper> {
  const wrappers = new Map<OpenTag, TimedWrapper>();
  if (!tags.some((tag) => tag.name === "video")) return wrappers;
  const openByName = new Map<string, OpenTag[]>();
  const openTimed = new Map<OpenTag, TimedWrapper>();
  const closes = [...source.matchAll(/<\/([^\t\n\f\r />]+)>/g)];
  let nextClose = 0;
  for (const tag of tags) {
    for (; nextClose < closes.length && closes[nextClose]!.index < tag.index; nextClose += 1) {
      const closed = openByName.get(closes[nextClose]![1]!.toLowerCase())?.pop();
      if (closed) openTimed.delete(closed);
    }
    const innermost = tag.name === "video" ? [...openTimed.values()].at(-1) : undefined;
    if (innermost) wrappers.set(tag, innermost);
    const open = openByName.get(tag.name);
    if (open) open.push(tag);
    else openByName.set(tag.name, [tag]);
    const timed = timedWrapper(tag);
    if (timed) openTimed.set(tag, timed);
  }
  return wrappers;
}

export const mediaRules: Array<(ctx: LintContext) => HyperframeLintFinding[]> = [
  findDataVolumeRangeFindings,
  findNestedMediaStartBasisFindings,
  findSpeedRampOnNonMediaFindings,
  // duplicate_media_id + duplicate_media_discovery_risk
  ({ tags }) => {
    const findings: HyperframeLintFinding[] = [];
    const mediaById = new Map<string, typeof tags>();
    const mediaFingerprintCounts = new Map<string, number>();

    for (const tag of tags) {
      if (!isMediaTag(tag.name)) continue;
      const elementId = readAttr(tag.raw, "id");
      if (elementId) {
        const existing = mediaById.get(elementId) || [];
        existing.push(tag);
        mediaById.set(elementId, existing);
      }
      const timedByEnclosingScene = !readAttr(tag.raw, "data-start");
      if (timedByEnclosingScene) continue;
      const fingerprint = [
        tag.name,
        readAttr(tag.raw, "src") || "",
        readAttr(tag.raw, "data-start") || "",
        readAttr(tag.raw, "data-duration") || "",
      ].join("|");
      mediaFingerprintCounts.set(fingerprint, (mediaFingerprintCounts.get(fingerprint) || 0) + 1);
    }

    for (const [elementId, mediaTags] of mediaById) {
      if (mediaTags.length < 2) continue;
      findings.push({
        code: "duplicate_media_id",
        severity: "error",
        message: `Media id "${elementId}" is defined multiple times.`,
        elementId,
        fixHint:
          "Give each media element a unique id so preview and producer discover the same media graph.",
        snippet: truncateSnippet(mediaTags[0]?.raw || ""),
      });
    }

    for (const [fingerprint, count] of mediaFingerprintCounts) {
      if (count < 2) continue;
      const [tagName, src, dataStart, dataDuration] = fingerprint.split("|");
      findings.push({
        code: "duplicate_media_discovery_risk",
        severity: "warning",
        message: `Detected ${count} matching ${tagName} entries with the same source/start/duration (src="${src}", data-start="${dataStart}", data-duration="${dataDuration}").`,
        fixHint: "Avoid duplicated media nodes that can be discovered twice during compilation.",
        snippet: truncateSnippet(
          `${tagName} src=${src} data-start=${dataStart} data-duration=${dataDuration}`,
        ),
      });
    }
    return findings;
  },

  // color_grading_* — grading is a structured media-only contract. Unknown
  // keys are ignored by the runtime, so catch them before an agent can report
  // controls that never actually rendered.
  ({ tags }) => {
    const findings: HyperframeLintFinding[] = [];
    for (const tag of tags) {
      const raw = readDecodedAttr(tag.raw, "data-color-grading");
      if (raw === null) continue;
      const elementId = readAttr(tag.raw, "id") || undefined;
      const report = (code: string, message: string, fixHint: string) => {
        findings.push({
          code,
          severity: "error",
          message,
          elementId,
          fixHint,
          snippet: truncateSnippet(tag.raw),
        });
      };
      if (
        tag.name !== COLOR_GROUP_TAG &&
        !(COLOR_GRADING_SOURCE_TAGS as readonly string[]).includes(tag.name)
      ) {
        report(
          "color_grading_non_media",
          `data-color-grading on <${tag.name}> has no effect. The shader runtime only grades real <video>, <img> and <canvas> elements.`,
          "Move the grading attribute to the real <video>, <img> or <canvas> element. Do not attach it to a wrapper or CSS background.",
        );
        continue;
      }

      const trimmed = raw.trim();
      if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        report(
          "color_grading_invalid_json",
          "data-color-grading contains malformed JSON and will not render.",
          'Use valid JSON, for example {"preset":"skin-soft","intensity":0.6,"adjust":{"highlights":-0.08}}.',
        );
        continue;
      }
      for (const issue of validateColorGradingContract(parsed)) {
        report(
          "color_grading_invalid_structure",
          `data-color-grading ${issue.path} ${issue.message}.`,
          issue.hint ??
            "Use the documented media-treatment contract and correct or remove the invalid value.",
        );
      }
    }
    return findings;
  },

  // video_missing_muted
  ({ tags }) => {
    const findings: HyperframeLintFinding[] = [];
    for (const tag of tags) {
      if (tag.name !== "video") continue;
      const hasMuted = hasAttrName(tag.raw, "muted");
      const hasDeclaredAudio = readAttr(tag.raw, "data-has-audio") === "true";
      const declaresAudioState = hasAttrName(tag.raw, "data-has-audio");
      if (!hasMuted && !declaresAudioState && readAttr(tag.raw, "data-start")) {
        const elementId = readAttr(tag.raw, "id") || undefined;
        findings.push({
          code: "video_missing_muted",
          severity: "error",
          message: `<video${elementId ? ` id="${elementId}"` : ""}> has data-start but declares neither muted nor data-has-audio. If the file has sound, add data-has-audio="true" (the sound stays on this clip). If it is silent, add muted.`,
          elementId,
          fixHint:
            'Add data-has-audio="true" when the file has sound (recommended: it keeps picture and sound on one clip), or add `muted` for silent footage.',
          snippet: truncateSnippet(tag.raw),
        });
      }
      if (hasMuted && hasDeclaredAudio) {
        const elementId = readAttr(tag.raw, "id") || undefined;
        findings.push({
          code: "video_muted_with_declared_audio",
          severity: "error",
          message: `<video${elementId ? ` id="${elementId}"` : ""}> declares data-has-audio="true" but also has muted. Studio preview will silence the video audio.`,
          elementId,
          fixHint:
            'Remove the `muted` attribute if this video should be audible, or remove data-has-audio="true" and use data-volume="0" for silent visual video.',
          snippet: truncateSnippet(tag.raw),
        });
      }
    }
    return findings;
  },

  // video_nested_in_timed_element
  ({ source, tags }) => {
    const findings: HyperframeLintFinding[] = [];
    const wrappers = timedWrappersOfVideos(source, tags);
    for (const tag of tags) {
      if (tag.name !== "video") continue;
      if (!readAttr(tag.raw, "data-start")) continue;
      const parent = wrappers.get(tag);
      if (!parent) continue;
      findings.push({
        code: "video_nested_in_timed_element",
        severity: "error",
        message: `<video> with data-start is nested inside <${parent.name}${parent.id ? ` id="${parent.id}"` : ""}> which also has data-start. The frame extractor resolves the video's start from its own data-start without the wrapper's offset, while visibility uses the wrapper's window, so the two disagree: the clip shows the wrong source frames and then disappears partway through its slot.`,
        elementId: readAttr(tag.raw, "id") || undefined,
        fixHint:
          "A <video> takes no timing from its wrapper: time the <video> and leave the wrapper untimed (remove its data-start; it only places or animates), or move the <video> up to be a direct child of the stage.",
        snippet: truncateSnippet(tag.raw),
      });
    }
    return findings;
  },

  // self_closing_media_tag
  ({ source }) => {
    const findings: HyperframeLintFinding[] = [];
    const selfClosingMediaRe = /<(audio|video)\b[^>]*\/>/gi;
    let scMatch: RegExpExecArray | null;
    while ((scMatch = selfClosingMediaRe.exec(source)) !== null) {
      const tagName = scMatch[1] || "audio";
      const elementId = readAttr(scMatch[0], "id") || undefined;
      findings.push({
        code: "self_closing_media_tag",
        severity: "error",
        message: `Self-closing <${tagName}/> is invalid HTML. The browser will leave the tag open, swallowing all subsequent elements as invisible fallback content. This makes compositions INVISIBLE.`,
        elementId,
        fixHint: `Change <${tagName} .../> to <${tagName} ...></${tagName}>. Media elements MUST have explicit closing tags.`,
        snippet: truncateSnippet(scMatch[0]),
      });
    }
    return findings;
  },

  // media_src_kind_mismatch
  findMediaSrcKindMismatchFindings,

  // placeholder_media_url
  ({ tags }) => {
    const findings: HyperframeLintFinding[] = [];
    const PLACEHOLDER_DOMAINS =
      /\b(placehold\.co|placeholder\.com|placekitten\.com|picsum\.photos|example\.com|via\.placeholder\.com|dummyimage\.com)\b/i;
    for (const tag of tags) {
      if (!isMediaTag(tag.name)) continue;
      const src = readAttr(tag.raw, "src");
      if (!src) continue;
      if (PLACEHOLDER_DOMAINS.test(src)) {
        const elementId = readAttr(tag.raw, "id") || undefined;
        findings.push({
          code: "placeholder_media_url",
          severity: "error",
          message: `<${tag.name}${elementId ? ` id="${elementId}"` : ""}> uses a placeholder URL that will 404 at render time: ${src.slice(0, 80)}`,
          elementId,
          fixHint: "Replace with a real media URL. Placeholder domains will 404 at render time.",
          snippet: truncateSnippet(tag.raw),
        });
      }
    }
    return findings;
  },

  // base64_media_prohibited
  ({ source }) => {
    const findings: HyperframeLintFinding[] = [];
    const base64MediaSrcRe = /\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)')/gi;
    const base64MediaValueRe = /^data:(?:audio|video)\/[^,]*?;base64,([A-Za-z0-9+/=\t\n\f\r ]*)$/i;
    let b64Match: RegExpExecArray | null;
    while ((b64Match = base64MediaSrcRe.exec(source)) !== null) {
      const src = b64Match[1] ?? b64Match[2] ?? "";
      const dataMatch = base64MediaValueRe.exec(src);
      if (!dataMatch) continue;
      const payload = (dataMatch[1] ?? "").replace(/[\t\n\f\r ]/g, "");
      if (payload.length < 20) continue;
      const sample = payload.slice(0, 200);
      const uniqueChars = new Set(sample.replace(/[A-Za-z0-9+/=]/g, (c) => c)).size;
      const dataSize = Math.round((payload.length * 3) / 4);
      const isSuspicious = uniqueChars < 15 || (dataSize > 1000 && dataSize < 50000);
      findings.push({
        code: "base64_media_prohibited",
        severity: "error",
        message: `Inline base64 audio/video detected (${(dataSize / 1024).toFixed(0)} KB)${isSuspicious ? ", likely fabricated data" : ""}. Base64 media is prohibited: it bloats file size and breaks rendering.`,
        fixHint:
          "Use a relative path (assets/music.mp3) or HTTPS URL for the audio/video src. Never embed media as base64.",
        snippet: truncateSnippet(src.slice(0, 80) + "..."),
      });
    }
    return findings;
  },

  // media_missing_data_start + media_missing_id + media_missing_src + media_preload_none
  ({ source, tags }) => {
    const findings: HyperframeLintFinding[] = [];
    const wrappers = timedWrappersOfVideos(source, tags);
    for (const tag of tags) {
      if (tag.name !== "video" && tag.name !== "audio") continue;
      const hasDataStart = readAttr(tag.raw, "data-start");
      const hasId = readAttr(tag.raw, "id");
      const hasSrc = mediaHasResolvableSrc(tag, tags);
      if (hasSrc && !hasDataStart) {
        const wrapper = wrappers.get(tag);
        findings.push({
          code: "media_missing_data_start",
          severity: "error",
          message: `<${tag.name}${hasId ? ` id="${hasId}"` : ""}> has src but no data-start. HyperFrames cannot own playback for untimed media, so preview and render behavior can diverge.`,
          elementId: hasId || undefined,
          fixHint: wrapper
            ? `This <${tag.name}> sits inside the timed <${wrapper.name}${wrapper.id ? ` id="${wrapper.id}"` : ""}> (data-start="${wrapper.start}") and takes no timing from it, so without its own data-start it plays from composition time 0, and a data-start on it would clash with the wrapper's. Move the <${tag.name}> out as a direct child of the stage and give it that wrapper's data-start="${wrapper.start}"${wrapper.duration ? ` and data-duration="${wrapper.duration}"` : ""}.`
            : `Add data-start="0" (or the intended start time) and data-duration if the clip should stop before the source ends.`,
          snippet: truncateSnippet(tag.raw),
        });
      }
      if (hasDataStart && !hasId) {
        findings.push({
          code: "media_missing_id",
          severity: "error",
          message: `<${tag.name}> has data-start but no id attribute. The renderer requires id to discover media elements, so this ${tag.name === "audio" ? "audio will be SILENT" : "video will be FROZEN"} in renders.`,
          fixHint: `Add a unique id attribute: <${tag.name} id="my-${tag.name}" ...>`,
          snippet: truncateSnippet(tag.raw),
        });
      }
      if (hasDataStart && hasId && !hasSrc) {
        const varSrc = readAttr(tag.raw, "data-var-src");
        if (varSrc) {
          // Variable-bound media without a fallback still renders when the
          // variable resolves, but a render without a value can't load the
          // media, and the audio pipeline discovers tracks from the AUTHORED
          // src — warn instead of hard-failing the binding pattern.
          findings.push({
            code: "media_variable_src_no_fallback",
            severity: "warning",
            message: `<${tag.name} id="${hasId}"> relies on data-var-src="${varSrc}" with no fallback src. Renders without a "${varSrc}" value cannot load this media, and audio extraction reads the authored src.`,
            elementId: hasId,
            fixHint: `Add a fallback src the composition can render with when the variable is not provided.`,
            snippet: truncateSnippet(tag.raw),
          });
        } else {
          findings.push({
            code: "media_missing_src",
            severity: "error",
            message: `<${tag.name} id="${hasId}"> has data-start but no src (on the element or a <source> child). The renderer cannot load this media.`,
            elementId: hasId,
            fixHint: `Add src on the <${tag.name}> element, or a <source src="..."> child.`,
            snippet: truncateSnippet(tag.raw),
          });
        }
      }
      if (readAttr(tag.raw, "preload") === "none") {
        findings.push({
          code: "media_preload_none",
          severity: "warning",
          message: `<${tag.name}${hasId ? ` id="${hasId}"` : ""}> has preload="none" which prevents the renderer from loading this media. The compiler strips it for renders, but preview may also have issues.`,
          elementId: hasId || undefined,
          fixHint: `Remove preload="none" or change to preload="auto". The framework manages media loading.`,
          snippet: truncateSnippet(tag.raw),
        });
      }
    }
    return findings;
  },

  // media_crossorigin_breaks_preview — `crossorigin` on <video>/<audio> forces a
  // CORS-checked fetch. The server-side renderer downloads media directly (no CORS),
  // so it always works there; but Studio preview runs in the browser, where a media
  // host that omits Access-Control-Allow-Origin silently fails the load — the media
  // shows BLANK/black in preview while renders look fine, hiding the bug. Plain
  // displayed media never needs crossorigin; it's only required to read pixels/samples
  // back (canvas/WebGL texture, WebAudio createMediaElementSource) AND only when the
  // host is known CORS-enabled.
  ({ tags }) => {
    const findings: HyperframeLintFinding[] = [];
    for (const tag of tags) {
      if (tag.name !== "video" && tag.name !== "audio") continue;
      if (!hasAttrName(tag.raw, "crossorigin")) continue;
      const elementId = readAttr(tag.raw, "id") || undefined;
      findings.push({
        code: "media_crossorigin_breaks_preview",
        severity: "error",
        message: `<${tag.name}${elementId ? ` id="${elementId}"` : ""}> has crossorigin, which forces a CORS-checked fetch. If the media host omits Access-Control-Allow-Origin, the load silently fails in Studio preview (media shows BLANK/black) while server-side renders still work, which hides the bug.`,
        elementId,
        fixHint:
          "Remove the crossorigin attribute unless you read the media back via canvas/WebGL/WebAudio AND the host is known to send CORS headers. Plain displayed media never needs it.",
        snippet: truncateSnippet(tag.raw),
      });
    }
    return findings;
  },

  // video_audio_double_source — catches audible <video> paired with a separate
  // <audio> pointing to the same file, which causes double playback at runtime
  ({ tags }) => {
    const findings: HyperframeLintFinding[] = [];
    type Source = { id?: string; raw: string };
    const videos: Array<[string, Source]> = [];
    const audios: Array<[string, Source]> = [];

    for (const tag of tags) {
      if (!readAttr(tag.raw, "data-start")) continue;
      const src = readAttr(tag.raw, "src");
      if (!src) continue;
      const source = { id: readAttr(tag.raw, "id") || undefined, raw: tag.raw };
      if (tag.name === "video") {
        if (isAudibleVideoTag(tag.raw)) videos.push([src, source]);
      } else if (tag.name === "audio" && readAttr(tag.raw, "data-timeline-role") !== "room-tone") {
        // A room tone plays another stretch of the file under the video's own sound to bridge a cut: it is meant.
        audios.push([src, source]);
      }
    }

    for (const [src, audioInfo] of audios) {
      const match = videos.find(
        ([videoSrc, video]) =>
          videoSrc === src &&
          mediaWindowsOverlap(mediaTimeWindow(video.raw), mediaTimeWindow(audioInfo.raw)),
      );
      if (!match) continue;
      const videoInfo = match[1];
      findings.push({
        code: "video_audio_double_source",
        severity: "error",
        message: `<audio${audioInfo.id ? ` id="${audioInfo.id}"` : ""}> and <video${videoInfo.id ? ` id="${videoInfo.id}"` : ""}> both point to the same source at the same time. The unmuted video already provides audio, so the duplicate <audio> will cause double playback and echo.`,
        elementId: audioInfo.id,
        fixHint:
          "Remove the <audio> element and let the video carry its own sound (recommended), or mute the video (add `muted`) and keep the separate <audio> when picture and sound must be cut independently.",
        snippet: truncateSnippet(audioInfo.raw),
      });
    }
    return findings;
  },

  // imperative_media_control
  findImperativeMediaControlFindings,
  findRuntimeMediaSrcMutationFindings,

  // audio_volume_double_automation
  findVolumeDoubleAutomationFindings,

  // audio_volume_tween_overrides_gain
  findVolumeTweenOverridesGainFindings,

  // media_invalid_data_volume
  findInvalidDataVolumeFindings,
  // audio_carve_ungrouped_sources
  findCarveUngroupedSourcesFindings,

  // audio_group_no_members
  findAudioGroupNoMembersFindings,

  // audio_group_timing_attrs
  findAudioGroupTimingAttrFindings,

  // audio_group_carve_attr
  findAudioGroupCarveAttrFindings,

  // audio_group_holds_elements
  findAudioGroupHoldsElementsFindings,
  findLinkedClipFindings,
  findUnreadableAudioAttributeFindings,
];

/**
 * Tween values on `volume` are ABSOLUTE gains, not multipliers of the authored
 * `data-volume`: the probed keyframes replace that baseline outright, in
 * preview and in the render alike. So a clip carrying both plays at whatever
 * the tween names — `{ volume: 1 }` is 0 dB even on a clip the fader says is
 * at +5.8 dB, and Studio's fader gives no sign of it.
 *
 * Silent before this rule, and easier to hit since the fader gained +12 dB of
 * boost and `normalize-audio` writes into the very same attribute.
 */
function findVolumeTweenOverridesGainFindings(ctx: LintContext): HyperframeLintFinding[] {
  const boosted = ctx.tags
    .filter((tag) => isMediaTag(tag.name))
    // Absent means unity, as it does everywhere else. Reading it raw gave
    // `Number(null)` — 0, finite and not 1, so a clip with NO `data-volume`
    // cleared both filters and was reported as authored at silence. That is the
    // shape the docs recommend for a tweened clip, so the rule fired on exactly
    // the case it exists to bless.
    .map((tag) => ({ tag, volume: Number(readAttr(tag.raw, "data-volume") ?? "1") }))
    .filter((entry) => Number.isFinite(entry.volume) && entry.volume !== 1)
    // A lane silences the tween (its own rule says so) and scales by data-volume.
    .filter((entry) => !readDecodedAttr(entry.tag.raw, "data-automation"))
    .map((entry) => ({ ...entry, id: readAttr(entry.tag.raw, "id") }))
    .filter((entry): entry is typeof entry & { id: string } => Boolean(entry.id));
  if (boosted.length === 0) return [];

  const script = ctx.scripts.map((block) => stripJsComments(block.content)).join("\n");
  const findings: HyperframeLintFinding[] = [];
  for (const { tag, id, volume } of boosted) {
    if (!tweensVolumeInSameCall(script, id)) continue;
    const db = volume > 0 ? `${(20 * Math.log10(volume)).toFixed(1)} dB` : "silence";
    findings.push({
      code: "audio_volume_tween_overrides_gain",
      severity: "warning",
      message: `#${id} has data-volume="${volume}" (${db}) and a GSAP tween on \`volume\`. Tween values are absolute: they REPLACE this gain rather than scale it, so wherever the tween names a value the clip plays at that value, not at ${db}.`,
      elementId: id,
      fixHint:
        (volume === 0
          ? 'This clip is authored silent (`data-volume="0"`). To keep it silent, drop the volume tween; to let the tween carry the level, set `data-volume="1"` and choose its absolute volume targets deliberately. '
          : `Keep the level you set: use an absolute gain for each level the tween should reach. Use \`volume: ${volume}\` where it should reach this clip's authored level; keep \`volume: 0\` at endpoints intended to be silent. `) +
        "If the level is in doubt, measure the rendered file with `hyperframes audio render.mp4` (replace render.mp4 with your output file) before changing it.",
      snippet: truncateSnippet(tag.raw),
    });
  }
  return findings;
}

/** +12 dB as Studio's fader writes it; core's audio gain test keeps it equal to `MAX_AUDIO_GAIN`, which lint cannot import. */
export const MAX_DATA_VOLUME = 3.981072;

function gainText(gain: number): string {
  if (gain === 0) return "0 (silence)";
  const db = 20 * Math.log10(gain);
  const dbText = Math.abs(db) < 0.05 ? "0 dB" : `${db > 0 ? "+" : ""}${db.toFixed(1)} dB`;
  return `${Number(gain.toFixed(2))} (${dbText})`;
}

/** The runtime clamps `data-volume` to 0..+12 dB and plays a non-number at 1, silently: "80" meant as 80% is +12 dB. */
function findInvalidDataVolumeFindings(ctx: LintContext): HyperframeLintFinding[] {
  const findings: HyperframeLintFinding[] = [];
  for (const tag of ctx.tags) {
    if (tag.name !== "video" && tag.name !== "audio" && tag.name !== "hf-audio-group") continue;
    const raw = readAttr(tag.raw, "data-volume");
    if (raw === null) continue;
    const parsed = Number.parseFloat(raw);
    const value = raw.trim() !== "" && Number(raw) === parsed ? parsed : Number.NaN;
    if (value >= 0 && value <= MAX_DATA_VOLUME) continue;
    const plays = Number.isFinite(parsed) ? Math.max(0, Math.min(MAX_DATA_VOLUME, parsed)) : 1;
    const id = readAttr(tag.raw, "id");
    const problem = Number.isNaN(value)
      ? "is not a number"
      : "is outside the supported range of 0 to 3.98 (+12 dB)";
    findings.push({
      code: "media_invalid_data_volume",
      severity: "warning",
      message: `${id ? `#${id}` : `<${tag.name}>`} has data-volume="${raw}", which ${problem}, so it plays at ${gainText(plays)}.`,
      elementId: id || undefined,
      fixHint:
        'Write a linear gain from 0 (silence) to 3.98 (+12 dB), where 1 is the source level. For a percentage, divide by 100: 80% is `data-volume="0.8"`.',
      snippet: truncateSnippet(tag.raw),
    });
  }
  return findings;
}

/**
 * A track can have its volume shaped by an automation lane or by a GSAP tween,
 * and only the lane is heard: the runtime reads `data-automation` first and
 * never falls through to the probed tween. Both present means one of them is
 * silently doing nothing, which is invisible in the file and in preview.
 */
function findVolumeDoubleAutomationFindings(ctx: LintContext): HyperframeLintFinding[] {
  const automated = ctx.tags
    .filter((tag) => isMediaTag(tag.name))
    .map((tag) => ({ tag, automation: readDecodedAttr(tag.raw, "data-automation") }))
    .filter((entry) => entry.automation && /"target"\s*:\s*"volume"/.test(entry.automation))
    .map((entry) => ({ ...entry, id: readAttr(entry.tag.raw, "id") }))
    .filter((entry): entry is typeof entry & { id: string } => Boolean(entry.id));
  if (automated.length === 0) return [];

  const script = ctx.scripts.map((block) => stripJsComments(block.content)).join("\n");
  const findings: HyperframeLintFinding[] = [];
  for (const { tag, id } of automated) {
    // ponytail: a tween is recognised by a `volume` key appearing shortly after
    // the element's own selector, rather than by parsing the timeline. It reads
    // the same call the runtime's own probe would pick up, and the rule only
    // warns, so a miss costs nothing.
    // Scan to the end of the call the selector opened, rather than to the first
    // `)`. A chained timeline has no semicolon until the end of the whole chain,
    // so an unbounded run matched `volume` in a LATER `.to()` and named the
    // wrong element — but stopping at the first `)` instead silenced the rule
    // for any object holding a call, e.g.
    // `gsap.to("#bgm", { duration: fadeTime(2), volume: 0.2 })`, which is the
    // ordinary case rather than an exotic one. Counting depth keeps the match
    // inside the selector's own call AND lets it cross a nested one.
    const tweened = tweensVolumeInSameCall(script, id);
    if (!tweened) continue;
    findings.push({
      code: "audio_volume_double_automation",
      severity: "warning",
      message: `#${id} has both a volume automation lane and a GSAP tween on \`volume\`. The lane wins, and the tween is ignored in preview and in the render.`,
      elementId: id,
      fixHint:
        "Keep one of them: delete the volume lane to go back to tweening, or drop the tween and shape the level in the automation lane.",
      snippet: truncateSnippet(tag.raw),
    });
  }
  return findings;
}

/** A `rate` lane only retimes video and audio; anywhere else it is silently inert. */
function findSpeedRampOnNonMediaFindings(ctx: LintContext): HyperframeLintFinding[] {
  return ctx.tags
    .filter((tag) => tag.name !== "video" && tag.name !== "audio")
    .filter((tag) =>
      /"target"\s*:\s*"rate"/.test(readDecodedAttr(tag.raw, "data-automation") ?? ""),
    )
    .map((tag) => ({
      code: "speed_ramp_on_non_media",
      severity: "warning",
      message: `<${tag.name}> has a speed-ramp lane, but only <video> and <audio> clips can be retimed. The lane does nothing here.`,
      elementId: readAttr(tag.raw, "id") || undefined,
      fixHint:
        "Move the rate lane onto the <video> or <audio> clip, or retime an animation with a GSAP timeline instead.",
      snippet: truncateSnippet(tag.raw),
    }));
}

/**
 * A carve's `sources` naming two or more plain clip ids is the normative
 * mistake groups exist to prevent (groups doc §1.6): the list silently rots
 * when a voice clip is added or removed, since nothing re-derives it. Naming
 * a group instead means membership resolves at analysis time. Silent when
 * `sources` already names a group, or names at most one clip.
 */
function findCarveUngroupedSourcesFindings(ctx: LintContext): HyperframeLintFinding[] {
  const groupIds = new Set(
    ctx.tags.filter((tag) => tag.name === "hf-audio-group").map((tag) => readAttr(tag.raw, "id")),
  );

  const findings: HyperframeLintFinding[] = [];
  for (const tag of ctx.tags) {
    const raw = readDecodedAttr(tag.raw, "data-fx-carve");
    if (raw === null) continue;
    const trimmed = raw.trim();
    if (!trimmed.startsWith("{")) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    const sources = (parsed as { sources?: unknown }).sources;
    if (!Array.isArray(sources)) continue;
    const clipIds = sources.filter(
      (id): id is string => typeof id === "string" && !groupIds.has(id),
    );
    if (clipIds.length < 2) continue;

    const elementId = readAttr(tag.raw, "id") || undefined;
    findings.push({
      code: "audio_carve_ungrouped_sources",
      severity: "warning",
      message: `${elementId ? `#${elementId}'s` : "This"} carve names ${clipIds.length} voice clips directly (${clipIds.join(", ")}) instead of a group.`,
      elementId,
      fixHint:
        "Group the voice clips and carve against the group. A hand-rolled clip list silently rots when a clip is added.",
      snippet: truncateSnippet(tag.raw),
    });
  }
  return findings;
}

/** Timing attributes a bus must never carry. It has no clip window of its own:
 *  a group's automation clock is COMPOSITION time, and its members carry the
 *  timing. */
const AUDIO_GROUP_TIMING_ATTRS = ["data-start", "data-duration", "data-track-index"] as const;

/**
 * A bus nobody joined does nothing, silently.
 *
 * `resolveAudioGroups` builds groups from the MEMBERS (audio or audible video)
 * and only then looks for a matching `<hf-audio-group>` element, so a bus whose
 * id no clip names is dropped entirely — its fader, FX chain and automation
 * never reach preview or render, and nothing says so. One typo is enough:
 * `data-audio-group="voiceovr"` against `id="voiceover"` loses the authored bus
 * AND invents a phantom group at unity gain with no chain, which is what the
 * timeline then draws.
 */
function findAudioGroupNoMembersFindings(ctx: LintContext): HyperframeLintFinding[] {
  const memberGroupIds = new Set(
    ctx.tags
      .filter((tag) => tag.name === "audio" || (tag.name === "video" && isAudibleVideoTag(tag.raw)))
      .map((tag) => readAttr(tag.raw, "data-audio-group"))
      .filter((id): id is string => Boolean(id)),
  );

  // Only a file that declares SOME membership can be judged. `lintHyperframeHtml`
  // sees one file, and the studio's own group creation writes the bus into the
  // active composition while patching `data-audio-group` into each member's own
  // file (`timelineAudioGroupCreate`) — so a file carrying a bus and no members
  // at all is the ordinary cross-file shape. Firing there reported the studio's
  // own output as an error, and said "No clip carries `data-audio-group` at all"
  // about clips it simply could not see.
  if (memberGroupIds.size === 0) return [];
  const mayHaveCrossFileMembers = ctx.tags.some((tag) =>
    Boolean(readAttr(tag.raw, "data-composition-src")),
  );
  const declaredGroupIds = new Set(
    ctx.tags
      .filter((tag) => tag.name === "hf-audio-group")
      .map((tag) => readAttr(tag.raw, "id"))
      .filter((id): id is string => Boolean(id)),
  );
  const unmatchedMemberGroupIds = [...memberGroupIds].filter((id) => !declaredGroupIds.has(id));

  const findings: HyperframeLintFinding[] = [];
  for (const tag of ctx.tags) {
    if (tag.name !== "hf-audio-group") continue;
    // A bus with no id cannot be joined at all — a different mistake, and
    // `resolveAudioGroups` skips it when building its element map.
    const elementId = readAttr(tag.raw, "id");
    if (!elementId) continue;
    if (memberGroupIds.has(elementId)) continue;
    // A mixed file is still not closed-world: one bus may have local members
    // while another serves clips inside a referenced composition. The linter
    // cannot inspect that file here, so an unmatched bus is only provably empty
    // when this source has no cross-file composition hosts at all.
    if (mayHaveCrossFileMembers) continue;

    // Naming the near-misses is the whole value: the fix is almost always a
    // typo on one member, and the author is looking at the bus, not the clip.
    // Do not offer a correctly matched sibling bus as the fix for this one.
    // Only member ids with no declared bus are plausible typos.
    const nearby = unmatchedMemberGroupIds.filter((id) => id !== elementId);
    const suffix =
      nearby.length > 0
        ? ` Clips in this file name ${nearby.map((id) => `"${id}"`).join(", ")} instead.`
        : "";
    findings.push({
      code: "audio_group_no_members",
      severity: "error",
      message: `#${elementId} is an audio group no clip belongs to, so its fader, effect chain and automation are dropped.${suffix}`,
      elementId,
      fixHint: `Add \`data-audio-group="${elementId}"\` to the clips this bus is for, or delete the bus.`,
      snippet: truncateSnippet(tag.raw),
    });
  }
  return findings;
}

/**
 * Timing on a bus is meaningless — and it is how a phantom clip row appears.
 *
 * The preview runtime stamps `data-start`/`data-duration` on id'd children of
 * the composition root so they show up in the timeline; a bus caught by that
 * became a full-duration clip row above its own group header, draggable and
 * deletable (fixed in core). Timing PERSISTED into the file is the same shape
 * with none of the excuse: the render reads a group's `fxChain`, `automation`
 * and `volume` only, so these attributes change nothing and mislead the next
 * reader into thinking the bus has a window.
 */
function findAudioGroupTimingAttrFindings(ctx: LintContext): HyperframeLintFinding[] {
  const findings: HyperframeLintFinding[] = [];
  for (const tag of ctx.tags) {
    if (tag.name !== "hf-audio-group") continue;
    const present = AUDIO_GROUP_TIMING_ATTRS.filter((attr) => hasAttrName(tag.raw, attr));
    if (present.length === 0) continue;
    const elementId = readAttr(tag.raw, "id") || undefined;
    findings.push({
      code: "audio_group_timing_attrs",
      severity: "warning",
      message: `${elementId ? `#${elementId}` : "This audio group"} carries ${present.map((attr) => `\`${attr}\``).join(", ")}, which a bus has no use for: its members carry the timing and its automation clock is composition time.`,
      elementId,
      fixHint: `Remove ${present.map((attr) => `\`${attr}\``).join(", ")} from the group element.`,
      snippet: truncateSnippet(tag.raw),
    });
  }
  return findings;
}

/** A bus holds nothing; a self-closed `<hf-audio-group />` stays open in HTML and takes in every later sibling. */
function findAudioGroupHoldsElementsFindings(ctx: LintContext): HyperframeLintFinding[] {
  const findings: HyperframeLintFinding[] = [];
  for (const group of ctx.tags) {
    if (group.name !== "hf-audio-group") continue;
    const end = group.closeIndex ?? Number.POSITIVE_INFINITY;
    const held = ctx.tags.filter((tag) => tag.index > group.index && tag.index < end);
    if (held.length === 0) continue;
    const elementId = readAttr(group.raw, "id") || undefined;
    const first = readAttr(held[0]!.raw, "id");
    findings.push({
      code: "audio_group_holds_elements",
      severity: "warning",
      message:
        `${elementId ? `#${elementId}` : "This audio group"} holds ${held.length} element(s), ` +
        `starting with <${held[0]!.name}${first ? `#${first}` : ""}>. Being inside it routes no audio ` +
        "through the bus (only `data-audio-group` does), and while the group has `data-hidden` they are " +
        "hidden and silenced in preview and render.",
      elementId,
      fixHint:
        "Close the group with `</hf-audio-group>` right after its opening tag (`/>` does not close a custom " +
        "element), and give clips meant for this bus `data-audio-group`.",
      snippet: truncateSnippet(group.raw),
    });
  }
  return findings;
}

/**
 * A carve on a bus is half an effect, applied twice.
 *
 * `data-fx-carve` is a CLIP attribute. The bed being carved is one track, and
 * the level half of the analysis measures that track's own audio against the
 * voice — a bus has no `src`, so a carve there can only ever produce the
 * spectral half: filters with no level match.
 *
 * Worse, it stacks. A bus and a member clip are the same signal path, so a
 * carve on each puts the bed through both sets of filters — which is exactly
 * what happened when a bus labelled "Music bed" classified as one and carved
 * itself (fixed in Studio; this catches what was already written down).
 */
function findAudioGroupCarveAttrFindings(ctx: LintContext): HyperframeLintFinding[] {
  const findings: HyperframeLintFinding[] = [];
  for (const tag of ctx.tags) {
    if (tag.name !== "hf-audio-group") continue;
    if (!hasAttrName(tag.raw, "data-fx-carve")) continue;
    const elementId = readAttr(tag.raw, "id") || undefined;
    findings.push({
      code: "audio_group_carve_attr",
      severity: "warning",
      message: `${elementId ? `#${elementId}` : "This audio group"} carries \`data-fx-carve\`, which belongs on the clip being carved. A bus has no audio of its own to level-match against, and a carve here stacks with any its members already have.`,
      elementId,
      fixHint:
        "Remove `data-fx-carve` and the `fromCarve` nodes it wrote into this bus's `data-fx-chain`, and carve the bed clip instead.",
      snippet: truncateSnippet(tag.raw),
    });
  }
  return findings;
}

export const MAX_DATA_VOLUME = 3.98;

function findDataVolumeRangeFindings(ctx: LintContext): HyperframeLintFinding[] {
  const findings: HyperframeLintFinding[] = [];
  for (const tag of ctx.tags) {
    if (!isMediaTag(tag.name)) continue;
    const raw = readAttr(tag.raw, "data-volume");
    if (raw === null) continue;
    const trimmed = raw.trim();
    const parsed = trimmed.length === 0 ? Number.NaN : Number(trimmed);
    if (!Number.isFinite(parsed) || parsed < 0 || parsed > MAX_DATA_VOLUME) {
      const elementId = readAttr(tag.raw, "id") || undefined;
      findings.push({
        code: "media_invalid_data_volume",
        severity: "warning",
        message: `${elementId ? `#${elementId}` : `<${tag.name}>`} has data-volume="${raw}", which must be a finite number between 0 and ${MAX_DATA_VOLUME} (+12 dB).`,
        elementId,
        fixHint: `Set data-volume to a linear gain between 0 (silent) and ${MAX_DATA_VOLUME} (+12 dB), e.g. 1 for unity.`,
        snippet: truncateSnippet(tag.raw),
      });
    }
  }
  return findings;
}
