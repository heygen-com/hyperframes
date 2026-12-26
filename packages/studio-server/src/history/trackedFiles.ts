export interface Tracked {
  hash: string;
  stat: string;
  read?: string;
}

/** Longer than any file system's time step (FAT's 2 s): a same-size rewrite inside one keeps its stat. */
export const RACY_MS = 2000;

export const statOf = (file: { size: number; mtimeMs: number; ctimeMs: number }) =>
  `${file.size}:${file.mtimeMs}:${file.ctimeMs}`;

export const fileTimeOf = (file: { mtimeMs: number; ctimeMs: number }) =>
  Math.max(file.mtimeMs, file.ctimeMs);

export class TrackedFiles extends Map<string, Tracked> {
  constructor(
    private readonly changed: () => void,
    private readonly seen: (path: string, hash: string) => void,
  ) {
    super();
  }
  override set(path: string, file: Tracked): this {
    const was = super.get(path);
    if (was?.hash !== file.hash || was.stat !== file.stat) this.changed();
    this.seen(path, file.hash);
    return super.set(path, file);
  }
  override delete(path: string): boolean {
    this.changed();
    return super.delete(path);
  }
}
