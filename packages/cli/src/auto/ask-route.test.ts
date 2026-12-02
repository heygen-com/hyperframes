import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../auth/resolver.js", () => ({ resolveCredential: async () => ({}) }));
vi.mock("../auth/client.js", () => ({ buildAuthHeaders: () => ({}) }));
vi.mock("../cloud/auth.js", () => ({
  forceRefreshCredentials: async () => undefined,
  refreshIfNeeded: async (c: unknown) => c,
  resolveCloudBaseUrl: () => "https://api.example.com",
}));

const { HttpAsker } = await import("./ask.js");

describe("HttpAsker", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("asks the Auto service's ask route, with no setting needed", async () => {
    const urls: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      urls.push(String(url));
      return new Response(JSON.stringify({ text: "{}", model: "m", last: true }), { status: 200 });
    });
    const answer = await new HttpAsker().ask({
      run_id: "r",
      job: "plan",
      attempt: 0,
      parts: [{ text: "x" }],
      refused: null,
    });
    expect(answer.text).toBe("{}");
    expect(urls).toEqual(["https://api.example.com/v1/hyperframes/auto/ask"]);
  });
});
