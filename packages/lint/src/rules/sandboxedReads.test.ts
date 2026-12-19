import { describe, expect, it } from "vitest";
import { lintHyperframeHtml } from "../hyperframeLinter.js";

const film = (script: string, attrs = "") => `<html><body>
<div data-composition-id="main" data-width="1920" data-height="1080" data-duration="4"></div>
<script${attrs}>
${script}
</script>
</body></html>`;

async function found(html: string) {
  const { findings } = await lintHyperframeHtml(html);
  return findings.filter(({ code }) => code === "sandboxed_preview_read");
}
const reads = async (script: string, attrs?: string) =>
  (await found(film(script, attrs))).map(({ message }) => message.split("`")[1]);

describe("sandboxed_preview_read", () => {
  it("warns at the read and names what to use instead", async () => {
    const [storage, outer] = await found(
      film(`const theme = localStorage.getItem("theme");\nconst w = window.parent.innerWidth;`),
    ).then((all) => all.sort((a, b) => (a.line ?? 0) - (b.line ?? 0)));
    expect(storage).toMatchObject({
      severity: "warning",
      line: 4,
      column: 15,
      snippet: 'localStorage.getItem("theme");',
    });
    expect(storage?.fixHint).toContain("data-composition-variables");
    expect(outer).toMatchObject({ line: 5 });
    expect(outer?.fixHint).toContain("window.parent.postMessage()");
  });

  // Each of these threw a SecurityError in a Chrome frame sandboxed without allow-same-origin.
  it.each([
    ["localStorage.getItem('a')", "localStorage"],
    ["typeof localStorage", "localStorage"],
    ["window.localStorage?.getItem('a')", "window.localStorage"],
    ["window['localStorage']", "window['localStorage']"],
    ["sessionStorage.length", "sessionStorage"],
    ["document.cookie", "document.cookie"],
    ["document.cookie = 'a=1'", "document.cookie"],
    ["window.parent.document", "window.parent.document"],
    ["window.parent.settings = 1", "window.parent.settings"],
    ["window.parent.parent.document", "window.parent.parent.document"],
    ["parent.document", "parent.document"],
    ["top.document", "top.document"],
    ["window.parent.location.search", "window.parent.location.search"],
    ["x = top.location.href", "top.location.href"],
    ["window.parent.window.document", "window.parent.window.document"],
    ["const { localStorage: store } = window", "localStorage"],
    ["const { document: outside } = window.parent", "document"],
  ])("warns on %s", async (code, read) => {
    expect(await reads(`${code};`)).toEqual([read]);
    expect(await reads(`export const x = 1; ${code};`, ' type="module"')).toEqual([read]);
  });

  // Each of these ran in that frame.
  it.each([
    "window.parent.postMessage({ type: 'x' }, '*')",
    "if (window.parent !== window) window.parent.focus()",
    "'localStorage' in window",
    "window.parent.length",
    "window.parent.location = 'https://example.com'",
    "window.parent.location.href = 'https://example.com'",
    "window.parent.location.replace('https://example.com')",
  ])("stays quiet on %s", async (code) => {
    expect(await reads(`${code};`)).toEqual([]);
  });

  it.each([
    ["a try with a catch", "try { x = localStorage.a } catch { x = null }"],
    ["a try outside its callback", "try { ['a'].map((k) => localStorage[k]) } catch {}"],
    [
      "a helper only called in a try",
      "function load() { return localStorage.a } try { load() } catch {}",
    ],
    [
      "a helper's helper",
      "const a = () => document.cookie; const b = () => a(); try { b() } catch {}",
    ],
    [
      "a helper that calls itself",
      "function walk(n) { localStorage[n]; if (n) walk(n - 1) } try { walk(3) } catch {}",
    ],
    [
      "an object's method",
      "const api = { load() { return localStorage.a } }; try { api.load() } catch {}",
    ],
    [
      "a class's method",
      "class S { load() { return localStorage.a } } try { new S().load() } catch {}",
    ],
    [
      "an assigned method",
      "const api = {}; api.load = () => localStorage.a; try { api.load() } catch {}",
    ],
    [
      "a helper that runs a callback in a try",
      "function safe(fn) { try { return fn() } catch { return null } } safe(() => localStorage.a)",
    ],
    ["a promise with a catch", "fetch('/x').then(() => localStorage.a).catch(() => {})"],
    [
      "an async helper with a catch",
      "async function load() { return localStorage.a } load().catch(() => {})",
    ],
    [
      "a helper handed by name to one that guards it",
      "function load() { return localStorage.a } const safe = (fn) => { try { fn() } catch {} }; safe(load)",
    ],
    [
      "a method called through this",
      "const app = { load() { return localStorage.a }, start() { try { this.load() } catch {} } }; app.start()",
    ],
    [
      "a method another object has too",
      "const prefs = { load() { return localStorage.a } }; try { prefs.load() } catch {} audio.load()",
    ],
    ["a new promise with a catch", "new Promise((ok) => ok(localStorage.a)).catch(() => {})"],
    [
      "a class's method on a named instance",
      "class S { load() { return localStorage.a } } const s = new S(); try { s.load() } catch {}",
    ],
    [
      "a method its constructor adds",
      "class S { constructor() { this.load = () => localStorage.a } } const s = new S(); try { s.load() } catch {}",
    ],
    [
      "a named handler in a promise with a catch",
      "function paint() { localStorage.a } fetch('/x').then(paint).catch(() => {})",
    ],
    [
      "a class's own guarding helper",
      "class S { safe(fn) { try { return fn() } catch {} } theme() { return this.safe(() => localStorage.a) } } new S().theme()",
    ],
    ["a class field", "class S { load = () => localStorage.a } try { new S().load() } catch {}"],
    [
      "a private method",
      "class S { #load() { return localStorage.a } run() { try { this.#load() } catch {} } } new S().run()",
    ],
    [
      "a guarding helper that uses call",
      "function safe(fn) { try { fn.call(null) } catch {} } safe(() => localStorage.a)",
    ],
    [
      "a guarding helper whose callback has a default",
      "function safe(fn = () => {}) { try { fn() } catch {} } safe(() => localStorage.a)",
    ],
    ["our own frost block's guard", "try { new URL(window.parent.location.search) } catch {}"],
    ["a comment", "// localStorage.getItem('a')\n/* window.parent.document */"],
    ["a string", "const s = 'localStorage and document.cookie and window.parent.document'"],
    ["its own name", "const localStorage = new Map(); localStorage.get('a')"],
    ["its own parent", "function box(parent) { return parent.document + parent.width }"],
    ["an import's name", "import { parent } from './scene.js'; parent.document"],
    ["its own top", "let top = { document: 1 }; top.document"],
    ["another object's member", "node.parent.document; box.localStorage; jar.cookie"],
    ["an object key", "const o = { localStorage: 1, cookie: 2 }"],
  ])("stays quiet on %s", async (_why, script) => {
    expect(await reads(script)).toEqual([]);
  });

  it.each([
    ["a try with no catch", "try { localStorage.a } finally { done() }"],
    ["a read in the catch", "try { a() } catch { localStorage.a }"],
    [
      "a helper also called outside the try",
      "function load() { return localStorage.a } try { load() } catch {} load()",
    ],
    ["a callback a helper runs unguarded", "function run(fn) { fn() } run(() => localStorage.a)"],
    [
      "a value passed to a guarding helper",
      "function safe(fn) { try { return fn() } catch {} } safe(localStorage.a)",
    ],
    [
      "a value read before the promise with a catch exists",
      "fetch(localStorage.getItem('url')).then((r) => r.json()).catch(() => {})",
    ],
    [
      "a plain helper's promise with a catch",
      "function load() { return fetch(localStorage.a) } load().catch(() => {})",
    ],
    [
      "a callback run outside its helper's try",
      "function setup(fn) { try { JSON.parse('{') } catch {} fn() } setup(() => localStorage.a)",
    ],
    [
      "a callback beside the one its helper guards",
      "function both(a, b) { try { a() } catch {} b() } both(() => 1, () => localStorage.a)",
    ],
    [
      "a helper named like another object's guard",
      "const api = { safe(fn) { try { fn() } catch {} } }; function safe(fn) { fn() } safe(() => localStorage.a)",
    ],
    [
      "a method named like another object's, called in a try",
      "const prefs = { get: (k) => localStorage[k] }; try { cache.get('a') } catch {} use(prefs)",
    ],
    ["a load handler", "window.onload = () => localStorage.a"],
    ["a promise with no catch", "fetch('/x').then(() => localStorage.a)"],
    [
      "a named handler in a promise with no catch",
      "function paint() { localStorage.a } fetch('/x').then(paint)",
    ],
    [
      "a helper called while a promise is built",
      "function url() { return localStorage.a } fetch(url()).then(draw).catch(() => {})",
    ],
    ["a longer promise with no catch", "fetch('/x').then(() => localStorage.a).then(draw)"],
    ["a helper no script is seen to call", "function onTap() { return localStorage.a }"],
    ["a helper that only calls itself", "function load() { localStorage.a; load() }"],
  ])("still warns on %s", async (_why, script) => {
    expect(await reads(script)).toEqual(["localStorage"]);
  });

  it("follows each helper once, however many ways lead to it", async () => {
    const steps = Array.from(
      { length: 40 },
      (_, i) => `const f${i + 1} = () => f${i}() + f${i}();`,
    );
    const script = `const f0 = () => localStorage.a; ${steps.join(" ")} try { f40() } catch {}`;
    expect(await reads(script)).toEqual([]);
  });

  it("leaves a script the browser never runs alone", async () => {
    expect(await reads("localStorage.getItem('a')", ' type="text/template"')).toEqual([]);
    expect(await reads("localStorage.getItem('a')", ' type="Text/JavaScript"')).toHaveLength(1);
  });

  it("knows a name another script declares, and reports one read once", async () => {
    const two = film("const parent = {};").replace(
      "</body>",
      "<script>parent.document; document.cookie; document.cookie;</script></body>",
    );
    expect((await found(two)).map(({ message }) => message.split("`")[1])).toEqual([
      "document.cookie",
    ]);
  });
});
