import { recordedHistoryDir, servedHistoryUrl } from "@hyperframes/studio-server/history";
import type { ActiveServer } from "../server/portUtils.js";
import { fetchLoopback, provesOwnerAt, studioApiUrl } from "./studioSelectionClient.js";

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);

interface PreviewDiscovery {
  historyRoot: string;
  findServer: (projectDir: string) => Promise<ActiveServer | null>;
  previewAnswerMs: number;
}

async function provenHolderUrl(
  projectDir: string,
  { historyRoot, previewAnswerMs }: PreviewDiscovery,
): Promise<string | null> {
  if (process.env.HYPERFRAMES_NO_PREVIEW_DISCOVERY === "1") return null;
  const home = await recordedHistoryDir(projectDir, historyRoot);
  const url = home ? await servedHistoryUrl(home) : undefined;
  if (!url || !URL.canParse(url)) return null;
  const { protocol, hostname, port } = new URL(url);
  if (protocol !== "http:" || !LOOPBACK.has(hostname)) return null;
  const signal = AbortSignal.timeout(previewAnswerMs);
  const answer = (target: string, init?: RequestInit) => fetchLoopback(target, { ...init, signal });
  return (await provesOwnerAt(hostname, Number(port), answer).catch(() => false)) ? url : null;
}

/** The routes of the preview that keeps this project's history: the one its lock names, else one a port scan finds. */
export async function previewHistoryRoute(
  projectDir: string,
  discovery: PreviewDiscovery,
): Promise<((path: string) => string) | null> {
  const holder = await provenHolderUrl(projectDir, discovery);
  if (holder) return (path) => `${holder}${path}`;
  const server = await discovery.findServer(projectDir);
  return server && ((path) => studioApiUrl(server, `history${path}`));
}
