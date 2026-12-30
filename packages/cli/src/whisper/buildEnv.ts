import { dirname } from "node:path";

const PICKS_GIT_REPOSITORY_OR_CONFIG = /^GIT_/i;

export function sourceBuildEnv(
  buildDir: string,
  env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const kept = Object.entries(env).filter(([name]) => !PICKS_GIT_REPOSITORY_OR_CONFIG.test(name));
  return {
    ...Object.fromEntries(kept),
    GIT_CEILING_DIRECTORIES: dirname(buildDir),
    GIT_TERMINAL_PROMPT: "0",
  };
}
