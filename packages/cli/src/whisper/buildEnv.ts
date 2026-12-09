import { dirname } from "node:path";

/**
 * The environment the whisper.cpp source build runs git and cmake with: the caller's, without any of
 * git's own variables. GIT_DIR, GIT_WORK_TREE, GIT_INDEX_FILE, GIT_OBJECT_DIRECTORY, GIT_COMMON_DIR,
 * GIT_CONFIG and GIT_CONFIG_* (COUNT, KEY_n, VALUE_n, GLOBAL, SYSTEM, PARAMETERS), GIT_EXEC_PATH,
 * GIT_TEMPLATE_DIR and the command-naming ones (GIT_SSH_COMMAND, GIT_ASKPASS, GIT_EXTERNAL_DIFF and
 * the rest) would otherwise pick the repository the pin check reads and the config the build's own
 * git commands honour. Git looks no higher than the build folder for a repository.
 */
export function sourceBuildEnv(
  buildDir: string,
  env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const own = Object.fromEntries(Object.entries(env).filter(([name]) => !/^GIT_/i.test(name)));
  return { ...own, GIT_CEILING_DIRECTORIES: dirname(buildDir), GIT_TERMINAL_PROMPT: "0" };
}
