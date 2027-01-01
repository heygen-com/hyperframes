export type RefusalKind =
  | "too_long"
  | "no_picture"
  | "clip_outside"
  | "not_video"
  | "unreadable_clip"
  | "no_transcript"
  | "no_page"
  | "no_clip_on_page"
  | "no_tool"
  | "link"
  | "special_file"
  | "outside"
  | "work_folder"
  | "no_style"
  | "page_unreadable"
  | "no_face"
  | "bad_answer";

export class Refused extends Error {
  constructor(
    message: string,
    readonly kind?: RefusalKind,
  ) {
    super(message);
  }
}

export const refusalOf = (err: unknown): { refusal?: RefusalKind } =>
  err instanceof Refused && err.kind ? { refusal: err.kind } : {};
