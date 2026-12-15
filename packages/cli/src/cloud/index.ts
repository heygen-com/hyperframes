/**
 * Internal surface of the `cloud` module — only the symbols the `cloud`
 * commands consume today. Don't add re-exports speculatively; SDK
 * consumers can import directly from `_gen/client.js` or `_gen/types.js`
 * if they need the broader generated surface.
 */

export { PollTimeoutError, pollUntilTerminal } from "./poll.js";
export { DEFAULT_MAX_WAIT_MS, DEFAULT_POLL_INTERVAL_MS } from "./poll.js";
export { downloadToFile } from "./download.js";

export type { HyperframesCloudClient } from "./_gen/client.js";
export type { CreateHyperframesRenderRequest, HyperframesRenderDetail } from "./_gen/types.js";

import { AsyncLocalStorage } from "node:async_hooks";
import { buildAuthHeaders } from "../auth/client.js";
import type { ResolvedCredential } from "../auth/resolver.js";
import { HyperframesApiError, HyperframesCloudClient } from "./_gen/client.js";
import { forceRefreshCredentials, resolveCloudBaseUrl, resolveCloudCredential } from "./auth.js";

interface AttemptAuthState {
  credential?: ResolvedCredential;
  retryHeaders?: Record<string, string>;
}

const attemptAuth = new AsyncLocalStorage<AttemptAuthState>();

/**
 * Convenience factory that wires the generated client to the standard
 * credential resolver and adds a 401-retry-with-refresh decorator bound
 * to attempt 1's single-snapshot credential identity.
 */
export async function createCloudClient(): Promise<HyperframesCloudClient> {
  const client = new HyperframesCloudClient({
    baseUrl: resolveCloudBaseUrl(),
    getAuthHeaders: async () => {
      const state = attemptAuth.getStore();
      if (state?.retryHeaders) return state.retryHeaders;
      const credential = await resolveCloudCredential({ envFallback: true });
      if (state) state.credential = credential;
      return buildAuthHeaders(credential);
    },
  });
  return wrapWith401Retry(client);
}

async function refreshAttemptCredential(
  state: AttemptAuthState,
  originalErr: unknown,
): Promise<void> {
  const prior = state.credential;
  if (!prior || prior.type !== "oauth" || prior.source === "env_oauth") throw originalErr;
  try {
    const refreshed = await forceRefreshCredentials(prior, { envFallback: true });
    if (!refreshed) throw originalErr;
    state.retryHeaders = buildAuthHeaders(refreshed);
  } catch {
    throw originalErr;
  }
}

function wrapWith401Retry(client: HyperframesCloudClient): HyperframesCloudClient {
  return new Proxy(client, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof value !== "function") return value;
      const original = value.bind(target) as (...args: unknown[]) => Promise<unknown>;
      return async (...args: unknown[]): Promise<unknown> => {
        const state: AttemptAuthState = {};
        return await attemptAuth.run(state, async () => {
          try {
            return await original(...args);
          } catch (err) {
            if (err instanceof HyperframesApiError && err.status === 401) {
              await refreshAttemptCredential(state, err);
              return await original(...args);
            }
            throw err;
          }
        });
      };
    },
  });
}
