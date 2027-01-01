import { isDeepStrictEqual } from "node:util";
import { describe, expect, it } from "vitest";
import {
  bareOrQuotedCssUrlMatches,
  blockCommentMatches,
  cssImportMatches,
  cssRuleMatches,
  fontFaceBlockMatches,
  maskImageUrlMatches,
  styleBlockMatches,
  styleAssetUrlMatches,
  cssUrlMatches,
  hasBackgroundImageDeclaration,
  importRuleMatches,
  localFontFaceUrlMatches,
  rawCssUrlMatches,
  remoteBackgroundUrlMatches,
  remoteFontFaceUrlMatches,
  replaceMatches,
  sceneCssUrlMatches,
  stylesheetLinkMatches,
  urlHashRefMatches,
  type ScanMatch,
} from "./cssUrlScans";
import { rewriteCssAssetUrls } from "./rewriteSubCompPaths";

type Scan = (source: string) => Iterable<ScanMatch<Array<string | undefined>>>;

const SCANS: Array<[Scan, RegExp]> = [
  [
    cssUrlMatches,
    /\burl\(\s*(["']?)((?<=")[^"\s](?:[^"]*[^"\s])?|(?<=')[^'\s](?:[^']*[^'\s])?|(?<!["'])[^)"'\s](?:[^)"']*[^)"'\s])?)\1\s*\)/g,
  ],
  [rawCssUrlMatches, /\burl\(\s*(["']?)((?<=")[^"]+|(?<=')[^']+|(?<!["'])[^)"']+)\1\s*\)/g],
  [
    cssImportMatches,
    /@import\s+(?:url\(\s*(["']?)([^)"']+)\1\s*\)|(["'])([^"']+)\3)\s*([^;]*);\s*/g,
  ],
  [urlHashRefMatches, /(url\(\s*)(["']?)#([^"')\s]+)\2(\s*\))/gi],
  [sceneCssUrlMatches, /url\(\s*(['"]?)(.*?)\1\s*\)|@import\s+(['"])(.*?)\3/gi],
  [importRuleMatches, /@import\s+url\([^)]*\)\s*;|@import\s+["'][^"']+["']\s*;/gi],
  [
    remoteBackgroundUrlMatches,
    /background(?:-image)?\s*:\s*[^;}"']*?url\(\s*["']?(https?:\/\/[^"')]+)["']?\s*\)/gi,
  ],
  [remoteFontFaceUrlMatches, /url\(["']?(https?:\/\/[^"')]+)["']?\)/gi],
  [localFontFaceUrlMatches, /url\(["']?(?!data:|file:|https?:\/\/)([^"')]+)["']?\)/gi],
  [bareOrQuotedCssUrlMatches, /\burl\(\s*(?:"([^"]+)"|'([^']+)'|([^"')\s]+))\s*\)/gi],
  [
    maskImageUrlMatches,
    /\b(?:-webkit-)?mask-image\s*:\s*[^;{}]*url\(\s*(?:"([^"]+)"|'([^']+)'|([^"')\s]+))\s*\)/gi,
  ],
  [styleBlockMatches, /<style\b[^>]*>([\s\S]*?)<\/style>/gi],
  [fontFaceBlockMatches, /@font-face\s*\{([^}]*)\}/gi],
  [blockCommentMatches, /\/\*[\s\S]*?\*\//g],
  [stylesheetLinkMatches, /<link\b[^>]*\brel=["']stylesheet["'][^>]*>/gi],
  [cssRuleMatches, /([^{}]+)\{([^}]*)\}/g],
];
const LINEAR_SIZE = 250_000;

const cpuUsage = process.threadCpuUsage ?? process.cpuUsage;
const runsPerSample = process.platform === "win32" ? 4 : 1;

function fastestMs(run: () => void): number {
  let best = Infinity;
  for (let i = 0; i < 3; i++) {
    const started = cpuUsage();
    for (let n = 0; n < runsPerSample; n++) run();
    const { user, system } = cpuUsage(started);
    best = Math.min(best, (user + system) / 1000 / runsPerSample);
  }
  return best;
}

/** Four times the input may take about four times as long; a quadratic scan takes sixteen.
 * Average four scans on Windows to keep its 16 ms CPU ticks below the noise allowance. */
function expectLinear(run: (size: number) => void): void {
  const small = fastestMs(() => run(LINEAR_SIZE));
  const large = fastestMs(() => run(4 * LINEAR_SIZE));
  expect(large).toBeLessThan(8 * small + 25);
}

const BACKGROUND_IMAGE_DECL =
  /(?:^|;|\{)\s*background(?:-image)?\s*:[^;}]*(?:\bgradient\s*\(|url\s*\()/i;

const TOKENS = [
  "url(",
  "URL(",
  "uRl(",
  "xurl(",
  "url",
  "@import",
  "@IMPORT ",
  "@import ",
  "@import url(",
  "@import 'a",
  '@import "b c"',
  "@import\turl( '",
  "background",
  "BACKGROUND-IMAGE",
  "-image",
  "background:",
  "background: url(",
  "background-image:url( 'https://",
  " url(http://a",
  "url(https://",
  "url('http://x",
  "url(#a)",
  "url(",
  "gradient(",
  "xgradient(",
  "-gradient (",
  "http://",
  "HTTPS://",
  "https:/",
  "data:",
  "file:",
  "#",
  "#a",
  '"',
  "'",
  ")",
  "(",
  ";",
  "{",
  "}",
  ":",
  " ",
  "  ",
  "\n",
  "\t",
  "\r",
  "\u2028",
  "\u00a0",
  "a",
  "b c",
  "_",
  "\\",
  "-",
  "/x.png",
  "mask-image:",
  'url("")',
  "url('' )",
  "-WEBKIT-mask-image",
  "a-webkit-mask-image :",
  "<style",
  "<STYLE x>",
  ">",
  "</style>",
  "</STYLE>",
  "@font-face",
  "@FONT-FACE {",
  "/*",
  "*/",
  "/*/",
  "<link",
  "<LINK ",
  ' rel="stylesheet"',
  "REL='STYLESHEET'",
  "xrel='stylesheet'",
  "rel=\"stylesheet'",
];

function pages(count: number): string[] {
  let seed = 7;
  const next = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
  return Array.from({ length: count }, () =>
    Array.from(
      { length: 1 + Math.floor(next() * 24) },
      () => TOKENS[Math.floor(next() * TOKENS.length)],
    ).join(""),
  );
}

function disagreements(page: string): string[] {
  const out: string[] = [];
  for (const [scan, pattern] of SCANS) {
    const scanned = [...scan(page)].map((m) => [m.index, ...m.parts]);
    const matched = [...page.matchAll(pattern)].map((m) => [m.index, ...m]);
    if (!isDeepStrictEqual(scanned, matched)) out.push(`${scan.name}: ${JSON.stringify(page)}`);
  }
  if (hasBackgroundImageDeclaration(page) !== BACKGROUND_IMAGE_DECL.test(page))
    out.push(`hasBackgroundImageDeclaration: ${JSON.stringify(page)}`);
  return out;
}

describe("CSS url scans", () => {
  const samples = pages(20_000);
  const batchSize = 1_000;
  it.each(Array.from({ length: samples.length / batchSize }, (_, i) => i * batchSize))(
    "find every match the regexes they replace find, groups included, from case %i",
    (start) => {
      expect(samples.slice(start, start + batchSize).flatMap(disagreements)).toEqual([]);
    },
  );

  it("includes quoted imports when looking for references and skips comments and strings", () => {
    const css = String.raw`/* url( @import "unused.css" */ @IMPORT "say\"hi.css"; @import URL(theme.css); p { content: '@import "literal.css"'; background: url(icon.png) }`;
    const paths = [...styleAssetUrlMatches(css, "references")].map(({ parts }) => parts[2]);
    expect(paths).toEqual([String.raw`say\"hi.css`, "theme.css", "icon.png"]);
    expect([...styleAssetUrlMatches(css)].map(({ parts }) => parts[2])).toEqual(["icon.png"]);
  });

  it("keeps parentheses and the other quote inside a quoted URL", () => {
    const css = `url( "hero (1).png" ), url('say "hi"'), url("don't.png"), url(next.png)`;
    expect([...styleAssetUrlMatches(css)].map((match) => match.parts)).toEqual([
      [`url( "hero (1).png" )`, '"', "hero (1).png"],
      [`url('say "hi"')`, "'", 'say "hi"'],
      [`url("don't.png")`, '"', "don't.png"],
      ["url(next.png)", "", "next.png"],
    ]);
  });

  it("picks the scene's picture when its quoted filename also exists at the root", () => {
    const assets = new Set(["hero (1).png", "scenes/hero (1).png", "logo (2).png"]);
    const css = `background: url("hero (1).png?v=2#crop"), url('logo (2).png')`;
    expect(rewriteCssAssetUrls(css, "scenes/card.html", (file) => assets.has(file))).toBe(
      `background: url("scenes/hero%20%281%29.png?v=2#crop"), url('logo (2).png')`,
    );
  });

  it("keeps CSS escapes in quoted filenames from becoming directory separators", () => {
    const css = String.raw`url("../hero\ (1).png"), url('../a (2) \').png')`;
    expect(rewriteCssAssetUrls(css, "scenes/card.html")).toBe(
      `url("hero%20%281%29.png"), url('a%20%282%29%20%27%29.png')`,
    );
  });

  it.each([
    [String.raw`hero\ 1.png`, "scenes/hero%201.png"],
    [String.raw`hero\20 1.png`, "scenes/hero%201.png"],
    [String.raw`../hero\ 1.png`, "hero%201.png"],
    [String.raw`../hero\(1\).png`, "hero%281%29.png"],
    [String.raw`../hero\'s\ \(1\).png`, "hero%27s%20%281%29.png"],
    [String.raw`../hero.png\ `, "hero.png"],
    [String.raw`../hero.png\20`, "hero.png"],
    [String.raw`../hero.png\9`, "hero.png"],
    [String.raw`\ hero\ 1.png`, "scenes/hero%201.png"],
    [String.raw`../he\9 ro.png`, "hero.png"],
    [String.raw`../he\a ro.png`, "hero.png"],
    [String.raw`../he\d ro.png`, "hero.png"],
    [String.raw`../he\c ro.png`, "he%0Cro.png"],
    [String.raw`../hero.png\1f`, "hero.png"],
    [String.raw`../hero.png\a0`, "hero.png%C2%A0"],
    [String.raw`../😀\ 1.png`, "%F0%9F%98%80%201.png"],
  ])("keeps the scene picture for quoted and unquoted %s", (input, output) => {
    const assets = new Set(["scenes/hero 1.png", "hero 1.png"]);
    for (const quote of ['"', "'", ""]) {
      const css = `url(${quote}${input}${quote}), url(../next.png)`;
      expect(rewriteCssAssetUrls(css, "scenes/card.html", (file) => assets.has(file))).toBe(
        `url(${quote}${output}${quote}), url(next.png)`,
      );
    }
  });

  it.each([
    "../hero\\\n1.png",
    "../hero\\\r\n1.png",
    "../hero\\\r1.png",
    "../hero\\\f1.png",
    "../hero\\ 1 copy.png",
    "../hero\\20  1.png",
    "../hero\\\\ 1.png",
    "../hero\t1.png",
  ])("leaves the invalid unquoted address %j untouched and rebases the next one", (bad) => {
    const css = `url(${bad}), url(../next.png)`;
    expect(rewriteCssAssetUrls(css, "scenes/card.html")).toBe(`url(${bad}), url(next.png)`);
  });

  it.each([
    "bad path/*foo.png",
    "bad path}/*foo.png",
    "bad path}{/*foo.png",
    "bad} path/*foo.png",
    String.raw`bad path\)/*foo.png`,
    "bad url(../item.png)",
  ])("keeps %s inside the broken address and finds the next scene picture", (bad) => {
    const assets = new Set(["ok.png", "scenes/ok.png"]);
    const rule = `.bad{background:url(${bad})}`;
    const css = rule + ".good{background:url(ok.png)}";
    expect(rewriteCssAssetUrls(css, "scenes/card.html", (file) => assets.has(file))).toBe(
      rule + ".good{background:url(scenes/ok.png)}",
    );
  });

  it("keeps quoted continuations and the whitespace ending a hexadecimal escape", () => {
    const css = 'url("../hero\\\n1.png"), url( ../hero\\20\r\n1.png  )';
    expect(rewriteCssAssetUrls(css, "scenes/card.html")).toBe(
      'url("hero1.png"), url(hero%201.png)',
    );
  });

  it("leaves text inside a bad URL alone and resumes at the next real rule", () => {
    const swallowed = String.raw`.bad{background:url(../bad\);} .good{background:url(../ok.png)}`;
    const css = swallowed + " .later{background:url(../later.png)}";
    expect(rewriteCssAssetUrls(css, "scenes/card.html")).toBe(
      swallowed + " .later{background:url(later.png)}",
    );
  });

  it("rebases the next image even after a long CSS identifier", () => {
    const start = ".a{--payload:" + "a".repeat(300_000) + ";background:";
    expect(rewriteCssAssetUrls(start + "url(../hero.png)}", "scenes/card.html")).toBe(
      start + "url(hero.png)}",
    );
  });

  it("preserves spaces encoded in the filename itself", () => {
    expect(rewriteCssAssetUrls("url(../%20hero.png%20)", "scenes/card.html")).toBe(
      "url(%20hero.png%20)",
    );
  });

  it("removes a tab escaped by a backslash inside a filename", () => {
    const css = "url(../he\\\tro  )";
    expect(rewriteCssAssetUrls(css, "scenes/card.html")).toBe("url(hero)");
  });

  it("counts the UTF-8 bytes of a decoded query", () => {
    const css = String.raw`url(../a.png?q=\1F601)`;
    let growth = 0;
    const result = rewriteCssAssetUrls(css, "scenes/card.html", undefined, (bytes) => {
      growth += bytes;
    });
    expect(result).toBe("url(a.png?q=😁)");
    expect(growth).toBe(Buffer.byteLength(result) - Buffer.byteLength(css));
  });

  it("escapes unquoted query and fragment characters and counts the emitted text", () => {
    const css = String.raw`url( ../a.png?q=\(a\ b\)\"\'#x\  )`;
    let growth = 0;
    const result = rewriteCssAssetUrls(css, "scenes/card.html", undefined, (bytes) => {
      growth += bytes;
    });
    expect(result).toBe(String.raw`url(a.png?q=\000028a\000020b\000029\000022\000027#x)`);
    expect(growth).toBe(result.length - css.length);
  });

  it("leaves escaped non-local URLs alone and stops after an even number of backslashes", () => {
    const prefix = String.raw`url(data:image/svg+xml,a\)b), url(https\://example.org/a\ b), `;
    const css = prefix + String.raw`url(../a.png?q=\\), url(../next.png)`;
    expect(rewriteCssAssetUrls(css, "scenes/card.html", () => true)).toBe(
      prefix + String.raw`url(a.png?q=\00005c), url(next.png)`,
    );
  });

  it("leaves a disabled import in its comment when rebasing a scene", () => {
    const disabled = '/* @import url("dark (1).css"); */';
    const css = `${disabled} .a{background:url("card (2).png")}`;
    const rebased = rewriteCssAssetUrls(css, "scenes/card.html", () => true);
    expect(rebased).toBe(`${disabled} .a{background:url("scenes/card%20%282%29.png")}`);
    expect([...cssImportMatches(rebased)]).toEqual([]);
  });

  it("recovers the next background after a broken quoted line", () => {
    const css = `url("../oops)\n.a{background:url('../ok.png')} .b{background:url(").png")}`;
    expect(rewriteCssAssetUrls(css, "scenes/card.html")).toBe(css.replace("../ok", "ok"));
  });

  it("keeps scanning after an escaped quote in a selector or unquoted URL", () => {
    for (const prefix of [
      String.raw`.don\'t{background:`,
      String.raw`a{background:url(a\'b.png),`,
    ]) {
      const css = `${prefix}url(../ok.png)}`;
      expect(rewriteCssAssetUrls(css, "scenes/card.html")).toBe(`${prefix}url(ok.png)}`);
    }
  });

  it("counts the emitted path and keeps an escaped quote inside a query", () => {
    const css = String.raw`content:'url("../note (1).png")'; background:url("../a (1).png?q=\"x")`;
    let growth = 0;
    const result = rewriteCssAssetUrls(css, "scenes/card.html", undefined, (bytes) => {
      growth += bytes;
    });
    expect(result).toBe(
      String.raw`content:'url("../note (1).png")'; background:url("a%20%281%29.png?q=\000022x")`,
    );
    expect(growth).toBe(result.length - css.length);
  });

  it("finds the same URL groups as the reference patterns for spaces and escapes", () => {
    const css = `a{b:url( "x (1).png" )} c{d:url('say "hi"')} e{f:url(\\(g\\))} h{i:url(  )}`;
    for (const [scan, pattern] of SCANS.slice(0, 2)) {
      expect([...scan(css)].map((m) => m.parts)).toEqual(
        [...css.matchAll(pattern)].map((m) => [...m]),
      );
    }
  });

  it.each([
    "{background:xgradient(1px)}",
    "{background:-gradient (1px)}",
    "a;background-image : url (x)",
    "{background:red;url(x)}",
  ])("tell a background image in %j as the regex does", (css) => {
    expect(hasBackgroundImageDeclaration(css)).toBe(BACKGROUND_IMAGE_DECL.test(css));
  });

  it("replace like String.prototype.replace with a function", () => {
    const css = `a{b:url(x.png)} c{d:url( 'y.png' )}`;
    const replace = (full: string, quote: string, url: string) => `url(${quote}<${url}>${quote})`;
    expect(replaceMatches(css, cssUrlMatches(css), replace)).toBe(
      css.replace(SCANS[0]![1], replace),
    );
  });

  // At 1 MB each regex above runs for minutes or more on these pages; the scans take milliseconds.
  const unclosed = [
    "url(",
    "url( ",
    "url(a ",
    "url('",
    "url(#a",
    "@import url(",
    "@import 'a",
    "{background:",
    "background:url(http://",
    "url(http://",
    "url(a",
    " ",
    "mask-image:url(",
    "mask-image:",
    "<style",
    "<style>",
    "@font-face{",
    "/* ",
    "<link ",
    "a",
    "{a",
  ];
  const readers = [
    ...SCANS.map(([scan]) => ({ name: scan.name, read: (page: string) => Array.from(scan(page)) })),
    {
      name: styleAssetUrlMatches.name,
      read: (page: string) => Array.from(styleAssetUrlMatches(page)),
    },
    { name: hasBackgroundImageDeclaration.name, read: hasBackgroundImageDeclaration },
  ];
  for (const { name, read } of readers) {
    it.each(unclosed)(
      `${name} scans a page of unclosed %j in time linear in its length`,
      (unit) => {
        expectLinear((size) => read(unit.repeat(Math.floor(size / unit.length))));
      },
    );
  }

  it("let rewriteCssAssetUrls rewrite a page of unclosed url( in time linear in its length", () => {
    expectLinear((size) => {
      const css = "url(".repeat(size / 4);
      expect(rewriteCssAssetUrls(css, "compositions/scene.html")).toBe(css);
    });
  });
});
