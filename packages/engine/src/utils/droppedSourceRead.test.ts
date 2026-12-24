import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DroppedReadWatcher, ReadRetryBudget, retryDroppedReads } from "./droppedSourceRead.js";

const sawDrop = (stderr: string, succeeded = false, chunkChars = 7): boolean => {
  const watcher = new DroppedReadWatcher();
  for (let at = 0; at < stderr.length; at += chunkChars)
    watcher.read(stderr.slice(at, at + chunkChars));
  return watcher.sawDrop(stderr, succeeded);
};

// What each release printed for a request over https, the URL shortened as the kept stderr has it.
const URL = "https://store.example/a.mp4?…";
const TLS = "[tls @ 0x1] Error in the pull function.\n";
const TLS_EOF = "[tls @ 0x1] IO error: End of file\n";
const CUT = "[https @ 0x1] Stream ends prematurely at 0, should be 628143\n";
const TRUNCATED = "[mov,mp4,m4a,3gp,3g2,mj2 @ 0x1] moov atom not found\n";
const INVALID = `${URL} Invalid data found when processing input\n`;

describe("DroppedReadWatcher", () => {
  it.each([
    [
      "busy, 4.0 to 7.0",
      `[https @ 0x1] HTTP error 429 Too Many Requests\n${URL} Server returned 4XX\n`,
    ],
    ["failing", `[https @ 0x1] HTTP error 503 Service Unavailable\n${URL} Server returned 5XX\n`],
    ["failing, errors only", `${URL} Server returned 5XX Server Error reply\n`],
    ["dropped before an answer, 4.0 and 4.4", `${TLS}${URL} Input/output error\n`],
    ["dropped before an answer, 5.1 and 6.1", `${TLS}${TLS_EOF}${URL} End of file\n`],
    ["dropped before an answer, 8.0", `${TLS_EOF}${URL} End of file\n`],
    [
      "dropped before an answer, 8.1",
      `${TLS_EOF}[https @ 0x1] Error reading HTTP response: End of file\n${URL} End of file\n`,
    ],
    ["dropped after the headers", `${TLS_EOF}${CUT}${URL} Input/output error\n`],
    [
      "reset until it gave up",
      `[https @ 0x1] Will reconnect at 0 in 1 second(s), error=Connection reset by peer.\n${URL} Input/output error\n`,
    ],
    [
      "refused",
      `[tcp @ 0x1] Connection to tcp://store.example:443 failed: Connection refused\n${URL} Connection refused\n`,
    ],
    [
      "dropped, as ffmpeg says it",
      `${TLS_EOF}[in#0 @ 0x1] Error opening input: End of file\nError opening input file ${URL}\nError opening input files: End of file\n`,
    ],
  ])("sees a read that may pass later: %s", (_, stderr) => {
    expect(sawDrop(stderr)).toBe(true);
  });

  // Guards files that are broken and servers that refuse: another try cannot help them.
  it.each([
    ["not a video", `${TRUNCATED}${INVALID}`],
    // ffmpeg 6.1 on a Matroska file cut after 700 bytes, and on an MP4 cut inside its index.
    ["a Matroska file cut short", `${URL} Input/output error\n`],
    ["an MP4 file cut short", `${URL} End of file\n`],
    [
      "a file cut short, read again at its end",
      `[https @ 0x1] Will reconnect at 700 in 0 second(s), error=End of file.\n${URL} Input/output error\n`,
    ],
    ["403", `[https @ 0x1] HTTP error 403 Forbidden\n${URL} Server returned 403 Forbidden\n`],
    ["404", `[https @ 0x1] HTTP error 404 Not Found\n${URL} Server returned 404 Not Found\n`],
    ["412", `[https @ 0x1] HTTP error 412 Precondition Failed\n${URL} Server returned 4XX\n`],
    ["416", `[https @ 0x1] HTTP error 416 Range Not Satisfiable\n${URL} Server returned 4XX\n`],
    [
      "a certificate that is not trusted",
      `[tls @ 0x1] error:0A000086:SSL routines::certificate verify failed\n${URL} Input/output error\n`,
    ],
  ])("leaves alone: %s", (_, stderr) => {
    expect(sawDrop(stderr)).toBe(false);
  });

  it("counts a run that exited 0 only when bytes were lost for good", () => {
    const again = "[https @ 0x1] Will reconnect at 0 in 0 second(s), error=Input/output error.\n";
    expect(sawDrop(`${TLS_EOF}${CUT}${again}`, true)).toBe(false);
    expect(sawDrop(`${CUT}[h264 @ 0x2] left block unavailable\n${again}`, true)).toBe(false);
    expect(sawDrop(`${TLS_EOF}${CUT}`, true)).toBe(true);
    expect(sawDrop("[https @ 0x1] HTTP error 503 Service Unavailable\n", true)).toBe(true);
  });

  it("remembers a status the kept stderr no longer has", () => {
    const watcher = new DroppedReadWatcher();
    watcher.read("[https @ 0x1] HTTP error 503 Service Unavailable\n");
    expect(watcher.sawDrop("[h264 @ 0x2] error while decoding\n", false)).toBe(true);
  });
});

describe("retryDroppedReads", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());

  /** Runs reads that all start now and keep failing after `readMs` each, and gives the seconds until the last gave up. */
  async function giveUpAfter(reads: number, readMs: number, budget = new ReadRetryBudget()) {
    const startedAt = Date.now();
    let tries = 0;
    const work = Promise.all(
      Array.from({ length: reads }, () =>
        retryDroppedReads(
          budget,
          async () => {
            tries++;
            await new Promise((resolve) => setTimeout(resolve, readMs));
            return "dropped";
          },
          () => readMs,
        ),
      ),
    );
    await vi.runAllTimersAsync();
    await work;
    return { seconds: (Date.now() - startedAt) / 1000, tries };
  }

  it("gives up within 15 s, however many reads fail together", async () => {
    for (const reads of [1, 35]) {
      const { seconds, tries } = await giveUpAfter(reads, 50);
      expect(seconds).toBeLessThanOrEqual(15.1);
      expect(seconds).toBeGreaterThan(8);
      expect(tries / reads).toBeGreaterThanOrEqual(4);
      expect(tries / reads).toBeLessThanOrEqual(9);
    }
  });

  it("counts the time of slow reads, not only the waits", async () => {
    expect((await giveUpAfter(1, 6_000)).tries).toBeLessThanOrEqual(3);
    expect(await giveUpAfter(1, 30_000)).toMatchObject({ seconds: 30, tries: 1 });
  });

  it("tries once more, without a wait, after the limit is spent", async () => {
    const budget = new ReadRetryBudget();
    await giveUpAfter(1, 50, budget);
    expect(await giveUpAfter(3, 50, budget)).toEqual({ seconds: 0.05, tries: 3 });
  });

  it("does not run a file that is not linked again", async () => {
    const read = vi.fn(async () => "dropped");
    await retryDroppedReads(undefined, read, () => 0);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("stops waiting when the render is cancelled", async () => {
    const cancel = new AbortController();
    const read = vi.fn(async () => "dropped");
    const work = retryDroppedReads(new ReadRetryBudget(), read, () => 0, cancel.signal);
    await vi.advanceTimersByTimeAsync(1);
    cancel.abort();
    await work;
    expect(read.mock.calls.length).toBeLessThanOrEqual(2);
    expect(vi.getTimerCount()).toBe(0);
  });
});
