// fallow-ignore-file unused-class-member
import { AsyncLocalStorage } from "node:async_hooks";
import { withOwnerPaths } from "../services/ownerFiles.js";
import { ReadRetryBudget } from "./droppedSourceRead.js";
import { SourceFileChangedError, SourceFilesError } from "./sourceFileChanged.js";
import { shownFile } from "./withoutFileNames.js";

/** A linked source and the strong ETag every read of it must match. */
export interface SourceEtag {
  readonly url: string;
  readonly etag: string;
  /** The file's project path: errors name this, never the URL, which may be signed. */
  readonly path: string;
}

/** The server no longer has a linked source. */
export class SourceFileMissingError extends SourceFilesError {
  readonly code = "SOURCE_FILE_MISSING";
  readonly retryable = false;

  constructor(projectPaths: readonly string[]) {
    super("source file is no longer at its URL", projectPaths);
    this.name = "SourceFileMissingError";
  }
}

/** The server refused a linked source's URL. An expired signature looks like this: only a new URL can cure it. */
export class SourceUrlRefusedError extends SourceFilesError {
  readonly code = "SOURCE_URL_REFUSED";
  readonly retryable = false;

  constructor(projectPaths: readonly string[]) {
    super("the URL of a source file was refused (HTTP 403)", projectPaths);
    this.name = "SourceUrlRefusedError";
  }
}

export class InvalidSourceEtagError extends Error {
  readonly code = "INVALID_SOURCE_ETAG";
  readonly retryable = false;
  constructor(path: string, why: string) {
    super(`invalid etag for ${shownFile(path)}: ${why}`);
    this.name = "InvalidSourceEtagError";
    withOwnerPaths(this, [path]);
  }
}

// RFC 9110 etagc without obs-text: no quote, space, control character or line break can end the header.
const STRONG_ETAG = /^"[\x21\x23-\x7e]+"$/;

export function assertSourceEtag({ url, etag, path }: SourceEtag): void {
  if (typeof etag !== "string") throw new InvalidSourceEtagError(path, "it must be a string");
  if (/^W\//i.test(etag))
    throw new InvalidSourceEtagError(path, "If-Match never matches a weak ETag; pass a strong one");
  if (!STRONG_ETAG.test(etag))
    throw new InvalidSourceEtagError(path, "it must be one double-quoted strong ETag");
  if (!/^https?:\/\//i.test(url))
    throw new InvalidSourceEtagError(path, "only an http(s) URL can be read with an ETag");
}

interface EtagScope {
  readonly id: number;
  readonly sources: ReadonlyMap<string, SourceEtag>;
  /** Project paths by the HTTP status their reads were refused with. */
  readonly refused: Map<string, Set<string>>;
  readonly retries: ReadRetryBudget;
}

const REFUSALS = new Map<string, new (paths: readonly string[]) => Error>([
  ["412", SourceFileChangedError],
  ["404", SourceFileMissingError],
  ["403", SourceUrlRefusedError],
]);

// Scoped to one plan or chunk: two renders in a process may expect different versions of one URL.
const scope = new AsyncLocalStorage<EtagScope>();
let scopes = 0;

/** Reads of `sources` inside `work` send If-Match; a refused one (412, 404, 403) fails it, even if `work` recovered. */
export async function withSourceEtags<T>(
  sources: readonly SourceEtag[],
  work: () => Promise<T>,
): Promise<T> {
  if (sources.length === 0) return work();
  sources.forEach(assertSourceEtag);
  const refused: EtagScope["refused"] = new Map();
  const failIfRefused = () => {
    for (const [status, Refusal] of REFUSALS) {
      const paths = refused.get(status);
      if (paths) throw new Refusal([...paths].sort());
    }
  };
  const entries = new Map(sources.map((source) => [source.url, source]));
  let result: T;
  try {
    const retries = new ReadRetryBudget();
    result = await scope.run({ id: ++scopes, sources: entries, refused, retries }, work);
  } catch (error) {
    failIfRefused();
    throw error;
  }
  failIfRefused();
  return result;
}

/** The sources in force here, to hand to a worker thread. */
export function currentSourceEtags(): SourceEtag[] {
  return [...(scope.getStore()?.sources.values() ?? [])];
}

/** Options before an input that has an ETag. Both tools log the HTTP status of a refused read at `-v warning`, not at `error`. */
export function ifMatchArgs(input: string): string[] {
  const etag = sourceEtagOf(input);
  return etag === undefined ? [] : ["-headers", `If-Match: ${etag}\r\n`];
}

function sourceEtagOf(input: string): string | undefined {
  return scope.getStore()?.sources.get(input)?.etag;
}

export function sourceRetryBudget(inputs: readonly string[]): ReadRetryBudget | undefined {
  return inputs.some(sourceEtagOf) ? scope.getStore()?.retries : undefined;
}

export const sourceRetriesSpent = (): boolean => scope.getStore()?.retries.spent ?? false;

/** Tells apart reads that must not share a result: a shared read reports its refusal to one scope only. */
export function sourceVersionOf(input: string): string | undefined {
  const etag = sourceEtagOf(input);
  return etag && `${etag}:${scope.getStore()?.id}`;
}

/** Reads a process's stderr for a refused read of one of `inputs`; undefined when none of them has an ETag. */
export function sourceRefusalWatcher(
  inputs: readonly string[],
): ((chunk: string) => void) | undefined {
  const store = scope.getStore();
  const paths = inputs.flatMap((input) => store?.sources.get(input)?.path ?? []);
  if (!store || paths.length === 0) return undefined;
  let tail = "";
  return (chunk) => {
    const text = tail + chunk;
    for (const [, status = ""] of text.matchAll(/HTTP error (403|404|412)/g)) {
      store.refused.set(status, new Set([...(store.refused.get(status) ?? []), ...paths]));
    }
    tail = text.slice(-"HTTP error 412".length);
  };
}
