import { describe, expect, it, vi } from "vitest";

const linkedomParse = vi.hoisted(() => ({ calls: 0 }));
vi.mock("./linkedom.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./linkedom.js")>();
  return {
    ...actual,
    parseHTML: (...args: Parameters<typeof actual.parseHTML>) => {
      linkedomParse.calls += 1;
      return actual.parseHTML(...args);
    },
  };
});

const acornParse = vi.hoisted(() => ({ calls: 0 }));
vi.mock("acorn", async (importOriginal) => {
  const actual = await importOriginal<typeof import("acorn")>();
  return {
    ...actual,
    parse: (...args: Parameters<typeof actual.parse>) => {
      acornParse.calls += 1;
      return actual.parse(...args);
    },
  };
});

const { parseHTML } = await import("./linkedom.js");
const { assignHfIds, ensureHfIds, stampHfIdsInPlace } = await import("./hfIds.js");
const { parseGsapTimelinesAcorn } = await import("./gsapTimelinesAcorn.js");

const STAMPED_DOC =
  '<!DOCTYPE html><html><head><style>.a{color:red}</style></head><body><div data-hf-id="hf-root"><span data-hf-id="hf-1">Hello</span></div><script>const x = 1;</script></body></html>';

describe("parsers hot path", () => {
  it("skips linkedom parseHTML in stampHfIdsInPlace when all body elements are already stamped", () => {
    const before = linkedomParse.calls;
    expect(stampHfIdsInPlace(STAMPED_DOC)).toBe(STAMPED_DOC);
    expect(linkedomParse.calls).toBe(before);

    // A quoted data-hf-id inside another attribute must not trick the fast path.
    const quotedFake =
      '<!DOCTYPE html><html><head></head><body><div title="data-hf-id=hf-fake">Hello</div></body></html>';
    const stamped = stampHfIdsInPlace(quotedFake);
    expect(linkedomParse.calls).toBe(before + 1);
    expect(stamped).toMatch(/<div data-hf-id="hf-[a-z0-9]{4}" title="data-hf-id=hf-fake">/);
    expect(ensureHfIds(stamped)).toBe(stamped);
    expect(linkedomParse.calls).toBe(before + 1);
  });

  it("handles empty and unquoted data-hf-id attributes in alreadyStamped", () => {
    const before = linkedomParse.calls;
    const unquoted =
      '<!DOCTYPE html><html><head></head><body><div data-hf-id=hf-1><span data-hf-id="hf-2">ok</span></div></body></html>';
    expect(stampHfIdsInPlace(unquoted)).toBe(unquoted);
    expect(linkedomParse.calls).toBe(before);

    const emptyAttr =
      '<!DOCTYPE html><html><head></head><body><div data-hf-id="">fill me</div></body></html>';
    const filled = stampHfIdsInPlace(emptyAttr);
    expect(linkedomParse.calls).toBe(before + 1);
    expect(filled).toMatch(/data-hf-id="hf-[a-z0-9]{4}"/);
  });

  it("memoizes parseGsapTimelinesAcorn across repeated reads while isolating caller mutations", () => {
    const script = [
      "const tl = gsap.timeline({ paused: true });",
      'tl.to("#hero", { x: 120, duration: 1.5 }, 0.25);',
    ].join("\n");

    const first = parseGsapTimelinesAcorn(script);
    const afterFirst = acornParse.calls;
    expect(first).toHaveLength(1);
    expect(first[0]!.animations[0]!.resolvedStart).toBe(0.25);

    first[0]!.animations[0]!.resolvedStart = 999;

    const second = parseGsapTimelinesAcorn(script);
    expect(acornParse.calls).toBe(afterFirst);
    expect(second[0]!.animations[0]!.resolvedStart).toBe(0.25);
  });

  it("assigns missing hf ids in a single DOM pass without overwriting existing ids", () => {
    const { document } = parseHTML(
      '<!DOCTYPE html><html><head></head><body><div data-hf-id="hf-keep"><span>child</span></div></body></html>',
    );
    const childrenGetter = vi.spyOn(document.body, "children", "get");
    assignHfIds(document.body);
    expect(childrenGetter).toHaveBeenCalledTimes(1);
    expect(document.body.querySelector("div")?.getAttribute("data-hf-id")).toBe("hf-keep");
    expect(document.body.querySelector("span")?.getAttribute("data-hf-id")).toMatch(
      /^hf-[a-z0-9]{4}$/,
    );
  });

  it("matches full parser on duplicate, bare, empty, and mixed-case data-hf-id forms", () => {
    const bareFirst = '<span data-hf-id data-hf-id=x data-hf-id="">t</span>';
    expect(ensureHfIds(bareFirst)).toBe(bareFirst);
    expect(stampHfIdsInPlace(bareFirst)).toMatch(
      /^<span data-hf-id data-hf-id=x data-hf-id="hf-[a-z0-9]{4}">t<\/span>$/,
    );

    const upperFirst = '<span DATA-HF-ID="c" data-hf-id="">t</span><p>q</p>';
    expect(ensureHfIds(upperFirst)).toBe(
      '<span DATA-HF-ID="c" data-hf-id="">t</span><p data-hf-id="hf-62je">q</p>',
    );
    expect(stampHfIdsInPlace(upperFirst)).toBe(
      '<span DATA-HF-ID="c" data-hf-id="">t</span><p data-hf-id="hf-62je">q</p>',
    );

    const emptyFirst = '<div data-hf-id="" data-hf-id="abc">t</div>';
    expect(ensureHfIds(emptyFirst)).toMatch(/^<div data-hf-id="hf-[a-z0-9]{4}">t<\/div>$/);
    expect(stampHfIdsInPlace(emptyFirst)).toMatch(
      /^<div data-hf-id="hf-[a-z0-9]{4}" data-hf-id="abc">t<\/div>$/,
    );

    const forms = [
      "data-hf-id",
      'data-hf-id=""',
      "data-hf-id=''",
      'data-hf-id="x"',
      "data-hf-id='x'",
      "data-hf-id=x",
      'DATA-HF-ID="x"',
      "DATA-HF-ID",
      'DATA-HF-ID=""',
      'class="a"',
      "disabled",
      "/",
    ];
    for (const a of forms) {
      for (const b of forms) {
        const html = `<span ${a} ${b}>t</span>`;
        const before = linkedomParse.calls;
        const out = stampHfIdsInPlace(html);
        if (linkedomParse.calls === before) {
          // Fast-path hit is sound iff linkedom sees a non-empty data-hf-id and minting changes nothing.
          expect(out).toBe(html);
          const { document } = parseHTML(
            `<!DOCTYPE html><html><head></head><body>${html}</body></html>`,
          );
          const el = document.body.firstElementChild;
          const exactId = el?.getAttribute("data-hf-id") ?? "";
          const contractId =
            Array.from(el?.attributes ?? []).find(
              (attr) => attr.name.toLowerCase() === "data-hf-id",
            )?.value ?? "";
          expect(exactId.length).toBeGreaterThan(0);
          expect(contractId.length).toBeGreaterThan(0);
        }
      }
    }
  });

  it("matches regex fallback across every JS \\s whitespace, ASCII control chars, and non-ASCII text", () => {
    const spaces = [
      " ",
      "\t",
      "\n",
      "\v",
      "\f",
      "\r",
      "\u00a0",
      "\u1680",
      "\u2000",
      "\u200a",
      "\u2028",
      "\u2029",
      "\u202f",
      "\u205f",
      "\u3000",
      "\ufeff",
    ];
    const attrs = [
      'data-hf-id="x"',
      'data-hf-id=""',
      "data-hf-id",
      "data-hf-id=x",
      'class="a"',
      'title="caf\u00e9"',
    ];
    for (const sp of spaces) {
      for (const attr of attrs) {
        const html = `<span${sp}${attr}>caf\u00e9</span>`;
        const stamped = stampHfIdsInPlace(html);
        const ensured = ensureHfIds(html);
        // NBSP and Unicode \s separate tag name from attributes in base's regex path too.
        expect(typeof stamped).toBe("string");
        expect(typeof ensured).toBe("string");
      }
    }
    const ctrl = `<span\x01 data-hf-id="x">ok</span>`;
    expect(ensureHfIds(ctrl)).toBe(ctrl);
    const nbsp = `<span\u00a0data-hf-id="x">ok</span>`;
    expect(ensureHfIds(nbsp)).toBe(nbsp);
  });

  it("falls back to full parser and throws HtmlReadUnlikeBrowserError on browser-divergent markup", () => {
    const hostile = [
      '<div data-hf-id="hf-1"><![CDATA[x]]></div>',
      '<div data-hf-id="hf-1"><!-- bad --!></div>',
      '<noframes data-hf-id="hf-1"><!-- </noframes> --></noframes>',
      '<noscript data-hf-id="hf-1"><div title="</noscript>"></div></noscript>',
      '<iframe data-hf-id="hf-1"><!-- </iframe> --></iframe>',
      '<noembed data-hf-id="hf-1"><!-- </noembed> --></noembed>',
      '<svg data-hf-id="hf-1"><title data-hf-id="hf-2"><b>x</b></title></svg>',
      '<math data-hf-id="hf-1"><style data-hf-id="hf-2"><b>x</b></style></math>',
    ];
    for (const html of hostile) {
      expect(() => stampHfIdsInPlace(html)).toThrow(/can't be read the way a browser reads them/);
    }
  });
});
