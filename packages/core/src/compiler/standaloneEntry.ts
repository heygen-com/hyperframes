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
type ResolveScene = (src: string) => string | null;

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

interface SceneSize {
  width: string;
  height: string;
}

function declaredSize(el: Element, inner?: Element | null): SceneSize | null {
  if (!el.hasAttribute("data-composition-id")) return null;
  const from = (name: string) => {
    const own = el.getAttribute(name);
    return own || inner?.getAttribute(name) || own;
  };
  const width = from("data-width");
  const height = from("data-height");
  return width !== null && height !== null ? { width, height } : null;
}

function ownSize(el: Element, src: string | undefined): SceneSize | null {
  const size = declaredSize(el);
  // A mount can still inherit an empty dimension from its scene.
  return src && (!size?.width || !size.height) ? null : size;
}

// The viewport uses the first sized composition in document order, including
// siblings the standalone clone omits. A mounted file replaces its fallback children.
function pageSize(page: Document, read: ReadScene, resolveScene: ResolveScene): SceneSize | null {
  const visited = new Set<string>();
  function visit(content: ParentNode, ancestry: string[]): SceneSize | null {
    const hosts = new Map(
      enumerateNestedCompositionHosts<Element>(content, ancestry).hosts.map(({ host, src }) => [
        host,
        src,
      ]),
    );
    let replaced: Element | undefined;
    for (const el of content.querySelectorAll(
      "[data-composition-id][data-width][data-height], [data-composition-src]",
    )) {
      if (replaced?.contains(el)) continue;
      const src = hosts.get(el);
      const size = ownSize(el, src);
      if (size) return size;
      const file = src && resolveScene(src);
      if (!file) continue;
      replaced = el;
      const mounted = visitHost(el, file, ancestry);
      if (mounted) return mounted;
    }
    return null;
  }
  function visitHost(host: Element, file: string, ancestry: string[]): SceneSize | null {
    const id = hostIdentity(host);
    const key = JSON.stringify([
      file,
      id,
      host.getAttribute("data-width"),
      host.getAttribute("data-height"),
    ]);
    if (visited.has(key)) return null;
    visited.add(key);
    const html = read(file);
    const scene = html && mountedContent(html, id);
    if (!scene || !scene.scope) return null;
    const inherited =
      scene.innerRoot && (id ? declaredSize(host, scene.innerRoot) : declaredSize(scene.innerRoot));
    return inherited ?? visit(scene.scope, [...ancestry, file]);
  }
  return visit(page, []);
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
function findMount(
  page: Document,
  entryFile: string,
  resolveScene: ResolveScene,
  readScene?: ReadScene,
): Element | null {
  const target = resolveBundleSubCompositionPath("", entryFile);
  if (!target) return null;
  const seen = new Set<string>();
  const queue: SceneMount[] = [{ ancestry: [], id: null }];
  for (const mount of queue) {
    for (const { host, src } of childHosts(page, readScene, mount)) {
      const file = resolveScene(src);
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
  resolveScene: ResolveScene = (src) => resolveBundleSubCompositionPath("", src),
): string | null {
  const document = parseHTMLContent(indexHtml);
  const body = document.querySelector("body");
  if (!body) return null;

  const root =
    [body, ...Array.from(body.children)].find((candidate) =>
      candidate.hasAttribute("data-composition-id"),
    ) ?? null;
  if (!root) return null;
  const host = findMount(document, entryFile, resolveScene, readScene);
  if (!host) return null;

  // The scene file owns its duration; the mount's window is the fallback.
  const scene = entryHtml ? mountedContent(entryHtml, hostIdentity(host)) : null;
  if (scene?.ambiguity) throw new Error(scene.ambiguity);
  const sceneRoot = scene?.root;
  const sceneDuration =
    sceneRoot?.getAttribute("data-duration") ?? host.getAttribute("data-duration");
  const sceneFxChain = sceneRoot?.getAttribute(HF_AUDIO_FX_ATTR) || null;

  const renderClone = createStandaloneEntryRenderClone(root, host, sceneDuration, sceneFxChain);
  if (
    readScene &&
    host.ownerDocument !== document &&
    (!declaredSize(root) || root.hasAttribute("data-composition-src"))
  ) {
    const size = pageSize(document, readScene, resolveScene);
    if (size) {
      renderClone.setAttribute("data-width", size.width);
      renderClone.setAttribute("data-height", size.height);
    }
  }
  replaceBodyWithRenderClone(body, renderClone);

  return document.toString();
}
