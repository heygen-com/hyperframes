import type { ModelContextTool } from "./types";

type Listener = () => void;

let published: ModelContextTool[] = [];
const listeners = new Set<Listener>();

/** The same tool objects the browser agent registration uses, so the in-app chat can call them. */
export function publishStudioToolSurface(tools: ModelContextTool[]): void {
  published = tools;
  for (const listener of listeners) listener();
}

export function clearStudioToolSurface(tools: ModelContextTool[]): void {
  if (published !== tools) return;
  published = [];
  for (const listener of listeners) listener();
}

export function subscribeStudioToolSurface(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function readStudioToolSurface(): ModelContextTool[] {
  return published;
}
