import { build } from "esbuild";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const ENTRY = fileURLToPath(new URL("./index.ts", import.meta.url));
// The code parsers behind the parsers barrel: hundreds of KB, and recast requires Node's `os` at load time.
const CODE_PARSERS = ["recast", "@babel/parser", "esprima"];

/** Every package the SDK entry imports, following workspace packages through their source. */
async function packagesReached(): Promise<{ external: string[]; inputs: string[] }> {
  const result = await build({
    entryPoints: [ENTRY],
    bundle: true,
    write: false,
    metafile: true,
    platform: "neutral",
    conditions: ["bun", "import"],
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
  const imports = Object.values(result.metafile.inputs).flatMap((input) => input.imports);
  return {
    external: [...new Set(imports.filter((i) => i.external).map((i) => i.path))],
    inputs: Object.keys(result.metafile.inputs),
  };
}

describe("the SDK entry's import graph", () => {
  it("never loads the code parsers, so editing stays light and loads where Node's modules don't exist", async () => {
    const { external, inputs } = await packagesReached();
    expect(
      external.filter((name) => CODE_PARSERS.some((p) => name === p || name.startsWith(`${p}/`))),
    ).toEqual([]);
    expect(inputs.filter((path) => path.endsWith("parsers/src/index.ts"))).toEqual([]);
  });
});
