import type { LeaseHolder } from "./types.js";

export class DriveSyncError extends Error {
  constructor(
    message: string,
    readonly code: string,
  ) {
    super(message);
    this.name = new.target.name;
  }
}

export class ApiError extends DriveSyncError {
  constructor(
    readonly status: number,
    readonly apiCode: string,
    readonly serverMessage: string,
    readonly body: unknown = null,
  ) {
    super(`The drive API answered ${status} ${apiCode}`, "api_error");
  }
}

export class RemoteError extends DriveSyncError {
  constructor(
    readonly status: number,
    readonly summary: string,
  ) {
    super(`Remote storage refused the request (${status} ${summary})`, "remote_error");
  }

  get isConflict(): boolean {
    return this.status === 409 && /(^|\/)conflict(\/|$)/.test(this.summary);
  }
}

export class LeaseHeldError extends DriveSyncError {
  constructor(readonly holder: LeaseHolder | null) {
    super("Someone else is editing this project.", "lease_held");
  }
}

export class LeaseUnavailableError extends DriveSyncError {
  constructor(readonly reason: string) {
    super(
      `Couldn't check whether anyone else is editing this project (${reason}).`,
      "lease_unavailable",
    );
  }
}

export class LeaseLostError extends DriveSyncError {
  constructor() {
    super("Lost the edit lock.", "lease_lost");
  }
}

export class UnsafePathError extends DriveSyncError {
  constructor(readonly path: string) {
    super("A path would land outside the project folder.", "unsafe_path");
  }
}

export class TooLargeError extends DriveSyncError {
  constructor(readonly path: string) {
    super("A file is too large to pull.", "too_large");
  }
}

export class RemoteChangedError extends DriveSyncError {
  constructor(readonly paths: string[]) {
    super(
      `${paths.length} files changed remotely since your last pull. Pull first, or use --force.`,
      "remote_changed",
    );
  }
}

export class LocalChangedError extends DriveSyncError {
  constructor(readonly path: string) {
    super(
      `${path} changed while it was uploading, so it wasn't saved. Run push again.`,
      "local_changed",
    );
  }
}

export class InterruptedError extends DriveSyncError {
  constructor() {
    super("Interrupted.", "interrupted");
  }
}

export class FolderError extends DriveSyncError {}
