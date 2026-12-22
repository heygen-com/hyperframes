/**
 * An external API a CLI feature can call, and the environment credentials that turn it on.
 *
 * Shaped like media-use's provider registry (`media-use/lib/registry.mjs`): each capability
 * keeps an ORDERED list of providers and the first usable entry wins, so the same environment
 * always picks the same provider.
 */
export interface ApiProvider<Id extends string = string> {
  readonly id: Id;
  /** Human label for progress lines and warnings, e.g. "Vertex AI". */
  readonly label: string;
  /** Alternative credential sets: one is usable when every variable in it is set and non-empty. */
  readonly credentials: readonly (readonly string[])[];
}

/** The first credential set of `provider` that `env` fully supplies, or undefined. */
export function usableCredential(
  provider: ApiProvider,
  env: NodeJS.ProcessEnv = process.env,
): readonly string[] | undefined {
  return provider.credentials.find((parts) => parts.every((part) => Boolean(env[part])));
}

/** The first provider in `providers` that `env` can use, with the credential set that makes it usable. */
export function firstUsableProvider<P extends ApiProvider>(
  providers: readonly P[],
  env: NodeJS.ProcessEnv = process.env,
): { provider: P; credentialNames: readonly string[] } | undefined {
  for (const provider of providers) {
    const credentialNames = usableCredential(provider, env);
    if (credentialNames) return { provider, credentialNames };
  }
  return undefined;
}
