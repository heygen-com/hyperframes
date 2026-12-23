import { afterEach, describe, expect, it, vi } from "vitest";
import type { AskRequest } from "./ask.js";

vi.mock("../auth/resolver.js", () => ({ resolveCredential: async () => ({}) }));
vi.mock("../auth/client.js", () => ({ buildAuthHeaders: () => ({}) }));
vi.mock("../cloud/auth.js", () => ({
  forceRefreshCredentials: async () => undefined,
  refreshIfNeeded: async (c: unknown) => c,
  resolveCloudBaseUrl: () => "https://api.example.com",
}));

const { HttpAsker } = await import("./ask.js");

describe("HttpAsker", () => {
  const question: AskRequest = {
    run_id: "r",
    job: "plan",
    attempt: 0,
    parts: [{ text: "x" }],
    refused: null,
  };

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("asks the Auto service's ask route, with no setting needed", async () => {
    vi.stubEnv("HF_AUTO_API_URL", undefined);
    const urls: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      urls.push(String(url));
      return new Response(JSON.stringify({ text: "{}", model: "m", last: true }), { status: 200 });
    });
    const answer = await new HttpAsker().ask(question);
    expect(answer.text).toBe("{}");
    expect(urls).toEqual(["https://cutroom-api.example.com/v1/hyperframes/auto/ask"]);
  });

  const refusing = (code: string, message: string) =>
    vi.stubGlobal(
      "fetch",
      async () => new Response(JSON.stringify({ error: { code, message } }), { status: 403 }),
    );

  it("tells someone on an API key to sign in, in words rather than the raw answer", async () => {
    refusing("hyperframes_subscription_required", "See plans: https://example.com/pricing");
    const refused = await new HttpAsker().ask(question).catch((err: unknown) => err);
    expect(refused).toMatchObject({
      code: "forbidden",
      message:
        "Auto needs a HyperFrames sign-in, and this run used an API key. Run `hyperframes auth login`, then run Auto again. See plans: https://example.com/pricing",
    });
  });

  it("repeats a refusal that is not JSON", async () => {
    vi.stubGlobal("fetch", async () => new Response("<h1>Bad gateway</h1>", { status: 502 }));
    const refused = await new HttpAsker().ask(question).catch((err: unknown) => err);
    expect(refused).toMatchObject({
      code: "service_error",
      message: "the Auto service answered 502: <h1>Bad gateway</h1>",
    });
  });

  it("repeats any other refusal as the service said it", async () => {
    refusing("hf_subscription_required", "This needs a plan.");
    const refused = await new HttpAsker().ask(question).catch((err: unknown) => err);
    expect(refused).toMatchObject({
      code: "forbidden",
      message:
        'the Auto service answered 403: {"error":{"code":"hf_subscription_required","message":"This needs a plan."}}',
    });
  });
});
