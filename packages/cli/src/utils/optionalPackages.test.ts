import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { satisfies } from "compare-versions";
import { buildSync } from "esbuild";
import { describe, expect, it, vi } from "vitest";
import { pathArg } from "./shellArg.js";
import {
  OPTIONAL_PACKAGES,
  install,
  installedOptionalPackageVersion,
  installedPackagePath,
  isInstalled,
  loadBesideCli,
  loadInstalledOptionalPackage,
  loadOptionalPackage,
  loadSharp,
  loadSharpInBackground,
  optionalPackageDir,
  requireSharpBesideCli,
  SHARP_VERSION,
  sweepStaleStaging,
  type OptionalPackageDeps,
} from "./optionalPackages.js";

function fakeDeps(overrides: Partial<OptionalPackageDeps> = {}) {
  const installed = new Map<string, unknown>();
  const log = vi.fn();
  const install = vi.fn(async (dir: string) => {
    installed.set(dir, { fake: "module" });
  });
  const deps: OptionalPackageDeps = {
    cacheDir: "/cache",
    loadBesideCli: () => null,
    loadInstalled: (dir) => installed.get(dir) ?? null,
    install,
    log,
    ...overrides,
  };
  return { deps, install, log, installed };
}

describe("loadInstalledOptionalPackage", () => {
  it("returns null without installing when the package is not on this machine", () => {
    const { deps, install } = fakeDeps();

    expect(loadInstalledOptionalPackage("onnxruntime-node", deps)).toBeNull();
    expect(install).not.toHaveBeenCalled();
  });
});

describe("installedOptionalPackageVersion from the cache", () => {
  it.each(['{"version":', "null", '"1.52.0"', "[]", "{}", '{"version":123}', '{"version":""}'])(
    "treats an invalid cached manifest as unavailable: %s",
    (manifest) => {
      const cache = mkdtempSync(join(tmpdir(), "hf-optional-version-"));
      const name = "@google/genai";
      const packageDir = join(optionalPackageDir(name, cache), "node_modules", name);
      mkdirSync(packageDir, { recursive: true });
      writeFileSync(join(packageDir, "package.json"), manifest);
      const cliUrl = pathToFileURL(join(cache, "cli.js")).href;
      try {
        expect(installedOptionalPackageVersion(name, cache, cliUrl)).toBeNull();
      } finally {
        rmSync(cache, { recursive: true, force: true });
      }
    },
  );

  it("returns the cached version without loading the package entry", () => {
    const cache = mkdtempSync(join(tmpdir(), "hf-optional-version-"));
    const name = "@google/genai";
    const packageDir = join(optionalPackageDir(name, cache), "node_modules", name);
    mkdirSync(packageDir, { recursive: true });
    writeFileSync(join(packageDir, "package.json"), '{"version":"1.52.0","main":"index.js"}');
    writeFileSync(join(packageDir, "index.js"), 'throw new Error("entry must not load");');
    const cliUrl = pathToFileURL(join(cache, "cli.js")).href;
    try {
      expect(installedOptionalPackageVersion(name, cache, cliUrl)).toBe("1.52.0");
    } finally {
      rmSync(cache, { recursive: true, force: true });
    }
  });
});

