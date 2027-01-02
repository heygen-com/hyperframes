import { audioFailureDiagnostics, NotMediaPayloadError, withOwnerPaths } from "@hyperframes/engine";
import { describe, expect, it } from "vitest";
import { sourceFailureHint } from "./sourceFailureHint.js";

function stageError(code: string, kinds: string[]): Error {
  return Object.assign(new Error(`Video extraction failed [${code}; ${kinds.join(",")}]`), {
    code,
    failures: kinds.map((kind) => ({ kind, count: 1 })),
  });
}

describe("sourceFailureHint", () => {
  it("names an unreadable audio file without printing a second terminal line", () => {
    const cause = Object.assign(new Error("Media type mismatch"), {
      code: "ASSET_MEDIA_TYPE_MISMATCH",
      files: [{ expected: "audio", path: "music\ntrack.aac" }],
    });
    const hint = sourceFailureHint(new Error("Compile failed", { cause }));
    expect(hint).toContain("track.aac");
    expect(hint).toContain("extension");
    expect(hint).toContain("rename");
    expect(hint).toContain("audio");
    expect(hint).not.toContain("\n");
  });

  it("tells the person to check a file FFmpeg could not read", () => {
    const hint = sourceFailureHint(stageError("VIDEO_SOURCE_UNRENDERABLE", ["invalid_media"]));
    expect(hint).toContain("ffprobe");
    expect(hint).toContain("still being written");
    expect(hint).not.toContain("--docker");
  });

  describe("when audio failed", () => {
    const blocked = (...reasons: string[]) =>
      Object.assign(new Error("Render blocked by 1 correctness warning"), {
        warnings: [
          {
            code: "audio_processing_failed",
            details: {
              audioFailures: audioFailureDiagnostics(
                reasons.map((reason) => ({
                  stage: "source",
                  reason,
                  owner: "user",
                  retryable: false,
                })),
              ),
              failureReasons: [...new Set(reasons)],
            },
          },
        ],
      });

    it("says to check the path, the folder and the permissions of a file it could not find or open", () => {
      const hint = sourceFailureHint(blocked("source_not_found"));
      expect(hint).toContain("<audio>");
      expect(hint).toContain("`src`");
      expect(hint).toContain("inside the project folder");
      expect(hint).toContain("permission to read");
      expect(hint).not.toContain("--docker");
    });

    it("stays quiet when a track failed for another reason, or for none", () => {
      expect(sourceFailureHint(blocked("source_not_found", "ffmpeg_failed"))).toBeNull();
      expect(sourceFailureHint(blocked())).toBeNull();
    });

    it("counts a decoding error that comes after 16 missing tracks", () => {
      const missing = Array.from({ length: 16 }, () => "source_not_found");
      expect(sourceFailureHint(blocked(...missing))).not.toBeNull();
      expect(sourceFailureHint(blocked(...missing, "invalid_media"))).toBeNull();
    });
  });

  it("names a missing file and a missing URL apart", () => {
    expect(
      sourceFailureHint(stageError("VIDEO_SOURCE_UNRENDERABLE", ["source_missing"])),
    ).toContain("is not there");
    expect(
      sourceFailureHint(stageError("VIDEO_SOURCE_UNRENDERABLE", ["download_not_found"])),
    ).toContain("404");
  });

  // Guards: a file damaged partway being answered with the generic "Try --docker" hint.
  it("tells the person to export a file that is damaged partway again", () => {
    const hint = sourceFailureHint(stageError("VIDEO_SOURCE_UNRENDERABLE", ["truncated_decode"]));
    expect(hint).toContain("damaged partway");
    expect(hint).not.toContain("--docker");
  });

  it("joins the hints when sources failed in different ways", () => {
    const hint = sourceFailureHint(
      stageError("VIDEO_SOURCE_UNRENDERABLE", ["invalid_media", "source_missing"]),
    );
    expect(hint).toContain("ffprobe");
    expect(hint).toContain("is not there");
  });

  it("finds the stage error behind a wrapping error", () => {
    const wrapped = new Error("Render failed", {
      cause: stageError("VIDEO_SOURCE_UNRENDERABLE", ["invalid_media"]),
    });
    expect(sourceFailureHint(wrapped)).toContain("ffprobe");
  });

  it("names the local video the compile-stage probe could not read", () => {
    const probeError = Object.assign(
      withOwnerPaths(
        new Error("[FFmpeg] ffprobe exit with code 1: moov atom not found [src=[path]]"),
        ["assets/video/take.mp4"],
      ),
      { mediaInputRejected: true },
    );
    const hint = sourceFailureHint(new Error("Render failed", { cause: probeError }));
    expect(hint).toContain("FFmpeg could not read assets/video/take.mp4");
    expect(hint).toContain('`ffprobe "assets/video/take.mp4"`');
    expect(hint).not.toContain("--docker");
  });

  it("does not blame the file when the probe itself could not run", () => {
    const probeError = withOwnerPaths(new Error("[FFmpeg] ffprobe not found [src=[path]]"), [
      "assets/video/take.mp4",
    ]);
    expect(sourceFailureHint(probeError)).toBeNull();
  });

  it("names the project file that holds a web page instead of a video", () => {
    const refused = withOwnerPaths(new NotMediaPayloadError(["0123456789abcdef"]), [
      "assets/video/take.mp4",
    ]);
    const hint = sourceFailureHint(new Error("Render failed", { cause: refused }));
    expect(hint).toContain("Not media: assets/video/take.mp4.");
    expect(hint).not.toContain("--docker");
  });

  it("explains a text payload whose file is not in the project", () => {
    const hint = sourceFailureHint(new NotMediaPayloadError(["0123456789abcdef"]));
    expect(hint).toContain("Not media: a file the composition links.");
  });

  it("leaves other failures to the generic hint", () => {
    expect(sourceFailureHint(new Error("Navigation timeout of 60000 ms exceeded"))).toBeNull();
    expect(
      sourceFailureHint(stageError("VIDEO_EXTRACTION_FAILED", ["ffmpeg_transient"])),
    ).toBeNull();
    expect(
      sourceFailureHint(stageError("VIDEO_SOURCE_UNRENDERABLE", ["invalid_media", "internal"])),
    ).toBeNull();
  });
});
