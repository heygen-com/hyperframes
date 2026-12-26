import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DroppedReadWatcher, ReadRetryBudget, retryDroppedReads } from "./droppedSourceRead.js";

const RAN_MS = 60_000;
const stallOf = (stderr: string, succeeded = false): number | undefined => {
  const watcher = new DroppedReadWatcher();
  for (let at = 0; at < stderr.length; at += 7) watcher.read(stderr.slice(at, at + 7));
  return watcher.droppedAfterStall(stderr, succeeded, RAN_MS);
};
const sawDrop = (stderr: string, succeeded = false) => stallOf(stderr, succeeded) !== undefined;

// What each release printed for a request over https, the URL shortened as the kept stderr has it.
const URL = "https://store.example/a.mp4?…";
const TLS = "[tls @ 0x1] Error in the pull function.\n";
const TLS_EOF = "[tls @ 0x1] IO error: End of file\n";
const CUT = "[https @ 0x1] Stream ends prematurely at 9, should be 628143\n";
const AGAIN = "[https @ 0x1] Will reconnect at 9 in 0 second(s), error=Input/output error.\n";
const BUSY = "[https @ 0x1] HTTP error 503 Service Unavailable\n";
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

  const NO_ANSWER = "[https @ 0x1] Error reading HTTP response: End of file\n";
  const STILL_CUT = "[https @ 0x1] Stream ends prematurely at 9, should be 18446744073709551615\n";
  const DEAD_SESSION = "[tls @ 0x1] The specified session has been invalidated for some reason.\n";
  const RESET =
    "[https @ 0x1] Will reconnect at 9 in 0 second(s), error=Connection reset by peer.\n";
  const CUT_LATER = CUT.replace("at 9", "at 35385");
  const AGAIN_LATER = AGAIN.replace("at 9", "at 35385");
  it.each([
    ["reconnected", true, `${TLS_EOF}${CUT}${AGAIN}`],
    ["reconnected, another thread's line between", true, `${CUT}[h264 @ 0x2] left block\n${AGAIN}`],
    ["reconnected after a 503, 6.1", true, `${CUT}${AGAIN}${BUSY}${STILL_CUT}${AGAIN}`],
    ["the same over https", true, `${CUT}${AGAIN}${BUSY}${DEAD_SESSION}${AGAIN}`],
    ["the same, 4.0", true, `${AGAIN}${BUSY}${AGAIN}`],
    [
      "two cuts, each past a 503",
      true,
      `${AGAIN}${BUSY}${AGAIN}${CUT_LATER}${AGAIN_LATER}${BUSY}${AGAIN_LATER}`,
    ],
    ["an idle connection was closed, ffprobe 8.1", true, `${TLS_EOF}${NO_ANSWER}`],
    [
      "the last 503 ended it, 6.1",
      false,
      `${CUT}${AGAIN}${BUSY}${STILL_CUT}${AGAIN}${BUSY}${STILL_CUT}`,
    ],
    ["the first 503 ended it, 8.1", false, `${CUT}${AGAIN}${BUSY}`],
    ["never answered again, 6.1", false, `${TLS}${CUT}${AGAIN}${TLS}`],
    ["never answered again, 8.1", false, `${CUT}${AGAIN}${NO_ANSWER}`],
    ["a jump inside the file was refused", false, BUSY],
    ["a jump was refused, then a cut was repaired", false, `${BUSY}${CUT}${AGAIN}`],
    [
      "a jump was refused between two repaired cuts",
      false,
      `${CUT}${AGAIN}${BUSY}${CUT_LATER}${AGAIN_LATER}`,
    ],
    ["the same, 4.4 over https", false, `${TLS}${AGAIN}${BUSY}${TLS}${AGAIN_LATER}`],
    ["the same, 4.0", false, `${AGAIN}${BUSY}${AGAIN_LATER}`],
    ["the same, both cut at one byte", false, `${CUT}${AGAIN}${BUSY}${CUT}${AGAIN}`],
    ["the same, 4.4 over https, one byte", false, `${TLS}${AGAIN}${BUSY}${TLS}${AGAIN}`],
    ["the same, reset at one byte", false, `${RESET}${BUSY}${RESET}`],
    [
      "a jump was refused after it gave up reconnecting",
      false,
      `${CUT}${AGAIN}${BUSY}${STILL_CUT}${BUSY}${STILL_CUT}${AGAIN}`,
    ],
    ["did not reconnect", false, `${TLS_EOF}${CUT}`],
  ])("tells a whole read from a cut one when ffmpeg exits 0: %s", (_, whole, stderr) => {
    expect(sawDrop(stderr, true)).toBe(!whole);
  });

  it("remembers a status the kept stderr no longer has", () => {
    const watcher = new DroppedReadWatcher();
    watcher.read("[https @ 0x1] HTTP error 503 Service Unavailable\n");
    expect(watcher.droppedAfterStall("[h264 @ 0x2] error while decoding\n", false, 1)).toBe(0);
  });

  it("counts the time of a run only when the server went silent", () => {
    expect(stallOf(`${BUSY}${URL} Server returned 5XX\n`)).toBe(0);
    expect(stallOf(`${CUT}${AGAIN}${BUSY}`, true)).toBe(0);
    const silent = `[tls @ 0x1] IO error: Connection timed out\n${URL} Connection timed out\n`;
    expect(stallOf(silent)).toBe(RAN_MS);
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

  it("retries a read that ran for longer than the limit before it dropped", async () => {
    const budget = new ReadRetryBudget();
    const read = vi.fn(async () => {
      if (read.mock.calls.length > 1) return "";
      await new Promise((resolve) => setTimeout(resolve, RAN_MS));
      return `${BUSY}${URL} Server returned 5XX\n`;
    });
    const work = retryDroppedReads(budget, read, (stderr) => stallOf(stderr, stderr === ""));
    await vi.runAllTimersAsync();
    expect(await work).toBe("");
    expect(budget.spent).toBe(false);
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
