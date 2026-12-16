/**
 * Boundary test for the `hyperframes cloudrun render{,-batch}` wire config.
 * Pins that the aspect-agnostic flag reaches `SerializableDistributedRenderConfig`
 * so the Cloud Run worker's compile stage can remap `landscape` → `portrait`.
 *
 * The parse helper itself is covered at `../utils/parseOutputResolution.test.ts`;
 * we only re-check the entrypoint composition here.
 */

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it, vi } from "vitest";
import {
  buildRenderConfig,
  cloudBuildConfigYaml,
  isMissingCloudRunAdapterError,
  missingCloudRunAdapterMessage,
} from "./cloudrun.js";

describe("cloudrun wire config — aspect-agnostic threading", () => {
  const baseArgs: Record<string, unknown> = {
    format: "mp4",
    codec: undefined,
    quality: undefined,
    "chunk-size": undefined,
    "max-parallel-chunks": undefined,
    "target-chunk-frames": undefined,
  };

  it("threads outputResolutionAspectAgnostic=true through the wire config for portrait 1080p", () => {
    // The exact bug shape: portrait comp + `--output-resolution 1080p`.
    // Before the fix, the alias signal never reached the wire; Cloud Run
    // then hit the same portrait rejection this PR set out to eliminate.
    const config = buildRenderConfig(
      { ...baseArgs, "output-resolution": "1080p" },
      30,
      1080,
      1920,
      undefined,
    );
    expect(config.outputResolution).toBe("landscape");
    expect(config.outputResolutionAspectAgnostic).toBe(true);
  });

  it("keeps the aspect-agnostic key absent when the flag is a canonical preset", () => {
    // Sparse-wire invariant: don't broadcast `false` for the common path —
    // the compile-stage remap only fires on `true`.
    const config = buildRenderConfig(
      { ...baseArgs, "output-resolution": "portrait-4k" },
      30,
      2160,
      3840,
      undefined,
    );
    expect(config.outputResolution).toBe("portrait-4k");
    expect(config).not.toHaveProperty("outputResolutionAspectAgnostic");
  });

  it("omits both resolution fields when --output-resolution is unset", () => {
    const config = buildRenderConfig(baseArgs, 30, 1920, 1080, undefined);
    expect(config).not.toHaveProperty("outputResolution");
    expect(config).not.toHaveProperty("outputResolutionAspectAgnostic");
  });

  it("preserves the surface-labeled strict-throw contract on unknown values", () => {
    // Sanity guard: the local delegate stays wired to the shared helper's
    // throw semantics rather than silently downgrading to undefined. Full
    // input-space coverage lives at `../utils/parseOutputResolution.test.ts`.
    expect(() =>
      buildRenderConfig({ "output-resolution": "8k" }, 30, 1920, 1080, undefined),
    ).toThrow(/\[cloudrun render\]/);
  });
});

describe("Cloud Run adapter preflight", () => {
  it("identifies only the missing adapter, not a missing transitive dependency", () => {
    const adapterError = Object.assign(
      new Error("Cannot find package '@hyperframes/gcp-cloud-run' imported from cli.js"),
      { code: "ERR_MODULE_NOT_FOUND" },
    );
    const transitiveError = Object.assign(new Error("Cannot find package 'google-auth-library'"), {
      code: "ERR_MODULE_NOT_FOUND",
    });

    expect(isMissingCloudRunAdapterError(adapterError)).toBe(true);
    expect(isMissingCloudRunAdapterError(transitiveError)).toBe(false);
  });

  it("provides global and project-local install recovery commands", () => {
    // Under `bunx`/`npx vitest` npm marks the run as exec, which picks the npx hint instead.
    vi.stubEnv("npm_command", "");
    vi.stubEnv("npm_execpath", "");
    const message = missingCloudRunAdapterMessage("deploy");
    vi.unstubAllEnvs();
    expect(message).toContain("hyperframes cloudrun deploy");
    expect(message).toContain("npm install -g @hyperframes/gcp-cloud-run");
    expect(message).toContain("npm install @hyperframes/gcp-cloud-run");
  });
});

