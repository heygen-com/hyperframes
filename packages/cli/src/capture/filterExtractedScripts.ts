import { type DefaultTreeAdapterMap, parseFragment } from "parse5";

type PageNode = DefaultTreeAdapterMap["node"];
type PageElement = DefaultTreeAdapterMap["element"];

const FRAMEWORK_SRC_PATTERNS = [
  /_next\/static\/chunks\/(main|framework|webpack|pages\/)/,
  /_next\/static\/chunks\/app\//,
  /_buildManifest\.js/,
  /_ssgManifest\.js/,
];

const NEXT_BOOTSTRAP_MARKERS = [
  "__next_f",
  "self.__next_f",
  "__NEXT_LOADED_PAGES__",
  "_N_E",
  "__NEXT_P",
];

function scriptsIn(page: PageNode): PageElement[] {
  const found: PageElement[] = [];
  const toRead = [page];
  for (let node = toRead.pop(); node; node = toRead.pop()) {
    if ("tagName" in node && node.tagName === "script") found.push(node);
    else if ("childNodes" in node) for (const child of node.childNodes) toRead.push(child);
    if ("content" in node) toRead.push(node.content);
  }
  return found;
}

const attributeOf = (script: PageElement, name: string) =>
  script.attrs.find((attribute) => attribute.name === name)?.value ?? "";

const textOf = (script: PageElement) =>
  script.childNodes.map((child) => ("value" in child ? child.value : "")).join("");

function cutScriptsOutOfText(
  source: string,
  shouldRemove: (script: PageElement) => boolean,
): string {
  const cuts = scriptsIn(parseFragment(source, { sourceCodeLocationInfo: true }))
    .filter((script) => attributeOf(script, "id") === "__NEXT_DATA__" || shouldRemove(script))
    .flatMap(({ sourceCodeLocation }) => sourceCodeLocation ?? [])
    .sort((a, b) => a.startOffset - b.startOffset);
  let kept = "";
  let from = 0;
  for (const { startOffset, endOffset } of cuts) {
    kept += source.slice(from, startOffset);
    from = endOffset;
  }
  return kept + source.slice(from);
}

export function filterExtractedScripts(
  bodyHtml: string,
  headHtml: string,
): { bodyHtml: string; headHtml: string } {
  const body = cutScriptsOutOfText(bodyHtml, (script) =>
    NEXT_BOOTSTRAP_MARKERS.some((marker) => textOf(script).includes(marker)),
  );
  const head = cutScriptsOutOfText(headHtml, (script) => {
    const src = attributeOf(script, "src");
    return FRAMEWORK_SRC_PATTERNS.some((pattern) => pattern.test(src));
  });
  return { bodyHtml: body, headHtml: head };
}