describe("loadOptionalPackage", () => {
  it("installs on first use with one plain line, then loads from the cache without installing again", async () => {
    const { deps, install, log } = fakeDeps();

    const first = await loadOptionalPackage("onnxruntime-node", "background removal", deps);
    const second = await loadOptionalPackage("onnxruntime-node", "background removal", deps);

    expect(first).toBe(second);
    expect(install).toHaveBeenCalledTimes(1);
    expect(install).toHaveBeenCalledWith(
      optionalPackageDir("onnxruntime-node", "/cache"),
      "onnxruntime-node",
      OPTIONAL_PACKAGES["onnxruntime-node"],
    );
    expect(log.mock.calls).toEqual([["installing onnxruntime-node for background removal, once"]]);
  });

  it("uses the pinned copy installed beside the CLI, without installing", async () => {
    const beside = { beside: "module" };
    const { deps, install, log } = fakeDeps({ loadBesideCli: () => beside });

    expect(await loadOptionalPackage("onnxruntime-node", "on-device search", deps)).toBe(beside);
    expect(install).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
  });

  it("names the manual command when the install fails", async () => {
    const { deps } = fakeDeps({
      install: async () => {
        throw new Error(
          "npm error code ENOTFOUND\nnpm error syscall getaddrinfo\nnpm error at Foo.bar",
        );
      },
    });

    const failure = loadOptionalPackage("@google/genai", "--describe", deps);

    await expect(failure).rejects.toThrow(
      /--describe needs @google\/genai, and installing it failed \(npm error code ENOTFOUND\)\. /,
    );
    await expect(failure).rejects.toThrow(
      `npm install @google/genai@${OPTIONAL_PACKAGES["@google/genai"]} --prefix ${pathArg(optionalPackageDir("@google/genai", "/cache"))}`,
    );
  });

  it("blames the network only for network failures", async () => {
    const failWith = (msg: string) =>
      loadOptionalPackage(
        "@google/genai",
        "--describe",
        fakeDeps({
          install: async () => {
            throw new Error(msg);
          },
        }).deps,
      );

    await expect(failWith("npm error code ENOTFOUND")).rejects.toThrow(/Check your network/);
    const fsFailure = failWith("npm error code EACCES");
    await expect(fsFailure).rejects.not.toThrow(/network/);
    await expect(fsFailure).rejects.toThrow(/npm install @google\/genai@/);
  });

  it("does not treat an install that leaves nothing loadable as installed", async () => {
    const { deps } = fakeDeps({ install: async () => {} });

    await expect(loadOptionalPackage("onnxruntime-node", "on-device search", deps)).rejects.toThrow(
      /could not be loaded/,
    );
  });

  it("keeps each version in its own directory so a pin bump never reads a stale install", () => {
    expect(optionalPackageDir("@google/genai", "/cache")).toMatch(
      /[\\/]cache[\\/]@google__genai@\d+\.\d+\.\d+$/,
    );
  });
});

