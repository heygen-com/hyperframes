// @vitest-environment node
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runInNewContext } from "node:vm";
import { parseHTML } from "linkedom";
import { afterEach, describe, expect, it } from "vitest";
import { bundleToSingleHtml, type BundleScriptProvenance } from "./htmlBundler";
import { stripJsCommentsInProcess } from "./stripJsComments";

const tempDirs: string[] = [];

function makeProject(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), "hf-strip-comments-"));
  tempDirs.push(dir);
  for (const [name, content] of Object.entries(files)) {
    writeFileSync(join(dir, name), content);
  }
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

const NO_SPAWN_PROBE = `
import childProcess from "node:child_process";
import workerThreads from "node:worker_threads";
import { syncBuiltinESMExports } from "node:module";

const spawned = [];
for (const name of ["spawn", "spawnSync", "execFile", "execFileSync", "fork"]) {
  const orig = childProcess[name];
  childProcess[name] = (...args) => {
    spawned.push({ name, cmd: String(args[0] ?? "") });
    return orig.apply(childProcess, args);
  };
}
const OrigWorker = workerThreads.Worker;
workerThreads.Worker = class TrackedWorker extends OrigWorker {
  constructor(filename, options) {
    spawned.push({ name: "Worker", cmd: String(filename) });
    super(filename, options);
  }
};
syncBuiltinESMExports();

const { bundleToSingleHtml } = await import(process.env.HF_BUNDLER_URL);
const maps = [];
const plain = await bundleToSingleHtml(process.env.HF_PROJECT_DIR, {
  runtime: "placeholder",
  staticGuard: false,
});
const mapped = await bundleToSingleHtml(process.env.HF_PROJECT_DIR, {
  runtime: "placeholder",
  staticGuard: false,
  scriptProvenance: (p) => maps.push(p),
});
process.stdout.write(JSON.stringify({
  spawned,
  plainLen: plain.length,
  mappedLen: mapped.length,
  mapsCount: maps.length,
}));
`;

function extractAuthorScripts(html: string): string[] {
  const { document } = parseHTML(html);
  return [...document.querySelectorAll("body script")]
    .filter((el) => !el.hasAttribute("data-hyperframes-preview-runtime"))
    .filter((el) => !el.hasAttribute("data-hyperframes-runtime"))
    .map((el) => el.textContent ?? "");
}

