// A job submission spends PixelDojo credits. A transport failure must never
// turn into another paid submission, even if we did not receive the job ID.
export class PixelDojoError extends Error {}

export async function generatePixelDojo(model, params, video) {
  const key = process.env.PIXELDOJO_API_KEY?.trim();
  if (!key) throw new PixelDojoError("Set PIXELDOJO_API_KEY to use PixelDojo.");
  const deadline = AbortSignal.timeout(15 * 60_000);
  const api = async (path, body) => {
    const headers = new Headers({ authorization: "Bearer " + key });
    if (body) {
      headers.set("Idempotency-Key", crypto.randomUUID());
      headers.set("Content-Type", "application/json");
    }
    const response = await fetch("https://pixeldojo.ai/api/v1/" + path, {
      method: body ? "POST" : "GET",
      headers,
      body,
      redirect: "error",
      signal: AbortSignal.any([deadline, AbortSignal.timeout(120_000)]),
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error("PixelDojo request failed");
    }
    return response.json();
  };

  let id;
  try {
    const receipt = await api("models/" + model + "/run", JSON.stringify(params));
    if (!/^job_[a-zA-Z0-9_-]+$/.test(receipt.jobId)) throw new Error("Invalid receipt");
    id = receipt.jobId;
    while (!deadline.aborted) {
      const job = await api("jobs/" + encodeURIComponent(id));
      if (job.jobId !== id) break;
      if (job.status === "completed") {
        const url = video ? job.output?.video : job.output?.images?.[0];
        if (!url?.startsWith("https://")) break;
        return { url, jobId: id };
      }
      if (!["pending", "processing", "queued", "running"].includes(job.status)) break;
      await new Promise((resolve) => setTimeout(resolve, 3000));
    }
  } catch {
    // Do not include upstream response bodies, signed URLs or request headers.
  }
  throw new PixelDojoError(
    "Check PixelDojo activity before retrying" + (id ? " (" + id + ")" : ""),
  );
}
