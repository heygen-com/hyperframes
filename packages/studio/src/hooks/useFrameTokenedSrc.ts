import { useCallback, useEffect, useState } from "react";
import { underCurrentFrameToken } from "../player/lib/frameToken";

type FrameTokenedSrc = { src: string | null; failed: boolean };
const WAITING: FrameTokenedSrc = { src: null, failed: false };

/** `url` under its project's current frame token once that comes; failed when none came by the deadline. */
export function useFrameTokenedSrc(
  url: string,
  wanted = true,
): FrameTokenedSrc & { retry: () => void } {
  const [state, setState] = useState(WAITING);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    setState(WAITING);
    if (!wanted) return;
    const reads = new AbortController();
    void underCurrentFrameToken(url, reads.signal).then((src) => {
      if (!reads.signal.aborted) setState({ src, failed: src === null });
    });
    return () => reads.abort();
  }, [url, wanted, attempt]);
  const retry = useCallback(() => setAttempt((n) => n + 1), []);
  return { ...state, retry };
}
