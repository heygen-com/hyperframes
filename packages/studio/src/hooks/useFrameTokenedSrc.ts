import { useEffect, useState } from "react";
import { underCurrentFrameToken } from "../player/lib/frameToken";

/** `url` under its project's current frame token once that comes; null until then, or when none comes. */
export function useFrameTokenedSrc(url: string, wanted = true): string | null {
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => {
    setSrc(null);
    if (!wanted) return;
    let live = true;
    void underCurrentFrameToken(url).then((under) => live && setSrc(under));
    return () => {
      live = false;
    };
  }, [url, wanted]);
  return src;
}