describe("in-process JS comment stripping in bundleToSingleHtml", () => {
  // fails without the fix: stripJsCommentsParserSafe imported esbuild and spawned its native binary child process.
  it("bundles scripts with and without scriptProvenance without spawning any child process", () => {
    const dir = makeProject({
      "index.html": `<!doctype html>
<html><body>
  <div data-composition-id="root" data-width="320" data-height="180"></div>
  <script>
    // leading comment
    const value = 42; /* inline comment */
    window.__timelines = { root: { value } };
  </script>
</body></html>`,
    });
    const bundlerUrl = pathToFileURL(
      join(dirname(fileURLToPath(import.meta.url)), "htmlBundler.ts"),
    ).href;
    const tsxImport = pathToFileURL(createRequire(import.meta.url).resolve("tsx")).href;
    const raw = execFileSync(process.execPath, ["--import", tsxImport, "-e", NO_SPAWN_PROBE], {
      encoding: "utf8",
      env: {
        ...process.env,
        HF_BUNDLER_URL: bundlerUrl,
        HF_PROJECT_DIR: dir,
      },
    });
    const result = JSON.parse(raw) as {
      spawned: { name: string; cmd: string }[];
      plainLen: number;
      mappedLen: number;
      mapsCount: number;
    };
    expect(result.spawned).toEqual([]);
    expect(result.plainLen).toBeGreaterThan(0);
    expect(result.mappedLen).toBeGreaterThan(0);
    expect(result.mapsCount).toBeGreaterThan(0);
  });

  it("strips line, block, and legal comments while preserving regexes, division, templates, strings, and </script> escapes", async () => {
    const dir = makeProject({
      "index.html": `<!doctype html>
<html><body>
  <div data-composition-id="root" data-width="320" data-height="180"></div>
  <script src="app.js"></script>
</body></html>`,
      "app.js": `
    /*! LEGAL_SECRET_ONE */
    const div = 20 / 2 / 5; // TRAILING_SECRET
    /** @license LEGAL_SECRET_TWO */
    const divParen = (10 + 2) / 3;
    //! LEGAL_SECRET_THREE
    const reUrl = /https?:\\/\\/example\\.com\\/\\*keep\\*\\//; /* AFTER_REGEX_SECRET */
    // LINE_SECRET </script>
    function checkRegex() { return /a\\/\\/b/.test("a//b"); }
    /* BLOCK_SECRET
       still a comment </script> */
    function keepTokenGap() { return/*GAP_SECRET*/42; }
    const tpl = \`http://keep /* keep-tpl */ \${1 /* EXPR_SECRET */ + 2} \${\`nested // keep-nested\`}\`;
    const strDouble = "https://a.test/*not-a-comment*/";
    const strSingle = 'http://b.test // still-string';
    const strClose = "</script>";
    window.__result = {
      div,
      divParen,
      reOk: reUrl.test("https://example.com/*keep*/"),
      checkRegex: checkRegex(),
      gap: keepTokenGap(),
      tpl,
      strDouble,
      strSingle,
      strClose,
    };
`,
    });

    const bundled = await bundleToSingleHtml(dir, {
      runtime: "placeholder",
      staticGuard: false,
    });

    for (const secret of [
      "LEGAL_SECRET_ONE",
      "LEGAL_SECRET_TWO",
      "LEGAL_SECRET_THREE",
      "LINE_SECRET",
      "BLOCK_SECRET",
      "TRAILING_SECRET",
      "AFTER_REGEX_SECRET",
      "GAP_SECRET",
      "EXPR_SECRET",
    ]) {
      expect(bundled).not.toContain(secret);
    }
    expect(bundled).toContain("<\\/script>");

    const scripts = extractAuthorScripts(bundled);
    expect(scripts).toHaveLength(1);
    const sandbox: { window: Record<string, unknown> } = { window: {} };
    runInNewContext(scripts[0]!, sandbox);
    expect(sandbox.window.__result).toEqual({
      div: 2,
      divParen: 4,
      reOk: true,
      checkRegex: true,
      gap: 42,
      tpl: "http://keep /* keep-tpl */ 3 nested // keep-nested",
      strDouble: "https://a.test/*not-a-comment*/",
      strSingle: "http://b.test // still-string",
      strClose: "</script>",
    });
  });

  it("handles comment-only scripts, CRLF line endings, module syntax, and unparseable script text without throwing", async () => {
    const dir = makeProject({
      "index.html": `<!doctype html>
<html><body>
  <div data-composition-id="root" data-width="320" data-height="180"></div>
  <script>/* only a comment */</script>
  <script src="win.js"></script>
  <script>const broken = "unterminated;</script>
</body></html>`,
      "win.js": "// CRLF_SECRET\r\n/* BLOCK_CRLF\r\nLINE2 */\r\nwindow.__crlf = 7;\r\n",
    });
    const maps: BundleScriptProvenance[] = [];
    const bundled = await bundleToSingleHtml(dir, {
      runtime: "placeholder",
      staticGuard: false,
      scriptProvenance: (p) => maps.push(p),
    });
    expect(bundled).not.toContain("only a comment");
    expect(bundled).not.toContain("CRLF_SECRET");
    expect(bundled).not.toContain("BLOCK_CRLF");
    expect(bundled).toContain("window.__crlf = 7;");
    expect(bundled).toContain('const broken = "unterminated;');

    const modOut = stripJsCommentsInProcess(
      "/* MOD_SECRET */\nexport const modVal = await Promise.resolve(99);\n",
    );
    expect(modOut).not.toContain("MOD_SECRET");
    expect(modOut).toContain("export const modVal = await Promise.resolve(99);");
  });
});
