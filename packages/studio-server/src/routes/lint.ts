import type { Hono } from "hono";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { LintResult, StudioApiAdapter } from "../types.js";
import { isInHiddenOrVendorDir, walkDirAsync } from "../helpers/safePath.js";
import { resolveProjectSignature } from "../helpers/projectSignature.js";
import { ThumbnailGenerationCoordinator } from "./thumbnailGenerationCoordinator.js";

type LintFinding = LintResult["findings"][number];

const UNCOVERED_READ_CONCURRENCY = 8;

async function collectProjectFindings(
  adapter: StudioApiAdapter,
  projectDir: string,
  signal: AbortSignal,
): Promise<{ findings: LintFinding[]; coveredFiles: Set<string> }> {
  const findings: LintFinding[] = [];
  const coveredFiles = new Set<string>();
  if (!adapter.lintProject) return { findings, coveredFiles };

  const result = await adapter.lintProject(projectDir, signal);
  for (const entry of result.results) {
    coveredFiles.add(entry.file);
    for (const finding of entry.result.findings) {
      findings.push({ ...finding, file: entry.file });
    }
  }
  return { findings, coveredFiles };
}

async function readFilesInOrder(projectDir: string, files: string[]): Promise<string[]> {
  const contents = new Array<string>(files.length);
  let next = 0;
  const workers = Array.from(
    { length: Math.min(UNCOVERED_READ_CONCURRENCY, files.length) },
    async () => {
      while (next < files.length) {
        const idx = next++;
        contents[idx] = await readFile(join(projectDir, files[idx]!), "utf-8");
      }
    },
  );
  await Promise.all(workers);
  return contents;
}

async function lintUncoveredHtml(
  adapter: StudioApiAdapter,
  projectDir: string,
  htmlFiles: string[],
  coveredFiles: Set<string>,
): Promise<LintFinding[]> {
  const uncovered = htmlFiles.filter((file) => !coveredFiles.has(file));
  if (uncovered.length === 0) return [];
  const contents = await readFilesInOrder(projectDir, uncovered);
  const findings: LintFinding[] = [];
  for (let i = 0; i < uncovered.length; i++) {
    const file = uncovered[i]!;
    const result = await adapter.lint(contents[i]!, {
      filePath: file,
      isSubComposition: true,
      compSrcPath: file,
    });
    for (const finding of result?.findings ?? []) {
      findings.push({ ...finding, file });
    }
  }
  return findings;
}

async function lintProjectDir(
  adapter: StudioApiAdapter,
  projectDir: string,
  signal: AbortSignal,
): Promise<LintFinding[]> {
  const [walkResult, projectResult] = await Promise.allSettled([
    walkDirAsync(projectDir),
    collectProjectFindings(adapter, projectDir, signal),
  ]);
  if (walkResult.status === "rejected") throw walkResult.reason;
  if (projectResult.status === "rejected") throw projectResult.reason;
  const allFiles = walkResult.value;
  const projectLint = projectResult.value;
  const htmlFiles = allFiles.filter((f) => f.endsWith(".html") && !isInHiddenOrVendorDir(f));
  const extraFindings = await lintUncoveredHtml(
    adapter,
    projectDir,
    htmlFiles,
    projectLint.coveredFiles,
  );
  return [...projectLint.findings, ...extraFindings];
}

const MAX_CONCURRENT_LINT_RUNS = 2;

export function registerLintRoutes(api: Hono, adapter: StudioApiAdapter): void {
  const runs = new ThumbnailGenerationCoordinator<LintFinding[]>(MAX_CONCURRENT_LINT_RUNS);
  api.get("/projects/:id/lint", async (c) => {
    const project = await adapter.resolveProject(c.req.param("id"));
    if (!project) return c.json({ error: "not found" }, 404);
    try {
      const signature = await resolveProjectSignature(adapter, project.dir);
      const key = JSON.stringify([project.dir, signature]);
      const findings = await runs.acquire(key, c.req.raw.signal, (signal) =>
        lintProjectDir(adapter, project.dir, signal),
      );
      return c.json({ findings });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return c.json({ error: `Lint failed: ${msg}` }, 500);
    }
  });
}
