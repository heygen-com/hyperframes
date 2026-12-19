import { generatePixelDojo } from "./pixeldojo-client.mjs";

// Paid jobs are opt-in even when the default provider cascade is exhausted.
export function pixelDojoGenerator(type) {
  return async (intent, ctx) => {
    const provider = "pixeldojo." + type;
    if (ctx?.localOnly || !["pixeldojo", provider].includes(ctx?.provider)) return null;
    if (!intent.trim()) throw new Error("PixelDojo needs a text prompt");
    const video = type === "video";
    const model = video ? "p-video" : "p-image";
    const params = { prompt: intent, aspect_ratio: "16:9" };
    if (video) Object.assign(params, { duration: 5, resolution: "720p" });
    const { url, jobId } = await generatePixelDojo(model, params, video);
    return {
      url,
      ext: video ? ".mp4" : ".jpg",
      source: "generated",
      metadata: { description: intent, provider, provenance: { model, jobId } },
    };
  };
}
