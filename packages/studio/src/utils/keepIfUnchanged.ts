/** The previous value when the next one serializes the same, so its readers keep a stable identity. */
export function keepIfUnchanged<T>(prev: T, next: T): T {
  return JSON.stringify(prev) === JSON.stringify(next) ? prev : next;
}
