import { terminalText } from "@hyperframes/core";
import {
  ApiError,
  DriveSyncError,
  LeaseHeldError,
  LeaseLostError,
  InterruptedError,
  LeaseUnavailableError,
  RemoteChangedError,
  RemoteError,
  TooLargeError,
  UnsafePathError,
} from "./sync/errors.js";

export interface Described {
  title: string;
  hint?: string;
}

const clean = (text: string): string => terminalText(text);

function apiMessage(error: ApiError): string {
  if (error.status === 404 && error.apiCode === "not_enabled") {
    return "This feature isn't available for your workspace.";
  }
  if (error.status === 404) return "Project not found.";
  if (error.status === 403) {
    return clean(error.serverMessage) || "You can read this project but not edit it.";
  }
  if (error.status === 401) return "HeyGen rejected your sign-in. Run `hyperframes auth login`.";
  return `The drive API refused the request (${error.status}).`;
}

function holderText(holder: LeaseHeldError["holder"]): string {
  const who = clean(holder?.name || holder?.email || "someone");
  return holder?.expires_at ? `${who} (until ${clean(holder.expires_at)})` : who;
}

export function describeDriveError(error: unknown): Described {
  if (error instanceof LeaseHeldError) {
    return {
      title: `Someone else is editing this project: ${holderText(error.holder)}.`,
      hint: "Nothing was uploaded; your local changes are kept.",
    };
  }
  if (error instanceof LeaseUnavailableError) {
    return {
      title: `Couldn't check whether anyone else is editing this project (${clean(error.reason)}).`,
      hint: "Nothing was uploaded.",
    };
  }
  if (error instanceof InterruptedError)
    return { title: "Interrupted. Nothing more was uploaded." };
  if (error instanceof LeaseLostError) return { title: "Lost the edit lock. Run push again." };
  if (error instanceof RemoteChangedError) {
    return {
      title: `${error.paths.length} files changed remotely since your last pull. Pull first, or use --force.`,
      hint: "Nothing was uploaded.",
    };
  }
  if (error instanceof ApiError) return { title: apiMessage(error) };
  if (error instanceof RemoteError) {
    return { title: `The project's storage refused the request (${error.status}).` };
  }
  if (error instanceof UnsafePathError) {
    return { title: `Refusing to write outside the folder: ${clean(error.path)}` };
  }
  if (error instanceof TooLargeError) return { title: `Too large to pull: ${clean(error.path)}` };
  if (error instanceof DriveSyncError) return { title: clean(error.message) };
  const code = (error as NodeJS.ErrnoException | null)?.code;
  if (code === "ENOENT") return { title: "That folder doesn't exist." };
  return { title: clean(error instanceof Error ? error.message : String(error)) };
}
