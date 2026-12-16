import { afterEach, describe, expect, it, vi } from "vitest";

async function loadWithEnv(env: Record<string, string>) {
  vi.resetModules();
  for (const [key, value] of Object.entries(env)) vi.stubEnv(key, value);
  return import("./studioApiFetch");
}

describe("studioApiFetch", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.resetModules();
  });

  it("sends Studio's requests without credentials, keeping the caller's options", async () => {
    const fetchMock = vi.fn(async () => new Response("ok"));
    vi.stubGlobal("fetch", fetchMock);
    const { studioApiFetch } = await loadWithEnv({});
    const signal = new AbortController().signal;

    await studioApiFetch("/api/projects/demo/history/step", { method: "POST", signal });

    expect(fetchMock).toHaveBeenCalledWith("/api/projects/demo/history/step", {
      method: "POST",
      signal,
      credentials: "omit",
    });
  });

  it.each([
    ["the CLI or Studio dev server", "http://localhost:5190/"],
    ["Desktop's own server", "http://127.0.0.1:43117/"],
    ["IPv6 loopback", "http://[::1]:8080/"],
  ])("leaves cookies out when Studio is served from %s", async (_, page) => {
    const fetchMock = vi.fn(async () => new Response("ok"));
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("location", new URL(page));
    const { studioApiFetch } = await loadWithEnv({});

    await studioApiFetch("/api/projects/demo/files/index.html");

    expect(fetchMock).toHaveBeenCalledWith("/api/projects/demo/files/index.html", {
      credentials: "omit",
    });
  });

  it("keeps same-origin cookies off loopback, where a proxy or tunnel may authenticate with them", async () => {
    const fetchMock = vi.fn(async () => new Response("ok"));
    vi.stubGlobal("fetch", fetchMock);
    vi.stubGlobal("location", new URL("https://studio.example.com/editor"));
    const { studioApiFetch } = await loadWithEnv({});

    await studioApiFetch("/api/projects/demo/files/index.html");

    expect(fetchMock).toHaveBeenCalledWith("/api/projects/demo/files/index.html", {
      credentials: "same-origin",
    });
  });

  it("sends same-origin credentials on loopback for a host that opted out", async () => {
    vi.stubGlobal("location", new URL("http://localhost:5190/"));
    const fetchMock = vi.fn(async () => new Response("ok"));
    vi.stubGlobal("fetch", fetchMock);
    const { studioApiFetch } = await loadWithEnv({
      VITE_STUDIO_API_SAME_ORIGIN_CREDENTIALS: "true",
    });

    await studioApiFetch("/api/projects/demo/files/index.html");

    expect(fetchMock).toHaveBeenCalledWith("/api/projects/demo/files/index.html", {
      credentials: "same-origin",
    });
  });

  describe("with the Studio key the preview put in the page", () => {
    const KEY = "d".repeat(64);
    const pageWithKey = () =>
      vi.stubGlobal("document", {
        querySelector: (selector: string) =>
          selector === 'meta[name="x-hyperframes-studio-key"]'
            ? { getAttribute: (name: string) => (name === "content" ? KEY : null) }
            : null,
      });

    it("sends the key on its own origin's requests and keeps the caller's headers", async () => {
      const fetchMock = vi.fn(async (..._args: unknown[]) => new Response("ok"));
      vi.stubGlobal("fetch", fetchMock);
      vi.stubGlobal("location", new URL("http://localhost:3002/"));
      pageWithKey();
      const { studioApiFetch, fetchWithoutCredentials } = await loadWithEnv({});

      await studioApiFetch("/api/share/bootstrap", { headers: { "x-other": "1" } });
      await fetchWithoutCredentials("/api/projects/demo/pcm/a.wav");

      const sent = fetchMock.mock.calls.map(
        (call) => new Headers((call[1] as RequestInit).headers),
      );
      expect(sent.map((headers) => headers.get("x-hyperframes-studio-key"))).toEqual([KEY, KEY]);
      expect(sent[0]?.get("x-other")).toBe("1");
    });

    it("never sends the key to another origin", async () => {
      const fetchMock = vi.fn(async (..._args: unknown[]) => new Response("ok"));
      vi.stubGlobal("fetch", fetchMock);
      vi.stubGlobal("location", new URL("http://localhost:3002/"));
      pageWithKey();
      const { studioApiFetch } = await loadWithEnv({});

      await studioApiFetch("http://localhost:3005/api/projects");

      expect(fetchMock).toHaveBeenCalledWith("http://localhost:3005/api/projects", {
        credentials: "omit",
      });
    });
  });
});
