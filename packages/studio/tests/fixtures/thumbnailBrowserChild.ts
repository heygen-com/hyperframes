// A Studio server stand-in: one thumbnail starts the shared Chrome, then the process waits to be killed.
import { generateThumbnail } from "../../vite.browser";

await generateThumbnail({
  project: { dir: process.cwd() },
  compPath: "index.html",
  seekTime: 0,
  previewUrl: "about:blank",
  width: 64,
  height: 36,
  outputWidth: 64,
  outputHeight: 36,
  format: "jpeg",
  signal: new AbortController().signal,
});
process.stdout.write("THUMBNAIL DONE\n");
setInterval(() => {}, 60_000);
