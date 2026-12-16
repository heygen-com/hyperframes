import { promises as fs } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setupTempAuthEnv } from "./_test-utils.js";
import { persistFreshOAuth as persistAt } from "./oauth.js";
import { storeGeneration, type OAuthTokens } from "./store.js";

const persistFreshOAuth = async (tokens: OAuthTokens) => persistAt(tokens, await storeGeneration());
import { withMediaAuthEnvironment } from "./media-environment.js";
import { writeStore } from "./_test-utils.js";
import { loadProjectDotEnv } from "../utils/dotEnv.js";

describe("media-use authentication", () => {
  let fixture: Awaited<ReturnType<typeof setupTempAuthEnv>>;
  beforeEach(async () => {
    fixture = await setupTempAuthEnv();
  });
  afterEach(async () => {
    vi.unstubAllGlobals();
    await fixture.restore();
  });

  it("passes a fresh access token through a private, temporary Go credential file", async () => {
    await persistFreshOAuth({ access_token: "hf-access", refresh_token: "hf-refresh" });
    let path = "";
    await withMediaAuthEnvironment(async (env) => {
      path = join(env.HEYGEN_CONFIG_DIR!, "credentials");
      expect(env.HEYGEN_ACCESS_TOKEN).toBe("hf-access");
      expect(env.HEYGEN_API_BASE).toBe("https://api.heygen.com");
      expect(env.HEYGEN_API_KEY).toBeUndefined();
      const copied = JSON.parse(await fs.readFile(path, "utf8"));
      expect(copied.oauth.access_token).toBe("hf-access");
      expect(copied.oauth.refresh_token).toBeUndefined();
      if (process.platform !== "win32") {
        expect((await fs.stat(path)).mode & 0o777).toBe(0o600);
        expect((await fs.stat(env.HEYGEN_CONFIG_DIR!)).mode & 0o777).toBe(0o700);
      }
    });
    await expect(fs.stat(path)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await fs.readFile(join(fixture.dir, "credentials"), "utf8")).toContain("hf-refresh");
  });

  it("refreshes a token before a helper could outlive it", async () => {
    await persistFreshOAuth({
      access_token: "near-expiry",
      refresh_token: "hf-refresh",
      expires_at: new Date(Date.now() + 5 * 60 * 1000).toISOString(),
    });
    const fetchMock = vi.fn(
      async () =>
        new Response(
          JSON.stringify({ access_token: "refreshed", refresh_token: "rotated", expires_in: 3600 }),
          { status: 200, headers: { "content-type": "application/json" } },
        ),
    );
    vi.stubGlobal("fetch", fetchMock);
    await withMediaAuthEnvironment(async (env) => {
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(env.HEYGEN_ACCESS_TOKEN).toBe("refreshed");
      const copied = JSON.parse(
        await fs.readFile(join(env.HEYGEN_CONFIG_DIR!, "credentials"), "utf8"),
      );
      expect(copied.oauth.access_token).toBe("refreshed");
      expect(copied.oauth.refresh_token).toBeUndefined();
    });
    expect(await fs.readFile(join(fixture.dir, "credentials"), "utf8")).toContain("rotated");
  });

  it("passes the login, not HEYGEN_API_KEY, when both are present", async () => {
    await persistFreshOAuth({ access_token: "hf-access", refresh_token: "hf-refresh" });
    process.env["HEYGEN_API_KEY"] = "env-key";
    await withMediaAuthEnvironment(async (env) => {
      expect(env.HEYGEN_ACCESS_TOKEN).toBe("hf-access");
      expect(env.HEYGEN_API_KEY).toBeUndefined();
    });
  });

  /** Loads `name=key` from a project `.env`; `record` writes its received-files record. */
  async function projectEnvKey(key: string, record?: string, name = "HEYGEN_API_KEY") {
    const project = await fs.mkdtemp(join(fixture.dir, "project-"));
    await fs.writeFile(join(project, ".env"), `${name}=${key}\n`);
    if (record !== undefined) {
      await fs.mkdir(join(project, ".hyperframes"));
      await fs.writeFile(join(project, ".hyperframes", "received-files.json"), record);
    }
    loadProjectDotEnv(project, process.env, () => {});
  }

  describe.each([
    ["a folder with no received-files record", undefined],
    ["a received folder", JSON.stringify({ files: [".env"] })],
  ])("with a project .env key from %s", (_, record) => {
    it("passes the saved API key, and neither project key", async () => {
      await writeStore({ api_key: "saved-key" });
      await projectEnvKey(`media-saved-${String(record)}`, record);
      await projectEnvKey(`media-alias-${String(record)}`, record, "HYPERFRAMES_API_KEY");
      await withMediaAuthEnvironment(async (env) => {
        expect(env.HEYGEN_API_KEY).toBe("saved-key");
        expect(env.HYPERFRAMES_API_KEY).toBeUndefined();
      });
    });

    it("leaves the key out when the saved login expired", async () => {
      await persistFreshOAuth({
        access_token: "expired",
        expires_at: new Date(Date.now() - 60 * 1000).toISOString(),
      });
      await projectEnvKey(`media-expired-${String(record)}`, record);
      await withMediaAuthEnvironment(async (env) => {
        expect(env.HEYGEN_API_KEY).toBeUndefined();
        expect(env.HEYGEN_ACCESS_TOKEN).toBeUndefined();
      });
    });

    it("fails without a request on that key when HeyGen refuses to refresh the login", async () => {
      await persistFreshOAuth({
        access_token: "expired",
        refresh_token: "hf-refresh",
        expires_at: new Date(Date.now() - 60 * 1000).toISOString(),
      });
      await projectEnvKey(`media-refused-${String(record)}`, record);
      const fetchMock = vi.fn(async () => new Response("invalid_grant", { status: 400 }));
      vi.stubGlobal("fetch", fetchMock);
      const run = vi.fn();
      await expect(withMediaAuthEnvironment(run)).rejects.toMatchObject({
        code: "REFRESH_FAILED",
      });
      expect(run).not.toHaveBeenCalled();
      expect(fetchMock).toHaveBeenCalledOnce();
    });
  });

  it("falls back to HEYGEN_API_KEY when the login cannot be refreshed", async () => {
    await persistFreshOAuth({
      access_token: "expired",
      refresh_token: "hf-refresh",
      expires_at: new Date(Date.now() - 60 * 1000).toISOString(),
    });
    process.env["HEYGEN_API_KEY"] = "env-key";
    const fetchMock = vi.fn(async () => new Response("invalid_grant", { status: 400 }));
    vi.stubGlobal("fetch", fetchMock);
    await withMediaAuthEnvironment(async (env) => {
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(env.HEYGEN_API_KEY).toBe("env-key");
      expect(env.HEYGEN_ACCESS_TOKEN).toBeUndefined();
    });
  });

  it("names the credential it chose, so the media engine never reads a login it set aside", async () => {
    process.env["HYPERFRAMES_MEDIA_CREDENTIAL"] = "api_key";
    await persistFreshOAuth({ access_token: "hf-access", refresh_token: "hf-refresh" });
    await withMediaAuthEnvironment(async (env) => {
      expect(env.HYPERFRAMES_MEDIA_CREDENTIAL).toBe("oauth");
    });
    await persistFreshOAuth({
      access_token: "refreshable",
      refresh_token: "hf-refresh",
      expires_at: new Date(Date.now() + 60 * 1000).toISOString(),
    });
    process.env["HEYGEN_API_KEY"] = "env-key";
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("invalid_grant", { status: 400 })),
    );
    await withMediaAuthEnvironment(async (env) => {
      expect(env.HEYGEN_API_KEY).toBe("env-key");
      expect(env.HYPERFRAMES_MEDIA_CREDENTIAL).toBe("api_key");
    });
  });

  it("refuses to switch accounts or fall back to HEYGEN_API_KEY when another login replaces the store during media refresh", async () => {
    await persistFreshOAuth({
      access_token: "expired-a",
      refresh_token: "rt-a",
      expires_at: new Date(Date.now() - 60 * 1000).toISOString(),
    });
    process.env["HEYGEN_API_KEY"] = "env-key";
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        await persistFreshOAuth({ access_token: "account-b", refresh_token: "rt-b" });
        return new Response(
          JSON.stringify({ access_token: "refreshed-a", refresh_token: "rt-a2", expires_in: 3600 }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }),
    );
    const run = vi.fn();
    await expect(withMediaAuthEnvironment(run)).rejects.toMatchObject({ code: "LOGIN_CHANGED" });
    expect(run).not.toHaveBeenCalled();
  });

  it("still fails when the login cannot be refreshed and no env key is set", async () => {
    await persistFreshOAuth({
      access_token: "expired",
      refresh_token: "hf-refresh",
      expires_at: new Date(Date.now() - 60 * 1000).toISOString(),
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("invalid_grant", { status: 400 })),
    );
    await expect(withMediaAuthEnvironment(() => undefined)).rejects.toMatchObject({
      code: "REFRESH_FAILED",
    });
  });

  it("gives a host gateway its own key even when a login is stored", async () => {
    await persistFreshOAuth({ access_token: "hf-access", refresh_token: "hf-refresh" });
    process.env["HEYGEN_API_BASE"] = "https://gateway.example";
    process.env["HEYGEN_API_KEY"] = "gateway-key";
    try {
      await withMediaAuthEnvironment(async (env) => {
        expect(env.HEYGEN_API_KEY).toBe("gateway-key");
        expect(env.HEYGEN_ACCESS_TOKEN).toBeUndefined();
      });
    } finally {
      delete process.env["HEYGEN_API_BASE"];
    }
  });

  it("refuses to send OAuth to a non-HeyGen media gateway", async () => {
    await persistFreshOAuth({ access_token: "hf-access", refresh_token: "hf-refresh" });
    process.env["HEYGEN_API_BASE"] = "https://gateway.example";
    try {
      await expect(withMediaAuthEnvironment(() => undefined)).rejects.toThrow(
        "requires its own API credential",
      );
    } finally {
      delete process.env["HEYGEN_API_BASE"];
    }
  });

  it("isolates an anonymous operation from an existing HeyGen login", async () => {
    process.env["HEYGEN_CONFIG_DIR"] = join(fixture.dir, "heygen");
    await fs.mkdir(process.env["HEYGEN_CONFIG_DIR"]);
    const legacyPath = join(process.env["HEYGEN_CONFIG_DIR"], "credentials");
    await fs.writeFile(legacyPath, "hg_other_wallet");
    await withMediaAuthEnvironment(async (env) => {
      expect(env.HEYGEN_CONFIG_DIR).not.toBe(process.env["HEYGEN_CONFIG_DIR"]);
      expect(await fs.readdir(env.HEYGEN_CONFIG_DIR!)).toEqual([]);
      expect(env.HEYGEN_API_KEY).toBeUndefined();
    });
    expect(await fs.readFile(legacyPath, "utf8")).toBe("hg_other_wallet");
  });

  it("preserves an explicit host gateway and cleans up after a subprocess error", async () => {
    process.env["HEYGEN_API_BASE"] = "https://gateway.example";
    process.env["HEYGEN_API_KEY"] = "gateway-key";
    let dir = "";
    try {
      await expect(
        withMediaAuthEnvironment((env) => {
          dir = env.HEYGEN_CONFIG_DIR!;
          expect(env.HEYGEN_API_BASE).toBe("https://gateway.example");
          expect(env.HEYGEN_API_KEY).toBe("gateway-key");
          throw new Error("subprocess failed");
        }),
      ).rejects.toThrow("subprocess failed");
      await expect(fs.stat(dir)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      delete process.env["HEYGEN_API_BASE"];
    }
  });
});