describe("Cloud Build image configuration and Dockerfile TARGETARCH resolution", () => {
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");

  function extractArchCaseBlocks(content: string): string[] {
    const joined = content.replace(/\\\r?\n\s*/g, " ");
    return [
      ...joined.matchAll(
        /ARCH="\$\{TARGETARCH:-\$\(uname -m\)\}";\s*case "\$ARCH" in[\s\S]*?esac/g,
      ),
    ].map((match) => match[0]);
  }

  function runArchBlock(block: string, targetArch: string, hostUname: string) {
    return spawnSync("/bin/sh", ["-c", `uname() { echo "${hostUname}"; }; ${block}`], {
      env: { ...process.env, TARGETARCH: targetArch },
      encoding: "utf8",
    });
  }

  it("passes TARGETARCH=amd64 explicitly in the Cloud Build docker step", () => {
    const yaml = cloudBuildConfigYaml(
      "us-central1-docker.pkg.dev/demo/hyperframes/hyperframes-render:20261214",
    );
    expect(yaml).toContain('"--build-arg","TARGETARCH=amd64"');
    expect(yaml).toContain('"-f","packages/gcp-cloud-run/Dockerfile"');
  });

  it("passes TARGETARCH=amd64 in the Cloud Run smoke script Cloud Build step", () => {
    const smoke = readFileSync(
      resolve(repoRoot, "examples/gcp-cloud-run/scripts/smoke.sh"),
      "utf8",
    );
    expect(smoke).toContain(
      '"--build-arg", "TARGETARCH=amd64", "-f", "packages/gcp-cloud-run/Dockerfile"',
    );
  });

  it.each([
    { relPath: "packages/gcp-cloud-run/Dockerfile", expectedBlocks: 3 },
    { relPath: "examples/k8s-jobs/Dockerfile.example", expectedBlocks: 1 },
    { relPath: "Dockerfile.test", expectedBlocks: 1 },
  ])(
    "$relPath keeps bare ARG TARGETARCH for BuildKit and falls back to uname -m",
    ({ relPath, expectedBlocks }) => {
      const content = readFileSync(resolve(repoRoot, relPath), "utf8");
      expect(content).toMatch(/^ARG TARGETARCH\s*$/m);
      expect(content).not.toMatch(/case "\$TARGETARCH" in/);
      expect(extractArchCaseBlocks(content)).toHaveLength(expectedBlocks);
    },
  );

  it.skipIf(process.platform === "win32").each([
    { relPath: "packages/gcp-cloud-run/Dockerfile", supportsArm64Count: 2 },
    { relPath: "examples/k8s-jobs/Dockerfile.example", supportsArm64Count: 1 },
    { relPath: "Dockerfile.test", supportsArm64Count: 1 },
  ])(
    "$relPath resolves empty TARGETARCH via uname -m and rejects unknown arches",
    ({ relPath, supportsArm64Count }) => {
      const content = readFileSync(resolve(repoRoot, relPath), "utf8");
      const blocks = extractArchCaseBlocks(content);
      expect(blocks.length).toBeGreaterThan(0);

      let arm64Supported = 0;
      for (const block of blocks) {
        expect(runArchBlock(block, "", "x86_64").status).toBe(0);
        expect(runArchBlock(block, "amd64", "aarch64").status).toBe(0);
        expect(runArchBlock(block, "mips", "x86_64").status).toBe(1);
        if (runArchBlock(block, "", "aarch64").status === 0) {
          expect(runArchBlock(block, "arm64", "x86_64").status).toBe(0);
          arm64Supported += 1;
        }
      }
      expect(arm64Supported).toBe(supportsArm64Count);
    },
  );
});
