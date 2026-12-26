import {
  checkSubCompositionUsability,
  resolveBundleSubCompositionPath,
  resolveSubCompositionContent,
} from "@hyperframes/parsers/sub-composition-validity";
import { HF_AUDIO_FX_ATTR } from "../audioFx";
import { enumerateNestedCompositionHosts, planCompositionAssembly } from "./compositionAssembly";
import { locateSceneRoot, parseHTMLContent } from "./htmlDocument";

export { isTemplateEntry } from "./htmlDocument";

type ReadScene = (file: string) => string | null;

function mountedContent(html: string | null, compositionId: string | null) {
  if (!html || !checkSubCompositionUsability(html, parseHTMLContent).ok) return null;
  const { contentHtml, hasTemplate } = resolveSubCompositionContent(html, parseHTMLContent(html));
  const contentNode = parseHTMLContent(contentHtml);
  const plan = planCompositionAssembly<Element>({ contentNode, hasTemplate, compositionId });
  return plan.innerRoot ?? contentNode;
}

interface SceneMount {
  ancestry: string[];
  id: string | null;
}

function childHosts(page: Document, read: ReadScene | undefined, { ancestry, id }: SceneMount) {
  const parent = ancestry.at(-1);
  const content = parent && read ? mountedContent(read(parent), id) : page;
  return content ? enumerateNestedCompositionHosts<Element>(content, ancestry).hosts : [];
}

// Prefer the nearest mount. Every nested path is relative to the page, even inside a template.
function findMount(page: Document, entryFile: string, readScene?: ReadScene): Element | null {
  const target = resolveBundleSubCompositionPath("", entryFile);
  if (!target) return null;
  const seen = new Set<string>();
  const queue: SceneMount[] = [{ ancestry: [], id: null }];
  for (const mount of queue) {
    for (const { host, src } of childHosts(page, readScene, mount)) {
      const file = resolveBundleSubCompositionPath("", src);
      if (!file) continue;
      if (file === target) return host;
      const hostId = host.getAttribute("data-composition-id") || null;
      const key = JSON.stringify([file, hostId]);
      if (!readScene || seen.has(key)) continue;
      seen.add(key);
      queue.push({ ancestry: [...mount.ancestry, file], id: hostId });
    }
  }
  return null;
}

function readSceneRoot(entryHtml: string | undefined): Element | null {
  return entryHtml ? locateSceneRoot(entryHtml).root : null;
}

// The scene's own chain replaces the index's, which belongs to the whole project.
function setSceneFxChain(el: Element, sceneFxChain: string | null): void {
  if (sceneFxChain) {
    el.setAttribute(HF_AUDIO_FX_ATTR, sceneFxChain);
  } else {
    el.removeAttribute(HF_AUDIO_FX_ATTR);
  }
}

function createStandaloneEntryRenderClone(
  root: Element,
  host: Element,
  sceneDuration: string | null,
  sceneFxChain: string | null,
): Element {
  const hostClone = host.cloneNode(true) as Element;
  hostClone.setAttribute("data-start", "0");

  if (root === host) {
    setSceneFxChain(hostClone, sceneFxChain);
    return hostClone;
  }

  const rootClone = root.cloneNode(false) as Element;
  rootClone.removeAttribute("data-composition-src");
  // The wrapper takes the scene's length, not the whole project's; with none declared
  // it derives from its single child.
  if (sceneDuration != null) {
    rootClone.setAttribute("data-duration", sceneDuration);
  } else {
    rootClone.removeAttribute("data-duration");
  }
  setSceneFxChain(rootClone, sceneFxChain);
  rootClone.appendChild(hostClone);
  return rootClone;
}

// Library scripts (GSAP and the like) may live in <body>; they stay, ahead of the scene that needs them.
function replaceBodyWithRenderClone(body: HTMLElement, renderClone: Element): void {
  const libraries = (Array.from(body.children) as Element[]).filter(
    (child) => child.tagName === "SCRIPT" && child.hasAttribute("src"),
  );
  if (renderClone.localName === "body") {
    renderClone.prepend(...libraries);
    body.replaceWith(renderClone);
    return;
  }
  while (body.firstChild) {
    body.removeChild(body.firstChild);
  }
  for (const library of libraries) body.appendChild(library);
  body.appendChild(renderClone);
}

export function extractStandaloneEntryFromIndex(
  indexHtml: string,
  entryFile: string,
  entryHtml?: string,
  readScene?: ReadScene,
): string | null {
  const document = parseHTMLContent(indexHtml);
  const body = document.querySelector("body");
  if (!body) return null;

  const root =
    [body, ...Array.from(body.children)].find((candidate) =>
      candidate.hasAttribute("data-composition-id"),
    ) ?? null;
  if (!root) return null;
  const host = findMount(document, entryFile, readScene);
  if (!host) return null;

  // The scene file owns its duration; the mount's window is the fallback.
  const sceneRoot = readSceneRoot(entryHtml);
  const sceneDuration =
    sceneRoot?.getAttribute("data-duration") ?? host.getAttribute("data-duration");
  const sceneFxChain = sceneRoot?.getAttribute(HF_AUDIO_FX_ATTR) || null;

  const renderClone = createStandaloneEntryRenderClone(root, host, sceneDuration, sceneFxChain);
  replaceBodyWithRenderClone(body, renderClone);

  return document.toString();
}
