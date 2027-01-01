import type { HTTPRequest } from "puppeteer-core";

export const unanswered = (request: HTTPRequest) => request.response() === null;

export function countByKind(requests: readonly HTTPRequest[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const request of requests) {
    const kind = request.resourceType();
    counts.set(kind, (counts.get(kind) ?? 0) + 1);
  }
  return counts;
}
