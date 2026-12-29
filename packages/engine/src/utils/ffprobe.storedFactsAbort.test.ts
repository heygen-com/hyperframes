import { afterEach, describe, expect, it, vi } from "vitest";
import { declareProbeFactsUrl, readProbeJson, readStoredFinalFrame } from "./ffprobe.js";

describe("a stopped render waiting for a URL's stored facts", () => {
  afterEach(() => vi.unstubAllGlobals());

  // The fetch is shared by the process, so cancelling it would leave every later render without the facts.
  it("leaves at once, and another render still gets the one fetch", async () => {
    const url = "https://media.example/clip.mp4";
    declareProbeFactsUrl(url, "https://media.example/clip.json");
    const ffprobe = { streams: [{ codec_type: "video" }], format: { format_name: "mov" } };
    let answer!: (response: Response) => void;
    const fetchFacts = vi.fn(() => new Promise<Response>((resolve) => (answer = resolve)));
    vi.stubGlobal("fetch", fetchFacts);
    const stop = new AbortController();
    const reason = new Error("render stopped");

    const json = readProbeJson(url, stop.signal);
    const finalFrame = readStoredFinalFrame(url, { videoStreamDurationSeconds: 1 }, stop.signal);
    const kept = readProbeJson(url, new AbortController().signal);
    stop.abort(reason);

    await expect(json).rejects.toBe(reason);
    await expect(finalFrame).rejects.toBe(reason);
    answer(new Response(JSON.stringify({ ffprobe })));
    expect(JSON.parse(await kept)).toEqual(ffprobe);
    expect(JSON.parse(await readProbeJson(url))).toEqual(ffprobe);
    expect(fetchFacts).toHaveBeenCalledTimes(1);
  });
});
