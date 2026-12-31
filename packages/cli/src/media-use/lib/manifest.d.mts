export interface Reservation {
  id: string;
  localPath: string;
  markerPath: string;
  fullPath: string;
  write(bytes: string | Uint8Array): void;
}

export function writeNewFile(fullPath: string, bytes: string | Uint8Array): void;
export function indexPath(projectDir: string): string;
export function manifestPath(projectDir: string): string;
export function typeDirPath(projectDir: string, type: string): string;
export function allocateId(
  projectDir: string,
  type: string,
  ext: string,
): Omit<Reservation, "fullPath" | "write">;
export function withMediaLock<T>(projectDir: string, fn: () => T): T;
export function withReservedFileSync<T>(
  projectDir: string,
  type: string,
  ext: string,
  populate: (reservation: Reservation) => T,
): T;

export interface MediaRecord {
  id: string;
  type: string;
  path: string;
  source: string;
  description: string;
  duration?: number;
  provenance?: Record<string, unknown>;
}
export function recordInPlace(
  projectDir: string,
  record: {
    type: string;
    path: string;
    source: string;
    description?: string;
    duration?: number;
    provenance?: Record<string, unknown>;
  },
): MediaRecord;
