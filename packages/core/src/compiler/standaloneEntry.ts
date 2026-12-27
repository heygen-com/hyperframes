import { inheritHostDimensions } from "@hyperframes/parsers";
import {
  outerCompositionRoots,
  readAuthoredCompositionId,
  resolveBundleSubCompositionPath,
  resolveSubCompositionContent,
} from "@hyperframes/parsers/sub-composition-validity";
import { HF_AUDIO_FX_ATTR } from "../audioFx";
import { enumerateNestedCompositionHosts, planCompositionAssembly } from "./compositionAssembly";
import { parseHTMLContent } from "./htmlDocument";

export { isTemplateEntry } from "./htmlDocument";

type ReadScene = (file: string) => string | null;

function hostIdentity(host: Element) {
  return readAuthoredCompositionId((name) => host.getAttribute(name));
}

function mountedContent(html: string, compositionId: string | null) {
  const { contentHtml, hasTemplate, ambiguity } = resolveSubCompositionContent(
    html,
    parseHTMLContent(html),
    compositionId,
  );
  if (ambiguity) return { ambiguity };
  const contentNode = parseHTMLContent(contentHtml);
  const templateRoots = hasTemplate ? outerCompositionRoots(contentNode) : undefined;
  const { innerRoot } = planCompositionAssembly<Element>({
    contentNode,
    hasTemplate,
    compositionId,
    templateRoots,
  });
  // An alias mounts the whole fragment but inherits the single scene's metadata.
  const root =
    innerRoot ?? templateRoots?.[0] ?? contentNode.querySelector("[data-composition-id]");
  return { root, innerRoot, scope: root ? (innerRoot ?? contentNode) : null };
}

interface SceneMount {
  ancestry: string[];
  id: string | null;
}

function childHosts(page: Document, read: ReadScene | undefined, { ancestry, id }: SceneMount) {
  const parent = ancestry.at(-1);
  const html = parent && read ? read(parent) : null;
  const content = !parent
    ? page
    : html && /data-composition-src/i.test(html) && mountedContent(html, id).scope;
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
      const hostId = hostIdentity(host);
      const key = JSON.stringify([file, hostId]);
      if (!readScene || seen.has(key)) continue;
      seen.add(key);
      queue.push({ ancestry: [...mount.ancestry, file], id: hostId });
    }
  }
  return null;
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

  const rootClone = root === host ? hostClone : (root.cloneNode(false) as Element);
  if (rootClone !== hostClone) {
    rootClone.removeAttribute("data-composition-src");
    rootClone.appendChild(hostClone);
  }
  // The wrapper takes the scene's length, not the whole project's; with none declared
  // it derives from its single child.
  if (sceneDuration != null) {
    rootClone.setAttribute("data-duration", sceneDuration);
  } else {
    rootClone.removeAttribute("data-duration");
  }
  setSceneFxChain(rootClone, sceneFxChain);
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
  const scene = entryHtml ? mountedContent(entryHtml, hostIdentity(host)) : null;
  if (scene?.ambiguity) throw new Error(scene.ambiguity);
  const sceneRoot = scene?.root;
  const sceneDuration =
    sceneRoot?.getAttribute("data-duration") ?? host.getAttribute("data-duration");
  const sceneFxChain = sceneRoot?.getAttribute(HF_AUDIO_FX_ATTR) || null;

  const renderClone = createStandaloneEntryRenderClone(root, host, sceneDuration, sceneFxChain);
  // Isolating a nested scene removes the page root's mount before the inliner can size it.
  const src = root.getAttribute("data-composition-src")?.trim();
  if (readScene && src && root !== host) {
    const path = resolveBundleSubCompositionPath("", src);
    const html = path && readScene(path);
    const inner = html && mountedContent(html, hostIdentity(root)).innerRoot;
    if (inner) inheritHostDimensions(renderClone, inner);
  }
  replaceBodyWithRenderClone(body, renderClone);

  return document.toString();
}
