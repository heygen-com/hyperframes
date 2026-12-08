import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ENTRY = fileURLToPath(new URL("./captionsModel.ts", import.meta.url));

describe("the captions-model entry's import graph", () => {
  it("loads without Studio's interface, so a host can caption its own editor with it", async () => {
    const result = await build({
      entryPoints: [ENTRY],
      bundle: true,
      write: false,
      metafile: true,
      platform: "browser",
      conditions: ["bun", "import", "browser"],
      logLevel: "silent",
      plugins: [
        {
          name: "only-workspace",
          setup(b) {
            b.onResolve({ filter: /^[^./]/ }, (args) =>
              args.kind === "entry-point" || args.path.startsWith("@hyperframes/")
                ? undefined
                : { path: args.path, external: true },
            );
          },
        },
      ],
    });
    const external = Object.values(result.metafile.inputs).flatMap((input) =>
      input.imports.filter((i) => i.external).map((i) => i.path),
    );
    expect(
      external.filter((name) => /^(react|react-dom|@codemirror|@phosphor-icons)(\/|$)/.test(name)),
    ).toEqual([]);
  });
});
