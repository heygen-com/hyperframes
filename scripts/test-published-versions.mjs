import { writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";

/** Keep release CLI tests offline, including subprocesses running under Bun. */
export function registryEnv(root, versions) {
  writeFileSync(
    join(root, "npm"),
    `#!/bin/sh
echo '${JSON.stringify(versions)}'
`,
    { mode: 0o755 },
  );
  return { ...process.env, PATH: root + delimiter + process.env.PATH };
}
