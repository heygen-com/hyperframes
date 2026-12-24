export interface DriveBinding {
  space_id: string;
  project_id: string;
  bound_at: string;
  nonce: string;
  folder_id: string | null;
  backend: string;
  account: string;
}

export interface IndexEntry {
  rev: string;
  hash: string;
  size: number;
  mtimeMs: number;
  hashedAt: number;
}

export interface DriveIndex {
  version: 1;
  files: Record<string, IndexEntry>;
}

export interface LocalFile {
  size: number;
  mtimeMs: number;
  hash: string;
  hashedAt: number;
}

export interface RemoteFile {
  rev: string;
  hash: string;
  size: number;
}

export interface ProjectToken {
  access_token: string;
  expires_in?: number;
  project_root: string;
  space_id?: string;
  project_id?: string;
  lane?: string;
}

export type TokenAccess = "read" | "edit";

export interface LeaseHolder {
  name?: string;
  email?: string;
  client_type?: string;
  expires_at?: string;
}

export type LeaseAnswer =
  | { kind: "acquired"; leaseId: string; ttlS?: number; renewed: boolean }
  | { kind: "held"; holder: LeaseHolder | null };

export interface LeasePort {
  acquire(): Promise<LeaseAnswer>;
  release(leaseId: string): Promise<void>;
}

export interface Clock {
  now(): number;
  every(run: () => void, ms: number): () => void;
  after(run: () => void, ms: number): () => void;
}

export interface Plan {
  upload: string[];
  download: string[];
  conflicts: string[];
  remoteChanged: string[];
  deletes: string[];
  adopt: string[];
  remoteRemoved: string[];
  forget: string[];
}