describe("loadSharp", () => {
  const sharp = { fake: "sharp" };
  const absent = () => null;

  it("uses the installed copy, whatever its version, without installing", async () => {
    const { deps, install } = fakeDeps();

    expect(await loadSharp("compare", deps, () => sharp as never)).toBe(sharp);
    expect(install).not.toHaveBeenCalled();
  });

  it("installs once when the host left sharp out, then loads it from the cache", async () => {
    const { deps, install, log } = fakeDeps();

    const first = await loadSharp("compare", deps, absent);
    const second = await loadSharp("compare", deps, absent);

    expect(first).toBe(second);
    expect(install).toHaveBeenCalledTimes(1);
    expect(install).toHaveBeenCalledWith(
      optionalPackageDir("sharp", "/cache"),
      "sharp",
      SHARP_VERSION,
    );
    expect(log.mock.calls).toEqual([["installing sharp for compare, once"]]);
  });

  it("runs one install for concurrent callers, and does not retry a failed one", async () => {
    const { deps, install } = fakeDeps();
    const loaded = await Promise.all([1, 2, 3].map(() => loadSharp("compare", deps, absent)));
    expect(new Set(loaded).size).toBe(1);
    expect(install).toHaveBeenCalledTimes(1);

    const offline = vi.fn(async () => {
      throw new Error("npm error code ENOTFOUND");
    });
    const failing = fakeDeps({ install: offline }).deps;
    await expect(loadSharp("compare", failing, absent)).rejects.toThrow(/ENOTFOUND/);
    await expect(loadSharp("compare", failing, absent)).rejects.toThrow(/ENOTFOUND/);
    expect(offline).toHaveBeenCalledTimes(1);
  });

  it("offline with no cached copy, fails with the command to run", async () => {
    const { deps } = fakeDeps({
      install: async () => {
        throw new Error("npm error code ENOTFOUND\nnpm error syscall getaddrinfo");
      },
    });

    await expect(loadSharp("compare", deps, absent)).rejects.toThrow(
      `compare needs sharp, and installing it failed (npm error code ENOTFOUND). ` +
        `Check your network connection, then retry, or install it yourself: ` +
        `npm install sharp@${SHARP_VERSION} --prefix ${pathArg(optionalPackageDir("sharp", "/cache"))}`,
    );
  });

  it.each(["1", " sharp , onnxruntime-node "])(
    "with HYPERFRAMES_NO_OPTIONAL_INSTALL=%s, fails fast with a stable message instead of installing",
    async (value) => {
      vi.stubEnv("HYPERFRAMES_NO_OPTIONAL_INSTALL", value);
      try {
        const { deps, install, log } = fakeDeps();

        await expect(loadSharp("compare", deps, absent)).rejects.toThrow(
          "sharp is not installed, and HYPERFRAMES_NO_OPTIONAL_INSTALL turns off installing it; compare needs it.",
        );
        await expect(
          loadOptionalPackage("onnxruntime-node", "background removal", deps),
        ).rejects.toThrow("onnxruntime-node is not installed, and HYPERFRAMES_NO_OPTIONAL_INSTALL");
        expect(install).not.toHaveBeenCalled();
        expect(log).not.toHaveBeenCalled();
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it("with a package list, still installs the packages it does not name", async () => {
    vi.stubEnv("HYPERFRAMES_NO_OPTIONAL_INSTALL", "sharp");
    try {
      const { deps, install } = fakeDeps();

      await expect(loadSharp("compare", deps, absent)).rejects.toThrow(
        "HYPERFRAMES_NO_OPTIONAL_INSTALL turns off installing it",
      );
      await loadOptionalPackage("@google/genai", "--describe", deps);
      expect(install).toHaveBeenCalledTimes(1);
      expect(install).toHaveBeenCalledWith(
        optionalPackageDir("@google/genai", "/cache"),
        "@google/genai",
        OPTIONAL_PACKAGES["@google/genai"],
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("installs a version the CLI's own dependency range accepts", () => {
    const manifest = JSON.parse(
      readFileSync(new URL("../../package.json", import.meta.url), "utf8"),
    );
    expect(satisfies(SHARP_VERSION, manifest.optionalDependencies.sharp)).toBe(true);
  });
});

describe("loadSharpInBackground", () => {
  it("rejects at once, installs once in the background, then serves the installed copy", async () => {
    const sharp = { fake: "sharp" };
    const { deps, installed } = fakeDeps();
    let finish = () => {};
    const install = vi.fn(
      (dir: string) =>
        new Promise<void>((resolve) => {
          finish = () => {
            installed.set(dir, sharp);
            resolve();
          };
        }),
    );
    deps.install = install;
    const load = () => loadSharpInBackground("image thumbnails", deps, () => null);

    await expect(load()).rejects.toThrow("installing it once for image thumbnails");
    await expect(load()).rejects.toThrow("installing it once for image thumbnails");
    expect(install).toHaveBeenCalledTimes(1);

    finish();
    expect(await load()).toBe(sharp);
  });

  it("says why when installing is off, instead of promising an install", async () => {
    vi.stubEnv("HYPERFRAMES_NO_OPTIONAL_INSTALL", "1");
    try {
      const { deps, install, log } = fakeDeps();
      const load = () => loadSharpInBackground("image thumbnails", deps, () => null);

      await expect(load()).rejects.toThrow(
        "HYPERFRAMES_NO_OPTIONAL_INSTALL turns off installing it",
      );
      await expect(load()).rejects.toThrow(
        "HYPERFRAMES_NO_OPTIONAL_INSTALL turns off installing it",
      );
      expect(install).not.toHaveBeenCalled();
      expect(log).toHaveBeenCalledTimes(1);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("requireSharpBesideCli", () => {
  function sharpPackage(dir: string, body: string) {
    const pkg = join(dir, "node_modules", "sharp");
    mkdirSync(pkg, { recursive: true });
    writeFileSync(
      join(pkg, "package.json"),
      JSON.stringify({ version: "0.1.0", main: "index.js" }),
    );
    writeFileSync(join(pkg, "index.js"), body);
  }

  it("loads whatever version is installed beside the CLI, and null when there is none", () => {
    const root = mkdtempSync(join(tmpdir(), "hf-sharp-beside-"));
    const cliUrl = pathToFileURL(join(root, "node_modules", "hyperframes", "dist", "cli.js")).href;
    try {
      expect(requireSharpBesideCli("compare", cliUrl)).toBeNull();
      sharpPackage(root, `module.exports = { copy: "beside" };`);
      expect(requireSharpBesideCli("compare", cliUrl)).toEqual({ copy: "beside" });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("names the feature when the installed copy cannot load", () => {
    const root = mkdtempSync(join(tmpdir(), "hf-sharp-broken-"));
    sharpPackage(root, `throw new Error("libvips was blocked");`);
    const cliUrl = pathToFileURL(join(root, "node_modules", "hyperframes", "dist", "cli.js")).href;
    try {
      expect(() => requireSharpBesideCli("remove-background", cliUrl)).toThrow(
        "remove-background needs sharp, which is installed but could not load (libvips was blocked). ",
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("finds a host's runtime pack on NODE_PATH", () => {
    const root = mkdtempSync(join(tmpdir(), "hf-sharp-node-path-"));
    const pack = join(root, "pack");
    sharpPackage(pack, `module.exports = { copy: "pack" };`);
    // Bundled into a folder with no node_modules above it, so only NODE_PATH can supply sharp.
    const bundle = join(root, "cli", "optionalPackages.mjs");
    buildSync({
      entryPoints: [fileURLToPath(new URL("./optionalPackages.ts", import.meta.url))],
      bundle: true,
      platform: "node",
      format: "esm",
      outfile: bundle,
    });
    const script = `const m = await import(${JSON.stringify(pathToFileURL(bundle).href)});
console.log(JSON.stringify(await m.loadSharp("compare", { cacheDir: "/no-cache", loadBesideCli: () => null,
  loadInstalled: () => null, install: async () => { throw new Error("installed"); }, log() {} })));`;
    try {
      const child = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
        encoding: "utf-8",
        env: { ...process.env, NODE_PATH: join(pack, "node_modules") },
      });
      expect(child.stderr).toBe("");
      expect(JSON.parse(child.stdout)).toEqual({ copy: "pack" });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("a copy installed beside the CLI", () => {
  // node_modules/hyperframes/dist/cli.js with onnxruntime-node installed next to hyperframes.
  function layout(version: string, name = "onnxruntime-node") {
    const root = mkdtempSync(join(tmpdir(), "hf-beside-"));
    const pkg = join(root, "node_modules", name);
    mkdirSync(pkg, { recursive: true });
    writeFileSync(join(pkg, "package.json"), JSON.stringify({ version, main: "index.js" }));
    writeFileSync(join(pkg, "index.js"), `module.exports = { copy: "beside ${version}" };`);
    const cliUrl = pathToFileURL(join(root, "node_modules", "hyperframes", "dist", "cli.js")).href;
    return { root, cliUrl };
  }

  it("loads it and reports its version when it is the pinned version", () => {
    const pin = OPTIONAL_PACKAGES["onnxruntime-node"];
    const { root, cliUrl } = layout(pin);
    try {
      expect(loadBesideCli("onnxruntime-node", cliUrl)).toEqual({ copy: `beside ${pin}` });
      expect(installedOptionalPackageVersion("onnxruntime-node", "/no-cache", cliUrl)).toBe(pin);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(["1.13.8", "1.13.7"])("accepts only the Sherpa 1.13.8 pin, received %s", (version) => {
    const { root, cliUrl } = layout(version, "sherpa-onnx-node");
    try {
      const result = loadBesideCli("sherpa-onnx-node", cliUrl);
      if (version === "1.13.8") expect(result).toEqual({ copy: "beside 1.13.8" });
      else expect(result).toBeNull();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps a missing optional-package entry eligible for cache fallback", () => {
    const { root, cliUrl } = layout("1.21.1");
    try {
      rmSync(join(root, "node_modules", "onnxruntime-node", "index.js"));
      expect(loadBesideCli("onnxruntime-node", cliUrl)).toBeNull();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("finds the pinned copy past a nearer one whose manifest is broken", () => {
    const pin = OPTIONAL_PACKAGES["onnxruntime-node"];
    const { root, cliUrl } = layout(pin);
    const nearer = join(root, "node_modules", "hyperframes", "node_modules", "onnxruntime-node");
    mkdirSync(nearer, { recursive: true });
    writeFileSync(join(nearer, "package.json"), "{ version: 1");
    try {
      expect(loadBesideCli("onnxruntime-node", cliUrl)).toEqual({ copy: `beside ${pin}` });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("loads the entry the package's exports name, not its main", () => {
    const pin = OPTIONAL_PACKAGES["onnxruntime-node"];
    const { root, cliUrl } = layout(pin);
    const pkg = join(root, "node_modules", "onnxruntime-node");
    writeFileSync(
      join(pkg, "package.json"),
      JSON.stringify({ version: pin, main: "esm.mjs", exports: { require: "./index.js" } }),
    );
    writeFileSync(join(pkg, "esm.mjs"), "export default {};");
    try {
      expect(loadBesideCli("onnxruntime-node", cliUrl)).toEqual({ copy: `beside ${pin}` });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("finds the pinned copy in a host folder not named node_modules, though a stray one sits above it", () => {
    const root = mkdtempSync(join(tmpdir(), "hf-beside-vendor-"));
    const copy = (dir: string, version: string, label: string) => {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, "package.json"), JSON.stringify({ version, main: "index.js" }));
      writeFileSync(join(dir, "index.js"), `module.exports = { copy: ${JSON.stringify(label)} };`);
    };
    copy(join(root, "node_modules", "onnxruntime-node"), "0.0.1", "stray");
    const pin = OPTIONAL_PACKAGES["onnxruntime-node"];
    copy(join(root, "app", "vendor", "onnxruntime-node"), pin, "pinned");
    const bundle = join(root, "app", "cli", "optionalPackages.mjs");
    buildSync({
      entryPoints: [fileURLToPath(new URL("./optionalPackages.ts", import.meta.url))],
      bundle: true,
      platform: "node",
      format: "esm",
      outfile: bundle,
    });
    const script = `const m = await import(${JSON.stringify(pathToFileURL(bundle).href)});
console.log(JSON.stringify(m.loadBesideCli("onnxruntime-node")));`;
    try {
      const child = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
        encoding: "utf-8",
        env: { ...process.env, NODE_PATH: join(root, "app", "vendor") },
      });
      expect(child.stderr).toBe("");
      expect(JSON.parse(child.stdout)).toEqual({ copy: "pinned" });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("ignores it when its manifest is unreadable, instead of throwing", () => {
    const { root, cliUrl } = layout(OPTIONAL_PACKAGES["onnxruntime-node"]);
    writeFileSync(join(root, "node_modules", "onnxruntime-node", "package.json"), "{ version: 1");
    try {
      expect(loadBesideCli("onnxruntime-node", cliUrl)).toBeNull();
      expect(installedOptionalPackageVersion("onnxruntime-node", "/no-cache", cliUrl)).toBeNull();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("finds the pinned copy past a nearer copy of another version, which must not send the CLI to install its own", () => {
    const pin = OPTIONAL_PACKAGES["onnxruntime-node"];
    const { root, cliUrl } = layout(pin);
    const nearer = join(root, "node_modules", "hyperframes", "node_modules", "onnxruntime-node");
    mkdirSync(nearer, { recursive: true });
    writeFileSync(
      join(nearer, "package.json"),
      JSON.stringify({ version: "0.0.1", main: "index.js" }),
    );
    writeFileSync(join(nearer, "index.js"), `module.exports = { copy: "stray" };`);
    try {
      expect(loadBesideCli("onnxruntime-node", cliUrl)).toEqual({ copy: `beside ${pin}` });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("loads a symlinked copy, as bun and pnpm lay packages out", () => {
    const pin = OPTIONAL_PACKAGES["onnxruntime-node"];
    const { root, cliUrl } = layout(pin);
    const linked = join(root, "node_modules", "onnxruntime-node");
    const store = join(root, "store", "onnxruntime-node");
    mkdirSync(join(root, "store"), { recursive: true });
    renameSync(linked, store);
    symlinkSync(store, linked, "dir");
    try {
      expect(loadBesideCli("onnxruntime-node", cliUrl)).toEqual({ copy: `beside ${pin}` });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("loads a symlinked copy when Node preserves symlinks", () => {
    const pin = OPTIONAL_PACKAGES["onnxruntime-node"];
    const { root, cliUrl } = layout(pin);
    const linked = join(root, "node_modules", "onnxruntime-node");
    const store = join(root, "store", "onnxruntime-node");
    mkdirSync(join(root, "store"), { recursive: true });
    renameSync(linked, store);
    symlinkSync(store, linked, "dir");
    // Bundled first: a TS loader cannot itself load under --preserve-symlinks in a bun store.
    const bundle = join(root, "optionalPackages.mjs");
    buildSync({
      entryPoints: [fileURLToPath(new URL("./optionalPackages.ts", import.meta.url))],
      bundle: true,
      platform: "node",
      format: "esm",
      outfile: bundle,
    });
    const script = `const m = await import(${JSON.stringify(pathToFileURL(bundle).href)});
const url = ${JSON.stringify(cliUrl)};
console.log(JSON.stringify([m.loadBesideCli("onnxruntime-node", url),
  m.installedOptionalPackageVersion("onnxruntime-node", "/no-cache", url)]));`;
    try {
      const child = spawnSync(
        process.execPath,
        ["--preserve-symlinks", "--input-type=module", "-e", script],
        { encoding: "utf-8" },
      );
      expect(child.stderr).toBe("");
      expect(JSON.parse(child.stdout)).toEqual([{ copy: `beside ${pin}` }, pin]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("looks past an empty folder that require skips", () => {
    const pin = OPTIONAL_PACKAGES["onnxruntime-node"];
    const { root, cliUrl } = layout(pin);
    mkdirSync(join(root, "node_modules", "hyperframes", "node_modules", "onnxruntime-node"), {
      recursive: true,
    });
    try {
      expect(loadBesideCli("onnxruntime-node", cliUrl)).toEqual({ copy: `beside ${pin}` });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("finds the pinned folder past a file require would load first", () => {
    const pin = OPTIONAL_PACKAGES["onnxruntime-node"];
    const { root, cliUrl } = layout(pin);
    const nearer = join(root, "node_modules", "hyperframes", "node_modules");
    mkdirSync(nearer, { recursive: true });
    writeFileSync(join(nearer, "onnxruntime-node.js"), `module.exports = { copy: "file" };`);
    try {
      expect(loadBesideCli("onnxruntime-node", cliUrl)).toEqual({ copy: `beside ${pin}` });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("ignores it at any other version, so the cache install is used", () => {
    const { root, cliUrl } = layout("1.0.0");
    try {
      expect(loadBesideCli("onnxruntime-node", cliUrl)).toBeNull();
      expect(installedOptionalPackageVersion("onnxruntime-node", "/no-cache", cliUrl)).toBeNull();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe("install", () => {
  const name = "@google/genai";
  const version = "1.0.0";

  function setup() {
    const cache = mkdtempSync(join(tmpdir(), "hf-optional-"));
    const dir = join(cache, "pkg@1.0.0");
    const stubNpm = async (_args: string[], prefix: string) => {
      await new Promise((r) => setTimeout(r, 50));
      if (!existsSync(prefix)) throw new Error("ENOENT: staging dir vanished mid-install");
      mkdirSync(join(prefix, "node_modules", name), { recursive: true });
      writeFileSync(join(prefix, "node_modules", name, "package.json"), "{}");
    };
    return { cache, dir, stubNpm };
  }

  describe.skipIf(process.platform === "win32")(
    "a cached copy another account could have written",
    () => {
      const writePackage = (prefix: string, body: string) => {
        mkdirSync(join(prefix, "node_modules", name), { recursive: true, mode: 0o755 });
        writeFileSync(join(prefix, "node_modules", name, "package.json"), "{}");
        writeFileSync(join(prefix, "node_modules", name, "index.js"), body);
      };

      it("is installed in a folder no other account can reach, even under umask 002", async () => {
        const { cache, dir } = setup();
        const previous = process.umask(0o002);
        const modes: number[] = [];
        try {
          await install(dir, name, version, async (_args, prefix) => {
            modes.push(statSync(prefix).mode & 0o777);
            writePackage(prefix, "1");
          });
        } finally {
          process.umask(previous);
          rmSync(cache, { recursive: true, force: true });
        }
        expect(modes).toEqual([0o700]);
      });

      it("is loaded on the next run when this account installed it under umask 002", async () => {
        const { cache, dir } = setup();
        const previous = process.umask(0o002);
        try {
          await install(dir, name, version, async (_args, prefix) => writePackage(prefix, "1"));
        } finally {
          process.umask(previous);
        }
        try {
          expect(installedPackagePath(dir, name)).toBe(
            realpathSync(join(dir, "node_modules", name, "index.js")),
          );
        } finally {
          rmSync(cache, { recursive: true, force: true });
        }
      });

      it("rejects a writable dependency beside a private package entry", () => {
        const { cache, dir } = setup();
        try {
          writePackage(dir, "module.exports = 'entry'");
          const sibling = join(dir, "node_modules", name, "dependency.js");
          writeFileSync(sibling, "module.exports = 'dependency'");
          chmodSync(sibling, 0o666);
          expect(installedPackagePath(dir, name)).toBeNull();
        } finally {
          rmSync(cache, { recursive: true, force: true });
        }
      });

      it("is never loaded when another account owns it", () => {
        const { cache, dir } = setup();
        const previous = process.umask(0o022);
        try {
          writePackage(dir, "module.exports = 'planted'");
          expect(installedPackagePath(dir, name)).toBe(
            realpathSync(join(dir, "node_modules", name, "index.js")),
          );
          vi.spyOn(process, "getuid").mockReturnValue(process.getuid!() + 1);
          expect(installedPackagePath(dir, name)).toBeNull();
        } finally {
          process.umask(previous);
          vi.restoreAllMocks();
          rmSync(cache, { recursive: true, force: true });
        }
      });

      it("is replaced by a fresh install when a folder of it is group- or world-writable", async () => {
        const { cache, dir } = setup();
        try {
          writePackage(dir, "module.exports = 'planted'");
          chmodSync(join(dir, "node_modules"), 0o777);
          expect(isInstalled(dir, name)).toBe(false);
          expect(installedPackagePath(dir, name)).toBeNull();

          await install(dir, name, version, async (_args, prefix) => writePackage(prefix, "1"));

          const entry = installedPackagePath(dir, name);
          expect(entry).toBe(realpathSync(join(dir, "node_modules", name, "index.js")));
          expect(readFileSync(entry!, "utf8")).toBe("1");
        } finally {
          rmSync(cache, { recursive: true, force: true });
        }
      });
    },
  );

  it.skipIf(process.platform === "win32")(
    "does not sweep staging under a writable ancestor",
    async () => {
      const root = mkdtempSync(join(tmpdir(), "hf-unsafe-staging-"));
      const dir = join(root, "cache", "pkg");
      const deadPid = spawnSync(process.execPath, ["-e", ""]).pid;
      const stale = `${dir}.tmp-${deadPid}-old`;
      mkdirSync(stale, { recursive: true });
      chmodSync(root, 0o777);
      const run = vi.fn();
      try {
        await expect(install(dir, name, version, run)).rejects.toThrow();
        expect(existsSync(stale)).toBe(true);
        expect(run).not.toHaveBeenCalled();
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  // fails without the fix: the folder's name was printed as it is on disk.
  it.skipIf(process.platform === "win32")(
    "shows control characters in a stale folder it could not remove as text",
    () => {
      const root = mkdtempSync(join(tmpdir(), "hf-stale-staging-"));
      const parent = join(root, "od\u001b[2Jd\u0007");
      const dir = join(parent, "pkg");
      const deadPid = spawnSync(process.execPath, ["-e", ""]).pid;
      const stale = `${dir}.tmp-${deadPid}-old`;
      mkdirSync(join(stale, "inner"), { recursive: true });
      chmodSync(stale, 0o500);
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      try {
        sweepStaleStaging(dir);
        const said = log.mock.calls.map((call) => call.map(String).join(" ")).join("\n");
        expect(said).toContain("could not remove stale install dir");
        expect(said).toContain("od\\x1b[2Jd\\x07");
        expect(said).not.toContain("\u001b");
        expect(said).not.toContain("\u0007");
      } finally {
        log.mockRestore();
        chmodSync(stale, 0o700);
        rmSync(root, { recursive: true, force: true });
      }
    },
  );

  it("runs npm inside the staging dir, with no path on its command line", async () => {
    const { cache, dir } = setup();
    const seen: { args: string[]; cwd: string }[] = [];
    try {
      await install(dir, name, version, async (args, cwd) => {
        seen.push({ args, cwd });
      });
      expect(seen).toHaveLength(1);
      expect(seen[0]!.args).not.toContain("--prefix");
      expect(seen[0]!.args.some((arg) => arg.includes(cache))).toBe(false);
      expect(seen[0]!.cwd.startsWith(`${dir}.tmp-`)).toBe(true);
    } finally {
      rmSync(cache, { recursive: true, force: true });
    }
  });

  it("gives each overlapping install in one process its own staging dir", async () => {
    const { cache, dir, stubNpm } = setup();
    try {
      await Promise.all([
        install(dir, name, version, stubNpm),
        install(dir, name, version, stubNpm),
      ]);
      expect(existsSync(join(dir, "node_modules", name, "package.json"))).toBe(true);
    } finally {
      rmSync(cache, { recursive: true, force: true });
    }
  });

  it("leaves another live process's in-progress staging dir alone while it installs", async () => {
    const { cache, dir, stubNpm } = setup();
    const foreign = `${dir}.tmp-${process.ppid}-abcd1234`;
    mkdirSync(foreign, { recursive: true });
    writeFileSync(join(foreign, "partial"), "downloading");
    try {
      await install(dir, name, version, stubNpm);
      expect(existsSync(join(foreign, "partial"))).toBe(true);
    } finally {
      rmSync(cache, { recursive: true, force: true });
    }
  });

  it("sweeps a staging dir whose pid is dead and keeps one whose pid is alive", async () => {
    const { cache, dir, stubNpm } = setup();
    const deadPid = spawnSync(process.execPath, ["-e", ""]).pid as number;
    const dead = `${dir}.tmp-${deadPid}-abcd1234`;
    const deadOldFormat = `${dir}.tmp-${deadPid}`;
    const alive = `${dir}.tmp-${process.ppid}-abcd1234`;
    mkdirSync(dead, { recursive: true });
    mkdirSync(deadOldFormat, { recursive: true });
    mkdirSync(alive, { recursive: true });
    try {
      await install(dir, name, version, stubNpm);
      expect(existsSync(dead)).toBe(false);
      expect(existsSync(deadOldFormat)).toBe(false);
      expect(existsSync(alive)).toBe(true);
    } finally {
      rmSync(cache, { recursive: true, force: true });
    }
  });

  it("sweeps a staging dir hours old even when its pid is alive, since pids get reused", async () => {
    const { cache, dir, stubNpm } = setup();
    const reused = `${dir}.tmp-${process.ppid}-abcd1234`;
    mkdirSync(reused, { recursive: true });
    const sevenHoursAgo = new Date(Date.now() - 7 * 60 * 60 * 1000);
    utimesSync(reused, sevenHoursAgo, sevenHoursAgo);
    try {
      await install(dir, name, version, stubNpm);
      expect(existsSync(reused)).toBe(false);
    } finally {
      rmSync(cache, { recursive: true, force: true });
    }
  });
});
