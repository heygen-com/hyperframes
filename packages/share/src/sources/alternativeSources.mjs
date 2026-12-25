// @ts-check
import { HtmlReadUnlikeBrowserError, parseHTML } from "@hyperframes/parsers/linkedom";
import { decodeAuthoredAttribute } from "@hyperframes/parsers/html-attribute-spans";

/** @typedef {import("@hyperframes/parsers/html-attribute-spans").HtmlOpeningTagSpan} Tag
 * @typedef {{ satisfied?: boolean }} Alternatives */

/** Template contents are separate fragments in the DOM, but are present in the opening-tag scan.
 * @param {Document} document */
function* mediaElements(document) {
  const selector = "source,template";
  const stack = [Array.from(document.querySelectorAll(selector))[Symbol.iterator]()];
  while (stack.length) {
    const entry = stack[stack.length - 1].next();
    if (entry.done) {
      stack.pop();
      continue;
    }
    const element = entry.value;
    if (element.localName !== "template") yield element;
    else if ("content" in element) {
      const content = /** @type {HTMLTemplateElement} */ (element).content;
      stack.push(Array.from(content.querySelectorAll(selector))[Symbol.iterator]());
    }
  }
}

/** An export reads a media element's own src, else its first local source, and tries no other.
 * @param {Element} parent @param {WeakMap<Element,Alternatives>} members */
function groupChildren(parent, members) {
  if (!["video", "audio"].includes(parent.localName)) return;
  const sources = [...parent.children].filter((child) => child.localName === "source");
  const exported = parent.getAttribute("src")?.trim()
    ? undefined
    : sources.find((source) => !/^(?:https?:|$)/i.test(source.getAttribute("src") ?? ""));
  for (const source of sources) members.set(source, { satisfied: source !== exported });
}

/** @param {Element} element @param {Tag} tag */
function sameMediaTag(element, tag) {
  if (element.localName !== tag.name) return false;
  return ["src", "srcset"].every((key) => {
    const attr = tag.attributes.find(({ name }) => name === key);
    return (
      element.getAttribute(key) ===
      (attr?.kind === "value" ? decodeAuthoredAttribute(attr.value) : attr ? "" : null)
    );
  });
}

/** Only group distinct opening tags when the HTML parser confirms their ownership.
 * @param {string} markup @param {Tag[]} tags @returns {Map<Tag,Alternatives>} */
export function mediaSourceGroups(markup, tags) {
  const groups = new Map();
  const media = tags.filter((tag) => tag.name === "source");
  if (!media.length) return groups;
  let document;
  try {
    ({ document } = parseHTML(markup));
  } catch (error) {
    if (error instanceof HtmlReadUnlikeBrowserError) return groups;
    throw error;
  }
  const elements = [...mediaElements(document)];
  if (media.length !== elements.length || !media.every((tag, i) => sameMediaTag(elements[i], tag)))
    return groups;
  const visited = new WeakSet();
  const members = new WeakMap();
  elements.forEach((element, i) => {
    const parent = element.parentElement;
    if (parent && !visited.has(parent)) {
      visited.add(parent);
      groupChildren(parent, members);
    }
    const group = members.get(element);
    if (group) groups.set(media[i], group);
  });
  return groups;
}
