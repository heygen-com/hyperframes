import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { apiBaseUrl } from "./client.js";
import { refreshTokens } from "./oauth.js";
import { AuthError, isAuthError } from "./errors.js";
import { afterRefreshFailure, tryResolveCredential, type ResolvedCredential } from "./resolver.js";
import { updateStore } from "./store.js";

// Avatar helpers can poll for five minutes after submitting paid work.
const MIN_HELPER_TOKEN_LIFETIME_MS = 10 * 60 * 1000;

/** The Go CLI accepts OAuth through a credential file, but cannot refresh a HyperFrames grant. */
export async function withMediaAuthEnvironment<T>(run: (env: NodeJS.ProcessEnv) => T): Promise<T> {
  let credential;
  try {
    credential = await tryResolveCredential();
  } catch (error) {
    // An expired login must not stop anonymous/local providers or select another wallet.
    if (!isAuthError(error) || error.code !== "LOGIN_EXPIRED") throw error;
  }
  const expiresDuringHelper =
    credential?.type === "oauth" &&
    credential.expires_at !== undefined &&
    credential.expires_at.getTime() - Date.now() < MIN_HELPER_TOKEN_LIFETIME_MS;
  if (
    credential?.type === "oauth" &&
    credential.refresh_token &&
    (credential.refreshable || expiresDuringHelper)
  ) {
    const refreshToken = credential.refresh_token;
    const prior = credential;
    let nextGeneration = prior.storeGeneration;
    const refreshed = prior.storeGeneration
      ? refreshTokens(refreshToken, {
          expectedGeneration: prior.storeGeneration,
          expectedAccessToken: prior.access_token,
          expectedLoginId: prior.loginId,
          onPersisted: (gen) => {
            nextGeneration = gen;
          },
        })
      : refreshTokens(refreshToken);
    credential = await refreshed.then(
      (fresh) => {
        const expiresAt = fresh.expires_at ? new Date(fresh.expires_at) : undefined;
        return {
          ...prior,
          access_token: fresh.access_token,
          refreshable: false,
          expires_at: expiresAt && !Number.isNaN(expiresAt.getTime()) ? expiresAt : undefined,
          ...(fresh.refresh_token ? { refresh_token: fresh.refresh_token } : {}),
          ...(fresh.login_id ? { loginId: fresh.login_id } : {}),
          ...(nextGeneration ? { storeGeneration: nextGeneration } : {}),
        };
      },
      (error: unknown) =>
        afterRefreshFailure(
          error,
          {
            accessToken: prior.access_token,
            refreshToken,
            loginId: prior.loginId,
            storeGeneration: prior.storeGeneration,
          },
          { envFallback: true },
        ),
    );
  }

  const dir = await fs.mkdtemp(join(tmpdir(), "hyperframes-media-auth-"));
  try {
    await fs.chmod(dir, 0o700);
    const env: NodeJS.ProcessEnv = { ...process.env, HEYGEN_CONFIG_DIR: dir };
    await passChosenCredential(env, credential, dir);
    return await run(env);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

async function passChosenCredential(
  env: NodeJS.ProcessEnv,
  credential: ResolvedCredential | null | undefined,
  dir: string,
): Promise<void> {
  env.HEYGEN_API_BASE ||= apiBaseUrl();
  if (credential) env.HYPERFRAMES_MEDIA_CREDENTIAL = credential.type;
  else delete env.HYPERFRAMES_MEDIA_CREDENTIAL;
  if (credential?.type === "oauth") {
    const host = new URL(env.HEYGEN_API_BASE).hostname;
    if (host !== "heygen.com" && !host.endsWith(".heygen.com")) {
      throw new AuthError(
        "OAUTH_NOT_CONFIGURED",
        "A media gateway requires its own API credential",
      );
    }
    delete env.HEYGEN_API_KEY;
    delete env.HYPERFRAMES_API_KEY;
    env.HEYGEN_ACCESS_TOKEN = credential.access_token;
    await updateStore(
      "absent",
      async () => ({
        oauth: {
          access_token: credential.access_token,
          expires_at: credential.expires_at?.toISOString(),
          token_type: "Bearer",
        },
      }),
      join(dir, "credentials"),
    );
  } else if (credential?.type === "api_key") {
    env.HEYGEN_API_KEY = credential.key;
    delete env.HYPERFRAMES_API_KEY;
    delete env.HEYGEN_ACCESS_TOKEN;
  } else {
    delete env.HEYGEN_ACCESS_TOKEN;
    delete env.HEYGEN_API_KEY;
    delete env.HYPERFRAMES_API_KEY;
  }
}
